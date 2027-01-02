import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { serverLog } from '../../logger';
import { DEFAULT_COLLABORATION_POLICY } from '@koryphaios/shared';
import { BashTool } from '../../tools/bash';
import { clearCollaborationToolPolicy, setCollaborationToolPolicy } from '../tool-policy';
import { canBindLoopback } from '../../__tests__/runtime-capabilities';
import type { ProviderEvent, StreamRequest } from '../../providers/types';

let nextPort = 18_181;
let port = nextPort;
let relayUrl = `http://127.0.0.1:${port}`;
const hostSecret = 'team-feature-host-secret';
let relay: ReturnType<typeof Bun.spawn> | undefined;
type RelayStdout = {
  child: ReturnType<typeof Bun.spawn>;
  done: Promise<void>;
  cancel: () => Promise<void>;
};
let relayStdout: RelayStdout | undefined;
const LOOPBACK_AVAILABLE = canBindLoopback();

async function boundedStep<T>(name: string, work: Promise<T>, timeoutMs = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out during ${name}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function readRelayStartup(
  child: ReturnType<typeof Bun.spawn>,
  selectedPort: number,
): Promise<void> {
  const output = child.stdout;
  if (!(output instanceof ReadableStream)) {
    return Promise.reject(new Error('Test relay stdout is not a readable pipe'));
  }
  const reader = output.getReader();
  const expectedLine = `Koryphaios relay running on :${selectedPort}`;
  return new Promise<void>((acknowledge, reject) => {
    let acknowledged = false;
    let reading = true;
    let pending = '';
    let startupBytes = 0;
    const decoder = new TextDecoder();
    const drain = async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            if (!acknowledged) {
              throw new Error('Test relay stdout ended before startup acknowledgement');
            }
            return;
          }
          if (!acknowledged) {
            startupBytes += value.byteLength;
            if (startupBytes > 16_384) {
              throw new Error('Test relay startup output exceeded its acknowledgement budget');
            }
          }
          process.stdout.write(value);
          if (acknowledged) continue;
          pending += decoder.decode(value, { stream: true });
          let newline = pending.indexOf('\n');
          while (newline !== -1) {
            const line = pending.slice(0, newline).replace(/\r$/, '');
            pending = pending.slice(newline + 1);
            if (line === expectedLine) {
              acknowledged = true;
              pending = '';
              acknowledge();
              break;
            }
            newline = pending.indexOf('\n');
          }
        }
      } finally {
        reading = false;
        reader.releaseLock();
      }
    };
    const done = drain().catch((error: unknown) => {
      if (!acknowledged) reject(error);
      else throw error;
    });
    // Report any late forwarding failure immediately; teardown also awaits it.
    void done.catch((error: unknown) =>
      serverLog.debug({ err: String(error) }, 'Relay fixture stdout forwarding failed'),
    );
    relayStdout = {
      child,
      done,
      cancel: () => (reading ? reader.cancel() : Promise.resolve()),
    };
  });
}

async function waitForRelay(child: ReturnType<typeof Bun.spawn>) {
  const deadline = Date.now() + 5_000;
  // The child's own stdout line is emitted only after Bun.serve succeeds.
  // A health response at an occupied fixture port cannot substitute for it.
  await boundedStep(
    'test relay startup acknowledgement',
    Promise.race([
      readRelayStartup(child, port),
      child.exited.then((code) => {
        throw new Error(`Test relay exited before startup acknowledgement: ${code}`);
      }),
    ]),
    Math.max(1, deadline - Date.now()),
  );
  while (Date.now() < deadline) {
    if (typeof child.exitCode === 'number') {
      throw new Error(`Test relay exited before readiness: ${child.exitCode}`);
    }
    try {
      const response = await fetch(`${relayUrl}/health`, { signal: AbortSignal.timeout(250) });
      if (response.ok && child.exitCode === null) return;
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'Relay not yet up; retrying',
      );
    }
    await Bun.sleep(25);
  }
  throw new Error('Test relay did not start');
}

async function requireHealthyFixtureRelay(): Promise<void> {
  const child = relay;
  if (!child || child.exitCode !== null) throw new Error('Test relay is not running');
  const response = await fetch(`${relayUrl}/health`, { signal: AbortSignal.timeout(2_000) });
  expect(response.status).toBe(200);
  expect(child.exitCode).toBeNull();
}

