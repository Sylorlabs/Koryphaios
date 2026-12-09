import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KoryphaiosConfig } from '@koryphaios/shared';
import { initDb } from '../../db';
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

async function interruptedTurn(preferredModel: string) {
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
  const submission = await manager.startSessionTurn({
    sessionId: session.id,
    source: 'user',
    sourceCommandId: crypto.randomUUID(),
    userMessage: 'Do the work',
    preferredModel,
  });
  if (submission.accepted !== true) throw new Error('turn was not admitted');
  await submission.completion.catch(() => undefined);
  const started: SessionTurnCommandInput[] = [];
  manager.startSessionTurn = async (input) => {
    started.push(input);
    return submission;
  };
  return { manager, sessionId: session.id, runId: submission.runId, started, supersede };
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
