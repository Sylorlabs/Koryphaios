<script lang="ts">
  // The composer's permission-preset menu. All posture state lives in the
  // approval-posture composable; this is the trigger + menu surface and owns
  // its own open/outside-click bookkeeping.
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import Check from 'lucide-svelte/icons/check';
  import Settings from 'lucide-svelte/icons/settings';
  import ShieldCheck from 'lucide-svelte/icons/shield-check';
  import ShieldAlert from 'lucide-svelte/icons/shield-alert';
  import type { ApprovalPosture } from './approval-posture.svelte';
  import { isPublicPreview } from '$lib/demo-flags';

  interface Props {
    posture: ApprovalPosture;
    /** Whether the trigger shows the "not enforced" dot (a model is selected
     *  but Kory is not in the tool path). */
    showUnenforcedDot: boolean;
    onOpenPermissionSettings?: () => void;
  }

  let { posture, showUnenforcedDot, onOpenPermissionSettings }: Props = $props();

  let open = $state(false);

  function handleClickOutside(e: MouseEvent) {
    if (!(e.target as HTMLElement).closest('.permission-picker')) open = false;
  }
</script>

<svelte:window onclick={handleClickOutside} />

<div class="permission-picker relative" data-testid="composer-permission-control">
  <button
    type="button"
    class="permission-picker-trigger flex min-h-9 items-center gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] px-3 text-sm font-medium text-[var(--color-text-primary)] transition-colors hover:brightness-110"
    onclick={() => (open = !open)}
    title={`Permissions: ${posture.permissionModeMeta.label} · ${posture.permissionEnforcement.label}`}
    aria-haspopup="menu"
    aria-expanded={open}
    aria-label={`Permissions: ${posture.permissionModeMeta.label}`}
  >
    <span class="relative inline-flex">
      <posture.permissionModeMeta.icon size={17} class={posture.permissionModeMeta.tone} />
      {#if showUnenforcedDot}
        <span class="permission-unenforced-dot" aria-hidden="true"></span>
      {/if}
    </span>
    <span class="composer-control-label" data-collapse-rank="6"
      >{posture.permissionModeMeta.label}</span
    >
    <ChevronDown size={14} class="text-text-muted" data-collapse-rank="6" />
  </button>
  {#if open}
    <div
      class="absolute bottom-full left-0 z-50 mb-2 w-80 overflow-hidden rounded-xl border shadow-2xl"
      style="background: var(--color-surface-2); border-color: var(--color-border);"
      role="menu"
      aria-label="Permission mode"
    >
      <div
        class="flex items-center justify-between gap-3 border-b border-[var(--color-border)] px-4 py-3"
      >
        <span class="text-xs font-medium text-[var(--color-text-secondary)]">Permissions</span>
        {#if !isPublicPreview}
          <button
            type="button"
            class="flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-surface-3)]"
            onclick={() => {
              open = false;
              onOpenPermissionSettings?.();
            }}
            title="Open permission settings"><Settings size={13} /> Settings</button
          >
        {/if}
      </div>
      <div
        class="flex items-start gap-2.5 border-b border-[var(--color-border)] px-4 py-2.5"
        data-testid="permission-enforcement"
        data-level={posture.permissionEnforcement.level}
      >
        {#if posture.permissionEnforced}
          <ShieldCheck size={15} class="mt-0.5 shrink-0 text-[var(--color-success)]" />
        {:else}
          <ShieldAlert size={15} class="mt-0.5 shrink-0 text-[var(--color-warning)]" />
        {/if}
        <span class="min-w-0">
          <span class="block text-xs font-semibold text-[var(--color-text-primary)]"
            >{posture.permissionEnforcement.label}</span
          >
          <span class="block text-[11px] leading-relaxed text-[var(--color-text-muted)]"
            >{posture.permissionEnforcement.detail}</span
          >
        </span>
      </div>
      <div class="py-1">
        {#each posture.permissionOptions as option (option.value)}
          {@const active = posture.permissionMode === option.value}
          <button
            type="button"
            role="menuitemradio"
            aria-checked={active}
            class="flex w-full items-start gap-3 px-4 py-2.5 text-left transition-colors hover:bg-[var(--color-surface-3)]"
            onclick={() => {
              open = false;
              posture.selectPermissionMode(option.value);
            }}
          >
            <option.icon size={16} class="mt-0.5 shrink-0 {option.tone}" />
            <span class="min-w-0 flex-1">
              <span
                class="block text-sm font-semibold"
                style="color: {active ? 'var(--color-accent)' : 'var(--color-text-primary)'};"
                >{option.label}</span
              >
              <span class="block text-[11px] leading-relaxed text-[var(--color-text-muted)]"
                >{option.description}</span
              >
            </span>
            {#if active}<Check size={14} class="mt-1 shrink-0 text-[var(--color-accent)]" />{/if}
          </button>
        {/each}
      </div>
    </div>
  {/if}
</div>

<style>
  .permission-unenforced-dot {
    position: absolute;
    top: -2px;
    right: -3px;
    width: 7px;
    height: 7px;
    border-radius: 9999px;
    background: var(--color-warning);
    box-shadow: 0 0 0 2px var(--color-surface-2);
  }

  /* The composer card owns the `composer` inline-size container (declared on
     .command-input); descendants inside child components answer the same
     container query. */
  @container composer (max-width: 760px) {
    .permission-picker-trigger {
      gap: 0.375rem;
      padding-inline: 0.5rem;
      font-size: 0.75rem;
    }
  }
</style>
