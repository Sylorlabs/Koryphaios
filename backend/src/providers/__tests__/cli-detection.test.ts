import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import {
  detectAgentClis,
  whichBinary,
  canAutoEnable,
  probeCliConnection,
  probeCliVersionCached,
  resetCliVersionCacheForTesting,
} from '../cli-detection';
import {
  parseCliVersion,
  compareCliVersions,
  cliVersionWarning,
  getCliVersionRange,
} from '../cli-compatibility';
import {
  detectAntigravityCLILogin,
  detectCursorCLILogin,
  detectGrokCLILogin,
  detectCodexCLILogin,
} from '../auth-utils';

// Snapshot the env vars these tests mutate so each test is isolated and the suite is restored.
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'XDG_DATA_HOME',
  'PATH',
  'KORY_DISABLE_CLI_AUTODETECT',
  'GROK_CODE_XAI_API_KEY',
  'GROK_API_KEY',
  'ANTIGRAVITY_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'CURSOR_API_KEY',
  'XDG_BIN_HOME',
  'KORY_OPENCODE_BIN',
  'OPENCODE_BIN',
  'PNPM_HOME',
  'VOLTA_HOME',
  'BUN_INSTALL',
] as const;
let saved: Record<string, string | undefined>;
let tmpHome: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  tmpHome = mkdtempSync(join(tmpdir(), 'kory-cli-'));
  // Neutralize ambient signals so tests are deterministic regardless of the dev machine.
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  for (const k of [
    'XDG_DATA_HOME',
    'KORY_DISABLE_CLI_AUTODETECT',
    'GROK_CODE_XAI_API_KEY',
    'GROK_API_KEY',
    'ANTIGRAVITY_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'CURSOR_API_KEY',
    'KORY_OPENCODE_BIN',
    'OPENCODE_BIN',
    'PNPM_HOME',
    'VOLTA_HOME',
    'BUN_INSTALL',
  ]) {
    delete process.env[k];
  }
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k]!;
  }
  rmSync(tmpHome, { recursive: true, force: true });
});

describe('detectAgentClis', () => {
  it('reports all agent CLIs with their provider mappings', () => {
    const list = detectAgentClis();
    expect(list.map((c) => c.id).sort()).toEqual([
      'antigravity',
      'claude',
      'codebuddy',
      'codex',
      'cursor',
      'devin',
      'freebuff',
      'grok',
      'kimi',
      'omnirush',
      'opencode',
    ]);
    const byId = Object.fromEntries(list.map((c) => [c.id, c]));
    expect(byId.claude.provider).toBe('claude');
    expect(byId.codex.provider).toBe('codex');
    expect(byId.antigravity.provider).toBe('antigravity');
    expect(byId.gemini).toBeUndefined(); // unsupported — never re-add
    expect(byId.grok.provider).toBe('grok'); // Grok Build has its own CLI-harness provider
    expect(byId.codebuddy.provider).toBe('codebuddy'); // CodeBuddy CLI-harness provider
    expect(byId.cursor.provider).toBe('cursor'); // Cursor CLI harness provider
    expect(byId.devin.provider).toBe('devin'); // Devin CLI harness provider
  });

  it('every entry carries a binary path when installed, and a human note', () => {
    for (const c of detectAgentClis()) {
      expect(typeof c.note).toBe('string');
      expect(c.note.length).toBeGreaterThan(0);
      if (c.installed) expect(c.binaryPath).toBeTruthy();
      else expect(c.binaryPath).toBeNull();
      expect(c.loginDetected).toBe(c.loggedIn);
      // autoEnabled implies installed + local setup material, not verified account access.
      if (c.autoEnabled) {
        expect(c.installed).toBe(true);
        expect(c.loginDetected).toBe(true);
      }
    }
  });
});

