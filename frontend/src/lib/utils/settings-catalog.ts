export type SettingsTab =
  | 'project'
  | 'providers'
  | 'agent'
  | 'chat'
  | 'memory'
  | 'notes'
  | 'skills'
  | 'archived'
  | 'schedules'
  | 'appearance'
  | 'welcome'
  | 'shortcuts'
  | 'voice'
  | 'teams'
  | 'devices'
  | 'billing'
  | 'experimental'
  | 'images'
  | 'video'
  | 'mcp'
  | 'agents'
  | 'compute';

// Legacy destinations remain valid deep links but are not sidebar entries.
export type SettingsPrimaryTab = Exclude<SettingsTab, 'agents' | 'compute'>;
export type DeviceSettingsView = 'linked' | 'compute';
export type ProviderSettingsView = 'catalog' | 'acp';
export function settingsDestination(tab: SettingsTab): {
  tab: SettingsPrimaryTab;
  deviceView?: DeviceSettingsView;
  providerView?: ProviderSettingsView;
} {
  if (tab === 'compute') return { tab: 'devices', deviceView: 'compute' };
  if (tab === 'agents') return { tab: 'providers', providerView: 'acp' };
  if (tab === 'devices') return { tab, deviceView: 'linked' };
  if (tab === 'providers') return { tab, providerView: 'catalog' };
  return { tab };
}

export function settingsSearchDestination(tab: SettingsPrimaryTab, query: string): SettingsTab {
  const text = query.trim().toLowerCase();
  if (
    tab === 'devices' &&
    /\b(?:compute|nodes?|cpu|ram|machines?|kvm|vm|cgroup|execution targets?|windows|linux|cachyos|debian|lan|mdns)\b/.test(
      text,
    )
  )
    return 'compute';
  if (
    tab === 'providers' &&
    /(?:acp|agent client protocol|registry|custom agent|installed agent|cli agent)/.test(text)
  )
    return 'agents';
  return tab;
}

export type SettingsGroup =
  'Intelligence' | 'Workspace' | 'Knowledge' | 'Experience' | 'Operations';

export interface SettingsCatalogEntry {
  id: SettingsPrimaryTab;
  label: string;
  description: string;
  scope: 'This device' | 'This app' | 'Current project' | 'Current hosted session' | 'Current chat';
  group: SettingsGroup;
  keywords: string[];
}

/** Stable, intentionally small Settings information architecture.
 *
 * Task-specific controls remain next to the task that they affect. This
 * catalog contains durable or infrequently changed preferences and truthful
 * capability/status panes only. Ordering is a product contract: search never
 * reorders entries, so muscle memory remains useful as the catalog grows.
 */
