import { afterEach, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { localAuth } from '../auth/local-auth';
import { buildLocalBearerToken } from '../auth/local-route-auth';
import { setContext } from '../context';
import { errorHandler } from '../middleware/error-handling';
import { collaborationRoutes } from './collaboration';
import { buildSharedCatalog, setSharedProviders } from '../collaboration/remote-provider-host';

const app = new Elysia().onError(errorHandler).use(collaborationRoutes);
function req(body?: unknown, auth = true) {
  return new Request('http://localhost/api/collab/providers/shared', {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(auth ? { Authorization: buildLocalBearerToken(localAuth.createSession(['*'])) } : {}),
      'Content-Type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
afterEach(() => setSharedProviders([]));
test('local authenticated settings and host share use the same verified active account, never a detected phantom', async () => {
  let active = 'account-a';
  const status = [
    {
      name: 'openai',
      connectionState: 'verified',
      enabled: true,
      adapterAvailable: true,
      models: ['alpha'],
      allAvailableModels: [
        { id: 'alpha', name: 'Alpha' },
        { id: 'disabled', name: 'Disabled' },
      ],
    },
    {
      name: 'phantom',
      connectionState: 'detected',
      enabled: true,
      adapterAvailable: true,
      activeAccountId: 'phantom-account',
      models: ['alpha'],
      allAvailableModels: [{ id: 'alpha', name: 'Alpha' }],
    },
    {
      name: 'other',
      connectionState: 'verified',
      enabled: true,
      adapterAvailable: true,
      activeAccountId: 'unbound',
      models: ['alpha'],
      allAvailableModels: [{ id: 'alpha', name: 'Alpha' }],
    },
    {
      name: 'omnirush',
      connectionState: 'verified',
      enabled: true,
      adapterAvailable: true,
      activeAccountId: 'cli-account',
      models: ['alpha'],
      allAvailableModels: [{ id: 'alpha', name: 'Alpha' }],
    },
  ];
  setContext({
    providers: {
      getStatus: () => [{ ...status[0], activeAccountId: active }, ...status.slice(1)],
      getConfigs: () => ({
        openai: { activeAccountId: active, apiKey: 'synthetic-never-return' },
        phantom: { activeAccountId: 'phantom-account' },
        other: { activeAccountId: 'different' },
        omnirush: { activeAccountId: 'cli-account' },
      }),
    },
  } as never);
  expect((await app.handle(req(undefined, false))).status).toBe(401);
  const result = await app.handle(req());
  expect(result.status).toBe(200);
  const data = ((await result.json()) as any).data;
  expect(data.candidates.map((row: any) => row.provider)).toEqual(['openai', 'omnirush']);
  expect(data.candidates[0]).toMatchObject({
    accountId: 'account-a',
    models: [{ id: 'alpha', name: 'Alpha' }],
    available: true,
  });
  expect(data.candidates[1]).toMatchObject({ available: false, agentic: true });
  expect(JSON.stringify(data)).not.toContain('synthetic-never-return');
  for (const body of [
    { providers: ['openai'], models: { openai: ['alpha'] } },
    { providers: ['openai'], models: { openai: ['alpha'] }, accounts: { openai: 'wrong' } },
    { providers: ['openai'], models: { openai: ['disabled'] }, accounts: { openai: 'account-a' } },
    { providers: ['phantom'], accounts: { phantom: 'phantom-account' } },
    { providers: ['omnirush'], accounts: { omnirush: 'cli-account' } },
  ])
    expect((await app.handle(req(body))).status).toBe(400);
  expect(
    (
      await app.handle(
        req({
          providers: ['openai'],
          models: { openai: ['alpha'] },
          accounts: { openai: 'account-a' },
        }),
      )
    ).status,
  ).toBe(200);
  expect(buildSharedCatalog('Host', true).providers).toHaveLength(1);
  expect(JSON.stringify(buildSharedCatalog('Host', true))).not.toContain('account-a');
  active = 'account-b';
  const changed = ((await (await app.handle(req())).json()) as any).data;
  expect(changed.shared).toEqual([]);
  expect(changed.sharedAccounts).toEqual({});
  expect(changed.unavailableSelectionCount).toBe(1);
  expect(buildSharedCatalog('Host', true).providers).toEqual([]);
  active = 'account-a';
  expect(buildSharedCatalog('Host', true).providers).toEqual([]);
});
