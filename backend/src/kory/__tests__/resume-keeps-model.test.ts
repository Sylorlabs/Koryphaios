import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KoryphaiosConfig } from '@koryphaios/shared';
import { getDb, initDb } from '../../db';
import { registerLinkedTurnGrant } from '../../devices/turn-provider-scope';
import { withProviderExecutionScope } from '../../providers/execution-scope';
import type { ProviderRegistry } from '../../providers';
import type { Provider, ProviderEvent } from '../../providers/types';
import { SessionRunCoordinator } from '../../runs/session-run-coordinator';
import { SessionRunStore } from '../../runs/session-run-store';
import { MessageStore } from '../../stores/message-store';
import { SessionStore } from '../../stores/session-store';
import { ToolRegistry } from '../../tools';
import { KoryManager, type SessionTurnCommandInput } from '../manager';

beforeAll(async () => {
  await initDb();
});

const fixtures: Array<{ manager: KoryManager; root: string }> = [];
afterEach(async () => {
  for (const { manager, root } of fixtures.splice(0)) {
    await manager.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

async function interruptedTurn(
  preferredModel: string,
  options: Partial<SessionTurnCommandInput> = {},
  linked = false,
) {
  const root = mkdtempSync(join(tmpdir(), 'resume-keeps-model-'));
  const sessions = new SessionStore();
  const session = await sessions.create('local-user', 'Resume', undefined, root);
  await sessions.update(session.id, {
    agentOverrides: { criticMode: 'off', agentExecutionMode: 'single' },
  });
  const provider = { name: 'openai', config: {} } as Provider;
  const providers = {
    resolveProvider: async () => provider,
    getAvailable: () => [provider],
    getStatus: () => [],
    getConfigs: () => ({}),
    get: () => undefined,
    isQuotaError: () => false,
    // No output at all: the case where the model used to be forgotten.
    executeWithRetry: async function* (): AsyncGenerator<ProviderEvent> {
      yield { type: 'error', error: 'process died' };
    },
  } as unknown as ProviderRegistry;
  const runs = new SessionRunCoordinator(new SessionRunStore(), () => undefined);
  const manager = new KoryManager(
    providers,
    new ToolRegistry(),
    root,
    {} as KoryphaiosConfig,
    sessions,
    new MessageStore(),
    undefined,
    undefined,
    runs,
  );
  manager.resolveActiveRouting = () => ({ model: 'gpt-4o', provider: 'openai' });
  (manager as any).resolveSessionWorkingDirectory = async () => root;
  fixtures.push({ manager, root });
  const supersede = mock(() => undefined);
  const internal = manager as any;
  internal.usageLimitResumes.supersede = supersede;
  const scope = { sessionId: session.id, providers: new Map(), assertActive() {} };
  const grant = linked ? registerLinkedTurnGrant(scope) : undefined;
  const send = () =>
    manager.startSessionTurn({
      ...options,
      sessionId: session.id,
      source: 'user',
      sourceCommandId: crypto.randomUUID(),
      userMessage: 'Do the work',
      preferredModel,
    });
  const submission = await (linked ? withProviderExecutionScope(scope, send) : send());
  if (submission.accepted !== true) throw new Error('turn was not admitted');
  await submission.completion.catch(() => undefined);
  const started: SessionTurnCommandInput[] = [];
  manager.startSessionTurn = async (input) => {
    started.push(input);
    return submission;
  };
  return { manager, sessionId: session.id, runId: submission.runId, started, supersede, grant };
}

test('automatic resumes run on the model chosen for the interrupted turn', async () => {
  const f = await interruptedTurn('antigravity:chosen-model');
  expect(f.supersede).toHaveBeenCalledWith(f.sessionId);
  await f.manager.admitRestartContinuation(f.sessionId, f.runId);
  await f.manager.admitUsageLimitContinuation({
    sessionId: f.sessionId,
    pendingResumeId: 'pending',
    attempt: 1,
    sourceRunId: f.runId,
    preferredModel: 'some-fallback-model',
  });
  expect(f.started.map((input) => input.preferredModel)).toEqual([
    'antigravity:chosen-model',
    'antigravity:chosen-model',
  ]);
});

test('restart and quota resumes keep generation choices and restrictions without replaying user input', async () => {
  const options = {
    accountId: 'chosen-account',
    contextWindow: 64000,
    interactionMode: 'plan' as const,
    reasoningLevel: 'high',
    speedTier: 'fast',
    fastMode: true,
    modelParameters: { temperature: 0.5, seed: 13 },
    fusion: {
      lead: 'swe-2-flash-medium',
      leadEffort: 'high',
      leadFast: true,
      sidekick: 'swe-1-6-slow',
      sidekickEffort: null,
    },
    imageInputMode: 'reject' as const,
    collaborationToolPolicy: { commandAllowlist: ['ls'], commandBlocklist: ['rm'] },
  };
  const f = await interruptedTurn('devin:fusion', options);
  const row = new SessionRunStore().getSessionTurnCommandByRunId(f.runId);
  expect(row?.resumeOptions).toMatchObject(options);
  await f.manager.admitRestartContinuation(f.sessionId, f.runId);
  await f.manager.admitUsageLimitContinuation({
    sessionId: f.sessionId,
    pendingResumeId: 'after-reset',
    attempt: 1,
    sourceRunId: f.runId,
    preferredModel: 'another:default',
  });
  expect(f.started).toHaveLength(2);
  for (const input of f.started) {
    expect(input).toMatchObject({ ...options, preferredModel: 'devin:fusion', source: 'internal' });
    expect(input).not.toHaveProperty('attachments');
    expect(input).not.toHaveProperty('linkedGrantId');
    expect(input).not.toHaveProperty('resolvedModel');
    expect(input.userMessage).not.toBe('Do the work');
  }
});

test('an expired linked grant cannot resume on a local account', async () => {
  const f = await interruptedTurn('openai:gpt-4o', {}, true);
  const grant = f.grant!;
  grant.release();
  const row = new SessionRunStore().getSessionTurnCommandByRunId(f.runId);
  expect(row?.resumeOptions?.linkedGrantId).toBe(grant.id);
  await expect(f.manager.admitRestartContinuation(f.sessionId, f.runId)).rejects.toThrow(
    'linked provider grant expired',
  );
  expect(f.started).toEqual([]);
});

test('automatic resumes reject foreign, legacy and malformed route evidence', async () => {
  const f = await interruptedTurn('openai:gpt-4o');
  await expect(f.manager.admitRestartContinuation('another-session', f.runId)).rejects.toThrow(
    'could not be verified',
  );
  for (const options of [null, '{bad', '{"accountId":7}', '{"source":"user"}']) {
    getDb()
      .query('UPDATE session_turn_commands SET resume_options=? WHERE run_id=?')
      .run(options, f.runId);
    await expect(f.manager.admitRestartContinuation(f.sessionId, f.runId)).rejects.toThrow(
      'could not be verified',
    );
  }
  expect(f.started).toEqual([]);
});
