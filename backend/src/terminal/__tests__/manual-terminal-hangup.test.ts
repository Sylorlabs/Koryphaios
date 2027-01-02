import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TerminalService, type TerminalTable } from '../terminal-service';

const tables: TerminalTable[] = [];
const roots: string[] = [];
const service = new TerminalService(() => {});
const zsh = '/bin/zsh';

async function until(predicate: () => boolean, timeout = 7000): Promise<void> {
  const end = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > end) throw new Error('timed out waiting for owned terminal fixture');
    await Bun.sleep(20);
  }
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'owned-manual-terminal-'));
  roots.push(dir);
  const table: TerminalTable = new Map();
  tables.push(table);
  const script = join(dir, 'job.ts');
  writeFileSync(
    script,
    `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const dir = process.argv[2]!;
    const mode = process.argv[3];
    for (const sig of ['SIGHUP','SIGTERM','SIGINT'] as const) {
      process.on(sig, () => {
        if (mode === 'ignore-hup' && sig === 'SIGHUP') {
          writeFileSync(join(dir,'hup-observed'),sig);
          return;
        }
        writeFileSync(join(dir,'job-exit'),sig);
        process.exit(0);
      });
    }
    writeFileSync(join(dir,'job-ready'),String(process.pid));
    setTimeout(() => {
      writeFileSync(join(dir,'job-exit'),'natural');
      process.exit(0);
    },4000);
  `,
  );
  const shell = service.create(table, {
    sessionId: 'manual-synthetic',
    scope: 'chat',
    cwd: dir,
    cols: 80,
    rows: 24,
    preset: 'manual-freebuff',
    name: 'synthetic manual CLI',
    command: zsh,
    args: ['-f', '-i'],
  });
  const quoted = (v: string) => "'" + v.replaceAll("'", "'\\''") + "'";
  const start = async (background: boolean, mode = 'normal') => {
    shell.write(
      [process.execPath, script, dir, mode].map(quoted).join(' ') + (background ? ' &' : '') + '\n',
    );
    await until(() => existsSync(join(dir, 'job-ready')));
  };
  const jobExit = async () => {
    await until(() => existsSync(join(dir, 'job-exit')));
    return readFileSync(join(dir, 'job-exit'), 'utf8');
  };
  return { dir, table, shell, start, jobExit };
}
afterEach(async () => {
  for (const table of tables.splice(0)) for (const t of table.values()) t.dispose();
  // All synthetic children independently have a finite lifetime. No PID scans,
  // arbitrary PID signals, or unbounded background processes in this fixture.
  for (const root of roots.splice(0)) {
    if (existsSync(join(root, 'job-ready')))
      await until(() => existsSync(join(root, 'job-exit'))).catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform !== 'darwin' || !existsSync(zsh))(
  'owned manual PTY graceful close',
  () => {
    test('close delivers SIGHUP through normal shell job control to its background job', async () => {
      const a = fixture();
      await a.start(true);
      service.remove(a.table, a.shell.id);
      expect(a.table.has(a.shell.id)).toBe(false);
      expect(await a.jobExit()).toBe('SIGHUP');
      await until(() => !a.shell.isRunning);
    }, 12_000);
    test('Ctrl+C stays a foreground terminal action; another terminal is not touched', async () => {
      const a = fixture(),
        b = fixture();
      await a.start(false);
      await b.start(true);
      expect(a.shell.write('\x03')).toBe(true);
      expect(await a.jobExit()).toBe('SIGINT');
      expect(a.shell.isRunning).toBe(true);
      a.shell.write('printf alive > shell-alive\n');
      await until(() => existsSync(join(a.dir, 'shell-alive')));
      service.remove(a.table, a.shell.id);
      await until(() => !a.shell.isRunning);
      expect(b.shell.isRunning).toBe(true);
      expect(existsSync(join(b.dir, 'job-exit'))).toBe(false);
      service.remove(b.table, b.shell.id);
      expect(await b.jobExit()).toBe('SIGHUP');
    }, 12_000);
    test('explicit manual stop uses the owned hangup rather than killing an unrelated group', async () => {
      const a = fixture();
      await a.start(true);
      service.kill(a.table, a.shell.id, 'SIGTERM');
      expect(await a.jobExit()).toBe('SIGHUP');
      await until(() => !a.shell.isRunning);
      expect(a.shell.write('no late input')).toBe(false);
    }, 12_000);
    test('a deliberately HUP-ignoring background job is not falsely reported killed', async () => {
      const a = fixture();
      await a.start(true, 'ignore-hup');
      service.remove(a.table, a.shell.id);
      await until(() => !a.shell.isRunning);
      await until(() => existsSync(join(a.dir, 'hup-observed')));
      expect(readFileSync(join(a.dir, 'hup-observed'), 'utf8')).toBe('SIGHUP');
      expect(await a.jobExit()).toBe('natural');
    }, 12_000);
    test('disowned background jobs are intentionally not targeted by the host', async () => {
      const a = fixture();
      await a.start(true);
      a.shell.write('disown; printf disowned > disowned-marker\n');
      await until(() => existsSync(join(a.dir, 'disowned-marker')));
      service.remove(a.table, a.shell.id);
      await until(() => !a.shell.isRunning);
      expect(await a.jobExit()).toBe('natural');
    }, 12_000);
    test('raw fullscreen input and shell return remain intact for manual terminal', async () => {
      const a = fixture();
      const tui = join(a.dir, 'tui.ts');
      writeFileSync(
        tui,
        `
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const dir=process.argv[2]!;
      if(!process.stdin.isTTY) throw Error("PTY missing");
      process.stdin.setRawMode(true); process.stdin.resume();
      process.stdout.write("\\x1b[?1049hSYNTHETIC-TUI");
      writeFileSync(join(dir,"tui-ready"),"ready");
      process.stdin.once("data",data=>{
        process.stdin.setRawMode(false);
        process.stdout.write("\\x1b[?1049l");
        writeFileSync(join(dir,"tui-input"),Buffer.from(data).toString());
        process.exit(0);
      });
      setTimeout(()=>process.exit(2),4000);
    `,
      );
      a.shell.write(
        [process.execPath, tui, a.dir]
          .map((v) => "'" + v.replaceAll("'", "'\\''") + "'")
          .join(' ') + '\n',
      );
      await until(() => existsSync(join(a.dir, 'tui-ready')));
      expect(a.shell.write('q')).toBe(true);
      await until(() => existsSync(join(a.dir, 'tui-input')));
      expect(readFileSync(join(a.dir, 'tui-input'), 'utf8')).toBe('q');
      await until(() => Buffer.from(a.shell.retainedBytes()).toString().includes('\x1b[?1049l'));
      expect(Buffer.from(a.shell.retainedBytes()).toString()).toContain('SYNTHETIC-TUI');
      expect(a.shell.isRunning).toBe(true);
      a.shell.write('printf returned > shell-returned\n');
      await until(() => existsSync(join(a.dir, 'shell-returned')));
      service.remove(a.table, a.shell.id);
      await until(() => !a.shell.isRunning);
    }, 12_000);
    test('failed spawn and startup cancellation never dispose another terminal', async () => {
      const a = fixture();
      const count = a.table.size;
      expect(() =>
        service.create(a.table, {
          sessionId: 'manual-synthetic',
          scope: 'chat',
          cwd: a.dir,
          cols: 80,
          rows: 24,
          preset: 'manual-freebuff',
          command: '/definitely/missing/kory-owned-terminal-probe',
          args: [],
        }),
      ).toThrow();
      expect(a.table.size).toBe(count);
      const immediate = service.create(a.table, {
        sessionId: 'manual-synthetic',
        scope: 'chat',
        cwd: a.dir,
        cols: 80,
        rows: 24,
        preset: 'manual-freebuff',
        command: '/bin/sleep',
        args: ['30'],
      });
      service.remove(a.table, immediate.id);
      await until(() => !immediate.isRunning);
      expect(a.shell.isRunning).toBe(true);
      a.shell.write('printf safe > unrelated-still-alive\n');
      await until(() => existsSync(join(a.dir, 'unrelated-still-alive')));
      service.remove(a.table, a.shell.id);
      await until(() => !a.shell.isRunning);
    }, 12_000);
    test('a transient PTY close failure retries only the same owned handle', async () => {
      const a = fixture();
      await a.start(true);
      // Inject a one-time close error around the real PTY. This is deliberately
      // local to the test; no PID lookup or substitute process is allowed.
      type PTY = {
        write: (data: string | Uint8Array) => number;
        resize: (cols: number, rows: number) => void;
        close: () => void;
      };
      const internals = a.shell as unknown as { terminal: PTY };
      const owned = internals.terminal;
      let attempts = 0;
      internals.terminal = {
        write: (data) => owned.write(data),
        resize: (cols, rows) => owned.resize(cols, rows),
        close: () => {
          if (++attempts === 1) throw new Error('fixture transient close failure');
          owned.close();
        },
      };
      service.remove(a.table, a.shell.id);
      expect(await a.jobExit()).toBe('SIGHUP');
      await until(() => !a.shell.isRunning);
      expect(attempts).toBe(2);
    }, 12_000);
    test('HUP-ignoring owned parent is force-ended using its handle, and repeat dispose is safe', async () => {
      const a = fixture();
      // Shell-free fixture deliberately ignores graceful HUP; not a provider.
      const term = service.create(a.table, {
        sessionId: 'manual-synthetic',
        scope: 'chat',
        cwd: a.dir,
        cols: 80,
        rows: 24,
        preset: 'manual-freebuff',
        name: 'synthetic stubborn direct child',
        command: '/bin/sh',
        args: ['-c', 'trap "" HUP TERM; printf STUBBORN; exec /bin/sleep 30'],
      });
      await until(() => Buffer.from(term.retainedBytes()).toString().includes('STUBBORN'));
      term.dispose();
      term.dispose();
      expect(term.write('no late input')).toBe(false);
      const newer = service.create(a.table, {
        sessionId: 'manual-synthetic',
        scope: 'chat',
        cwd: a.dir,
        cols: 80,
        rows: 24,
        preset: 'manual-freebuff',
        name: 'synthetic newer child',
        command: '/bin/sleep',
        args: ['30'],
      });
      await until(() => !term.isRunning);
      expect(term.info().signal).toBe('SIGKILL');
      expect(newer.isRunning).toBe(true);
      newer.dispose();
      await until(() => !newer.isRunning);
    }, 12_000);
  },
);
