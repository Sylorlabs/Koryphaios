<script lang="ts">
  /**
   * Composer control for the fallback chain: shows how many models follow the
   * current one and, right after a hop, which step the chat is running on.
   * Opens a popover to edit this chat's chain, the default chain, or (under
   * Advanced) the manager/worker/critic role chains.
   */
  import { onDestroy } from 'svelte';
  import Route from 'lucide-svelte/icons/route';
  import X from 'lucide-svelte/icons/x';
  import { fallbackNoticeRoutes, type FallbackChain, type FallbackChainRole } from '@koryphaios/shared';
  import FallbackChainEditor from './FallbackChainEditor.svelte';
  import { fallbackChainStore } from '$lib/stores/fallback-chain.svelte';
  import { providerDisplayLabel, type ModelPickerOption } from '$lib/utils/model-picker-options';

  interface Props {
    /** The open chat; empty before a chat exists. */
    sessionId: string;
    primaryValue?: string;
    primaryLabel?: string;
    primaryProvider?: string;
    options: ModelPickerOption[];
    providerLabel?: (provider: string) => string;
  }

  let {
    sessionId,
    primaryValue = '',
    primaryLabel = '',
    primaryProvider = '',
    options,
    providerLabel = providerDisplayLabel,
  }: Props = $props();

  type Scope = 'chat' | FallbackChainRole;
  const ROLE_SCOPES: { value: FallbackChainRole; label: string; hint: string }[] = [
    { value: 'manager', label: 'Manager', hint: 'Used by the main chat agent in every chat without its own chain.' },
    { value: 'worker', label: 'Worker', hint: 'Used by delegated worker agents.' },
    { value: 'critic', label: 'Critic', hint: 'Used by the Critic when it reviews work.' },
  ];

  let open = $state(false);
  let scope = $state<Scope>('chat');
  let advanced = $state(false);
  let root = $state<HTMLDivElement>();

  $effect(() => {
    if (!fallbackChainStore.roleLoaded) void fallbackChainStore.loadRoleChains();
  });
  $effect(() => {
    const id = sessionId;
    if (id && !fallbackChainStore.sessionLoaded(id)) void fallbackChainStore.loadSessionChain(id);
  });

  const effective = $derived(fallbackChainStore.effectiveChain(sessionId));
  const count = $derived(effective.chain?.steps.length ?? 0);
  const hop = $derived(sessionId ? fallbackChainStore.activeHop(sessionId) : undefined);
  const sessionChain = $derived(sessionId ? fallbackChainStore.sessionChain(sessionId) : undefined);
  const hopModelName = $derived(
    hop
      ? (options.find((option) => option.provider === hop.toProvider && option.model === hop.toModel)
          ?.name ?? hop.toModel)
      : '',
  );

  const activeRoute = $derived(hop ? fallbackNoticeRoutes(hop) : undefined);
  const triggerTitle = $derived(
    hop && activeRoute
      ? `Now on ${activeRoute.to} (fallback ${hop.stepIndex + 1}) after ${activeRoute.from}`
      : count > 0
        ? `Fallback chain: ${primaryLabel || 'current model'} then ${count} fallback${count === 1 ? '' : 's'}`
        : `Fallback chain for ${primaryLabel || 'the current model'}: none`,
  );

  /** The accessible name never repeats the model, so it cannot be mistaken
   *  for the model picker's own button. The title carries the detail. */
  const triggerLabel = $derived(
    hop
      ? `Fallback chain: running fallback ${hop.stepIndex + 1}`
      : `Fallback chain: ${count} fallback${count === 1 ? '' : 's'}`,
  );

  function openPopover() {
    // This chat is what people mean to change; all chats is the deliberate pick.
    scope = sessionId ? 'chat' : 'default';
    advanced = false;
    open = true;
    if (sessionId) void fallbackChainStore.loadSessionChain(sessionId);
    void fallbackChainStore.loadRoleChains();
  }

  function close() {
    open = false;
  }

  function onDocumentPointerDown(event: PointerEvent) {
    if (!open) return;
    const target = event.target as Element | null;
    if (!target || root?.contains(target)) return;
    // KorySelect menus are portalled to <body>; picking an option is not "outside".
    if (target.closest('[role="listbox"]')) return;
    close();
  }

  function onDocumentKeydown(event: KeyboardEvent) {
    if (!open || event.key !== 'Escape') return;
    const target = event.target as Element | null;
    if (target?.closest('[role="listbox"]')) return;
    event.stopPropagation();
    close();
  }

  $effect(() => {
    if (!open || typeof document === 'undefined') return;
    document.addEventListener('pointerdown', onDocumentPointerDown, true);
    document.addEventListener('keydown', onDocumentKeydown);
    return () => {
      document.removeEventListener('pointerdown', onDocumentPointerDown, true);
      document.removeEventListener('keydown', onDocumentKeydown);
    };
  });
  onDestroy(() => (open = false));

  const scopeChain = $derived.by(() => {
    if (scope === 'chat') {
      // No chat chain yet: start from what the chat inherits, so editing forks it.
      if (sessionChain) return sessionChain;
      return fallbackChainStore.roleChain('manager') ?? fallbackChainStore.roleChain('default');
    }
    return fallbackChainStore.roleChain(scope);
  });

  const scopeHint = $derived.by(() => {
    if (scope === 'chat') {
      return sessionChain
        ? 'Only this chat uses this chain. It overrides the default.'
        : 'This chat uses the default chain. Changing it here gives this chat its own copy.';
    }
    if (scope === 'default') {
      return fallbackChainStore.roleChain('manager')
        ? 'Every agent without its own chain. The Manager chain overrides this for the main chat agent.'
        : 'Every chat and agent without its own chain.';
    }
    return ROLE_SCOPES.find((item) => item.value === scope)?.hint ?? '';
  });

  /** The hop's step belongs to the chain the chat is actually running. */
  const activeStepIndex = $derived.by(() => {
    if (!hop) return undefined;
    const running = effective.source === 'chat' ? 'chat' : effective.source;
    return scope === running ? hop.stepIndex : undefined;
  });

  /** A writer fixed to one scope and chat, so a late save cannot change target. */
  function saveTo(target: Scope, chatId: string) {
    return (chain: FallbackChain) =>
      target === 'chat'
        ? fallbackChainStore.saveSessionChain(chatId, chain)
        : fallbackChainStore.saveRoleChain(target, chain);
  }

  const clearScope = $derived.by(() => {
    if (scope === 'chat') {
      return sessionChain ? () => fallbackChainStore.clearSessionChain(sessionId) : undefined;
    }
    const role = scope;
    return fallbackChainStore.roleChain(role) ? () => fallbackChainStore.saveRoleChain(role, null) : undefined;
  });
