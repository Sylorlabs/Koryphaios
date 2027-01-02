import { afterEach, describe, expect, mock, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KoryphaiosConfig } from '@koryphaios/shared';
import type { ProviderRegistry, ToolRegistry } from '../providers';
import type { IMessageStore } from '../stores/message-store';
import { KoryManager } from './manager';
import {
  currentAgentId,
  currentDelegatingAgentId,
  currentDelegationDepth,
  runAsAgent,
} from './delegation-depth';

/**
 * A worker's `agent.spawned` event names its parent from the delegation frame
 * that started it. These tests drive the real delegate path with the worker
 * pipeline stubbed at its entry, and record the frame each worker would read.
 */
const testDirectories: string[] = [];

function createManager() {
  const directory = mkdtempSync(join(tmpdir(), 'kory-agent-lineage-'));
  testDirectories.push(directory);
  const providers = {
    resolveProvider: mock(async () => undefined),
    getAvailable: () => [],
    getStatus: () => [],
    isQuotaError: () => false,
  } as unknown as ProviderRegistry;
  const messages = { getById: async () => undefined } as unknown as IMessageStore;
  return new KoryManager(
    providers,
    {} as ToolRegistry,
    directory,
    {} as KoryphaiosConfig,
    undefined,
    messages,
  );
}

type Internal = {
  delegateWorkerForCaller(
    sessionId: string,
    request: { task: string; wait: boolean; signal?: AbortSignal },
  ): Promise<string>;
  runWorkerPipeline: (...args: unknown[]) => Promise<string>;
};

afterEach(() => {
  for (const directory of testDirectories.splice(0)) {
    if (existsSync(directory)) rmSync(directory, { recursive: true, force: true });
  }
});

describe('agent lineage on delegated workers', () => {
  test('a top-level worker is parented to the manager', async () => {
    const manager = createManager();
    try {
      const internal = manager as unknown as Internal;
      const seen: Array<{ depth: number; parent: string | undefined }> = [];
      internal.runWorkerPipeline = mock(async () => {
        seen.push({ depth: currentDelegationDepth(), parent: currentDelegatingAgentId() });
        return 'done';
      });
      await internal.delegateWorkerForCaller('session-lineage', { task: 'edit', wait: true });
      expect(seen).toEqual([{ depth: 1, parent: 'kory-manager' }]);
    } finally {
      manager.shutdown();
    }
  });

  test('a sub-worker is parented to the delegating worker, not the manager', async () => {
    const manager = createManager();
    try {
      const internal = manager as unknown as Internal;
      const seen: Array<{ depth: number; parent: string | undefined }> = [];
      internal.runWorkerPipeline = mock(async (...args: unknown[]) => {
        seen.push({ depth: currentDelegationDepth(), parent: currentDelegatingAgentId() });
        const task = args[1] as string;
        if (task === 'top') {
          // Mirrors executeWithProvider's delegate hook: the running worker
          // is the delegator of whatever it starts.
          return runAsAgent('worker-depth1', () =>
            internal.delegateWorkerForCaller('session-lineage', { task: 'sub', wait: true }),
          );
        }
        return 'sub-done';
      });
      const result = await internal.delegateWorkerForCaller('session-lineage', {
        task: 'top',
        wait: true,
      });
      expect(result).toBe('sub-done');
      expect(seen).toEqual([
        { depth: 1, parent: 'kory-manager' },
        { depth: 2, parent: 'worker-depth1' },
      ]);
    } finally {
      manager.shutdown();
    }
  });

  test('runAsAgent keeps the depth and does not leak a parent into sibling frames', async () => {
    const manager = createManager();
    try {
      const internal = manager as unknown as Internal;
      internal.runWorkerPipeline = mock(async () => 'ok');
      await runAsAgent('worker-x', async () => {
        expect(currentAgentId()).toBe('worker-x');
        expect(currentDelegatingAgentId()).toBeUndefined();
        expect(currentDelegationDepth()).toBe(0);
        await new Promise((resolve) => setTimeout(resolve, 1));
        expect(currentAgentId()).toBe('worker-x');
      });
      expect(currentAgentId()).toBeUndefined();
    } finally {
      manager.shutdown();
    }
  });
});
