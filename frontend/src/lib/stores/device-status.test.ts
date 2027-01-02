import { expect, test, vi } from 'vitest';
import { deviceStore } from './devices.svelte';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('$lib/api.svelte', () => ({
  apiFetch,
  parseJsonResponse: (response: Response) => response.json(),
}));
vi.mock('./sessions.svelte', () => ({ sessionStore: {} }));
vi.mock('./websocket.svelte', () => ({ wsStore: {} }));

test('incomplete device snapshots during startup or a refresh never replace a usable device list', async () => {
  const respond = (data: unknown) =>
    apiFetch.mockResolvedValueOnce(Response.json({ ok: true, data }));
  respond([]);
  await deviceStore.load(true);
  expect(deviceStore.status).toBeNull();
  const list = {
    local: null,
    peers: [{ id: 'other', name: 'My laptop', kind: 'desktop' }],
    requests: [],
  };
  respond(list);
  await deviceStore.load();
  const prior = deviceStore.status;
  expect(prior?.peers[0].id).toBe('other');
  expect(prior?.pendingPairIds).toEqual([]);
  for (const data of [{}, null, { ...list, peers: [null] }, { ...list, requests: [null] }]) {
    respond(data);
    await deviceStore.load(true);
    expect(deviceStore.status).toBe(prior);
  }
  respond([]);
  await expect(deviceStore.rename('Lab')).rejects.toThrow('device list is incomplete');
  expect(deviceStore.status).toBe(prior);
  respond({ ...list, peers: [] });
  await deviceStore.load();
  expect(deviceStore.status?.peers).toEqual([]);
});
