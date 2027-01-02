export type WelcomePanelId = 'suggestions';

export interface WelcomeSuggestionCard {
  label: string;
  icon: 'sparkles' | 'paintbrush' | 'git-branch' | 'bug' | 'zap' | 'bot' | 'terminal' | 'layers';
  /** Locally imported, resized image; the built-in icon remains the fallback. */
  iconSource?: string;
  prompt: string;
  provider?: string;
  model?: string;
  reasoning?: string;
  permission?: string;
  skills: string[];
  enabled: boolean;
}

export function isWelcomeIconSource(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 350_000 &&
    /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
  );
}

export interface WelcomeBackground {
  source: string;
  fit: 'cover' | 'contain' | 'fill';
  position: string;
  opacity: number;
}

export interface WelcomePreferences {
  enabled: Record<WelcomePanelId, boolean>;
  homeTitle: string;
  homeSubtitle: string;
  suggestionPrompts: Record<string, string>;
  suggestionCards: Record<string, WelcomeSuggestionCard>;
  background?: WelcomeBackground;
}

export interface DesktopShortcut {
  id: string;
  keys: string[];
  action: string;
  description?: string;
}

export interface BillingDisplayPreferences {
  excludedProviders: string[];
  showSubscriptionApiEquivalent: boolean;
  viewMode: 'cost' | 'tokens' | 'limits';
}

// Also accepts the legacy browser cache, which omitted viewMode.
export function normalizeBillingDisplay(value: unknown): BillingDisplayPreferences {
  const record = (value ?? {}) as Partial<BillingDisplayPreferences>;
  const providers = Array.isArray(record.excludedProviders) ? record.excludedProviders : [];
  return {
    excludedProviders: [
      ...new Set(
        providers
          .filter((id) => typeof id === 'string' && /^[a-z0-9][a-z0-9_.:-]{0,95}$/i.test(id))
          .map((id) => id.toLowerCase()),
      ),
    ].sort(),
    showSubscriptionApiEquivalent: record.showSubscriptionApiEquivalent === true,
    viewMode:
      record.viewMode === 'tokens' || record.viewMode === 'limits' ? record.viewMode : 'cost',
  };
}

export interface DesktopUiSettings {
  billing?: BillingDisplayPreferences;
  customization?: DesktopCustomizationState;
  welcome: WelcomePreferences;
  shortcuts: DesktopShortcut[];
  onboardingReplayRevision: number;
  updatedAt?: number;
}

export const DEFAULT_WELCOME_PREFERENCES: WelcomePreferences = {
  enabled: { suggestions: true },
  homeTitle: 'Start with your project',
  homeSubtitle: 'Choose a starting point, or write a task below.',
  suggestionPrompts: {
    'map-codebase':
      'Inspect this project and summarize the architecture, key entry points, and the highest-leverage next steps.',
    'critique-ui':
      'Critique the current UI in this project, identify the weakest hierarchy and spacing choices, and recommend the most important visual fixes.',
    'review-changes':
      'Review the current uncommitted changes in this project and identify the most likely bugs, regressions, or missing tests.',
    'debug-regression':
      'Help me trace a bug in this project. Start by asking for the failing behavior or error, then narrow the likely root cause.',
  },
  suggestionCards: {
    'map-codebase': {
      label: 'Map the codebase',
      icon: 'zap',
      prompt:
        'Inspect this project and summarize the architecture, key entry points, and the highest-leverage next steps.',
      skills: [],
      enabled: true,
    },
    'critique-ui': {
      label: 'Critique the UI',
      icon: 'paintbrush',
      prompt:
        'Critique the current UI in this project, identify the weakest hierarchy and spacing choices, and recommend the most important visual fixes.',
      skills: [],
      enabled: true,
    },
    'review-changes': {
      label: 'Review recent changes',
      icon: 'git-branch',
      prompt:
        'Review the current uncommitted changes in this project and identify the most likely bugs, regressions, or missing tests.',
      skills: [],
      enabled: true,
    },
    'debug-regression': {
      label: 'Debug a regression',
      icon: 'bug',
      prompt:
        'Help me trace a bug in this project. Start by asking for the failing behavior or error, then narrow the likely root cause.',
      skills: [],
      enabled: true,
    },
  },
};

