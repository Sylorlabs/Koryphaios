import { describe, expect, test } from 'bun:test';
import { sandboxHome } from '../../collaboration/sandbox-runner';
import {
  buildDevinProcessEnv,
  devinAcpCliArgs,
  devinCliArgs,
  isDevinEmptyTurnEnding,
  sanitizeDevinOutput,
  selectDevinResponseEvents,
  watchDevinTurn,
} from '../devin';

describe('Devin CLI provider', () => {
  test('never asks the CLI for its autonomous sandbox mode', () => {
    // `--sandbox` flips Devin into Autonomous mode: a separate, separately
    // metered weekly allowance that also overrides --permission-mode. Accounts
    // whose autonomous allowance is spent failed every turn with "weekly usage
    // quota has been exhausted" while the same turn ran fine without the flag.
    const managed = devinCliArgs({
      promptPath: '/private/prompt.txt',
      exportPath: '/private/export.json',
      researchOnly: false,
      supportsPermissionMode: true,
      modelSlug: 'swe-2',
    });
    expect(managed).not.toContain('--sandbox');
    expect(managed[managed.indexOf('--permission-mode') + 1]).toBe('dangerous');
    expect(managed).toContain('--model');

    const research = devinCliArgs({
      promptPath: '/private/prompt.txt',
      exportPath: '/private/export.json',
      researchOnly: true,
      supportsPermissionMode: true,
    });
    expect(research).not.toContain('--sandbox');
    expect(research[research.indexOf('--permission-mode') + 1]).toBe('auto');
    expect(research).not.toContain('--model');
  });

  test('builds direct ACP argv in-process without print-mode artifacts', () => {
    const args = devinAcpCliArgs({ researchOnly: false, modelSlug: 'swe-2-1' });
    expect(args).toEqual(['acp', '--process-model', 'in-process', '--model', 'swe-2-1']);
    expect(args).not.toContain('--export');
    expect(args).not.toContain('--prompt-file');
    expect(args).not.toContain('--sandbox');

    expect(devinAcpCliArgs({ researchOnly: true })).toEqual([
      'acp',
      '--process-model',
      'in-process',
    ]);
  });

  test('keeps the managed Devin home inside a sandbox', () => {
    expect(sandboxHome({ cwd: join('', 'workspace'), homeDir: join('', 'managed', 'devin') })).toBe(
      join('', 'managed', 'devin'),
    );
    expect(sandboxHome({ cwd: join('', 'workspace') })).toBe(join('', 'workspace'));

    expect(
      buildDevinProcessEnv(
        { PATH: '/usr/bin', HOME: '/real/home' },
        {
          PATH: '/usr/bin',
          HOME: '/temporary/jail',
          XDG_CONFIG_HOME: '/temporary/jail/.config',
          XDG_DATA_HOME: '/temporary/jail/.local/share',
          XDG_CACHE_HOME: '/temporary/jail/.cache',
          XDG_STATE_HOME: '/temporary/jail/.local/state',
        },
        join('', 'managed', 'devin'),
      ),
    ).toMatchObject({
      HOME: join('', 'managed', 'devin'),
      USERPROFILE: join('', 'managed', 'devin'),
      XDG_CONFIG_HOME: join('', 'managed', 'devin'),
      XDG_DATA_HOME: join('', 'managed', 'devin', '.local', 'share'),
      XDG_CACHE_HOME: join('', 'managed', 'devin', '.cache'),
      XDG_STATE_HOME: join('', 'managed', 'devin', '.local', 'state'),
      DEVIN_CONFIG_DIR: join('', 'managed', 'devin'),
      NO_COLOR: '1',
      TERM: 'dumb',
    });
  });

  test('removes terminal control sequences and onboarding from print-mode output', () => {
    const output =
      '\u001b[1mWelcome to Devin CLI!\u001b[0m\n' +
      'Logged in as user@example.com.\n\n' +
      '✓ Organization: example\n' +
      "You're all set. Run \u001b[1mdevin\u001b[0m to get started.\n" +
      '\u001b[1mModel response\u001b[0m\u001b[?2004l';

    expect(sanitizeDevinOutput(output).trim()).toBe('Model response');
  });

  test('removes the checkmarked onboarding banner from stderr-shaped output', () => {
    // Current CLI builds prefix every banner line with ✓ and bolds "devin".
    // stderr never passed through this sanitizer, so the banner (ANSI codes
    // included) is what ate the bounded upstream detail in the error shown
    // to the user.
    const output =
      '✓ Logged in as micahman0803@gmail.com.\n' +
      '✓ Organization: micahman0803\n' +
      "✓ You're all set. Run \u001b[1mdevin\u001b[0m to get started.\n" +
      'Error: Agent error: The model ended its turn without a response. Send a message to continue.\n';

    expect(sanitizeDevinOutput(output).trim()).toBe(
      'Error: Agent error: The model ended its turn without a response. Send a message to continue.',
    );
  });

  test('removes a banner concatenated onto one line without eating the error after it', () => {
    const output =
      '✓ Logged in as micahman0803@gmail.com. ✓ Organization: micahman0803 ' +
      "✓ You're all set. Run devin to get started. " +
      'Error: Agent error: The model ended its turn without a response. Send a message to continue.';

    expect(sanitizeDevinOutput(output).trim()).toBe(
      'Error: Agent error: The model ended its turn without a response. Send a message to continue.',
    );
  });

  test('recognises the empty-turn ending that asks for a continuation', () => {
    // Print mode ends an empty turn with this exact text. It must be detected
    // through the onboarding banner the CLI also prints on stderr, and must
    // not swallow a genuine failure that merely mentions a response.
    expect(
      isDevinEmptyTurnEnding(
        '✓ Logged in as user@example.com.\nError: Agent error: The model ended its turn without a response. Send a message to continue.',
      ),
    ).toBe(true);
    expect(isDevinEmptyTurnEnding('The model ended its turn without any response.')).toBe(true);
    expect(isDevinEmptyTurnEnding('Error: 429 too many requests')).toBe(false);
    expect(isDevinEmptyTurnEnding('')).toBe(false);
  });

  test('prefers exported agent messages over CLI stdout messages', () => {
    expect(
      selectDevinResponseEvents('Loading configuration...\nRequest cancelled\n', [
        { type: 'thinking_delta', thinking: 'Reasoning' },
        { type: 'content_delta', content: 'Agent response' },
      ]),
    ).toEqual([
      { type: 'thinking_delta', thinking: 'Reasoning' },
      { type: 'content_delta', content: 'Agent response' },
    ]);
  });

  test('keeps stdout as a fallback when an older export has no agent message', () => {
    expect(selectDevinResponseEvents('Legacy response\n', [])).toEqual([
      { type: 'content_delta', content: 'Legacy response\n' },
    ]);
  });
});

