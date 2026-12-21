// Agent registry (ACP) client contract and pure presentation helpers.
//
// Mirrors `GET /api/agents/registry`, `POST /api/agents/custom`,
// `DELETE /api/agents/custom/:id` and `POST /api/agents/:id/probe`
// (backend/src/routes/v1/agents.ts, docs/agent-registry.md). The backend owns
// validation; the checks here only give the form an early, matching message so
// a user is not sent to the server for an obviously refused value.

export type AgentListingSource = 'custom' | 'autodetect' | 'registry';
export type AgentListingStatus =
  'ready' | 'needs-probe' | 'probe-failed' | 'available' | 'not-added' | 'added';
export type AgentPermissionProfile = 'bridge-only' | 'read-only';
export type AgentCwdPolicy = 'workspace' | 'private';

export interface AgentProbeSummary {
  ok: boolean;
  checkedAt: number;
  durationMs: number;
  models: string[];
  protocolVersion?: number;
  agentName?: string;
  agentVersion?: string;
  error?: string;
}

export interface AgentRegistryInstall {
  kind: 'npx' | 'uvx' | 'binary' | 'unknown';
  command?: string;
  args?: string[];
  instructions: string;
}

export interface AgentListing {
  id: string;
  name: string;
  source: AgentListingSource;
  status: AgentListingStatus;
  providerName?: string;
  description?: string;
  version?: string;
  website?: string;
  repository?: string;
  license?: string;
  icon?: string;
  /** The registry icon inlined by the backend as an SVG data URI. */
  iconData?: string;
  /** Set when Kory already supports this registry agent as a provider. */
  builtinProvider?: string;
  command?: string;
  args?: string[];
  envNames?: string[];
  cwdPolicy?: AgentCwdPolicy;
  permissionProfile?: AgentPermissionProfile;
  registryId?: string;
  install?: AgentRegistryInstall;
  binaryPath?: string;
  argsVerified?: boolean;
  probe?: AgentProbeSummary;
}

export interface AgentRegistryMeta {
  ok: boolean;
  url: string;
  fetchedAt: number;
  source: string;
  error?: string;
}

/** An agent CLI Kory drives as a built-in provider. */
export interface BuiltinAgentTool {
  provider: string;
  name: string;
  installed: boolean;
  binaryPath?: string;
  registryIds: string[];
  /** Reachable through an API key even when the CLI binary is not installed. */
  apiProvider?: boolean;
}

export interface AgentRegistryListing {
  registry: AgentRegistryMeta;
  agents: AgentListing[];
  builtins?: BuiltinAgentTool[];
}

export interface CustomAgentInput {
  label: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwdPolicy?: AgentCwdPolicy;
  permissionProfile?: AgentPermissionProfile;
  registryId?: string;
  id?: string;
  probe?: boolean;
}

export interface CustomAgentResult {
  id: string;
  providerName: string;
  status: AgentListingStatus;
  probe?: AgentProbeSummary;
}

export interface AgentRegistryPartition {
  custom: AgentListing[];
  installed: AgentListing[];
  registry: AgentListing[];
}

export const ACP_PROVIDER_PREFIX = 'acp:';

/** Brand colors for registry agents whose SVGs paint with `currentColor`.
 *  Every color is a saturated mid-tone so icon tiles stay legible on both
 *  light and dark surfaces (never near-white or near-black). */
