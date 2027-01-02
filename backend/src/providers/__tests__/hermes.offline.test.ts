import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { canonicalizePath, isMac } from '../../runtime/platform';
import { hermesOfflineCases } from '../../../scripts/provider-evidence/hermes';

const skip = !isMac() || process.env.KORY_TEST_HERMES_OFFLINE !== '1';
for (const { role, version } of hermesOfflineCases)
  test.skipIf(skip)(
    `Hermes ${role} streams, prioritizes queued turns and cancels against a local gateway`,
    async () => {
      const binary = canonicalizePath(
        process.env.KORY_TEST_HERMES_OFFLINE_BINARY || join(homedir(), '.local/bin/hermes'),
      );
      const root = canonicalizePath(await mkdtemp(join(tmpdir(), 'kory-hermes-offline-')));
      try {
        const cwd = join(root, 'workspace');
        await mkdir(cwd);
        const child = Bun.spawn(
          [
            process.execPath,
            '--no-env-file',
            join(import.meta.dir, 'hermes.offline.fixture.ts'),
            role,
            version,
            binary,
            // --hermes-binary points at the source installer's ~/.local/bin/hermes.
            // The evidence runner itself has a disposable HOME.
            resolve(binary, '../../..'),
          ],
          {
            cwd,
            env: {
              PATH: cwd + ':/usr/bin:/bin',
              HOME: root,
              USERPROFILE: root,
              TMPDIR: root,
              NODE_ENV: 'test',
              DATABASE_URL: join(root, 'db', 'test.db'),
              KORYPHAIOS_DATA_DIR: join(root, 'data'),
              KORY_DISABLE_CLI_AUTODETECT: '1',
              KORY_DISABLE_PROVIDER_AUTODETECT: '1',
              KORY_HERMES_OFFLINE_ROOT: root,
            },
            timeout: 75000,
            stdout: 'pipe',
            stderr: 'pipe',
          },
        );
        const [code, out, err] = await Promise.all([
          child.exited,
          child.stdout.text(),
          child.stderr.text(),
        ]);
        if (code) {
          const failure = await Bun.file(join(root, 'failure'))
            .text()
            .catch(() => '');
          throw new Error(
            `Hermes fixture exited ${code}\n${failure.slice(-2500)}\n${err.slice(-2500)}\n${out.slice(-1000)}`,
          );
        }
        expect(await Bun.file(join(root, 'verified')).text()).toBe('tool,result,A,D,B,C,cancel');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    82000,
  );