describe('whichBinary', () => {
  it('finds an executable on PATH and returns null for a missing one', () => {
    const bin = join(tmpHome, 'bin');
    mkdirSync(bin, { recursive: true });
    const fake = join(bin, 'kory-fake-cli');
    writeFileSync(fake, '#!/bin/sh\n');
    chmodSync(fake, 0o755);
    process.env.PATH = `${bin}${delimiter}${saved.PATH ?? ''}`;
    expect(whichBinary('kory-fake-cli')).toBe(fake);
    expect(whichBinary('kory-definitely-not-installed-xyz')).toBeNull();
  });

  it('finds opencode in ~/.opencode/bin when PATH lacks it', () => {
    const bin = join(tmpHome, '.opencode', 'bin');
    mkdirSync(bin, { recursive: true });
    const fake = join(bin, 'opencode');
    writeFileSync(fake, '#!/bin/sh\n');
    chmodSync(fake, 0o755);
    process.env.PATH = '';
    expect(whichBinary('opencode')).toBe(fake);
  });

  it('finds opencode in ~/.local/bin and in $XDG_BIN_HOME when PATH lacks it', () => {
    const localBin = join(tmpHome, '.local', 'bin');
    mkdirSync(localBin, { recursive: true });
    const localFake = join(localBin, 'opencode');
    writeFileSync(localFake, '#!/bin/sh\n');
    chmodSync(localFake, 0o755);
    process.env.PATH = '';
    expect(whichBinary('opencode')).toBe(localFake);

    rmSync(localFake);
    const xdgBin = join(tmpHome, 'xdg-bin');
    mkdirSync(xdgBin, { recursive: true });
    const xdgFake = join(xdgBin, 'opencode');
    writeFileSync(xdgFake, '#!/bin/sh\n');
    chmodSync(xdgFake, 0o755);
    process.env.XDG_BIN_HOME = xdgBin;
    expect(whichBinary('opencode')).toBe(xdgFake);
  });

  it('honors KORY_OPENCODE_BIN / OPENCODE_BIN overrides ahead of PATH and fallbacks', () => {
    const custom = join(tmpHome, 'custom-bin');
    mkdirSync(custom, { recursive: true });
    const customFake = join(custom, 'my-opencode');
    writeFileSync(customFake, '#!/bin/sh\n');
    chmodSync(customFake, 0o755);
    const pathBin = join(tmpHome, 'bin');
    mkdirSync(pathBin, { recursive: true });
    const onPath = join(pathBin, 'opencode');
    writeFileSync(onPath, '#!/bin/sh\n');
    chmodSync(onPath, 0o755);
    process.env.PATH = pathBin;

    process.env.KORY_OPENCODE_BIN = customFake;
    expect(whichBinary('opencode')).toBe(customFake);

    // A bare-name override still resolves through PATH.
    process.env.KORY_OPENCODE_BIN = 'opencode';
    expect(whichBinary('opencode')).toBe(onPath);

    // OPENCODE_BIN is honored when the Kory-specific knob is unset.
    delete process.env.KORY_OPENCODE_BIN;
    process.env.OPENCODE_BIN = customFake;
    expect(whichBinary('opencode')).toBe(customFake);

    // An unresolvable override falls through instead of masking PATH.
    process.env.OPENCODE_BIN = join(tmpHome, 'missing-opencode');
    expect(whichBinary('opencode')).toBe(onPath);
  });

  it('finds opencode in toolchain bin dirs and nvm version dirs', () => {
    const pnpmHome = join(tmpHome, 'pnpm-home');
    mkdirSync(pnpmHome, { recursive: true });
    const pnpmFake = join(pnpmHome, 'opencode');
    writeFileSync(pnpmFake, '#!/bin/sh\n');
    chmodSync(pnpmFake, 0o755);
    process.env.PATH = '';
    process.env.PNPM_HOME = pnpmHome;
    expect(whichBinary('opencode')).toBe(pnpmFake);

    rmSync(pnpmFake);
    delete process.env.PNPM_HOME;
    const nvmBin = join(tmpHome, '.nvm', 'versions', 'node', 'v22.0.0', 'bin');
    mkdirSync(nvmBin, { recursive: true });
    const nvmFake = join(nvmBin, 'opencode');
    writeFileSync(nvmFake, '#!/bin/sh\n');
    chmodSync(nvmFake, 0o755);
    // An older nvm version must not shadow the newest install.
    const oldBin = join(tmpHome, '.nvm', 'versions', 'node', 'v20.0.0', 'bin');
    mkdirSync(oldBin, { recursive: true });
    const oldFake = join(oldBin, 'opencode');
    writeFileSync(oldFake, '#!/bin/sh\n');
    chmodSync(oldFake, 0o755);
    expect(whichBinary('opencode')).toBe(nvmFake);
  });

  it.skipIf(process.platform === 'win32')(
    'does not count a non-executable file in ~/.opencode/bin as an install',
    () => {
      const bin = join(tmpHome, '.opencode', 'bin');
      mkdirSync(bin, { recursive: true });
      const fake = join(bin, 'opencode');
      writeFileSync(fake, '#!/bin/sh\n');
      chmodSync(fake, 0o644);
      process.env.PATH = '';
      expect(whichBinary('opencode')).toBeNull();
    },
  );

  it('prefers an opencode on PATH over ~/.opencode/bin', () => {
    const fallbackBin = join(tmpHome, '.opencode', 'bin');
    mkdirSync(fallbackBin, { recursive: true });
    const fallback = join(fallbackBin, 'opencode');
    writeFileSync(fallback, '#!/bin/sh\n');
    chmodSync(fallback, 0o755);
    const pathBin = join(tmpHome, 'bin');
    mkdirSync(pathBin, { recursive: true });
    const onPath = join(pathBin, 'opencode');
    writeFileSync(onPath, '#!/bin/sh\n');
    chmodSync(onPath, 0o755);
    process.env.PATH = pathBin;
    expect(whichBinary('opencode')).toBe(onPath);
  });
});

