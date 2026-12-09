import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SERVER } from '../constants';
import {
  PORT_FALLBACK_ATTEMPTS,
  bindWithPortFallback,
  findRunningBackend,
  isAddressInUse,
} from './port-binding';

const HOST = '127.0.0.1';
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function listen(port: number, body: unknown = 'someone else') {
  const server = Bun.serve({
    port,
    hostname: HOST,
    fetch: () => Response.json(body),
  });
  cleanups.push(() => server.stop(true));
  return server;
}

function marker(content: unknown): string {
  const directory = mkdtempSync(join(tmpdir(), 'kory-port-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, '.active-port.json');
  writeFileSync(path, JSON.stringify(content));
  return path;
}

const inUse = () => Object.assign(new Error('Failed to start server.'), { code: 'EADDRINUSE' });

describe('bindWithPortFallback', () => {
  test('moves past a port another program is really holding', async () => {
    const taken = listen(0).port!;
    const bound = await bindWithPortFallback(taken, (port) => listen(port, 'kory'));

    expect(bound.port).toBeGreaterThan(taken);
    expect(bound.server.port).toBe(bound.port);
    expect(await (await fetch(`http://${HOST}:${bound.port}`)).json()).toBe('kory');
    expect(await (await fetch(`http://${HOST}:${taken}`)).json()).toBe('someone else');
  });

  test('recognizes the error Bun actually throws', () => {
    const taken = listen(0).port!;
    let thrown: unknown;
    try {
      listen(taken);
    } catch (error) {
      thrown = error;
    }
    expect(isAddressInUse(thrown)).toBe(true);
  });

  test('keeps walking while ports stay taken', async () => {
    const tried: number[] = [];
    const bound = await bindWithPortFallback(40_000, (port) => {
      tried.push(port);
      if (port < 40_003) throw inUse();
      return port;
    });
    expect(bound.port).toBe(40_003);
    expect(tried).toEqual([40_000, 40_001, 40_002, 40_003]);
  });

  test('gives up after the range and says which ports were tried', async () => {
    let attempts = 0;
    const result = bindWithPortFallback(40_000, () => {
      attempts += 1;
      throw inUse();
    });
    await expect(result).rejects.toThrow(`Ports 40000-${40_000 + PORT_FALLBACK_ATTEMPTS}`);
    expect(attempts).toBe(PORT_FALLBACK_ATTEMPTS + 1);
  });

  test('never goes past the last port number', async () => {
    const tried: number[] = [];
    const result = bindWithPortFallback(65_534, (port) => {
      tried.push(port);
      throw inUse();
    });
    await expect(result).rejects.toThrow('Ports 65534-65535');
    expect(tried).toEqual([65_534, 65_535]);
  });

  test('does not retry other failures', async () => {
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    let attempts = 0;
    const result = bindWithPortFallback(80, () => {
      attempts += 1;
      throw denied;
    });
    await expect(result).rejects.toBe(denied);
    expect(attempts).toBe(1);
  });

  test('refuses to start beside a backend already serving the same data folder', async () => {
    const peerPid = process.pid + 1;
    const peer = listen(0, { ok: true, data: { pid: peerPid } });
    const activePortPath = marker({ pid: peerPid, port: peer.port, host: HOST });

    const result = bindWithPortFallback(peer.port!, (port) => listen(port), { activePortPath });
    await expect(result).rejects.toThrow(`pid ${peerPid}`);
  });
});

describe('findRunningBackend', () => {
  test('ignores a stale marker whose port now belongs to another program', async () => {
    const other = listen(0, { ok: true, data: { pid: 1 } });
    expect(
      await findRunningBackend(marker({ pid: process.pid + 1, port: other.port, host: HOST })),
    ).toBeNull();
  });

  test('ignores a marker nothing answers, a broken marker and a missing one', async () => {
    const gone = Bun.serve({ port: 0, hostname: HOST, fetch: () => new Response() });
    const port = gone.port;
    gone.stop(true);
    expect(await findRunningBackend(marker({ pid: process.pid + 1, port, host: HOST }))).toBeNull();
    expect(await findRunningBackend(marker({ port: 'nope' }))).toBeNull();
    expect(await findRunningBackend(join(tmpdir(), 'kory-port-missing.json'))).toBeNull();
  });
});

test('the installed app and the tools agree on the packaged port', () => {
  const config = readFileSync(
    resolve(import.meta.dir, '../../../desktop/src-tauri/src/config.rs'),
    'utf-8',
  );
  const defaults = config.slice(config.indexOf('impl Default for ServerConfig'));
  expect(Number(/port: (\d+),/.exec(defaults)?.[1])).toBe(SERVER.PACKAGED_PORT);
});
