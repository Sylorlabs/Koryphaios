import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cancelCliAccountLogin,
  extractCliLoginError,
  getCliAccountLoginStatus,
  parseCliLoginPrompt,
  startManagedCliAccountLogin,
  submitCliAccountLoginInput,
  writeManagedCliAccountFixtureForTests,
} from '../managed-cli-accounts';

const tempDirs: string[] = [];
const originalAccountsDir = process.env.KORYPHAIOS_CLI_ACCOUNTS_DIR;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForStatus(
  loginId: string,
  predicate: (status: NonNullable<ReturnType<typeof getCliAccountLoginStatus>>) => boolean,
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = getCliAccountLoginStatus(loginId);
    if (current && predicate(current)) return current;
    await Bun.sleep(25);
  }
  return getCliAccountLoginStatus(loginId);
}

afterEach(() => {
  if (originalAccountsDir === undefined) {
    delete process.env.KORYPHAIOS_CLI_ACCOUNTS_DIR;
  } else {
    process.env.KORYPHAIOS_CLI_ACCOUNTS_DIR = originalAccountsDir;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('managed CLI account login helpers', () => {
  it('parses single-option Antigravity plan prompts', () => {
    const output = [
      'Opening your browser to sign in with Google...',
      'Waiting for sign-in to complete...',
      '',
      'Select a plan for micah.cooley@sylorlabs.com:',
      '  1. Antigravity Starter Quota',
      'Enter plan number (1-1, or q to cancel): ',
    ].join('\n');

    expect(parseCliLoginPrompt(output)).toEqual({
      message: 'Select a plan for micah.cooley@sylorlabs.com',
      options: [{ value: '1', label: 'Antigravity Starter Quota' }],
    });
  });

  it('parses multi-option prompts with ANSI color codes', () => {
    const output = [
      '\x1b[1mSelect a plan for user@example.com:\x1b[0m',
      '  \x1b[36m1.\x1b[0m Antigravity Starter Quota',
      '  \x1b[36m2.\x1b[0m Google AI Ultra',
      'Enter plan number (1-2, or q to cancel):',
    ].join('\n');

    expect(parseCliLoginPrompt(output)).toEqual({
      message: 'Select a plan for user@example.com',
      options: [
        { value: '1', label: 'Antigravity Starter Quota' },
        { value: '2', label: 'Google AI Ultra' },
      ],
    });
  });

  it('returns null when output has no interactive selection prompt', () => {
    expect(parseCliLoginPrompt('Waiting for sign-in to complete...\n')).toBeNull();
  });

  it('extracts the last explicit CLI error line from login output', () => {
    const output =
      'Enter plan number (1-1, or q to cancel): Error: login cancelled: no input was entered\n';
    expect(extractCliLoginError(output)).toBe('Error: login cancelled: no input was entered');
    expect(extractCliLoginError('Opening browser...\n')).toBeNull();
  });
});

describe('startManagedCliAccountLogin interactive stdin handling', () => {
  it('auto-selects a single-option Antigravity plan prompt and completes sign-in', async () => {
    const root = makeTempDir('kory-managed-cli-single-');
    process.env.KORYPHAIOS_CLI_ACCOUNTS_DIR = root;

    const scriptPath = join(root, 'fake-agy.mjs');
    writeFileSync(
      scriptPath,
      `
      import { mkdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import readline from 'node:readline';

      process.stdout.write('Select a plan for test@example.com:\\n  1. Antigravity Starter Quota\\nEnter plan number (1-1, or q to cancel): ');
      const rl = readline.createInterface({ input: process.stdin });
      rl.once('line', (answer) => {
        if (answer.trim() === '1') {
          const dir = join(process.env.HOME, '.gemini', 'antigravity-cli');
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, 'antigravity-oauth-token'), 'token-ok');
          process.exit(0);
        }
        process.stderr.write('Error: unexpected selection\\n');
        process.exit(1);
      });
      rl.once('close', () => {
        process.stderr.write('Error: login cancelled: no input was entered\\n');
        process.exit(1);
      });
      `,
    );

    const started = startManagedCliAccountLogin({
      provider: 'antigravity',
      label: 'Test Account',
      binaryOverride: process.execPath,
      argsOverride: [scriptPath],
    });

    const finished = await waitForStatus(started.loginId, (s) => s.status !== 'pending');
    expect(finished?.status).toBe('completed');
    expect(finished?.prompt).toBeUndefined();
    expect(
      existsSync(join(started.profileDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')),
    ).toBe(true);
  });

  it('exposes multi-option prompts and completes when user submits a choice', async () => {
    const root = makeTempDir('kory-managed-cli-multi-');
    process.env.KORYPHAIOS_CLI_ACCOUNTS_DIR = root;

    const scriptPath = join(root, 'fake-agy-multi.mjs');
    writeFileSync(
      scriptPath,
      `
      import { mkdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import readline from 'node:readline';

      process.stdout.write('Select a plan for test@example.com:\\n  1. Starter\\n  2. Pro\\nEnter plan number (1-2, or q to cancel): ');
      const rl = readline.createInterface({ input: process.stdin });
      rl.once('line', (answer) => {
        if (answer.trim() === '2') {
          const dir = join(process.env.HOME, '.gemini', 'antigravity-cli');
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, 'antigravity-oauth-token'), 'token-pro');
          process.exit(0);
        }
        process.exit(1);
      });
      `,
    );

    const started = startManagedCliAccountLogin({
      provider: 'antigravity',
      label: 'Multi Plan Account',
      binaryOverride: process.execPath,
      argsOverride: [scriptPath],
    });

    try {
      const prompted = await waitForStatus(started.loginId, (s) => Boolean(s.prompt));
      expect(prompted?.status).toBe('pending');
      expect(prompted?.prompt?.options).toEqual([
        { value: '1', label: 'Starter' },
        { value: '2', label: 'Pro' },
      ]);

      const afterSubmit = submitCliAccountLoginInput(started.loginId, '2');
      expect(afterSubmit?.prompt).toBeUndefined();

      const finished = await waitForStatus(started.loginId, (s) => s.status !== 'pending');
      expect(finished?.status).toBe('completed');
    } finally {
      await cancelCliAccountLogin(started.loginId);
    }
  });

  it('surfaces CLI error text on failure and recovers on Check login once credentials exist', async () => {
    const root = makeTempDir('kory-managed-cli-recover-');
    process.env.KORYPHAIOS_CLI_ACCOUNTS_DIR = root;

    const scriptPath = join(root, 'fake-agy-fail.mjs');
    writeFileSync(
      scriptPath,
      `
      process.stderr.write('Error: login cancelled: browser closed\\n');
      process.exit(1);
      `,
    );

    const started = startManagedCliAccountLogin({
      provider: 'antigravity',
      label: 'Recoverable Account',
      binaryOverride: process.execPath,
      argsOverride: [scriptPath],
    });

    const failed = await waitForStatus(started.loginId, (s) => s.status === 'failed');
    expect(failed?.status).toBe('failed');
    expect(failed?.error).toContain('Error: login cancelled: browser closed');

    // Simulate user completing the manual terminal command afterwards and clicking Check login.
    mkdirSync(join(started.profileDir, '.gemini', 'antigravity-cli'), { recursive: true });
    writeManagedCliAccountFixtureForTests(
      started.profileDir,
      join('.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      'manual-token',
    );

    const recovered = getCliAccountLoginStatus(started.loginId);
    expect(recovered?.status).toBe('completed');
    expect(recovered?.error).toBeUndefined();
  });

  it('captures verification URLs split across stdout chunks and does not re-show answered prompts', async () => {
    const root = makeTempDir('kory-managed-cli-chunked-');
    process.env.KORYPHAIOS_CLI_ACCOUNTS_DIR = root;

    const scriptPath = join(root, 'fake-agy-chunked.mjs');
    writeFileSync(
      scriptPath,
      `
      import { mkdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import readline from 'node:readline';

      process.stdout.write('Visit https://accounts.google.com/o/oauth2/auth?client_id=abc');
      setTimeout(() => {
        process.stdout.write('&state=xyz123\\nSelect a plan for test@example.com:\\n  1. Starter\\n  2. Pro\\nEnter plan number (1-2, or q to cancel): ');
      }, 20);
      const rl = readline.createInterface({ input: process.stdin });
      rl.once('line', (answer) => {
        if (answer.trim() === '2') {
          process.stdout.write('\\n');
          setTimeout(() => {
            const dir = join(process.env.HOME, '.gemini', 'antigravity-cli');
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, 'antigravity-oauth-token'), 'token-chunked');
            process.exit(0);
          }, 80);
          return;
        }
        process.exit(1);
      });
      `,
    );

    const started = startManagedCliAccountLogin({
      provider: 'antigravity',
      label: 'Chunked Account',
      binaryOverride: process.execPath,
      argsOverride: [scriptPath],
    });

    try {
      const prompted = await waitForStatus(started.loginId, (s) => Boolean(s.prompt));
      expect(prompted?.verificationUrl).toBe(
        'https://accounts.google.com/o/oauth2/auth?client_id=abc&state=xyz123',
      );
      submitCliAccountLoginInput(started.loginId, '2');
      await Bun.sleep(40);
      const duringFinish = getCliAccountLoginStatus(started.loginId);
      expect(duringFinish?.prompt).toBeUndefined();

      const finished = await waitForStatus(started.loginId, (s) => s.status !== 'pending');
      expect(finished?.status).toBe('completed');
    } finally {
      await cancelCliAccountLogin(started.loginId);
    }
  });
});
