import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeStall } from './loop-lag';
import { hasPosixPermissionBits, isMac, isWindows } from './platform';
import { captureWedgeEvidence, wedgeReportDirectory } from './wedge-evidence';

let directory: string;
beforeEach(() => (directory = mkdtempSync(join(tmpdir(), 'kory-wedge-'))));
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const listing = [
  'PID PPID STAT %CPU RSS ELAPSED COMM',
  '4242 1 S 0.0 10 01:00 koryphaios',
  '4300 4242 S 0.0 10 00:10 git',
  '9999 1 S 0.0 10 00:10 unrelated',
].join('\n');
const run = async (command: string) => (command === 'ps' ? listing : 'fake output');

describe('wedge evidence', () => {
  it('writes a private report naming the backend and its children only', async () => {
    const path = (await captureWedgeEvidence(4242, { directory, run }))!;
    const report = readFileSync(path, 'utf8');
    expect(report).toContain('backend 4242 stopped answering');
    if (!isWindows()) {
      expect(report).toContain('git');
      expect(report).not.toContain('unrelated');
    }
    if (hasPosixPermissionBits()) expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('keeps only the newest five reports', async () => {
    for (let second = 0; second < 8; second++) {
      await captureWedgeEvidence(1, {
        directory,
        run,
        now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
      });
    }
    const names = readdirSync(directory).sort();
    expect(names).toHaveLength(5);
    expect(names[0]).toContain('00-00-03');
  });

  it('never throws when it cannot write', async () => {
    await captureWedgeEvidence(1, { directory, run });
    const target = join(directory, readdirSync(directory)[0]!, 'not-a-directory');
    expect(await captureWedgeEvidence(1, { directory: target, run })).toBeNull();
  });

  it('puts reports beside the app logs when a data directory is set', () => {
    expect(wedgeReportDirectory({ KORYPHAIOS_DATA_DIR: '/data' })).toBe(join('/data', 'logs'));
  });

  it('samples a real process on macOS', async () => {
    if (!isMac()) return;
    const path = (await captureWedgeEvidence(process.pid, { directory }))!;
    expect(readFileSync(path, 'utf8')).toContain('Call graph');
  }, 40_000);

  it('separates busy, swapped and blocked stalls', () => {
    const stall = describeStall(
      30_000,
      { at: 0, cpuMs: 100, majorPageFaults: 5 },
      { at: 40_000, cpuMs: 600, majorPageFaults: 9_005 },
    );
    expect(stall).toMatchObject({
      blockedMs: 30_000,
      windowMs: 40_000,
      cpuMsInWindow: 500,
      majorPageFaultsInWindow: 9_000,
    });
  });
});
