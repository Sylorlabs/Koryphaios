// What a wedged backend was doing, captured by the watchdog while it is still
// wedged. A killed process leaves nothing behind, so without this every freeze
// is a guess. Node builtins and the platform module only: this runs inside the
// dependency-free watchdog child.

import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { loadavg, freemem, totalmem, tmpdir } from 'node:os';
import { join } from 'node:path';
import { isLinux, isMac } from './platform';

const KEEP_REPORTS = 5;
const COMMAND_TIMEOUT_MS = 15_000;
const REPORT_PREFIX = 'wedge-';

export type RunCommand = (command: string, args: string[]) => Promise<string>;

const runCommand: RunCommand = (command, args) =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      { encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => resolve(error && !stdout ? `unavailable: ${error.message}` : stdout),
    );
  });

export function wedgeReportDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const dataDir = env.KORYPHAIOS_DATA_DIR?.trim();
  return dataDir ? join(dataDir, 'logs') : join(tmpdir(), 'koryphaios-wedge-reports');
}

/** Process names only: command lines can carry credentials. */
function childProcesses(listing: string, parentPid: number): string {
  const rows = listing.split('\n');
  const own = rows.filter((row, index) => {
    if (index === 0) return true;
    const [pid, ppid] = row.trim().split(/\s+/);
    return Number(pid) === parentPid || Number(ppid) === parentPid;
  });
  return own.join('\n');
}

async function stacks(pid: number, run: RunCommand): Promise<string> {
  if (isMac()) return run('/usr/bin/sample', [String(pid), '3', '-mayDie']);
  if (isLinux()) {
    try {
      return ['status', 'wchan', 'io']
        .map((name) => `--- ${name}\n${readFileSync(`/proc/${pid}/${name}`, 'utf8')}`)
        .join('\n');
    } catch (error) {
      return `unavailable: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return 'Stack capture is not available on this platform.';
}

/**
 * Write one report about `pid` and keep only the newest few. Returns its path,
 * or null when it could not be written. Never throws: evidence must not get in
 * the way of restarting a dead backend.
 */
export async function captureWedgeEvidence(
  pid: number,
  options: { directory?: string; run?: RunCommand; now?: () => Date } = {},
): Promise<string | null> {
  try {
    const directory = options.directory ?? wedgeReportDirectory();
    const run = options.run ?? runCommand;
    const at = (options.now ?? (() => new Date()))().toISOString();
    const processes =
      isMac() || isLinux()
        ? childProcesses(await run('ps', ['-Ao', 'pid,ppid,stat,%cpu,rss,etime,comm']), pid)
        : 'Process listing is not available on this platform.';
    const swap = isMac() ? await run('/usr/sbin/sysctl', ['-n', 'vm.swapusage']) : '';
    const report = [
      `Koryphaios backend ${pid} stopped answering at ${at}`,
      `load average: ${loadavg()
        .map((value) => value.toFixed(2))
        .join(' ')}`,
      `memory: ${Math.round(freemem() / 2 ** 20)} MB free of ${Math.round(totalmem() / 2 ** 20)} MB`,
      swap.trim() ? `swap: ${swap.trim()}` : '',
      '',
      '=== backend and its child processes ===',
      processes,
      '',
      '=== stacks ===',
      await stacks(pid, run),
    ].join('\n');

    mkdirSync(directory, { recursive: true });
    const path = join(directory, `${REPORT_PREFIX}${at.replace(/[:.]/g, '-')}-${pid}.txt`);
    writeFileSync(path, report, { mode: 0o600 });
    const reports = readdirSync(directory)
      .filter((name) => name.startsWith(REPORT_PREFIX) && name.endsWith('.txt'))
      .sort()
      .reverse();
    for (const stale of reports.slice(KEEP_REPORTS))
      rmSync(join(directory, stale), { force: true });
    return path;
  } catch {
    return null;
  }
}
