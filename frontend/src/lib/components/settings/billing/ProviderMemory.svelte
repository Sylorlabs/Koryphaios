<script lang="ts">
  import type { ProviderMemoryAccount, ProviderMemoryEntry } from '@koryphaios/shared';
  import { tick } from 'svelte';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import ProviderIcon from '../../icons/ProviderIcon.svelte';
  import { apiFetch } from '$lib/api.svelte';
  import { onRealtimeEvent } from '$lib/stores/realtime-bus';
  import { apiUrl } from '$lib/utils/api-url';

  let {
    revision,
    getProviderDisplayLabel,
  }: {
    revision: unknown;
    getProviderDisplayLabel: (provider: string) => string;
  } = $props();

  const route = '/api/billing/provider-memory';
  const sourceNames = {
    user: 'Your note',
    agent: 'Agent note',
    runtime: 'Request',
    api: 'Balance',
    cli: 'Subscription',
  } satisfies Record<ProviderMemoryEntry['source'], string>;
  const date = (ms: number) => new Date(ms).toLocaleString();
  let accounts = $state<ProviderMemoryAccount[]>([]);
  let editing = $state<{ accountRef: string; id?: string; body: string } | null>(null);
  let noteInput = $state<HTMLTextAreaElement>();
  let pendingClear = $state('');
  let clearTrigger: HTMLButtonElement;
  let cancelClearButton = $state<HTMLButtonElement>();
  let saving = $state(false);
  let error = $state('');
  let loadedAt = $state(0);
  let sequence = 0;

  async function load() {
    const index = ++sequence;
    try {
      const response = await apiFetch(apiUrl(route));
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (index !== sequence) return;
      if (!Array.isArray(data.accounts)) throw new Error();
      accounts = data.accounts;
      loadedAt = Date.now();
      error = '';
    } catch {
      if (index === sequence) error = 'Could not read provider memory.';
    }
  }

  $effect(() => {
    // Follow the dashboard's existing summary and live billing refreshes.
    void revision;
    void load();
  });

  $effect(() =>
    onRealtimeEvent('desktop.settings.updated', ({ payload }) => {
      if ((payload as { scope?: string } | null)?.scope === 'providerMemory') void load();
    }),
  );

  async function edit(account: ProviderMemoryAccount, entry?: ProviderMemoryEntry) {
    pendingClear = '';
    editing = { accountRef: account.accountRef, id: entry?.id, body: entry?.body ?? '' };
    await tick();
    noteInput?.focus();
  }

  function cancelEdit() {
    const summary = noteInput?.closest('details')?.querySelector('summary');
    editing = null;
    summary?.focus();
  }

  async function requestClear(id: string, trigger: HTMLButtonElement) {
    pendingClear = id;
    clearTrigger = trigger;
    await tick();
    cancelClearButton?.focus();
  }

  function cancelClear() {
    pendingClear = '';
    clearTrigger?.focus();
  }

  function entryIsStale(account: ProviderMemoryAccount, id?: string) {
    return id !== undefined && !account.entries.some((entry) => entry.id === id);
  }

  async function save(account: ProviderMemoryAccount, id: string | undefined, body: string) {
    if (saving || entryIsStale(account, id)) return;
    saving = true;
    try {
      const response = await apiFetch(apiUrl(route), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: account.provider,
          accountRef: account.accountRef,
          id,
          body,
        }),
      });
      if (!response.ok) {
        if (response.status === 409) await load();
        throw new Error();
      }
      editing = null;
      pendingClear = '';
      await load();
    } catch {
      error =
        'Could not save. Refresh to check for a newer observation. Each account can have up to 16 notes.';
    } finally {
      saving = false;
    }
  }
</script>

<section
  aria-label="Provider memory"
  class="billing-panel space-y-3 rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface-2)] p-4"
