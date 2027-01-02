// The composer's per-chat approval posture: permission preset, agent execution
// mode, critic mode, and delegated-worker worktree isolation.
//
// All four controls used to be project settings, so switching one chat to YOLO
// silently reconfigured every other chat in the workspace. They are now stored
// on the session itself; the project value stays the default for any chat that
// never made a choice, and every pick also updates that default so new chats
// start from what the user just chose. The pending-overrides layer covers the
// window before the durable session row catches up (and the welcome panel,
// which has no session at all).

import type { SessionAgentOverrides, CriticMode } from '@koryphaios/shared';
import { CRITIC_MODE_OPTIONS, resolveCriticMode } from '@koryphaios/shared';
import { providerPermissionEnforcement } from '@koryphaios/shared';
import { agentSettingsStore } from '$lib/stores/agent-settings.svelte';
import { sessionStore } from '$lib/stores/sessions.svelte';
import {
  clearComposerApprovalState,
  composerApprovalDefaults,
  loadComposerSessionState,
  saveComposerSessionState,
} from '$lib/stores/composer-session-state';
import { toastStore } from '$lib/stores/toast.svelte';
import { wsStore } from '$lib/stores/websocket.svelte';
import { agentModeMetaFor } from '$lib/utils/agent-mode-meta';
import Sparkles from 'lucide-svelte/icons/sparkles';
import User from 'lucide-svelte/icons/user';
import Users from 'lucide-svelte/icons/users';
import Zap from 'lucide-svelte/icons/zap';
import ShieldCheck from 'lucide-svelte/icons/shield-check';
import Pencil from 'lucide-svelte/icons/pencil';
import MessageCircleQuestion from 'lucide-svelte/icons/message-circle-question';
import SlidersHorizontal from 'lucide-svelte/icons/sliders-horizontal';

export const PERMISSION_OPTIONS = [
  {
    value: 'yolo',
    label: 'YOLO',
    description:
      'Skip implicit approval prompts. Explicit Ask, Block and independent safeguards still apply.',
    icon: Zap,
    tone: 'text-[var(--color-warning)]',
  },
  {
    value: 'guarded',
    label: 'Guarded',
    description: 'Run all edits and routine tools. Ask only before risky actions.',
    icon: ShieldCheck,
    tone: 'text-[var(--color-success)]',
  },
  {
    value: 'edits',
    label: 'Accept edits',
    description: 'Apply file edits automatically. Ask before other actions.',
    icon: Pencil,
    tone: 'text-[var(--color-info)]',
  },
  {
    value: 'ask',
    label: 'Ask',
    description: 'Ask before every action.',
    icon: MessageCircleQuestion,
    tone: 'text-[var(--color-text-secondary)]',
  },
  {
    value: 'custom',
    label: 'Custom',
    description: 'Use the detailed approval rules from Settings.',
    icon: SlidersHorizontal,
    tone: 'text-[var(--color-accent)]',
  },
] as const;

export type PermissionMode = (typeof PERMISSION_OPTIONS)[number]['value'];

// Dropdown, not a blind cycle button — all three modes stay visible and
// pickable without clicking through the others.
export const AGENT_MODE_OPTIONS = [
  { value: 'auto', label: 'Auto', description: 'Kory decides per task', icon: Sparkles },
  {
    value: 'single',
    label: 'Single Agent',
    description: 'One agent handles everything',
    icon: User,
  },
  {
    value: 'multi',
    label: 'Multi-Agent',
    description: 'Enforce workers and parallelize when useful',
    icon: Users,
  },
] as const;

export type AgentExecutionMode = (typeof AGENT_MODE_OPTIONS)[number]['value'];

const WORKTREE_MODES = ['auto', 'always', 'never'] as const;

export type ApprovalPostureDeps = {
  /** The draft/scope key for the active chat ("welcome" before one exists). */
  scope: () => string;
  /** Optional explicit session id (defaults to activeSessionId). */
  sessionId?: () => string;
  selectedModel: () => string;
  currentProvider: () => string;
  providerLabel: (provider: string) => string;
  openPermissionSettings?: () => void;
};

