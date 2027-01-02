import { ProviderRegistry } from '../registry';
import type { Provider, ProviderEvent, StreamRequest } from '../types';
import { ManagerTurnService } from '../../kory/services/ManagerTurnService';

import { expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UserCredentialsService } from '../../services/user-credentials';
import { discoverFreebuffAccounts } from '../auth-utils';
import {
  getCachedProviderAccounts,
  invalidateProviderAccountsCache,
  listProviderAccounts,
} from '../provider-accounts';

it('a missing active account stays unselected in live and cached account lists', async () => {
  const list = spyOn(UserCredentialsService.prototype, 'list').mockResolvedValue([
    { id: 'remaining', provider: 'openai', type: 'apiKey', createdAt: 1 } as never,
  ]);
  try {
    const live = await listProviderAccounts('openai', {
      name: 'openai',
      activeAccountId: 'removed',
    } as never);
    expect(live.map(({ id, active }) => [id, active])).toEqual([['remaining', false]]);
    expect(getCachedProviderAccounts('openai', 'removed')[0]?.active).toBe(false);
    expect(getCachedProviderAccounts('openai', 'remaining')[0]?.active).toBe(true);
  } finally {
    list.mockRestore();
    invalidateProviderAccountsCache('openai');
  }
});

for (const name of ['omnirush', 'workbuddy-desktop', 'devin', 'openai'] as const) {
  it(`rejects unavailable ${name} account before dispatching to the default login`, async () => {
    const registry = new ProviderRegistry();
    const requests: StreamRequest[] = [];
    registry.registerRemoteProvider({
      name,
      config: {},
      isAvailable: () => true,
      listModels: () => [],
      async *streamResponse(request) {
        requests.push(request);
        yield { type: 'content_delta', content: 'unexpected default login' };
      },
    });
    const events: ProviderEvent[] = [];
    for await (const event of registry.executeWithRetry(
      {
        model: 'selected',
        requiredProvider: name,
        accountId: 'removed',
        messages: [{ role: 'user', content: 'private prompt' }],
        systemPrompt: '',
      },
      name,
    ))
      events.push(event);
    expect(requests).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'error', errorTransient: false });
    expect(events[0]?.error).toContain('selected account');
  });
}

it('dispatches Freebuff catalog accounts and rejects removed profiles', async () => {
  const profileDir = mkdtempSync(join(tmpdir(), 'manicode-account-test-'));
  const previousProfile = process.env.FREEBUFF_CONFIG_DIR;
  process.env.FREEBUFF_CONFIG_DIR = profileDir;
  try {
    const credentials = join(profileDir, 'credentials.json');
    writeFileSync(
      credentials,
      JSON.stringify({
        default: { authToken: 'fixture-token', fingerprintId: 'fixture-id' },
      }),
    );
    const accountId = discoverFreebuffAccounts().find(
      (account) => account.profileDir === profileDir,
    )?.id;
    expect(accountId).toBeTruthy();

    const registry = new ProviderRegistry();
    const requests: StreamRequest[] = [];
    registry.registerRemoteProvider({
      name: 'freebuff',
      config: { name: 'freebuff', authToken: 'cli:freebuff:detected' },
      isAvailable: () => true,
      listModels: () => [],
      async *streamResponse(request) {
        requests.push(request);
        yield { type: 'content_delta', content: 'Selected profile' };
        yield { type: 'complete' };
      },
    });
    async function turn(): Promise<ProviderEvent[]> {
      return Array.fromAsync(
        registry.executeWithRetry(
          {
            model: 'freebuff/cli-default',
            requiredProvider: 'freebuff',
            accountId,
            messages: [{ role: 'user', content: 'Fixture prompt' }],
            systemPrompt: '',
          },
          'freebuff',
        ),
      );
    }
    expect((await turn())[0]).toMatchObject({ type: 'content_delta', content: 'Selected profile' });
    expect(requests.map((request) => request.accountId)).toEqual([accountId]);

    rmSync(credentials);
    expect(await turn()).toEqual([
      expect.objectContaining({ type: 'error', errorTransient: false }),
    ]);
    expect(requests).toHaveLength(1);
  } finally {
    if (previousProfile === undefined) delete process.env.FREEBUFF_CONFIG_DIR;
    else process.env.FREEBUFF_CONFIG_DIR = previousProfile;
    rmSync(profileDir, { recursive: true, force: true });
  }
});

it('binds tool summaries to the caller account and keeps a local preview after removal', async () => {
  const requests: StreamRequest[] = [];
  const provider: Provider = {
    name: 'openai',
    config: { activeAccountId: 'default' },
    isAvailable: () => true,
    listModels: () => [],
    async *streamResponse(request) {
      requests.push(request);
      yield { type: 'content_delta', content: 'Summary' };
    },
  };
  const registry = new ProviderRegistry();
  const bind = spyOn(registry, 'bindProviderAccount').mockImplementation(async (_, id) =>
    id === 'worker' ? provider : undefined,
  );
  const service = new ManagerTurnService({ providers: registry } as never);
  const input = {
    provider,
    model: 'selected',
    projectRoot: '.',
    sessionId: 'chat',
    signal: new AbortController().signal,
    toolName: 'read_file',
    label: 'File',
    output: 'private',
  };
  expect(await service.summarizeToolOutputForContext({ ...input, accountId: 'worker' })).toBe(
    'Summary',
  );
  expect(
    await service.summarizeToolOutputForContext({ ...input, accountId: 'removed' }),
  ).toBeNull();
  expect(bind).toHaveBeenCalledTimes(2);
  expect(requests.map(({ sessionId, accountId }) => [sessionId, accountId])).toEqual([
    ['chat:tool-summary', 'worker'],
  ]);
});
