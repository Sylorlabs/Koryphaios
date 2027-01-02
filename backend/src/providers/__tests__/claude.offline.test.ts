import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalizePath, isMac } from '../../runtime/platform';
import { claudeOfflineCases } from '../../../scripts/provider-evidence/claude';

const skip = !isMac() || process.env.KORY_TEST_CLAUDE_OFFLINE !== '1';
for (const { role, version } of claudeOfflineCases)
  test.skipIf(skip)(
    `Claude ${role} streams, prioritizes queued turns and cancels against a local model`,
    async () => {
      const binary = canonicalizePath(
        process.env.KORY_TEST_CLAUDE_OFFLINE_BINARY || '/opt/homebrew/bin/claude',
      );
      const root = canonicalizePath(await mkdtemp(join(tmpdir(), 'kory-claude-offline-')));
      try {
        const cwd = join(root, 'workspace');
        await mkdir(cwd);
        // Bundle the real bridge into scratch. Claude and its descendants have
        // no access to the checkout, which may reside in the user's home.
        const build = await Bun.build({
          entrypoints: [join(import.meta.dir, '../kory-mcp-bridge.ts')],
          target: 'bun',
          outdir: root,
        });
        if (!build.success) throw new AggregateError(build.logs);
        const stdout = Bun.file(join(root, 'stdout'));
        const stderr = Bun.file(join(root, 'stderr'));
        const child = Bun.spawn(
          [
            process.execPath,
            '--no-env-file',
            join(import.meta.dir, 'claude-offline.fixture.ts'),
            role,
            version,
            binary,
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
              KORY_CLAUDE_OFFLINE_ROOT: root,
            },
            timeout: 75000,
            stdout,
            stderr,
          },
        );
        const code = await child.exited;
        const [out, err] = await Promise.all([stdout.text(), stderr.text()]);
        if (code || !out)
          throw new Error(
            `Claude fixture exited ${code}\n${err.slice(-2500)}\n${out.slice(-1000)}`,
          );
        expect(out).toContain('Claude offline verified');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    82000,
  );
