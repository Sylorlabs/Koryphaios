#!/usr/bin/env bun
/**
 * Scroll-smoothness benchmark for the transcript view.
 *
 * Run `bun run build:frontend:static` first, then:
 *   bun scripts/benchmark-scroll.ts --output outputs/scroll.json
 *
 * Uses the same isolated stack as `benchmark-harness.ts` (disposable backend,
 * SQLite, HOME and workspace, real production frontend, source backend) and
 * drives one long chat through repeated fast scroll sweeps, one viewport jump
 * per animation frame. It reports frame-interval percentiles, frames over 33
 * and 50 ms, long tasks, row mount churn and active animation counts per
 * sweep. `--profile` also writes a V8 CPU profile of one warm sweep.
 *
 * Set KORY_BENCHMARK_BROWSER_PATH to launch a specific Chromium executable
 * (for example a locally installed browser) instead of Playwright's bundle.
 */
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir, arch, cpus, loadavg, freemem, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { chromium, type Page } from 'playwright';
import { createIsolatedTestEnvironment } from './test-backend-isolated';
import { injectAuthIntoPage } from '../e2e/helpers/auth';
import { hostOS } from '../backend/src/runtime/platform';

const root = resolve(import.meta.dir, '..');
const argValue = (name: string): string | undefined => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const output = resolve(argValue('--output') ?? 'outputs/scroll.json');
if (!output.endsWith('.json')) throw new Error('--output requires a .json path');
const messagesPerSession = Number(argValue('--messages') ?? 160);
const sweepSteps = Number(argValue('--steps') ?? 40);
const rounds = Number(argValue('--rounds') ?? 3);
const deadlineMs = Number(argValue('--deadline-ms') ?? 150_000);
for (const [name, value, min, max] of [
  ['--messages', messagesPerSession, 20, 600],
  ['--steps', sweepSteps, 5, 200],
  ['--rounds', rounds, 1, 10],
  ['--deadline-ms', deadlineMs, 1_000, 240_000],
] as const) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
}
const profiling = process.argv.includes('--profile');
const browserPath = process.env.KORY_BENCHMARK_BROWSER_PATH || undefined;
const port = 39324;
const origin = `http://127.0.0.1:${port}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stats = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * q) - 1)] ?? 0;
  return {
    count: values.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: at(1),
    over33Ms: values.filter((v) => v > 33.4).length,
    over50Ms: values.filter((v) => v > 50).length,
    totalMs: values.reduce((sum, v) => sum + v, 0),
  };
};
if (!existsSync(join(root, 'frontend/build/client/index.html'))) {
  throw new Error('Run bun run build:frontend:static first');
}
await new Promise<void>((done, reject) => {
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(port, '127.0.0.1', () => probe.close((error) => (error ? reject(error) : done())));
});
const temp = mkdtempSync(join(tmpdir(), 'kory-scroll-benchmark-'));
const home = join(temp, 'home');
const workspace = join(temp, 'project');
mkdirSync(join(home, 'tmp'), { recursive: true });
mkdirSync(workspace);
mkdirSync(join(temp, 'data'), { mode: 0o700 });
const databasePath = join(temp, 'data', 'benchmark.db');
const environment = createIsolatedTestEnvironment({}, home);
Object.assign(environment, {
  PATH: process.env.PATH,
  NODE_ENV: 'test',
  KORY_BENCHMARK_CHILD: '1',
  KORYPHAIOS_HOST: '127.0.0.1',
  KORYPHAIOS_PORT: String(port),
  PROJECT_ROOT: workspace,
  DATABASE_URL: `sqlite:${databasePath}`,
  KORYPHAIOS_FRONTEND_DIST: join(root, 'frontend/build/client'),
});
let phase = 'startup';
const report: Record<string, unknown> = {
  completed: false,
  startedAt: new Date().toISOString(),
  revision: Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: root }).stdout.toString().trim(),
  dirtyWorktree: Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: root }).stdout.length > 0,
  frontendEntrySha256: new Bun.CryptoHasher('sha256')
    .update(await Bun.file(join(root, 'frontend/build/client/index.html')).arrayBuffer())
    .digest('hex'),
  bun: Bun.version,
  platform: hostOS(),
  arch: arch(),
  browserPath: browserPath ?? 'playwright-default',
  host: {
    cpu: cpus()[0]?.model,
    cores: cpus().length,
    loadAverage: loadavg(),
    freeMiB: freemem() / 1048576,
    totalMiB: totalmem() / 1048576,
  },
  workload: { messagesPerSession, sweepSteps, rounds, profiling },
};
const backend = Bun.spawn(
  [process.execPath, '--no-env-file', join(import.meta.dir, 'benchmark-harness-server.ts')],
  {
    cwd: workspace,
    env: environment,
    stdout: 'ignore',
    stderr: 'pipe',
  },
);
let errorTail = '';
const drain = (async () => {
  for await (const chunk of backend.stderr)
    errorTail = (errorTail + new TextDecoder().decode(chunk)).slice(-16_384);
})();
let deadlineExceeded = false;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let activePage: Page | undefined;
const cutoff = setTimeout(() => {
  deadlineExceeded = true;
  backend.kill('SIGKILL');
  void activePage?.close().catch(() => {});
}, deadlineMs);
let token = '';
async function api(path: string, body?: unknown, method = body ? 'POST' : 'GET') {
  if (deadlineExceeded) throw new Error('Scroll benchmark deadline exceeded');
  const response = await fetch(`${origin}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: token } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok)
    throw new Error(
      `${method} ${path}: ${response.status} ${(await response.text()).slice(0, 300)}`,
    );
  return response.json();
}

