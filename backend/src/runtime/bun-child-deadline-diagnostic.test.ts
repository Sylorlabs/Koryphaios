import { afterEach, beforeEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

// Separate diagnostic only; no candidate code, evaluator, shell, or network.
// Use the same Node-compatible synchronous child API as the evaluator.
let root = '';
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kory-bun-child-deadline-'));
});
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = '';
});

function child(source: string, timeout: number) {
  const started = performance.now();
  const result = spawnSync(process.execPath, ['--no-env-file', '-e', source], {
    cwd: root,
    env: {
      PATH: [dirname(process.execPath), process.env.PATH ?? ''].filter(Boolean).join(delimiter),
      HOME: root,
      XDG_CONFIG_HOME: join(root, 'config'),
      XDG_CACHE_HOME: join(root, 'cache'),
      TMPDIR: root,
      TEMP: root,
      TMP: root,
      NO_COLOR: '1',
      TERM: 'dumb',
    },
    encoding: 'utf8',
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer: 1_000_000,
  });
  const elapsedMs = Math.round(performance.now() - started);
  return {
    result,
    elapsedMs,
    trace: `status=${String(result.status)} signal=${result.signal ?? 'none'} code=${(result.error as NodeJS.ErrnoException | undefined)?.code ?? 'none'} elapsedMs=${elapsedMs}`,
  };
}

test('an idle gap does not consume a later synchronous child deadline', async () => {
  const first = child('process.stdout.write("before")', 3_000);
  expect(first.result.error, first.trace).toBeUndefined();
  expect(first.result.status, first.trace).toBe(0);
  expect(first.result.stdout).toBe('before');

  // Deliberately let the isolated synchronous loop sit idle beyond the next
  // child budget. A fresh brief child must still get its full genuine budget.
  await Bun.sleep(3_500);
  const later = child('process.stdout.write("after")', 3_000);
  expect(later.result.error, later.trace).toBeUndefined();
  expect(later.result.status, later.trace).toBe(0);
  expect(later.result.signal, later.trace).toBeNull();
  expect(later.result.stdout).toBe('after');
});

test('a genuinely overdue child still dies at its bounded deadline', () => {
  const overdue = child('await Bun.sleep(5000); process.stdout.write("too late")', 500);
  expect((overdue.result.error as NodeJS.ErrnoException | undefined)?.code, overdue.trace).toBe(
    'ETIMEDOUT',
  );
  expect(overdue.result.status, overdue.trace).toBeNull();
  expect(overdue.result.signal, overdue.trace).toBe('SIGKILL');
  expect(overdue.elapsedMs, overdue.trace).toBeGreaterThanOrEqual(400);
  expect(overdue.elapsedMs, overdue.trace).toBeLessThan(5_000);
  expect(overdue.result.stdout ?? '').not.toContain('too late');
});