const AGENT_BRAND_COLORS: Readonly<Record<string, string>> = {
  'agoragentic-acp': '#8b5cf6',
  'amp-acp': '#f97316',
  'antigravity-acp': '#4285f4',
  auggie: '#0ea5a4',
  autohand: '#16a34a',
  bob: '#0f62fe',
  'claude-acp': '#d97757',
  cline: '#00a8e8',
  'codebuddy-code': '#7c5cff',
  'codex-acp': '#5b7cfa',
  'cortex-code': '#29b5e8',
  'corust-agent': '#f97316',
  'crow-cli': '#e11d48',
  cursor: '#5b6cf9',
  deepagents: '#10b981',
  devin: '#0284c7',
  dimcode: '#a855f7',
  dirac: '#0891b2',
  'factory-droid': '#ff5a1f',
  'fast-agent': '#ca8a04',
  gemini: '#4285f4',
  'github-copilot-cli': '#8957e5',
  'gitlab-duo': '#fc6d26',
  'glm-acp-agent': '#4f6bed',
  goose: '#d97706',
  'grok-build': '#5b7399',
  harn: '#0d9488',
  junie: '#16a34a',
  kilo: '#f97316',
  kimchi: '#ef4444',
  kimi: '#0284c7',
  'kimi-code': '#0284c7',
  kiro: '#7c3aed',
  'minimax-code': '#f43f5e',
  'minion-code': '#ca8a04',
  'mistral-vibe': '#fa520f',
  'muse-code': '#0081fb',
  nova: '#3b82f6',
  opencode: '#0d9488',
  'opencode-v2': '#0d9488',
  'pi-acp': '#ec4899',
  poolside: '#6366f1',
  qoder: '#2563eb',
  'qwen-code': '#615ced',
  sigit: '#16a34a',
  stakpak: '#f97316',
  vtcode: '#0284c7',
  // Provider names used by PATH candidates and built-in entries.
  claude: '#d97757',
  codex: '#5b7cfa',
  antigravity: '#4285f4',
  codebuddy: '#7c5cff',
  grok: '#5b7399',
  kimicode: '#0284c7',
  hermes: '#d97706',
  freebuff: '#16a34a',
  omnirush: '#8b5cf6',
  factory: '#ff5a1f',
  cortexcode: '#29b5e8',
  amp: '#f97316',
  aistudio: '#4285f4',
  copilot: '#8957e5',
  gitlab: '#fc6d26',
  kilocode: '#f97316',
  minimax: '#f43f5e',
  mistral: '#fa520f',
  qwen: '#615ced',
  zai: '#4f6bed',
};

function fallbackAgentHue(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return hash % 360;
}

/** A stable accent color for an agent icon. Semantically distinct agents get
 *  distinct colors even when the registry publishes a monochrome SVG. */
export function agentIconColor(agent: {
  id?: string;
  name?: string;
  registryId?: string;
  builtinProvider?: string;
}): string {
  const candidates = [agent.registryId, agent.id, agent.builtinProvider, agent.name]
    .filter((value): value is string => Boolean(value))
    .map((value) => value.toLowerCase());
  for (const key of candidates) {
    const mapped = AGENT_BRAND_COLORS[key];
    if (mapped) return mapped;
  }
  const seed = candidates[0] ?? 'agent';
  return `hsl(${fallbackAgentHue(seed)} 68% 48%)`;
}

/** Display name for an `acp:<id>` provider: the user's own label when the
 *  listing is loaded, otherwise the id marked as an agent. */
export function acpAgentLabel(providerName: string, agents: readonly AgentListing[] = []): string {
  const id = providerName.startsWith(ACP_PROVIDER_PREFIX)
    ? providerName.slice(ACP_PROVIDER_PREFIX.length)
    : providerName;
  const known = agents.find(
    (agent) => agent.source === 'custom' && agent.providerName === providerName,
  );
  return known?.name ?? `${id} (agent)`;
}

/** Split the merged listing into the three settings tabs, preserving order. */
export function partitionAgentListing(agents: readonly AgentListing[]): AgentRegistryPartition {
  const partition: AgentRegistryPartition = { custom: [], installed: [], registry: [] };
  for (const agent of agents) {
    if (agent.source === 'custom') partition.custom.push(agent);
    else if (agent.source === 'autodetect') partition.installed.push(agent);
    else if (agent.source === 'registry') partition.registry.push(agent);
  }
  return partition;
}

export type StatusTone = 'success' | 'warning' | 'error' | 'muted' | 'accent';

