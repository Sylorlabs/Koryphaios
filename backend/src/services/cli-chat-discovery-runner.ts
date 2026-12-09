/**
 * Backend-side coordinator for CLI-chat discovery.
 *
 * The scan itself is process-isolated because it walks arbitrary local CLI
 * state and can legitimately take tens of seconds on a real user machine.
 * Running it in the API process starves /api/health and every websocket client;
 * running it here keeps discovery concurrent-safe and cacheable instead.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { serverLog } from '../logger';
import { BACKEND_ROOT } from '../runtime/paths';
import { isCompiledStandalone, KORY_CLI_CHAT_SCAN_ARG } from '../runtime/standalone';
import type { CliChatDiscoveryResult, ImportCliChatsResult } from './cli-chat-porting';

const SCAN_TIMEOUT_MS = 180_000;
const SCAN_CACHE_TTL_MS = 5 * 60_000;
const MAX_SCAN_STDOUT_BYTES = 64 * 1024 * 1024;
const MAX_SCAN_STDERR_BYTES = 64 * 1024;

type ScanPayload = { ok: true; result: unknown } | { ok: false; error?: string };

type CliChatWorkerJob = { kind: 'discover' } | { kind: 'import'; chatIds: string[] };

function encodeJob(job: CliChatWorkerJob): string {
  return `--kory-cli-chat-job=${Buffer.from(JSON.stringify(job), 'utf8').toString('base64url')}`;
}

let cache: { at: number; result: CliChatDiscoveryResult } | null = null;
let inflight: Promise<CliChatDiscoveryResult> | null = null;
let scannerForTests: (() => Promise<CliChatDiscoveryResult>) | null = null;

function scannerCommand(job: CliChatWorkerJob): {
  command: string;
  args: string[];
  script?: string;
} {
  const jobArg = encodeJob(job);
  if (isCompiledStandalone()) {
    return { command: process.execPath, args: [KORY_CLI_CHAT_SCAN_ARG, jobArg] };
  }
  const candidates = [
    // Source layout: this file sits beside the scanner in src/services.
    join(import.meta.dir, 'cli-chat-import-scan-child.ts'),
    join(import.meta.dir, 'cli-chat-import-scan-child.js'),
    // Bundled backend layout: build-backend emits the scanner beside server.js.
    join(BACKEND_ROOT, 'build', 'cli-chat-import-scan-child.js'),
    // Defensive source fallback for unusual cwd/root combinations.
    join(BACKEND_ROOT, 'src', 'services', 'cli-chat-import-scan-child.ts'),
  ];
  const script = candidates.find((candidate) => existsSync(candidate));
  if (!script) {
    throw new Error('CLI chat discovery scanner entrypoint is missing');
  }
  return { command: process.execPath, args: [script, jobArg], script };
}

async function runWorkerProcess(job: CliChatWorkerJob): Promise<unknown> {
  const { command, args, script } = scannerCommand(job);
  return await new Promise<unknown>((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: BACKEND_ROOT,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited.
      }
      rejectPromise(error);
    };

    const timeout = setTimeout(() => {
      fail(new Error(`CLI chat discovery timed out after ${SCAN_TIMEOUT_MS / 1000}s`));
    }, SCAN_TIMEOUT_MS);
    timeout.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_SCAN_STDOUT_BYTES) {
        fail(new Error('CLI chat discovery result exceeded the backend safety limit'));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes <= MAX_SCAN_STDERR_BYTES) stderrChunks.push(chunk);
    });
    child.on('error', (error) => fail(error));
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      let payload: ScanPayload | null = null;
      try {
        payload = JSON.parse(stdout) as ScanPayload;
      } catch {
        payload = null;
      }
      if (!payload) {
        serverLog.warn(
          { code, signal, stderrBytes, stderr: stderr.slice(0, 2_000), script },
          'CLI chat discovery scanner returned invalid output',
        );
        rejectPromise(new Error('CLI chat discovery scanner returned invalid output'));
        return;
      }
      if (!payload.ok) {
        serverLog.warn(
          { code, signal, error: payload.error, stderrBytes, script },
          'CLI chat discovery scanner failed',
        );
        rejectPromise(new Error(payload.error || 'CLI chat discovery scanner failed'));
        return;
      }
      if (code !== 0) {
        serverLog.warn(
          { code, signal, stderrBytes, stderr: stderr.slice(0, 2_000), script },
          'CLI chat discovery scanner exited unsuccessfully after producing a result',
        );
      }
      resolvePromise(payload.result);
    });
  });
}

/**
 * Discover chats without blocking the server event loop. Concurrent callers
 * share one child scan; successful scans are briefly cached because external
 * CLI history changes slowly compared with the cost of a full-machine scan.
 */
export async function discoverCliChatsIsolated(
  options: { force?: boolean } = {},
): Promise<CliChatDiscoveryResult> {
  const now = Date.now();
  if (!options.force && cache && now - cache.at < SCAN_CACHE_TTL_MS) return cache.result;
  if (inflight) return inflight;
  const run = (async () => {
    const result = scannerForTests
      ? await scannerForTests()
      : ((await runWorkerProcess({ kind: 'discover' })) as CliChatDiscoveryResult);
    cache = { at: Date.now(), result };
    return result;
  })();
  inflight = run;
  try {
    return await run;
  } finally {
    if (inflight === run) inflight = null;
  }
}

/**
 * Import selected chats in the isolated worker as well. The import transaction
 * writes the shared SQLite database directly; the parent only emits the
 * websocket projection after the worker reports success.
 */
export async function importCliChatsIsolated(chatIds: string[]): Promise<ImportCliChatsResult> {
  return (await runWorkerProcess({ kind: 'import', chatIds })) as ImportCliChatsResult;
}

/** Import changes the alreadyImported projection, so cached discovery must not survive it. */
export function invalidateCliChatDiscoveryCache(): void {
  cache = null;
}

/** Test seam. */
export function resetCliChatDiscoveryRunnerForTests(): void {
  cache = null;
  inflight = null;
  scannerForTests = null;
}

/** Test seam: substitute the process launch while keeping cache/singleflight behavior real. */
export function setCliChatDiscoveryScannerForTests(
  scanner: (() => Promise<CliChatDiscoveryResult>) | null,
): void {
  scannerForTests = scanner;
}
