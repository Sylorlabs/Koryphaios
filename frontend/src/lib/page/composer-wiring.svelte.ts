import { sessionStore } from '$lib/stores/sessions.svelte';
import { authStore } from '$lib/stores/auth.svelte';
import { isDemoMode } from '$lib/demo.svelte';
import { apiFetch } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import {
  nativeCommandsStore,
  providerFromModel,
  NATIVE_CLI_PROVIDERS,
  type NativeSlashCommand,
} from '$lib/stores/native-commands.svelte';

/** Kory's built-in slash commands, always present in the composer picker. */
export const composerSlashCommands = [
  { command: 'new', label: 'New Session', description: 'Create a fresh session.' },
  {
    command: 'resume',
    label: 'Resume Previous Chat',
    description: 'Resume the most recent earlier chat for this project.',
  },
  {
    command: 'compact',
    label: 'Compact Session',
    description: 'Summarize and compact the current session.',
  },
  {
    command: 'rewind',
    label: 'Time Travel',
    description: 'Inspect and restore recorded states from this session.',
  },
  { command: 'clear', label: 'Clear Feed', description: 'Clear the current visible feed.' },
  { command: 'settings', label: 'Open Settings', description: 'Open the settings drawer.' },
  {
    command: 'computer-use',
    label: 'Computer Use',
    description: 'Open computer-use permissions, app grants, and platform status.',
  },
  {
    command: 'computer-use status',
    label: 'Computer Use Status',
    description: 'Check native computer-use availability without discovering apps.',
  },
  { command: 'theme', label: 'Theme Picker', description: 'Open theme selection.' },
  { command: 'sidebar', label: 'Toggle Sidebar', description: 'Show or hide the sidebar.' },
  { command: 'zen', label: 'Toggle Zen', description: 'Enter or exit zen mode.' },
  { command: 'goal', label: 'Goal Mode', description: 'Open durable goals and their progress.' },
  {
    command: 'checklist',
    label: 'Checklists',
    description: 'Toggle this chat’s checklist panel; add a title to start a new list.',
  },
  {
    command: 'workflow',
    label: 'Workflows',
    description: 'Attach a host-owned workflow to the current task.',
  },
  {
    command: 'activity',
    label: 'Toggle Activity',
    description: 'Show or hide recent work above the chat.',
  },
  {
    command: 'goal create',
    label: 'Create Goal',
    description: 'Create a durable goal; add the objective after this command.',
  },
  {
    command: 'goal start',
    label: 'Start Goal',
    description: 'Start the selected goal and continue autonomously.',
  },
  { command: 'goal pause', label: 'Pause Goal', description: 'Pause the selected running goal.' },
  {
    command: 'goal resume',
    label: 'Resume Goal',
    description: 'Resume a paused or blocked goal.',
  },
  {
    command: 'goal stop',
    label: 'Stop Goal',
    description: 'Permanently stop the selected active goal.',
  },
];

interface ComposerWiringDeps {
  /** Composer's bound model selection ("provider:model", may be empty). */
  model: () => string;
  reasoningLevel: () => string;
  interactionMode: () => 'act' | 'plan';
  composerDraft: () => string;
}

/**
 * Composer-adjacent side effects of the page: prompt-cache prewarm while
 * typing, native CLI command loading for the active provider, and the merged
 * slash-command list the picker shows.
 */
export function createComposerWiring(deps: ComposerWiringDeps) {
  let nativeCommands = $state<{ label: string; commands: NativeSlashCommand[] } | null>(null);

  async function prewarmCacheForTyping(
    sessionId: string,
    model: string,
    reasoningLevel: string,
    mode: 'act' | 'plan',
  ) {
    try {
      await apiFetch(apiUrl('/api/providers/cache-prewarm'), {
        method: 'POST',
        body: JSON.stringify({ sessionId, model, reasoningLevel, interactionMode: mode }),
      });
    } catch {
      // Prewarm is opportunistic. It must never interrupt composing a message.
    }
  }

  // Warm the last verified provider prefix after a brief typing pause. The
  // draft itself is never sent; the backend replays only its stored cache lane.
  $effect(() => {
    const sessionId = sessionStore.activeSessionId;
    const model = deps.model();
    const reasoningLevel = deps.reasoningLevel();
    const mode = deps.interactionMode();
    if (
      !sessionId ||
      !model ||
      !deps.composerDraft().trim() ||
      isDemoMode ||
      !authStore.isAuthenticated
    )
      return;
    const timer = window.setTimeout(
      () => void prewarmCacheForTyping(sessionId, model, reasoningLevel, mode),
      350,
    );
    return () => window.clearTimeout(timer);
  });

  // Fetch native commands whenever the active provider is a CLI harness.
  $effect(() => {
    const provider = providerFromModel(deps.model());
    if (!provider || !NATIVE_CLI_PROVIDERS.has(provider)) {
      nativeCommands = null;
      return;
    }
    let cancelled = false;
    void nativeCommandsStore.load(provider).then((result) => {
      if (!cancelled) nativeCommands = result;
    });
    return () => {
      cancelled = true;
    };
  });

  // Merge Kory's built-in slash commands with the active CLI provider's native
  // commands. Native commands are labeled with the provider name so the user
  // can tell them apart (e.g. "Claude Code · /status").
  const slashCommandList = $derived.by(() => {
    const base = composerSlashCommands;
    if (!nativeCommands || nativeCommands.commands.length === 0) return base;
    const label = nativeCommands.label;
    const native = nativeCommands.commands.map((c) => ({
      command: c.command,
      label: `${label} · /${c.command}`,
      description: c.description,
    }));
    return [...base, ...native];
  });

  return {
    get nativeCommands() {
      return nativeCommands;
    },
    get slashCommandList() {
      return slashCommandList;
    },
  };
}

export type ComposerWiring = ReturnType<typeof createComposerWiring>;
