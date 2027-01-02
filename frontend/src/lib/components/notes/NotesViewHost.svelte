<script lang="ts">
  import type { Component, Snippet } from 'svelte';
  import { notesStore } from '$lib/stores/notes.svelte';
  import { projectStore } from '$lib/stores/project.svelte';
  import type { NoteWithLinks } from '@koryphaios/shared';
  import LoaderCircle from 'lucide-svelte/icons/loader-circle';
  import AlertTriangle from 'lucide-svelte/icons/alert-triangle';
  import Code2 from 'lucide-svelte/icons/code-2';
  import NotesChangeReview from '../NotesChangeReview.svelte';

  type NotesView =
    | 'editor'
    | 'preview'
    | 'bases'
    | 'graph'
    | 'network'
    | 'review'
    | 'canvas';

  interface Props {
    activeView: NotesView;
    currentNote: NoteWithLinks | null;
    htmlPreview: string;
    markdownPreview: string;
    // Lazy views: the parent owns dynamic-import loading so switching tabs
    // only fetches each workspace once.
    NotesBasesComponent: Component<{
      onOpenNote: (noteId: string) => void;
      onOpenCanvas?: (noteId: string) => void;
      onAskAgent?: (prompt: string) => void;
    }> | null;
    basesComponentError: string | null;
    onLoadBases: () => void;
    NotesCanvasComponent: Component<{
      onOpenNote?: (noteId: string) => void;
      initialNoteId?: string | null;
    }> | null;
    canvasComponentError: string | null;
    onLoadCanvas: () => void;
    NotesGraphComponent: Component<{
      onNodeClick: (noteId: string) => void;
    }> | null;
    graphComponentError: string | null;
    onLoadGraph: () => void;
    selectedCanvasId: string | null;
    onOpenNote: (noteId: string) => void;
    onOpenNetwork: () => void;
    onPendingCount: (count: number) => void;
    onBaseOpenNote: (noteId: string) => void;
    onCanvasOpenNote: (noteId: string) => void;
    onGraphNodeClick: (noteId: string) => void;
    onOpenCanvas: (noteId: string) => void;
    onAskAgent: (prompt: string) => void;
    /** The editor surface stays in the panel — it owns draft fields, focus
     *  handles and autosave wiring that nothing else should reach. */
    noteEditor: Snippet;
    /** Network workspace stays mounted in the panel: openNote is the guarded
     *  draft-navigation entry point a source-scan test pins to that file. */
    networkView: Snippet;
  }

  let {
    activeView,
    currentNote,
    htmlPreview,
    markdownPreview,
    NotesBasesComponent,
    basesComponentError,
    onLoadBases,
    NotesCanvasComponent,
    canvasComponentError,
    onLoadCanvas,
    NotesGraphComponent,
    graphComponentError,
    onLoadGraph,
    selectedCanvasId,
    onOpenNote,
    onOpenNetwork,
    onPendingCount,
    onBaseOpenNote,
    onCanvasOpenNote,
    onGraphNodeClick,
    onOpenCanvas,
    onAskAgent,
    noteEditor,
    networkView,
  }: Props = $props();

  let previewContainer = $state<HTMLDivElement | undefined>(undefined);

  // Delegate wikilink clicks inside the rendered preview via an action, so the
  // container needs no click handler (keeps it a11y-clean; the links are <a>).
  function previewLinks(node: HTMLElement) {
    const onClick = (e: MouseEvent) => {
      const a = (e.target as HTMLElement).closest('a.wikilink') as HTMLElement | null;
      if (!a) return;
      e.preventDefault();
      const title = a.getAttribute('data-note-title');
      if (title) void notesStore.openNoteByTitle(title);
    };
    node.addEventListener('click', onClick);
    return { destroy: () => node.removeEventListener('click', onClick) };
  }

  // ── Mermaid diagrams ──────────────────────────────────────────────────────
  // marked emits <div.mermaid-block data-mermaid="base64src">; after the preview
  // HTML lands in the DOM, lazy-load mermaid and swap each block for its SVG.
  let mermaidMod: typeof import('mermaid').default | null = null;
  let mermaidSeq = 0;
  $effect(() => {
    // Re-run whenever the rendered markdown or the active view changes.
    void markdownPreview;
    if (activeView !== 'preview') return;
    const root = previewContainer;
    if (!root) return;
    const blocks = Array.from(
      root.querySelectorAll<HTMLElement>('.mermaid-block:not([data-rendered])'),
    );
    if (blocks.length === 0) return;
    void (async () => {
      try {
        if (!mermaidMod) {
          mermaidMod = (await import('mermaid')).default;
          mermaidMod.initialize({
            startOnLoad: false,
            theme: 'dark',
            securityLevel: 'strict',
            fontFamily: 'inherit',
          });
        }
        for (const el of blocks) {
          if (el.dataset.rendered) continue;
          el.dataset.rendered = '1';
          const b64 = el.getAttribute('data-mermaid') ?? '';
          let source = '';
          try {
            source = decodeURIComponent(escape(atob(b64)));
          } catch (err: unknown) {
            console.debug(
              'Failed to decode mermaid base64 source:',
              err instanceof Error ? err.message : String(err),
            );
            source = '';
          }
          if (!source.trim()) continue;
          try {
            const { svg } = await mermaidMod.render(`mmd-${mermaidSeq++}`, source);
            el.innerHTML = svg;
          } catch (err) {
            const errorBlock = document.createElement('pre');
            errorBlock.className = 'mermaid-error';
            errorBlock.textContent = String((err as Error)?.message ?? err);
            el.replaceChildren(errorBlock);
          }
        }
      } catch (err: unknown) {
        console.warn('Mermaid failed to load:', err instanceof Error ? err.message : String(err));
        /* mermaid failed to load; leave placeholders empty */
      }
    })();
  });
