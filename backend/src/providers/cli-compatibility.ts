/**
 * Offline evidence inventory, not runtime policy or a supported-version list.
 * Keep imports type-only: reading this catalog must never discover or start a CLI.
 * Paths are repository-relative; anchors make evidence reviewable and detect drift.
 */
import type { ProviderName } from '@koryphaios/shared';

export interface CliCompatibilityEvidence {
  readonly level: 'source-contract' | 'synthetic-fixture' | 'plumbing-test';
  readonly path: string;
  readonly anchor: string;
  readonly scope: string;
}

export interface CliAdapterCompatibility {
  readonly provider: ProviderName;
  readonly binary: string;
  readonly transport: string;
  /** Unknown is deliberate: fixtures and source comments do not qualify releases. */
  readonly supportedVersions: 'unknown';
  readonly liveVerification: 'not-established';
  readonly versionBoundary: {
    readonly kind: 'unknown' | 'implementation-branch' | 'source-reference';
    readonly detail: string;
  };
  readonly evidence: readonly CliCompatibilityEvidence[];
  readonly revalidate: readonly string[];
}

const source = (file: string, anchor: string, scope: string): CliCompatibilityEvidence => ({
  level: 'source-contract',
  path: `backend/src/providers/${file}.ts`,
  anchor,
  scope,
});
const fixture = (
  file: string,
  anchor: string,
  scope: string,
  level: 'synthetic-fixture' | 'plumbing-test' = 'synthetic-fixture',
): CliCompatibilityEvidence => ({
  level,
  path: `backend/src/providers/__tests__/${file}.test.ts`,
  anchor,
  scope,
});
const unknownBoundary = {
  kind: 'unknown',
  detail: 'No CLI release range is established by the cited local evidence.',
} as const;
const unverified = { supportedVersions: 'unknown', liveVerification: 'not-established' } as const;