>
  <div class="flex flex-wrap items-center justify-between gap-2">
    <h3 class="text-sm font-semibold text-[var(--color-text-primary)]">Provider memory</h3>
    <button type="button" disabled={saving} onclick={load}>Reload</button>
  </div>
  <p class="text-xs leading-relaxed text-[var(--color-text-secondary)]">
    Connected accounts only. Agents can read these notes across chats. Keep secrets and personal
    details out. Editing an observation saves a note. A later report can add new evidence.
  </p>
  {#if error}<p role="alert" class="text-xs text-[var(--color-text-secondary)]">{error}</p>{/if}
  {#if !error && !accounts.length}
    <p class="text-xs text-[var(--color-text-muted)]">
      {loadedAt ? 'No connected accounts in this view.' : 'Loading accounts…'}
    </p>
  {/if}
  {#each accounts as account (account.accountRef)}
    {@const latest = account.entries[0]}
    <details class="rounded-xl border border-[var(--color-border)]">
      <summary class="flex cursor-pointer items-center gap-2 rounded-xl px-4 py-3 text-xs">
        <ProviderIcon provider={account.provider} size={16} />
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <strong class="text-[var(--color-text-primary)]"
              >{getProviderDisplayLabel(account.provider)}</strong
            >
            <span class="text-[var(--color-text-muted)]"
              >{account.label || (account.active ? 'Current account' : 'Account')} · {account.accountRef.slice(
                0,
                8,
              )}</span
            >
          </div>
          {#if latest}
            <p class="mt-1 truncate text-[var(--color-text-secondary)]">
              {#if latest.expiresAt && latest.expiresAt <= loadedAt}Earlier ·
              {/if}{latest.body}
            </p>
          {/if}
        </div>
        <span class="text-[var(--color-text-muted)]"
          >{latest ? account.entries.length : 'Add note'}</span
        >
        <ChevronDown size={14} class="chevron shrink-0" />
      </summary>
      <div class="space-y-3 border-t border-[var(--color-border)] px-4 py-3 text-xs">
        {#each account.entries as entry (entry.id)}
          <div>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-[11px] text-[var(--color-text-muted)]">
                {sourceNames[entry.source]} · {date(entry.observedAt)}
                {#if entry.expiresAt}
                  · {entry.expiresAt <= loadedAt ? 'Stale since' : 'Recheck after'}
                  {date(entry.expiresAt)}
                {/if}
              </span>
              <div class="flex flex-wrap items-center gap-1.5">
                {#if pendingClear === entry.id}
                  <button
                    type="button"
                    bind:this={cancelClearButton}
                    disabled={saving}
                    onclick={cancelClear}>Cancel</button
                  >
                {:else}
                  <button type="button" disabled={saving} onclick={() => void edit(account, entry)}
                    >Edit</button
                  >
                {/if}
                <button
                  type="button"
                  disabled={saving}
                  onclick={(event) => {
                    if (pendingClear === entry.id) void save(account, entry.id, '');
                    else void requestClear(entry.id, event.currentTarget);
                  }}>{pendingClear === entry.id ? 'Confirm clear' : 'Clear'}</button
                >
              </div>
            </div>
            <p class="mt-1 break-words leading-relaxed text-[var(--color-text-secondary)]">
              {entry.body}
            </p>
          </div>
        {/each}
        {#if editing && editing.accountRef === account.accountRef}
          {@const stale = entryIsStale(account, editing.id)}
          <textarea
            class="w-full resize-y rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-1)] p-2 text-[var(--color-text-primary)]"
            aria-label="Account note"
            placeholder="For example, only use the free tier for testing."
            maxlength="500"
            rows="3"
            bind:this={noteInput}
            bind:value={editing.body}
            disabled={saving}
          ></textarea>
          {#if stale}
            <p role="status" class="text-[var(--color-text-secondary)]">
              This entry changed or was cleared. Your draft is still here.
            </p>
          {/if}
          <div class="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={saving || stale || !editing.body.trim()}
              onclick={() => editing && save(account, editing.id, editing.body)}>Save note</button
            >
            <button type="button" disabled={saving} onclick={cancelEdit}>Cancel</button>
            <span class="ml-auto text-[var(--color-text-muted)]">{editing.body.length}/500</span>
          </div>
        {:else}
          <button type="button" disabled={saving} onclick={() => void edit(account)}>Add note</button>
        {/if}
      </div>
    </details>
  {/each}
</section>

<style>
  button {
    min-height: 28px;
    padding: 2px 8px;
    border: 1px solid var(--color-border);
    border-radius: 6px;
    background: var(--color-surface-1);
    color: var(--color-text-primary);
    font-size: 12px;
    font-weight: 600;
    line-height: 1.3;
    cursor: pointer;
  }
  button:hover:not(:disabled) {
    border-color: var(--color-border-bright);
    background: var(--color-surface-3);
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  button:focus-visible,
  summary:focus-visible {
    outline: 2px solid var(--color-text-primary);
    outline-offset: 1px;
  }
  textarea:focus {
    border-color: var(--color-text-primary);
    box-shadow: 0 0 0 1px var(--color-text-primary);
  }
  summary::-webkit-details-marker {
    display: none;
  }
  details[open] summary :global(.chevron) {
    transform: rotate(180deg);
  }
</style>