describe('login detectors (deterministic via temp HOME)', () => {
  it('detects Antigravity CLI login from ANTIGRAVITY_API_KEY or ~/.gemini/antigravity-cli/settings.json', () => {
    expect(detectAntigravityCLILogin()).toBe(false);
    process.env.ANTIGRAVITY_API_KEY = 'agy-test-key';
    expect(detectAntigravityCLILogin()).toBe(true);
    delete process.env.ANTIGRAVITY_API_KEY;
    mkdirSync(join(tmpHome, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(
      join(tmpHome, '.gemini', 'antigravity-cli', 'settings.json'),
      JSON.stringify({ theme: 'dark' }),
    );
    expect(detectAntigravityCLILogin()).toBe(true);
  });

  it('detects Cursor CLI login from ~/.cursor/cli-config.json authInfo', () => {
    mkdirSync(join(tmpHome, '.cursor'), { recursive: true });
    writeFileSync(join(tmpHome, '.cursor', 'cli-config.json'), JSON.stringify({ authInfo: {} }));
    expect(detectCursorCLILogin()).toBe(false); // empty authInfo = not logged in
    writeFileSync(
      join(tmpHome, '.cursor', 'cli-config.json'),
      JSON.stringify({ authInfo: { userId: 'u1' } }),
    );
    expect(detectCursorCLILogin()).toBe(true);
    delete process.env.CURSOR_API_KEY;
  });

  it('detects Grok via env key or ~/.grok/auth.json', () => {
    expect(detectGrokCLILogin()).toBe(false);
    process.env.GROK_CODE_XAI_API_KEY = 'xai-test';
    expect(detectGrokCLILogin()).toBe(true);
    delete process.env.GROK_CODE_XAI_API_KEY;
    mkdirSync(join(tmpHome, '.grok'), { recursive: true });
    writeFileSync(join(tmpHome, '.grok', 'auth.json'), JSON.stringify({ access_token: 'tok' }));
    expect(detectGrokCLILogin()).toBe(true);
  });

  it('detects machine Codex login from ~/.codex/auth.json tokens', () => {
    expect(detectCodexCLILogin()).toBe(false);
    mkdirSync(join(tmpHome, '.codex'), { recursive: true });
    writeFileSync(
      join(tmpHome, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'a' } }),
    );
    expect(detectCodexCLILogin()).toBe(true);
  });
});

describe('CLI version parsing and floors', () => {
  it('parses v-prefixes, prose, and date-based versions tolerantly', () => {
    expect(parseCliVersion('opencode v2.5.1')).toBe('2.5.1');
    expect(parseCliVersion('cursor-agent 2026.11.13-eacade1')).toBe('2026.11.13');
    expect(parseCliVersion('claude 2.1.337 (stable)')).toBe('2.1.337');
    expect(parseCliVersion('2.1.0')).toBe('2.1.0');
    expect(parseCliVersion('no version here')).toBeNull();
    expect(parseCliVersion('12')).toBeNull();
    expect(parseCliVersion('')).toBeNull();
    expect(parseCliVersion(null)).toBeNull();
    expect(parseCliVersion(undefined)).toBeNull();
  });

  it('compares versions segment by segment with missing segments as zero', () => {
    expect(compareCliVersions('2.1.337', '2.1.0')).toBe(1);
    expect(compareCliVersions('2.1.0', '2.10.0')).toBe(-1);
    expect(compareCliVersions('1.2', '1.2.0')).toBe(0);
    expect(compareCliVersions('garbage', '1.2.0')).toBeNull();
  });

  it('warns below the floor, not at or above it, and stays silent when unknown', () => {
    expect(getCliVersionRange('claude')?.floor).toBe('2.1.0');
    expect(cliVersionWarning('claude', '2.0.9')).toContain('below the oldest version');
    expect(cliVersionWarning('claude', '2.1.0')).toBeUndefined();
    expect(cliVersionWarning('claude', '2.1.337')).toBeUndefined();
    expect(cliVersionWarning('claude', 'claude 2.1.337')).toBeUndefined();
    expect(cliVersionWarning('claude', 'garbage')).toBeUndefined();
    expect(cliVersionWarning('claude', null)).toBeUndefined();
    expect(cliVersionWarning('openai', '0.0.1')).toBeUndefined();
  });
});

