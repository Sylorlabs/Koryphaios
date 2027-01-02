import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// A recursive rmSync walks the whole tree on the event loop. On a provider
// workspace or sandbox home that is long enough for the watchdog to kill the
// backend. These directories hold per-turn trees of unbounded size and must
// delete through runtime/discard-tree.
const GUARDED = ['providers', 'security', 'collaboration', 'computer-use', 'kory/services'];

// Lock and lease directories hold a handful of files; deleting them must stay
// synchronous so a lock is never observed half-released.
const SMALL_LOCK_DIRECTORIES = new Set(['freebuff-session-slots.ts']);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sources(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) && !SMALL_LOCK_DIRECTORIES.has(name)
      ? [path]
      : [];
  });
}

describe('blocking deletes', () => {
  test('per-turn trees are never removed with a synchronous recursive rmSync', () => {
    const offenders: string[] = [];
    for (const dir of GUARDED) {
      for (const file of sources(join(import.meta.dir, '..', dir))) {
        const text = readFileSync(file, 'utf8');
        if (/rmSync\([^)]*recursive:\s*true/s.test(text)) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
