import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';
import { localAuth } from '../../auth/local-auth';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { setContext } from '../../context';
import { ConflictError } from '../../errors/types';
import { errorHandler } from '../../middleware/error-handling';
import { agentSettingsRoutes } from './agent-settings';

const stop = mock(async (sessionId: string, agentId: string, expectedRunId?: string) => {
  if (sessionId !== 'own-chat' || agentId !== 'worker-real')
    throw new ConflictError('Worker no longer belongs to this chat.');
  if (expectedRunId && expectedRunId !== 'run-current')
    throw new ConflictError('The worker has moved to a different turn.');
  return true;
});
const wait = mock(async () => undefined);
const app = new Elysia().onError(errorHandler).use(agentSettingsRoutes);
let authorization = '';
beforeAll(() => {
  authorization = buildLocalBearerToken(localAuth.createSession(['*']));
  setContext({ kory: { stopWorkerQueue: stop, waitForAgentIdle: wait } } as never);
});
afterAll(() => localAuth.dispose());

function cancel(sessionId: string, run = 'run-current', authenticated = true) {
  const query = new URLSearchParams({ sessionId, expectedRunId: run });
  return app.handle(
    new Request(`http://localhost/api/agent/worker-real/cancel?${query}`, {
      method: 'POST',
      headers: authenticated ? { authorization } : {},
    }),
  );
}

describe('explicit agent Stop route', () => {
  test('forwards the observed worker identity and run, and acknowledges actual stop', async () => {
    const response = await cancel('own-chat');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, data: { cancelled: true } });
    expect(stop).toHaveBeenLastCalledWith('own-chat', 'worker-real', 'run-current');
    expect(wait).toHaveBeenCalledWith('worker-real', 1500);
  });
  test('rejects stale and cross-chat stops, and does not call the manager without auth', async () => {
    expect((await cancel('other-chat')).status).toBe(409);
    expect((await cancel('own-chat', 'run-old')).status).toBe(409);
    const prior = stop.mock.calls.length;
    expect((await cancel('own-chat', 'run-current', false)).status).toBe(401);
    expect(stop.mock.calls.length).toBe(prior);
  });
});