describe('probeCliVersionCached', () => {
  beforeEach(() => resetCliVersionCacheForTesting());
  afterEach(() => resetCliVersionCacheForTesting());

  it('does not respawn within the TTL and negative-caches failures', async () => {
    const fake = join(tmpHome, 'fake-cli');
    writeFileSync(fake, '#!/bin/sh\n');
    chmodSync(fake, 0o755);
    let calls = 0;
    const probe = async () => {
      calls++;
      return 'fake-cli 1.2.3';
    };
    expect(await probeCliVersionCached(fake, 'claude', probe)).toBe('fake-cli 1.2.3');
    expect(await probeCliVersionCached(fake, 'claude', probe)).toBe('fake-cli 1.2.3');
    expect(calls).toBe(1);

    // Rewriting the binary changes mtime/size, so the next probe respawns.
    writeFileSync(fake, '#!/bin/sh\n# changed\n');
    chmodSync(fake, 0o755);
    expect(await probeCliVersionCached(fake, 'claude', probe)).toBe('fake-cli 1.2.3');
    expect(calls).toBe(2);

    // Failures negative-cache: a null result is not retried within the TTL.
    let failCalls = 0;
    const failing = async (): Promise<string | null> => {
      failCalls++;
      return null;
    };
    expect(await probeCliVersionCached(fake, 'codex', failing)).toBeNull();
    expect(await probeCliVersionCached(fake, 'codex', failing)).toBeNull();
    expect(failCalls).toBe(1);
  });
});

describe('canAutoEnable gate', () => {
  it('keeps local discovery separate from explicit account verification', async () => {
    const bin = join(tmpHome, 'bin');
    mkdirSync(bin, { recursive: true });
    const claude = join(bin, 'claude');
    writeFileSync(
      claude,
      '#!/bin/sh\nprintf \'{"loggedIn":false,"authMethod":"none"}\\n\'\nexit 1\n',
    );
    chmodSync(claude, 0o755);
    mkdirSync(join(tmpHome, '.claude'), { recursive: true });
    writeFileSync(join(tmpHome, '.claude', '.credentials.json'), JSON.stringify({ oauth: true }));
    process.env.PATH = `${bin}${delimiter}${saved.PATH ?? ''}`;

    expect(canAutoEnable('claude')).toBe(true);
    expect(await probeCliConnection(claude, 'claude')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'does not spawn the CLI during detection and keeps verification nonblocking',
    async () => {
      const bin = join(tmpHome, 'bin');
      mkdirSync(bin, { recursive: true });
      const claude = join(bin, 'claude');
      const marker = join(tmpHome, 'probed');
      writeFileSync(
        claude,
        `#!/bin/sh\n/usr/bin/touch "${marker}"\n/bin/sleep 0.3\nprintf '{"loggedIn":true}\\n'\n`,
      );
      chmodSync(claude, 0o755);
      mkdirSync(join(tmpHome, '.claude'), { recursive: true });
      writeFileSync(join(tmpHome, '.claude', '.credentials.json'), JSON.stringify({ oauth: true }));
      process.env.PATH = bin;

      expect(canAutoEnable('claude')).toBe(true);
      expect(await Bun.file(marker).exists()).toBe(false);
      let settled = false;
      const verification = probeCliConnection(claude, 'claude').then((result) => {
        settled = true;
        return result;
      });
      // Timing (still pending at 20ms) is host-speed dependent; the invariant is
      // that the promise eventually settles verified, so poll instead of racing.
      for (let attempt = 0; attempt < 100 && !settled; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(settled).toBe(true);
      expect(await verification).toBe(true);
      expect(await Bun.file(marker).exists()).toBe(true);
    },
  );

  it('honors the KORY_DISABLE_CLI_AUTODETECT opt-out', () => {
    process.env.KORY_DISABLE_CLI_AUTODETECT = '1';
    for (const p of ['claude', 'codex', 'google', 'xai'] as const) {
      expect(canAutoEnable(p)).toBe(false);
    }
  });

  it('never auto-enables a provider with no backing CLI', () => {
    expect(canAutoEnable('openai')).toBe(false);
    expect(canAutoEnable('anthropic')).toBe(false);
    expect(canAutoEnable('kilocode')).toBe(false);
  });

  it('does not auto-enable xai from a bare env key when the grok CLI is absent', () => {
    process.env.GROK_CODE_XAI_API_KEY = 'xai-test'; // key present…
    process.env.PATH = join(tmpHome, 'empty'); // …but no `grok` binary on PATH
    expect(canAutoEnable('xai')).toBe(false);
  });
});
