<script lang="ts">
  // Staged composer attachments: the thumbnail/file chips above the textarea
  // (with per-image lightbox preview) and the "Use transcript" action for
  // audio clips.
  import X from 'lucide-svelte/icons/x';
  import { chatMediaKind, chatTextMimeType } from '@koryphaios/shared';
  import MediaAttachment from '../components/MediaAttachment.svelte';
  import FileText from 'lucide-svelte/icons/file-text';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import type { ComposerAttachment, ComposerAttachments } from './attachments.svelte';
  import type { VoiceCapture } from './voice-capture.svelte';

  interface Props {
    media: ComposerAttachments;
    voice: VoiceCapture;
    admissionPending: boolean;
    /** Re-insert a text attachment's contents into the draft (detach back inline). */
    onExpandText?: (attachment: { name: string; text: string }) => void;
  }

  let { media, voice, admissionPending, onExpandText }: Props = $props();

  let expanded = $state<Record<string, boolean>>({});

  function toggleExpanded(name: string) {
    expanded = { ...expanded, [name]: !expanded[name] };
  }

  function decodedText(data: string): string {
    try {
      const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    } catch {
      return '';
    }
  }

  function formatSize(data: string): string {
    const bytes = Math.ceil((data.length * 3) / 4);
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function screenshotLabel(attachment: ComposerAttachment): string | undefined {
    return attachment.type === 'image' && typeof attachment.windowScreenshotLabel === 'string'
      ? attachment.windowScreenshotLabel || undefined
      : undefined;
  }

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
      {@const windowScreenshot = screenshotLabel(attachment)}
      <div
        class="relative group max-w-full rounded-lg overflow-hidden"
        class:border={!windowScreenshot}
        style:border-color="var(--color-border)"
        style:max-width={windowScreenshot ? 'min(100%, 8rem)' : undefined}
        style:width={windowScreenshot
          ? undefined
          : attachment.type === 'image'
            ? '64px'
            : 'min(100%, 360px)'}
      >
        {#if attachment.type === 'image'}
          <button
            type="button"
            class="block max-w-full cursor-zoom-in overflow-hidden outline-none transition-[filter] hover:brightness-110 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-accent)] {windowScreenshot
              ? ''
              : 'h-full w-full bg-[var(--color-surface-2)]'}"
            aria-label={windowScreenshot
              ? `Open ${windowScreenshot} window screenshot preview`
              : `Open ${attachment.name} preview`}
            aria-haspopup="dialog"
            onclick={(event) => media.openPreview(attachment, event.currentTarget)}
          >
            <img
              src={`data:${attachment.mimeType ?? 'image/png'};base64,${attachment.data}`}
              alt={windowScreenshot ? `${windowScreenshot} window screenshot` : attachment.name}
              class={windowScreenshot
                ? 'block h-auto max-h-16 w-auto max-w-full object-contain'
                : 'h-16 w-16 object-cover transition-transform duration-200 group-hover:scale-105'}
            />
          </button>
        {:else if chatTextMimeType(attachment.name, attachment.mimeType)}
          <div class="px-3 py-2">
            <div class="flex items-center gap-2 pr-5">
              <FileText size={15} style="color: var(--color-text-muted)" />
              <span class="min-w-0 flex-1 truncate text-xs" style="color: var(--color-text-primary)" title={attachment.name}>{attachment.name}</span>
              <span class="shrink-0 text-[11px]" style="color: var(--color-text-muted)">{formatSize(attachment.data)}</span>
            </div>
            <div class="mt-1.5 flex items-center gap-3">
              <button type="button" class="flex items-center gap-1 text-[11px]" style="color: var(--color-accent)" disabled={admissionPending}
                aria-expanded={!!expanded[attachment.name]}
                onclick={() => toggleExpanded(attachment.name)}>
                {#if expanded[attachment.name]}<ChevronDown size={12} />{:else}<ChevronRight size={12} />{/if}
                {expanded[attachment.name] ? 'Hide text' : 'Show text'}
              </button>
              {#if onExpandText}
                <button type="button" class="text-[11px]" style="color: var(--color-accent)" disabled={admissionPending}
                  onclick={() => onExpandText?.({ name: attachment.name, text: decodedText(attachment.data) })}>
                  Put back in text field
                </button>
              {/if}
            </div>
            {#if expanded[attachment.name]}
              <pre class="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded p-2 text-[11px]" style="background: var(--color-surface-2); color: var(--color-text-secondary)">{decodedText(attachment.data)}</pre>
            {/if}
          </div>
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
          aria-label={windowScreenshot
            ? `Remove ${windowScreenshot} window screenshot`
            : `Remove ${attachment.name}`}
          disabled={admissionPending}
        >
          <X size={12} />
        </button>
      </div>
    {/each}
  </div>
{/if}

{#if media.preview}
  {@const windowScreenshot = screenshotLabel(media.preview)}
  <div
    class="fixed inset-0 z-[120] flex items-center justify-center bg-black/80 p-4 backdrop-blur-md sm:p-8"
    role="presentation"
    onmousedown={(event) => {
      if (event.target === event.currentTarget) media.closePreview();
    }}
  >
    <div
      bind:this={previewDialogRef}
      class="relative flex max-h-[calc(100vh-2rem)] max-w-[min(96vw,1440px)] flex-col overflow-hidden sm:max-h-[calc(100vh-4rem)] {windowScreenshot
        ? 'rounded-lg'
        : 'rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface-1)] shadow-2xl shadow-black/70'}"
      role="dialog"
      aria-modal="true"
      aria-label={`Image preview: ${windowScreenshot ?? media.preview.name}`}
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
        class={windowScreenshot
          ? 'absolute right-2 top-2 z-10'
          : 'flex min-h-12 items-center gap-3 border-b border-[var(--color-border)] bg-[var(--color-surface-2)] px-4 py-2.5'}
      >
        {#if !windowScreenshot}
          <div class="min-w-0 flex-1">
            <p class="truncate text-sm font-medium text-[var(--color-text-primary)]">
              {media.preview.name}
            </p>
            <p class="text-xs text-[var(--color-text-muted)]">Image preview</p>
          </div>
          <span class="hidden text-[11px] text-[var(--color-text-muted)] sm:block">Esc to close</span>
        {/if}
        <button
          type="button"
          class="p-2 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[var(--color-accent)] {windowScreenshot
            ? 'rounded-full bg-[var(--color-surface-2)] text-[var(--color-text-primary)] hover:bg-[var(--color-surface-3)]'
            : 'rounded-lg text-[var(--color-text-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)]'}"
          aria-label="Close image preview"
          onclick={() => media.closePreview()}
        >
          <X size={18} />
        </button>
      </header>
      <div
        class="flex min-h-0 flex-1 items-center justify-center overflow-auto {windowScreenshot
          ? ''
          : 'bg-black/30 p-3 sm:p-5'}"
      >
        <img
          src={`data:${media.preview.mimeType ?? 'image/png'};base64,${media.preview.data}`}
          alt={windowScreenshot ? `${windowScreenshot} window screenshot` : media.preview.name}
          class="block max-h-[calc(100vh-8rem)] max-w-full rounded-lg object-contain {windowScreenshot
            ? ''
            : 'shadow-2xl shadow-black/50'}"
        />
      </div>
    </div>
  </div>
{/if}
