// Removing a large directory tree with rmSync blocks the event loop for the whole
// walk — long enough for the external watchdog to kill the backend. discardTree
// keeps the synchronous contract callers rely on (the path is gone on return) by
// renaming the tree aside, then deletes it off the loop.

import { randomBytes } from 'node:crypto';
import { renameSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { laneRun } from './lanes';

const pending = new Set<Promise<unknown>>();

/** Remove a directory tree without blocking. Never throws; a missing path is a no-op. */
export function discardTree(path: string): void {
  // The suffix keeps the original name as a prefix, so the stale-artifact
  // reapers that match by prefix still find a tree orphaned by a crash.
  const aside = `${path}.discard-${randomBytes(6).toString('hex')}`;
  let target = aside;
  try {
    renameSync(path, aside);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    // Rename refused (open handles, permissions): delete in place instead.
    target = path;
  }
  const removal = rm(target, { recursive: true, force: true, maxRetries: 3 });
  const tracked = removal.catch(() => undefined).finally(() => pending.delete(tracked));
  pending.add(tracked);
  laneRun('runtime.discard-tree', () => removal);
}

/** Resolves once every discarded tree has been deleted. For shutdown and tests. */
export async function settleDiscardedTrees(): Promise<void> {
  while (pending.size > 0) await Promise.all(pending);
}
