import { mkdirSync, mkdtempSync, symlinkSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { isMac, isUnix } from '../../src/runtime/platform';
import { parseArgs } from 'node:util';
import { createIsolatedTestEnvironment } from '../../../scripts/test-backend-isolated';
import { report, fillGaps, type Route } from './report';
import { selectLive, smoke } from './smoke';
import { offlineCli, runSuites } from './suites';

const { values: options } = parseArgs({
  args: process.argv.slice(2),
  options: {
    'codex-binary': { type: 'string' },
    'claude-binary': { type: 'string' },
    'opencode-binary': { type: 'string' },
    'junie-binary': { type: 'string' },
    'hermes-binary': { type: 'string' },
    out: { type: 'string' },
    live: { type: 'string' },
    role: { type: 'string' },
    model: { type: 'string' },
    tools: { type: 'boolean' },
    'check-bundle': { type: 'boolean' },
    'require-complete': { type: 'boolean' },
  },
});
const live = selectLive(
  options.live,
  options.model,
  options.tools,
  options.role,
  options['codex-binary'],
);
if (live && !process.env.KORY_EVIDENCE_API_KEY?.trim())
  throw new Error('Set KORY_EVIDENCE_API_KEY explicitly for this live check');
// The launcher only addresses the scratch backend over loopback. Never send
// its bearer token or the explicitly supplied key through an inherited proxy.
for (const name of [
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
])
  delete process.env[name];
const root = resolve(import.meta.dir, '../../..');
const scratch = mkdtempSync(join(tmpdir(), 'kory-evidence-'));

function isolated(lane: string) {
  const home = join(scratch, lane);
  const env = createIsolatedTestEnvironment(
    { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT },
    home,
  );
  for (const dir of ['tmp', 'project', 'bin'])
    mkdirSync(join(home, dir), { mode: 0o700, recursive: true });
  if (isUnix())
    for (const name of ['bun', 'node']) symlinkSync(process.execPath, join(home, 'bin', name));
  return {
    ...env,
    KORY_DISABLE_PROVIDER_AUTODETECT: '1',
    KORY_EVIDENCE_SCRATCH: home,
    DATABASE_URL: 'sqlite:' + join(home, 'db', 'test.db'),
    NO_PROXY: 'localhost,127.0.0.1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    HTTP_PROXY: 'http://127.0.0.1:1',
  };
}
try {
  const revision =
    spawnSync('git', ['describe', '--always', '--dirty', '--exclude=*'], {
      cwd: root,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      encoding: 'utf8',
    }).stdout?.trim() || 'unknown';
  const env = isolated('registry');
  const home = env.KORY_EVIDENCE_SCRATCH;
  const run = spawnSync(process.execPath, ['--no-env-file', join(import.meta.dir, 'runner.ts')], {
    env: { ...env, PATH: join(home, 'bin') },
    cwd: join(home, 'project'),
    timeout: 180000,
    stdio: 'ignore',
  });
  if (run.status !== 0) throw new Error('Isolated provider runner failed or exceeded its deadline');
  const routes = JSON.parse(readFileSync(join(home, 'matrix.json'), 'utf8')) as Route[];
  const binaries = {
    codex: options['codex-binary'],
    claude: options['claude-binary'],
    opencode: options['opencode-binary'],
    junie: options['junie-binary'],
    hermes: options['hermes-binary'],
  };
  runSuites(routes, root, isolated('tests'), binaries);
  if (options['check-bundle']) {
    await smoke(routes, isolated('offline'));
    await smoke(routes, isolated('gemini'), {
      fixture: selectLive('google', 'gemini-2.5-flash', true, 'worker')!,
    });
    await smoke(routes, isolated('groq'), {
      fixture: selectLive('groq', 'llama-3.3-70b-versatile', false, 'worker')!,
    });
    if (isMac() && binaries.codex) {
      for (const role of ['manager', 'worker'] as const) {
        await smoke(routes, isolated('codex-' + role), {
          fixture: selectLive('codex', 'gpt-5.5', true, role, binaries.codex)!,
        });
      }
    }
  }
  if (live) await smoke(routes, isolated('live'), { live });
  for (const route of routes) fillGaps(route, route.nonChat === true);
  const result = report(routes, revision);
  const path = resolve(root, options.out ?? 'outputs/provider-evidence.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(result, null, 2) + '\n');
  console.log(result.routes.length, 'routes', result.totals);
  for (const route of result.routes)
    for (const row of route.results) {
      const cli = row.layer === 'offline' ? offlineCli(route.name, row.scenario) : undefined;
      if (
        row.outcome === 'failed' ||
        (row.outcome === 'blocked' && cli && binaries[cli] !== undefined)
      ) {
        console.error(route.name, row.layer, row.role, row.scenario, row.reason);
        process.exitCode = 1;
      }
    }
  if (
    options['require-complete'] &&
    [result.totals.simulation, result.totals.offline].some((t) => t.blocked + t.untested > 0)
  ) {
    console.error('Offline evidence incomplete. Review blocked and untested rows.');
    process.exitCode = 1;
  }
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
