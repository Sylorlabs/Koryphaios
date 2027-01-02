import { spawnSync } from 'node:child_process';
import { claudeOfflineCases } from './claude';
import { opencodeOfflineCases } from './opencode';
import { junieOfflineCases } from './junie';
import { hermesOfflineCases } from './hermes';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isMac } from '../../src/runtime/platform';
import { record, type Route, type Layer, type Role, type Result } from './report';

const tests = [
  [
    'claude',
    'replay/claude-replay',
    'normalizes a recorded stream-json turn',
    'one-shot stream replay',
  ],
  ['claude', 'replay/claude-replay', 'sends the prompt on stdin', 'private prompt'],
  ['codex', 'replay/codex-replay', 'normalizes a recorded turn', 'exec replay'],
  ['codex', 'replay/codex-replay', 'writes the prompt to stdin', 'exec private prompt'],
  [
    'codex',
    'codex-app-turn',
    'separates acceptance from matched delivery',
    'app-server confirmed steering',
  ],
  ['codex', 'codex-app-turn', 'a lost RPC reply', 'app-server uncertain delivery'],
  ['codex', 'codex-app-turn', 'a completion preceding the RPC refusal', 'app-server late steering'],
  ['codex', 'codex-app-turn', 'Stop interrupts the exact turn', 'app-server stop'],
  ['codex', 'codex-app-turn', 'an older app-server never receives', 'app-server version fallback'],
  ['grok', 'grok-build', 'accumulates streaming-json', 'partial text parser'],
  [
    'codebuddy',
    'codebuddy-auth-stream',
    'CodeBuddy auth launch: soft jail and OS mounts',
    'isolated launch',
  ],
  [
    'workbuddy-desktop',
    'workbuddy-desktop-acp',
    'still refuses to open a session',
    'ACP rejection',
  ],
  ['deepai-code', 'deepai-code', 'spawns .*deepai chat', 'stream and launch flags'],
  ['antigravity', 'antigravity-stream', 'does not leak stream protocol', 'malformed stream'],
  ['cursor', 'cursor', 'parses JSON list output', 'catalog parser only'],
  ['qoder', 'qoder-cli', 'ends reasoning before a tool call', 'tool parser'],
  ['hermes', 'hermes-cli', 'holds tool_use until tool_result', 'tool parser'],
  ['devin', 'devin-acp', 'user cancellation closes a wedged prompt', 'ACP cancellation'],
  ['devin', 'devin-acp', 'streams standard ACP events', 'ACP handshake and streaming'],
  [
    'omnirush',
    'omnirush-cli',
    'handles the current message and agent_settled',
    'completion parser',
  ],
  ['opencode', 'replay/opencode-replay', 'normalizes a recorded ACP session', 'ACP replay'],
  [
    'freebuff',
    'freebuff-cli-lifecycle',
    'surfaces the real tool and late result',
    'TUI tool result',
  ],
  ['freebuff', 'freebuff-cli-lifecycle', 'sends the TUI quit', 'TUI cancellation'],
  [
    'codebuff',
    'codebuff-sdk',
    'keeps the actual SDK run boundary honest: allow',
    'SDK custom tool',
  ],
  [
    'codebuff',
    'codebuff-sdk',
    'the installed SDK requires explicit template membership',
    'installed SDK tool filter',
    'offline',
  ],
  ['hoplite', 'hoplite', 'never claims chat capability', 'delegation boundary'],
  ['remote-*', 'remote-route-pin', 'remote inference cannot fall through', 'relay route pin'],
  ['linked-chat', 'devices/workbench', 'linked steering uses the owning chat', 'target identity'],
  [
    'linked-chat',
    'devices/workbench',
    'linked steering cannot use a foreign worker',
    'foreign steering denied',
  ],
  [
    'linked-chat',
    'devices/workbench',
    'revocation during a target control',
    'target access revoked',
  ],
  ['freebuff', 'freebuff-cli-lifecycle', 'does not approve a trust prompt', 'TUI trust denied'],
  [
    'linked-chat',
    'devices/turn-provider-scope',
    'a queued turn can only recover',
    'recovery grant',
  ],
] as const;

export function suiteVerdict(code: number | null, log: string) {
  if (code !== 0) return 'failed';
  // A fixture log can contain "1 pass". Require a unique Bun summary, and
  // reject filters that ran several tests or a mixture of passes and skips.
  const counts = new Map<string, number>();
  for (const [, count, kind] of log.matchAll(/^[ \t]*(\d+) (pass|skip|todo|fail)\s*$/gm)) {
    if (counts.has(kind)) return 'failed';
    counts.set(kind, Number(count));
  }
  if (counts.get('todo') || counts.get('fail')) return 'failed';
  if (counts.get('pass') === 1 && !counts.get('skip')) return 'passed';
  if (counts.get('skip') === 1 && !counts.get('pass')) return 'blocked';
  return 'failed';
}

// A linked peer can use the owner's installed CLI without staging a provider.
// Keep the prerequisite and explicit --codex-binary failure gate in sync.
export function offlineCli(provider: string, scenario: string | readonly string[]) {
  if (provider === 'acp:fixture') return 'opencode';
  if (provider === 'linked-chat' && scenario === 'native-steer') return 'codex';
  if (
    provider === 'codex' ||
    provider === 'claude' ||
    provider === 'opencode' ||
    provider === 'junie' ||
    provider === 'hermes'
  )
    return provider;
}

