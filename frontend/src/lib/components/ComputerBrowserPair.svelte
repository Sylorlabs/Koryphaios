<script lang="ts">
  import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { copyText } from '$lib/utils/clipboard';
  import { apiUrl } from '$lib/utils/api-url';
  let busy = $state(false);
  let message = $state('');
  const sessionId = $derived(sessionStore.activeSessionId);

  async function pair() {
    const owner = sessionId;
    if (!owner || busy) return;
    busy = true;
    message = '';
    try {
      const url = new URL(apiUrl('/api/v1/computer-use/browser/connect'), location.href);
      if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
        message = 'Open the local desktop app to connect a tab.';
        return;
      }
      const response = await apiFetch(apiUrl('/api/v1/computer-use/browser/pair'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: owner }),
      });
      const body = await parseJsonResponse<{ ok: boolean; data?: { code: string } }>(response);
      if (!response.ok || !body.ok || !body.data?.code || sessionId !== owner) throw new Error();
      url.hash = body.data.code;
      await copyText(url.href);
      message = 'Link copied. Paste it into the extension within two minutes.';
    } catch {
      message = 'Could not copy a pairing link. Check your active chat and clipboard access.';
    } finally {
      busy = false;
    }
  }
</script>

<section aria-label="Personal browser tab">
  <div>
    <strong>Personal browser tab</strong>
    <p>
      Install the Koryphaios Chromium extension, then connect one tab to the current chat. Only
      paste this private link into the extension.
    </p>
  </div>
  <button type="button" disabled={!sessionId || busy} onclick={pair}
    >{busy ? 'Copying…' : 'Copy pairing link'}</button
  >
  {#if !sessionId}<p>Open a chat first.</p>{:else if message}<p role="status">{message}</p>{/if}
</section>

<style>
  section {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 16px;
    padding: 12px 0;
    color: var(--color-text-primary);
    font-size: var(--text-sm);
  }
  div {
    flex: 1 1 230px;
  }
  section > p {
    width: 100%;
  }
  p {
    color: var(--color-text-secondary);
    margin: 6px 0;
    line-height: 1.45;
  }
  button {
    margin-inline-start: auto;
    padding: 6px 10px;
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    background: var(--color-surface-2);
  }
  button:enabled:hover {
    border-color: var(--color-accent);
  }
  button:disabled {
    opacity: 0.5;
  }
</style>