async function stopFixtureRelay(): Promise<void> {
  const child = relay;
  relay = undefined;
  if (!child) return;
  const output = relayStdout?.child === child ? relayStdout : undefined;
  if (output) relayStdout = undefined;
  try {
    if (child.exitCode === null) child.kill('SIGKILL');
    await boundedStep('isolated fixture relay exit', child.exited, 5_000);
  } finally {
    if (output) {
      try {
        await boundedStep('isolated fixture relay stdout drain', output.done, 1_000);
      } catch (error) {
        await boundedStep('isolated fixture relay stdout cancellation', output.cancel(), 1_000);
        throw error;
      }
    }
  }
}

function nextMessage(
  ws: WebSocket,
  type: string,
  timeoutMs = 5_000,
): Promise<Record<string, unknown>> {
  return new Promise((resolveMessage, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      ws.removeEventListener('message', listener);
      ws.removeEventListener('error', disconnected);
      ws.removeEventListener('close', disconnected);
    };
    const disconnected = () => {
      cleanup();
      reject(new Error(`Socket ended before ${type}`));
    };
    const listener = (event: MessageEvent) => {
      try {
        const message = JSON.parse(String(event.data)) as Record<string, unknown>;
        if (message.type !== type) return;
        cleanup();
        resolveMessage(message);
      } catch (error) {
        cleanup();
        reject(error);
      }
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${type}`));
    }, timeoutMs);
    ws.addEventListener('message', listener);
    ws.addEventListener('error', disconnected);
    ws.addEventListener('close', disconnected);
  });
}

beforeEach(async () => {
  if (!LOOPBACK_AVAILABLE) return;
  // Give each test a distinct listener so its old clients cannot target the next one.
  port = nextPort++;
  relayUrl = `http://127.0.0.1:${port}`;
  relay = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      'run',
      resolve(import.meta.dir, '../../../../relay/server.ts'),
    ],
    {
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        HOST_SECRET: hostSecret,
        JWT_SECRET: 'team-feature-jwt-secret',
      },
      stdout: 'pipe',
      stderr: 'inherit',
    },
  );
  try {
    await waitForRelay(relay);
  } catch (error) {
    try {
      await stopFixtureRelay();
    } catch (cleanupError) {
      serverLog.debug({ err: String(cleanupError) }, 'Relay fixture startup cleanup failed');
    }
    throw error;
  }
});

afterEach(stopFixtureRelay);

