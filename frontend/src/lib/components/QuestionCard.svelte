<script lang="ts">
  /**
   * The open chat's pending question, docked above its context bar. It never
   * covers the screen or takes focus: the rest of the app stays usable, another
   * chat shows only its own question, and a typed draft stays with its chat.
   */
  import MessageSquare from 'lucide-svelte/icons/message-square';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import ChevronUp from 'lucide-svelte/icons/chevron-up';
  import { wsStore } from '$lib/stores/websocket.svelte';
  import { sessionStore } from '$lib/stores/sessions.svelte';

  const KEEP_CHATTING =
    'Keep chatting. I am not choosing an option yet. Ask a narrower follow up or continue discovery.';

  // Per-question view state, keyed by chat so switching chats loses nothing.
  let drafts = $state<Record<string, string>>({});
  let typing = $state<Record<string, boolean>>({});
  let collapsed = $state<Record<string, boolean>>({});

  const pending = $derived(wsStore.pendingQuestion);
  const key = $derived(
    pending ? `${sessionStore.activeSessionId}:${pending.questionId ?? pending.question}` : '',
  );
  const options = $derived(pending?.options ?? []);
  const showInput = $derived(options.length === 0 || typing[key] === true);
  const isCollapsed = $derived(collapsed[key] === true);

  function select(option: string) {
    // Only an "Other" style entry opens the text box; an option that merely
    // contains the word ("Use another library") is a real answer.
    if (/^\s*(other|something else)\b/i.test(option)) {
      typing[key] = true;
      return;
    }
    submit(option);
  }

  function submit(value: string) {
    const sessionId = sessionStore.activeSessionId;
    if (!sessionId || !value.trim()) return;
    wsStore.sendUserInput(sessionId, value);
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      submit(drafts[key] ?? '');
    } else if (event.key === 'Escape' && options.length > 0) {
      event.stopPropagation();
      typing[key] = false;
    }
  }
</script>

{#if pending}
  <section
    class="question-card"
    data-testid="question-card"
    aria-label={`Question for ${sessionStore.sessions.find((session) => session.id === sessionStore.activeSessionId)?.title ?? 'current chat'}`}
  >
    <div class="flex items-start gap-2.5">
      <MessageSquare size={14} class="mt-0.5 shrink-0 text-[var(--color-accent)]" />
      <p class="question" class:clamped={isCollapsed} aria-live="polite">{pending.question}</p>
      <button
        type="button"
        class="toggle"
        aria-label={isCollapsed ? 'Show answers' : 'Minimize question'}
        aria-expanded={!isCollapsed}
        onclick={() => (collapsed[key] = !isCollapsed)}
      >
        {#if isCollapsed}<ChevronUp size={14} />{:else}<ChevronDown size={14} />{/if}
      </button>
    </div>

    {#if !isCollapsed}
      <div class="mt-2 flex flex-wrap items-center gap-2">
        {#each options as option (option)}
          <button
            type="button"
            class="option"
            class:recommended={/\(recommended\)/i.test(option)}
            onclick={() => select(option)}
          >
            {option}
          </button>
        {/each}
        {#if pending.allowOther && options.length > 0 && !showInput}
          <button type="button" class="quiet" onclick={() => (typing[key] = true)}>
            Custom response
          </button>
        {/if}
        {#if pending.allowKeepChatting !== false}
          <button type="button" class="quiet" onclick={() => submit(KEEP_CHATTING)}>
            Keep chatting
          </button>
        {/if}
      </div>
      {#if showInput}
        <div class="mt-2 flex items-center gap-2">
          <input
            type="text"
            class="answer"
            value={drafts[key] ?? ''}
            oninput={(event) => (drafts[key] = event.currentTarget.value)}
            onkeydown={handleKeydown}
            placeholder="Type your own answer..."
            aria-label="Your answer"
          />
          <button
            type="button"
            class="option recommended"
            disabled={!drafts[key]?.trim()}
            onclick={() => submit(drafts[key] ?? '')}
          >
            Confirm
          </button>
          {#if options.length > 0}
            <button type="button" class="quiet" onclick={() => (typing[key] = false)}>
              Cancel
            </button>
          {/if}
        </div>
      {/if}
    {/if}
  </section>
{/if}

<style>
  .question-card {
    margin: 0.5rem 0.75rem;
    border: 1px solid color-mix(in srgb, var(--color-accent) 45%, var(--color-border));
    border-radius: 0.75rem;
    background: var(--color-surface-2);
    padding: 0.6rem 0.75rem;
  }
  .question {
    min-width: 0;
    max-height: 8rem;
    flex: 1;
    overflow-y: auto;
    overflow-wrap: anywhere;
    white-space: pre-line;
    font-size: 13px;
    line-height: 1.45;
    color: var(--color-text-primary);
  }
  .question.clamped {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .toggle {
    flex-shrink: 0;
    border-radius: 0.35rem;
    padding: 0.15rem;
    color: var(--color-text-muted);
  }
  .toggle:hover {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  .option,
  .quiet {
    max-width: 100%;
    border: 1px solid var(--color-border);
    border-radius: 0.5rem;
    padding: 0.3rem 0.7rem;
    text-align: left;
    font-size: 12px;
    font-weight: 500;
    transition:
      background-color 150ms ease-out,
      border-color 150ms ease-out;
  }
  .option {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  .option:hover:not(:disabled) {
    border-color: var(--color-accent);
  }
  .option.recommended {
    border-color: transparent;
    background: var(--color-accent);
    color: var(--color-on-accent);
  }
  .option:disabled {
    cursor: not-allowed;
    opacity: 0.6;
  }
  .quiet {
    border-color: transparent;
    color: var(--color-text-muted);
  }
  .quiet:hover {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  .answer {
    min-width: 0;
    flex: 1;
    border: 1px solid var(--color-border);
    border-radius: 0.5rem;
    background: var(--color-surface-1);
    padding: 0.3rem 0.6rem;
    font-size: 12px;
    color: var(--color-text-primary);
    outline: none;
  }
  .answer:focus {
    border-color: var(--color-accent);
  }
</style>
