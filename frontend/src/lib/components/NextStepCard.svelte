<script lang="ts">
  /**
   * The agent's pending decision as buttons above the composer. A click sends the
   * answer as an ordinary message; typing instead works as well, and either one
   * retires the card. Dismissal is a per-viewer convenience.
   */
  import X from 'lucide-svelte/icons/x';
  import { isAutoReply, nextStepOptionLabel, nextStepReply } from '@koryphaios/shared';
  import type { NextStepOption } from '@koryphaios/shared';
  import type { FeedEntryLocal } from '$lib/types';
  import { pendingNextStep } from '$lib/utils/pending-next-step';

  interface Props {
    sessionId: string;
    feed: readonly FeedEntryLocal[];
    /** True while a turn runs or the chat waits on another dialog. */
    busy: boolean;
    /** Sends the message; resolves false when it was not accepted. */
    onChoose: (reply: string) => boolean | Promise<boolean>;
    /** Records an agent-authored reply with no new turn. Falls back to
     *  `onChoose` when the host has no such path. */
    onAutoReply?: (reply: string) => boolean | Promise<boolean>;
  }

  let { sessionId, feed, busy, onChoose, onAutoReply }: Props = $props();

  const STORAGE_KEY = 'kory.next-step.dismissed';
  const MAX_REMEMBERED = 100;

  function readDismissed(): string[] {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
      return Array.isArray(saved) ? saved.filter((key) => typeof key === 'string') : [];
    } catch {
      return [];
    }
  }

  let dismissed = $state(readDismissed());
  let sending = $state(false);

  const pending = $derived(busy ? null : pendingNextStep(feed));
  const dismissKey = $derived(pending ? `${sessionId}:${pending.key}` : '');
  const shown = $derived(pending && !dismissed.includes(dismissKey) ? pending : null);

  function dismiss() {
    dismissed = [...dismissed, dismissKey].slice(-MAX_REMEMBERED);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(dismissed));
    } catch {
      // Storage may be unavailable; the card stays dismissed for this view.
    }
  }

  async function choose(option: NextStepOption) {
    if (!shown || sending) return;
    sending = true;
    try {
      const reply = nextStepReply(shown.step, option);
      // An auto reply was written by the agent as the answer itself, so it is
      // recorded in place: no turn, no waiting, nothing to reply to later.
      if (isAutoReply(option) && onAutoReply) await onAutoReply(reply);
      else await onChoose(reply);
    } finally {
      sending = false;
    }
  }
</script>

{#if shown}
  <div class="next-step" data-testid="next-step-card" role="group" aria-label="Suggested next step">
    <div class="flex items-start justify-between gap-3">
      <p class="min-w-0 text-sm text-[var(--color-text-primary)]">{shown.step.question}</p>
      <button type="button" class="dismiss" aria-label="Dismiss suggestion" onclick={dismiss}>
        <X size={14} />
      </button>
    </div>
    <div class="mt-2.5 flex flex-wrap gap-2">
      {#each shown.step.options as option, index (option.label)}
        <button
          type="button"
          class="option"
          class:recommended={index === 0}
          title={index === 0
            ? 'Recommended'
            : isAutoReply(option)
              ? 'Answered instantly, no new turn'
              : undefined}
          disabled={sending}
          onclick={() => void choose(option)}
        >
          {nextStepOptionLabel(option)}
        </button>
      {/each}
    </div>
  </div>
{/if}

<style>
  .next-step {
    margin: 0.5rem 0.75rem;
    border: 1px solid var(--color-border);
    border-radius: 0.75rem;
    background: var(--color-surface-2);
    padding: 0.7rem 0.85rem;
  }
  .dismiss {
    flex-shrink: 0;
    border-radius: 0.35rem;
    padding: 0.15rem;
    color: var(--color-text-muted);
  }
  .dismiss:hover {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  .option {
    border: 1px solid var(--color-border);
    border-radius: 0.5rem;
    background: var(--color-surface-3);
    padding: 0.35rem 0.8rem;
    font-size: 12px;
    font-weight: 500;
    color: var(--color-text-primary);
    transition: filter 150ms ease-out;
  }
  .option.recommended {
    border-color: transparent;
    background: var(--color-accent);
    color: var(--color-on-accent);
  }
  .option:hover:not(:disabled) {
    filter: brightness(1.08);
  }
  .option:disabled {
    cursor: not-allowed;
    opacity: 0.6;
  }
</style>
