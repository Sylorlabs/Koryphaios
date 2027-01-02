import { expect } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { canonicalizePath } from '../../runtime/platform';

// Build once per test process, then give every role its own private copy.
let bridge: Blob | undefined;
export async function runOfflineAcpFixture(
  provider: 'opencode' | 'acp:fixture' | 'junie',
  role: string,
  version: string,
  executable: string,
) {
  const cli = provider === 'junie' ? 'junie' : 'opencode';
  const label = provider === 'junie' ? 'Junie' : 'OpenCode';
  const binary = canonicalizePath(executable);
  const root = canonicalizePath(await mkdtemp(join(tmpdir(), `kory-${cli}-offline-`)));
  try {
    const cwd = join(root, 'workspace');
    await mkdir(cwd);
    // Bundle the real bridge into scratch. The CLI and its descendants have
    // no access to the checkout, which may reside in the user's home.
    if (!bridge) {
      const build = await Bun.build({
        entrypoints: [join(import.meta.dir, '../kory-mcp-bridge.ts')],
        target: 'bun',
      });
      if (!build.success) throw new AggregateError(build.logs);
      bridge = build.outputs[0];
    }
    await Bun.write(join(root, 'kory-mcp-bridge.js'), bridge);
    const stdout = Bun.file(join(root, 'stdout'));
    const stderr = Bun.file(join(root, 'stderr'));
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        '--preload',
        join(import.meta.dir, '../../../scripts/provider-evidence/loopback.ts'),
        join(import.meta.dir, cli + '.offline.fixture.ts'),
        provider,
        role,
        version,
        binary,
        canonicalizePath(homedir()),
      ],
      {
        cwd,
        env: {
          PATH: '/usr/bin:/bin',
          HOME: root,
          USERPROFILE: root,
          TMPDIR: root,
          NODE_ENV: 'test',
          DATABASE_URL: join(root, 'db', 'test.db'),
          KORYPHAIOS_DATA_DIR: join(root, 'data'),
          KORY_DISABLE_CLI_AUTODETECT: '1',
          KORY_DISABLE_PROVIDER_AUTODETECT: '1',
          KORY_MCP_BRIDGE_SCRIPT: join(root, 'kory-mcp-bridge.js'),
          [`KORY_${cli.toUpperCase()}_OFFLINE_ROOT`]: root,
        },
        timeout: 75000,
        stdout,
        stderr,
      },
    );
    const code = await child.exited;
    const [out, err] = await Promise.all([stdout.text(), stderr.text()]);
    if (code || !out)
      throw new Error(`${label} fixture exited ${code}\n${err.slice(-2500)}\n${out.slice(-1000)}`);
    expect(out).toContain(label + ' offline verified');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
