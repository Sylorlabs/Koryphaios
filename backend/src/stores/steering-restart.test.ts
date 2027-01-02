import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('process death across queue save, claim, admission, native acceptance, completion and upgrade', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kory-steering-restart-'));
  try {
    for (const stage of ['seed', 'recover', 'verify']) {
      let ready!: () => void;
      const checkpoint = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const child = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, '__tests__', 'steering-restart.fixture.ts'),
          stage,
        ],
        {
          env: {
            HOME: root,
            KORY_STEERING_FIXTURE: root,
            NODE_ENV: 'test',
            DATABASE_URL: join(root, 'db', 'test.db'),
            KORYPHAIOS_DATA_DIR: join(root, 'data'),
            KORY_DISABLE_CLI_AUTODETECT: '1',
            KORY_DISABLE_PROVIDER_AUTODETECT: '1',
          },
          stdout: 'ignore',
          stderr: 'pipe',
          ipc(message) {
            if (message === 'ready') ready();
          },
        },
      );
      const stderr = new Response(child.stderr).text();
      try {
        if (stage !== 'verify') {
          const signal = await Promise.race([
            checkpoint.then(() => 'ready'),
            child.exited.then(() => 'exit'),
            Bun.sleep(5_000).then(() => 'timeout'),
          ]);
          if (signal === 'exit')
            throw new Error(`${stage} exited before checkpoint: ${await stderr}`);
          expect(signal).toBe('ready');
          child.kill('SIGKILL');
          await child.exited;
          expect(child.signalCode).toBe('SIGKILL');
        } else {
          const code = await child.exited;
          if (code) throw new Error(`Restart verification failed: ${await stderr}`);
          expect(code).toBe(0);
        }
      } finally {
        if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
        await child.exited;
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
