import { describe, expect, test } from 'bun:test';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  lstatSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildManagedClaudeSettings, getKoryphaiosClaudeConfigDir } from '../claude-code';

/** A stand-in for a personal ~/.claude/settings.json: the auth material a
 *  managed turn legitimately needs, plus the personalization it must never
 *  inherit. */
const userSettings = {
  env: {
    ANTHROPIC_BASE_URL: 'https://gateway.example.com',
    ANTHROPIC_AUTH_TOKEN: 'sk-not-a-real-token',
    DISPLAY: ':0',
  },
  apiKeyHelper: '/usr/local/bin/get-key',
  hooks: {
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node /opt/slow-hook.js' }] }],
  },
  statusLine: { type: 'command', command: 'node /opt/status.js', refreshInterval: '5000' },
  agent: 'DietCode',
  model: 'opusplan',
  permissions: { allow: ['Bash(rm:*)'] },
  enabledPlugins: { something: true },
  env2: { anything: 'goes' },
};

describe('managed Claude settings sanitizer', () => {
  test('carries only the auth/transport env keys a managed turn needs', () => {
    const managed = buildManagedClaudeSettings(userSettings);
    expect(managed.env).toEqual({
      ANTHROPIC_BASE_URL: 'https://gateway.example.com',
      ANTHROPIC_AUTH_TOKEN: 'sk-not-a-real-token',
    });
    // A shell/display variable is not auth material and stays out.
    expect((managed.env as Record<string, string>).DISPLAY).toBeUndefined();
  });

  test('carries non-secret login helpers', () => {
    expect(buildManagedClaudeSettings(userSettings).apiKeyHelper).toBe('/usr/local/bin/get-key');
  });

  test('never inherits hooks, status line, agent, model or permission defaults', () => {
    const managed = buildManagedClaudeSettings(userSettings);
    for (const forbidden of [
      'hooks',
      'statusLine',
      'agent',
      'model',
      'permissions',
      'enabledPlugins',
    ]) {
      expect(managed[forbidden]).toBeUndefined();
    }
    // The personal hook command cannot survive into the managed file.
    expect(JSON.stringify(managed)).not.toContain('slow-hook');
  });

  test('an auth-only user file round-trips, an empty one yields no env', () => {
    expect(buildManagedClaudeSettings({})).toEqual({});
    expect(buildManagedClaudeSettings({ env: {} })).toEqual({});
    expect(buildManagedClaudeSettings({ hooks: { Stop: [] } })).toEqual({});
  });

  test('malformed input never throws and never invents settings', () => {
    expect(buildManagedClaudeSettings(null)).toEqual({});
    expect(buildManagedClaudeSettings([])).toEqual({});
    expect(buildManagedClaudeSettings('nope')).toEqual({});
    expect(buildManagedClaudeSettings({ env: 'nope' })).toEqual({});
    expect(buildManagedClaudeSettings({ env: { ANTHROPIC_BASE_URL: 42 } })).toEqual({});
    expect(buildManagedClaudeSettings({ env: { ANTHROPIC_BASE_URL: '  ' } })).toEqual({});
  });
});

describe('managed Claude home', () => {
  test('replaces an inherited settings.json symlink with a managed file', () => {
    // Reproduce an install that linked the user's settings.json into the
    // managed home: that link made every turn run the user's own hooks.
    const home = mkdtempSync(join(tmpdir(), 'kory-claude-home-'));
    const realClaude = join(home, '.claude');
    const managedClaude = join(home, '.koryphaios', 'claude-home');
    mkdirSync(realClaude, { recursive: true, mode: 0o700 });
    mkdirSync(managedClaude, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(realClaude, 'settings.json'),
      JSON.stringify({ hooks: userSettings.hooks, env: userSettings.env }),
    );
    const managedPath = join(managedClaude, 'settings.json');
    symlinkSync(join(realClaude, 'settings.json'), managedPath);

    expect(getKoryphaiosClaudeConfigDir(home)).toBe(managedClaude);

    expect(lstatSync(managedPath).isSymbolicLink()).toBe(false);
    const written = JSON.parse(readFileSync(managedPath, 'utf-8'));
    expect(written.hooks).toBeUndefined();
    expect(written.env).toEqual({
      ANTHROPIC_BASE_URL: 'https://gateway.example.com',
      ANTHROPIC_AUTH_TOKEN: 'sk-not-a-real-token',
    });
    // The user's own file is untouched.
    const userFile = JSON.parse(readFileSync(join(realClaude, 'settings.json'), 'utf-8'));
    expect(userFile.hooks).toBeDefined();
  });

  test('credential material is still linked, settings are rewritten only on change', () => {
    const home = mkdtempSync(join(tmpdir(), 'kory-claude-home-'));
    const realClaude = join(home, '.claude');
    mkdirSync(realClaude, { recursive: true, mode: 0o700 });
    writeFileSync(join(realClaude, '.credentials.json'), '{"token":"x"}', { mode: 0o600 });
    writeFileSync(join(realClaude, 'settings.json'), JSON.stringify({ model: 'opusplan' }));

    const dir = getKoryphaiosClaudeConfigDir(home);
    expect(lstatSync(join(dir, '.credentials.json')).isSymbolicLink()).toBe(true);
    const settingsPath = join(dir, 'settings.json');
    const first = readFileSync(settingsPath, 'utf-8');
    expect(JSON.parse(first)).toEqual({});

    // An unchanged user file leaves the managed file alone (no per-boot churn).
    getKoryphaiosClaudeConfigDir(home);
    expect(readFileSync(settingsPath, 'utf-8')).toBe(first);
  });
});
