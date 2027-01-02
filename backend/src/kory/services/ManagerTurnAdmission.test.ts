import { afterEach, describe, expect, mock, setSystemTime, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  KoryphaiosConfig,
  SessionRunStatePayload,
  StoredMessage,
  SessionComposerControls,
} from '@koryphaios/shared';
import type { ProviderRegistry } from '../../providers';
import type { IMessageStore } from '../../stores/message-store';
import type { ISessionStore } from '../../stores/session-store';
import type { ToolRegistry } from '../../tools';
import { MIGRATIONS } from '../../db/migrations';
import { initDb } from '../../db';
import { SessionRunCoordinator } from '../../runs/session-run-coordinator';
import {
  canonicalSessionTurnInputHash,
  deriveSessionTurnCommandIdentity,
  SessionRunStore,
} from '../../runs/session-run-store';
import { KoryManager } from '../manager';
import type { ManagerRunHandle, ManagerRunLifecycle } from './ManagerRunLifecycle';
import { agentSteeringStore } from '../../stores/agent-steering-store';

const directories: string[] = [];

function createRunCoordinator(
  sessionIds: string | string[],
  publish: ConstructorParameters<typeof SessionRunCoordinator>[1] = () => undefined,
): {
  sqlite: Database;
  coordinator: SessionRunCoordinator;
} {
  const ids = Array.isArray(sessionIds) ? sessionIds : [sessionIds];
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE user_inputs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      input_data TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE supervised_processes (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      status TEXT NOT NULL,
      provenance TEXT NOT NULL,
      supervision TEXT NOT NULL,
      is_background INTEGER NOT NULL,
      terminal_reason TEXT
    );
  `);
  const insertSession = sqlite.prepare(
    'INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, ?, 1, 1)',
  );
  for (const sessionId of ids) insertSession.run(sessionId, 'Admission test');
  for (const version of ['0032', '0033', '0037', '0038', '0043', '0056', '0064', '0071', '0072']) {
    const migration = MIGRATIONS.find((candidate) => candidate.version === version);
    if (!migration) throw new Error(`Migration ${version} is missing`);
    sqlite.exec(migration.up);
  }
  return {
    sqlite,
    coordinator: new SessionRunCoordinator(new SessionRunStore(sqlite), publish),
  };
}

function createManager(
  coordinator: SessionRunCoordinator,
  messages?: IMessageStore,
  peerFixture?: {
    composer: () => SessionComposerControls | undefined;
    calls: string[];
    available?: boolean;
  },
): KoryManager {
  const directory = mkdtempSync(join(tmpdir(), 'kory-admission-'));
  directories.push(directory);
  const providers = {
    resolveProvider: mock(async () => undefined),
    ...(peerFixture
      ? {
          resolveExactProvider: mock((model: string, provider: string) => {
            peerFixture.calls.push(`${provider}:${model}`);
            return peerFixture.available ? { name: provider } : undefined;
          }),
          get: () => undefined,
        }
      : {}),
    executeWithRetry: mock(),
    getAvailable: () => [],
    getStatus: () => [],
    getFirstAvailableRouting: () => undefined,
    isQuotaError: () => false,
  } as unknown as ProviderRegistry;
  const tools = {
    getToolDefsForRole: () => [],
    execute: mock(),
  } as unknown as ToolRegistry;
  // A turn resolves its chat's isolated checkout before provider routing, so the
  // manager needs a session row it can migrate that checkout from and persist.
  type Row = {
    id: string;
    workingDirectory: string;
    version: number;
    gitWorkspace?: unknown;
    composerControls?: SessionComposerControls;
  };
  const rows = new Map<string, Row>();
  const sessions = {
    get: async (id: string): Promise<Row> => ({
      ...(rows.get(id) ?? { id, workingDirectory: directory, version: 1 }),
      ...(peerFixture ? { composerControls: peerFixture.composer() } : {}),
    }),
    update: async (id: string, updates: { gitWorkspace?: unknown }, version: number) => {
      const current = await sessions.get(id);
      if (current.version !== version) return undefined;
      const next: Row = { ...current, ...updates, version: version + 1 };
      rows.set(id, next);
      return next;
    },
  };
  return new KoryManager(
    providers,
    tools,
    directory,
    {} as KoryphaiosConfig,
    sessions as unknown as ISessionStore,
    messages,
    undefined,
    undefined,
    coordinator,
  );
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function installBlockedAgentFollowup(
  manager: KoryManager,
  sessionId: string,
  agentId: string,
): {
  started: Promise<void>;
  release(): void;
  providerEntered(): boolean;
  providerExited(): boolean;
  getThread():
    | {
        busy: boolean;
        abort: AbortController;
        activeRun?: Promise<void>;
        ctx: Record<string, unknown>;
        messages: unknown[];
      }
    | undefined;
} {
  const providerStarted = deferred();
  const providerRelease = deferred();
  let entered = false;
  let exited = false;
  const internal = manager as unknown as {
    providers: {
      resolveProvider: ReturnType<typeof mock>;
      executeWithRetry: ReturnType<typeof mock>;
    };
    agentThreads: Map<
      string,
      {
        sessionId: string;
        identity: Record<string, unknown>;
        kind: 'critic';
        status: 'idle';
        providerName: 'openai';
        modelId: string;
        systemPrompt: string;
        promptManifestHash: string;
        taskContractHash: string;
        toolRole: 'critic';
        maxTurns: number;
        maxTokens: number;
        messages: Array<{ role: 'user'; content: string }>;
        threadEntries: [];
        ctx: Record<string, unknown>;
        abort: AbortController;
        busy: boolean;
        activeRun?: Promise<void>;
        updatedAt: number;
      }
    >;
  };
  const provider = { name: 'openai' };
  internal.providers.resolveProvider = mock(async () => provider);
  internal.providers.executeWithRetry = mock((request: { signal: AbortSignal }) =>
    (async function* () {
      entered = true;
      providerStarted.resolve();
      try {
        await providerRelease.promise;
        request.signal.throwIfAborted();
      } finally {
        exited = true;
      }
    })(),
  );
  internal.agentThreads.set(agentId, {
    sessionId,
    identity: {
      id: agentId,
      name: 'Test critic',
      role: 'critic',
      model: 'test-model',
      provider: 'openai',
      domain: 'critic',
      glowColor: '#000000',
    },
    kind: 'critic',
    status: 'idle',
    providerName: 'openai',
    modelId: 'test-model',
    systemPrompt: 'Test follow-up lifecycle.',
    promptManifestHash: 'prompt-hash',
    taskContractHash: 'contract-hash',
    toolRole: 'critic',
    maxTurns: 1,
    maxTokens: 64,
    messages: [],
    threadEntries: [],
    ctx: {
      sessionId,
      workingDirectory: '.',
      allowedPaths: ['.'],
      isSandboxed: true,
      signal: new AbortController().signal,
    },
    abort: new AbortController(),
    busy: false,
    updatedAt: Date.now(),
  });
  return {
    started: providerStarted.promise,
    release: providerRelease.resolve,
    providerEntered: () => entered,
    providerExited: () => exited,
    getThread: () => internal.agentThreads.get(agentId),
  };
}

function createMessageStore(): {
  store: IMessageStore;
  records: Map<string, StoredMessage>;
  addIdempotent: ReturnType<typeof mock>;
} {
  const records = new Map<string, StoredMessage>();
  const addIdempotent = mock(async (sessionId: string, message: StoredMessage) => {
    const existing = records.get(message.id);
    if (existing) return 'existing' as const;
    records.set(message.id, { ...message, sessionId });
    return 'inserted' as const;
  });
  return {
    records,
    addIdempotent,
    store: {
      addIdempotent,
      getById: async (sessionId: string, messageId: string) => {
        const record = records.get(messageId);
        return record?.sessionId === sessionId ? record : undefined;
      },
    } as unknown as IMessageStore,
  };
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    if (existsSync(directory)) rmSync(directory, { recursive: true, force: true });
  }
});

describe('KoryManager turn admission', () => {
  test('peer text native-steers only the observed live recipient; explicit queue leaves it running', async () => {
    await initDb();
    const sessionId = 'peer-native-delivery';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store, records } = createMessageStore();
    const calls: string[] = [];
    const manager = createManager(coordinator, store, {
      composer: () => ({ revision: 1, provider: 'codex', model: 'receiver' }),
      calls,
    });
    const received: string[] = [];
    const nativeId = 'agent-chat-native-steer';
    const queueId = 'agent-chat-queue-peer';
    try {
      const owner = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(owner).not.toBeNull();
      const runtime = manager.peekSessionRuntime(sessionId)!;
      runtime.steeringTargets.set('kory-manager', {
        runId: owner!.runId,
        responseId: 'recipient-response',
        provider: 'codex',
        model: 'already-running',
        handle: {
          steer: async ({ text, onDelivered }) => {
            received.push(text);
            onDelivered?.();
            return 'delivered';
          },
        },
        record: () => undefined,
      });
      const peer = await manager.startSessionTurn({
        sessionId,
        source: 'agent',
        sourceCommandId: nativeId,
        userMessage: 'Peer clarification',
        action: 'steer',
        expectedRunId: owner!.runId,
      });
      expect(peer.accepted).toBe('queued');
      expect(received).toEqual(['Peer clarification']);
      expect(
        (await agentSteeringStore.getById(`agentsteer_${sessionId}_${nativeId}`))?.delivery,
      ).toBe('delivered');
      const queued = await manager.startSessionTurn({
        sessionId,
        source: 'agent',
        sourceCommandId: queueId,
        userMessage: 'Later request',
        action: 'queue',
      });
      expect(queued.accepted).toBe('queued');
      expect(received).toEqual(['Peer clarification']);
      const row = await agentSteeringStore.getById(`agentsteer_${sessionId}_${queueId}`);
      expect(row?.status).toBe('queued');
      expect(JSON.parse(agentSteeringStore.payload(row!.id)!)).toMatchObject({
        source: 'agent',
        action: 'queue',
      });
      expect(owner!.signal.aborted).toBe(false);
      expect(records.size).toBe(0);
      expect(calls).toEqual([]);
    } finally {
      await agentSteeringStore.remove(`agentsteer_${sessionId}_${nativeId}`).catch(() => undefined);
      await agentSteeringStore.remove(`agentsteer_${sessionId}_${queueId}`).catch(() => undefined);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('UnoRouter non-native steer stays durable and targets only the observed run before recipient-route admission', async () => {
    await initDb();
    const sessionId = 'uno-peer-fallback';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store, records } = createMessageStore();
    const calls: string[] = [];
    const manager = createManager(coordinator, store, {
      composer: () => ({
        revision: 1,
        provider: 'unorouter',
        model: 'uno-recipient',
        accountId: 'uno-fixture-account',
      }),
      calls,
      available: true,
    });
    const dispatched = deferred();
    const fixture = manager as unknown as {
      handleDirectly(...args: unknown[]): Promise<void>;
      requireRunHandle(id: string): ManagerRunHandle;
      runLifecycle: ManagerRunLifecycle;
    };
    fixture.handleDirectly = async () => {
      await fixture.runLifecycle.finish(fixture.requireRunHandle(sessionId), 'complete', 'fixture');
      dispatched.resolve();
    };
    const id = 'agent-chat-uno-steer';
    const queueId = 'agent-chat-uno-queue';
    const staleId = 'agent-chat-stale-uno';
    const prefix = `agentsteer_${sessionId}_`;
    try {
      const owner = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(owner).not.toBeNull();
      // UnoRouter uses OpenAI-compatible request/response, with no native injection channel.
      // Deliberately do not install a streaming steering handle or a real provider.
      const send = (sourceCommandId: string, action: 'steer' | 'queue', expectedRunId?: string) =>
        manager.startSessionTurn({
          sessionId,
          source: 'agent',
          sourceCommandId,
          userMessage: 'Peer correction',
          action,
          expectedRunId,
        });
      await send(queueId, 'queue');
      await send(staleId, 'steer', 'old-run');
      expect(
        agentSteeringStore.pendingBoundarySteer(sessionId, 'kory-manager', owner!.runId),
      ).toBeUndefined();
      const sent = await send(id, 'steer', owner!.runId);
      expect(sent.accepted).toBe('queued');
      expect(await agentSteeringStore.getById(prefix + id)).toMatchObject({
        status: 'queued',
        priority: true,
        delivery: 'unsupported',
      });
      expect(JSON.parse(agentSteeringStore.payload(prefix + id)!)).toMatchObject({
        source: 'agent',
        expectedRunId: owner!.runId,
      });
      expect(owner!.signal.aborted).toBe(false);
      expect(calls).toEqual([]);
      expect(records.size).toBe(0);
      expect(agentSteeringStore.pendingBoundarySteer(sessionId, 'kory-manager', owner!.runId)).toBe(
        'agent',
      );
      expect(
        agentSteeringStore.pendingBoundarySteer(sessionId, 'kory-manager', 'successor'),
      ).toBeUndefined();
      agentSteeringStore.setPaused(sessionId, 'kory-manager', true);
      expect(
        agentSteeringStore.pendingBoundarySteer(sessionId, 'kory-manager', owner!.runId),
      ).toBeUndefined();
      agentSteeringStore.setPaused(sessionId, 'kory-manager', false);
      await agentSteeringStore.remove(prefix + queueId);
      await agentSteeringStore.remove(prefix + staleId);
      // Release models the complete host/provider boundary: the real drain must
      // admit the exact persisted recipient route without a human model pin.
      await manager.rejectSessionTurn(owner!, 'fixture_safe_boundary');
      await dispatched.promise;
      expect(calls).toEqual(['unorouter:uno-recipient']);
      const command = coordinator.getSessionTurnCommand(
        deriveSessionTurnCommandIdentity({ sessionId, source: 'agent', sourceCommandId: id })
          .commandKey,
      );
      expect(command).toMatchObject({
        source: 'agent',
        preferredModel: null,
        resumeOptions: { accountId: 'uno-fixture-account' },
      });
    } finally {
      for (const key of [id, queueId, staleId])
        await agentSteeringStore.remove(prefix + key).catch(() => undefined);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('ordinary UnoRouter human steer keeps exact route and drains once at the observed safe boundary', async () => {
    await initDb();
    const sessionId = 'uno-human-fallback';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store, records } = createMessageStore();
    const manager = createManager(coordinator, store);
    const dispatched = deferred();
    const calls: Array<{args: unknown[]; accountId?: string}> = [];
    const internal = manager as unknown as {
      processTaskWithClaim(...args: unknown[]): Promise<void>;
      requireRunHandle(id: string): ManagerRunHandle;
      runLifecycle: ManagerRunLifecycle;
      runtimes: { peek(id: string): { selectedAccountId?: string } | undefined };
    };
    // Observe admitted parameters at the existing manager boundary; no real
    // provider, native injection, network or provider registry activation.
    internal.processTaskWithClaim = async (...args) => {
      calls.push({ args, accountId: internal.runtimes.peek(sessionId)?.selectedAccountId });
      await internal.runLifecycle.finish(internal.requireRunHandle(sessionId), 'complete', 'fixture');
      dispatched.resolve();
    };
    const id = 'uno-human-steer';
    const queueId = 'uno-human-queue';
    const staleId = 'uno-human-stale';
    const prefix = `usrsteer_${sessionId}_`;
    try {
      const owner = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(owner).not.toBeNull();
      const base = {
        sessionId, source: 'user' as const, userMessage: 'Fixture correction',
        preferredModel: 'unorouter:fixture-model', accountId: 'fixture-account',
        reasoningLevel: 'high', modelParameters: { temperature: 0 },
        imageInputMode: 'reject' as const,
      };
      await manager.startSessionTurn({ ...base, sourceCommandId: queueId, action: 'queue', expectedRunId: owner!.runId });
      await manager.startSessionTurn({ ...base, sourceCommandId: staleId, action: 'steer', expectedRunId: 'stale-run' });
      expect(agentSteeringStore.pendingBoundarySteer(sessionId, 'kory-manager', owner!.runId)).toBeUndefined();
      const input = { ...base, sourceCommandId: id, action: 'steer' as const, expectedRunId: owner!.runId };
      const first = await manager.startSessionTurn(input);
      const replay = await manager.startSessionTurn(input);
      expect(first).toMatchObject({ accepted: 'queued', steeringCommandId: prefix + id });
      expect(replay).toMatchObject({ accepted: 'queued', steeringCommandId: prefix + id, replayed: true });
      await expect(manager.startSessionTurn({ ...input, accountId: 'other-fixture-account' })).rejects.toThrow();
      expect(await agentSteeringStore.getById(prefix + id)).toMatchObject({
        status: 'queued', priority: true, delivery: 'unsupported',
      });
      expect(JSON.parse(agentSteeringStore.payload(prefix + id)!)).toMatchObject({
        source: 'user', sourceCommandId: id, action: 'steer', expectedRunId: owner!.runId,
        preferredModel: base.preferredModel, accountId: base.accountId,
        reasoningLevel: base.reasoningLevel, modelParameters: base.modelParameters,
      });
      const ordinary = await agentSteeringStore.getById(prefix + queueId);
      expect(ordinary?.status).toBe('queued');
      // The public store projection omits false priority rather than emitting it.
      expect(ordinary?.priority).not.toBe(true);
      expect(agentSteeringStore.pendingBoundarySteer(sessionId, 'kory-manager', owner!.runId)).toBe('user');
      expect(agentSteeringStore.pendingBoundarySteer(sessionId, 'kory-manager', 'successor')).toBeUndefined();
      expect(owner!.signal.aborted).toBe(false);
      expect(calls).toHaveLength(0);
      expect(records.size).toBe(0);
      await agentSteeringStore.remove(prefix + queueId);
      await agentSteeringStore.remove(prefix + staleId);
      await manager.rejectSessionTurn(owner!, 'fixture_safe_boundary');
      await dispatched.promise;
      expect(calls).toHaveLength(1);
      expect(calls[0].args.slice(0, 4)).toEqual([sessionId, base.userMessage, base.preferredModel, base.reasoningLevel]);
      expect(calls[0].accountId).toBe(base.accountId);
      const identity = deriveSessionTurnCommandIdentity({ sessionId, source: 'user', sourceCommandId: id });
      expect(coordinator.getSessionTurnCommand(identity.commandKey)).toMatchObject({
        source: 'user', preferredModel: base.preferredModel,
        resumeOptions: { accountId: base.accountId, reasoningLevel: base.reasoningLevel, modelParameters: base.modelParameters },
      });
      expect(records.get(identity.userMessageId)).toMatchObject({ role: 'user', content: base.userMessage });
      expect([...records.values()].filter((row) => row.role === 'user')).toHaveLength(1);
    } finally {
      for (const key of [id, queueId, staleId]) await agentSteeringStore.remove(prefix + key).catch(() => undefined);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('queued peer admission snapshots latest receiver picker and resume options without user pin', async () => {
    await initDb();
    const sessionId = 'peer-latest-picker';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store, records } = createMessageStore();
    let composer: SessionComposerControls = {
      revision: 1,
      provider: 'codex',
      model: 'old',
      accountId: 'account-a',
    };
    const calls: string[] = [];
    const manager = createManager(coordinator, store, {
      composer: () => composer,
      calls,
      available: true,
    });
    const sourceCommandId = 'agent-chat-latest-picker';
    const dispatched = deferred();
    let observed: unknown;
    const internal = manager as unknown as {
      handleDirectly(...args: unknown[]): Promise<void>;
      requireRunHandle(id: string): ManagerRunHandle;
      runLifecycle: ManagerRunLifecycle;
    };
    internal.handleDirectly = async (...args) => {
      observed = {
        reasoning: args[2],
        humanPin: args[3],
        speed: args[8],
        params: args[9],
        window: args[15],
        account: manager.peekSessionRuntime(sessionId)?.selectedAccountId,
      };
      await internal.runLifecycle.finish(internal.requireRunHandle(sessionId), 'complete', 'test');
      dispatched.resolve();
    };
    try {
      const owner = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(owner).not.toBeNull();
      const queued = await manager.startSessionTurn({
        sessionId,
        source: 'agent',
        sourceCommandId,
        userMessage: 'Peer request',
        action: 'queue',
      });
      expect(queued.accepted).toBe('queued');
      // No human sends; change receiver picker while queued.
      composer = {
        revision: 2,
        provider: 'openai',
        model: 'new',
        accountId: 'account-b',
        reasoningLevel: 'high',
        speedTier: 'priority',
        contextWindow: 64000,
        modelParameters: { seed: 42 },
      };
      await manager.rejectSessionTurn(owner!, 'test_owner_released');
      await dispatched.promise;
      expect(calls).toEqual(['openai:new']);
      expect(observed).toEqual({
        reasoning: 'high',
        humanPin: undefined,
        speed: 'priority',
        params: { seed: 42 },
        window: 64000,
        account: 'account-b',
      });
      const identity = deriveSessionTurnCommandIdentity({
        sessionId,
        source: 'agent',
        sourceCommandId,
      });
      const command = coordinator.getSessionTurnCommand(identity.commandKey);
      expect(command?.source).toBe('agent');
      expect(command?.preferredModel).toBeNull();
      expect(command?.resumeOptions).toMatchObject({
        accountId: 'account-b',
        reasoningLevel: 'high',
        contextWindow: 64000,
        modelParameters: { seed: 42 },
      });
      expect(records.get(identity.userMessageId)?.content).toBe('Peer request');
      expect(
        coordinator.getSessionTurnCommand(
          deriveSessionTurnCommandIdentity({ sessionId, source: 'user', sourceCommandId })
            .commandKey,
        ),
      ).toBeNull();
    } finally {
      await agentSteeringStore
        .remove(`agentsteer_${sessionId}_${sourceCommandId}`)
        .catch(() => undefined);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('peer without durable recipient selection fails closed before any provider lookup', async () => {
    await initDb();
    const sessionId = 'peer-no-picker';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store } = createMessageStore();
    const calls: string[] = [];
    const manager = createManager(coordinator, store, { composer: () => undefined, calls });
    try {
      await expect(
        manager.startSessionTurn({
          sessionId,
          source: 'agent',
          sourceCommandId: 'agent-chat-unknown',
          userMessage: 'Peer request',
        }),
      ).rejects.toThrow('Choose a model in the receiving chat');
      expect(calls).toEqual([]);
    } finally {
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('terminal publication waits for manager cleanup and immediately admits the next turn', async () => {
    const sessionId = 'completion-cleanup-race';
    const cleanupEntered = deferred();
    const cleanupRelease = deferred();
    const terminalPublished = deferred();
    const publicationRelease = deferred();
    let manager!: KoryManager;
    let firstRunId: string;
    let nextAdmission: ReturnType<KoryManager['reserveSessionTurn']> | undefined;
    let busyAtTerminal: boolean | undefined;
    const { sqlite, coordinator } = createRunCoordinator(sessionId, (_sid, message) => {
      const { snapshot } = message.payload as SessionRunStatePayload;
      if (snapshot.runId === firstRunId && snapshot.status === 'terminal') {
        busyAtTerminal = manager.isSessionRunning(sessionId);
        // Model a client sending as soon as Done is visible, even while the
        // publisher has not yet acknowledged delivery of the old terminal.
        nextAdmission = manager.reserveSessionTurn(sessionId, 'user_turn');
        terminalPublished.resolve();
        return publicationRelease.promise;
      }
    });
    manager = createManager(coordinator);
    const internal = manager as unknown as {
      processTaskWithClaim(): Promise<void>;
      requireRunHandle(sessionId: string): ManagerRunHandle;
      runLifecycle: ManagerRunLifecycle;
    };
    // Reproduce the real manager's nested finish -> awaited finally ordering,
    // without a provider, filesystem checkpoint, or wall-clock race.
    internal.processTaskWithClaim = async () => {
      const handle = internal.requireRunHandle(sessionId);
      await internal.runLifecycle.phase(handle, 'streaming', 'answer_persisted');
      try {
        await internal.runLifecycle.finish(handle, 'complete', 'provider_turn_completed');
      } finally {
        cleanupEntered.resolve();
        await cleanupRelease.promise;
      }
    };
    let completion: ReturnType<KoryManager['dispatchAdmittedTask']> | undefined;
    try {
      const first = await manager.reserveSessionTurn(sessionId, 'user_turn');
      firstRunId = first!.runId;
      completion = manager.dispatchAdmittedTask(first!, { userMessage: 'First answer' });
      // A buggy terminal publisher blocks before cleanup; release it to make
      // the pre-fix failure deterministic rather than timing out.
      await Promise.race([cleanupEntered.promise, terminalPublished.promise]);
      expect(nextAdmission).toBeUndefined();
      expect(coordinator.get(sessionId)).toMatchObject({ runId: firstRunId, status: 'active' });
      expect(await manager.reserveSessionTurn(sessionId, 'user_turn')).toBeNull();

      cleanupRelease.resolve();
      await terminalPublished.promise;
      expect(busyAtTerminal).toBe(false);
      publicationRelease.resolve();
      const next = await nextAdmission!;
      expect(next).not.toBeNull();
      expect(next!.runId).not.toBe(firstRunId);
      await expect(completion).resolves.toMatchObject({ runId: firstRunId, status: 'completed' });
      expect(manager.hasActiveSessionExecution(sessionId)).toBe(true);
      expect(coordinator.get(sessionId)).toMatchObject({ runId: next!.runId, status: 'active' });
      expect(await manager.reserveSessionTurn(sessionId, 'user_turn')).toBeNull();
      await manager.rejectSessionTurn(next!, 'test_cleanup');
    } finally {
      cleanupRelease.resolve();
      publicationRelease.resolve();
      await completion;
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('admitted work stays busy through workflow cleanup, including outbox replay', async () => {
    const sessionId = 'work-cleanup-race';
    const published: SessionRunStatePayload[] = [];
    const { sqlite, coordinator } = createRunCoordinator(sessionId, (_sid, message) => {
      published.push(message.payload as SessionRunStatePayload);
    });
    const manager = createManager(coordinator);
    const workEntered = deferred();
    const workRelease = deferred();
    const cleanupEntered = deferred();
    const cleanupRelease = deferred();
    manager.updateWorkflowState = async () => {
      cleanupEntered.resolve();
      await cleanupRelease.promise;
    };
    let completion: Promise<void> | undefined;
    try {
      const first = await manager.reserveSessionTurn(sessionId, 'image_turn');
      completion = manager.dispatchAdmittedWork(
        first!,
        async () => {
          workEntered.resolve();
          await workRelease.promise;
        },
        'work_completed',
      );
      await workEntered.promise;
      expect(await manager.reserveSessionTurn(sessionId, 'user_turn')).toBeNull();
      expect(first!.signal.aborted).toBe(false);
      workRelease.resolve();
      await cleanupEntered.promise;
      expect(await manager.reserveSessionTurn(sessionId, 'user_turn')).toBeNull();
      await coordinator.drainOutbox();
      expect(coordinator.get(sessionId)?.status).toBe('active');
      expect(published.some(({ snapshot }) => snapshot.status === 'terminal')).toBe(false);
      cleanupRelease.resolve();
      await completion;
      expect(coordinator.get(sessionId)?.phase).toBe('done');
      const next = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(next).not.toBeNull();
      await manager.rejectSessionTurn(next!, 'test_cleanup');
    } finally {
      workRelease.resolve();
      cleanupRelease.resolve();
      await completion;
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('starts exactly one durable run before dispatching an admitted manager task', async () => {
    const sessionId = 'admitted-task';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const manager = createManager(coordinator);
    try {
      const admission = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(admission?.runId).toBeTruthy();

      await manager.dispatchAdmittedTask(admission!, { userMessage: 'Do the work.' });

      const commands = sqlite
        .query<{ payload: string }, [string]>(
          'SELECT payload FROM session_run_events WHERE session_id = ? ORDER BY revision',
        )
        .all(sessionId)
        .map((row) => JSON.parse(row.payload).transition.command as string);
      expect(commands.filter((command) => command === 'start')).toHaveLength(1);
      expect(coordinator.get(sessionId)).toMatchObject({ status: 'terminal', phase: 'error' });
    } finally {
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('recovers a durable active run with no local execution before admitting a new turn', async () => {
    const sessionId = 'orphaned-active-run';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const manager = createManager(coordinator);
    try {
      const orphan = await coordinator.start(sessionId, 'user_turn');
      expect(orphan.status).toBe('active');

      const admission = await manager.reserveSessionTurn(sessionId, 'user_turn');

      expect(admission).not.toBeNull();
      expect(coordinator.get(sessionId)).toMatchObject({
        runId: admission!.runId,
        status: 'active',
        phase: 'analyzing',
      });
      expect(admission!.runId).not.toBe(orphan.runId);
      expect(orphan.terminalReason).toBeNull();

      await manager.rejectSessionTurn(admission!, 'test_cleanup');
    } finally {
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('consumes an admitted work token synchronously and exactly once', async () => {
    const sessionId = 'admitted-work';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const manager = createManager(coordinator);
    try {
      const admission = await manager.reserveSessionTurn(sessionId, 'image_turn');
      const completion = manager.dispatchAdmittedWork(
        admission!,
        async ({ phase }) => {
          await phase('streaming', 'test_work');
          return 'done';
        },
        'test_completed',
      );
      expect(() =>
        manager.dispatchAdmittedWork(admission!, async () => undefined, 'duplicate'),
      ).toThrow('already consumed');
      await expect(completion).resolves.toBe('done');
      expect(coordinator.get(sessionId)).toMatchObject({ status: 'terminal', phase: 'done' });
    } finally {
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('chat Stop during goal admission prevents a late claim and leaves direct sends available', async () => {
    const sessionId = 'goal-stop-admission';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store, records } = createMessageStore();
    const manager = createManager(coordinator, store);
    const gate = new AbortController();
    try {
      const admission = manager.startSessionTurn({
        sessionId,
        source: 'goal',
        sourceCommandId: 'stopped-goal',
        userMessage: 'Must not run',
        admissionSignal: gate.signal,
      });
      gate.abort();
      expect(await admission).toMatchObject({ accepted: false, result: { status: 'cancelled' } });
      expect(records.size).toBe(0);
      const direct = await manager.startSessionTurn({
        sessionId,
        source: 'user',
        sourceCommandId: 'direct',
        userMessage: 'New user request',
      });
      expect(direct.accepted).toBe(true);
      if (direct.accepted === true) await direct.completion;
      expect([...records.values()].map((row) => row.content)).toEqual(['New user request']);
    } finally {
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('persists one stable command input and refuses to replay an interrupted execution', async () => {
    const sessionId = 'stable-command';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store, records, addIdempotent } = createMessageStore();
    const manager = createManager(coordinator, store);
    const command = {
      sessionId,
      source: 'collaboration' as const,
      sourceCommandId: 'guest-prompt-42',
      userMessage: 'Apply the approved guest request.',
    };
    try {
      const first = await manager.startSessionTurn(command);
      expect(first.accepted).toBe(true);
      if (first.accepted !== true) throw new Error('Expected first command to be admitted');
      await expect(first.completion).resolves.toMatchObject({
        runId: first.runId,
        status: 'failed',
      });

      const persisted = [...records.values()];
      expect(persisted).toHaveLength(1);
      expect(persisted[0]).toMatchObject({
        role: 'user',
        content: command.userMessage,
      });
      expect(persisted[0]?.id).toStartWith('command-user-');

      const replay = await manager.startSessionTurn(command);
      expect(replay).toMatchObject({
        accepted: false,
        replay: 'terminal',
        userMessageId: persisted[0]?.id,
        result: {
          runId: first.runId,
          status: 'failed',
          reason: 'provider_unavailable',
        },
      });
      expect(addIdempotent).toHaveBeenCalledTimes(1);

      const starts = sqlite
        .query<{ count: number }, []>(
          `SELECT COUNT(*) AS count
             FROM session_run_events
            WHERE json_extract(payload, '$.transition.command') = 'start'`,
        )
        .get()?.count;
      expect(starts).toBe(1);
    } finally {
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('busy rejection does not persist or consume the producer command', async () => {
    const sessionId = 'busy-command';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store, records, addIdempotent } = createMessageStore();
    const manager = createManager(coordinator, store);
    try {
      const owner = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(owner).not.toBeNull();

      const rejected = await manager.startSessionTurn({
        sessionId,
        source: 'goal',
        sourceCommandId: 'goal-attempt-item-turn',
        userMessage: 'This must remain retryable.',
      });
      expect(rejected).toMatchObject({
        accepted: false,
        result: { status: 'rejected', reason: 'session_busy' },
      });
      expect(records.size).toBe(0);
      expect(addIdempotent).not.toHaveBeenCalled();

      await manager.rejectSessionTurn(owner!, 'test_owner_released');
      const accepted = await manager.startSessionTurn({
        sessionId,
        source: 'goal',
        sourceCommandId: 'goal-attempt-item-turn',
        userMessage: 'This must remain retryable.',
      });
      expect(accepted.accepted).toBe(true);
      if (accepted.accepted === true) await accepted.completion;
      expect(addIdempotent).toHaveBeenCalledTimes(1);
    } finally {
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('scopes producer command identity to the session and rejects changed durable input', async () => {
    const firstSession = 'command-scope-a';
    const secondSession = 'command-scope-b';
    const { sqlite, coordinator } = createRunCoordinator([firstSession, secondSession]);
    const { store, records } = createMessageStore();
    const manager = createManager(coordinator, store);
    const base = {
      source: 'collaboration' as const,
      sourceCommandId: 'relay-command-1',
      userMessage: 'Run this exact request.',
    };
    try {
      const first = await manager.startSessionTurn({ sessionId: firstSession, ...base });
      expect(first.accepted).toBe(true);
      if (first.accepted === true) await first.completion;

      const second = await manager.startSessionTurn({ sessionId: secondSession, ...base });
      expect(second.accepted).toBe(true);
      if (second.accepted === true) await second.completion;

      const userRows = [...records.values()].filter((message) => message.role === 'user');
      expect(userRows).toHaveLength(2);
      expect(new Set(userRows.map((message) => message.id)).size).toBe(2);

      await expect(
        manager.startSessionTurn({
          sessionId: firstSession,
          ...base,
          userMessage: 'A changed request must not borrow the old command id.',
        }),
      ).rejects.toThrow(/bound to a different execution payload/);
      await expect(
        manager.startSessionTurn({
          sessionId: firstSession,
          ...base,
          preferredModel: 'openai:a-different-model',
        }),
      ).rejects.toThrow(/bound to a different execution payload/);
    } finally {
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('completed acknowledgement requires both a terminal receipt and matching projections', async () => {
    const sessionId = 'completed-command';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store, records } = createMessageStore();
    const manager = createManager(coordinator, store);
    const command = {
      sessionId,
      source: 'goal' as const,
      sourceCommandId: 'goal-command-complete',
      userMessage: 'Complete once.',
    };
    try {
      const inputHash = canonicalSessionTurnInputHash({
        version: 1,
        userMessage: command.userMessage,
        preferredModel: null,
        reasoningLevel: null,
        contextWindow: null,
        attachments: [],
        collaborationToolPolicy: null,
        responseVariant: null,
        goalContext: null,
        interactionMode: null,
        fastMode: null,
        imageInputMode: 'reject',
        regenerationBranch: null,
      });
      const begun = await coordinator.beginSessionTurnCommand({
        sessionId,
        source: command.source,
        sourceCommandId: command.sourceCommandId,
        inputHash,
        reason: 'goal_turn',
      });
      if (!begun.runTransition) throw new Error('Command run was not created');
      const started = begun.runTransition.payload.snapshot;
      await coordinator.complete(
        sessionId,
        begun.command.runId,
        started.revision,
        'provider_turn_completed',
      );
      const identity = deriveSessionTurnCommandIdentity(command);
      const user: StoredMessage = {
        id: identity.userMessageId,
        sessionId,
        role: 'user',
        content: command.userMessage,
        createdAt: Date.now(),
      };
      records.set(user.id, user);
      records.set(identity.responseMessageId, {
        id: identity.responseMessageId,
        sessionId,
        role: 'assistant',
        content: 'Completed response.',
        createdAt: Date.now(),
      });

      await expect(manager.startSessionTurn(command)).resolves.toMatchObject({
        accepted: false,
        replay: 'completed',
        result: {
          runId: begun.command.runId,
          status: 'completed',
          reason: 'provider_turn_completed',
        },
      });

      records.set(user.id, { ...user, content: 'corrupted different input' });
      await expect(manager.startSessionTurn(command)).resolves.toMatchObject({
        accepted: false,
        replay: 'terminal',
        result: { status: 'failed', reason: 'command_completion_projection_missing_or_corrupt' },
      });
    } finally {
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('a preserved partial response cannot turn a cancelled command into completion', async () => {
    const sessionId = 'cancelled-command';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store, records } = createMessageStore();
    const manager = createManager(coordinator, store);
    const command = {
      sessionId,
      source: 'collaboration' as const,
      sourceCommandId: 'cancelled-command-with-partial-output',
      userMessage: 'Start work, then stop.',
    };
    try {
      const inputHash = canonicalSessionTurnInputHash({
        version: 1,
        userMessage: command.userMessage,
        preferredModel: null,
        reasoningLevel: null,
        contextWindow: null,
        attachments: [],
        collaborationToolPolicy: null,
        responseVariant: null,
        goalContext: null,
        interactionMode: null,
        fastMode: null,
        imageInputMode: 'reject',
        regenerationBranch: null,
      });
      const begun = await coordinator.beginSessionTurnCommand({
        sessionId,
        source: command.source,
        sourceCommandId: command.sourceCommandId,
        inputHash,
        reason: 'collaboration_turn',
      });
      if (!begun.runTransition) throw new Error('Command run was not created');
      await coordinator.cancel(
        sessionId,
        begun.command.runId,
        begun.runTransition.payload.snapshot.revision,
        'cancelled_by_user',
      );
      const identity = deriveSessionTurnCommandIdentity(command);
      records.set(identity.userMessageId, {
        id: identity.userMessageId,
        sessionId,
        role: 'user',
        content: command.userMessage,
        createdAt: Date.now(),
      });
      records.set(identity.responseMessageId, {
        id: identity.responseMessageId,
        sessionId,
        role: 'assistant',
        content: 'Partial output preserved before Stop.',
        createdAt: Date.now(),
      });

      await expect(manager.startSessionTurn(command)).resolves.toMatchObject({
        accepted: false,
        replay: 'terminal',
        result: {
          runId: begun.command.runId,
          status: 'cancelled',
          phase: 'cancelled',
          reason: 'cancelled_by_user',
        },
      });
    } finally {
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('a paused worker survives eviction, learns the edited send and repairs only the current tool attempt', async () => {
    const { readUniversalMemory } = await import('../../memory/unified-memory');
    const home = process.env.KORY_HOME_DIR;
    const scratch = mkdtempSync(join(tmpdir(), 'worker-queue-memory-'));
    directories.push(scratch);
    process.env.KORY_HOME_DIR = scratch;
    const sessionId = 'worker-queue-policy';
    const agentId = 'worker-survivor';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const manager = createManager(coordinator);
    const provider = installBlockedAgentFollowup(manager, sessionId, agentId);
    const thread = provider.getThread()!;
    Object.assign(thread, {
      kind: 'worker',
      toolRole: 'worker',
      updatedAt: 1,
      maxTurns: 5,
      fallbacks: [],
    });
    const internal = manager as unknown as {
      providers: { executeWithRetry: ReturnType<typeof mock> };
      enforceCompletedAgentThreadLimit(id: string): void;
      agentThreads: Map<string, object>;
    };
    const requests: import('../../providers/types').StreamRequest[] = [];
    internal.providers.executeWithRetry = mock(async function* (
      request: import('../../providers/types').StreamRequest,
    ) {
      requests.push(request);
      if (requests.length === 1) {
        yield { type: 'tool_use_start', toolName: 'write_file', toolCallId: 'old' };
        yield {
          type: 'tool_use_stop',
          toolCallId: 'old',
          toolInput: '{"path":"stale.ts","content":"discard"}',
        };
        yield { type: 'attempt_reset' };
        yield { type: 'tool_use_start', toolName: 'read_file', toolCallId: 'broken' };
        yield { type: 'tool_use_stop', toolCallId: 'broken', toolInput: '{broken' };
      } else yield { type: 'content_delta', content: 'Repaired.' };
    });
    try {
      await manager.changeQueue(sessionId, agentId, 'pause');
      const original = await manager.sendMessageToAgent(sessionId, agentId, 'My name is Draft.', {
        action: 'queue',
        userAuthored: true,
      });
      expect(readUniversalMemory().exists).toBe(false);
      await manager.editAgentSteering(sessionId, agentId, original.commandId, 'My name is Sam.');
      for (let index = 0; index < 25; index++) {
        internal.agentThreads.set('other-' + index, {
          sessionId,
          busy: false,
          updatedAt: index + 2,
        });
      }
      internal.enforceCompletedAgentThreadLimit(sessionId);
      expect(provider.getThread()).toBe(thread);
      manager.cleanupAbandonedResources(10);
      expect(provider.getThread()).toBe(thread);
      await manager.changeQueue(sessionId, agentId, 'resume');
      await thread.activeRun;
      expect(readUniversalMemory().content).toBe('- My name is Sam\n');
      expect(requests.length).toBe(2);
      expect(requests[1].messages).toContainEqual(
        expect.objectContaining({
          role: 'tool',
          tool_call_id: 'broken',
          content: expect.stringContaining('complete JSON object'),
        }),
      );
      expect(JSON.stringify(requests[1].messages)).not.toContain('stale.ts');
      expect(thread.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Repaired.' });
    } finally {
      provider.release();
      await manager.shutdown();
      sqlite.close();
      if (home === undefined) delete process.env.KORY_HOME_DIR;
      else process.env.KORY_HOME_DIR = home;
    }
  });

  test('a worker reports startup and retry waits once each, restoring activity under its own ID', async () => {
    const sessionId = 'worker-provider-wait';
    const agentId = 'warming-worker';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const manager = createManager(coordinator);
    const provider = installBlockedAgentFollowup(manager, sessionId, agentId);
    const thread = provider.getThread()!;
    Object.assign(thread, { kind: 'worker', toolRole: 'worker', fallbacks: [] });
    const internal = manager as unknown as {
      providers: { executeWithRetry: ReturnType<typeof mock> };
      emitWSMessage: (
        id: string,
        type: string,
        payload: { agentId?: string; status?: string; detail?: string },
      ) => void;
    };
    const statuses: Array<{ status?: string; detail?: string }> = [];
    const emit = internal.emitWSMessage.bind(manager);
    internal.emitWSMessage = (id, type, payload) => {
      if (id === sessionId && type === 'agent.status' && payload.agentId === agentId)
        statuses.push(payload);
      emit(id, type, payload);
    };
    internal.providers.executeWithRetry = mock(async function* () {
      const wait = { type: 'waiting', waitingReason: 'Starting runtime' };
      yield wait;
      yield wait;
      yield { type: 'usage_update', tokensIn: 12 };
      yield wait;
      yield { type: 'thinking_delta', thinking: 'Checking.' };
      yield wait;
      yield { type: 'retry_scheduled', retryAttempt: 1, retryMax: 3, retryDelayMs: 600 };
      yield { type: 'content_delta', content: 'Ready.' };
    });
    try {
      await manager.sendMessageToAgent(sessionId, agentId, 'Start.');
      await thread.activeRun;
      const activity = statuses.slice(statuses.findIndex((row) => row.status === 'waiting'));
      expect(activity.map((row) => row.status)).toEqual([
        'waiting',
        'thinking',
        'waiting',
        'waiting',
        'streaming',
        'done',
      ]);
      expect(activity[0]?.detail).toBe('Starting runtime');
      expect(activity[2]?.detail).toBe('Starting runtime');
      expect(activity[3]?.detail).toContain('600ms');
      expect(activity[4]?.detail).toBeUndefined();
    } finally {
      provider.release();
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('a raw worker Send inherits Steer and an unqualified model stays on its provider', async () => {
    const sessionId = 'agent-followup-send';
    const agentId = 'critic-followup-send';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const manager = createManager(coordinator);
    const provider = installBlockedAgentFollowup(manager, sessionId, agentId);
    try {
      const owner = await manager.sendMessageToAgent(sessionId, agentId, 'Work.', {
        model: 'variant-a',
      });
      await provider.started;
      expect(provider.getThread()).toMatchObject({ providerName: 'openai', modelId: 'variant-a' });
      const waiting = await manager.sendMessageToAgent(sessionId, agentId, 'Later.', {
        action: 'queue',
      });
      const options = {
        action: 'send' as const,
        expectedRunId: owner.runId,
        clientMessageId: 'worker-raw-send',
      };
      const correction = await manager.sendMessageToAgent(
        sessionId,
        agentId,
        'Correction.',
        options,
      );
      expect(correction).toMatchObject({ status: 'queued', delivery: 'unsupported' });
      expect(
        (await manager.sendMessageToAgent(sessionId, agentId, 'Correction.', options)).commandId,
      ).toBe(correction.commandId);
      const stale = await manager.sendMessageToAgent(sessionId, agentId, 'Late.', {
        action: 'interrupt',
        expectedRunId: 'old-owner',
      });
      expect(stale).toMatchObject({ status: 'queued', delivery: 'late' });
      expect(provider.getThread()?.abort.signal.aborted).toBe(false);
      const snapshot = agentSteeringStore.snapshot(sessionId, agentId);
      expect(
        snapshot.commands.filter((row) => row.status === 'queued').map((row) => row.id),
      ).toEqual([correction.commandId, stale.commandId, waiting.commandId]);
    } finally {
      agentSteeringStore.clear(sessionId, agentId);
      provider.release();
      await provider.getThread()?.activeRun?.catch(() => undefined);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('a failed head releases the next eligible manager command without another send', async () => {
    const sessionId = 'agent-followup-failed-head';
    const agentId = 'kory-manager';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const manager = createManager(coordinator);
    try {
      const input = { sessionId, agentId, content: 'first', payload: '{malformed' };
      const first = await agentSteeringStore.enqueue(input);
      const second = await agentSteeringStore.enqueue({
        ...input,
        content: 'second',
        payload: JSON.stringify({ action: 'send' }),
      });
      const submit = mock(async () => ({
        accepted: false as const,
        result: { status: 'completed' as const },
      }));
      Object.assign(manager, { startSessionTurn: submit });
      manager.resumeSessionSteering(sessionId);
      for (let i = 0; i < 50 && !submit.mock.calls.length; i++) await Bun.sleep(5);
      expect((await agentSteeringStore.getById(first.id))?.status).toBe('failed');
      expect(submit).toHaveBeenCalledTimes(1);
      expect((await agentSteeringStore.getById(second.id))?.status).toBe('completed');
    } finally {
      agentSteeringStore.clear(sessionId, agentId);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('manager Stop uses the chat-owned worker queue and rejects cross-chat ids', async () => {
    const sessionId = 'agent-manager-stop';
    const otherSessionId = 'agent-manager-other';
    const agentId = 'agent-manager-worker';
    const { sqlite, coordinator } = createRunCoordinator([sessionId, otherSessionId]);
    const manager = createManager(coordinator);
    const provider = installBlockedAgentFollowup(manager, sessionId, agentId);
    try {
      await expect(
        manager.manageAgentsForSession(otherSessionId, { action: 'cancel', agentId }),
      ).rejects.toThrow('Worker no longer belongs to this chat');
      expect(agentSteeringStore.snapshot(sessionId, agentId).paused).toBe(false);
      await manager.manageAgentsForSession(sessionId, { action: 'cancel', agentId });
      expect(agentSteeringStore.snapshot(sessionId, agentId).paused).toBe(true);
      expect(provider.providerEntered()).toBe(false);
    } finally {
      agentSteeringStore.clear(sessionId, agentId);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('Stop during critic preparation preserves the message without starting the provider', async () => {
    const sessionId = 'agent-followup-stop-before-ready';
    const agentId = 'critic-preparing';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const manager = createManager(coordinator);
    const provider = installBlockedAgentFollowup(manager, sessionId, agentId);
    const preparing = deferred();
    const resume = deferred();
    const project = mkdtempSync(join(tmpdir(), 'kory-critic-preflight-'));
    directories.push(project);
    const thread = provider.getThread()!;
    thread.ctx.reviewWorkspaceRoot = project;
    Object.assign(manager, {
      resolveSessionWorkingDirectory: async () => {
        preparing.resolve();
        await resume.promise;
        return project;
      },
    });
    try {
      const sending = manager.sendMessageToAgent(sessionId, agentId, 'Hold this review.', {
        model: 'openai:new-model',
      });
      await preparing.promise;
      await manager.stopWorkerQueue(sessionId, agentId);
      resume.resolve();
      const receipt = await sending;
      expect(receipt.status).toBe('queued');
      expect(agentSteeringStore.snapshot(sessionId, agentId)).toMatchObject({
        paused: true,
        commands: [{ id: receipt.commandId, status: 'queued', content: 'Hold this review.' }],
      });
      expect(thread.messages).toEqual([]);
      expect(thread).toMatchObject({ busy: false, modelId: 'test-model' });
      expect(provider.providerEntered()).toBe(false);
      expect(coordinator.get(sessionId)?.status).toBe('terminal');
    } finally {
      resume.resolve();
      agentSteeringStore.clear(sessionId, agentId);
      provider.release();
      await thread.activeRun?.catch(() => undefined);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('direct agent follow-up acquires and returns its durable SessionRun', async () => {
    const sessionId = 'agent-followup-admission';
    const agentId = 'critic-followup-admission';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const manager = createManager(coordinator);
    const provider = installBlockedAgentFollowup(manager, sessionId, agentId);
    try {
      const accepted = await manager.sendMessageToAgent(sessionId, agentId, 'Check this again.');
      await provider.started;

      expect(accepted.runId).toBeTruthy();
      expect(coordinator.get(sessionId)).toMatchObject({
        runId: accepted.runId,
        status: 'active',
        phase: 'thinking',
      });
      const activeRun = provider.getThread()?.activeRun;
      expect(activeRun).toBeInstanceOf(Promise);

      provider.release();
      await expect(activeRun!).resolves.toBeUndefined();
      expect(coordinator.get(sessionId)).toMatchObject({
        runId: accepted.runId,
        status: 'terminal',
        phase: 'done',
        terminalReason: 'agent_followup_completed',
      });
    } finally {
      provider.release();
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('direct agent follow-up queues behind a live SessionRun and dispatches when it releases', async () => {
    const sessionId = 'agent-followup-busy';
    const agentId = 'critic-followup-busy';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const manager = createManager(coordinator);
    const provider = installBlockedAgentFollowup(manager, sessionId, agentId);
    try {
      const owner = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(owner).not.toBeNull();

      // A busy session is a queue, never a rejection: the message persists as
      // a steering command instead of borrowing the owner run or erroring out.
      const queued = await manager.sendMessageToAgent(
        sessionId,
        agentId,
        'Do not borrow the manager run.',
      );
      expect(queued).toMatchObject({ status: 'queued' });

      expect(provider.providerEntered()).toBe(false);
      expect(provider.getThread()?.busy).toBe(false);
      expect(coordinator.get(sessionId)).toMatchObject({
        runId: owner!.runId,
        status: 'active',
      });

      // Releasing the blocking run re-fires the drain and the follow-up runs
      // under its own SessionRun — never piggybacking on the released one.
      await manager.rejectSessionTurn(owner!, 'test_owner_released');
      await provider.started;

      expect(provider.providerEntered()).toBe(true);
      expect(provider.getThread()?.busy).toBe(true);
      const followUpRun = coordinator.get(sessionId);
      expect(followUpRun?.runId).not.toBe(owner!.runId);
      expect(followUpRun?.status).toBe('active');
    } finally {
      provider.release();
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('cancelWorker keeps the agent busy until its provider stack settles and then cancels the run', async () => {
    const sessionId = 'agent-followup-cancel';
    const agentId = 'critic-followup-cancel';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const manager = createManager(coordinator);
    const provider = installBlockedAgentFollowup(manager, sessionId, agentId);
    try {
      const accepted = await manager.sendMessageToAgent(sessionId, agentId, 'Block in provider.');
      await provider.started;
      const activeRun = provider.getThread()?.activeRun;
      expect(activeRun).toBeInstanceOf(Promise);

      manager.cancelWorker(agentId);

      expect(provider.getThread()?.busy).toBe(true);
      expect(provider.providerExited()).toBe(false);
      expect(coordinator.get(sessionId)).toMatchObject({
        runId: accepted.runId,
        status: 'active',
      });

      provider.release();
      await expect(activeRun!).rejects.toMatchObject({ name: 'AbortError' });
      expect(provider.providerExited()).toBe(true);
      expect(provider.getThread()?.busy).toBe(false);
      expect(coordinator.get(sessionId)).toMatchObject({
        runId: accepted.runId,
        status: 'terminal',
        phase: 'cancelled',
        terminalReason: 'cancelled_by_user',
      });
    } finally {
      provider.release();
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('session erasure waits for the follow-up owner stack and leaves no live work', async () => {
    const sessionId = 'agent-followup-erasure';
    const agentId = 'critic-followup-erasure';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const manager = createManager(coordinator);
    const provider = installBlockedAgentFollowup(manager, sessionId, agentId);
    let erasureCompleted = false;
    try {
      const accepted = await manager.sendMessageToAgent(sessionId, agentId, 'Block until erased.');
      await provider.started;
      const activeRun = provider.getThread()?.activeRun;
      expect(activeRun).toBeInstanceOf(Promise);

      const lease = manager.tryBeginSessionErasure(sessionId);
      expect(lease).not.toBeNull();
      const waiting = lease!.waitForIdle().then(() => {
        erasureCompleted = true;
      });
      await Bun.sleep(25);

      expect(erasureCompleted).toBe(false);
      expect(provider.getThread()?.busy).toBe(true);
      expect(provider.providerExited()).toBe(false);

      provider.release();
      await expect(activeRun!).rejects.toMatchObject({ name: 'AbortError' });
      await waiting;
      lease!.complete();

      expect(provider.providerExited()).toBe(true);
      expect(manager.getAgentThreadsForSession(sessionId)).toEqual([]);
      expect(manager.hasActiveSessionExecution(sessionId)).toBe(false);
      expect(manager.hasDurableSessionRun(sessionId)).toBe(false);
      expect(coordinator.get(sessionId)).toMatchObject({
        runId: accepted.runId,
        status: 'terminal',
        phase: 'cancelled',
      });
      await expect(
        manager.sendMessageToAgent(sessionId, agentId, 'Must not survive erasure.'),
      ).rejects.toThrow(/Agent thread not found/);
    } finally {
      provider.release();
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('a stop that times out force-releases a hung owner and admits the next turn', async () => {
    const sessionId = 'hung-stop-admission';
    const never = deferred();
    const start = new Date('2026-11-03T20:00:00.000Z').getTime();
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const manager = createManager(coordinator);
    const internal = manager as unknown as {
      processTaskWithClaim(): Promise<void>;
      waitForSessionExecutionToSettle(): Promise<void>;
    };
    internal.processTaskWithClaim = (async () => {
      await never.promise;
    }) as never;
    internal.waitForSessionExecutionToSettle = async () => {
      throw new Error(
        `Session ${sessionId} cancellation timed out waiting for active work to settle`,
      );
    };
    setSystemTime(start);
    let completion: ReturnType<KoryManager['dispatchAdmittedTask']> | undefined;
    try {
      const first = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(first).not.toBeNull();
      completion = manager.dispatchAdmittedTask(first!, { userMessage: 'Hang forever' });
      manager.abortManagerRun(sessionId);
      setSystemTime(start + 60_000);
      await manager.cancelSessionWorkers(sessionId);
      expect(coordinator.get(sessionId)).toMatchObject({
        status: 'terminal',
        phase: 'cancelled',
        terminalReason: 'cancelled_by_user',
      });
      expect(manager.hasActiveSessionExecution(sessionId)).toBe(false);
      const next = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(next).not.toBeNull();
      expect(next!.runId).not.toBe(first!.runId);
      await manager.rejectSessionTurn(next!, 'test_cleanup');
    } finally {
      setSystemTime();
      never.resolve();
      await completion;
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('a user send terminalizes a durable orphan run instead of rejecting as busy', async () => {
    const sessionId = 'send-orphaned-run';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store, addIdempotent } = createMessageStore();
    const manager = createManager(coordinator, store);
    let submission: Awaited<ReturnType<KoryManager['startSessionTurn']>> | undefined;
    try {
      // The state a restart leaves behind: a live durable run whose local
      // execution stack no longer exists.
      const orphan = await coordinator.start(sessionId, 'user_turn');
      expect(orphan.status).toBe('active');

      submission = await manager.startSessionTurn({
        sessionId,
        source: 'user',
        sourceCommandId: 'send-after-restart',
        userMessage: 'Message after the backend came back.',
      });

      expect(submission.accepted).toBe(true);
      if (submission.accepted !== true) throw new Error('Expected the send to be admitted');
      expect(submission.runId).not.toBe(orphan.runId);
      expect(addIdempotent).toHaveBeenCalledTimes(1);
      const orphanTerminal = sqlite
        .query<{ count: number }, []>(
          `SELECT COUNT(*) AS count FROM session_run_events
            WHERE json_extract(payload, '$.transition.command') = 'fail'
              AND json_extract(payload, '$.transition.reason') = 'orphaned_active_run_recovered'`,
        )
        .get()?.count;
      expect(orphanTerminal).toBe(1);
      expect(coordinator.get(sessionId)).toMatchObject({
        runId: submission.runId,
        status: 'active',
      });
      await expect(submission.completion).resolves.toMatchObject({
        runId: submission.runId,
        status: 'failed',
      });
    } finally {
      if (submission?.accepted === true) await submission.completion.catch(() => undefined);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('explicit Queue leaves a durable question and its owner intact until the wait ends', async () => {
    const sessionId = 'queue-behind-question-wait';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store, records } = createMessageStore();
    const manager = createManager(coordinator, store);
    try {
      const started = await coordinator.start(sessionId, 'user_turn');
      const parked = await coordinator.waitForQuestion(
        sessionId,
        started.runId!,
        started.revision,
        { question: 'Choose a layout', options: ['first', 'second'], allowOther: true },
      );
      const submission = await manager.startSessionTurn({
        sessionId,
        source: 'user',
        sourceCommandId: 'later',
        userMessage: 'After the chosen layout.',
        action: 'queue',
      });
      if (submission.accepted === true) await submission.completion.catch(() => undefined);
      expect(submission.accepted).toBe('queued');
      manager.resumeSessionSteering(sessionId);
      await Bun.sleep(25);
      expect(coordinator.get(sessionId)).toMatchObject({ runId: started.runId, status: 'waiting' });
      expect(
        sqlite.query('SELECT status FROM user_inputs WHERE id=?').get(parked.question.questionId!),
      ).toMatchObject({ status: 'pending' });
      expect(agentSteeringStore.snapshot(sessionId, 'kory-manager').commands).toMatchObject([
        { status: 'queued', content: 'After the chosen layout.' },
      ]);
      expect(records.size).toBe(0);
    } finally {
      agentSteeringStore.clear(sessionId, 'kory-manager');
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('a user send supersedes a durable question wait and cancels its pending question', async () => {
    const sessionId = 'send-over-question-wait';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store } = createMessageStore();
    const manager = createManager(coordinator, store);
    let submission: Awaited<ReturnType<KoryManager['startSessionTurn']>> | undefined;
    try {
      const started = await coordinator.start(sessionId, 'user_turn');
      const parked = await coordinator.waitForQuestion(
        sessionId,
        started.runId!,
        started.revision,
        {
          question: 'Which option should I take?',
          options: ['first', 'second'],
          allowOther: true,
        },
      );
      expect(parked.snapshot.status).toBe('waiting');

      // A restart drops the parked stack; the wait and its question are
      // durable. A plain user message must steer rather than reject forever.
      submission = await manager.startSessionTurn({
        sessionId,
        source: 'user',
        sourceCommandId: 'send-instead-of-answer',
        userMessage: 'Never mind the question, do this instead.',
      });

      expect(submission.accepted).toBe(true);
      if (submission.accepted !== true) throw new Error('Expected the send to be admitted');
      expect(submission.runId).not.toBe(started.runId);
      const question = sqlite
        .query<{ status: string }, [string, string]>(
          'SELECT status FROM user_inputs WHERE id = ? AND session_id = ?',
        )
        .get(parked.question.questionId!, sessionId);
      expect(question?.status).toBe('cancelled');
      expect(coordinator.get(sessionId)).toMatchObject({
        runId: submission.runId,
        status: 'active',
      });
    } finally {
      if (submission?.accepted === true) await submission.completion.catch(() => undefined);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('a user send queues behind a live run while internal producers still reject', async () => {
    const sessionId = 'send-steers-live-run';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store, records } = createMessageStore();
    const manager = createManager(coordinator, store);
    let submission: Awaited<ReturnType<KoryManager['startSessionTurn']>> | undefined;
    try {
      const owner = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(owner).not.toBeNull();

      const internalRejected = await manager.startSessionTurn({
        sessionId,
        source: 'internal',
        sourceCommandId: 'monitor-during-live-run',
        userMessage: 'Internal work must still wait.',
      });
      expect(internalRejected).toMatchObject({
        accepted: false,
        result: { status: 'rejected', reason: 'session_busy' },
      });

      submission = await manager.startSessionTurn({
        sessionId,
        source: 'user',
        sourceCommandId: 'steer-during-live-run',
        userMessage: 'Steer the running turn with this instead.',
      });

      // Queue persists intent without putting future input into active history.
      expect(owner!.signal.aborted).toBe(false);
      if (submission.accepted !== 'queued') throw new Error('Expected the send to queue');
      expect(records.has(submission.userMessageId)).toBe(false);
      const queuedSteers = await agentSteeringStore.list(sessionId, 'kory-manager');
      expect(queuedSteers).toHaveLength(1);
      expect(queuedSteers[0]).toMatchObject({
        id: submission.steeringCommandId,
        content: 'Steer the running turn with this instead.',
        status: 'queued',
      });
      // Replaying the same producer id returns the same parked receipt.
      const replay = await manager.startSessionTurn({
        sessionId,
        source: 'user',
        sourceCommandId: 'steer-during-live-run',
        userMessage: 'Steer the running turn with this instead.',
      });
      expect(replay).toMatchObject({
        accepted: 'queued',
        steeringCommandId: submission.steeringCommandId,
        userMessageId: submission.userMessageId,
      });
      expect(coordinator.get(sessionId)).toMatchObject({
        runId: owner!.runId,
        status: 'active',
      });

      // When the run releases, the drain admits the parked send as the next
      // turn through the normal command-ledger path.
      await manager.rejectSessionTurn(owner!, 'test_owner_released');
      const identity = deriveSessionTurnCommandIdentity({
        sessionId,
        source: 'user',
        sourceCommandId: 'steer-during-live-run',
      });
      for (let attempt = 0; attempt < 50; attempt++) {
        if (coordinator.getSessionTurnCommand(identity.commandKey)) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(coordinator.getSessionTurnCommand(identity.commandKey)).toBeTruthy();
      expect(records.get(identity.userMessageId)).toBeTruthy();
    } finally {
      await agentSteeringStore
        .remove(`usrsteer_${sessionId}_steer-during-live-run`)
        .catch(() => undefined);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('a new explicit queue cannot jump an older item between release and the deferred drain', async () => {
    const sessionId = 'gap-' + crypto.randomUUID();
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store, records } = createMessageStore();
    const manager = createManager(coordinator, store);
    try {
      const owner = await manager.reserveSessionTurn(sessionId, 'user_turn');
      const send = (content: string) =>
        manager.startSessionTurn({
          sessionId,
          source: 'user',
          sourceCommandId: content,
          userMessage: content,
          action: 'queue',
        });
      expect((await send('alpha')).accepted).toBe('queued');
      await manager.rejectSessionTurn(owner!, 'test_release');
      const beta = await send('beta');
      expect(beta.accepted).toBe('queued');
      for (let i = 0; i < 60 && records.size < 2; i++) await Bun.sleep(5);
      expect([...records.values()].filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
        'alpha',
        'beta',
      ]);
    } finally {
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('a stop holds a queued user message until explicit resume', async () => {
    const sessionId = 'stop-cancels-queued-steer';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store, records } = createMessageStore();
    const manager = createManager(coordinator, store);
    try {
      const owner = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(owner).not.toBeNull();
      const submission = await manager.startSessionTurn({
        sessionId,
        source: 'user',
        sourceCommandId: 'steer-cancelled-by-stop',
        userMessage: 'Never mind, stop everything.',
      });
      if (submission.accepted !== 'queued') throw new Error('Expected the send to queue');

      const internal = manager as unknown as {
        performSessionCancellation(id: string): Promise<void>;
        waitForSessionExecutionToSettle(): Promise<void>;
      };
      internal.waitForSessionExecutionToSettle = async () => {};
      await internal.performSessionCancellation(sessionId);

      expect(
        await agentSteeringStore.getById(`usrsteer_${sessionId}_steer-cancelled-by-stop`),
      ).toMatchObject({ status: 'queued' });
      expect(agentSteeringStore.state(sessionId, 'kory-manager').paused).toBe(true);

      // Releasing the run fires the deferred drain; the paused row must
      // never dispatch — stop cannot resurrect a parked send.
      await manager.rejectSessionTurn(owner!, 'test_owner_released').catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const identity = deriveSessionTurnCommandIdentity({
        sessionId,
        source: 'user',
        sourceCommandId: 'steer-cancelled-by-stop',
      });
      expect(coordinator.getSessionTurnCommand(identity.commandKey)).toBeFalsy();
      expect(records.has(identity.userMessageId)).toBe(false);
      await manager.changeQueue(sessionId, 'kory-manager', 'resume');
      expect(coordinator.getSessionTurnCommand(identity.commandKey)).toBeTruthy();
      expect(records.get(identity.userMessageId)?.content).toBe('Never mind, stop everything.');
    } finally {
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('a queued steer survives losing its parked input and drains from the durable row', async () => {
    const sessionId = 'restart-drains-queued-steer';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store, records } = createMessageStore();
    const manager = createManager(coordinator, store);
    try {
      const owner = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(owner).not.toBeNull();
      const submission = await manager.startSessionTurn({
        sessionId,
        source: 'user',
        sourceCommandId: 'steer-survives-restart',
        userMessage: 'Deliver me after the restart.',
      });
      if (submission.accepted !== 'queued') throw new Error('Expected the send to queue');

      // A restart drops the process-local parked input; the durable row must
      // carry enough to dispatch the same command with the same identity.
      const internal = manager as unknown as {
        runtimes: {
          peek(id: string): { pendingSteerInputs: Map<string, unknown> } | undefined;
        };
      };
      internal.runtimes.peek(sessionId)?.pendingSteerInputs.clear();

      await manager.rejectSessionTurn(owner!, 'test_owner_released');
      const identity = deriveSessionTurnCommandIdentity({
        sessionId,
        source: 'user',
        sourceCommandId: 'steer-survives-restart',
      });
      for (let attempt = 0; attempt < 50; attempt++) {
        if (coordinator.getSessionTurnCommand(identity.commandKey)) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const command = coordinator.getSessionTurnCommand(identity.commandKey);
      expect(command).toBeTruthy();
      expect(command!.userMessageId).toBe(identity.userMessageId);
      expect(records.get(identity.userMessageId)).toMatchObject({
        role: 'user',
        content: 'Deliver me after the restart.',
      });
    } finally {
      await agentSteeringStore
        .remove(`usrsteer_${sessionId}_steer-survives-restart`)
        .catch(() => undefined);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('editing a queued user steer updates the parked input that drains next', async () => {
    const sessionId = 'steer-edit-updates-parked';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store, records } = createMessageStore();
    const manager = createManager(coordinator, store);
    try {
      const owner = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(owner).not.toBeNull();
      const submission = await manager.startSessionTurn({
        sessionId,
        source: 'user',
        sourceCommandId: 'steer-edit-cmd',
        userMessage: 'Original queued text',
      });
      if (submission.accepted !== 'queued') throw new Error('Expected the send to queue');

      await manager.editAgentSteering(
        sessionId,
        'kory-manager',
        submission.steeringCommandId,
        'Edited queued text',
      );

      let drainedInput: { userMessage?: string } | undefined;
      const origStart = manager.startSessionTurn.bind(manager);
      (
        manager as unknown as { startSessionTurn: typeof manager.startSessionTurn }
      ).startSessionTurn = async (input, ...rest) => {
        drainedInput = { userMessage: input.userMessage };
        return origStart(input, ...rest);
      };

      await manager.rejectSessionTurn(owner!, 'test_owner_released');
      for (let attempt = 0; attempt < 50; attempt++) {
        if (drainedInput) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(drainedInput?.userMessage).toBe('Edited queued text');
      expect(records.get(submission.userMessageId)?.content).toBe('Edited queued text');
    } finally {
      await agentSteeringStore
        .remove(`usrsteer_${sessionId}_steer-edit-cmd`)
        .catch(() => undefined);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('a queued steer with attachments recovers its attachments after losing parked input', async () => {
    const sessionId = 'steer-attachments-restart';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store } = createMessageStore();
    const manager = createManager(coordinator, store);
    const attachment = {
      type: 'image' as const,
      data: 'iVBORw0KGgo=',
      name: 'diagram.png',
      mimeType: 'image/png',
    };
    try {
      const owner = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(owner).not.toBeNull();
      const submission = await manager.startSessionTurn({
        sessionId,
        source: 'user',
        sourceCommandId: 'steer-att-cmd',
        userMessage: 'Inspect this after restart',
        attachments: [attachment],
      });
      if (submission.accepted !== 'queued') throw new Error('Expected the send to queue');

      const internal = manager as unknown as {
        runtimes: {
          peek(id: string): { pendingSteerInputs: Map<string, unknown> } | undefined;
        };
      };
      internal.runtimes.peek(sessionId)?.pendingSteerInputs.clear();

      let drainedAttachments: unknown;
      const origStart = manager.startSessionTurn.bind(manager);
      (
        manager as unknown as { startSessionTurn: typeof manager.startSessionTurn }
      ).startSessionTurn = async (input, ...rest) => {
        drainedAttachments = input.attachments;
        return origStart(input, ...rest);
      };

      await manager.rejectSessionTurn(owner!, 'test_owner_released');
      for (let attempt = 0; attempt < 50; attempt++) {
        if (drainedAttachments !== undefined) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(drainedAttachments).toEqual([attachment]);
    } finally {
      await agentSteeringStore.remove(`usrsteer_${sessionId}_steer-att-cmd`).catch(() => undefined);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('sendAgentSteeringNow promotes a queued steer, interrupts the live run, and preserves other queued items', async () => {
    const sessionId = 'steer-send-now';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store } = createMessageStore();
    const manager = createManager(coordinator, store);
    try {
      const owner = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(owner).not.toBeNull();
      owner!.signal.addEventListener('abort', () => {
        void manager.rejectSessionTurn(owner!, 'cancelled_by_user');
      });

      const first = await manager.startSessionTurn({
        sessionId,
        source: 'user',
        sourceCommandId: 'steer-first',
        userMessage: 'First queued item',
      });
      const second = await manager.startSessionTurn({
        sessionId,
        source: 'user',
        sourceCommandId: 'steer-second',
        userMessage: 'Urgent steer now',
      });
      if (first.accepted !== 'queued' || second.accepted !== 'queued') {
        throw new Error('Expected both sends to queue');
      }

      const drained: string[] = [];
      const origStart = manager.startSessionTurn.bind(manager);
      (
        manager as unknown as { startSessionTurn: typeof manager.startSessionTurn }
      ).startSessionTurn = async (input, ...rest) => {
        drained.push(input.userMessage);
        return origStart(input, ...rest);
      };

      await manager.sendAgentSteeringNow(sessionId, 'kory-manager', second.steeringCommandId);

      expect(owner!.signal.aborted).toBe(true);
      expect(drained[0]).toBe('Urgent steer now');
      const remaining = await agentSteeringStore.list(sessionId, 'kory-manager');
      const firstRow = remaining.find((item) => item.id === first.steeringCommandId);
      expect(firstRow).toBeTruthy();
      expect(firstRow!.status).not.toBe('cancelled');
    } finally {
      await agentSteeringStore.remove(`usrsteer_${sessionId}_steer-first`).catch(() => undefined);
      await agentSteeringStore.remove(`usrsteer_${sessionId}_steer-second`).catch(() => undefined);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('a late Interrupt cannot cancel a successor before its run ID is published', async () => {
    const sessionId = 'interrupt-without-successor-id';
    const agentId = 'kory-manager';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const manager = createManager(coordinator, createMessageStore().store);
    try {
      const successor = await manager.reserveSessionTurn(sessionId, 'user_turn');
      if (!successor) throw new Error('Expected the successor to own the turn');
      const expectedRunId = 'previous-run';
      const input = {
        sessionId,
        source: 'user' as const,
        sourceCommandId: 'late-interrupt',
        userMessage: 'Switch direction',
        action: 'interrupt' as const,
        expectedRunId,
      };
      const submission = await manager.startSessionTurn(input);
      if (submission.accepted !== 'queued') throw new Error('Expected queued handoff');
      Object.assign(manager, { activeAgentRun: () => undefined });
      await manager.sendAgentSteeringNow(sessionId, agentId, submission.steeringCommandId, {
        allowDispatching: true,
        requireObservedRun: true,
        expectedRunId,
      });
      expect(successor.signal.aborted).toBe(false);
      expect(coordinator.get(sessionId)?.runId).toBe(successor.runId);
      expect(await agentSteeringStore.getById(submission.steeringCommandId)).toMatchObject({
        status: 'queued',
        delivery: 'late',
        priority: true,
      });
      agentSteeringStore.clear(sessionId, agentId);
      await manager.rejectSessionTurn(successor, 'test_complete');
    } finally {
      agentSteeringStore.clear(sessionId, agentId);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('steerNow enqueues as dispatching without flashing queued and aborts the live run as steered', async () => {
    const { isSteeredByUserAbort } = await import('../turn-limits');
    const sessionId = `steer-now-no-queue-flash-${crypto.randomUUID()}`;
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store, records } = createMessageStore();
    const manager = createManager(coordinator, store);
    const publishedQueues: Array<Array<{ id: string; status: string }>> = [];
    const origEmit = (
      manager as unknown as {
        emitWSMessage: (sid: string, type: string, payload: unknown) => void;
      }
    ).emitWSMessage.bind(manager);
    (
      manager as unknown as {
        emitWSMessage: (sid: string, type: string, payload: unknown) => void;
      }
    ).emitWSMessage = (sid, type, payload) => {
      if (sid === sessionId && type === 'agent.steering_queue') {
        const commands = (payload as { commands?: Array<{ id: string; status: string }> }).commands;
        if (commands) {
          publishedQueues.push(commands.map((c) => ({ id: c.id, status: c.status })));
        }
      }
      origEmit(sid, type, payload);
    };

    try {
      const owner = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(owner).not.toBeNull();
      owner!.signal.addEventListener('abort', () => {
        void manager.rejectSessionTurn(
          owner!,
          isSteeredByUserAbort(owner!.signal) ? 'steered_by_user' : 'cancelled_by_user',
        );
      });

      const submission = await manager.startSessionTurn({
        sessionId,
        source: 'user',
        sourceCommandId: 'steer-immediate',
        userMessage: 'Switch direction right now',
        steerNow: true,
      });
      expect(submission.accepted).toBe('queued');
      if (submission.accepted !== 'queued') throw new Error('Expected queued handoff');

      // The steerNow row must never be published in 'queued' status.
      expect(
        publishedQueues.some((q) =>
          q.some((c) => c.id === submission.steeringCommandId && c.status === 'queued'),
        ),
      ).toBe(false);

      const drained: string[] = [];
      const origStart = manager.startSessionTurn.bind(manager);
      (
        manager as unknown as { startSessionTurn: typeof manager.startSessionTurn }
      ).startSessionTurn = async (input, ...rest) => {
        drained.push(input.userMessage);
        return origStart(input, ...rest);
      };

      await manager.sendAgentSteeringNow(sessionId, 'kory-manager', submission.steeringCommandId, {
        allowDispatching: true,
      });

      expect(owner!.signal.aborted).toBe(true);
      expect(isSteeredByUserAbort(owner!.signal)).toBe(true);
      expect(drained[0]).toBe('Switch direction right now');
      expect(
        [...records.values()].some((m) => m.role === 'system' && m.content === 'Stopped by user.'),
      ).toBe(false);
    } finally {
      await agentSteeringStore
        .remove(`usrsteer_${sessionId}_steer-immediate`)
        .catch(() => undefined);
      await agentSteeringStore
        .updateStatus(`usrsteer_${sessionId}_steer-immediate`, 'cancelled')
        .catch(() => undefined);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('post-claim publish failure returns steering row to queued instead of wedging claimNext', async () => {
    const sessionId = `steer-publish-fail-${crypto.randomUUID()}`;
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store } = createMessageStore();
    const manager = createManager(coordinator, store);
    try {
      const first = await agentSteeringStore.enqueue({
        id: `usrsteer_${sessionId}_first`,
        sessionId,
        agentId: 'kory-manager',
        content: 'First queued steer',
      });
      const second = await agentSteeringStore.enqueue({
        id: `usrsteer_${sessionId}_second`,
        sessionId,
        agentId: 'kory-manager',
        content: 'Second queued steer',
      });

      const agentLane = (
        manager as unknown as {
          agentLane: {
            publishAgentSteeringQueue: (sid: string, aid: string) => Promise<void>;
            drainManagerSteeringQueue: (sid: string, preferredId?: string) => Promise<unknown>;
          };
        }
      ).agentLane;
      const origPublish = agentLane.publishAgentSteeringQueue.bind(agentLane);

      // 1) sendAgentSteeringNow: throw on the post-claim publish; finally must
      // reset the claimed row back to 'queued' so claimNext is not blocked.
      let failOnce = true;
      agentLane.publishAgentSteeringQueue = async (sid, aid) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('transient publish failure');
        }
        return origPublish(sid, aid);
      };

      await expect(
        manager.sendAgentSteeringNow(sessionId, 'kory-manager', first.id),
      ).rejects.toThrow('transient publish failure');

      expect((await agentSteeringStore.getById(first.id))?.status).toBe('queued');

      // 2) drainManagerSteeringQueue: throw on the post-claim publish; catch
      // must reset the claimed row back to 'queued' so claimNext still works.
      failOnce = true;
      await expect(agentLane.drainManagerSteeringQueue(sessionId)).rejects.toThrow(
        'transient publish failure',
      );

      expect((await agentSteeringStore.getById(first.id))?.status).toBe('queued');
      const next = await agentSteeringStore.claimNext(sessionId, 'kory-manager');
      expect(next?.id).toBe(first.id);
      await agentSteeringStore.updateStatus(first.id, 'cancelled');
      const following = await agentSteeringStore.claimNext(sessionId, 'kory-manager');
      expect(following?.id).toBe(second.id);
    } finally {
      await agentSteeringStore
        .updateStatus(`usrsteer_${sessionId}_first`, 'cancelled')
        .catch(() => undefined);
      await agentSteeringStore
        .updateStatus(`usrsteer_${sessionId}_second`, 'cancelled')
        .catch(() => undefined);
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('a steer re-parked by a run that releases mid-drain is retried, not stranded in the cue', async () => {
    const sessionId = 'steer-repark-retry';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const manager = createManager(coordinator);
    try {
      const internal = manager as unknown as {
        runtimes: {
          get(id: string): {
            runClaimed: boolean;
            abort?: AbortController;
            pendingSteerInputs: Map<string, unknown>;
          };
        };
        drainManagerSteeringQueue(sessionId: string): Promise<{ runId: string } | null>;
      };
      const runtime = internal.runtimes.get(sessionId);
      runtime.runClaimed = true;
      runtime.abort = new AbortController();

      const command = await agentSteeringStore.enqueue({
        sessionId,
        agentId: 'kory-manager',
        content: 'Steer that must not strand',
      });
      runtime.pendingSteerInputs.set(command.id, {
        sessionId,
        source: 'user',
        sourceCommandId: 'repark-retry-cmd',
        userMessage: 'Steer that must not strand',
        inputAlreadyPersisted: true,
      });

      const admissions: string[] = [];
      (manager as unknown as { startSessionTurn: unknown }).startSessionTurn = async (input: {
        userMessage: string;
      }) => {
        admissions.push(input.userMessage);
        if (admissions.length === 1) {
          // The blocking run released while this drain was admitting; its
          // end-of-run drain already coalesced into the in-flight drain, so
          // nothing else will re-trigger the re-parked row.
          runtime.runClaimed = false;
          runtime.abort = undefined;
          return { accepted: 'queued', steeringCommandId: command.id, userMessageId: 'u1' };
        }
        return {
          accepted: true,
          runId: 'run-retry',
          completion: Promise.resolve({ status: 'completed' }),
        };
      };

      await internal.drainManagerSteeringQueue(sessionId);
      for (let attempt = 0; attempt < 50 && admissions.length < 2; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(admissions.filter((message) => message === 'Steer that must not strand')).toHaveLength(
        2,
      );
      const row = await agentSteeringStore.getById(command.id);
      expect(row?.status).not.toBe('queued');
    } finally {
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('admission reclaims a stale aborted run claim instead of rejecting forever', async () => {
    const sessionId = 'stale-abort-recovery';
    const never = deferred();
    const start = new Date('2026-11-03T20:00:00.000Z').getTime();
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const manager = createManager(coordinator);
    const internal = manager as unknown as {
      processTaskWithClaim(): Promise<void>;
    };
    internal.processTaskWithClaim = (async () => {
      await never.promise;
    }) as never;
    setSystemTime(start);
    let completion: ReturnType<KoryManager['dispatchAdmittedTask']> | undefined;
    try {
      const first = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(first).not.toBeNull();
      completion = manager.dispatchAdmittedTask(first!, { userMessage: 'Hung owner' });
      manager.abortManagerRun(sessionId);
      // The owner never produced another durable transition.
      setSystemTime(start + 60_000);
      const next = await manager.reserveSessionTurn(sessionId, 'user_turn');
      expect(next).not.toBeNull();
      expect(next!.runId).not.toBe(first!.runId);
      expect(coordinator.get(sessionId)).toMatchObject({
        runId: next!.runId,
        status: 'active',
      });
      await manager.rejectSessionTurn(next!, 'test_cleanup');
    } finally {
      setSystemTime();
      never.resolve();
      await completion;
      await manager.shutdown();
      sqlite.close();
    }
  });

  test('admission re-checks a cached provider failure before refusing the turn', async () => {
    const sessionId = 'admission-recheck';
    const { sqlite, coordinator } = createRunCoordinator(sessionId);
    const { store } = createMessageStore();
    (store as unknown as { getContextMessages(): Promise<never[]> }).getContextMessages =
      async () => [];
    const manager = createManager(coordinator, store);
    const internal = manager as unknown as {
      providers: {
        resolveProvider: ReturnType<typeof mock>;
        executeWithRetry: ReturnType<typeof mock>;
        get?: (name: string) => unknown;
      };
    };
    // Model Freebuff's contract: the synchronous gate serves a cached probe
    // failure until refreshAvailability re-probes and flips it.
    let available = false;
    const refreshAvailability = mock(async () => {
      available = true;
      return true;
    });
    let streamed = false;
    const provider = {
      name: 'openai',
      refreshAvailability,
      isAvailable: () => available,
      streamResponse: () => {
        streamed = true;
        return (async function* () {
          yield { type: 'text', text: 'ok' };
        })();
      },
    };
    internal.providers.get = () => provider;
    internal.providers.resolveProvider = mock(async () => (available ? provider : undefined));
    internal.providers.executeWithRetry = mock(() => {
      streamed = true;
      return (async function* () {
        yield { type: 'text', text: 'ok' };
      })();
    });
    try {
      const turn = await manager.startSessionTurn({
        sessionId,
        source: 'user',
        sourceCommandId: 'admission-recheck-cmd',
        userMessage: 'Run after a transient probe failure.',
      });
      expect(turn.accepted).toBe(true);
      if (turn.accepted !== true) throw new Error('Expected the turn to be admitted');
      const result = await turn.completion;
      expect(refreshAvailability).toHaveBeenCalledTimes(1);
      // The cached failure must not be what ends the turn: resolveProvider saw
      // the refreshed adapter and the stream was entered.
      expect(streamed).toBe(true);
      expect(result).not.toMatchObject({ status: 'failed', reason: 'provider_unavailable' });
    } finally {
      await manager.shutdown();
      sqlite.close();
    }
  });

  describe('background worker delivery', () => {
    type Internal = {
      runtimes: {
        get(id: string): {
          runClaimed: boolean;
          pendingSteerInputs: Map<string, unknown>;
          managerRouting?: { model: string; provider?: string };
          asyncChildren: {
            get(id: string): { delivery: string; status: string; result?: string } | undefined;
          };
        };
        peek(
          id: string,
        ): { runClaimed: boolean; pendingSteerInputs: Map<string, unknown> } | undefined;
      };
      runWorkerPipeline: (...args: unknown[]) => Promise<string>;
      startSessionTurn: (input: { source: string; userMessage: string }) => Promise<unknown>;
      delegateWorkerForCaller: (
        sessionId: string,
        request: Record<string, unknown>,
      ) => Promise<string>;
      waitForAsyncChildren: (sessionId: string, input: Record<string, unknown>) => Promise<string>;
      workerPipeline: {
        runWorkerPipelineDetailed: (...args: unknown[]) => Promise<{
          success: boolean;
          text: string;
          model?: string;
        }>;
        dispose: () => Promise<void>;
      };
      managerRouting: {
        resolveDelegatedWorkerRouting: (...args: unknown[]) => {
          provider?: string;
          model: string;
        } | null;
      };
      resolveSessionWorkingDirectory: (sessionId: string) => Promise<string>;
    };

    async function until(check: () => boolean): Promise<void> {
      for (let attempt = 0; attempt < 200 && !check(); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }

    function agentIdFromHandle(handle: string): string {
      const agentId = /Started background worker (child-\S+?)\./.exec(handle)?.[1];
      expect(agentId).toBeTruthy();
      return agentId!;
    }

    test('an omitted worker model inherits the delegating agent route exactly', async () => {
      const sessionId = 'worker-route-inheritance';
      const { sqlite, coordinator } = createRunCoordinator(sessionId);
      const manager = createManager(coordinator);
      const internal = manager as unknown as Internal;
      let routedChoice: unknown;
      const resolveDelegated = mock(() => ({ provider: 'openai', model: 'pool-model' }));
      internal.managerRouting.resolveDelegatedWorkerRouting = resolveDelegated;
      internal.resolveSessionWorkingDirectory = async () => tmpdir();
      internal.workerPipeline = {
        runWorkerPipelineDetailed: mock(async (...args: unknown[]) => {
          routedChoice = args[2];
          return { success: true, text: 'worker done', model: String(args[2]) };
        }),
        dispose: async () => undefined,
      } as Internal['workerPipeline'];
      try {
        const result = await manager.runWorkerPipeline(
          sessionId,
          'Implement the piece',
          'anthropic:claude-manager',
          'medium',
        );
        expect(result).toBe('worker done');
        expect(routedChoice).toBe('anthropic:claude-manager');
        expect(resolveDelegated).not.toHaveBeenCalled();
      } finally {
        await manager.shutdown();
        sqlite.close();
      }
    });

    test('a bridge delegation without a route pin inherits the active session manager route', async () => {
      const sessionId = 'worker-route-runtime-inheritance';
      const { sqlite, coordinator } = createRunCoordinator(sessionId);
      const manager = createManager(coordinator);
      const internal = manager as unknown as Internal;
      let routedChoice: unknown;
      internal.runtimes.get(sessionId).managerRouting = {
        provider: 'anthropic',
        model: 'claude-active-manager',
      };
      internal.resolveSessionWorkingDirectory = async () => tmpdir();
      internal.workerPipeline = {
        runWorkerPipelineDetailed: mock(async (...args: unknown[]) => {
          routedChoice = args[2];
          return { success: true, text: 'worker done', model: String(args[2]) };
        }),
        dispose: async () => undefined,
      } as Internal['workerPipeline'];
      try {
        await manager.runWorkerPipeline(sessionId, 'Implement the piece', undefined, 'medium');
        expect(routedChoice).toBe('anthropic:claude-active-manager');
      } finally {
        await manager.shutdown();
        sqlite.close();
      }
    });

    test('model auto remains an explicit choice of domain-pool routing', async () => {
      const sessionId = 'worker-route-auto';
      const { sqlite, coordinator } = createRunCoordinator(sessionId);
      const manager = createManager(coordinator);
      const internal = manager as unknown as Internal;
      let routedChoice: unknown;
      const resolveDelegated = mock(() => ({ provider: 'openai', model: 'pool-model' }));
      internal.managerRouting.resolveDelegatedWorkerRouting = resolveDelegated;
      internal.resolveSessionWorkingDirectory = async () => tmpdir();
      internal.workerPipeline = {
        runWorkerPipelineDetailed: mock(async (...args: unknown[]) => {
          routedChoice = args[2];
          return { success: true, text: 'worker done', model: String(args[2]) };
        }),
        dispose: async () => undefined,
      } as Internal['workerPipeline'];
      try {
        await manager.runWorkerPipeline(
          sessionId,
          'Implement the piece',
          'anthropic:claude-manager',
          'medium',
          undefined,
          undefined,
          'auto',
        );
        expect(routedChoice).toBe('openai:pool-model');
        expect(resolveDelegated).toHaveBeenCalledTimes(1);
      } finally {
        await manager.shutdown();
        sqlite.close();
      }
    });

    test('per_agent completion delivers the first background worker without waiting for another', async () => {
      const sessionId = 'async-per-agent-delivery';
      const { sqlite, coordinator } = createRunCoordinator(sessionId);
      const { store } = createMessageStore();
      const manager = createManager(coordinator, store);
      const internal = manager as unknown as Internal;
      const finishers = new Map<string, (text: string) => void>();
      internal.runWorkerPipeline = (_sessionId: unknown, task: unknown) =>
        new Promise<string>((resolve) => {
          finishers.set(String(task), resolve);
        });
      const admitted: string[] = [];
      internal.startSessionTurn = async (input) => {
        admitted.push(input.userMessage);
        return { accepted: true, completion: Promise.resolve({ status: 'completed' }) };
      };
      try {
        const firstHandle = await internal.delegateWorkerForCaller(sessionId, {
          task: 'First task',
          wait: false,
        });
        const secondHandle = await internal.delegateWorkerForCaller(sessionId, {
          task: 'Second task',
          wait: false,
        });
        const firstId = agentIdFromHandle(firstHandle);
        const secondId = agentIdFromHandle(secondHandle);

        finishers.get('First task')!('First result.');
        await until(() => admitted.length === 1);
        expect(admitted).toHaveLength(1);
        expect(admitted[0]).toContain(`Worker ${firstId}`);
        expect(admitted[0]).not.toContain(`Worker ${secondId}`);

        finishers.get('Second task')!('Second result.');
        await until(() => admitted.length === 2);
        expect(admitted[1]).toContain(`Worker ${secondId}`);
      } finally {
        await manager.shutdown();
        sqlite.close();
      }
    });

    test('settings batch new workers, an explicit policy overrides it, and a selected join never echoes results', async () => {
      const sessionId = 'async-batch-policy';
      const { sqlite, coordinator } = createRunCoordinator(sessionId);
      const manager = createManager(coordinator, createMessageStore().store);
      const internal = manager as unknown as Internal;
      const settings = manager.settingsForSession(sessionId);
      manager.settingsForSession = () => ({
        ...settings,
        workerCompletionNotification: 'count',
        workerCompletionCount: 2,
      });
      const finishers = new Map<string, (text: string) => void>();
      internal.runWorkerPipeline = (_, task) =>
        new Promise<string>((resolve) => {
          finishers.set(String(task), resolve);
        });
      const admitted: string[] = [];
      internal.startSessionTurn = async ({ userMessage }) => {
        admitted.push(userMessage);
        return { accepted: true, completion: Promise.resolve({ status: 'completed' }) };
      };
      try {
        const ids = await Promise.all(
          ['a', 'b', 'c', 'd', 'e'].map(async (task) =>
            agentIdFromHandle(
              await internal.delegateWorkerForCaller(sessionId, {
                task,
                wait: false,
                ...(task === 'e' ? { completionNotification: 'per_agent' } : {}),
              }),
            ),
          ),
        );
        const selected = { agentIds: [ids[2], ids[3]] };
        expect(
          await internal.waitForAsyncChildren(sessionId, { ...selected, wait: false }),
        ).toContain('Reminder set');
        finishers.get('a')!('first');
        finishers.get('c')!('third');
        finishers.get('e')!('fifth');
        await until(() => admitted.length >= 1);
        expect(admitted).toHaveLength(1);
        expect(admitted[0]).toContain('fifth');
        expect(admitted[0]).not.toContain('first');
        expect(admitted[0]).not.toContain('third');
        finishers.get('b')!('second');
        await until(() => admitted.length >= 2);
        expect(admitted[1]).toContain('first');
        expect(admitted[1]).toContain('second');
        const joined = await internal.waitForAsyncChildren(sessionId, { ...selected, count: 1 });
        expect(joined).toContain('third');
        expect(joined).toContain('Still running (1)');
        finishers.get('d')!('fourth');
        await until(() => admitted.length >= 3);
        expect(admitted[2]).toContain('fourth');
        expect(admitted[2]).not.toContain('third');
        expect(await internal.waitForAsyncChildren(sessionId, selected)).not.toContain('third');
      } finally {
        await manager.shutdown();
        sqlite.close();
      }
    });

    test('a paused queue parks a reminder even while idle and a join consumes it exactly once', async () => {
      const sessionId = 'async-pause-join';
      const { sqlite, coordinator } = createRunCoordinator(sessionId);
      const manager = createManager(coordinator, createMessageStore().store);
      const internal = manager as unknown as Internal;
      const runtime = internal.runtimes.get(sessionId);
      internal.runWorkerPipeline = async () => 'paused answer';
      const admitted: string[] = [];
      internal.startSessionTurn = async ({ userMessage }) => {
        admitted.push(userMessage);
        return { accepted: true, completion: Promise.resolve({ status: 'completed' }) };
      };
      try {
        agentSteeringStore.setPaused(sessionId, 'kory-manager', true);
        await internal.delegateWorkerForCaller(sessionId, {
          task: 'pause',
          wait: false,
          completionGroupId: 'review',
        });
        await until(() => runtime.pendingSteerInputs.size > 0);
        expect(runtime.pendingSteerInputs.size).toBe(1);
        expect(admitted).toHaveLength(0);
        expect(await internal.waitForAsyncChildren(sessionId, { groupId: 'review' })).toContain(
          'paused answer',
        );
        expect(runtime.pendingSteerInputs.size).toBe(0);
        expect(await internal.waitForAsyncChildren(sessionId, { groupId: 'review' })).not.toContain(
          'paused answer',
        );
      } finally {
        agentSteeringStore.setPaused(sessionId, 'kory-manager', false);
        await manager.shutdown();
        sqlite.close();
      }
    });

    test('all_done holds finished background workers until every worker finishes', async () => {
      const sessionId = 'async-all-done-delivery';
      const { sqlite, coordinator } = createRunCoordinator(sessionId);
      const { store } = createMessageStore();
      const manager = createManager(coordinator, store);
      const internal = manager as unknown as Internal;
      const finishers = new Map<string, (text: string) => void>();
      internal.runWorkerPipeline = (_sessionId: unknown, task: unknown) =>
        new Promise<string>((resolve) => {
          finishers.set(String(task), resolve);
        });
      const admitted: string[] = [];
      internal.startSessionTurn = async (input) => {
        admitted.push(input.userMessage);
        return { accepted: true, completion: Promise.resolve({ status: 'completed' }) };
      };
      try {
        const firstHandle = await internal.delegateWorkerForCaller(sessionId, {
          task: 'First task',
          wait: false,
          completionNotification: 'all_done',
        });
        const secondHandle = await internal.delegateWorkerForCaller(sessionId, {
          task: 'Second task',
          wait: false,
          completionNotification: 'all_done',
        });
        const firstId = agentIdFromHandle(firstHandle);
        const secondId = agentIdFromHandle(secondHandle);

        finishers.get('First task')!('First result.');
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(admitted).toHaveLength(0);

        finishers.get('Second task')!('Second result.');
        await until(() => admitted.length === 1);
        expect(admitted).toHaveLength(1);
        expect(admitted[0]).toContain(`Worker ${firstId}`);
        expect(admitted[0]).toContain(`Worker ${secondId}`);
        expect(admitted[0]).toContain('First result.');
        expect(admitted[0]).toContain('Second result.');
      } finally {
        await manager.shutdown();
        sqlite.close();
      }
    });

    test('a finished background worker is admitted as a host-authored internal turn when the chat is idle', async () => {
      const sessionId = 'async-idle-delivery';
      const { sqlite, coordinator } = createRunCoordinator(sessionId);
      const { store } = createMessageStore();
      const manager = createManager(coordinator, store);
      const internal = manager as unknown as Internal;
      const admitted: Array<{ source: string; userMessage: string }> = [];
      internal.runWorkerPipeline = async () => 'Worker found the answer.';
      internal.startSessionTurn = async (input) => {
        admitted.push(input);
        return { accepted: true, completion: Promise.resolve({ status: 'completed' }) };
      };
      try {
        const handle = await internal.delegateWorkerForCaller(sessionId, {
          task: 'Find the answer',
          wait: false,
        });
        const agentId = /Started background worker (child-\S+?)\./.exec(handle)?.[1];
        expect(agentId).toBeTruthy();
        await until(() => admitted.length > 0);
        expect(admitted).toHaveLength(1);
        expect(admitted[0]!.source).toBe('internal');
        expect(admitted[0]!.userMessage).toContain('[Host: background worker results]');
        expect(admitted[0]!.userMessage).toContain(`Worker ${agentId} (completed).`);
        expect(admitted[0]!.userMessage).toContain('Worker found the answer.');
        expect(internal.runtimes.get(sessionId).asyncChildren.get(agentId!)?.delivery).toBe(
          'delivered',
        );
      } finally {
        await manager.shutdown();
        sqlite.close();
      }
    });

    test('repeated provider-level worker failures pause that route instead of respawning it', async () => {
      const sessionId = 'worker-route-guard';
      const { sqlite, coordinator } = createRunCoordinator(sessionId);
      const manager = createManager(coordinator);
      const internal = manager as unknown as Internal;
      const detailed = mock(async () => ({ success: false, text: 'Worker failed.' }));
      internal.resolveSessionWorkingDirectory = async () => tmpdir();
      internal.workerPipeline = {
        runWorkerPipelineDetailed: detailed,
        dispose: async () => undefined,
      } as Internal['workerPipeline'];
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const failed = await manager.runWorkerPipeline(
            sessionId,
            'Implement the piece',
            'anthropic:claude-manager',
            'medium',
          );
          expect(failed).toContain('WORKER_FAILED');
        }
        expect(detailed).toHaveBeenCalledTimes(3);

        const blocked = await manager.runWorkerPipeline(
          sessionId,
          'Implement the piece again',
          'anthropic:claude-manager',
          'medium',
        );
        expect(blocked).toContain('paused in this chat');
        expect(blocked).toContain('Do not spawn another worker on this route');
        expect(detailed).toHaveBeenCalledTimes(3);

        const otherRoute = await manager.runWorkerPipeline(
          sessionId,
          'Implement the piece',
          'openai:gpt-x',
          'medium',
        );
        expect(otherRoute).not.toContain('paused in this chat');
        expect(otherRoute).toContain('model=openai:gpt-x');
        expect(detailed).toHaveBeenCalledTimes(4);
      } finally {
        await manager.shutdown();
        sqlite.close();
      }
    });

    test('unavailable-route worker failures arm the guard; critic rejections do not', async () => {
      const sessionId = 'worker-route-guard-shapes';
      const { sqlite, coordinator } = createRunCoordinator(sessionId);
      const manager = createManager(coordinator);
      const internal = manager as unknown as Internal;
      internal.resolveSessionWorkingDirectory = async () => tmpdir();
      try {
        const unavailable = mock(async () => ({
          success: false,
          text: 'Routed worker provider anthropic is unavailable for model claude-x. No substitute provider was used.',
        }));
        internal.workerPipeline = {
          runWorkerPipelineDetailed: unavailable,
          dispose: async () => undefined,
        } as Internal['workerPipeline'];
        for (let attempt = 0; attempt < 3; attempt++) {
          await manager.runWorkerPipeline(sessionId, 'Piece', 'anthropic:claude-x', 'medium');
        }
        const blocked = await manager.runWorkerPipeline(
          sessionId,
          'Piece again',
          'anthropic:claude-x',
          'medium',
        );
        expect(blocked).toContain('paused in this chat');
        expect(unavailable).toHaveBeenCalledTimes(3);

        const rejected = mock(async () => ({
          success: false,
          text: 'Worker did not pass review. Needs more detail.',
        }));
        internal.workerPipeline = {
          runWorkerPipelineDetailed: rejected,
          dispose: async () => undefined,
        } as Internal['workerPipeline'];
        for (let attempt = 0; attempt < 4; attempt++) {
          const failed = await manager.runWorkerPipeline(
            sessionId,
            'Piece',
            'openai:gpt-x',
            'medium',
          );
          expect(failed).not.toContain('paused in this chat');
        }
        expect(rejected).toHaveBeenCalledTimes(4);
      } finally {
        await manager.shutdown();
        sqlite.close();
      }
    });

    test('a finished background worker continuation keeps the chat route instead of re-routing as auto', async () => {
      const sessionId = 'async-continuation-route';
      const { sqlite, coordinator } = createRunCoordinator(sessionId);
      const { store } = createMessageStore();
      const manager = createManager(coordinator, store);
      const internal = manager as unknown as Internal & { messages: unknown };
      const admitted: Array<{ source: string; userMessage: string; preferredModel?: string }> = [];
      internal.messages = {
        getAll: async () => [{ provider: 'devin', model: 'swe-2-1' }],
      };
      internal.runWorkerPipeline = async () => 'Worker found the answer.';
      internal.startSessionTurn = async (input) => {
        admitted.push(input);
        return { accepted: true, completion: Promise.resolve({ status: 'completed' }) };
      };
      try {
        await internal.delegateWorkerForCaller(sessionId, {
          task: 'Find the answer',
          wait: false,
        });
        await until(() => admitted.length > 0);
        expect(admitted).toHaveLength(1);
        expect(admitted[0]!.preferredModel).toBe('devin:swe-2-1');
      } finally {
        await manager.shutdown();
        sqlite.close();
      }
    });
    test('a linked worker with a revoked grant stays available to join without switching to a local account', async () => {
      const sessionId = 'async-disconnected-grant';
      const { sqlite, coordinator } = createRunCoordinator(sessionId);
      const manager = createManager(coordinator, createMessageStore().store);
      const internal = manager as unknown as Internal;
      const runtime = internal.runtimes.get(sessionId);
      Object.assign(runtime, {
        managerContinuationRoute: { preferredModel: 'openai:gpt', accountId: 'linked' },
        managerLinkedGrantId: 'unavailable-grant',
      });
      internal.runWorkerPipeline = async () => 'Held for explicit join';
      const admit = mock(async () => ({
        accepted: true,
        completion: Promise.resolve({ status: 'completed' }),
      }));
      internal.startSessionTurn = admit;
      try {
        const handle = await internal.delegateWorkerForCaller(sessionId, {
          task: 'Review',
          wait: false,
        });
        const id = handle.match(/child-[\w-]+/)![0];
        const record = runtime.asyncChildren.get(id) as { joinOnly?: boolean };
        await until(() => record.joinOnly === true);
        expect(record.joinOnly).toBe(true);
        expect(admit).not.toHaveBeenCalled();
        expect(await internal.waitForAsyncChildren(sessionId, { agentIds: [id] })).toContain(
          'Held for explicit join',
        );
        expect(await internal.waitForAsyncChildren(sessionId, { agentIds: [id] })).not.toContain(
          'Held for explicit join',
        );
      } finally {
        await manager.shutdown();
        sqlite.close();
      }
    });

    test('an old worker resumes its original route after a later manager switches model, mode and account', async () => {
      const sessionId = 'async-continuation-account';
      const { sqlite, coordinator } = createRunCoordinator(sessionId);
      const manager = createManager(coordinator, createMessageStore().store);
      const internal = manager as unknown as Internal;
      const runtime = internal.runtimes.get(sessionId);
      const original = {
        preferredModel: 'codex:gpt',
        accountId: 'chosen',
        interactionMode: 'plan',
        contextWindow: 12000,
        collaborationToolPolicy: { commandAllowlist: [], commandBlocklist: ['build'] },
      };
      Object.assign(runtime, { managerContinuationRoute: original });
      const outcomes: unknown[] = [];
      const release = deferred();
      internal.runWorkerPipeline = async () => {
        await release.promise;
        return 'Separate worker done.';
      };
      internal.startSessionTurn = async (input) => {
        outcomes.push(input);
        return { accepted: true, completion: Promise.resolve({ status: 'completed' }) };
      };
      try {
        await internal.delegateWorkerForCaller(sessionId, { task: 'Review', wait: false });
        Object.assign(runtime, {
          managerContinuationRoute: {
            preferredModel: 'devin:swe-2',
            accountId: 'other',
            interactionMode: 'act',
          },
        });
        release.resolve();
        await until(() => outcomes.length > 0);
        expect(outcomes).toEqual([
          expect.objectContaining({
            ...original,
            source: 'internal',
            userMessage: expect.stringContaining('Separate worker done.'),
          }),
        ]);
      } finally {
        release.resolve();
        await manager.shutdown();
        sqlite.close();
      }
    });

    test('results finished during a live run park for delivery, and wait_for_agents drops the parked continuation', async () => {
      const sessionId = 'async-live-park';
      const { sqlite, coordinator } = createRunCoordinator(sessionId);
      const { store } = createMessageStore();
      const manager = createManager(coordinator, store);
      const internal = manager as unknown as Internal;
      let finish: (text: string) => void = () => undefined;
      internal.runWorkerPipeline = () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        });
      const admitted: string[] = [];
      internal.startSessionTurn = async (input) => {
        admitted.push(input.userMessage);
        return { accepted: true, completion: Promise.resolve({ status: 'completed' }) };
      };
      try {
        internal.runtimes.get(sessionId).runClaimed = true;
        const handle = await internal.delegateWorkerForCaller(sessionId, {
          task: 'Slow check',
          wait: false,
        });
        const agentId = /Started background worker (child-\S+?)\./.exec(handle)![1]!;
        finish('Slow result.');
        await until(() => internal.runtimes.get(sessionId).pendingSteerInputs.size > 0);
        // The live manager continues its own turn and can join the parked result.
        expect(internal.runtimes.get(sessionId).pendingSteerInputs.size).toBe(1);
        expect(admitted).toHaveLength(0);

        const joined = await internal.waitForAsyncChildren(sessionId, { agentIds: [agentId] });
        expect(joined).toContain('Slow result.');
        // The claimed result must not stop the turn or be delivered again.
        expect(internal.runtimes.get(sessionId).pendingSteerInputs.size).toBe(0);
        expect(internal.runtimes.get(sessionId).asyncChildren.get(agentId)?.delivery).toBe(
          'delivered',
        );
        expect(admitted).toHaveLength(0);
      } finally {
        internal.runtimes.get(sessionId).runClaimed = false;
        await manager.shutdown();
        sqlite.close();
      }
    });
  });
});
