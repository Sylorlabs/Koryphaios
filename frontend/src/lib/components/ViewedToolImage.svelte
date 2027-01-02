<script lang="ts">
  import { apiFetch } from '$lib/api.svelte';
  import { apiUrl } from '$lib/utils/api-url';
  let { sessionId, archiveId, name, onZoom }: {
    sessionId?: string;
    archiveId?: string;
    name: string;
    onZoom?: (url: string) => void;
  } = $props();

  let url = $state('');
  let loading = $state(false);
  let error = $state('');
  let retry = $state(0);
  let decoded = $state(false);

  $effect(() => {
    const owner = sessionId;
    const archive = archiveId;
    void retry;
    let active = true;
    let objectUrl = '';
    const controller = new AbortController();
    loading = false; decoded = false; error = ''; url = '';
    if (!owner || !archive || !/^cx_\d+$/.test(archive)) {
      error = 'This tool result has no saved image reference.';
    } else {
      loading = true;
      void (async () => {
        try {
          const response = await apiFetch(apiUrl(`/api/sessions/${encodeURIComponent(owner)}/context/${encodeURIComponent(archive)}/image`), {
            headers: { 'X-Koryphaios-Session': owner }, signal: controller.signal,
          });
          if (!response.ok) throw new Error('The saved image is unavailable. It may still be recording.');
          const blob = await response.blob();
          if (!['image/png','image/jpeg','image/webp','image/gif'].includes(blob.type) || !blob.size || blob.size > 10_500_000) throw new Error('Invalid saved image.');
          if (!active) return;
          objectUrl = URL.createObjectURL(blob);
          url = objectUrl;
        } catch (cause) {
          if (active && !controller.signal.aborted) {
            error = cause instanceof Error ? cause.message : 'Could not load the saved image.';
            loading = false;
          }
        }
      })();
    }
    return () => {
      active = false;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  });
</script>

<div class="viewed-image" data-testid="viewed-tool-image">
  <div class="label"><strong>Viewed image</strong> <span title={name}>{name}</span></div>
  {#if error}
    <div class="placeholder" role="alert">{error}
      {#if sessionId && archiveId}<button type="button" onclick={() => retry++}>Retry image</button>{/if}
    </div>
  {:else}
    <button type="button" class="preview" disabled={!decoded || !url} aria-label={`Zoom viewed image ${name}`} onclick={(event) => { event.stopPropagation(); if (url && decoded) onZoom?.(url); }}>
      {#if loading && !decoded}<span class="placeholder" role="status">Loading viewed image…</span>{/if}
      {#if url}<img src={url} alt={`Viewed image: ${name}`} class:pending={!decoded}
        onload={() => { decoded = true; loading = false; }}
        onerror={() => { error = 'The saved image could not be decoded.'; loading = false; }}
      />{/if}
    </button>
  {/if}
</div>
<style>
  .viewed-image { display:flex; flex-direction:column; gap:4px; margin-top:4px; min-width:0; }
  .label { display:flex; gap:6px; font-size:11px; color:var(--color-text-secondary); }
  .label span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .preview { align-self:flex-start; max-width:min(420px,100%); min-width:min(180px,100%); border:1px solid var(--color-border); border-radius:var(--radius-xl); overflow:hidden; background:var(--color-surface-1); cursor:zoom-in; }
  .preview:disabled { cursor:default; }
  .preview img { display:block; max-width:100%; height:auto; max-height:70vh; object-fit:contain; }
  .preview img.pending { position:absolute; width:1px; height:1px; opacity:0; }
  .placeholder { padding:12px; min-height:52px; display:flex; flex-wrap:wrap; align-items:center; gap:8px; color:var(--color-text-muted); font-size:var(--text-xs); }
  .placeholder button { color:var(--color-accent); text-decoration:underline; }
</style>