export const DEFAULT_DESKTOP_SHORTCUTS: DesktopShortcut[] = [
  { id: 'send', keys: ['Mod', 'Enter'], action: 'Send message', description: 'Submit task' },
  { id: 'settings', keys: ['Mod', ','], action: 'Open settings', description: 'Preferences' },
  { id: 'new_session', keys: ['Mod', 'N'], action: 'New session', description: 'Clear' },
  {
    id: 'focus_input',
    keys: ['Mod', 'Shift', 'K'],
    action: 'Focus input',
    description: 'Jump',
  },
  {
    id: 'toggle_palette',
    keys: ['Mod', 'K'],
    action: 'Command palette',
    description: 'Open palette',
  },
  {
    id: 'toggle_zen_mode',
    keys: ['Mod', 'Shift', 'Z'],
    action: 'Toggle Zen mode',
    description: 'Focus',
  },
  {
    id: 'voice_mode',
    // Portable fallback for Windows and Linux. macOS uses Fn instead; its
    // desktop shell relays the key edges that AppKit keeps out of the webview.
    keys: ['Ctrl', ' '],
    action: 'Voice mode',
    description: 'Hold to talk, release to transcribe',
  },
  {
    id: 'voice_conductor',
    keys: ['Mod', 'Shift', ' '],
    action: 'Voice conductor',
    description: 'Hold to speak a command (stop, status, new chat…)',
  },
  {
    id: 'toggle_terminal',
    keys: ['Mod', 'J'],
    action: 'Toggle terminal',
    description: 'Show or hide the terminal panel',
  },
  { id: 'close', keys: ['Esc'], action: 'Close dialogs', description: 'Back' },
  {
    id: 'archive_session',
    keys: ['Mod', 'Shift', 'A'],
    action: 'Archive chat',
    description: 'Archive the selected chat',
  },
  // Mod+1..9 jump to the nth most recent chat in the project most on screen
  // in the sidebar. Handled by the sidebar itself; these rows exist so the
  // bindings are visible, persisted, and labelled by the platform formatter.
  ...Array.from({ length: 9 }, (_, index) => {
    const digit = index + 1;
    return {
      id: `jump_to_chat_${digit}`,
      keys: ['Mod', String(digit)],
      action: `Jump to chat ${digit}`,
      description: `Open the ${digit === 1 ? 'most recent' : `${digit}th most recent`} chat in the project on screen`,
    };
  }),
];

export function cloneDefaultWelcomePreferences(): WelcomePreferences {
  return {
    enabled: { ...DEFAULT_WELCOME_PREFERENCES.enabled },
    homeTitle: DEFAULT_WELCOME_PREFERENCES.homeTitle,
    homeSubtitle: DEFAULT_WELCOME_PREFERENCES.homeSubtitle,
    suggestionPrompts: { ...DEFAULT_WELCOME_PREFERENCES.suggestionPrompts },
    suggestionCards: JSON.parse(JSON.stringify(DEFAULT_WELCOME_PREFERENCES.suggestionCards)),
  };
}

export function cloneDefaultDesktopShortcuts(): DesktopShortcut[] {
  return DEFAULT_DESKTOP_SHORTCUTS.map((shortcut) => ({
    ...shortcut,
    keys: [...shortcut.keys],
  }));
}

export function defaultDesktopUiSettings(): DesktopUiSettings {
  return {
    welcome: cloneDefaultWelcomePreferences(),
    shortcuts: cloneDefaultDesktopShortcuts(),
    onboardingReplayRevision: 0,
  };
}

// Device-wide presentation overrides. These never change an agent's authority,
// the selected provider, or what a click on an existing control does.
export const DESKTOP_SETTINGS_TARGETS = [
  'project',
  'providers',
  'agent',
  'chat',
  'memory',
  'notes',
  'skills',
  'archived',
  'schedules',
  'appearance',
  'welcome',
  'shortcuts',
  'voice',
  'teams',
  'devices',
  'billing',
  'experimental',
  'images',
  'video',
  'mcp',
  'agents',
  'compute',
] as const;

export type DesktopButton = {
  label: string;
  glyph?: string;
  variant?: 'subtle' | 'solid' | 'outline';
  color?: string;
  radius?: number;
} & (
  | { action: 'insert'; text: string }
  | { action: 'settings'; section: (typeof DESKTOP_SETTINGS_TARGETS)[number] }
  | { action: 'workflows' | 'models' | 'focus' }
);

export type DesktopBackground = {
  opacity?: number;
  speed?: number;
} & (
  | { kind: 'aquarium' | 'stars' | 'glyphs'; color?: string; glyphs?: string[]; count?: number }
  | { kind: 'aurora' | 'orbital' | 'tidal'; color?: string }
  | { kind: 'video'; historyId: string }
);

export interface DesktopCustomization {
  accent?: string;
  composer?: {
    tint?: string;
    sendColor?: string;
    sendRadius?: number;
    border?: string;
    radius?: number;
    fontSize?: number;
    font?: 'mono' | 'interface';
    padding?: number;
    placeholder?: string;
  };
  providerIcons?: { provider: string; glyph: string; color?: string }[];
  buttons?: DesktopButton[];
  background?: DesktopBackground;
  home?: { title?: string; subtitle?: string; suggestions?: boolean };
}

export interface DesktopCustomizationState {
  revision: number;
  current: DesktopCustomization;
  previous?: DesktopCustomization;
}
