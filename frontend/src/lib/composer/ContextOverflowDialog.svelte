<script lang="ts">
  import { formatContextSize } from '$lib/utils/composer-format';

  interface Props {
    /** Model label plus the window it cannot fit and the tokens currently used. */
    warning: { label: string; window: number; used: number };
    onSwitchModel: () => void;
    onManualPrune: () => void;
    onAgentPrune: () => void;
    onCompact: () => void;
    onNewChat: () => void;
    onCancel: () => void;
  }

  let {
    warning,
    onSwitchModel,
    onManualPrune,
    onAgentPrune,
    onCompact,
    onNewChat,
    onCancel,
  }: Props = $props();
</script>

<div
  class="fixed inset-0 z-[95] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
>
  <div
    class="max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-y-auto rounded-2xl border p-6 shadow-2xl"
    style="background: var(--color-surface-2); border-color: var(--color-border);"
    role="alertdialog"
    aria-label="Context too large for model"
  >
    <h3 class="text-base font-semibold mb-2" style="color: var(--color-text-primary);">
      Context won't fit
    </h3>
    <p class="text-sm mb-5 leading-relaxed" style="color: var(--color-text-secondary);">
      This session uses ~{formatContextSize(warning.used)} tokens, but
      <span class="font-medium" style="color: var(--color-text-primary);">{warning.label}</span>
      has a ~{formatContextSize(warning.window)} window.
    </p>
    <div class="flex flex-col gap-2">
      <button
        type="button"
        class="w-full rounded-xl border px-4 py-2.5 text-sm font-medium text-left transition-colors hover:bg-[var(--color-surface-3)]"
        style="border-color: var(--color-accent); color: var(--color-text-primary);"
        onclick={onSwitchModel}
      >
        Switch with recent turns and a summary
        <span class="block text-xs mt-0.5" style="color: var(--color-text-muted);"
          >Summarize older turns to fit the new window. The full chat stays available.</span
        >
      </button>
      <button
        type="button"
        class="w-full rounded-xl border px-4 py-2.5 text-sm font-medium text-left transition-colors hover:bg-[var(--color-surface-3)]"
        style="border-color: var(--color-border); color: var(--color-text-primary);"
        onclick={onCompact}
      >
        Compact before switching
        <span class="block text-xs mt-0.5" style="color: var(--color-text-muted);"
          >Summarize the conversation with the current model, then choose the smaller model.</span
        >
      </button>
      <button
        type="button"
        class="w-full rounded-xl border px-4 py-2.5 text-sm font-medium text-left transition-colors hover:bg-[var(--color-surface-3)]"
        style="border-color: var(--color-border); color: var(--color-text-primary);"
        onclick={onManualPrune}
      >
        Prune manually
        <span class="block text-xs mt-0.5" style="color: var(--color-text-muted);"
          >Hide bulky tool outputs from the agent yourself, then switch.</span
        >
      </button>
      <button
        type="button"
        class="w-full rounded-xl border px-4 py-2.5 text-sm font-medium text-left transition-colors hover:bg-[var(--color-surface-3)]"
        style="border-color: var(--color-border); color: var(--color-text-primary);"
        onclick={onAgentPrune}
      >
        Ask the agent to prune
        <span class="block text-xs mt-0.5" style="color: var(--color-text-muted);"
          >The current agent trims its own context below the new limit.</span
        >
      </button>
      <button
        type="button"
        class="w-full rounded-xl border px-4 py-2.5 text-sm font-medium text-left transition-colors hover:bg-[var(--color-surface-3)]"
        style="border-color: var(--color-border); color: var(--color-text-primary);"
        onclick={onNewChat}
      >
        Start a new chat
        <span class="block text-xs mt-0.5" style="color: var(--color-text-muted);"
          >Fresh session on the new model.</span
        >
      </button>
      <button
        type="button"
        class="w-full rounded-xl px-4 py-2 text-xs font-medium transition-colors hover:bg-[var(--color-surface-3)]"
        style="color: var(--color-text-muted);"
        onclick={onCancel}
      >
        Cancel
      </button>
    </div>
  </div>
</div>
