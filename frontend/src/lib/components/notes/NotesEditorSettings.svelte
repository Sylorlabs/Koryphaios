<script lang="ts">
  import X from 'lucide-svelte/icons/x';
  import { notesStore } from '$lib/stores/notes.svelte';
  import { formatShortcut } from '$lib/utils/platform';
  import SettingsSwitch from '../SettingsSwitch.svelte';
  import NumberStepper from '../NumberStepper.svelte';
  import KorySelect from '../KorySelect.svelte';
  import { NOTES_AUTOSAVE_OPTIONS } from './panel-utils';

  interface Props {
    /** Close button; the panel focuses it when the pane opens. */
    closeEl?: HTMLButtonElement;
    onClose: () => void;
  }

  let { closeEl = $bindable(undefined), onClose }: Props = $props();
</script>

<aside
  class="absolute inset-y-0 right-0 z-40 w-full max-w-sm overflow-y-auto border-l border-[var(--color-border)] bg-[var(--color-surface-1)] p-5 shadow-2xl shadow-black/40"
  aria-label="Notes editor settings"
>
  <div class="flex items-start justify-between gap-3">
    <div>
      <h3 class="text-sm font-semibold text-[var(--color-text-primary)]">Notes policy</h3>
      <p class="mt-1 text-xs leading-5 text-[var(--color-text-muted)]">
        Long-form saving, storage, attachments, and context.
      </p>
    </div>
    <button
      bind:this={closeEl}
      type="button"
      class="rounded-lg p-1.5 text-[var(--color-text-muted)] hover:bg-[var(--color-surface-3)]"
      onclick={onClose}
      aria-label="Close Notes settings"><X size={16} /></button
    >
  </div>

  <section class="mt-5 border-t border-[var(--color-border)]">
    <SettingsSwitch
      checked={notesStore.settings.autosaveEnabled}
      label="Autosave drafts"
      description={`On saves while editing. When off, only Save or ${formatShortcut('Mod+S')} writes to disk`}
      onchange={() => {
        void notesStore.updateSettings({
          autosaveEnabled: !notesStore.settings.autosaveEnabled,
        });
      }}
      flat
    />
    {#if notesStore.settings.autosaveEnabled}
      <div class="border-t border-[var(--color-border)] py-3">
        <p class="mb-1.5 text-xs font-medium text-[var(--color-text-secondary)]">
          Autosave delay
        </p>
        <KorySelect
          compact
          value={String(notesStore.settings.autosaveDelayMs)}
          options={NOTES_AUTOSAVE_OPTIONS}
          label="Notes autosave delay"
          onchange={(value) => notesStore.updateSettings({ autosaveDelayMs: Number(value) })}
        />
      </div>
    {/if}
  </section>

  <section class="mt-3 border-t border-[var(--color-border)]">
    <SettingsSwitch
      checked={notesStore.settings.noteSizeLimitEnabled}
      label="Note size budget"
      description="Reject oversized writes without truncating the draft"
      onchange={() => {
        void notesStore.updateSettings({
          noteSizeLimitEnabled: !notesStore.settings.noteSizeLimitEnabled,
        });
      }}
      flat
    />
    {#if notesStore.settings.noteSizeLimitEnabled}
      <div class="border-t border-[var(--color-border)] py-3">
        <p class="mb-1.5 text-xs font-medium text-[var(--color-text-secondary)]">
          Maximum note bytes
        </p>
        <NumberStepper
          compact
          value={notesStore.settings.maxNoteBytes}
          min={16384}
          max={5000000}
          step={65536}
          label="Maximum note bytes"
          onchange={(value) => notesStore.updateSettings({ maxNoteBytes: value })}
        />
      </div>
    {/if}
  </section>

  <section class="mt-3 border-t border-[var(--color-border)]">
    <SettingsSwitch
      checked={notesStore.settings.attachmentSizeLimitEnabled}
      label="Attachment size budget"
      description="Enforce a per-file upload limit before reading the payload"
      onchange={() => {
        void notesStore.updateSettings({
          attachmentSizeLimitEnabled: !notesStore.settings.attachmentSizeLimitEnabled,
        });
      }}
      flat
    />
    {#if notesStore.settings.attachmentSizeLimitEnabled}
      <div class="border-t border-[var(--color-border)] py-3">
        <p class="mb-1.5 text-xs font-medium text-[var(--color-text-secondary)]">
          Maximum attachment bytes
        </p>
        <NumberStepper
          compact
          value={notesStore.settings.maxAttachmentBytes}
          min={64000}
          max={100000000}
          step={1000000}
          label="Maximum attachment bytes"
          onchange={(value) => notesStore.updateSettings({ maxAttachmentBytes: value })}
        />
      </div>
    {/if}
    <div class="border-t border-[var(--color-border)] py-3">
      <p class="mb-1.5 text-xs font-medium text-[var(--color-text-secondary)]">
        Attachments per note
      </p>
      <NumberStepper
        compact
        value={notesStore.settings.maxAttachmentsPerNote}
        min={1}
        max={250}
        step={1}
        label="Maximum attachments per note"
        onchange={(value) => notesStore.updateSettings({ maxAttachmentsPerNote: value })}
      />
    </div>
  </section>

  <section class="mt-3 border-y border-[var(--color-border)]">
    <SettingsSwitch
      checked={notesStore.settings.autoIncludeInContext}
      label="Notes in agent context"
      description="Allow explicitly selected notes to enter the active project context"
      onchange={() => {
        void notesStore.updateSettings({
          autoIncludeInContext: !notesStore.settings.autoIncludeInContext,
        });
      }}
      flat
    />
    <div class="border-t border-[var(--color-border)]">
      <SettingsSwitch
        checked={notesStore.settings.maxContextTokensEnabled}
        label="Context budget"
        description="Off includes all selected notes without a token cap"
        onchange={() => {
          void notesStore.updateSettings({
            maxContextTokensEnabled: !notesStore.settings.maxContextTokensEnabled,
          });
        }}
        flat
      />
    </div>
    {#if notesStore.settings.maxContextTokensEnabled}
      <div class="border-t border-[var(--color-border)] py-3">
        <p class="mb-1.5 text-xs font-medium text-[var(--color-text-secondary)]">
          Maximum context tokens
        </p>
        <NumberStepper
          compact
          value={notesStore.settings.maxContextTokens}
          min={100}
          max={100000}
          step={100}
          label="Maximum Notes context tokens"
          onchange={(value) => notesStore.updateSettings({ maxContextTokens: value })}
        />
      </div>
    {/if}
  </section>

  <p class="mt-4 text-[11px] leading-5 text-[var(--color-text-muted)]">
    Even with custom limits disabled, Koryphaios keeps hard 5 MiB note and 100 MB attachment
    safety ceilings.
  </p>
</aside>