import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { DevinCliBridge } from '../devin-bridge';
import type { CliBridgeContext } from '../cli-bridge-contract';

const ctx = (sandbox?: Parameters<DevinCliBridge['buildPermissionScopes']>[0]['sandbox']) =>
  ({
    provider: 'devin',
    role: 'manager',
    sandbox,
    workingDirectory: '/workspace',
    systemPrompt: '',
    tools: [],
  }) as CliBridgeContext;

describe('writeManagedUserConfig', () => {
  // Managed CLI storage refuses writes outside ~/.koryphaios — the test home
  // must live inside that root to exercise the real writer.
  const home = () => mkdtempSync(join(homedir(), '.koryphaios', 'devin-home-test-'));
  const readConfig = (dir: string) =>
    JSON.parse(readFileSync(join(dir, 'devin', 'config.json'), 'utf8'));

  test('writes hooks, permissions, subagent kill and import isolation', () => {
    const dir = home();
    const bridge = new DevinCliBridge();
    bridge.writeManagedUserConfig(
      ctx(),
      [{ events: ['PreToolUse'], command: 'node hook.js --event PreToolUse', matcher: '' }],
      dir,
    );
    const config = readConfig(dir);
    expect(config.hooks.PreToolUse[0].hooks[0].command).toContain('hook.js');
    expect(config.permissions.allow).toContain('mcp__kory__*');
    for (const tool of ['exec', 'read', 'write', 'edit', 'request_scope', 'run_subagent']) {
      expect(config.permissions.deny).toContain(tool);
    }
    expect(config.subagents_enabled).toBe(false);
    expect(config.read_config_from.claude).toBe(false);
    expect(config.read_config_from.cloud).toBe(false);
    // The repo's own AGENTS.md is still honored.
    expect(config.read_config_from.agents_standard).toBe(true);
    expect(config.auto_update).toBe(false);
    // ACP has no --permission-mode argv override; the managed config must
    // match the print-mode invocation so headless turns do not stall.
    expect(config.permission_mode).toBe('dangerous');
  });

  test('merges sandbox scopes into permission rules', () => {
    const dir = home();
    const bridge = new DevinCliBridge();
    bridge.writeManagedUserConfig(
      ctx({
        preset: 'custom',
        filesystemIsolation: false,
        allowNetwork: true,
        allowEdits: false,
        allowShell: false,
        allowWebSearch: false,
        commandBlocklist: ['rm', 'sudo'],
        maxRuntimeSeconds: 0,
      }),
      [],
      dir,
    );
    const deny = readConfig(dir).permissions.deny as string[];
    expect(deny).toContain('Write(**)');
    expect(deny).toContain('Exec(*)');
    expect(deny).toContain('Fetch(*)');
    expect(deny).toContain('Exec(rm)');
  });

  test('removes stale hooks when no hooks are supplied', () => {
    const dir = home();
    mkdirSync(join(dir, 'devin'), { recursive: true });
    writeFileSync(
      join(dir, 'devin', 'config.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: '', hooks: [] }] }, theme_mode: 'dark' }),
    );
    new DevinCliBridge().writeManagedUserConfig(ctx(), [], dir);
    const config = readConfig(dir);
    expect(config.hooks).toBeUndefined();
    expect(config.theme_mode).toBe('dark');
  });

  test('mirrors only a small session-rules header, not the whole system prompt', () => {
    const dir = home();
    const bridge = new DevinCliBridge();
    (bridge as unknown as { cached: { supportsRules: boolean } }).cached = {
      supportsRules: true,
    };
    const files = bridge.buildRules({
      ...ctx(),
      sessionId: 'rules-test',
      managedHome: dir,
      systemPrompt: 'SECRET_SYSTEM_PROMPT_MARKER',
    });
    expect(files).toHaveLength(1);
    expect(files?.[0]?.content).toContain('Koryphaios Session Rules');
    expect(files?.[0]?.content).not.toContain('SECRET_SYSTEM_PROMPT_MARKER');
    expect(files?.[0]?.content.length).toBeLessThan(500);
  });
});

describe('buildMcpConfig', () => {
  test('emits the kory server without a capability probe', () => {
    // Regression: gating the kory server on the `devin mcp` subcommand probe
    // left managed turns with native tools denied and no mcp_config.json —
    // Devin could only talk. The config-file contract stands on its own.
    const bridge = new DevinCliBridge();
    const servers = bridge.buildMcpConfig({ ...ctx(), sessionId: 'devin-mcp-test' });
    expect(servers?.map((s) => s.name)).toEqual(['kory']);
  });

  test('still requires a session id', () => {
    const bridge = new DevinCliBridge();
    expect(bridge.buildMcpConfig(ctx())).toBeNull();
  });

  test('removes only stale session-scoped bridge entries for direct ACP', () => {
    const dir = mkdtempSync(join(homedir(), '.koryphaios', 'devin-home-test-'));
    mkdirSync(join(dir, 'devin'), { recursive: true });
    const path = join(dir, 'devin', 'mcp_config.json');
    writeFileSync(
      path,
      JSON.stringify({
        mcpServers: {
          kory: { command: '/old/backend', args: ['bridge'], env: {} },
          other: { command: '/bin/other', args: [], env: {} },
        },
        unrelated: true,
      }),
    );
    new DevinCliBridge().removeMcpConfigServers(['kory'], dir);
    const config = JSON.parse(readFileSync(path, 'utf8'));
    expect(config.mcpServers.kory).toBeUndefined();
    expect(config.mcpServers.other).toBeDefined();
    expect(config.unrelated).toBe(true);
  });
});

describe('Devin turn deadline', () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

  test('transcript activity and an open tool call keep a working turn alive', async () => {
    let stalls = 0;
    const tail = { hasOpenToolCall: false, drain: () => [{ type: 'thinking_stop' as const }] };
    const watch = watchDevinTurn(undefined, 200, tail, () => stalls++);
    for (let i = 0; i < 8; i++) {
      await tick();
      watch.drain();
    }
    expect(stalls).toBe(0);

    tail.hasOpenToolCall = true;
    tail.drain = () => [];
    for (let i = 0; i < 8; i++) await tick();
    expect(stalls).toBe(0);
    watch.clear();
  });

  test('real silence still ends the turn', async () => {
    let stalls = 0;
    const watch = watchDevinTurn(
      undefined,
      40,
      { hasOpenToolCall: false, drain: () => [] },
      () => stalls++,
    );
    for (let i = 0; i < 6; i++) {
      await tick();
      watch.drain();
    }
    expect(stalls).toBe(1);
  });
});
