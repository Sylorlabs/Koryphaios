<script lang="ts">
  import type { DesktopBackground, DesktopCustomization } from '@koryphaios/shared';
  import { desktopCustomization } from '$lib/stores/desktop-customization.svelte';
  import { apiFetch } from '$lib/api.svelte';
  import { apiUrl } from '$lib/utils/api-url';
  import DesktopButtonFace from './DesktopButtonFace.svelte';
  import DesktopBackdrop from './DesktopBackdrop.svelte';
  import KorySelect from './KorySelect.svelte';

  let busy = $state(false);
  let error = $state('');
  let snapshot = $derived(desktopCustomization.state);
  const sectionNames: Record<keyof DesktopCustomization,string> = {
    composer:'Composer', home:'Home', accent:'Accent', providerIcons:'Provider icons', buttons:'Custom actions',background:'Chat background',
  };
  let active = $derived(Object.keys(snapshot.current) as (keyof DesktopCustomization)[]);
  let clips = $state<{value:string;label:string}[]>([]);
  let loading = $state(false);
  type BackgroundChoice = Exclude<DesktopBackground['kind'], 'video'> | 'default' | 'gallery';
  type Draft = { choice: BackgroundChoice; historyId: string };
  // No draft means the selector follows the authoritative saved background,
  // including late hydration, remote edits, undo, and reopening Settings.
  let draft = $state<Draft>();
  const saved = $derived(snapshot.current.background);
  const savedChoice: BackgroundChoice = $derived(
    saved?.kind === 'video' ? 'gallery' : saved?.kind ?? 'default',
  );
  const choice = $derived(draft?.choice ?? savedChoice);
  const historyId = $derived(draft?.historyId ?? (saved?.kind === 'video' ? saved.historyId : ''));
  const options = [
    { value: 'default', label: 'Default background', description: 'Use your existing theme or welcome image' },
    { value: 'aquarium', label: 'Code aquarium', description: 'A quiet shoal of little swimmers' },
    { value: 'stars', label: 'Stars', description: 'Soft drifting points of light' },
    { value: 'glyphs', label: 'Floating code', description: 'Code symbols moving slowly upward' },
    { value: 'aurora', label: 'Aurora veil', description: 'Layered polar light in mint, violet and blue' },
    { value: 'orbital', label: 'Orbital atlas', description: 'Fine planetary rings and moving satellites' },
    { value: 'tidal', label: 'Tidal contours', description: 'Flowing depth lines with an ocean-blue wash' },
    { value: 'gallery', label: 'Video from gallery', description: 'A video saved on this device' },
  ] satisfies {value: BackgroundChoice; label: string; description: string}[];
  const preview: DesktopBackground | undefined = $derived(
    !draft ? saved
      : draft.choice === 'default' ? undefined
      : draft.choice === 'gallery' ? draft.historyId ? {kind:'video',historyId:draft.historyId} : undefined
      : {kind:draft.choice},
  );
  const galleryOptions = $derived(
    historyId && !clips.some((clip) => clip.value === historyId)
      ? [{value:historyId,label:'Saved gallery video'}, ...clips]
      : clips,
  );
  const activeLabel = $derived(options.find((option) => option.value === savedChoice)?.label ?? 'Default background');

  function selectBackground(value: string) {
    const option = options.find((item) => item.value === value);
    if (!option) return;
    // Choosing the existing kind restores its exact saved options; never strip
    // the user's custom color, speed, opacity, count or gallery selection.
    draft = option.value === savedChoice ? undefined : {choice:option.value,historyId:''};
    error = '';
  }
  function selectVideo(value: string) {
    draft = saved?.kind === 'video' && saved.historyId === value
      ? undefined
      : {choice:'gallery', historyId:value};
  }

  $effect(() => {
    if (choice !== 'gallery') return;
    const controller = new AbortController();
    loading = true;
    clips = [];
    error = '';
    void (async () => {
      try {
        const response = await apiFetch(apiUrl('/api/video/history?limit=24'), {signal:controller.signal});
        const result = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok || !Array.isArray(result.data)) throw new Error();
        clips = result.data.map(({id, ts, duration, resolution}: {id:string;ts:number;duration?:string;resolution?:string}) => ({
          value:id,
          label:[new Date(ts).toLocaleString(), duration, resolution].filter(Boolean).join(' · '),
        }));
        // The stored gallery ID may be outside the current list page; retain it.
        if (!historyId && clips[0]) selectVideo(clips[0].value);
      } catch {
        if (!controller.signal.aborted) error = 'Could not load videos from this gallery.';
      } finally {
        if (!controller.signal.aborted) loading = false;
      }
    })();
    return () => controller.abort();
  });

  async function save(action: 'reset' | 'undo' | 'apply', section?: keyof DesktopCustomization) {
    if (busy) return;
    busy = true;
    error = '';
    try {
      const response = await apiFetch(apiUrl('/api/desktop-ui/customization'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          revision: snapshot.revision,
          patch: action === 'apply' ? section ? {[section]:null} : { background: preview ?? null } : undefined,
        }),
      });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.error || 'Desktop change failed.');
      desktopCustomization.apply(result.data.customization);
      if (!section || section === 'background') draft = undefined;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Could not update desktop settings.';
    } finally {
      busy = false;
    }
  }
