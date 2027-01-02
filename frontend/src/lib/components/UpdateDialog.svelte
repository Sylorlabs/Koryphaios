<script lang="ts">
  import { updater } from '$lib/stores/updater.svelte';
  import Download from 'lucide-svelte/icons/download';
  import ExternalLink from 'lucide-svelte/icons/external-link';
  import Loader2 from 'lucide-svelte/icons/loader-2';
  import AlertCircle from 'lucide-svelte/icons/alert-circle';
  import { tick } from 'svelte';

  let installing = $state(false);
  let reviewing = $state(false);
  let offer = $derived(updater.dialogOffer);
  let offerChanged = $derived(
    !!offer && (
      !updater.updateAvailable ||
      offer.version !== updater.updateInfo?.version ||
      offer.notes !== updater.updateInfo?.notes ||
      offer.pubDate !== updater.updateInfo?.pubDate
    ),
  );
  let dialogElement = $state<HTMLElement>();
  let previouslyFocused: HTMLElement | null = null;

  $effect(() => {
    if (!updater.dialogOpen) return;
    previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    void tick().then(() => dialogElement?.focus());
    return () => previouslyFocused?.focus();
  });

  async function handleInstall() {
    const version = offer?.version;
    if (installing || reviewing || offerChanged || !version || updater.error) return;
    installing = true;
    try {
      const ok = await updater.installUpdateAndRestart(version);
      // On success the app restarts (Linux/macOS) or the installer relaunches
      // (Windows), so we usually never reach here. If we do and it failed,
      // the error is already in updater.error — the finally block resets UI.
      if (!ok && !updater.error) {
        // Defensive: store didn't set an error but returned false.
        console.error('installUpdateAndRestart returned false without an error');
      }
    } catch (err) {
      console.error('Unexpected error during install:', err);
    } finally {
      // Reset so the user can retry. If the install actually succeeded, the
      // app is already restarting and this state doesn't matter.
      installing = false;
    }
  }

  function handleDismiss() {
    if (installing) return;
    updater.closeDialog();
    updater.dismissUpdate();
  }

  async function handleRetry() {
    if (installing || reviewing) return;
    reviewing = true;
    const reviewed = updater.dialogOffer;
    updater.resetInstallState();
    try {
      // A check can replace the offer, but this action only reviews it.
      // Installation always needs a separate confirmation click.
      const info = await updater.checkForUpdates(false);
      if (!updater.dialogOpen || updater.dialogOffer !== reviewed) return;
      if (info && !info.available) updater.closeDialog();
      else if (info?.available) updater.reviewDialogOffer();
    } finally {
      reviewing = false;
    }
  }

  function handleKeydown(e: KeyboardEvent) {
    if (!updater.dialogOpen) return;
    if (e.key === 'Escape') {
      handleDismiss();
      return;
    }
    if (e.key !== 'Tab' || !dialogElement) return;
    const focusable = Array.from(
      dialogElement.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'),
    );
    if (focusable.length === 0) {
      e.preventDefault();
      dialogElement.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && (document.activeElement === first || document.activeElement === dialogElement)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  // Render the cleaned notes as sections: `### Heading` → heading,
  // `- bullet` → bullet, everything else → paragraph.
  interface NoteBlock {
    kind: 'heading' | 'bullet' | 'text';
    text: string;
  }
  let noteBlocks = $derived.by<NoteBlock[]>(() => {
    const notes = updater.getCleanNotes(offer?.notes ?? null);
    if (!notes) return [];
    return notes.split('\n').map((line) => {
      const t = line.trim();
      if (/^#{1,6}\s/.test(t)) return { kind: 'heading', text: t.replace(/^#{1,6}\s*/, '') };
      if (/^[-*]\s/.test(t)) return { kind: 'bullet', text: t.replace(/^[-*]\s*/, '') };
      return { kind: 'text', text: t };
    });
  });

  // Guard against missing/invalid pubDate ("Invalid Date").
  let releasedText = $derived.by(() => {
    const p = offer?.pubDate;
    if (!p) return '';
    const d = new Date(p);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  });

  // Strip **bold** / `code` markdown to plain text for the simple renderer.
  function inline(s: string): string {
    return s.replace(/\*\*(.+?)\*\*/g, '$1').replace(/`(.+?)`/g, '$1');
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if updater.dialogOpen && offer}
  <div
    class="dialog-overlay"
    onmousedown={(e) => e.target === e.currentTarget && handleDismiss()}
    role="presentation"
  >
    <div
      class="update-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="update-dialog-title"
      tabindex="-1"
      bind:this={dialogElement}
    >
      <div class="update-header">
        <Download size={22} class="text-[var(--color-accent)] shrink-0" />
        <div class="min-w-0">
          <h2 class="update-title" id="update-dialog-title">Update available</h2>
          <p class="update-subtitle">
            Koryphaios v{offer.version}{releasedText ? ` · ${releasedText}` : ''}
          </p>
        </div>
      </div>

      <div class="update-body">
        {#if offerChanged && !installing}
          <div class="install-error" role="status">
            <AlertCircle size={16} class="shrink-0" />
            <div class="min-w-0">
              <p class="error-title">Update offer changed</p>
              <p class="error-msg">Review the latest available update before installing.</p>
            </div>
          </div>
        {/if}
        {#if updater.error}
          <div class="install-error">
            <AlertCircle size={16} class="shrink-0" />
            <div class="min-w-0">
              <p class="error-title">Update failed</p>
              <p class="error-msg">{updater.error}</p>
            </div>
          </div>
        {/if}

        {#if noteBlocks.length > 0}
          <div class="notes">
            {#each noteBlocks as block}
              {#if block.kind === 'heading'}
                <h3 class="note-heading">{inline(block.text)}</h3>
              {:else if block.kind === 'bullet'}
                <div class="note-bullet">
                  <span class="note-dot">•</span>
                  <span>{inline(block.text)}</span>
                </div>
              {:else}
                <p class="note-text">{inline(block.text)}</p>
              {/if}
            {/each}
          </div>
        {:else}
          <p class="note-text">A new version of Koryphaios is ready to install.</p>
        {/if}
      </div>

      <div class="update-footer">
        <button
          onclick={updater.openChangelog}
          disabled={installing}
          class="btn btn-secondary flex items-center gap-1.5"
        >
          <ExternalLink size={14} />
          Full changelog
        </button>
        <div class="grow"></div>
        <button onclick={handleDismiss} disabled={installing} class="btn btn-secondary">
          Later
        </button>
        {#if offerChanged}
          <button onclick={handleRetry} disabled={reviewing || installing} class="btn btn-secondary">
            {updater.updateAvailable ? 'Review latest update' : 'Check again'}
          </button>
        {:else if updater.error}
          <button onclick={handleRetry} disabled={reviewing || installing} class="btn btn-secondary">
            Retry
          </button>
        {/if}
        <button
          onclick={handleInstall}
          disabled={installing || reviewing || offerChanged || !offer.version || !!updater.error}
          class="btn btn-primary flex items-center gap-1.5"
        >
          {#if installing}
            <Loader2 size={14} class="animate-spin" />
            {#if updater.downloadProgress > 0}
              {updater.downloadProgress}%
            {:else}
              Installing…
            {/if}
          {:else}
            <Download size={14} />
            Install & Restart
          {/if}
        </button>
      </div>
    </div>
  </div>
{/if}

<style>
  .dialog-overlay {
    position: fixed;
    inset: 0;
    z-index: 200;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1.5rem;
    background: rgba(0, 0, 0, 0.55);
    backdrop-filter: blur(6px);
  }

  .update-dialog {
    width: 100%;
    max-width: 560px;
    max-height: 82vh;
    display: flex;
    flex-direction: column;
    border-radius: 18px;
    border: 1px solid var(--color-border);
    background: var(--color-surface-1);
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.5);
    overflow: hidden;
  }

  .update-header {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 20px 24px;
    border-bottom: 1px solid var(--color-border);
  }

  .update-title {
    font-size: 1.15rem;
    font-weight: 650;
    color: var(--color-text-primary);
    line-height: 1.2;
  }

  .update-subtitle {
    font-size: 0.8rem;
    color: var(--color-text-muted);
    margin-top: 2px;
  }

  .update-body {
    padding: 8px 24px 4px;
    overflow-y: auto;
    flex: 1;
  }

  .notes {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 12px 0;
  }

  .note-heading {
    font-size: 0.95rem;
    font-weight: 650;
    color: var(--color-text-primary);
    margin-top: 14px;
    margin-bottom: 4px;
  }
  .note-heading:first-child {
    margin-top: 0;
  }

  .note-bullet {
    display: flex;
    gap: 8px;
    font-size: 0.9rem;
    line-height: 1.5;
    color: var(--color-text-secondary);
    padding-left: 4px;
  }
  .note-dot {
    color: var(--color-accent);
    flex-shrink: 0;
  }

  .note-text {
    font-size: 0.9rem;
    line-height: 1.5;
    color: var(--color-text-secondary);
  }

  .install-error {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 12px 14px;
    margin: 8px 0 4px;
    border-radius: var(--radius-md);
    background: rgba(239, 68, 68, 0.1);
    border: 1px solid rgba(239, 68, 68, 0.25);
    color: var(--color-error);
  }
  .error-title {
    font-size: 0.85rem;
    font-weight: 600;
  }
  .error-msg {
    font-size: 0.8rem;
    margin-top: 2px;
    word-break: break-word;
  }

  .update-footer {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 16px 24px;
    border-top: 1px solid var(--color-border);
  }
  .grow {
    flex: 1;
  }
</style>