export interface BuiltinProviderState {
  name: string;
  enabled: boolean;
  authenticated: boolean;
  adapterAvailable?: boolean;
}

/** Where a built-in tool stands, joining PATH presence with provider status. */
export function builtinStatusBadge(
  tool: BuiltinAgentTool | undefined,
  provider: BuiltinProviderState | undefined,
): { label: string; tone: StatusTone } {
  if (provider?.enabled && (provider.adapterAvailable ?? provider.authenticated))
    return { label: 'Connected', tone: 'success' };
  if (tool?.apiProvider) return { label: 'Not connected', tone: 'muted' };
  if (!tool?.installed) return { label: 'Not installed', tone: 'muted' };
  return { label: 'Installed, not connected', tone: 'warning' };
}

/** Case-insensitive match of every search word against the given fields. */
export function matchesAgentSearch(query: string, ...fields: Array<string | undefined>): boolean {
  const haystack = fields.filter(Boolean).join(' ').toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word));
}

export interface RegistrySection {
  key: 'added' | 'builtin' | 'available';
  title: string;
  agents: AgentListing[];
}

/** Registry entries grouped by what the user can do with them, each A to Z.
 *  Empty sections are dropped. */
export function groupRegistryAgents(agents: readonly AgentListing[]): RegistrySection[] {
  const sorted = [...agents].sort((a, b) => a.name.localeCompare(b.name));
  const sections: RegistrySection[] = [
    { key: 'added', title: 'Added by you', agents: sorted.filter((a) => a.status === 'added') },
    {
      key: 'builtin',
      title: 'Already built into Kory',
      agents: sorted.filter((a) => a.status !== 'added' && a.builtinProvider),
    },
    {
      key: 'available',
      title: 'Available to add',
      agents: sorted.filter((a) => a.status !== 'added' && !a.builtinProvider),
    },
  ];
  return sections.filter((section) => section.agents.length > 0);
}

export function agentStatusBadge(status: AgentListingStatus): { label: string; tone: StatusTone } {
  switch (status) {
    case 'ready':
      return { label: 'Ready', tone: 'success' };
    case 'needs-probe':
      return { label: 'Needs probe', tone: 'warning' };
    case 'probe-failed':
      return { label: 'Probe failed', tone: 'error' };
    case 'available':
      return { label: 'Found on PATH', tone: 'accent' };
    case 'added':
      return { label: 'Added', tone: 'success' };
    case 'not-added':
    default:
      return { label: 'Not added', tone: 'muted' };
  }
}

/** One-line probe verdict: what the probe proved, or why it failed. */
export function describeProbe(probe: AgentProbeSummary | undefined): string {
  if (!probe) return 'Not probed yet';
  if (!probe.ok)
    return `Failed: ${probe.error?.trim() || 'the agent did not complete the handshake'}`;
  const who = [probe.agentName, probe.agentVersion].filter(Boolean).join(' ');
  const models =
    probe.models.length === 0
      ? 'agent default model'
      : `${probe.models.length} model${probe.models.length === 1 ? '' : 's'}`;
  const protocol = probe.protocolVersion !== undefined ? `ACP v${probe.protocolVersion}` : 'ACP';
  return [`Passed`, protocol, who, models].filter(Boolean).join(' · ');
}

/** The exact command line, quoted only where a shell would need it. Shown for
 *  the user to copy; Kory never runs it on its own. */
