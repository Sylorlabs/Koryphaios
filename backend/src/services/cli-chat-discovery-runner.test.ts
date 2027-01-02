import { afterEach, describe, expect, it } from 'bun:test';
import {
  discoverCliChatsIsolated,
  invalidateCliChatDiscoveryCache,
  resetCliChatDiscoveryRunnerForTests,
  setCliChatDiscoveryScannerForTests,
} from './cli-chat-discovery-runner';
import type { CliChatDiscoveryResult } from './cli-chat-porting';

function result(label: string): CliChatDiscoveryResult {
  return {
    totalChats: 0,
    totalProjects: 1,
    providers: [],
    projects: [
      {
        projectPath: `/work/${label}`,
        projectName: label,
        chatCount: 0,
        providers: [],
        latestUpdatedAt: 1,
        chats: [],
      },
    ],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  resetCliChatDiscoveryRunnerForTests();
});

describe('cli chat discovery runner', () => {
  it('singleflights concurrent discovery requests', async () => {
    const pending = deferred<CliChatDiscoveryResult>();
    let scans = 0;
    setCliChatDiscoveryScannerForTests(() => {
      scans += 1;
      return pending.promise;
    });

    const first = discoverCliChatsIsolated();
    const second = discoverCliChatsIsolated({ force: true });
    expect(scans).toBe(1);

    pending.resolve(result('shared'));
    expect(await first).toBe(await second);
    expect(scans).toBe(1);
  });

  it('serves a successful scan from cache until forced or invalidated', async () => {
    let scans = 0;
    setCliChatDiscoveryScannerForTests(async () => {
      scans += 1;
      return result(`scan-${scans}`);
    });

    const first = await discoverCliChatsIsolated();
    expect(await discoverCliChatsIsolated()).toBe(first);
    expect(scans).toBe(1);

    const forced = await discoverCliChatsIsolated({ force: true });
    expect(forced).not.toBe(first);
    expect(scans).toBe(2);

    invalidateCliChatDiscoveryCache();
    const afterImport = await discoverCliChatsIsolated();
    expect(afterImport).not.toBe(forced);
    expect(scans).toBe(3);
  });

  it('does not cache a failed scan', async () => {
    let scans = 0;
    setCliChatDiscoveryScannerForTests(async () => {
      scans += 1;
      if (scans === 1) throw new Error('scanner failed');
      return result('recovered');
    });

    await expect(discoverCliChatsIsolated()).rejects.toThrow('scanner failed');
    await expect(discoverCliChatsIsolated()).resolves.toEqual(result('recovered'));
    expect(scans).toBe(2);
  });
});
