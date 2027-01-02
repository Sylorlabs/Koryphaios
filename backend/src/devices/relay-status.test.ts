import { expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeviceRelay } from '../../../relay/devices';
import { DeviceService } from './service';

async function waitUntil(condition: () => boolean, timeout = 2000) {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for relay status');
    await Bun.sleep(20);
  }
}

test('only challenge and registration 401s signal authentication, including on retry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'device-status-'));
  const relay = new DeviceRelay();
  let failure = { path: '/devices/challenge', status: 401 };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, host) {
      if (new URL(request.url).pathname === failure.path)
        return new Response('Non-JSON proxy response', { status: failure.status });
      return (await relay.fetch(request, host as never)) ?? new Response(null, { status: 404 });
    },
    websocket: {
      open: (socket) => relay.open(socket as never),
      message: (socket, message) => relay.message(socket as never, message),
      close: (socket) => relay.close(socket as never),
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  const local = new DeviceService(join(root, 'local'), url);
  const peer = new DeviceService(join(root, 'peer'), url);
  try {
    await local.initialize();
    expect(local.status()).toMatchObject({ connected: false, authenticationRequired: true });

    failure = { path: '/devices/register', status: 503 };
    await expect(local.invite()).rejects.toThrow('503');
    expect(local.status()).not.toHaveProperty('authenticationRequired');
    expect(local.status().error).toContain('503');

    failure.status = 401;
    await expect(local.invite()).rejects.toThrow('401');
    expect(local.status().authenticationRequired).toBe(true);

    // Recover on the client's scheduled retry without a new user operation.
    failure.path = '/devices/pair/start';
    await waitUntil(() => local.status().connected, 8000);
    expect(local.status().error).toBeNull();
    await expect(local.invite()).rejects.toThrow('401');
    expect(local.status()).not.toHaveProperty('authenticationRequired');
    expect(local.configureAccountWideDeviceAccess(false)).not.toHaveProperty(
      'authenticationRequired',
    );
    local.configureAccountWideDeviceAccess(true);

    failure.path = '';
    await peer.initialize();
    const { code } = await peer.invite();
    await local.pair(code);
    await waitUntil(() => peer.status().requests.length > 0);
    await peer.decide(local.status().local!.id, true);
    await waitUntil(() => local.status().peers[0]?.online === true);
    await server.stop(true);
    await waitUntil(() => !local.status().connected);
    expect(local.status().peers[0]?.online).toBe(false);
    await expect(local.invite()).rejects.toThrow();
    expect(local.status()).not.toHaveProperty('authenticationRequired');
    expect(local.status().error).toBeTruthy();
    expect(await local.configureRelay('')).not.toHaveProperty('authenticationRequired');
  } finally {
    local.stop();
    peer.stop();
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
