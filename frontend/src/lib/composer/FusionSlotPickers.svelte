<script lang="ts">
  // Devin Fusion: one model, two editable slots. The lead chip edits lead,
  // effort and Fast; the sidekick chip edits sidekick and its effort. All
  // rows come from the vendor's pairing matrix — nothing is hard-coded.
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import Check from 'lucide-svelte/icons/check';
  import Zap from 'lucide-svelte/icons/zap';
  import { fusionEffortLabel } from '$lib/utils/composer-format';
  import type { FusionState } from './fusion.svelte';

  interface Props {
    fusion: FusionState;
  }

  let { fusion }: Props = $props();
</script>

{#if fusion.catalog && fusion.selection}
  {@const catalog = fusion.catalog}
  {@const sel = fusion.selection}
  <div class="relative fusion-slot-1-picker" data-testid="fusion-slot-1">
    <button
      type="button"
      class="fast-mode-control flex min-h-9 items-center gap-2 rounded-lg px-3 text-sm font-medium transition-colors hover:brightness-110"
      style="background: var(--color-surface-3); color: var(--color-text-primary); border: 1px solid var(--color-border);"
      aria-haspopup="dialog"
      aria-expanded={fusion.slot1Open}
      aria-label={fusion.slotChipLabel(1)}
      title={fusion.slotChipLabel(1)}
      onclick={() => fusion.toggleSlot1()}
    >
      <span class="fusion-slot-badge" aria-hidden="true"
        >1{#if sel.leadFast}<Zap size={9} fill="currentColor" />{/if}</span
      >
      <span class="composer-control-label" data-collapse-rank="3"
        >{fusion.leadDef?.name ?? sel.lead} · {fusionEffortLabel(sel.leadEffort)}</span
      >
      <ChevronDown size={14} class="text-text-muted" data-collapse-rank="3" />
    </button>

    {#if fusion.slot1Open}
      <div
        class="absolute bottom-full left-0 mb-2 w-[min(22rem,calc(100vw-2rem))] rounded-xl border shadow-2xl z-50 overflow-hidden backdrop-blur-md"
        style="background: var(--color-surface-2); border-color: var(--color-border);"
        role="dialog"
        aria-label="Fusion 1 · Lead"
      >
        <div
          class="px-4 py-2.5 text-xs font-medium"
          style="color: var(--color-text-secondary); border-bottom: 1px solid var(--color-border);"
        >
          Fusion 1 · Lead
        </div>
        <div class="max-h-[60vh] overflow-y-auto px-4 py-3 space-y-4">
          <div>
            <div class="text-xs font-medium text-[var(--color-text-primary)]">Model</div>
            <div class="mt-1.5 space-y-0.5">
              {#each catalog.leads as lead (lead.id)}
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={sel.lead === lead.id}
                  class="w-full text-left rounded-lg px-2.5 py-2 text-sm transition-colors hover:bg-[var(--color-surface-3)] {sel.lead ===
                  lead.id
                    ? 'text-[var(--color-accent)]'
                    : 'text-[var(--color-text-primary)]'}"
                  onclick={() => fusion.applyChange('lead', { lead: lead.id })}
                >
                  <div class="flex items-center justify-between">
                    <span class="font-medium">{lead.name}</span>
                    {#if sel.lead === lead.id}
                      <Check size={14} class="text-[var(--color-accent)]" />
                    {/if}
                  </div>
                </button>
              {/each}
            </div>
          </div>
          <div>
            <div class="text-xs font-medium text-[var(--color-text-primary)]">Reasoning</div>
            {#if fusion.leadDef && fusion.leadDef.efforts.length > 1}
              <div
                class="mt-1.5 flex rounded-lg p-0.5"
                style="background: var(--color-surface-3);"
                role="radiogroup"
                aria-label="Fusion 1 reasoning"
              >
                {#each fusion.leadDef.efforts as effort (effort)}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={sel.leadEffort === effort}
                    class="flex-1 rounded-md px-2 py-1 text-xs font-medium transition-colors {sel.leadEffort ===
                    effort
                      ? 'text-[var(--color-accent)]'
                      : 'text-[var(--color-text-secondary)]'}"
                    style={sel.leadEffort === effort ? 'background: var(--color-surface-2);' : ''}
                    onclick={() => fusion.applyChange('leadEffort', { leadEffort: effort })}
                  >
                    {fusionEffortLabel(effort)}
                  </button>
                {/each}
              </div>
            {:else if fusion.leadDef && fusion.leadDef.efforts.length === 1}
              <div class="mt-1.5 text-xs" style="color: var(--color-text-muted);">
                {fusionEffortLabel(fusion.leadDef.efforts[0])} · set by Devin
              </div>
            {:else}
              <div class="mt-1.5 text-xs" style="color: var(--color-text-muted);">
                No reasoning tier
              </div>
            {/if}
          </div>
          <div>
            <div class="text-xs font-medium text-[var(--color-text-primary)]">Fast</div>
            {#if fusion.anyFastPairing}
              <div
                class="mt-1.5 flex rounded-lg p-0.5"
                style="background: var(--color-surface-3);"
                role="radiogroup"
                aria-label="Fusion 1 Fast"
              >
                {#each [false, true] as on (String(on))}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={sel.leadFast === on}
                    class="flex-1 rounded-md px-2 py-1 text-xs font-medium transition-colors {sel.leadFast ===
                    on
                      ? 'text-[var(--color-accent)]'
                      : 'text-[var(--color-text-secondary)]'}"
                    style={sel.leadFast === on ? 'background: var(--color-surface-2);' : ''}
                    onclick={() => fusion.applyChange('leadFast', { leadFast: on })}
                  >
                    {on ? 'On' : 'Off'}
                  </button>
                {/each}
              </div>
            {:else}
              <div class="mt-1.5 text-xs" style="color: var(--color-text-muted);">
                No fast pairing for this lead.
              </div>
            {/if}
          </div>
          {#if fusion.adjustedNote}
            <div
              class="rounded-lg border border-[var(--color-info)]/30 bg-[var(--color-info-bg)]/40 px-2.5 py-2 text-xs text-[var(--color-text-primary)]"
            >
              {fusion.adjustedNote}
            </div>
          {/if}
        </div>
        {#if fusion.metaSummary()}
          <div
            class="px-4 py-2 text-[11px]"
            style="color: var(--color-text-muted); border-top: 1px solid var(--color-border);"
          >
            {fusion.metaSummary()}
          </div>
        {/if}
      </div>
    {/if}
  </div>

  <div class="relative fusion-slot-2-picker" data-testid="fusion-slot-2">
    <button
      type="button"
      class="fast-mode-control flex min-h-9 items-center gap-2 rounded-lg px-3 text-sm font-medium transition-colors hover:brightness-110"
      style="background: var(--color-surface-3); color: var(--color-text-primary); border: 1px solid var(--color-border);"
      aria-haspopup="dialog"
      aria-expanded={fusion.slot2Open}
      aria-label={fusion.slotChipLabel(2)}
      title={fusion.slotChipLabel(2)}
      onclick={() => fusion.toggleSlot2()}
    >
      <span class="fusion-slot-badge" aria-hidden="true">2</span>
      <span class="composer-control-label" data-collapse-rank="5"
        >{fusion.sidekickDef?.name ?? sel.sidekick}{#if sel.sidekickEffort}
          {' '}· {fusionEffortLabel(sel.sidekickEffort)}{/if}</span
      >
      <ChevronDown size={14} class="text-text-muted" data-collapse-rank="5" />
    </button>

    {#if fusion.slot2Open}
      <div
        class="absolute bottom-full left-0 mb-2 w-[min(22rem,calc(100vw-2rem))] rounded-xl border shadow-2xl z-50 overflow-hidden backdrop-blur-md"
        style="background: var(--color-surface-2); border-color: var(--color-border);"
        role="dialog"
        aria-label="Fusion 2 · Sidekick"
      >
        <div
          class="px-4 py-2.5 text-xs font-medium"
          style="color: var(--color-text-secondary); border-bottom: 1px solid var(--color-border);"
        >
          Fusion 2 · Sidekick
        </div>
        <div class="max-h-[60vh] overflow-y-auto px-4 py-3 space-y-4">
          <div>
            <div class="text-xs font-medium text-[var(--color-text-primary)]">Model</div>
            <div class="mt-1.5 space-y-0.5">
              {#each catalog.sidekicks as sidekick (sidekick.id)}
                {@const offered = fusion.availableSidekickIds.has(sidekick.id)}
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={sel.sidekick === sidekick.id}
                  aria-disabled={!offered}
                  class="w-full text-left rounded-lg px-2.5 py-2 text-sm transition-colors hover:bg-[var(--color-surface-3)] {sel.sidekick ===
                  sidekick.id
                    ? 'text-[var(--color-accent)]'
                    : 'text-[var(--color-text-primary)]'}"
                  style={offered ? '' : 'opacity: 0.55;'}
                  onclick={() =>
                    fusion.applyChange('sidekick', {
                      sidekick: sidekick.id,
                      sidekickEffort: sidekick.defaultEffort,
                    })}
                >
                  <div class="flex items-center justify-between">
                    <span class="font-medium">{sidekick.name}</span>
                    {#if sel.sidekick === sidekick.id}
                      <Check size={14} class="text-[var(--color-accent)]" />
                    {/if}
                  </div>
                  {#if !offered}
                    <div class="text-[11px]" style="color: var(--color-text-muted);">
                      Not offered with {sel.leadFast ? 'Fast ' : ''}{fusion.leadDef?.name ??
                        sel.lead}
                    </div>
                  {/if}
                </button>
              {/each}
            </div>
          </div>
          <div>
            <div class="text-xs font-medium text-[var(--color-text-primary)]">Reasoning</div>
            {#if fusion.sidekickDef && fusion.sidekickDef.efforts.length > 1}
              <div
                class="mt-1.5 flex rounded-lg p-0.5"
                style="background: var(--color-surface-3);"
                role="radiogroup"
                aria-label="Fusion 2 reasoning"
              >
                {#each fusion.sidekickDef.efforts as effort (effort)}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={sel.sidekickEffort === effort}
                    class="flex-1 rounded-md px-2 py-1 text-xs font-medium transition-colors {sel.sidekickEffort ===
                    effort
                      ? 'text-[var(--color-accent)]'
                      : 'text-[var(--color-text-secondary)]'}"
                    style={sel.sidekickEffort === effort
                      ? 'background: var(--color-surface-2);'
                      : ''}
                    onclick={() =>
                      fusion.applyChange('sidekickEffort', { sidekickEffort: effort })}
                  >
                    {fusionEffortLabel(effort)}
                  </button>
                {/each}
              </div>
            {:else if fusion.sidekickDef && fusion.sidekickDef.efforts.length === 1}
              <div class="mt-1.5 text-xs" style="color: var(--color-text-muted);">
                {fusionEffortLabel(fusion.sidekickDef.efforts[0])} · set by Devin
              </div>
            {:else}
              <div class="mt-1.5 text-xs" style="color: var(--color-text-muted);">
                No reasoning tier
              </div>
            {/if}
          </div>
          {#if fusion.sidekickPriorityLabel}
            <div>
              <div class="text-xs font-medium text-[var(--color-text-primary)]">Fast</div>
              <div class="mt-1.5 text-xs" style="color: var(--color-text-muted);">
                {fusion.sidekickPriorityLabel} · follows Fusion 1 Fast
              </div>
            </div>
          {:else if sel.leadFast || fusion.sidekickHasPriority}
            <div>
              <div class="text-xs font-medium text-[var(--color-text-primary)]">Fast</div>
              <div class="mt-1.5 text-xs" style="color: var(--color-text-muted);">No fast tier</div>
            </div>
          {/if}
          {#if fusion.adjustedNote}
            <div
              class="rounded-lg border border-[var(--color-info)]/30 bg-[var(--color-info-bg)]/40 px-2.5 py-2 text-xs text-[var(--color-text-primary)]"
            >
              {fusion.adjustedNote}
            </div>
          {/if}
        </div>
        {#if fusion.metaSummary()}
          <div
            class="px-4 py-2 text-[11px]"
            style="color: var(--color-text-muted); border-top: 1px solid var(--color-border);"
          >
            {fusion.metaSummary()}
          </div>
        {/if}
      </div>
    {/if}
  </div>
{/if}