describe.skipIf(!LOOPBACK_AVAILABLE)('team collaboration boundaries', () => {
  test('joins expose host-selected folder names without host filesystem paths', async () => {
    const { RelayClient } = await import('../relay-client');
    const host = new RelayClient({ relayUrl, hostSecret });
    try {
      const created = await host.startSession('host-folder-metadata');
      await host.updatePolicy({
        ...structuredClone(DEFAULT_COLLABORATION_POLICY),
        hostName: 'Micah',
        workspacePaths: [
          '/Users/private-host/projects/koryphaios',
          'C:\\Users\\private-host\\docs',
        ],
        joinMode: 'auto',
      });
      const resolved = await host.resolveJoinCode(created.joinCode);
      expect(resolved.hostName).toBe('Micah');
      expect(resolved.sharedFolders).toEqual([
        { id: 'workspace-1', name: 'koryphaios' },
        { id: 'workspace-2', name: 'docs' },
      ]);
      expect(JSON.stringify(resolved)).not.toContain('private-host');
      const { RelayGuestClient } = await import('../relay-guest-client');
      const previousUrl = process.env.RELAY_URL;
      process.env.RELAY_URL = relayUrl;
      try {
        await expect(
          new RelayGuestClient().connect(created.joinCode, 'Guest', true),
        ).rejects.toMatchObject({
          code: 'WRONG_SHARING_CODE',
          statusCode: 400,
        });
      } finally {
        if (previousUrl === undefined) delete process.env.RELAY_URL;
        else process.env.RELAY_URL = previousUrl;
      }
    } finally {
      await host.endSession();
    }
  });

  test('model-only guests cannot receive history, folders, participant details or session updates', async () => {
    const { RelayClient } = await import('../relay-client');
    const host = new RelayClient({ relayUrl, hostSecret });
    let guest: WebSocket | undefined;
    try {
      await host.startSession('model-only-session-boundary');
      const policy = structuredClone(DEFAULT_COLLABORATION_POLICY);
      policy.accessTiers.find((tier) => tier.id === 'models')!.permissions.viewChat = true;
      await host.updatePolicy({
        ...policy,
        hostName: 'Micah',
        joinMode: 'auto',
        workspacePaths: ['/private/top-secret-project'],
      });
      host.broadcast({ type: 'chat', from: 'agent', content: 'private session history' });
      await Bun.sleep(30);
      const inviteUrl = await host.createInvite('models');
      const token = new URL(inviteUrl).searchParams.get('token');
      guest = new WebSocket(
        `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token!)}&name=ModelsGuest`,
      );
      const frames: Record<string, any>[] = [];
      guest.addEventListener('message', (event) => frames.push(JSON.parse(String(event.data))));
      const init = await nextMessage(guest, 'init');
      expect(init.history).toEqual([]);
      expect(init.participants).toEqual({});
      expect((init.policy as any).sharedFolders).toEqual([]);
      expect((init.tier as any).permissions.viewChat).toBe(false);
      expect(JSON.stringify(init)).not.toContain('top-secret-project');
      host.broadcast({ type: 'chat', content: 'another private message' });
      host.broadcast({ type: 'log', content: 'password=never-visible' });
      await host.updatePolicy({
        ...policy,
        hostName: 'Renamed host',
        workspacePaths: ['/private/another-secret'],
        joinMode: 'auto',
      });
      await Bun.sleep(50);
      expect(frames.some((frame) => frame.type === 'chat' || frame.type === 'log')).toBe(false);
      expect(JSON.stringify(frames)).not.toContain('another-secret');
    } finally {
      guest?.close();
      await host.endSession();
    }
  });

  test('model codes register host-named models, serve inference without credentials, and revoke on stop', async () => {
    const { setContext } = await import('../../context');
    const { setSharedProviders, refreshSharedCatalogs, buildSharedCatalog } =
      await import('../remote-provider-host');
    const { startModelSharing, stopModelSharing, modelSharingStatus } =
      await import('../model-sharing');
    const { RelayGuestClient } = await import('../relay-guest-client');
    const { connectToProviderHost, disconnectFromProviderHost } =
      await import('../remote-provider-client');
    const fixtureTraceStart = performance.now();
    const trace = (phase: string) =>
      console.info(
        `[team-model-fixture] ${phase} elapsedMs=${Math.round(performance.now() - fixtureTraceStart)}`,
      );
    const registered: any[] = [];
    const statusFrames: any[] = [];
    const providerRequests: StreamRequest[] = [];
    let cancelledOnHost = false;
    let activeAccount = 'fixture-account-a';
    let verified = true;
    let revokedOnHost = false;
    const previousUrl = process.env.RELAY_URL;
    const previousSecret = process.env.RELAY_HOST_SECRET;
    process.env.RELAY_URL = relayUrl;
    process.env.RELAY_HOST_SECRET = hostSecret;
    const credential = 'host-private-provider-api-key-abcdefgh';
    setContext({
      wsManager: { broadcast: (frame: any) => statusFrames.push(frame) },
      providers: {
        getStatus: () => [
          {
            name: 'openai',
            enabled: true,
            adapterAvailable: true,
            connectionState: verified ? 'verified' : 'detected',
            activeAccountId: activeAccount,
            models: ['test-model'],
            apiKey: credential,
            authToken: 'host-login-secret',
            allAvailableModels: [{ id: 'test-model', name: 'Test model', apiKey: credential }],
          },
          ...registered.map((provider) => ({
            name: provider.name,
            enabled: true,
            adapterAvailable: true,
            models: ['test-model'],
          })),
        ],
        getConfigs: () => ({ openai: { apiKey: credential, activeAccountId: activeAccount } }),
        isVerifiedActiveShareAccount: (provider: string, accountId: string, model: string) =>
          verified &&
          provider === 'openai' &&
          accountId === activeAccount &&
          model === 'test-model',
        clearRemoteProviders: () => {
          registered.length = 0;
        },
        registerRemoteProvider: (provider: any) => registered.push(provider),
        executeWithRetry: async function* (request: StreamRequest) {
          trace('local fixture provider entered');
          providerRequests.push(request);
          if (request.systemPrompt === 'wait-for-revoke') {
            yield { type: 'content_delta', content: 'Authorized earlier response. '.repeat(100) };
            await new Promise<void>((resolve) => {
              const cancelled = () => {
                revokedOnHost = true;
                resolve();
              };
              if (request.signal?.aborted) cancelled();
              else request.signal?.addEventListener('abort', cancelled, { once: true });
            });
            yield { type: 'content_delta', content: 'late unauthorized response' };
            return;
          }
          if (request.systemPrompt === 'wait-for-cancel') {
            yield { type: 'content_delta', content: 'Streaming response. '.repeat(100) };
            await new Promise<void>((resolveCancelled) => {
              const cancelled = () => {
                cancelledOnHost = true;
                resolveCancelled();
              };
              if (request.signal?.aborted) cancelled();
              else request.signal?.addEventListener('abort', cancelled, { once: true });
            });
            return;
          }
          yield { type: 'content_delta', content: `Answer ${credential.slice(0, 12)}` };
          yield { type: 'content_delta', content: credential.slice(12), apiKey: credential };
          yield { type: 'complete', accountId: 'private-host-account' };
        },
      },
    } as never);
    const guest = new RelayGuestClient();
    const deadline = Date.now() + 45_000;
    const step = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
      trace(`begin ${name}`);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Model sharing budget reached at ${name}`);
      try {
        const result = await boundedStep(
          `model sharing: ${name}`,
          work(),
          Math.min(10_000, remaining),
        );
        trace(`settled ${name}`);
        return result;
      } catch (error) {
        trace(`rejected ${name}`);
        throw error;
      }
    };
    let failed = false;
    try {
      expect(() => setSharedProviders(['openai'], { openai: ['test-model'] })).toThrow(
        'connected account',
      );
      setSharedProviders(['openai'], { openai: ['test-model'] }, { openai: activeAccount });
      const sharing = await step('start sharing', () => startModelSharing('Micah'));
      expect(sharing.joinCode).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
      expect(modelSharingStatus().joinCode).toBe(sharing.joinCode);
      const connection = await step('connect recipient', () =>
        connectToProviderHost(sharing.joinCode.toLowerCase(), 'Recipient'),
      );
      expect(connection.hostName).toBe('Micah');
      expect(registered[0]?.config.label).toBe('Micah · openai');
      expect(registered[0]?.listModels()[0]?.id).toBe('test-model');
      expect(JSON.stringify(registered[0]?.config)).not.toContain(credential);
      const renamed = await step('rename host', () => startModelSharing('Study group'));
      expect(renamed.joinCode).toBe(sharing.joinCode);
      for (
        let attempt = 0;
        attempt < 100 && registered[0]?.config.label !== 'Study group · openai';
        attempt++
      )
        await Bun.sleep(10);
      expect(registered[0]?.config.label).toBe('Study group · openai');
      trace('begin recipient disconnect');
      disconnectFromProviderHost();
      trace('settled recipient disconnect');
      expect(modelSharingStatus().active).toBe(true);
      const catalogReady = new Promise<any>((resolveCatalog) =>
        guest.onCatalog((catalog) => {
          trace('observed guest catalog callback');
          resolveCatalog(catalog);
        }),
      );
      await step('connect guest', () => guest.connect(sharing.joinCode, 'Guest'));
      const catalog = await step('receive guest catalog', () => catalogReady);
      expect(catalog.hostName).toBe('Study group');
      expect(JSON.stringify(catalog)).not.toContain(credential);
      expect(JSON.stringify(catalog)).not.toContain('host-login-secret');
      const events: ProviderEvent[] = [];
      await step('receive initial inference', async () => {
        for await (const event of guest.requestInference({
          provider: 'openai',
          model: 'test-model',
          messages: [],
          systemPrompt: '',
        }))
          events.push(event);
      });
      expect(events.map((event) => event.content || '').join('')).toBe('Answer [redacted]');
      expect(JSON.stringify(events)).not.toContain(credential);
      expect(JSON.stringify(events)).not.toContain('private-host-account');
      expect(JSON.stringify(catalog)).not.toContain('fixture-account-a');
      expect(providerRequests[0]?.accountId).toBe('fixture-account-a');
      expect(providerRequests[0]?.requiredProvider).toBe('openai');

      await step('receive and cancel first stream', async () => {
        for await (const event of guest.requestInference({
          provider: 'openai',
          model: 'test-model',
          messages: [],
          systemPrompt: 'wait-for-cancel',
        })) {
          expect(event.type).toBe('content_delta');
          break;
        }
      });
      for (let attempt = 0; attempt < 100 && !cancelledOnHost; attempt++) await Bun.sleep(10);
      expect(cancelledOnHost).toBe(true);
      const requestCount = providerRequests.length;
      const aborted = new AbortController();
      aborted.abort();
      await step('pre-aborted request rejection', async () => {
        await expect(
          guest
            .requestInference(
              { provider: 'openai', model: 'test-model', messages: [] },
              aborted.signal,
            )
            .next(),
        ).rejects.toThrow('Cancelled');
      });
      await Bun.sleep(10);
      expect(providerRequests).toHaveLength(requestCount);
      // The active account is host-derived. A guest cannot grant itself a
      // project or change the billing identity in a pure-inference request.
      await step('forbidden inference request rejection', async () => {
        await expect(
          guest
            .requestInference({
              provider: 'openai',
              model: 'test-model',
              messages: [],
              projectSync: { mode: 'full', files: [], deletes: [] },
              accountId: 'foreign-account',
            })
            .next(),
        ).rejects.toThrow();
      });
      expect(providerRequests).toHaveLength(requestCount);

      const running = guest.requestInference({
        provider: 'openai',
        model: 'test-model',
        messages: [],
        systemPrompt: 'wait-for-revoke',
      });
      const firstChunk = await step('receive revoke stream first chunk', () => running.next());
      expect(firstChunk.value?.type).toBe('content_delta');
      activeAccount = 'fixture-account-b';
      trace('begin revocation catalog refresh');
      refreshSharedCatalogs();
      trace('settled revocation catalog refresh');
      expect(buildSharedCatalog('Host', true).providers).toEqual([]);
      let late = '';
      let terminalTimer: ReturnType<typeof setTimeout> | undefined;
      const drain = (async () => {
        try {
          for await (const event of running) late += event.content ?? '';
          return { kind: 'completed' } as const;
        } catch (error) {
          return { kind: 'rejected', error } as const;
        }
      })();
      try {
        const terminal = await Promise.race([
          drain,
          new Promise<{ kind: 'timed-out' }>((resolveTimeout) => {
            terminalTimer = setTimeout(() => resolveTimeout({ kind: 'timed-out' }), 5_000);
          }),
        ]);
        if (terminal.kind === 'timed-out') {
          throw new Error('Timed out waiting for the revoked inference terminal event');
        }
        if (terminal.kind === 'completed') {
          throw new Error('Revoked inference unexpectedly completed');
        }
        expect(terminal.error).toBeInstanceOf(Error);
        expect((terminal.error as Error).message).toBe(
          'The remote model request was cancelled or reached its time limit.',
        );
      } finally {
        if (terminalTimer !== undefined) clearTimeout(terminalTimer);
      }
      expect(late).not.toContain('late unauthorized response');
      expect(revokedOnHost).toBe(true);
      const countAfterRevocation = providerRequests.length;
      await step('revoked account inference rejection', async () => {
        // Observe the real relay rejection without Bun's nested async matcher.
        const outcome = await guest
          .requestInference({
            provider: 'openai',
            model: 'test-model',
            messages: [],
            systemPrompt: '',
          })
          .next()
          .then(
            () => ({ kind: 'unexpected-resolution' }) as const,
            (error: unknown) => ({ kind: 'rejected', error }) as const,
          );
        if (outcome.kind !== 'rejected') throw new Error('Revoked account inference resolved');
        expect(outcome.error).toBeInstanceOf(Error);
        expect((outcome.error as Error).message).toBe(
          'This model is not currently available from the host.',
        );
      });
      expect(providerRequests).toHaveLength(countAfterRevocation);
      activeAccount = 'fixture-account-a';
      refreshSharedCatalogs();
      expect(buildSharedCatalog('Host', true).providers).toEqual([]);
      setSharedProviders(['openai'], { openai: ['test-model'] }, { openai: activeAccount });
      expect(buildSharedCatalog('Host', true).providers).toHaveLength(1);
      verified = false;
      refreshSharedCatalogs();
      expect(buildSharedCatalog('Host', true).providers).toEqual([]);
      expect(() =>
        setSharedProviders(['openai'], { openai: ['test-model'] }, { openai: activeAccount }),
      ).toThrow('connected account');
      verified = true;
      expect(buildSharedCatalog('Host', true).providers).toEqual([]);
      setSharedProviders(['openai'], { openai: ['test-model'] }, { openai: activeAccount });
      await step('reconnect recipient after re-share', () =>
        connectToProviderHost(sharing.joinCode, 'Recipient again'),
      );
      expect(registered).toHaveLength(1);
      await step('stop sharing', () => stopModelSharing());
      for (let i = 0; i < 100 && registered.length; i++) await Bun.sleep(10);
      expect(registered).toHaveLength(0);
      expect(
        statusFrames.some(
          (frame) =>
            frame.type === 'provider.status' &&
            frame.payload.providers.some((row: any) => row.name === 'remote-openai'),
        ),
      ).toBe(true);
      expect(
        statusFrames.at(-1)?.payload.providers.some((row: any) => row.name === 'remote-openai'),
      ).toBe(false);
      expect(modelSharingStatus().active).toBe(false);
      expect(modelSharingStatus().joinCode).toBeNull();
      const revokedCode = await step('revoked code lookup', () =>
        fetch(`${relayUrl}/code/${sharing.joinCode}`),
      );
      expect(revokedCode.status).toBe(404);
      const token = new URL(sharing.inviteUrl).searchParams.get('token');
      expect(token).toBeTruthy();
      // The relay rejects revoked sessions before upgrading. Prove that exact
      // refusal independently; a transport error alone is not authorization evidence.
      const staleHttp = `${relayUrl}/ws?token=${encodeURIComponent(token!)}`;
      await step('relay health before revoked invite', requireHealthyFixtureRelay);
      const staleResponse = await step('revoked invite HTTP refusal', () => fetch(staleHttp));
      expect(staleResponse.status).toBe(404);
      expect(await step('revoked invite HTTP refusal body', () => staleResponse.text())).toBe(
        'Session not found',
      );
      const stale = new WebSocket(staleHttp.replace(/^http:/, 'ws:'));
      let opened = false;
      try {
        const denied = await step(
          'revoked invite WebSocket refusal',
          () =>
            new Promise<{ kind: 'error' } | { kind: 'close'; code: number }>((resolve, reject) => {
              stale.addEventListener(
                'open',
                () => {
                  opened = true;
                  reject(new Error('Revoked invitation unexpectedly opened'));
                },
                { once: true },
              );
              stale.addEventListener('error', () => resolve({ kind: 'error' }), { once: true });
              stale.addEventListener(
                'close',
                (event) => resolve({ kind: 'close', code: event.code }),
                { once: true },
              );
            }),
        );
        expect(opened).toBe(false);
        expect(stale.readyState).not.toBe(WebSocket.OPEN);
        if (denied.kind === 'close') expect(denied.code).not.toBe(1000);
        await step('relay health after revoked invite', requireHealthyFixtureRelay);
        expect(opened).toBe(false);
        expect(stale.readyState).not.toBe(WebSocket.OPEN);
      } finally {
        if (stale.readyState === WebSocket.OPEN || stale.readyState === WebSocket.CONNECTING) {
          stale.close();
        }
      }

      // Concurrent settings requests retain their order: stop revokes the
      // first code and a later start creates a new, correctly named session.
      const [first, , latest] = await step('ordered start-stop-start', () =>
        Promise.all([
          startModelSharing('First host'),
          stopModelSharing(),
          startModelSharing('Latest host'),
        ]),
      );
      const firstCode = await step('first code lookup', () =>
        fetch(`${relayUrl}/code/${first.joinCode}`),
      );
      const latestCode = await step('latest code lookup', () =>
        fetch(`${relayUrl}/code/${latest.joinCode}`),
      );
      expect(firstCode.status).toBe(404);
      expect(latestCode.status).toBe(200);
      expect(latest.joinCode).not.toBe(first.joinCode);
      expect(modelSharingStatus()).toMatchObject({
        active: true,
        hostName: 'Latest host',
        joinCode: latest.joinCode,
      });
    } catch (error) {
      failed = true;
      trace('fixture body rejected');
      throw error;
    } finally {
      trace('begin cleanup guest disconnect');
      guest.disconnect();
      trace('settled cleanup guest disconnect');
      disconnectFromProviderHost();
      trace('settled cleanup recipient disconnect');
      try {
        trace('begin cleanup model sharing stop');
        await boundedStep('model sharing fixture cleanup', stopModelSharing(), 5_000);
        trace('settled cleanup model sharing stop');
      } catch (cleanupError) {
        if (!failed) throw cleanupError;
        serverLog.debug({ err: String(cleanupError) }, 'Model sharing fixture cleanup failed');
      } finally {
        trace('begin cleanup restore fixture settings');
        setSharedProviders([]);
        if (previousUrl === undefined) delete process.env.RELAY_URL;
        else process.env.RELAY_URL = previousUrl;
        if (previousSecret === undefined) delete process.env.RELAY_HOST_SECRET;
        else process.env.RELAY_HOST_SECRET = previousSecret;
        trace('settled cleanup restore fixture settings');
      }
    }
  });

  test('actual relay addresses catalogs to one guest and intersects provider-qualified model tiers', async () => {
    const { RelayClient } = await import('../relay-client');
    const host = new RelayClient({ relayUrl, hostSecret });
    const guests: WebSocket[] = [];
    const joined: string[] = [];
    const unsubscribe = host.onMessage((msg) => {
      if (msg.type === 'guest-joined' && msg.guestId) joined.push(String(msg.guestId));
    });
    try {
      await host.startSession('catalog-tier-boundary');
      const policy = structuredClone(DEFAULT_COLLABORATION_POLICY);
      const first = structuredClone(policy.accessTiers.find((tier) => tier.id === 'models')!);
      first.id = 'alpha-tier';
      first.name = 'Alpha';
      first.allowedModels = ['openai:same'];
      const second = structuredClone(first);
      second.id = 'beta-tier';
      second.name = 'Beta';
      second.allowedModels = ['anthropic:same'];
      await host.updatePolicy({
        ...policy,
        joinMode: 'auto',
        defaultTierId: first.id,
        accessTiers: [first, second],
      });
      for (const tier of [first, second]) {
        const invite = await host.createInvite(tier.id);
        const token = new URL(invite).searchParams.get('token');
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token!)}&name=${tier.name}`,
        );
        guests.push(ws);
        await nextMessage(ws, 'init');
      }
      for (let i = 0; i < 100 && joined.length !== 2; i++) await Bun.sleep(10);
      expect(joined).toHaveLength(2);
      const catalog = {
        hostName: 'Synthetic host',
        providers: ['openai', 'anthropic'].map((provider) => ({
          provider,
          label: provider,
          agentic: false,
          risk: 'ok',
          models: [{ id: 'same', name: 'Same' }],
        })),
      };
      const firstResult = nextMessage(guests[0]!, 'provider-catalog');
      const secondResult = nextMessage(guests[1]!, 'provider-catalog');
      host.broadcast({ type: 'provider-catalog', catalog });
      expect((await firstResult).catalog).toMatchObject({ providers: [{ provider: 'openai' }] });
      expect((await secondResult).catalog).toMatchObject({
        providers: [{ provider: 'anthropic' }],
      });
      const onlyFirst = nextMessage(guests[0]!, 'provider-catalog');
      let leaked = false;
      guests[1]!.addEventListener('message', (event) => {
        if (JSON.parse(String(event.data)).type === 'provider-catalog') leaked = true;
      });
      host.sendToGuest(joined[0]!, { type: 'provider-catalog', catalog });
      expect((await onlyFirst).catalog).toMatchObject({ providers: [{ provider: 'openai' }] });
      await Bun.sleep(30);
      expect(leaked).toBe(false);
    } finally {
      unsubscribe();
      guests.forEach((ws) => ws.close());
      await host.endSession();
    }
  });

  test('public join-code resolution never requires or exposes the host secret', async () => {
    const createdResponse = await fetch(`${relayUrl}/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-host-secret': hostSecret },
      body: JSON.stringify({ sessionId: 'public-code-separation' }),
    });
    const created = (await createdResponse.json()) as { joinCode: string; sessionId: string };

    const publicResponse = await fetch(`${relayUrl}/code/${created.joinCode}`);
    const publicJoin = (await publicResponse.json()) as Record<string, unknown>;
    expect(publicResponse.status).toBe(200);
    expect(publicJoin.ok).toBe(true);
    expect(publicJoin.sessionId).toBe(created.sessionId);
    expect(JSON.stringify(publicJoin)).not.toContain(hostSecret);

    const unauthorizedPolicy = await fetch(`${relayUrl}/session/${created.sessionId}/policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ joinMode: 'auto' }),
    });
    expect(unauthorizedPolicy.status).toBe(401);
  });

  test('relay enforces the host access profile on guest prompts', async () => {
    const created = (await fetch(`${relayUrl}/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-host-secret': hostSecret },
      body: JSON.stringify({ sessionId: 'profile-enforcement' }),
    }).then((response) => response.json())) as {
      sessionToken: string;
      joinCode: string;
      sessionId: string;
    };

    const tier = structuredClone(DEFAULT_COLLABORATION_POLICY.accessTiers[1]!);
    tier.id = 'reviewer';
    tier.name = 'Reviewer';
    tier.allowedModels = ['openai:gpt-5'];
    tier.reasoningByModel = { 'openai:gpt-5': ['high'] };
    tier.permissions.commandAllowlist = ['git', 'bun'];
    tier.permissions.commandBlocklist = ['git push'];

    await fetch(`${relayUrl}/session/${created.sessionId}/policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-host-secret': hostSecret },
      body: JSON.stringify({
        ...structuredClone(DEFAULT_COLLABORATION_POLICY),
        sessionName: 'Review Room',
        joinMode: 'auto',
        defaultTierId: 'reviewer',
        accessTiers: [tier],
      }),
    });

    const resolved = (await fetch(`${relayUrl}/code/${created.joinCode}`).then((response) =>
      response.json(),
    )) as { inviteUrl: string };
    const guestToken = new URL(resolved.inviteUrl).searchParams.get('token');
    const host = new WebSocket(
      `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(created.sessionToken)}`,
    );
    const guest = new WebSocket(
      `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(guestToken!)}&name=Reviewer`,
    );

    const init = await nextMessage(guest, 'init');
    expect(init.sessionName).toBe('Review Room');
    expect((init.tier as { id: string }).id).toBe('reviewer');

    const forwardedPromise = nextMessage(host, 'guest-prompt');
    guest.send(
      JSON.stringify({
        type: 'guest-prompt',
        content: 'Review the patch',
        model: 'openai:gpt-5',
        reasoningLevel: 'high',
      }),
    );
    const forwarded = await forwardedPromise;
    expect(forwarded.model).toBe('openai:gpt-5');
    expect(forwarded.reasoningLevel).toBe('high');
    expect(forwarded.commandAllowlist).toEqual(['git', 'bun']);
    expect(forwarded.commandBlocklist).toEqual(['git push']);

    const filteredPromise = nextMessage(host, 'guest-prompt');
    guest.send(
      JSON.stringify({
        type: 'guest-prompt',
        content: 'Use a forbidden model',
        model: 'anthropic:claude-opus',
        reasoningLevel: 'max',
      }),
    );
    const filtered = await filteredPromise;
    expect(filtered.model).toBe('');
    expect(filtered.reasoningLevel).toBe('');

    guest.close();
    host.close();
  });

  test('team command blocklist wins over allowlist', async () => {
    const sessionId = 'team-policy-precedence';
    const bash = new BashTool();
    // This test isolates collaboration-policy precedence. Kernel sandbox
    // availability is covered separately and correctly fails closed when the
    // host cannot enforce it.
    const context = { sessionId, workingDirectory: process.cwd(), isSandboxed: false };

    setCollaborationToolPolicy(sessionId, {
      commandAllowlist: ['echo'],
      commandBlocklist: ['echo'],
    });
    const blocked = await bash.run(context, {
      id: 'blocked',
      name: 'bash',
      input: { command: 'echo should-not-run' },
    });
    expect(blocked.isError).toBe(true);
    expect(blocked.output).toContain('team access policy');

    setCollaborationToolPolicy(sessionId, {
      commandAllowlist: ['pwd'],
      commandBlocklist: [],
    });
    const allowed = await bash.run(context, {
      id: 'allowed',
      name: 'bash',
      input: { command: 'pwd' },
    });
    expect(allowed.isError).toBe(false);
    clearCollaborationToolPolicy(sessionId);
  });

  test('relay limits repeated code guessing', async () => {
    let last: Response | undefined;
    for (let attempt = 0; attempt < 21; attempt++) last = await fetch(`${relayUrl}/code/XXXXXXXX`);
    expect(last?.status).toBe(429);
    expect(await last?.json()).toMatchObject({
      ok: false,
      error: expect.stringContaining('Too many code attempts'),
    });
  });
});