</script>

<section aria-labelledby="desktop-customization-heading">
  <h3
    id="desktop-customization-heading"
    class="text-sm font-semibold text-[var(--color-text-primary)]"
  >
    Desktop customizations
  </h3>
  <p class="mt-1 text-[13px] text-[var(--color-text-muted)]">
    Ask Kory to restyle the composer, add a draft button, change a provider icon or use a gallery
    video as your backdrop. Changes apply across chats on this device. Set access under Agent
    behavior → Permissions.
  </p>
  <div class="mt-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-1)] p-4">
    <div
      class="relative mb-3 h-44 overflow-hidden rounded-lg bg-[var(--color-surface-0)]"
      aria-label="Chat background preview"
    >
      {#if preview}<DesktopBackdrop background={preview} />{/if}
      <div class="absolute inset-x-4 top-3 flex items-center justify-between gap-3 text-xs">
        <span class="rounded-md bg-[var(--color-surface-0)] px-2 py-1 text-[var(--color-text-secondary)]">Chat preview</span>
        <span class="rounded-md bg-[var(--color-surface-0)] px-2 py-1 text-[var(--color-text-muted)]">{draft ? 'Not applied' : 'Active'}</span>
      </div>
      <div
        class="absolute inset-x-4 bottom-3 rounded-lg border px-3 py-2 text-xs text-[var(--color-text-primary)]"
        style:border-radius={snapshot.current.composer?.radius == null
          ? undefined
          : snapshot.current.composer.radius + 'px'}
        style:border-color={snapshot.current.composer?.border ?? 'var(--color-border)'}
        style:background={snapshot.current.composer?.tint
          ? `color-mix(in srgb, ${snapshot.current.composer.tint} 16%, var(--color-surface-1))`
          : 'var(--color-surface-1)'}
      >
        <p class="truncate">{snapshot.current.composer?.placeholder ?? 'Message Kory'}</p>
        {#if snapshot.current.buttons?.length}
          <div class="mt-1 flex gap-1 overflow-hidden">
            {#each snapshot.current.buttons as button}
              <DesktopButtonFace {button} />
            {/each}
          </div>
        {/if}
      </div>
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <KorySelect
        compact
        label="Preview chat background"
        value={choice}
        {options}
        disabled={busy}
        onchange={selectBackground}
      />
      {#if choice === 'gallery'}
        {#if loading}
          <span role="status" class="text-xs text-[var(--color-text-muted)]">Loading videos…</span>
        {:else if galleryOptions.length}
          <KorySelect compact label="Gallery video" options={galleryOptions} value={historyId} disabled={busy} onchange={selectVideo} />
        {:else if !error}
          <span role="status" class="text-xs text-[var(--color-text-muted)]">Your video gallery is empty.</span>
        {/if}
      {/if}
      <button type="button" class="apply-button" disabled={busy || !draft || (choice === 'gallery' && !historyId)} onclick={() => save('apply')}
        >Apply background</button
      >
      <button type="button" disabled={busy || !snapshot.previous} onclick={() => save('undo')}
        >Undo last change</button
      >
      <button type="button" disabled={busy || !active.length} onclick={() => save('reset')}
        >Clear customizations</button
      >
    </div>
    <p class="mt-2 text-xs text-[var(--color-text-muted)]">Active: {activeLabel}</p>
    {#if active.length}
      <details class="mt-3 text-xs text-[var(--color-text-secondary)]">
        <summary class="cursor-pointer">View active overrides ({active.length})</summary>
        <ul class="mt-2 divide-y divide-[var(--color-border)]">
          {#each active as section (section)}
            <li class="flex flex-wrap items-center justify-between gap-2 py-2">
              <span>{sectionNames[section]}</span>
              <button type="button" disabled={busy} aria-label={'Reset ' + sectionNames[section]} onclick={() => save('apply',section)}>Reset</button>
            </li>
          {/each}
        </ul>
        <details>
          <summary class="cursor-pointer">View values</summary>
          <pre class="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words">{JSON.stringify(snapshot.current,null,2)}</pre>
        </details>
      </details>
    {/if}
    {#if error}<p class="mt-2 text-xs text-[var(--color-error)]" role="alert">{error}</p>{/if}
  </div>
</section>

<style>
  button {
    border: 1px solid var(--color-border);
    background: var(--color-surface-2);
    color: var(--color-text-primary);
    padding: 0.45rem 0.65rem;
    border-radius: 0.5rem;
    font-size: 0.75rem;
  }
  .apply-button {
    background: var(--color-accent);
    color: var(--color-on-accent);
    border-color: transparent;
  }
  button:hover:enabled {
    border-color: var(--color-accent);
  }
  button:disabled {
    opacity: 0.5;
  }
</style>