export const CLI_ADAPTER_COMPATIBILITY = [
  {
    ...unverified,
    provider: 'claude',
    binary: 'claude',
    transport: 'Print mode with stream-json output and private prompt artifacts/stdin',
    versionBoundary: unknownBoundary,
    evidence: [
      source(
        'claude-code',
        '--append-system-prompt-file',
        'Private system prompt file and stream-json invocation.',
      ),
      fixture(
        'claude-code',
        'isAvailable requires opt-in or detected login; disabled blocks it',
        'Local availability/plumbing only; gated live tests are not evidence of a completed live run.',
        'plumbing-test',
      ),
    ],
    revalidate: [
      'Print flags and stream-json events',
      'Private input, MCP restrictions, effort capability probing',
    ],
  },
  {
    ...unverified,
    provider: 'codex',
    binary: 'codex',
    transport: 'exec --json; app-server --stdio for model discovery',
    versionBoundary: unknownBoundary,
    evidence: [
      source(
        'codex-cli',
        "['app-server', '--stdio']",
        'Model discovery uses the local app-server protocol.',
      ),
      fixture(
        'codex-cli',
        'surfaces native file/web/todo items as display-only tool rows instead of dropping them',
        'Canned event normalization, not native tool execution.',
      ),
      fixture(
        'codex-cli',
        'keeps real auth failures fail-closed',
        'Synthetic retry/auth error classification.',
      ),
    ],
    revalidate: [
      'exec flags, stdin/image input, JSON event variants',
      'App-server discovery, MCP profile, retry and auth errors',
    ],
  },
  {
    ...unverified,
    provider: 'codex-auth',
    binary: 'codex',
    transport: 'Managed app-server account/model state plus Codex CLI execution',
    versionBoundary: unknownBoundary,
    evidence: [
      source(
        'codex-auth',
        'getManagedCodexAppServer',
        'Managed account state; separate from API-key OpenAI provider.',
      ),
      fixture(
        'codex-auth',
        'activates a fresh provider from app-server ChatGPT state without raw OAuth tokens',
        'Mocked account/model RPC and registry activation.',
        'plumbing-test',
      ),
    ],
    revalidate: [
      'Managed account/model RPC shapes',
      'Private Codex execution profile and shared JSON parser',
    ],
  },
  {
    ...unverified,
    provider: 'grok',
    binary: 'grok',
    transport: 'Headless JSON output plus session updates.jsonl telemetry',
    versionBoundary: unknownBoundary,
    evidence: [
      source(
        'grok-build',
        'updates.jsonl',
        'Session tool telemetry tailing is an implementation contract.',
      ),
      fixture(
        'grok-build',
        'parses the documented --output-format json final object',
        'Canned final-output parsing.',
      ),
      fixture(
        'grok-build',
        'does not inherit MCP or workspace authority',
        'Research capability restrictions.',
      ),
    ],
    revalidate: [
      'Headless flags and private prompt transport',
      'Final JSON, NDJSON, session telemetry and research restrictions',
    ],
  },
  {
    ...unverified,
    provider: 'codebuddy',
    binary: 'codebuddy',
    transport: 'Print mode stream-json NDJSON (Claude Code envelope shapes) fed by stdin artifacts',
    versionBoundary: unknownBoundary,
    evidence: [
      source(
        'codebuddy',
        'modelsFromProductJson',
        "Model catalog parsed from the installed CLI's own product*.json.",
      ),
      fixture(
        'codebuddy',
        'models come from the CLI product catalog with context from maxInputTokens',
        'Catalog plumbing from canned product catalog data.',
      ),
      fixture(
        'codebuddy',
        'isAvailable requires opt-in or detected CLI login; disabled blocks it',
        'Availability/plumbing; live CLI runs are not part of this evidence.',
        'plumbing-test',
      ),
    ],
    revalidate: [
      'Print flags and stream-json envelope shapes against a live login',
      'Effort enum discovery and MCP config against the installed CLI version',
    ],
  },
  {
    ...unverified,
    provider: 'workbuddy-desktop',
    binary: 'WorkBuddy AI.app (bundled CLI in --serve mode)',
    transport:
      "ACP over HTTP SSE against the installed WorkBuddy AI desktop app's host runtime " +
      '(bundled codebuddy CLI started with --serve inside the app bundle)',
    versionBoundary: unknownBoundary,
    evidence: [
      source(
        'workbuddy-desktop-runtime',
        'modelsFromWorkBuddyProductJson',
        "Model catalog parsed from the app bundle's own product.json.",
      ),
      fixture(
        'workbuddy-desktop',
        'models come from the app bundle product catalog with context from maxInputTokens',
        'Catalog plumbing from canned product catalog data.',
      ),
      fixture(
        'workbuddy-desktop',
        'reasoning ladders come from the runtime per-model data, never invented',
        'Reasoning ladder derived from runtime-reported supportedEfforts.',
      ),
      fixture(
        'workbuddy-desktop',
        'isAvailable is true with an install and disabled config blocks it',
        'Availability/plumbing; live desktop runtime turns are not part of this evidence.',
        'plumbing-test',
      ),
      fixture(
        'workbuddy-desktop',
        'the CLI bridge injects the kory MCP server config',
        'Kory MCP bridge wiring (kory__ tools) into the runtime via --mcp-config.',
      ),
    ],
    revalidate: [
      'ACP over HTTP SSE wire protocol against the installed app version',
      'Sidecar attach path (session.create) against a running desktop app',
      'Session config options (thought_level, modes) against the live runtime',
    ],
  },
  {
    ...unverified,
    provider: 'freecode-desktop',
    binary:
      'Freecode.app bundled headless runtime.mjs plus bundled OpenCode v2 engine (opencode.exe)',
    transport:
      'In-process ESM import of the desktop app\'s standalone `app/local/runtime.mjs`, ' +
      'driving the bundled OpenCode v2 engine over its local HTTP session API',
    versionBoundary: unknownBoundary,
    evidence: [
      source(
        'freecode-desktop',
        'runtime.mjs',
        'Headless runtime.mjs load and warm-engine turn polling in the adapter.',
      ),
      fixture(
        'freecode-desktop',
        'maps desktop funded models with verified flat 200k/32k limits and honest supportsReasoning=false',
        'Catalog mapping from canned funded-model entries.',
      ),
      fixture(
        'freecode-desktop',
        'streams monotonic content_delta, thinking_delta, usage_update, and complete events and cleans up session',
        'Mocked-runtime turn streaming and disposable-session cleanup.',
      ),
    ],
    revalidate: [
      'runtime.mjs exports (currentAccount, fundedModels, api) against an updated desktop app',
      'Bundled OpenCode v2 engine session/message shapes and approval modes',
      'Headless load on a dedicated port without colliding with a running app instance',
    ],
  },
  {
    ...unverified,
    provider: 'deepai-code',
    binary:
      'DeepAI Code desktop app plus its CLI shim; model catalog read from the app-owned caches/deepai.json cache',
    transport:
      'Installed DeepAI Code app / CLI shim headless with the app-owned sign-in (zero credential copying), ' +
      '37-model catalog (free 0-theos plus paid models) from caches/deepai.json',
    versionBoundary: unknownBoundary,
    evidence: [
      source(
        'deepai-code',
        'DeepAiCodeProvider',
        'Desktop-provider adapter driving the installed DeepAI Code app headless.',
      ),
      source(
        'deepai-code-runtime',
        'locateDeepAiCodeInstall',
        'Install discovery for the DeepAI Code desktop app / CLI shim.',
      ),
      fixture(
        'deepai-code',
        'readDeepAiCodeCachedModels',
        'Cached catalog parsing fixtures and provider plumbing; live release not qualified.',
      ),
    ],
    revalidate: [
      'CLI shim flags and output event shapes against the installed app version',
      'caches/deepai.json catalog shape (37 models) against an updated app',
    ],
  },
  {
    ...unverified,
    provider: 'antigravity',
    binary: 'agy',
    transport: 'stream-json input/output with transcript telemetry',
    versionBoundary: unknownBoundary,
    evidence: [
      source(
        'antigravity',
        'this agy version lacks private stream input support',
        'Fails closed when private stream input is absent.',
      ),
      fixture(
        'antigravity-stream',
        'does not leak stream protocol or malformed lines into chat',
        'Canned stream parser rejection.',
      ),
      fixture(
        'antigravity-stream',
        'keeps final turn accounting separate from exact live context evidence',
        'Usage mapping from a synthetic final record.',
      ),
    ],
    revalidate: [
      'Private stream input capability and output event shapes',
      'Transcript telemetry and final usage mapping',
    ],
  },
  {
    ...unverified,
    provider: 'cursor',
    binary: 'cursor-agent',
    transport: 'Print mode with stream-json output',
    versionBoundary: unknownBoundary,
    evidence: [
      source(
        'cursor',
        'stream-json',
        'Streaming invocation is source evidence, not a tested CLI release.',
      ),
      fixture(
        'cursor',
        'parses JSON list output',
        'Model-list parsing only; does not cover generation streaming.',
      ),
      fixture(
        'cursor',
        'records an empty catalog as a fetched result instead of probing on every read',
        'Mocked negative model-cache lifecycle.',
        'plumbing-test',
      ),
    ],
    revalidate: [
      'Print flags, private input, stream and tool events',
      'Model-list command variants and negative cache',
    ],
  },
  {
    ...unverified,
    provider: 'qoder',
    binary: 'qodercli',
    transport: 'Headless print mode with stream-json output and stdin prompt',
    versionBoundary: unknownBoundary,
    evidence: [
      source(
        'qoder-cli',
        '--output-format',
        'Headless flags and stream-json transport are vendor documentation, not a tested CLI release.',
      ),
      fixture(
        'qoder-cli',
        'maps an assistant text block to one content delta',
        'Canned stream-json fixtures; no live CLI release was exercised.',
      ),
    ],
    revalidate: [
      'Headless flags, permission mode and stream-json record shapes',
      'Model-list command support and negative cache',
    ],
  },
  {
    ...unverified,
    provider: 'hermes',
    binary: 'hermes',
    transport: 'Single-query mode with --format stream-json over stdin',
    versionBoundary: unknownBoundary,
    evidence: [
      source(
        'hermes-cli',
        '--format stream-json',
        'Documented JSONL protocol; no Hermes release was exercised locally.',
      ),
      fixture(
        'hermes-cli',
        'never fabricates reasoning: the protocol has no thinking event',
        'Canned JSONL fixtures for the documented five event types.',
      ),
    ],
    revalidate: [
      'stream-json event shapes and result envelope fields',
      'Model discovery command support',
    ],
  },
  ...(
    [
      { provider: 'kiro', binary: 'kiro-cli', transport: 'ACP v1 stdio (kiro-cli acp)' },
      { provider: 'junie', binary: 'junie', transport: 'ACP v1 stdio (junie --acp=true)' },
      {
        provider: 'factory',
        binary: 'droid',
        transport: 'ACP v1 stdio (droid exec --output-format acp-daemon)',
      },
      { provider: 'goose', binary: 'goose', transport: 'ACP v1 stdio (goose acp)' },
      { provider: 'cortexcode', binary: 'cortex', transport: 'ACP v1 stdio (cortex acp serve)' },
      { provider: 'amp', binary: 'amp-acp', transport: 'ACP v1 stdio (amp-acp)' },
      { provider: 'auggie', binary: 'auggie', transport: 'ACP v1 stdio (auggie --acp)' },
      { provider: 'autohand', binary: 'autohand', transport: 'ACP v1 stdio (autohand --acp)' },
      { provider: 'corust', binary: 'corust-agent-acp', transport: 'ACP v1 stdio (corust-agent-acp)' },
      { provider: 'crow-cli', binary: 'crow-cli', transport: 'ACP v1 stdio (crow-cli acp)' },
      { provider: 'deepagents', binary: 'deepagents-acp', transport: 'ACP v1 stdio (deepagents-acp / npx deepagents-acp)' },
      { provider: 'dimcode', binary: 'dimcode', transport: 'ACP v1 stdio (dimcode acp / npx dimcode acp)' },
      { provider: 'dirac', binary: 'dirac-cli', transport: 'ACP v1 stdio (dirac-cli --acp / npx dirac-cli --acp)' },
      { provider: 'fast-agent', binary: 'fast-agent-acp', transport: 'ACP v1 stdio (fast-agent-acp -x / uvx fast-agent-acp -x)' },
      { provider: 'harn', binary: 'harn', transport: 'ACP v1 stdio (harn serve acp)' },
      { provider: 'kimchi', binary: 'kimchi', transport: 'ACP v1 stdio (kimchi --mode acp)' },
      { provider: 'minion-code', binary: 'minion-code', transport: 'ACP v1 stdio (minion-code acp / uvx minion-code acp)' },
      { provider: 'muse-code', binary: 'muse', transport: 'ACP v1 stdio (muse acp)' },
      { provider: 'nova', binary: 'nova', transport: 'ACP v1 stdio (nova acp / npx @compass-ai/nova acp)' },
      { provider: 'pi-acp', binary: 'pi-acp', transport: 'ACP v1 stdio (pi-acp / npx pi-acp)' },
      { provider: 'poolside', binary: 'pool', transport: 'ACP v1 stdio (pool acp)' },
      { provider: 'sigit', binary: 'sigit', transport: 'ACP v1 stdio (sigit / npx @smbcloud/sigit)' },
      { provider: 'stakpak', binary: 'stakpak', transport: 'ACP v1 stdio (stakpak acp)' },
      { provider: 'vtcode', binary: 'vtcode', transport: 'ACP v1 stdio (vtcode acp)' },
    ] as const
  ).map((entry) => ({
    ...unverified,
    provider: entry.provider,
    binary: entry.binary,
    transport: entry.transport,
    versionBoundary: unknownBoundary,
    evidence: [
      source(
        'acp/builtin-cli-provider',
        'AcpClient',
        'Official ACP registry command/args over shared ACP v1 transport; live CLI release not exercised locally.',
      ),
      fixture(
        'builtin-acp-cli-provider',
        'negative-caches a missing binary and returns a clear verification error',
        'Mocked availability, negative model-cache, and missing-binary verification plumbing.',
        'plumbing-test',
      ),
    ],
    revalidate: [
      'ACP protocol v1 initialize + session/new handshake',
      'Model config option discovery and fail-closed permission veto',
    ],
  })),
  {
    ...unverified,
    provider: 'devin',
    binary: 'devin',
    transport: 'Direct ACP stdio when in-process ACP is available; print-mode --prompt-file/--export fallback',
    versionBoundary: unknownBoundary,
    evidence: [
      source('devin', '--prompt-file', 'Private file input and exported response transport.'),
      fixture(
        'devin',
        'prefers exported agent messages over CLI stdout messages',
        'Synthetic export preference and stdout fallback.',
      ),
      fixture(
        'devin-capabilities',
        'does not mistake the models command help for a catalog',
        'Canned model-list rejection.',
      ),
      fixture(
        'devin-acp',
        'streams standard ACP events and prepends instructions when native systemPrompt is not advertised',
        'Transcript-driven ACP handshake, permission, MCP, prompt and streaming contract.',
      ),
    ],
    revalidate: [
      'Live ACP prompt-turn behavior, permission routing, and MCP server lifecycle',
      'Prompt-file/export fallback flags and export schema',
      'Agent-config, permission and sandbox capabilities; model list',
    ],
  },
  {
    ...unverified,
    provider: 'omnirush',
    binary: 'omnirush',
    transport:
      'Omnirush 2.x --print engine with CLI-owned model-catalog.json; legacy 1.x JSONL RPC fallback',
    versionBoundary: unknownBoundary,
    evidence: [
      source(
        'omnirush-cli',
        'model-catalog.json',
        'Model, context-window, output-limit, image, and thinking metadata are parsed from the installed CLI-owned catalog.',
      ),
      fixture(
        'omnirush-cli',
        'uses the installed CLI table as the source of model capabilities',
        'Synthetic CLI table parsing and live metadata mapping.',
      ),
    ],
    revalidate: [
      'Current --print output and exit/error shapes',
      'CLI-owned model-catalog.json metadata and thinking-level output',
      'MCP remains disabled by current managed-engine releases; revalidate before enabling tool calls',
    ],
  },
  {
    ...unverified,
    provider: 'opencode',
    binary: 'opencode',
    transport:
      'ACP (protocolVersion 1) over stdio — `opencode acp`; authenticated live catalog via `opencode api model.list`',
    versionBoundary: unknownBoundary,
    evidence: [
      source(
        'opencode-cli',
        'model.list',
        'Catalog fetch chain: authenticated api model.list, then --standalone fallback, then the bare id list.',
      ),
      source(
        'acp/client',
        'session/set_config_option',
        'Model, effort and plan-mode negotiation are ACP-native; no config files are written.',
      ),
      source(
        'opencode-cli',
        'codeModeToolDisplay',
        'Code-mode calls, kory__* bridge calls included, are reported under their tool names.',
      ),
      fixture(
        'opencode-cli',
        'parses the model.list catalog with real context limits',
        'Synthetic catalog fixture; not an installed-CLI probe.',
      ),
      fixture(
        'opencode-acp',
        'decides permission requests fail-closed for mutating kinds',
        'Synthetic permission fixtures.',
      ),
    ],
    revalidate: [
      'ACP protocolVersion and session/update shapes against the installed CLI',
      'model.list schema (limit, variants reasoningEffort, cost tiers)',
      'session/request_permission option kinds and the plan-mode read-only posture',
    ],
  },
  {
    ...unverified,
    provider: 'freebuff',
    binary: 'freebuff',
    transport: 'OpenTUI through tmux PTY; log.jsonl evidence; mandatory Linux bubblewrap',
    versionBoundary: {
      kind: 'source-reference',
      detail:
        'Kory auto-tracks the latest Freebuff release the way the official launcher does (npm latest tag + codebuff.com download), building versioned runtime images with a recipe rev; the qualified floor is native 0.2.36 and the live probes in docs/freebuff-cli.md qualify TUI/log shapes per runtime. This diagnostic catalog does not probe an installed CLI. Fixture versions 9.8.7 and 10.0.0 are synthetic and are not support claims.',
    },
    evidence: [
      source(
        'freebuff-cli',
        '0.2.36',
        'Version-sensitive TUI/log assumptions recorded in source; minimum supported runtime version.',
      ),
      fixture(
        'freebuff-codebuff-contract',
        'discovers picker models and image capabilities from the installed-binary shape',
        'Synthetic bundled-picker bytes, not execution of an installed binary.',
      ),
      fixture(
        'freebuff-codebuff-contract',
        'fails closed when an upgraded binary no longer exposes a recognizable picker catalog',
        'Synthetic unrecognized picker rejection.',
      ),
    ],
    revalidate: [
      'Picker extraction, startup keystrokes, .agents/mcp.json loading and log.jsonl shapes',
      'Linux bubblewrap confinement, disposable checkout, tmux and bridge grants; native tools remain enabled',
    ],
  },
] as const satisfies readonly CliAdapterCompatibility[];

