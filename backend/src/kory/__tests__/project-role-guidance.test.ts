import { afterEach, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KoryphaiosConfig, WorkerDomain } from '@koryphaios/shared';
import { initDb } from '../../db';
import {
  loadRoleGuidanceNotes,
  saveRoleGuidanceNote,
  roleGuidanceInheritsWorkspace,
} from '../../agent-settings';
import { registerWorkspaceRoot } from '../../memory/unified-memory';
import { roleGuidancePrompt } from '../role-guidance-prompt';
import { KoryManager } from '../manager';
import { SessionStore } from '../../stores/session-store';
import { MessageStore } from '../../stores/message-store';
import { ToolRegistry } from '../../tools';
import type { ProviderRegistry } from '../../providers';
import { createGenericModel, registerLiveModelResolver } from '../../providers/models';
import type { Provider, StreamRequest, ProviderEvent } from '../../providers/types';
import { SessionRunCoordinator } from '../../runs/session-run-coordinator';
import { SessionRunStore } from '../../runs/session-run-store';
import { roleGuidanceText } from '@koryphaios/shared';

const roots: string[] = [];
beforeAll(async () => {
  await initDb();
});
afterEach(() => {
  registerLiveModelResolver(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const legacy = {
  general: 'SYNTH_ROLE_GENERAL',
  ui: 'SYNTH_ROLE_FRONTEND',
  backend: 'SYNTH_ROLE_BACKEND',
  review: 'SYNTH_ROLE_REVIEW',
  test: 'SYNTH_ROLE_TEST',
};
const policy = {
  permissionMode: 'yolo',
  criticMode: 'always',
  designDiscovery: false,
  intentInterview: 'off',
  agentExecutionMode: 'single',
  worktreeMode: 'never',
  managerModelAccess: { critic: ['openai:critic-fixture'] },
  managerNotes: legacy,
};
function workspace() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kory-role-guidance-')));
  roots.push(root);
  registerWorkspaceRoot(root);
  const alpha = join(root, 'alpha');
  const beta = join(root, 'beta');
  mkdirSync(alpha);
  mkdirSync(beta);
  writeFileSync(
    join(root, 'koryphaios.json'),
    JSON.stringify({ agentSettings: policy, shared: 'keep' }),
  );
  for (const project of [alpha, beta])
    writeFileSync(
      join(project, 'koryphaios.json'),
      JSON.stringify({ agentSettings: policy, unrelated: 'keep' }),
    );
  return { root, alpha, beta };
}

test('legacy mappings are deterministic, explicit blank wins, and shared workspace files are not rewritten', () => {
  const { root, alpha, beta } = workspace();
  const before = readFileSync(join(root, 'koryphaios.json'), 'utf8');
  expect(roleGuidanceInheritsWorkspace(alpha)).toBe(true);
  expect(roleGuidanceText(loadRoleGuidanceNotes(alpha), 'critic')).toBe(legacy.review);
  expect(roleGuidanceText({ frontend: 'fallback', ui: '' }, 'ui')).toBe('');
  expect(roleGuidanceText({ review: 'fallback', critic: '' }, 'critic')).toBe('');
  saveRoleGuidanceNote(alpha, 'manager', '', 'SYNTH_ALPHA_MANAGER');
  saveRoleGuidanceNote(alpha, 'critic', legacy.review, '');
  expect(roleGuidanceText(loadRoleGuidanceNotes(alpha), 'critic')).toBe('');
  expect(roleGuidanceText(loadRoleGuidanceNotes(alpha), 'review')).toBe(legacy.review);
  expect(roleGuidanceText(loadRoleGuidanceNotes(beta), 'critic')).toBe(legacy.review);
  expect(roleGuidanceText(loadRoleGuidanceNotes(beta), 'manager')).toBe('');
  expect(readFileSync(join(root, 'koryphaios.json'), 'utf8')).toBe(before);
  const alphaConfig = JSON.parse(readFileSync(join(alpha, 'koryphaios.json'), 'utf8'));
  expect(alphaConfig).toMatchObject({
    agentSettings: policy,
    unrelated: 'keep',
    projectRoleGuidance: { manager: 'SYNTH_ALPHA_MANAGER', critic: '' },
  });
  expect(() => saveRoleGuidanceNote(alpha, 'manager', '', 'stale')).toThrow(
    'Role guidance changed',
  );
  // Even if the project gains its own memory directory, exact project notes
  // remain in its conventional config rather than vanishing at workspace scope.
  mkdirSync(join(alpha, '.koryphaios'), { recursive: true });
  expect(roleGuidanceText(loadRoleGuidanceNotes(alpha), 'manager')).toBe('SYNTH_ALPHA_MANAGER');
  expect(roleGuidancePrompt({ manager: 'abcdef' }, 'manager', 3)).toContain(
    'abc\n[Additional role guidance truncated',
  );
});

test('actual manager, worker and critic StreamRequests contain only their role and project marker', async () => {
  const { root, alpha, beta } = workspace();
  const roles = ['manager', 'general', 'ui', 'backend', 'critic', 'review', 'test'] as const;
  const markers = Object.fromEntries(
    roles.map((role) => [role, 'SYNTH_ALPHA_' + role.toUpperCase()]),
  );
  for (const role of roles)
    saveRoleGuidanceNote(
      alpha,
      role,
      roleGuidanceText(loadRoleGuidanceNotes(alpha), role),
      markers[role],
    );
  saveRoleGuidanceNote(beta, 'manager', '', 'SYNTH_BETA_MANAGER');
  saveRoleGuidanceNote(beta, 'critic', legacy.review, 'SYNTH_BETA_CRITIC');

  const sessions = new SessionStore();
  const messages = new MessageStore();
  const a = await sessions.create('local-user', 'Alpha fixture', undefined, alpha);
  const b = await sessions.create('local-user', 'Beta fixture', undefined, beta);
  const network = spyOn(globalThis, 'fetch').mockImplementation(async () => {
    throw new Error('External network is disabled in the role guidance fixture');
  });
  const captured: StreamRequest[] = [];
  const provider = { name: 'openai', config: {}, listModels: () => [] } as unknown as Provider;
  const report = JSON.stringify({
    verdict: 'PASS',
    findings: [],
    checksReviewed: ['synthetic inspection'],
    unmetCriteria: [],
    skillReviews: [],
    verifierAssessment: { status: 'supported', evidence: 'Synthetic fixture only' },
  });
  let manager!: KoryManager;
  let didWorkers = false;
  const domains: WorkerDomain[] = ['general', 'frontend', 'backend', 'review', 'test'];
  const providers = {
    resolveProvider: async () => provider,
    getAvailable: () => [provider],
    getStatus: () => [],
    getConfigs: () => ({}),
    get: (name: string) => ({ name }),
    isQuotaError: () => false,
    executeWithRetry: async function* (request: StreamRequest): AsyncGenerator<ProviderEvent> {
      captured.push(request);
      if (request.harnessRole === 'critic') {
        yield { type: 'content_delta', content: report };
      } else if (request.harnessRole === 'worker') {
        yield { type: 'content_delta', content: 'Synthetic worker evidence.' };
      } else {
        if (request.sessionId === a.id && !didWorkers) {
          didWorkers = true;
          for (const domain of domains) {
            const result = await manager.executeWithProvider(
              a.id,
              provider,
              'worker-fixture',
              'Synthetic ' + domain,
              domain,
              undefined,
              false,
              [alpha],
              false,
            );
            expect(result.success).toBe(true);
          }
        }
        yield { type: 'content_delta', content: 'Synthetic manager response.' };
      }
      yield { type: 'complete' };
    },
  } as unknown as ProviderRegistry;
  manager = new KoryManager(
    providers,
    new ToolRegistry(),
    root,
    {} as KoryphaiosConfig,
    sessions,
    messages,
    undefined,
    undefined,
    new SessionRunCoordinator(new SessionRunStore(), () => undefined),
  );
  manager.resolveActiveRouting = () => ({ model: 'producer-fixture', provider: 'openai' });
  registerLiveModelResolver((id, name) =>
    name === 'openai'
      ? { ...createGenericModel(id, name), contextWindow: 128000, contextVerified: true }
      : undefined,
  );
  const run = async (id: string) => {
    const admission = await manager.startSessionTurn({
      sessionId: id,
      userMessage: 'Explain caching.',
      source: 'user',
      sourceCommandId: crypto.randomUUID(),
      preferredModel: 'openai:producer-fixture',
      contextWindow: 65536,
      interactionMode: 'act',
    });
    if (!admission.accepted) throw new Error('Fixture turn rejected');
    return admission.completion;
  };
  try {
    expect((await run(a.id)).status).toBe('completed');
    expect((await run(b.id)).status).toBe('completed');
    const aManager =
      captured.find((r) => r.sessionId === a.id && r.harnessRole === 'manager') ??
      captured.find((r) => r.sessionId === a.id && r.model === 'producer-fixture');
    const aCritic = captured.find((r) => r.sessionId === a.id && r.harnessRole === 'critic');
    const aWorkers = captured.filter((r) => r.sessionId === a.id && r.harnessRole === 'worker');
    const bManager = captured.find((r) => r.sessionId === b.id && r.model === 'producer-fixture');
    const bCritic = captured.find((r) => r.sessionId === b.id && r.harnessRole === 'critic');
    const only = (request: StreamRequest | undefined, expected: string, all: string[]) => {
      expect(request).toBeDefined();
      expect(request!.systemPrompt).toContain(expected);
      for (const marker of all.filter((m) => m !== expected))
        expect(request!.systemPrompt).not.toContain(marker);
    };
    const all = [
      ...Object.values(markers),
      ...Object.values(legacy),
      'SYNTH_BETA_MANAGER',
      'SYNTH_BETA_CRITIC',
    ];
    only(aManager, markers.manager, all);
    only(aCritic, markers.critic, all);
    expect(aWorkers).toHaveLength(domains.length);
    for (const [index, domain] of domains.entries())
      only(aWorkers[index], markers[domain === 'frontend' ? 'ui' : domain], all);
    only(bManager, 'SYNTH_BETA_MANAGER', all);
    only(bCritic, 'SYNTH_BETA_CRITIC', all);
  } finally {
    await manager.shutdown();
    network.mockRestore();
  }
}, 60_000);
