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
  import { theme } from '$lib/stores/theme.svelte';
  import { renderChatMarkdown } from '$lib/utils/chat-markdown';
  import {
    expandHtmlSandboxes,
    fitHtmlSandboxes,
    htmlSandboxPlaceholder,
  } from '$lib/utils/html-sandbox';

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
  const themeRenderKey = $derived(theme.renderKey);
  const choices = $derived(
    options.map((option, index) => {
      const label = renderChatMarkdown(option, undefined, themeRenderKey);
      // Legacy labels can include a fenced demo. Keep its raw answer, but
      // never nest an interactive document inside a submit button.
      if (label.includes('<iframe ')) {
        return { option, label: `Choose option ${index + 1}`, preview: label };
      }
      const html = pending?.optionPreviews?.[index];
      const preview = html ? expandHtmlSandboxes(htmlSandboxPlaceholder(html)) : '';
      return { option, label, preview };
    }),
  );
  const hasPreviews = $derived(choices.some((choice) => choice.preview));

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
    class:visual={hasPreviews && !isCollapsed}
    data-testid="question-card"
    data-collapsed={isCollapsed ? 'true' : 'false'}
    aria-label={`Question for ${sessionStore.sessions.find((session) => session.id === sessionStore.activeSessionId)?.title ?? 'current chat'}`}
  >
    <div class="question-body flex items-start gap-2.5">
      <MessageSquare size={14} class="mt-0.5 shrink-0 text-[var(--color-accent)]" />
      <div
        class="question chat-markdown markdown-content"
        class:clamped={isCollapsed}
        aria-live="polite"
        use:fitHtmlSandboxes
      >
        {@html renderChatMarkdown(pending.question, undefined, themeRenderKey)}
      </div>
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
      <div class="question-actions mt-2 flex flex-wrap items-center gap-2">
        <div class="choices" class:gallery={hasPreviews}>
          {#each choices as { option, label, preview }, index (option)}
            <div class="choice">
              {#if preview}
                <div
                  class="option-label preview chat-markdown markdown-content"
                  role="group"
                  aria-label={`Preview ${index + 1}`}
                  use:fitHtmlSandboxes
                >
                  {@html preview}
                </div>
              {/if}
              <button
                type="button"
                class="option"
                class:recommended={/\(recommended\)/i.test(option)}
                onclick={() => select(option)}
              >
                <span class="option-label chat-markdown">{@html label}</span>
              </button>
            </div>
          {/each}
        </div>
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
        <div class="question-input-row mt-2 flex items-center gap-2">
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
    display: flex;
    flex: 0 1 auto;
    flex-direction: column;
    min-height: 0;
    max-height: min(76vh, calc(100vh - 10rem));
    margin: 0.5rem 0.75rem;
    border: 1px solid color-mix(in srgb, var(--color-accent) 45%, var(--color-border));
    border-radius: 0.75rem;
    background: var(--color-surface-2);
    padding: 0.6rem 0.75rem;
  }
  .question-body {
    min-height: 0;
    flex: 0 1 auto;
  }
  .question {
    min-width: 0;
    min-height: 0;
    align-self: stretch;
    flex: 1;
    overflow-y: auto;
    overflow-wrap: anywhere;
    font-size: 13px;
    line-height: 1.45;
    color: var(--color-text-primary);
  }
  .question :global(> :first-child) {
    margin-top: 0;
  }
  .question :global(> :last-child) {
    margin-bottom: 0;
  }
  .question :global(.kory-html-viewport) {
    margin: 0.45rem 0 0.15rem;
  }
  .question :global(.kory-html-viewport:has(> .kory-html-frame--flush)) {
    margin: 0.25rem 0 0.1rem;
  }
  .question.clamped {
    max-height: 1.5em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .question.clamped :global(p) {
    display: inline;
    margin: 0;
  }
  .question.clamped :global(.kory-html-viewport),
  .question.clamped :global(pre),
  .question.clamped :global(table) {
    display: none;
  }
  .choices,
  .choice {
    display: contents;
  }
  .question-card.visual {
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .visual .question-body {
    flex-shrink: 0;
  }
  .choices.gallery {
    display: grid;
    width: 100%;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr));
    gap: 0.75rem;
  }
  .gallery .choice {
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    gap: 0.5rem;
    min-width: 0;
  }
  .gallery .option {
    width: 100%;
    text-align: center;
    overflow-wrap: anywhere;
  }
  .preview {
    display: flex;
    flex-direction: column;
    justify-content: center;
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .preview :global(.kory-html-viewport) {
    margin: 0 auto;
  }
  .question-actions,
  .question-input-row {
    flex-shrink: 0;
  }
  .option-label :global(p) {
    display: inline;
    margin: 0;
  }
  .option-label :global(svg),
  .option-label :global(img) {
    display: inline-block;
    vertical-align: -0.2em;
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