export type CliAdapterProviderName = (typeof CLI_ADAPTER_COMPATIBILITY)[number]['provider'];

/** Derive external-suite categorization from the inventory, not a second list. */
export const CLI_ADAPTER_PROVIDER_NAMES: readonly CliAdapterProviderName[] =
  CLI_ADAPTER_COMPATIBILITY.map((entry) => entry.provider);

/** Evidence scopes and concrete suite paths are available to offline reports. */
export const CLI_ADAPTER_COMPATIBILITY_BY_PROVIDER: ReadonlyMap<
  CliAdapterProviderName,
  CliAdapterCompatibility
> = new Map<CliAdapterProviderName, CliAdapterCompatibility>(
  CLI_ADAPTER_COMPATIBILITY.map((entry) => [entry.provider, entry]),
);

/** Exact identifiers only; unknown providers must not inherit a family claim. */
export function getCliAdapterCompatibility(provider: string): CliAdapterCompatibility | undefined {
  return CLI_ADAPTER_COMPATIBILITY.find((entry) => entry.provider === provider);
}

/**
 * Conservative qualified-version floors for CLI-backed providers.
 *
 * A floor is the oldest version Kory has actually qualified against, set at
 * or below the installed version seen when the floor was established with
 * patch headroom (installed major.minor, patch 0). Floors are re-earned on
 * upgrade: raising one requires the same live revalidation the adapters
 * already owe (see the `revalidate` lists above and AGENTS.md). A probed
 * version below the floor (or above a ceiling, when a known-bad newer range
 * exists) produces a warning only; it never fails verification or disables
 * the provider. Providers without evidence have no entry and never warn.
 */