export function createApprovalPosture(deps: ApprovalPostureDeps) {
  const resolveSessionId = () => deps.sessionId?.() ?? sessionStore.activeSessionId;
  const sessionAgentOverrides = $derived(
    sessionStore.sessions.find((s) => s.id === resolveSessionId())?.agentOverrides ?? {},
  );
  // Covers the window where the durable row has not caught up yet (and the
  // welcome panel, which has no session at all). Tagged with its chat so an
  // in-flight patch can never surface on the chat the user switched to.
  let pendingAgentOverrides = $state.raw<{
    scope: string;
    overrides: SessionAgentOverrides;
  } | null>(null);
  const chatAgentOverrides = $derived.by(() => {
    const scope = deps.scope();
    const pending = pendingAgentOverrides;
    if (pending && pending.scope === scope) return pending.overrides;
    return resolveSessionId() ? sessionAgentOverrides : loadComposerSessionState(scope);
  });

  function setChatAgentOverrides(patch: SessionAgentOverrides) {
    // Enabling the gate without naming a mode must mean Auto, not the legacy
    // "always" the shared resolver derives from a bare boolean. Critic Auto is
    // the default a new chat inherits; "Always" is only ever chosen on purpose.
    const normalizedPatch =
      patch.criticGateEnabled === true && !patch.criticMode
        ? { ...patch, criticMode: 'auto' as const }
        : patch;
    const next = { ...chatAgentOverrides, ...normalizedPatch };
    const scope = deps.scope();
    pendingAgentOverrides = { scope, overrides: next };
    saveComposerSessionState(scope, {
      ...(next.permissionMode ? { permissionMode: next.permissionMode } : {}),
      ...(next.agentExecutionMode ? { agentExecutionMode: next.agentExecutionMode } : {}),
      ...(next.worktreeMode ? { worktreeMode: next.worktreeMode } : {}),
      ...(next.criticMode ? { criticMode: next.criticMode } : {}),
      ...(typeof next.criticGateEnabled === 'boolean'
        ? { criticGateEnabled: next.criticGateEnabled }
        : {}),
    });
    // Every posture change here also becomes the project default, so the next
    // new chat starts from what the user just picked. Model and reasoning are
    // excluded by composerApprovalDefaults: those stay chat-local.
    const projectDefaults = composerApprovalDefaults(normalizedPatch);
    if (Object.keys(projectDefaults).length > 0) {
      void agentSettingsStore.saveSettings(projectDefaults, { quietSuccess: true });
    }
    const sessionId = resolveSessionId();
    if (!sessionId) return;
    void sessionStore.setSessionAgentOverrides(sessionId, normalizedPatch).then(() => {
      // Release the optimistic layer either way: on success the session row is
      // the source of truth, on failure the store has already rolled back.
      if (pendingAgentOverrides?.overrides === next) pendingAgentOverrides = null;
    });
  }

  // A Critic / approval choice made before the chat exists has no session row
  // to live on yet, so it used to be dropped the moment the first message
  // created the session: the composer showed "Critic off" while the turn ran
  // with the project default. Carry that pending choice onto the session
  // creation produced, once, so the new chat starts with what the composer
  // advertised. Chats that never made a choice keep inheriting the project
  // default.
  let pendingOverridesAppliedTo: string | null = null;
  $effect(() => {
    const sessionId = resolveSessionId();
    const pending = pendingAgentOverrides;
    if (!sessionId || !pending) return;
    if (pending.scope === deps.scope()) return;
    if (pendingOverridesAppliedTo === sessionId) return;
    pendingOverridesAppliedTo = sessionId;
    pendingAgentOverrides = null;
    void sessionStore.setSessionAgentOverrides(sessionId, pending.overrides);
    // The session row owns these choices now. A leftover draft entry would
    // shadow the project default and make the next new chat open with the old
    // posture (e.g. YOLO here, Ask there).
    clearComposerApprovalState(pending.scope);
  });

  // ─── Permission preset ────────────────────────────────────────────────────

  const permissionMode = $derived(
    (chatAgentOverrides.permissionMode ??
      agentSettingsStore.settings.permissionMode ??
      'guarded') as PermissionMode,
  );
  const permissionModeMeta = $derived(
    PERMISSION_OPTIONS.find((option) => option.value === permissionMode) ?? PERMISSION_OPTIONS[1],
  );
  /** Who actually enforces the permission mode for the selected provider. A
   *  mode is never a silent promise: when Kory is not in the tool path, the
   *  picker says so instead of quietly downgrading. */
  const permissionEnforcement = $derived(
    providerPermissionEnforcement(
      deps.selectedModel() ? deps.currentProvider() : '',
      deps.currentProvider() ? deps.providerLabel(deps.currentProvider()) : undefined,
    ),
  );
  const permissionEnforced = $derived(
    permissionEnforcement.level === 'kory' || permissionEnforcement.level === 'kory-hooks',
  );

  $effect(() => {
    // Yolo is a single connection-level flag on wsStore (setYoloMode takes no
    // session), so derive it purely from the current permission mode.
    wsStore.setYoloMode(permissionMode === 'yolo');
  });

  function selectPermissionMode(next: PermissionMode) {
    if (permissionMode !== next) {
      // Also becomes the project default; setChatAgentOverrides does both.
      setChatAgentOverrides({ permissionMode: next });
    }
  }

  // ─── Agent execution mode ─────────────────────────────────────────────────

  const effectiveAgentExecutionMode = $derived(
    chatAgentOverrides.agentExecutionMode ??
      agentSettingsStore.settings.agentExecutionMode ??
      'auto',
  );
  const agentExecutionModeMeta = $derived(agentModeMetaFor(effectiveAgentExecutionMode));

  function setAgentExecutionMode(next: AgentExecutionMode) {
    if (effectiveAgentExecutionMode === next) return;
    setChatAgentOverrides({ agentExecutionMode: next });
  }

  // ─── Critic mode ──────────────────────────────────────────────────────────

  const effectiveCriticMode = $derived(
    resolveCriticMode(chatAgentOverrides, resolveCriticMode(agentSettingsStore.settings)),
  );

  /** The composer's critic control doubles as the default for new chats.
   *
   *  It used to be a per-chat override only, so choosing a mode here left every
   *  later chat on the project default — the choice never reached the value new
   *  sessions inherit. Persist it as the project default (which a chat without
   *  its own override reads) while still pinning this chat, and say so: silently
   *  changing a workspace-wide default would be worse than not changing it. */
  function selectCriticMode(criticMode: CriticMode) {
    const criticGateEnabled = criticMode !== 'off';
    setChatAgentOverrides({ criticMode, criticGateEnabled });
    const label =
      CRITIC_MODE_OPTIONS.find((option) => option.value === criticMode)?.label ?? criticMode;
    void agentSettingsStore
      .saveSettings({ criticMode, criticGateEnabled }, { quietSuccess: true })
      .then((saved) => {
        // A failed save is already reported by the settings store.
        if (!saved) return;
        toastStore.success(`Critic ${label} — this chat and new chats`);
      });
  }

  // ─── Worker worktree isolation ────────────────────────────────────────────

  /** Delegated-worker isolation preset for this chat: the manager decides on
   *  Auto, while Always/Never are the user's fixed choice. A chat that never
   *  chose inherits the project default, which each choice updates so the
   *  pick carries into new chats. */
  const worktreeMode = $derived(
    chatAgentOverrides.worktreeMode ??
      // Durable overrides written before the preset existed only carry the
      // checkbox: on was the manager-decides default, off meant Never.
      (typeof chatAgentOverrides.worktreeIsolation === 'boolean'
        ? chatAgentOverrides.worktreeIsolation
          ? 'auto'
          : 'never'
        : undefined) ??
      agentSettingsStore.settings.worktreeMode ??
      'auto',
  );

  function cycleWorktreeMode() {
    const idx = WORKTREE_MODES.indexOf(worktreeMode as (typeof WORKTREE_MODES)[number]);
    const next = WORKTREE_MODES[(idx + 1) % WORKTREE_MODES.length];
    setChatAgentOverrides({ worktreeMode: next });
  }

  const worktreeModeLabel = $derived(
    worktreeMode === 'always' ? 'On' : worktreeMode === 'never' ? 'Off' : 'Auto',
  );
  const worktreeModeTitle = $derived(
    worktreeMode === 'always'
      ? 'Worktree: On. Every delegated worker runs in an isolated git worktree.'
      : worktreeMode === 'never'
        ? 'Worktree: Off. Delegated workers write directly into this chat checkout.'
        : 'Worktree: Auto. The manager decides isolation per task (worktrees merge back).',
  );

  return {
    get permissionOptions() {
      return PERMISSION_OPTIONS;
    },
    get permissionMode() {
      return permissionMode;
    },
    get permissionModeMeta() {
      return permissionModeMeta;
    },
    get permissionEnforcement() {
      return permissionEnforcement;
    },
    get permissionEnforced() {
      return permissionEnforced;
    },
    selectPermissionMode,
    get agentModeOptions() {
      return AGENT_MODE_OPTIONS;
    },
    get agentExecutionMode() {
      return effectiveAgentExecutionMode;
    },
    get agentExecutionModeMeta() {
      return agentExecutionModeMeta;
    },
    setAgentExecutionMode,
    get criticMode() {
      return effectiveCriticMode;
    },
    selectCriticMode,
    get worktreeMode() {
      return worktreeMode;
    },
    cycleWorktreeMode,
    get worktreeModeLabel() {
      return worktreeModeLabel;
    },
    get worktreeModeTitle() {
      return worktreeModeTitle;
    },
  };
}

export type ApprovalPosture = ReturnType<typeof createApprovalPosture>;