</script>

    <!-- Content -->
    <div
      id="notes-view-panel"
      class="flex-1 min-h-0 overflow-hidden"
      role="tabpanel"
      aria-labelledby={`notes-tab-${activeView}`}
    >
      {#if activeView === 'network'}
        {@render networkView()}
      {:else if activeView === 'review'}
        {#key projectStore.currentPath}
          <NotesChangeReview
            projectPath={projectStore.currentPath}
            onOpenNote={onOpenNote}
            onOpenNetwork={onOpenNetwork}
            onPendingCount={onPendingCount}
          />
        {/key}
      {:else if activeView === 'bases'}
        {#if NotesBasesComponent}
          <NotesBasesComponent onOpenNote={onBaseOpenNote} onOpenCanvas={onOpenCanvas} onAskAgent={onAskAgent} />
        {:else if basesComponentError}
          <div class="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
            <p class="text-xs" style="color: var(--color-error);">{basesComponentError}</p>
            <button
              type="button"
              class="rounded-lg border px-3 py-1.5 text-xs hover:bg-[var(--color-surface-3)]"
              style="border-color: var(--color-border); color: var(--color-text-primary);"
              onclick={() => void onLoadBases()}>Retry Bases</button
            >
          </div>
        {:else}
          <div
            class="flex h-full items-center justify-center gap-2 text-xs"
            style="color: var(--color-text-muted);"
            role="status"
          >
            <LoaderCircle size={13} class="animate-spin" /> Loading Bases…
          </div>
        {/if}
      {:else if activeView === 'canvas'}
        {#if NotesCanvasComponent}
          <NotesCanvasComponent onOpenNote={onCanvasOpenNote} initialNoteId={selectedCanvasId} />
        {:else if canvasComponentError}
          <div class="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
            <p class="text-xs" style="color: var(--color-error);">{canvasComponentError}</p>
            <button
              type="button"
              class="rounded-lg border px-3 py-1.5 text-xs hover:bg-[var(--color-surface-3)]"
              style="border-color: var(--color-border); color: var(--color-text-primary);"
              onclick={() => void onLoadCanvas()}>Retry Canvas</button
            >
          </div>
        {:else}
          <div
            class="flex h-full items-center justify-center gap-2 text-xs"
            style="color: var(--color-text-muted);"
            role="status"
          >
            <LoaderCircle size={13} class="animate-spin" /> Loading Canvas…
          </div>
        {/if}
      {:else if activeView === 'graph'}
        <div class="h-full flex flex-col">
          {#if notesStore.graphData.truncated || notesStore.graphData.linksTruncated}
            <div
              class="flex items-center gap-2 px-4 py-1.5 border-b text-[11px]"
              style="border-color: var(--color-border); color: var(--color-text-muted);"
              role="status"
            >
              <AlertTriangle size={12} />
              Large graph. Showing {notesStore.graphData.shown ?? notesStore.graphData.nodes.length}
              of {notesStore.graphData.total ?? 'many'} notes. Use search to narrow the set.
            </div>
          {/if}
          {#if NotesGraphComponent}
            <div class="min-h-0 flex-1">
              <NotesGraphComponent onNodeClick={onGraphNodeClick} />
            </div>
          {:else if graphComponentError}
            <div class="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
              <p class="text-xs" style="color: var(--color-error);">{graphComponentError}</p>
              <button
                type="button"
                class="rounded-lg border px-3 py-1.5 text-xs hover:bg-[var(--color-surface-3)]"
                style="border-color: var(--color-border); color: var(--color-text-primary);"
                onclick={() => void onLoadGraph()}>Retry Graph</button
              >
            </div>
          {:else}
            <div
              class="flex flex-1 items-center justify-center gap-2 text-xs"
              style="color: var(--color-text-muted);"
              role="status"
            >
              <LoaderCircle size={13} class="animate-spin" /> Loading Graph…
            </div>
          {/if}
        </div>
      {:else if activeView === 'preview' && currentNote?.format === 'html'}
        <div class="h-full flex flex-col" style="background: var(--color-surface-1);">
          <div
            class="flex items-center gap-2 px-4 py-2 border-b text-[11px]"
            style="border-color: var(--color-border); color: var(--color-text-muted);"
          >
            <Code2 size={12} />
            Sandboxed preview. CSS and embedded media work. Scripts, forms, navigation, and network requests
            are blocked.
          </div>
          <iframe
            class="flex-1 w-full border-0 bg-transparent"
            title="HTML note preview"
            sandbox=""
            referrerpolicy="no-referrer"
            srcdoc={htmlPreview}
          ></iframe>
        </div>
      {:else if activeView === 'preview' && currentNote}
        <!-- Rendered Markdown preview -->
        <div class="h-full overflow-y-auto" style="background: var(--color-surface-1);">
          <div
            bind:this={previewContainer}
            class="note-markdown kory-document note-reading-measure mx-auto w-full px-8 py-10"
            style="color: var(--color-text-primary);"
            use:previewLinks
          >
            {@html markdownPreview}
          </div>
        </div>
      {:else}
        {@render noteEditor()}
      {/if}
    </div>

<style>
  .note-reading-measure { max-width: 46rem; font-size: 15px; line-height: 1.75; }
  /* Rendered Markdown preview typography */
  .note-markdown :global(h1) {
    font-size: 1.75rem;
    font-weight: 700;
    line-height: 1.2;
    letter-spacing: -0.015em;
    margin: 1.2em 0 0.5em;
    color: var(--color-text-primary);
  }
  .note-markdown :global(h2) {
    font-size: 1.35rem;
    font-weight: 650;
    line-height: 1.25;
    margin: 1.4em 0 0.45em;
    color: var(--color-text-primary);
  }
  .note-markdown :global(h3) {
    font-size: 1.1rem;
    font-weight: 600;
    line-height: 1.3;
    margin: 1.2em 0 0.35em;
    color: var(--color-text-primary);
  }
  .note-markdown :global(h4),
  .note-markdown :global(h5),
  .note-markdown :global(h6) {
    font-size: 1rem;
    font-weight: 600;
    margin: 1em 0 0.3em;
    color: var(--color-text-secondary);
  }
  .note-markdown > :global(:first-child) {
    margin-top: 0;
  }
  .note-markdown :global(p) {
    margin: 0.65em 0;
  }
  .note-markdown :global(strong) {
    font-weight: 600;
    color: var(--color-text-primary);
  }
  .note-markdown :global(ul),
  .note-markdown :global(ol) {
    margin: 0.5em 0;
    padding-left: 1.4em;
  }
  .note-markdown :global(ul) {
    list-style: disc;
  }
  .note-markdown :global(ol) {
    list-style: decimal;
  }
  .note-markdown :global(li::marker) {
    color: var(--color-text-muted);
  }
  .note-markdown :global(li) {
    margin: 0.2em 0;
  }
  .note-markdown :global(a) {
    color: var(--color-accent);
    text-decoration: underline;
  }
  .note-markdown :global(a.wikilink) {
    color: var(--color-accent);
    cursor: pointer;
    text-decoration: none;
    border-bottom: 1px dashed color-mix(in srgb, var(--color-accent) 50%, transparent);
  }
  .note-markdown :global(code) {
    font-family: var(--font-mono, monospace);
    font-size: 0.85em;
    background: var(--color-surface-3);
    padding: 0.1em 0.35em;
    border-radius: 4px;
  }
  .note-markdown :global(pre) {
    background: var(--color-surface-2);
    border: 1px solid var(--color-border);
    border-radius: 10px;
    padding: 0.8em 1em;
    overflow-x: auto;
    margin: 0.7em 0;
  }
  .note-markdown :global(pre code) {
    background: none;
    padding: 0;
  }
  .note-markdown :global(blockquote) {
    border-left: 3px solid var(--color-border);
    padding-left: 1em;
    margin: 0.6em 0;
    color: var(--color-text-secondary);
  }
  .note-markdown :global(table) {
    display: block;
    max-width: 100%;
    overflow-x: auto;
    border-collapse: collapse;
    margin: 0.9em 0;
    font-size: 0.9em;
  }
  .note-markdown :global(th) {
    background: var(--color-surface-2);
    color: var(--color-text-secondary);
    font-weight: 600;
    text-align: left;
  }

  .note-markdown :global(.note-attachment-embed) {
    display: block;
    max-width: 100%;
    max-height: 32rem;
    margin: 1rem 0;
    border: 1px solid var(--color-border);
    border-radius: 0.75rem;
    object-fit: contain;
    background: var(--color-surface-2);
  }

  .note-markdown :global(.note-attachment-download) {
    color: var(--color-accent);
    text-decoration: underline;
    text-underline-offset: 0.2em;
  }

  .note-markdown :global(.attachment-unavailable) {
    color: var(--color-error);
  }
  .note-markdown :global(th),
  .note-markdown :global(td) {
    border: 1px solid var(--color-border);
    padding: 0.4em 0.7em;
  }
  .note-markdown :global(hr) {
    border: none;
    border-top: 1px solid var(--color-border);
    margin: 1em 0;
  }
  .note-markdown :global(img) {
    max-width: 100%;
    border-radius: 8px;
  }
  .note-markdown :global(mark) {
    background: color-mix(in srgb, var(--color-accent) 35%, transparent);
    color: inherit;
    padding: 0.05em 0.2em;
    border-radius: 3px;
  }
  /* KaTeX: keep block math scrollable, inherit color */
  .note-markdown :global(.katex) {
    color: var(--color-text-primary);
  }
  .note-markdown :global(.katex-display) {
    overflow-x: auto;
    overflow-y: hidden;
    padding: 0.3em 0;
  }
  /* Mermaid diagrams */
  .note-markdown :global(.mermaid-block) {
    display: flex;
    justify-content: center;
    margin: 0.8em 0;
  }
  .note-markdown :global(.mermaid-block svg) {
    max-width: 100%;
    height: auto;
  }
  .note-markdown :global(.mermaid-error) {
    color: var(--color-error);
    font-size: 0.8em;
    white-space: pre-wrap;
  }
  /* Dataview query results */
  .note-markdown :global(.dataview-result) {
    margin: 0.7em 0;
  }
  .note-markdown :global(.dataview-table) {
    border-collapse: collapse;
    width: 100%;
    font-size: 0.9em;
  }
  .note-markdown :global(.dataview-table th) {
    text-align: left;
    background: var(--color-surface-2);
    color: var(--color-text-secondary);
    font-weight: 600;
  }
  .note-markdown :global(.dataview-empty),
  .note-markdown :global(.dataview-error) {
    font-size: 0.85em;
    color: var(--color-text-secondary);
    font-style: italic;
    padding: 0.4em 0;
  }
  .note-markdown :global(.dataview-error) {
    color: var(--color-error);
    font-style: normal;
  }
  /* Callouts */
  .note-markdown :global(.callout) {
    border: 1px solid var(--color-border);
    border-left-width: 3px;
    border-radius: 8px;
    padding: 0.6em 0.9em;
    margin: 0.7em 0;
    background: var(--color-surface-2);
  }
  .note-markdown :global(.callout-title) {
    font-weight: 700;
    margin-bottom: 0.2em;
  }
  .note-markdown :global(.callout-body) {
    color: var(--color-text-secondary);
    font-size: 0.95em;
  }
  .note-markdown :global(.callout-warning),
  .note-markdown :global(.callout-caution) {
    border-left-color: var(--color-warning);
  }
  .note-markdown :global(.callout-danger),
  .note-markdown :global(.callout-error),
  .note-markdown :global(.callout-bug) {
    border-left-color: var(--color-error);
  }
  .note-markdown :global(.callout-tip),
  .note-markdown :global(.callout-success),
  .note-markdown :global(.callout-info),
  .note-markdown :global(.callout-note) {
    border-left-color: var(--color-accent);
  }
</style>