export const SETTINGS_CATALOG: readonly SettingsCatalogEntry[] = [
  {
    id: 'providers',
    label: 'Providers & models',
    description:
      'Accounts, API endpoints, CLI integrations, ACP agents, model access and fallback order.',
    scope: 'This app',
    group: 'Intelligence',
    keywords: [
      'ai',
      'model',
      'account',
      'authentication',
      'api key',
      'cli',
      'fallback',
      'acp',
      'agent client protocol',
      'cli agent',
      'registry',
      'installed agents',
      'custom agent',
    ],
  },
  {
    id: 'agent',
    label: 'Agent behavior',
    description:
      'Approvals, sandbox, sub-agents, worktrees, Critic, messaging, context, and research.',
    scope: 'Current project',
    group: 'Intelligence',
    keywords: [
      'permission',
      'approval',
      'yolo',
      'guarded',
      'autonomy',
      'critic',
      'planning',
      'skills',
      'sandbox',
      'tools',
      'sub-agent',
      'worker',
      'completion reminders',
      'coordinator',
      'sub-agent notifications',
      'results per reminder',
      'worktree',
      'computer use',
      'shell',
      'bash',
      'allowlist',
      'blocklist',
      'messaging',
      'other chats',
      'routing',
      'manager notes',
      'goal',
      'intent interview',
      'compaction',
      'prompt cache',
      'context',
      'memory',
      'reasoning',
      'web search',
      'research',
    ],
  },
  {
    id: 'project',
    label: 'Names & icons',
    description: 'Customize the names and icons of projects, workspaces and machines.',
    scope: 'This app',
    group: 'Workspace',
    keywords: [
      'project identity',
      'current project',
      'workspace',
      'machine',
      'desktop',
      'icon',
      'emoji',
      'monogram',
      'identity',
      'avatar',
      'name',
      'logo',
    ],
  },
  {
    id: 'devices',
    label: 'Devices',
    description:
      'Manage linked computers and phones, or pair compute nodes for extra CPU, RAM and execution targets.',
    scope: 'This app',
    group: 'Workspace',
    keywords: [
      'link device',
      'linked devices',
      'mobile',
      'phone',
      'qr',
      'remote',
      'desktop',
      'computer',
      'pair',
      'compute nodes',
      'machine',
      'vm',
      'kvm',
      'cgroup',
      'os',
      'target',
      'windows',
      'linux',
      'cachyos',
      'debian',
      'lan',
      'mdns',
    ],
  },
  {
    id: 'archived',
    label: 'Archived chats',
    description: 'Restore, rename, or permanently delete chats removed from the sidebar.',
    scope: 'This app',
    group: 'Workspace',
    keywords: [
      'archive',
      'archived',
      'chat history',
      'conversation',
      'restore',
      'recover',
      'rename',
      'delete',
    ],
  },
  {
    id: 'schedules',
    label: 'Scheduled tasks',
    description: 'Recurring and one-time runs that chats in this project scheduled.',
    scope: 'Current project',
    group: 'Workspace',
    keywords: [
      'schedule',
      'monitor',
      'cron',
      'recurring',
      'interval',
      'daily',
      'weekdays',
      'timer',
    ],
  },
  {
    id: 'mcp',
    label: 'MCP servers',
    description: 'Pluggable Model Context Protocol tool servers and connection status.',
    scope: 'This app',
    group: 'Workspace',
    keywords: ['mcp', 'tools', 'model context protocol', 'external', 'plugin', 'stdio', 'sse'],
  },
  {
    id: 'teams',
    label: 'Team access',
    description: 'Hosted-session paths, invitations, access profiles, and join policy.',
    scope: 'Current hosted session',
    group: 'Workspace',
    keywords: ['collaboration', 'guest', 'invite', 'relay', 'access', 'share'],
  },
  {
    id: 'notes',
    label: 'Notes',
    description:
      'Project documents, research, and saved findings. Organize and reference knowledge.',
    scope: 'Current project',
    group: 'Knowledge',
    keywords: ['essay', 'knowledge', 'wikilink', 'graph', 'budget', 'agent permissions'],
  },
  {
    id: 'memory',
    label: 'Memory',
    description:
      'Facts and preferences carried between conversations, with explicit memory scopes.',
    scope: 'Current project',
    group: 'Knowledge',
    keywords: ['context', 'remember', 'rules', 'token budget', 'universal', 'session', 'workspace'],
  },
  {
    id: 'skills',
    label: 'Skills',
    description:
      'Personal and project playbooks: write, test, and activate reusable agent instructions.',
    scope: 'Current project',
    group: 'Knowledge',
    keywords: ['skill', 'playbook', 'instructions', 'editor', 'routing', 'draft', 'personal'],
  },
  {
    id: 'chat',
    label: 'Defaults',
    description: 'Project defaults for Critic and Agent Mode, plus the current chat’s send preference.',
    scope: 'Current project',
    group: 'Experience',
    keywords: ['send', 'steer', 'queue', 'interrupt', 'composer', 'chat', 'critic', 'agent mode', 'defaults'],
  },
  {
    id: 'appearance',
    label: 'Appearance',
    description: 'Theme, accent color, and interface typography.',
    scope: 'This device',
    group: 'Experience',
    keywords: ['theme', 'color', 'font', 'contrast', 'dark', 'light'],
  },
  {
    id: 'welcome',
    label: 'Home screen',
    description: 'Starting suggestions and the first-launch walkthrough.',
    scope: 'This device',
    group: 'Experience',
    keywords: ['welcome', 'home', 'suggestions', 'walkthrough', 'onboarding', 'tour', 'empty feed'],
  },
  {
    id: 'shortcuts',
    label: 'Keyboard shortcuts',
    description: 'Global keyboard bindings and their recommended defaults.',
    scope: 'This device',
    group: 'Experience',
    keywords: ['keys', 'binding', 'command', 'hotkey', 'focus'],
  },
  {
    id: 'voice',
    label: 'Voice',
    description: 'Detected speech output and explicit unavailable speech capabilities.',
    scope: 'This device',
    group: 'Experience',
    keywords: ['speech', 'tts', 'dictation', 'microphone', 'audio', 'preview'],
  },
  {
    id: 'billing',
    label: 'Usage & billing',
    description: 'Recorded metered usage and balances reported by connected providers.',
    scope: 'This app',
    group: 'Operations',
    keywords: [
      'cost',
      'spend',
      'credits',
      'quota',
      'subscription',
      'tokens',
      'billing controls',
      'include provider',
      'balance probe',
      'api equivalent',
    ],
  },
  {
    id: 'experimental',
    label: 'Safety limits',
    description: 'Runtime-enforced spend limits and recovery for paused sessions.',
    scope: 'This app',
    group: 'Operations',
    keywords: ['advanced', 'budget', 'cap', 'pause', 'block', 'recovery', 'limit'],
  },
  {
    id: 'images',
    label: 'Image capabilities',
    description: 'Truthful status for image inspection, generation, and editing.',
    scope: 'This app',
    group: 'Operations',
    keywords: ['image', 'vision', 'generation', 'editing', 'capability'],
  },
  {
    id: 'video',
    label: 'Video capabilities',
    description: 'Generate clips through Luma, Kling AI, Prodia, or Replicate.',
    scope: 'This app',
    group: 'Operations',
    keywords: [
      'video',
      'clip',
      'generation',
      'luma',
      'kling',
      'prodia',
      'replicate',
      'aspect ratio',
      'duration',
    ],
  },
] as const;

export const SETTINGS_GROUPS: readonly SettingsGroup[] = [
  'Intelligence',
  'Workspace',
  'Knowledge',
  'Experience',
  'Operations',
];

export function filterSettingsCatalog(
  entries: readonly SettingsCatalogEntry[],
  query: string,
): SettingsCatalogEntry[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return [...entries];
  return entries.filter((entry) =>
    [entry.label, entry.description, entry.scope, entry.group, ...entry.keywords]
      .join(' ')
      .toLocaleLowerCase()
      .includes(normalized),
  );
}

export function isSettingsTab(value: unknown): value is SettingsTab {
  return (
    value === 'agents' ||
    value === 'compute' ||
    (typeof value === 'string' && SETTINGS_CATALOG.some((entry) => entry.id === value))
  );
}

export function resolveSettingsTab(
  requested: unknown,
  persisted: unknown,
  fallback: SettingsTab = 'providers',
): SettingsTab {
  if (isSettingsTab(requested)) return requested;
  if (isSettingsTab(persisted)) return persisted;
  return fallback;
}