export function runSuites(
  routes: Route[],
  root: string,
  env: NodeJS.ProcessEnv,
  binaries: Readonly<
    Partial<Record<'claude' | 'codex' | 'opencode' | 'hermes' | 'junie', string>>
  > = {},
) {
  const run = (
    provider: string,
    file: string,
    pattern: string,
    scenarios: string | readonly string[],
    layer: Layer = 'simulation',
    version?: string,
    role: Role = 'transport',
  ) => {
    const route = routes.find((r) => r.name === provider)!;
    const source = file.startsWith('devices/')
      ? file
      : file.startsWith('replay/')
        ? 'providers/replay/__tests__/' + file.slice(7)
        : 'providers/__tests__/' + file;
    const cli = layer === 'offline' ? offlineCli(provider, scenarios) : undefined;
    const offlineBinary = cli ? binaries[cli] : undefined;
    const report = (result: Omit<Result, 'role' | 'layer' | 'scenario'>) => {
      // A role fixture asserts the entire exchange. On failure we cannot tell
      // which checks ran, so report one failed test and leave those rows open.
      const names =
        typeof scenarios === 'string'
          ? [scenarios]
          : result.outcome === 'failed'
            ? [file]
            : scenarios;
      for (const scenario of names) record(route, { role, layer, scenario, ...result });
    };
    if (cli && (!isMac() || !offlineBinary || !existsSync('/usr/bin/sandbox-exec'))) {
      report({
        outcome: 'blocked',
        reason: `Needs macOS sandbox-exec and --${cli}-binary with CLI ${version}`,
      });
      return;
    }
    // Real queue checks include the streaming turn, three ordered follow-ups
    // and cancellation. Give the fixture time to reap all of its children.
    const multipleTurns = cli && cli !== 'codex';
    const result = spawnSync(
      process.execPath,
      [
        '--no-env-file',
        'test',
        '--timeout',
        multipleTurns ? '82000' : '30000',
        '--preload',
        join(import.meta.dir, 'loopback.ts'),
        '--preload',
        './backend/src/__tests__/setup-db.ts',
        '--test-name-pattern',
        pattern,
        './backend/src/' + source + '.test.ts',
      ],
      {
        cwd: root,
        timeout: multipleTurns ? 90000 : cli ? 55000 : 45000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
        env: {
          ...env,
          PATH: cli ? env.PATH : join(env.HOME!, 'bin'),
          NO_COLOR: '1',
          DATABASE_URL: 'sqlite:' + join(env.HOME!, 'db', crypto.randomUUID() + '.db'),
          ...(cli
            ? {
                [`KORY_TEST_${cli.toUpperCase()}_OFFLINE`]: '1',
                [`KORY_TEST_${cli.toUpperCase()}_OFFLINE_BINARY`]: offlineBinary,
              }
            : {}),
        },
      },
    );
    const outcome = suiteVerdict(result.status, result.stdout + result.stderr);
    report({
      version: outcome === 'passed' ? version : undefined,
      outcome,
      trace: [source + '.test.ts', pattern],
      reason:
        outcome === 'passed'
          ? undefined
          : outcome === 'blocked'
            ? 'Test skipped on this host'
            : result.status === null
              ? 'Test launch failed or timed out'
              : 'Expected exactly one passing test',
    });
  };
  for (const [provider, file, pattern, scenario, layer] of tests)
    run(provider, file, pattern, scenario, layer);
  for (const provider of ['claude', 'codex', 'cursor', 'qoder', 'hermes', 'codebuddy', 'grok']) {
    run(
      provider,
      'byte-drip-idle-stall',
      provider + ': chunk boundary mid-line',
      'split stream frame',
    );
    run(provider, 'byte-drip-idle-stall', provider + ': partial-line drip', 'idle timeout');
  }
  run(
    'codex',
    'codex-app-server.offline',
    'against a local model$',
    'app-server same-turn correction',
    'offline',
    '0.174.0',
  );
  run(
    'codex',
    'codex-app-server.offline',
    'with MCP and an image',
    'app-server correction with MCP and image',
    'offline',
    '0.174.0',
  );
  for (const [name, cases] of [
    ['claude', claudeOfflineCases],
    ['hermes', hermesOfflineCases],
    ['junie', junieOfflineCases],
  ] as const) {
    for (const { role, pattern, scenarios, version } of cases)
      run(name, name + '.offline', pattern, scenarios, 'offline', version, role);
  }
  for (const { provider, role, pattern, scenarios, version } of opencodeOfflineCases)
    run(provider, 'opencode.offline', pattern, scenarios, 'offline', version, role);
  for (const [role, pattern] of [
    ['manager', '^Codex HTTP steering survives reload and reaches the next turn exactly once$'],
    [
      'worker',
      '^Codex worker steering survives thread reload and reaches the next turn exactly once$',
    ],
  ] as const) {
    run(
      'codex',
      'codex-' + role + '.offline',
      pattern,
      ['generation', 'native-steer', 'tools', 'priority-queue'],
      'offline',
      '0.174.0',
      role,
    );
    run(
      'linked-chat',
      'codex-' + role + '.offline',
      '^Codex linked ' + role + ' steering reaches the active owner run exactly once$',
      'native-steer',
      'offline',
      '0.174.0',
      role,
    );
  }
}
