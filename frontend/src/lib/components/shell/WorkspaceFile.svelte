<script lang="ts">
  import Minus from 'lucide-svelte/icons/minus';
  import Plus from 'lucide-svelte/icons/plus';
  import Scan from 'lucide-svelte/icons/scan';
  import Volume2 from 'lucide-svelte/icons/volume-2';
  import WrapText from 'lucide-svelte/icons/wrap-text';
  import { formatBytes } from '../notes/panel-utils';
  import { fileMedia, previewFile, type FilePreview } from './workspace-file';

  let { file, active }: { file: File; active: boolean } = $props();
  const openedFile = $derived(file);
  const media = $derived(fileMedia(openedFile));
  let opened = $state(false);
  let source = $state('');
  let preview = $state.raw<FilePreview>();
  let error = $state('');
  let playback = $state<HTMLMediaElement>();
  let stage = $state<HTMLDivElement>();
  let zoom = $state<number | null>(null);
  let width = $state(0);
  let height = $state(0);
  import { Marked, type Tokens } from 'marked';
  import DOMPurify from 'dompurify';
  import { escapeMarkdownHtml } from '$lib/utils/chat-markdown';
  // Documents are data, never active HTML, remote images or agent-only blocks.
  const documentParser = new Marked({ gfm: true });
  documentParser.use({ renderer: {
    html: ({ text }) => escapeMarkdownHtml(text),
    image: ({ text }) => escapeMarkdownHtml(text || '[Image]'),
    link(token: Tokens.Link) {
      const label = this.parser.parseInline(token.tokens);
      return /^https?:\/\//i.test(token.href)
        ? '<a href="' + escapeMarkdownHtml(token.href) + '" target="_blank" rel="noopener noreferrer">' + label + '</a>'
        : label;
    },
  } });
  function renderDocument(text: string): string {
    const html = documentParser.parse(text, { async: false }) as string;
    return DOMPurify.sanitize('<div>' + html + '</div>', {
      ALLOWED_TAGS: ['div', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'del', 'blockquote', 'pre', 'code', 'ol', 'ul', 'li', 'a', 'hr', 'br', 'table', 'thead', 'tbody', 'tr', 'th', 'td'],
      ALLOWED_ATTR: ['href', 'target', 'rel', 'start', 'align'],
      ALLOW_DATA_ATTR: false,
    });
  }
  let wrap = $state(true);
  let rawMarkdown = $state(false);
  const markdown = $derived(/\.(md|markdown)$/i.test(file.name) && preview?.format === 'Text');
  const formattedMarkdown = $derived(markdown && !rawMarkdown && preview ? renderDocument(preview.content) : '');
  let unsupported = $state(false);

  // The containing view is keyed by tab. Delay work for a multi-file selection
  // until a tab is first visited, then retain scroll, zoom and playback position.
  $effect(() => {
    if (active) opened = true;
    else playback?.pause();
  });

  $effect(() => {
    if (!opened) return;
    const selected = openedFile;
    const blob = media?.blob;
    if (blob && !unsupported) {
      const url = URL.createObjectURL(blob);
      source = url;
      return () => URL.revokeObjectURL(url);
    }
    let cancelled = false;
    void previewFile(selected).then(
      (value) => {
        if (!cancelled) preview = value;
      },
      () => {
        if (!cancelled) error = 'Could not read this file. Try opening it again.';
      },
    );
    return () => {
      cancelled = true;
    };
  });

  function dimensions(element: Element) {
    if (!(element instanceof HTMLImageElement || element instanceof HTMLVideoElement)) return;
    width = element instanceof HTMLImageElement ? element.naturalWidth : element.videoWidth;
    height = element instanceof HTMLImageElement ? element.naturalHeight : element.videoHeight;
  }
  function magnify(factor: number) {
    if (!stage || !width || !height) return;
    const fit = Math.min(1, stage.clientWidth / width, stage.clientHeight / height);
    zoom = Math.min(8, Math.max(Math.min(fit, 0.05), (zoom ?? fit) * factor));
  }
</script>

