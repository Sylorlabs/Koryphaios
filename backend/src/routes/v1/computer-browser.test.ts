import { expect, test } from 'bun:test';
import type { ComputerPlatformAdapter } from '@koryphaios/shared';
import { WORKSPACE_BROWSER_APP_ID, defaultComputerUseSettings } from '@koryphaios/shared';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { localAuth } from '../../auth/local-auth';
import { DEFAULT_AGENT_SETTINGS } from '../../agent-settings';
import { createComputerUseTools } from '../../computer-use/tools';
import { listBrowserTabs } from '../../computer-use/browser-tabs';
import { endComputerActivity } from '../../computer-use/live';
import { computerBrowserRoutes } from './computer-browser';

test('routes a tool to the owning browser tab when native control is unavailable', async () => {
  const sessionId = 'browser-tool-test';
  const windowId = 'view-1';
  const instanceId = 'test-browser-instance';
  const identity = { sessionId, windowId, instanceId };
  const auth = localAuth.createSession();
  const unrelatedAuth = localAuth.createSession();
  const pollAbort = new AbortController();
  const adapter: ComputerPlatformAdapter = {
    status: async () => ({ platform: 'test', available: false, capabilities: [], limitations: [] }),
    execute: async () => {
      throw new Error('Native adapter must not dispatch a browser action');
    },
  };
  const observe = createComputerUseTools({
    adapter,
    timeoutMs: 1500,
    loadSettings: () => ({
      ...DEFAULT_AGENT_SETTINGS,
      permissionMode: 'yolo',
      computerUse: {
        ...defaultComputerUseSettings(),
        apps: [
          {
            appId: WORKSPACE_BROWSER_APP_ID,
            label: 'Fixture browser',
            capabilities: { observe: 'allow' },
          },
        ],
      },
    }),
  }).find((tool) => tool.name === 'computer_observe')!;
  const post = (path: string, fields: object, actor = auth, signal?: AbortSignal) =>
    computerBrowserRoutes.handle(
      new Request(`http://localhost/api/v1/computer-use/browser/${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: buildLocalBearerToken(actor),
        },
        body: JSON.stringify({ ...identity, ...fields }),
        signal,
      }),
    );
  const call = (owner: string) =>
    observe.run(
      { sessionId: owner, workingDirectory: '/unused', callerRole: 'manager' },
      {
        id: 'observe-tab',
        name: observe.name,
        input: { appId: WORKSPACE_BROWSER_APP_ID, windowId },
      },
    );
  try {
    const registered = post(
      'poll',
      {
        origin: 'https://fixture.example',
        title: 'Fixture',
      },
      auth,
      pollAbort.signal,
    );
    for (let attempt = 0; !listBrowserTabs(sessionId).length && attempt < 50; attempt++) {
      await Bun.sleep(10);
    }

    expect((await call('another-chat')).isError).toBe(true);
    const observing = call(sessionId);
    const { data: command } = await (await registered).json();
    expect(command).toMatchObject({ action: { kind: 'observe', target: { windowId } } });
    const result = { id: command.id, result: { text: 'Fixture tab text' } };
    expect((await (await post('result', result, unrelatedAuth)).json()).ok).toBe(false);
    expect((await (await post('result', result)).json()).ok).toBe(true);

    const observed = await observing;
    expect(observed.isError).toBe(false);
    expect(observed.images).toBeUndefined();
    expect(observed.output).toContain('Fixture tab text');
    expect((await (await post('result', result)).json()).ok).toBe(false);
  } finally {
    pollAbort.abort();
    await post('close', {});
    localAuth.revokeSession(unrelatedAuth.sessionId);
    localAuth.revokeSession(auth.sessionId);
    endComputerActivity(sessionId);
  }
});
