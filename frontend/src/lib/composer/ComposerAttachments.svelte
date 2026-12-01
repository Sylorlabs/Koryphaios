<script lang="ts">
  // Staged composer attachments: the thumbnail/file chips above the textarea
  // (with per-image lightbox preview) and the "Use transcript" action for
  // audio clips.
  import X from 'lucide-svelte/icons/x';
  import { chatMediaKind } from '@koryphaios/shared';
  import MediaAttachment from '../components/MediaAttachment.svelte';
  import type { ComposerAttachments } from './attachments.svelte';
  import type { VoiceCapture } from './voice-capture.svelte';

  interface Props {
    media: ComposerAttachments;
    voice: VoiceCapture;
    admissionPending: boolean;
  }

  let { media, voice, admissionPending }: Props = $props();

  let previewDialogRef = $state<HTMLDivElement>();

  // Focus the dialog's first control once the lightbox has rendered.
  $effect(() => {
    if (!media.preview || !previewDialogRef) return;
    previewDialogRef.querySelector<HTMLButtonElement>('button')?.focus();
  });
</script>

{#if media.items.length > 0}
  <div class="mb-3 flex flex-wrap gap-2">
    {#each media.items as attachment, i}
      <div
        class="relative group rounded-lg overflow-hidden border"
        style="border-color: var(--color-border); width: {attachment.type === 'image'
          ? '64px'
          : 'min(100%, 360px)'};"
      >
        {#if attachment.type === 'image'}
          <button
            type="button"
            class="block h-full w-full cursor-zoom-in overflow-hidden bg-[var(--color-surface-2)] outline-none transition-all hover:brightness-110 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-accent)]"
            aria-label={`Open ${attachment.name} preview`}
            aria-haspopup="dialog"
            onclick={(event) => media.openPreview(attachment, event.currentTarget)}
          >
            <img
              src={`data:${attachment.mimeType ?? 'image/png'};base64,${attachment.data}`}
              alt={attachment.name}
              class="h-16 w-16 object-cover transition-transform duration-200 group-hover:scale-105"
            />
          </button>
        {:else}
          <MediaAttachment
            data={attachment.data}
            name={attachment.name}
            mimeType={attachment.mimeType}
          />
          {#if chatMediaKind(attachment.mimeType) === 'audio'}
            <button
              type="button"
              class="px-3 pb-2 text-xs text-[var(--color-accent)]"
              disabled={voice.isTranscribing || admissionPending}
              title="Replace this audio attachment with editable speech-to-text using your Voice settings"
              onclick={() => void voice.useAudioTranscript(attachment)}
              >{voice.isTranscribing ? 'Transcribing…' : 'Use transcript'}</button
            >
          {/if}
        {/if}
        <button
          type="button"
          class="absolute right-1 top-1 rounded-full bg-black/70 p-0.5 text-white opacity-0 shadow-md transition-opacity hover:bg-black/90 focus:opacity-100 group-hover:opacity-100"
          onclick={() => media.removeAttachment(i)}
          aria-label={`Remove ${attachment.name}`}
          disabled={admissionPending}
        >
          <X size={12} />
        </button>
      </div>
    {/each}
  </div>
{/if}

{#if media.preview}
  <div
    class="fixed inset-0 z-[120] flex items-center justify-center bg-black/80 p-4 backdrop-blur-md sm:p-8"
    role="presentation"
    onmousedown={(event) => {
      if (event.target === event.currentTarget) media.closePreview();
    }}
  >
    <div
      bind:this={previewDialogRef}
      class="flex max-h-[calc(100vh-2rem)] max-w-[min(96vw,1440px)] flex-col overflow-hidden rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface-1)] shadow-2xl shadow-black/70 sm:max-h-[calc(100vh-4rem)]"
      role="dialog"
      aria-modal="true"
      aria-label={`Image preview: ${media.preview.name}`}
      tabindex="-1"
      onkeydown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          media.closePreview();
        } else if (event.key === 'Tab') {
          event.preventDefault();
          previewDialogRef?.querySelector<HTMLButtonElement>('button')?.focus();
        }
      }}
    >
      <header
        class="flex min-h-12 items-center gap-3 border-b border-[var(--color-border)] bg-[var(--color-surface-2)] px-4 py-2.5"
      >
        <div class="min-w-0 flex-1">
          <p class="truncate text-sm font-medium text-[var(--color-text-primary)]">
            {media.preview.name}
          </p>
          <p class="text-xs text-[var(--color-text-muted)]">Image preview</p>
        </div>
        <span class="hidden text-[11px] text-[var(--color-text-muted)] sm:block">Esc to close</span>
        <button
          type="button"
          class="rounded-lg p-2 text-[var(--color-text-muted)] outline-none transition-colors hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]"
          aria-label="Close image preview"
          onclick={() => media.closePreview()}
        >
          <X size={18} />
        </button>
      </header>
      <div
        class="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-black/30 p-3 sm:p-5"
      >
        <img
          src={`data:${media.preview.mimeType ?? 'image/png'};base64,${media.preview.data}`}
          alt={media.preview.name}
          class="block max-h-[calc(100vh-8rem)] max-w-full rounded-lg object-contain shadow-2xl shadow-black/50"
        />
      </div>
    </div>
  </div>
{/if}