</script>

<div class="relative fallback-chain-control" bind:this={root} data-testid="composer-fallback-control">
  <button
    type="button"
    class="composer-control-button fallback-chain-trigger flex min-h-9 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium transition-colors hover:brightness-110"
    class:is-hopped={!!hop}
    aria-haspopup="dialog"
    aria-expanded={open}
    aria-label={triggerLabel}
    title={triggerTitle}
    data-testid="fallback-chain-trigger"
    onclick={() => (open ? close() : openPopover())}
  >
    <Route size={14} class="shrink-0" />
    {#if hop}
      <span class="composer-control-label fallback-now-on" data-collapse-rank="2" data-testid="fallback-now-on"
        >Now on {hopModelName}{hop.toProvider ? ` via ${hop.toProvider}` : ''} · step {hop.stepIndex + 1}</span
      >
    {/if}
    {#if count > 0}
      <span class="fallback-count" data-testid="fallback-count">+{count}</span>
    {/if}
  </button>

  {#if open}
    <div
      class="fallback-popover absolute bottom-full left-0 z-50 mb-2 overflow-hidden rounded-xl border shadow-2xl"
      role="dialog"
      aria-label="Fallback chain"
      data-testid="fallback-popover"
    >
      {#key `${scope}:${sessionId}`}
        <FallbackChainEditor
          chain={scopeChain}
          {options}
          {providerLabel}
          primary={primaryLabel && (scope === 'chat' || scope === 'default' || scope === 'manager')
            ? { label: primaryLabel, provider: primaryProvider, value: primaryValue }
            : null}
          {activeStepIndex}
          hint={scopeHint}
          fill
          onSave={saveTo(scope, sessionId)}
          onClear={clearScope}
          clearLabel={scope === 'chat' ? 'Use default chain' : 'Remove chain'}
        >
          {#snippet header()}
            <div class="fallback-popover-head">
              <span class="fallback-popover-title">Fallback chain</span>
              <button type="button" class="fallback-close" aria-label="Close fallback chain" onclick={close}
                ><X size={14} /></button
              >
            </div>
            <div class="fallback-scope" role="radiogroup" aria-label="Fallback chain scope">
              <button
                type="button"
                role="radio"
                aria-checked={scope === 'chat'}
                class="fallback-scope-option"
                class:active={scope === 'chat'}
                disabled={!sessionId}
                title={sessionId ? undefined : 'Start a chat to give it its own chain.'}
                onclick={() => (scope = 'chat')}>This chat</button
              >
              <button
                type="button"
                role="radio"
                aria-checked={scope === 'default'}
                class="fallback-scope-option"
                class:active={scope === 'default'}
                onclick={() => (scope = 'default')}>Default for all chats</button
              >
              <button
                type="button"
                class="fallback-advanced-toggle"
                aria-expanded={advanced}
                onclick={() => (advanced = !advanced)}>Advanced</button
              >
            </div>
            {#if advanced}
              <div class="fallback-scope fallback-role-scope" role="radiogroup" aria-label="Role chains">
                {#each ROLE_SCOPES as role (role.value)}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={scope === role.value}
                    class="fallback-scope-option"
                    class:active={scope === role.value}
                    title={role.hint}
                    onclick={() => (scope = role.value)}
                    >{role.label}{#if fallbackChainStore.roleChain(role.value)}
                      <span class="fallback-role-count">{fallbackChainStore.roleChain(role.value)?.steps.length}</span
                      >{/if}</button
                  >
                {/each}
              </div>
            {/if}
          {/snippet}
        </FallbackChainEditor>
      {/key}
    </div>
  {/if}
</div>

<style>
  .fallback-chain-trigger {
    border: 1px solid var(--color-border);
    background: var(--color-surface-2);
    color: var(--color-text-secondary);
  }
  .fallback-chain-trigger.is-hopped {
    border-color: color-mix(in srgb, var(--color-accent) 55%, var(--color-border));
    background: color-mix(in srgb, var(--color-accent) 10%, var(--color-surface-2));
    color: var(--color-accent);
    animation: fallback-hop-pulse 1.6s ease-out 2;
  }
  .fallback-now-on {
    max-width: 14rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
  }
  .fallback-count {
    color: var(--color-text-primary);
    font-size: 11px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .fallback-popover {
    display: flex;
    width: min(34rem, calc(100vw - 2rem));
    max-height: min(72vh, 38rem);
    flex-direction: column;
    border-color: var(--color-border);
    background: var(--color-surface-2);
  }
  .fallback-popover > :global(.fallback-editor) {
    min-height: 0;
    flex: 1 1 auto;
  }
  .fallback-popover-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.6rem 0.75rem 0.35rem 0.85rem;
  }
  .fallback-popover-title {
    color: var(--color-text-primary);
    font-size: 13px;
    font-weight: 600;
  }
  .fallback-close {
    border-radius: 0.35rem;
    padding: 0.25rem;
    color: var(--color-text-muted);
  }
  .fallback-close:hover {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  .fallback-scope {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.15rem;
    padding: 0 0.65rem 0.35rem;
  }
  .fallback-scope-option {
    border-radius: 0.4rem;
    padding: 0.25rem 0.55rem;
    color: var(--color-text-muted);
    font-size: 12px;
    font-weight: 500;
  }
  .fallback-scope-option:hover:not(:disabled):not(.active) {
    color: var(--color-text-primary);
  }
  .fallback-scope-option.active {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  .fallback-scope-option:disabled {
    opacity: 0.45;
  }
  .fallback-advanced-toggle {
    margin-left: auto;
    color: var(--color-text-muted);
    font-size: 11.5px;
  }
  .fallback-advanced-toggle:hover {
    color: var(--color-text-primary);
  }
  .fallback-role-count {
    margin-left: 0.3rem;
    color: var(--color-text-muted);
    font-variant-numeric: tabular-nums;
  }
  @keyframes fallback-hop-pulse {
    0% {
      box-shadow: 0 0 0 0 color-mix(in srgb, var(--color-accent) 45%, transparent);
    }
    100% {
      box-shadow: 0 0 0 6px transparent;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .fallback-chain-trigger.is-hopped {
      animation: none;
    }
  }
</style>