function assistantBody(m: number): string {
  const marker = `SCROLL-ROW-0-${m}`;
  const paragraphs = (m % 4) + 1;
  const codeLines = 4 + (m % 9);
  return (
    `${marker}\n\n` +
    `### Result ${m}\n\n` +
    'This row mixes **bold**, *emphasis*, `inline code` and a [link](https://example.com) ' +
    'so the rendered DOM has the same shape as a real reply.\n\n'.repeat(paragraphs) +
    `- First finding for row ${m}\n- Second finding with \`value = ${m}\`\n- Third finding\n\n` +
    '| Metric | Value |\n| --- | ---: |\n| Rows | 160 |\n| Latency | 16 ms |\n\n' +
    `\`\`\`ts\n${Array.from({ length: codeLines }, (_, i) => `export const row${m}_${i} = ${m + i};`).join('\n')}\n\`\`\`\n\n` +
    '> A quoted note that wraps across lines to exercise paragraph layout.\n'
  );
}

try {
  const startup = performance.now();
  while (performance.now() - startup < 30_000) {
    if (deadlineExceeded) throw new Error('Deadline exceeded during startup');
    if (backend.exitCode !== null) throw new Error(`Backend startup failed: ${errorTail}`);
    try {
      await api('/api/health');
      break;
    } catch {
      await sleep(100);
    }
  }
  await api('/api/health');
  report.startupMs = performance.now() - startup;
  token = (await api('/api/auth/session', {})).data.bearerToken;

  phase = 'seed';
  const sessionId = (
    await api('/api/sessions', { title: 'Scroll chat 0', workingDirectory: workspace })
  ).data.id;
  const db = new Database(databasePath);
  try {
    const insert = db.prepare(`INSERT INTO messages (id, session_id, role, content, cost, created_at,
      variant_index, context_revision, parent_message_id) VALUES (?, ?, ?, ?, 0, ?, 0, 0, ?)`);
    const update = db.prepare(
      'UPDATE sessions SET active_message_id = ?, message_count = ?, updated_at = ? WHERE id = ?',
    );
    db.transaction(() => {
      let previousId: string | null = null;
      for (let m = 0; m < messagesPerSession; m++) {
        const id = `scroll-0-${m}`;
        const text =
          m % 2 === 0
            ? `Inspect fixture SCROLL-ROW-0-${m} and explain what changed.`
            : assistantBody(m);
        insert.run(
          id,
          sessionId,
          m % 2 ? 'assistant' : 'user',
          JSON.stringify([{ type: 'text', text }]),
          Date.now() - 100_000 + m,
          previousId,
        );
        previousId = id;
      }
      update.run(previousId, messagesPerSession, Date.now(), sessionId);
    })();
  } finally {
    db.close();
  }

  phase = 'browser-launch';
  browser = await chromium.launch({
    headless: true,
    timeout: 20_000,
    ...(browserPath ? { executablePath: browserPath } : {}),
  });
  report.browserVersion = browser.version();
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  const page = await context.newPage();
  activePage = page;
  page.setDefaultTimeout(15_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  report.pageErrors = pageErrors;
  await injectAuthIntoPage(page, token);
  await page.addInitScript(() => {
    const metrics = { frames: [] as number[], longTasks: [] as number[], last: performance.now() };
    (window as unknown as { __scrollMetrics: typeof metrics }).__scrollMetrics = metrics;
    const frame = (now: number) => {
      if (metrics.frames.length < 60_000) metrics.frames.push(now - metrics.last);
      metrics.last = now;
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (metrics.longTasks.length < 5_000) metrics.longTasks.push(entry.duration);
      }
    }).observe({ type: 'longtask' });
  });
  const cdp = await context.newCDPSession(page);

  phase = 'open-chat';
  await page.goto(origin);
  await page
    .getByRole('button', { name: 'Open session Scroll chat 0', exact: true })
    .click();
  await page
    .getByText(`SCROLL-ROW-0-${messagesPerSession - 1}`, { exact: false })
    .last()
    .waitFor();
  await page.locator('.virtual-list').waitFor();
  await sleep(2_000);

  type SweepResult = {
    direction: 'up' | 'down';
    steps: number;
    stepPx: number;
    elapsedMs: number;
    startTop: number;
    endTop: number;
    scrollHeight: number;
    clientHeight: number;
    frames: number[];
    longTasks: number[];
    rowMounts: number;
    rowUnmounts: number;
    activeAnimations: number;
    backdropElements: number;
  };

  async function sweep(direction: 'up' | 'down'): Promise<SweepResult> {
    await page.evaluate(
      async ({ direction, steps }) => {
        const el = document.querySelector('.virtual-list') as HTMLElement | null;
        if (!el) throw new Error('No .virtual-list found');
        const max = el.scrollHeight - el.clientHeight;
        // Each sweep starts from the far end it is moving away from, outside
        // the measured window, so rounds compare equal travel.
        el.scrollTop = direction === 'up' ? max : 0;
        await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
        const metrics = (window as unknown as {
          __scrollMetrics: { frames: number[]; longTasks: number[] };
        }).__scrollMetrics;
        const content = el.querySelector('.virtual-list-content');
        if (!content) throw new Error('No .virtual-list-content found');
        let rowMounts = 0;
        let rowUnmounts = 0;
        const isRow = (node: Node): boolean =>
          node.nodeType === 1 && (node as Element).classList.contains('virtual-list-item');
        const observer = new MutationObserver((records) => {
          for (const record of records) {
            for (const node of record.addedNodes) if (isRow(node)) rowMounts++;
            for (const node of record.removedNodes) if (isRow(node)) rowUnmounts++;
          }
        });
        observer.observe(content, { childList: true, subtree: true });
        metrics.frames = [];
        metrics.longTasks = [];
        const viewport = el.clientHeight;
        const stepPx = Math.max(400, Math.round(viewport * 1.25));
        const startTop = el.scrollTop;
        const started = performance.now();
        for (let i = 0; i < steps; i++) {
          const limit = el.scrollHeight - el.clientHeight;
          const next =
            direction === 'up'
              ? Math.max(0, el.scrollTop - stepPx)
              : Math.min(limit, el.scrollTop + stepPx);
          if (next !== el.scrollTop) el.scrollTop = next;
          await new Promise<void>((r) => requestAnimationFrame(() => r()));
        }
        await new Promise<void>((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => r())),
        );
        const elapsedMs = performance.now() - started;
        observer.disconnect();
        const result = {
          direction,
          steps,
          stepPx,
          elapsedMs,
          startTop,
          endTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          frames: metrics.frames.slice(),
          longTasks: metrics.longTasks.slice(),
          rowMounts,
          rowUnmounts,
          activeAnimations: document.getAnimations().length,
          backdropElements: document.querySelectorAll('.backdrop').length,
        };
        (window as unknown as { __lastSweep: typeof result }).__lastSweep = result;
      },
      { direction, steps: sweepSteps },
    );
    return page.evaluate(
      () =>
        (window as unknown as { __lastSweep: SweepResult }).__lastSweep,
    );
  }

  const summarize = (result: SweepResult) => ({
    direction: result.direction,
    steps: result.steps,
    stepPx: result.stepPx,
    elapsedMs: Math.round(result.elapsedMs * 10) / 10,
    startTop: result.startTop,
    endTop: result.endTop,
    scrollHeight: result.scrollHeight,
    clientHeight: result.clientHeight,
    frames: stats(result.frames),
    longTasks: stats(result.longTasks),
    rowMounts: result.rowMounts,
    rowUnmounts: result.rowUnmounts,
    activeAnimations: result.activeAnimations,
    backdropElements: result.backdropElements,
    freeFrames: result.frames.filter((f) => f > 0).length,
  });

  phase = 'scroll';
  const roundReports: unknown[] = [];
  let profileHotspots: unknown[] | undefined;
  for (let round = 0; round < rounds; round++) {
    const up = await sweep('up');
    const down = await sweep('down');
    roundReports.push({ round: round + 1, up: summarize(up), down: summarize(down) });
    console.log(
      `Round ${round + 1}`,
      JSON.stringify({
        up: summarize(up).frames,
        down: summarize(down).frames,
        upMounts: up.rowMounts,
        downMounts: down.rowMounts,
        upLong: summarize(up).longTasks,
        downLong: summarize(down).longTasks,
      }),
    );
    if (profiling && round === 1) {
      await cdp.send('Profiler.enable');
      await cdp.send('Profiler.start');
      await sweep('up');
      await sweep('down');
      const { profile } = await cdp.send('Profiler.stop');
      await Bun.write(output.replace(/\.json$/, '.cpuprofile'), JSON.stringify(profile));
      const names = new Map(profile.nodes.map((node) => [node.id, node.callFrame]));
      const counts = new Map<number, number>();
      for (const id of profile.samples ?? []) counts.set(id, (counts.get(id) ?? 0) + 1);
      profileHotspots = [...counts]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 30)
        .map(([id, count]) => ({ count, frame: names.get(id) }));
    }
  }
  report.rounds = roundReports;
  if (profileHotspots) report.cpuHotspots = profileHotspots;
  report.pageErrors = pageErrors;
  report.completed = true;
  if (pageErrors.length) process.exitCode = 1;
} catch (error) {
  report.error = deadlineExceeded
    ? `Deadline exceeded during ${phase}`
    : String(error);
  report.stoppedAtPhase = phase;
  process.exitCode = 1;
} finally {
  clearTimeout(cutoff);
  await browser?.close().catch(() => {});
  backend.kill('SIGKILL');
  backend.disconnect();
  await backend.exited;
  await drain;
  report.deadlineExceeded = deadlineExceeded;
  report.finishedAt = new Date().toISOString();
  await Bun.write(output, JSON.stringify(report, null, 2) + '\n');
  rmSync(temp, { recursive: true, force: true });
  console.log(
    JSON.stringify(
      { output, completed: report.completed, error: report.error, rounds: report.rounds },
      null,
      2,
    ),
  );
}