export interface CliVersionRange {
  /** Binary looked up on PATH to probe. */
  readonly binary: string;
  /** Oldest qualified version (inclusive). */
  readonly floor?: string;
  /** Newest qualified version (inclusive); set only for a known-bad newer range. */
  readonly ceiling?: string;
}

export const CLI_VERSION_RANGES: Readonly<Partial<Record<ProviderName, CliVersionRange>>> = {
  // Installed 2.1.337 when established; floor 2.1.0 leaves patch headroom.
  claude: { binary: 'claude', floor: '2.1.0' },
  // Installed 0.174.0 when established.
  codex: { binary: 'codex', floor: '0.174.0' },
  // Installed 3000.17.27 when established.
  devin: { binary: 'devin', floor: '3000.17.0' },
  // Live-qualified against agy 1.2.16 (see AGENTS.md Antigravity contract);
  // installed 1.6.4 at establishment, floor stays at the qualified evidence.
  antigravity: { binary: 'agy', floor: '1.2.0' },
  // Installed 2026.11.13-eacade1 (date-based) when established.
  cursor: { binary: 'cursor-agent', floor: '2026.11.0' },
  // Installed v2.5.1 when established.
  opencode: { binary: 'opencode', floor: '2.5.0' },
  // Installed v0.23.3 when established.
  hermes: { binary: 'hermes', floor: '0.23.0' },
  // Installed 2.168.2 when established.
  codebuddy: { binary: 'codebuddy', floor: '2.168.0' },
  // Installed 1.2.1 when established.
  qoder: { binary: 'qodercli', floor: '1.2.0' },
};