<section class="file-view" aria-label={file.name}>
  <header>
    <span class="filename" title={file.name}>{file.name}</span>
    {#if width && height}<span class="dimensions">{width} × {height}</span>{/if}
    <span>{formatBytes(file.size)}</span>
    {#if media?.kind === 'image' && width && !unsupported}
      <div class="actions">
        <button type="button" title="Zoom out" aria-label="Zoom out" onclick={() => magnify(0.8)}
          ><Minus size={14} /></button
        >
        <button
          type="button"
          class="scale"
          title="Actual size"
          aria-label="Actual size"
          onclick={() => (zoom = 1)}
        >
          {zoom === null ? 'Fit' : Math.round(zoom * 100) + '%'}
        </button>
        <button
          type="button"
          title="Zoom in"
          aria-label="Zoom in"
          disabled={zoom === 8}
          onclick={() => magnify(1.25)}><Plus size={14} /></button
        >
        <button
          type="button"
          title="Fit to panel"
          aria-label="Fit to panel"
          aria-pressed={zoom === null}
          onclick={() => (zoom = null)}><Scan size={15} /></button
        >
      </div>
    {:else if markdown}
      <button type="button" aria-pressed={rawMarkdown} onclick={() => (rawMarkdown = !rawMarkdown)}>
        {rawMarkdown ? 'Preview' : 'Source'}
      </button>
    {:else if preview?.format === 'Text'}
      <button
        type="button"
        title="Wrap lines"
        aria-label="Wrap lines"
        aria-pressed={wrap}
        onclick={() => (wrap = !wrap)}><WrapText size={15} /></button
      >
    {/if}
  </header>

  {#if error}
    <p role="alert">{error}</p>
  {:else if preview}
    {#if unsupported}
      <p role="status">
        This device can’t display that media format. Showing the file contents instead.
      </p>
    {/if}
    {#if !file.size}
      <p role="status">This file is empty.</p>
    {:else}
      {#if preview.format === 'Bytes' || preview.truncated}
        <p role="status">
          {preview.format === 'Bytes' ? 'Binary file' : 'Text preview'}
          {#if preview.truncated}
            · First {preview.format === 'Bytes' ? '4 KiB' : '512 KiB'}{/if}
        </p>
      {/if}
      {#if markdown && !rawMarkdown}
        <article class="markdown-content formatted-markdown">
          {@html formattedMarkdown}
        </article>
      {:else}
        <pre class:wrap={wrap && preview.format === 'Text'}>{preview.content}</pre>
      {/if}
    {/if}
  {:else if source && !unsupported}
    <div class="stage" bind:this={stage}>
      {#if media?.kind === 'image'}
        <img
          src={source}
          alt={file.name}
          class:fit={zoom === null}
          style:width={zoom === null ? undefined : width * zoom + 'px'}
          onload={(e) => dimensions(e.currentTarget)}
          onerror={() => (unsupported = true)}
        />
      {:else if media?.kind === 'video'}
        <!-- The original local file has no accompanying caption track. -->
        <!-- svelte-ignore a11y_media_has_caption -->
        <video
          bind:this={playback}
          src={source}
          controls
          playsinline
          preload="metadata"
          aria-label={file.name}
          onloadedmetadata={(e) => dimensions(e.currentTarget)}
          onerror={() => (unsupported = true)}
        ></video>
      {:else}
        <div class="audio">
          <Volume2 size={36} strokeWidth={1.4} />
          <audio
            bind:this={playback}
            src={source}
            controls
            preload="metadata"
            aria-label={file.name}
            onerror={() => (unsupported = true)}
          ></audio>
        </div>
      {/if}
    </div>
  {:else if active}
    <p role="status">Opening file…</p>
  {/if}
</section>

<style>
  .file-view {
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    flex: 1;
    background: var(--color-surface-0);
    color: var(--color-text-primary);
    container: file / inline-size;
  }
  header,
  .actions,
  button {
    display: flex;
    align-items: center;
  }
  header {
    min-height: 42px;
    padding: 6px 12px;
    border-bottom: 1px solid var(--color-border);
    gap: 12px;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    background: var(--color-surface-1);
    color: var(--color-text-muted);
  }
  .filename {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: 12px;
    color: var(--color-text-primary);
  }
  .actions {
    gap: 2px;
  }
  button {
    justify-content: center;
    height: 27px;
    min-width: 27px;
    border-radius: 7px;
    color: var(--color-text-secondary);
  }
  button[aria-pressed='true'],
  button:hover {
    color: var(--color-text-primary);
    background: var(--color-surface-3);
  }
  button:focus-visible {
    outline: 2px solid var(--color-accent);
  }
  button:disabled {
    opacity: 0.5;
  }
  button.scale {
    width: 42px;
  }
  .stage {
    display: flex;
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  img {
    flex: none;
    max-width: none;
    height: auto;
    margin: auto;
  }
  img.fit {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
  }
  video {
    margin: auto;
    object-fit: contain;
    width: 100%;
    height: 100%;
  }
  .audio {
    display: grid;
    justify-items: center;
    gap: 24px;
    margin: auto;
    width: min(90%, 440px);
    color: var(--color-text-muted);
  }
  audio {
    width: 100%;
  }
  .formatted-markdown {
    flex: 1;
    overflow: auto;
    padding: 20px;
    user-select: text;
  }
  pre {
    flex: 1;
    margin: 0;
    padding: 18px;
    overflow: auto;
    font: 13px/1.65 var(--font-mono, monospace);
    tab-size: 2;
    user-select: text;
  }
  pre.wrap {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  p {
    font-size: 12px;
    padding: 10px 16px;
    color: var(--color-text-muted);
  }
  @container file (max-width:500px) {
    .dimensions {
      display: none;
    }
  }
</style>
