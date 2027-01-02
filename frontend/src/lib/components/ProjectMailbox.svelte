<script lang="ts">
  import { onMount } from 'svelte';
  import { PROJECT_NOTICE, type AgentMessage } from '@koryphaios/shared';
  import { apiFetch } from '$lib/api.svelte';
  import { apiUrl } from '$lib/utils/api-url';
  import { toastStore } from '$lib/stores/toast.svelte';

  let { sessionId }: { sessionId: string } = $props();
  let messages = $state<AgentMessage[]>([]);
  let deciding = $state('');
  const pending = $derived(messages.filter((m) => m.status === 'pending_approval'));

  function relevant(m: AgentMessage, session: string) {
    return (
      (m.fromSessionId === session && m.status === 'pending_approval') ||
      (m.toSessionId === session &&
        m.statusReason === PROJECT_NOTICE.waiting &&
        (m.status === 'queued' || m.status === 'delivered'))
    );
  }

  // Keyed by session in the parent. A stale snapshot cannot overwrite an
  // approval or notification that arrived over the socket during this read.
  onMount(() => {
    const session = sessionId;
    let revision = 0;
    const changes = new Map<string, AgentMessage>();
    let loading = false;
    async function refresh() {
      const start = ++revision;
      changes.clear();
      loading = true;
      try {
        const response = await apiFetch(
          apiUrl('/api/v1/agent-messages?sessionId=' + encodeURIComponent(session)),
          { headers: { 'X-Koryphaios-Session': session } },
        );
        if (!response.ok) return;
        const { data } = await response.json();
        if (revision === start && Array.isArray(data?.messages)) {
          messages = [
            ...changes.values(),
            ...data.messages.filter((m: AgentMessage) => !changes.has(m.id)),
          ].filter((m) => relevant(m, session));
          changes.clear();
        }
      } catch {
        // Reconnect refreshes the durable inbox.
      } finally {
        if (revision === start) {
          loading = false;
          changes.clear();
        }
      }
    }
    function update(event: Event) {
      const { sessionId: key, message } = (
        event as CustomEvent<{ sessionId: string; message: AgentMessage }>
      ).detail;
      if (key !== session || !message?.id) return;
      if (loading) changes.set(message.id, message);
      messages = [message, ...messages.filter((m) => m.id !== message.id)].filter((m) =>
        relevant(m, session),
      );
    }
    window.addEventListener('kory:agent-mail', update);
    window.addEventListener('kory-workspace-refresh', refresh);
    void refresh();
    return () => {
      revision++;
      window.removeEventListener('kory:agent-mail', update);
      window.removeEventListener('kory-workspace-refresh', refresh);
    };
  });

  async function decide(message: AgentMessage, approved: boolean) {
    const session = sessionId;
    if (deciding || message.fromSessionId !== session) return;
    deciding = message.id;
    try {
      const response = await apiFetch(
        apiUrl('/api/v1/agent-messages/' + encodeURIComponent(message.id) + '/approve'),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Koryphaios-Session': session },
          body: JSON.stringify({ approved }),
        },
      );
      if (!response.ok) throw new Error();
      messages = messages.filter((m) => m.id !== message.id);
    } catch {
      toastStore.error('Could not update the message approval.');
    } finally {
      deciding = '';
    }
  }
</script>

{#if messages.length}
  <section aria-label="Project messages" aria-live="polite">
    <header>
      {pending.length ? 'Review outgoing messages' : 'Project updates'}
      <span>{messages.length}</span>
    </header>
    {#each messages as message (message.id)}
      {@const held = message.status === 'pending_approval'}
      <details open={held}>
        <summary>
          <strong>{held ? 'Send to ' + message.toLabel : message.fromLabel}</strong>
          <span>{message.subject}</span>
        </summary>
        <div class="route">
          {message.fromLabel} → {message.toLabel} · Chat {message.toSessionId}
        </div>
        <p>{message.body}</p>
        {#if held}
          <div class="actions">
            <button type="button" disabled={!!deciding} onclick={() => void decide(message, false)}
              >Decline</button
            >
            <button
              type="button"
              class="approve"
              disabled={!!deciding}
              onclick={() => void decide(message, true)}>Approve message</button
            >
          </div>
        {:else}
          <div class="route">
            {message.status === 'queued' ? 'Queued for the agent' : 'Awaiting review by the agent'}
          </div>
        {/if}
      </details>
    {/each}
  </section>
{/if}

<style>
  section {
    font-size: 12px;
    color: var(--color-text-secondary);
    background: var(--color-surface-1);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    padding: 8px 12px;
    margin: 4px 0;
    overflow: auto;
    max-height: min(28vh, 240px);
    overflow-wrap: anywhere;
  }
  header,
  .actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  header,
  strong {
    color: var(--color-text-primary);
    font-weight: 600;
  }
  header span {
    color: var(--color-accent);
  }
  summary {
    padding: 5px 0;
    cursor: pointer;
  }
  summary span {
    margin-left: 6px;
  }
  .route {
    color: var(--color-text-muted);
    font-size: 11px;
  }
  p {
    margin: 6px 0;
    white-space: pre-wrap;
  }
  .actions {
    justify-content: flex-end;
  }
  button {
    padding: 4px 8px;
    color: inherit;
    cursor: pointer;
    border-radius: var(--radius-sm);
  }
  button:hover {
    background: var(--color-surface-2);
  }
  .approve {
    color: var(--color-accent);
    border: 1px solid currentColor;
  }
  button:disabled {
    opacity: 0.5;
    cursor: wait;
  }
</style>
