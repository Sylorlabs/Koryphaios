<script lang="ts">
  import { apiFetch } from '$lib/api.svelte';
  import { apiUrl } from '$lib/utils/api-url';
  import { onDestroy } from 'svelte';

  interface Declaration { revision: string | null; accountId?: string; models: string[]; supported: boolean; }
  interface Props { provider: string; accountId?: string; catalogModelIds: string[];
    onSaved?: (value: { provider: string; accountId?: string; revision: string | null }) => void; }
  let { provider, accountId, catalogModelIds, onSaved }: Props = $props();
  let opened = $state(false);
  let current = $state<Declaration | null>(null);
  let draft = $state<string[]>([]);
  let loading = $state(false);
  let saving = $state(false);
  let error = $state('');
  let notice = $state('');
  let exactId = $state('');
  let stale = $state(false);
  let epoch = 0;
  const scope = $derived(JSON.stringify([provider, accountId ?? '']));
  let choices = $derived([...new Set([...catalogModelIds, ...(current?.models ?? []), ...draft])].sort());
  const validId = (id: string) => id.length > 0 && id.length <= 200 && id.trim() === id && !/[\x00-\x1f\x7f]/.test(id);
  const canAdd = $derived(validId(exactId) && draft.length < 128 && !draft.includes(exactId));
  const changed = $derived(current !== null && JSON.stringify([...draft].sort()) !== JSON.stringify([...current.models].sort()));

  $effect(() => {
    void scope;
    epoch++;
    opened = false; current = null; draft = []; loading = false; saving = false; error = ''; notice = ''; exactId = ''; stale = false;
  });
  onDestroy(() => { epoch++; });

  function parseDeclaration(value: unknown): Declaration {
    const result = value as Partial<Declaration> | null;
    if (!result || (result.accountId ?? '') !== (accountId ?? '') ||
      !(result.revision === null || typeof result.revision === 'string') ||
      typeof result.supported !== 'boolean' || !Array.isArray(result.models) ||
      result.models.some(id => typeof id !== 'string' || !id)) throw new Error('The selected provider account changed. Reload declarations.');
    return {revision:result.revision,accountId:result.accountId,models:[...new Set(result.models)],supported:result.supported};
  }

  function url() { return apiUrl(`/api/providers/${encodeURIComponent(provider)}/custom-image-models`); }
  async function load() {
    if (saving || loading) return;
    const request = ++epoch, captured = scope;
    opened = true; loading = true; error = ''; notice = ''; exactId = ''; stale = false;
    try {
      const response = await apiFetch(url());
      const result = await response.json();
      if (request !== epoch || captured !== scope) return;
      if (!response.ok || !result.ok) throw new Error('Image declaration settings unavailable.');
      current = parseDeclaration(result.data); draft = [...current.models];
    } catch (err) {
      if (request === epoch && captured === scope) { current = null; draft = []; error = err instanceof Error ? err.message : 'Image declaration settings unavailable.'; }
    } finally { if (request === epoch && captured === scope) loading = false; }
  }

  function toggleModel(id: string, checked: boolean) {
    if (!current?.supported || saving || loading || stale) return;
    if (checked && (!validId(id) || draft.length >= 128)) return;
    draft = checked ? [...new Set([...draft, id])] : draft.filter(model => model !== id);
  }

  function addExactId() {
    if (!current?.supported || saving || loading || stale || !canAdd) return;
    draft = [...draft, exactId];
    exactId = '';
  }

  async function save() {
    if (!current?.supported || !changed || saving || loading || stale || draft.length > 128 || draft.some(id => !validId(id))) return;
    const request = ++epoch, captured = scope;
    const body = {expectedRevision:current.revision,...(accountId ? {accountId} : {}),models:[...draft].sort()};
    saving = true; error = ''; notice = '';
    try {
      const response = await apiFetch(url(),{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      const result = await response.json();
      if (request !== epoch || captured !== scope) return;
      if (!response.ok || !result.ok) {
        if (response.status === 409) { stale = true; throw new Error('The account or declaration changed. Reload before saving.'); }
        throw new Error('Declaration refused. Check the exact selected model and endpoint.');
      }
      current = parseDeclaration(result.data); draft = [...current.models];
      notice = 'Owner declaration saved. Inference and entitlement remain unverified.';
      onSaved?.({provider, accountId: current.accountId, revision: current.revision});
    } catch (err) { if (request === epoch && captured === scope) error = err instanceof Error ? err.message : 'Declaration could not be saved.'; }
    finally { if (request === epoch && captured === scope) saving = false; }
  }
</script>

<div class="space-y-2 rounded-md border border-[var(--color-border)] p-2 text-xs">
  <button type="button" class="btn btn-secondary" aria-expanded={opened} onclick={() => { if(opened) opened=false; else if(current) opened=true; else void load(); }}>
    {opened ? 'Hide image declarations' : 'Configure image model declarations'}
  </button>
  {#if opened}
    <p class="text-[var(--color-text-muted)]">Declare exact model IDs for image output through the fixed OpenAI-compatible /images/generations route. Owner-declared capability is not a provider verification, price, or entitlement. Video is not supported by this declaration.</p>
    {#if error}<p role="alert" class="text-[var(--color-error)]">{error}</p>{/if}
    {#if notice}<p role="status" class="text-[var(--color-text-secondary)]">{notice}</p>{/if}
    {#if loading}<p role="status">Reading declarations…</p>
    {:else if current && !current.supported}<p>Image declarations unavailable for this endpoint or account.</p>
    {:else if current?.supported}
      {#each choices as model (model)}
        <label class="flex min-w-0 items-start gap-2 rounded-md px-2 py-1 hover:bg-[var(--color-surface-2)]">
          <input type="checkbox" checked={draft.includes(model)} disabled={saving || stale || (!draft.includes(model) && draft.length >= 128)} onchange={event=>toggleModel(model,event.currentTarget.checked)} />
          <span class="min-w-0 break-all">{model}{#if !catalogModelIds.includes(model)} <span class="text-[var(--color-text-muted)]">(not reported in current catalog; owner assertion)</span>{/if}</span>
        </label>
      {:else}<p>No exact model IDs were reported. You can enter a documented exact model ID below.</p>{/each}
      <label class="block">
        Exact image model ID
        <input class="input w-full" type="text" bind:value={exactId} maxlength="200" disabled={saving || stale} placeholder="Exact ID from your provider" />
      </label>
      <p class="text-[var(--color-text-muted)]">Enter only a model ID you know supports image output via this configured provider’s /images/generations endpoint. This does not add a catalog result or verify model access. Conflicting or excluded models may be refused.</p>
      <button type="button" class="btn btn-secondary" disabled={!canAdd || saving || stale} onclick={addExactId}>Add exact model ID</button>
      <button type="button" class="btn btn-primary" disabled={!changed || saving || stale || draft.length > 128 || draft.some(id=>!validId(id))} onclick={save}>{saving ? 'Saving…' : 'Save image declarations'}</button>
    {/if}
    <button type="button" class="btn btn-secondary" disabled={saving || loading} onclick={load}>Reload declarations</button>
  {/if}
</div>
