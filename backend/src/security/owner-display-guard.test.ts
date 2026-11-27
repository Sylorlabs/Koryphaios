import { describe, expect, test } from 'bun:test';
import {
  OWNER_DISPLAY_REASON,
  killOwnerDisplayProcesses,
  killOwnerDisplayProcessesAsync,
  ownerDisplayRefusal,
  ownerDisplayTargets,
} from './owner-display-guard';

describe('owner display guard', () => {
  test('a Kory operations process is refused with the reason it belongs on the VM', () => {
    expect(ownerDisplayRefusal('target/debug/kory operations')).toBe(OWNER_DISPLAY_REASON);
    expect(
      ownerDisplayRefusal('/Applications/kory-operations.app/Contents/MacOS/kory_operations'),
    ).toBe(OWNER_DISPLAY_REASON);
    expect(OWNER_DISPLAY_REASON).toMatch(/virtual machine/iu);
  });

  test('unrelated windows keep running', () => {
    expect(ownerDisplayRefusal('bun run --filter backend dev')).toBeNull();
    expect(ownerDisplayRefusal('target/debug/koryphaios')).toBeNull();
    expect(ownerDisplayRefusal('node /opt/koryphaios/frontend/vite')).toBeNull();
  });

  test('the sweep never reports its own process', () => {
    const stopped = killOwnerDisplayProcesses();
    expect(stopped.every((entry) => entry.pid !== process.pid)).toBe(true);
    expect(stopped.every((entry) => ownerDisplayRefusal(entry.command) !== null)).toBe(true);
  });
});

describe('owner display sweep matching', () => {
  const LONG_COMMAND = `kory operations ${'x'.repeat(300)}`;
  const LISTING = [
    '    1 /sbin/launchd',
    '  412 target/debug/kory operations --serve',
    '  913 /Applications/kory-operations.app/Contents/MacOS/kory_operations',
    '  500 node /opt/koryphaios/frontend/vite',
    `  ${process.pid} bun run kory operations self`,
    '  777 tests owner-display-guard fixture kory operations',
    `  555 ${LONG_COMMAND}`,
    'garbage line without a pid',
    '',
  ].join('\n');

  test('ownerDisplayTargets selects only forbidden commands from a listing', () => {
    const targets = ownerDisplayTargets(LISTING);
    // The self-pid line, the guard's own command line, unrelated processes, and
    // unparseable rows are all skipped.
    expect(targets.map((t) => t.pid)).toEqual([412, 913, 555]);
    expect(targets.every((t) => t.reason === OWNER_DISPLAY_REASON)).toBe(true);
  });

  test('ownerDisplayTargets truncates reported commands at 240 chars', () => {
    const targets = ownerDisplayTargets(LISTING);
    const long = targets.find((t) => t.pid === 555);
    expect(long?.command.length).toBe(240);
  });

  test('the async sweep stops exactly the same pids as the sync sweep for the same listing', async () => {
    const killedSync: number[] = [];
    const killedAsync: number[] = [];
    const syncStopped = killOwnerDisplayProcesses(Date.now, {
      readListing: () => LISTING,
      kill: (pid) => killedSync.push(pid),
    });
    const asyncStopped = await killOwnerDisplayProcessesAsync(Date.now, {
      readListing: () => Promise.resolve(LISTING),
      kill: (pid) => killedAsync.push(pid),
    });
    expect(killedAsync).toEqual(killedSync);
    expect(asyncStopped).toEqual(syncStopped);
  });

  test('the async sweep accepts a synchronous listing source too', async () => {
    const stopped = await killOwnerDisplayProcessesAsync(Date.now, {
      readListing: () => LISTING,
      kill: () => {},
    });
    expect(stopped.map((s) => s.pid)).toEqual([412, 913, 555]);
  });

  test('a target that is already gone does not keep the rest from stopping', async () => {
    const stopped = await killOwnerDisplayProcessesAsync(Date.now, {
      readListing: () => LISTING,
      kill: (pid) => {
        if (pid === 913) throw new Error('ESRCH');
      },
    });
    expect(stopped.map((s) => s.pid)).toEqual([412, 555]);
  });

  test('an empty listing stops nothing and still resolves', async () => {
    const stopped = await killOwnerDisplayProcessesAsync(Date.now, {
      readListing: () => '',
      kill: () => {
        throw new Error('kill must not be called');
      },
    });
    expect(stopped).toEqual([]);
  });
});
