import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discardTree, settleDiscardedTrees } from '../../runtime/discard-tree';
import { hasPosixPermissionBits } from '../../runtime/platform';
import { discoverCliAccounts } from '../cli-accounts';
import { createManagedCliAccount } from '../managed-cli-accounts';
import { resolveCursorLogin, stageCursorHome } from '../cursor-home';

const envKeys = [
  'HOME',
  'USERPROFILE',
  'KORYPHAIOS_CLI_ACCOUNTS_DIR',
  'KORYPHAIOS_DATA_DIR',
  'CURSOR_CONFIG_DIR',
  'CURSOR_API_KEY',
  'KORY_BRIDGE_AUTH_FILE',
  'KORY_SESSION_ID',
] as const;
let previous: NodeJS.ProcessEnv;
let root: string;
let home: string;

beforeEach(() => {
  previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  root = mkdtempSync(join(tmpdir(), 'cursor-home-test-'));
  home = join(root, 'source');
  mkdirSync(home);
  process.env.HOME = process.env.USERPROFILE = home;
  process.env.KORYPHAIOS_DATA_DIR = join(root, 'data');
  process.env.KORYPHAIOS_CLI_ACCOUNTS_DIR = join(root, 'accounts');
  process.env.CURSOR_CONFIG_DIR = join(root, 'unrelated');
  delete process.env.CURSOR_API_KEY;
});

afterEach(async () => {
  for (const key of envKeys) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  discardTree(root);
  await settleDiscardedTrees();
});

function fixture(dir: string, userId: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'cli-config.json');
  writeFileSync(
    path,
    JSON.stringify({ authInfo: { userId }, model: 'wrong', mcpServers: { personal: {} } }),
  );
  return path;
}

describe('Cursor invocation login', () => {
  it('gives overlapping catalog and inference invocations independent private homes and rules', () => {
    const source = fixture(join(home, '.cursor'), 'local-user');
    const login = resolveCursorLogin()!;
    expect(login.revision).toBe(resolveCursorLogin()?.revision);
    expect(JSON.stringify(login)).not.toContain('local-user');
    process.env.KORY_SESSION_ID = 'other-session';
    process.env.KORY_BRIDGE_AUTH_FILE = 'other-grant';
    const probe = stageCursorHome(login);
    const turn = stageCursorHome(login);
    expect(probe.home).not.toBe(turn.home);
    for (const { home: staged, env } of [probe, turn]) {
      expect(env.HOME).toBe(staged);
      expect(env.USERPROFILE).toBe(staged);
      expect(env.CURSOR_CONFIG_DIR).toBe(staged);
      expect(env.CURSOR_API_KEY).toBeUndefined();
      expect(env.KORY_SESSION_ID).toBeUndefined();
      expect(env.KORY_BRIDGE_AUTH_FILE).toBeUndefined();
      for (const dir of [staged, join(staged, '.cursor')]) {
        const file = join(dir, 'cli-config.json');
        expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
          authInfo: { userId: 'local-user' },
        });
        expect(lstatSync(file).isSymbolicLink()).toBe(false);
        if (hasPosixPermissionBits()) {
          expect(lstatSync(dir).mode & 0o777).toBe(0o700);
          expect(lstatSync(file).mode & 0o777).toBe(0o600);
        }
      }
    }
    writeFileSync(join(turn.home, 'mcp.json'), 'private');
    writeFileSync(join(turn.home, '.cursorrules'), 'private');
    writeFileSync(join(turn.home, '.cursor', 'cli-config.json'), '{}');
    expect(existsSync(join(probe.home, 'mcp.json'))).toBe(false);
    expect(existsSync(join(probe.home, '.cursorrules'))).toBe(false);
    expect(readFileSync(source, 'utf8')).toContain('local-user');
    turn.cleanup();
    turn.cleanup();
    expect(existsSync(turn.home)).toBe(false);
    expect(existsSync(probe.home)).toBe(true);
    probe.cleanup();
    expect(existsSync(probe.home)).toBe(false);
  });

  it('binds a sibling profile despite ambient credentials and refuses removed or rotated logins', () => {
    fixture(join(home, '.cursor'), 'default');
    const profile = join(home, '.cursor2');
    const source = fixture(profile, 'second');
    const id = discoverCliAccounts(home).find((entry) => entry.profileDir === profile)!.id;
    process.env.CURSOR_API_KEY = 'ambient';
    const login = resolveCursorLogin(id)!;
    expect(login.revision).not.toBe(resolveCursorLogin()?.revision);
    const stage = stageCursorHome(login);
    expect(stage.env.CURSOR_API_KEY).toBeUndefined();
    expect(readFileSync(join(stage.home, 'cli-config.json'), 'utf8')).toContain('second');
    stage.cleanup();
    fixture(profile, 'changed');
    expect(login.revision).not.toBe(resolveCursorLogin(id)?.revision);
    expect(() => stageCursorHome(login)).toThrow('login changed');
    unlinkSync(source);
    expect(resolveCursorLogin(id)).toBeUndefined();
    expect(resolveCursorLogin('missing')).toBeUndefined();
    expect(() => stageCursorHome(login)).toThrow('login changed');
  });

  it('supports managed root and nested logins, refusing ambiguous or malformed material', () => {
    const account = createManagedCliAccount({ provider: 'cursor' });
    process.env.CURSOR_API_KEY = 'ambient';
    expect(resolveCursorLogin(account.id)).toBeUndefined();
    const nested = fixture(join(account.profileDir, '.cursor'), 'managed');
    const login = resolveCursorLogin(account.id)!;
    const stage = stageCursorHome(login);
    expect(stage.env.CURSOR_API_KEY).toBeUndefined();
    expect(readFileSync(join(stage.home, 'cli-config.json'), 'utf8')).toContain('managed');
    stage.cleanup();
    const direct = fixture(account.profileDir, 'different');
    expect(resolveCursorLogin(account.id)).toBeUndefined();
    unlinkSync(nested);
    expect(resolveCursorLogin(account.id)?.revision).not.toBe(login.revision);
    expect(resolveCursorLogin(account.id)).toBeDefined();
    for (const malformed of [
      '{',
      '{}',
      '{"authInfo":{}}',
      '{"authInfo":"invalid"}',
      '{"authInfo":[1]}',
    ]) {
      writeFileSync(direct, malformed);
      expect(resolveCursorLogin(account.id)).toBeUndefined();
    }
  });

  it('uses an ambient key only when unpinned and rejects a stale ambient revision', () => {
    process.env.CURSOR_API_KEY = 'synthetic-key';
    fixture(join(home, '.cursor'), 'default');
    const login = resolveCursorLogin()!;
    expect(JSON.stringify(login)).not.toContain('synthetic-key');
    const stage = stageCursorHome(login);
    expect(stage.env.CURSOR_API_KEY).toBe('synthetic-key');
    expect(existsSync(join(stage.home, 'cli-config.json'))).toBe(false);
    expect(existsSync(join(stage.home, '.cursor', 'cli-config.json'))).toBe(false);
    stage.cleanup();
    process.env.CURSOR_API_KEY = 'replacement-key';
    expect(() => stageCursorHome(login)).toThrow('login changed');
    delete process.env.CURSOR_API_KEY;
    expect(() => stageCursorHome(login)).toThrow('login changed');
  });
});