export function getCliVersionRange(provider: string): CliVersionRange | undefined {
  return CLI_VERSION_RANGES[provider as ProviderName];
}

/**
 * Extract the leading numeric dotted version from CLI output. Tolerates a
 * leading `v`, surrounding prose, and suffixes such as
 * `2026.11.13-eacade1` (cursor-agent date-based versions): only the leading
 * dotted numeric prefix is kept. Returns null when no dotted numeric
 * version is present; single bare numbers are not treated as versions.
 */
export function parseCliVersion(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = raw.match(/\bv?(\d+(?:\.\d+)+)/i);
  return match ? match[1] : null;
}

/** Numeric segment-by-segment comparison; missing segments count as 0. */
export function compareCliVersions(a: string, b: string): number | null {
  const pa = parseCliVersion(a);
  const pb = parseCliVersion(b);
  if (pa === null || pb === null) return null;
  const sa = pa.split('.').map((n) => Number.parseInt(n, 10));
  const sb = pb.split('.').map((n) => Number.parseInt(n, 10));
  const len = Math.max(sa.length, sb.length);
  for (let i = 0; i < len; i++) {
    const diff = (sa[i] ?? 0) - (sb[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Warning text when a probed version falls outside the provider's qualified
 * range, or undefined when in range, unparseable, or unevidenced. Warning
 * only: callers must not fail verification on this.
 */
export function cliVersionWarning(
  provider: string,
  probedVersion: string | null | undefined,
): string | undefined {
  const range = getCliVersionRange(provider);
  if (!range || !probedVersion) return undefined;
  const parsed = parseCliVersion(probedVersion);
  if (parsed === null) return undefined;
  if (range.floor && (compareCliVersions(parsed, range.floor) ?? 0) < 0) {
    return `${range.binary} ${parsed} is below the oldest version Koryphaios has qualified (${range.floor}). Update the CLI when convenient; the provider stays connected.`;
  }
  if (range.ceiling && (compareCliVersions(parsed, range.ceiling) ?? 0) > 0) {
    return `${range.binary} ${parsed} is above the newest version Koryphaios has qualified (${range.ceiling}). The provider stays connected; a Koryphaios update may be needed for full compatibility.`;
  }
  return undefined;
}