export function formatCommandLine(
  command: string | undefined,
  args: readonly string[] = [],
): string {
  if (!command) return '';
  return [command, ...args]
    .map((part) =>
      /^[A-Za-z0-9_@%+=:,./-]+$/.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`,
    )
    .join(' ');
}

const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,127}$/;
const REFUSED_ENV_EXACT = new Set([
  'PATH',
  'NODE_OPTIONS',
  'ELECTRON_RUN_AS_NODE',
  'BASH_ENV',
  'ENV',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'RUBYOPT',
  'PERL5OPT',
]);
const REFUSED_ENV_PREFIXES = ['LD_', 'DYLD_', 'BUN_', 'NODE_'];
export const MAX_AGENT_ARGS = 32;
export const MAX_AGENT_ENV = 32;

export function isRefusedAgentEnvName(name: string): boolean {
  return (
    REFUSED_ENV_EXACT.has(name) || REFUSED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

export interface EnvDraftRow {
  name: string;
  value: string;
}

export interface CustomAgentDraft {
  label: string;
  command: string;
  args: string[];
  env: EnvDraftRow[];
  permissionProfile: AgentPermissionProfile;
  cwdPolicy: AgentCwdPolicy;
  registryId?: string;
}

export function emptyCustomAgentDraft(): CustomAgentDraft {
  return {
    label: '',
    command: '',
    args: [],
    env: [],
    permissionProfile: 'bridge-only',
    cwdPolicy: 'workspace',
  };
}

/** Prefill the custom form from a PATH or registry suggestion. The user still
 *  reviews it and confirms with Add; nothing is run from a suggestion. */
export function draftFromListing(agent: AgentListing): CustomAgentDraft {
  return {
    ...emptyCustomAgentDraft(),
    label: agent.name,
    command: agent.command ?? '',
    args: [...(agent.args ?? [])],
    ...(agent.source === 'registry' ? { registryId: agent.registryId ?? agent.id } : {}),
  };
}

/** Returns the first problem with a draft, or null when it can be sent. */
export function validateCustomAgentDraft(draft: CustomAgentDraft): string | null {
  const label = draft.label.trim();
  if (!label) return 'Give the agent a name.';
  if (label.length > 80) return 'The name must be 80 characters or fewer.';
  const command = draft.command.trim();
  if (!command) return 'Enter the command that starts the agent.';
  if (/[\\/]/.test(command) && !isAbsoluteCommandPath(command)) {
    return 'A command with a path must use an absolute path.';
  }
  if (draft.args.length > MAX_AGENT_ARGS) return `Up to ${MAX_AGENT_ARGS} arguments are allowed.`;
  const rows = draft.env.filter((row) => row.name.trim() || row.value);
  if (rows.length > MAX_AGENT_ENV)
    return `Up to ${MAX_AGENT_ENV} environment variables are allowed.`;
  const seen = new Set<string>();
  for (const row of rows) {
    const name = row.name.trim();
    if (!ENV_NAME_RE.test(name))
      return `Environment variable "${name || '(empty)'}" must be UPPER_SNAKE_CASE.`;
    if (isRefusedAgentEnvName(name)) {
      return `${name} cannot be set for an agent (it changes how code is loaded).`;
    }
    if (seen.has(name)) return `${name} is listed twice.`;
    seen.add(name);
  }
  return null;
}

function isAbsoluteCommandPath(command: string): boolean {
  // POSIX absolute, Windows drive-absolute, or UNC. Mirrors node:path isAbsolute
  // for the shapes a user can type; the server re-checks with the real one.
  return command.startsWith('/') || /^[A-Za-z]:[\\/]/.test(command) || command.startsWith('\\\\');
}

/** Request body for POST /api/agents/custom. Empty env values are dropped. */
export function customAgentRequestBody(draft: CustomAgentDraft, probe: boolean): CustomAgentInput {
  const env: Record<string, string> = {};
  for (const row of draft.env) {
    const name = row.name.trim();
    if (name && row.value) env[name] = row.value;
  }
  return {
    label: draft.label.trim(),
    command: draft.command.trim(),
    args: [...draft.args],
    ...(Object.keys(env).length ? { env } : {}),
    permissionProfile: draft.permissionProfile,
    cwdPolicy: draft.cwdPolicy,
    ...(draft.registryId ? { registryId: draft.registryId } : {}),
    probe,
  };
}

/** Split a pasted argument string into chips. Respects simple quotes so a user
 *  can paste `--flag "two words"`. */
export function splitArgs(text: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of text.matchAll(re)) {
    out.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return out.filter((part) => part.length > 0);
}
