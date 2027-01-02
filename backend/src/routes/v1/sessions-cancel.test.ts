import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { localAuth } from '../../auth/local-auth';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { getContext, setContext } from '../../context';
import { errorHandler } from '../../middleware/error-handling';
import { sessionRoutes } from './sessions';
import { createComputerUseRoutes } from './computer-use';
import {
  computerLiveSnapshot,
  endComputerActivity,
  noteComputerActivity,
} from '../../computer-use/live';

const SESSION_ID = 'cancel-chat';
const app = new Elysia().onError(errorHandler).use(sessionRoutes).use(createComputerUseRoutes());
let authorization = '';
let cancelledWith: string[] = [];
let broadcasts: Array<{ type: string; payload: unknown; sessionId: string }> = [];

beforeAll(() => {
  authorization = buildLocalBearerToken(localAuth.createSession(['*']));
});
afterAll(() => localAuth.dispose());

beforeEach(() => {
  cancelledWith = [];
  broadcasts = [];
  setContext({
    kory: {
      activeAgentRun: (id: string, agent: string) =>
        id === SESSION_ID && agent === 'kory-manager' ? 'active-run' : undefined,
      cancelSessionWorkers: async (id: string) => {
        cancelledWith.push(id);
      },
    },
    goalDriver: { pauseForSession: async () => undefined },
    wsManager: {
      broadcastToSession: (sessionId: string, event: { type: string; payload: unknown }) => {
        broadcasts.push({ ...event, sessionId });
      },
    },
  } as never);
});

function cancel(body?: unknown): Promise<Response> {
  return app.handle(
    new Request(`http://localhost/api/sessions/${SESSION_ID}/cancel`, {
      method: 'POST',
      headers: {
        authorization,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

describe('session cancel route', () => {
  test('chat Stop closes goal admission before releasing the owner without awaiting goal storage', async () => {
    const order: string[] = [];
    const pending = Promise.withResolvers<void>();
    const { kory, goalDriver } = getContext();
    goalDriver.pauseForSession = async (id) => {
      order.push('pause ' + id);
      await pending.promise;
    };
    kory.cancelSessionWorkers = async (id) => {
      order.push('cancel ' + id);
    };
    try {
      expect((await cancel({ expectedRunId: 'previous-run' })).status).toBe(409);
      expect(order).toEqual([]);
      expect((await cancel({ expectedRunId: 'active-run' })).status).toBe(200);
      expect(order).toEqual(['pause ' + SESSION_ID, 'cancel ' + SESSION_ID]);
    } finally {
      pending.resolve();
    }
  });

  test('a plain cancel hard-stops the workers and announces the cancellation', async () => {
    const response = await cancel();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, message: 'Session cancelled' });
    expect(cancelledWith).toEqual([SESSION_ID]);
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]).toMatchObject({
      type: 'system.info',
      sessionId: SESSION_ID,
      payload: { message: 'Session cancelled' },
    });
  });

  test('a legacy purpose "steer" is accepted as a plain cancel, never a cancel-and-continue handoff', async () => {
    const response = await cancel({ purpose: 'steer' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, message: 'Session cancelled' });
    expect(cancelledWith).toEqual([SESSION_ID]);
    expect(broadcasts.map((event) => event.payload)).toEqual([{ message: 'Session cancelled' }]);
  });

  test('a delayed Stop cannot cancel a successor or broadcast a false stop', async () => {
    expect((await cancel({ expectedRunId: 'previous-run' })).status).toBe(409);
    expect(cancelledWith).toEqual([]);
    expect(broadcasts).toEqual([]);
    expect((await cancel({ expectedRunId: 'active-run' })).status).toBe(200);
    expect(cancelledWith).toEqual([SESSION_ID]);
    expect(broadcasts).toHaveLength(1);
  });

  test('the computer notice stops its owning chat without stopping another tab', async () => {
    const target = {
      appId: 'browser-test',
      windowId: 'one',
      pid: 1,
      title: 'Fixture',
      scope: 'browser-tab' as const,
    };
    noteComputerActivity({ sessionId: SESSION_ID, target, action: 'computer_observe' });
    noteComputerActivity({
      sessionId: 'another-chat',
      target: { ...target, windowId: 'two' },
      action: 'computer_observe',
    });
    try {
      const response = await app.handle(
        new Request('http://localhost/api/v1/computer-use/stop-session', {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: SESSION_ID }),
        }),
      );
      expect(response.status).toBe(200);
      expect(cancelledWith).toEqual([SESSION_ID]);
      expect(computerLiveSnapshot(Date.now(), SESSION_ID).active).toBe(false);
      expect(computerLiveSnapshot(Date.now(), 'another-chat').active).toBe(true);
    } finally {
      endComputerActivity();
    }
  });

  test('an unknown purpose is rejected before any worker is touched', async () => {
    const response = await cancel({ purpose: 'pause' });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(cancelledWith).toEqual([]);
  });
});
