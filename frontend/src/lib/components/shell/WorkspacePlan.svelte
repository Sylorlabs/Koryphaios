<script lang="ts">
  import ListChecks from 'lucide-svelte/icons/list-checks';
  import Plus from 'lucide-svelte/icons/plus';
  import ChecklistList from '../ChecklistList.svelte';
  import { checklistStore } from '$lib/stores/checklists.svelte';
  import { renderChatMarkdown } from '$lib/utils/chat-markdown';

  let {
    sessionId,
    text,
    ready,
    approve,
    busy,
  }: {
    sessionId: string;
    text: string;
    ready: boolean;
    approve: () => Promise<void>;
    busy: boolean;
  } = $props();
  const lists = $derived(checklistStore.activeFor(sessionId));
  let title = $state('');
  let saving = $state(false);
  $effect(() => { if (sessionId) void checklistStore.refresh(sessionId); });
  async function create() {
    if (!title.trim() || saving) return;
    saving = true;
    try {
      if (await checklistStore.create({ sessionId, title: title.trim() })) title = '';
    } finally {
      saving = false;
    }
  }
</script>

<div class="plan">
  <div class="page">
    <header>
      <ListChecks size={17} />
      <h2>Plan</h2>
      {#if ready}
        <button
          class="approve"
          type="button"
          disabled={busy || saving}
          onclick={async () => {
            saving = true;
            try {
              await approve();
            } finally {
              saving = false;
            }
          }}>Approve and implement</button
        >
      {/if}
    </header>
    {#each lists as checklist (checklist.id)}
      <div class="list"><ChecklistList {checklist} {sessionId} /></div>
    {/each}
    {#if !lists.length && !text}
      <p>
        Plans and checklists for this chat will appear here. You can also start a checklist of your
        own.
      </p>
    {/if}
    <form
      onsubmit={(e) => {
        e.preventDefault();
        void create();
      }}
    >
      <input
        aria-label="Checklist title"
        placeholder="New checklist"
        bind:value={title}
        maxlength={160}
      />
      <button
        type="submit"
        disabled={saving || !title.trim()}
        title="Create checklist"
        aria-label="Create checklist"><Plus size={16} /></button
      >
    </form>
    {#if text}
      <article class="markdown-content">
        {@html renderChatMarkdown(text.replace(/\x3c!--\s*KORY_PLAN_(?:READY|OPEN)\s*-->/g, ''))}
      </article>
    {/if}
  </div>
</div>

<style>
  .plan {
    height: 100%;
    overflow: auto;
  }
  .page {
    max-width: 780px;
    margin: auto;
    padding: 22px clamp(16px, 4%, 40px) 42px;
    color: var(--color-text-primary);
  }
  header,
  form {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  header {
    margin-bottom: 20px;
  }
  h2 {
    font-size: 16px;
    font-weight: 600;
    margin: 0;
  }
  p {
    color: var(--color-text-muted);
    font-size: 13px;
    line-height: 1.6;
    margin-bottom: 16px;
  }
  form {
    margin-bottom: 22px;
    padding: 4px 6px 4px 12px;
    border-radius: 10px;
    background: var(--color-surface-2);
  }
  form:focus-within {
    outline: 1px solid var(--color-accent);
  }
  input {
    background: transparent;
    min-width: 0;
    flex: 1;
    outline: none;
    font-size: 13px;
  }
  button {
    display: grid;
    place-items: center;
    height: 28px;
    min-width: 28px;
    border-radius: 7px;
  }
  button:hover {
    background: var(--color-surface-3);
  }
  button:disabled {
    opacity: 0.45;
  }
  .approve {
    padding: 0 12px;
    font-size: 12px;
    margin-left: auto;
    background: var(--color-accent);
    color: var(--color-on-accent);
  }
  .list {
    margin-bottom: 16px;
  }
  article {
    font-size: 14px;
    line-height: 1.65;
    overflow-wrap: anywhere;
  }
  article :global(pre) {
    white-space: pre-wrap;
  }
  article :global(table) {
    display: block;
    overflow-x: auto;
  }
</style>
