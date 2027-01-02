<script lang="ts">
  import { onMount } from 'svelte';
  import type { Terminal as XTerm } from '@xterm/xterm';
  import type { FitAddon } from '@xterm/addon-fit';
  import type { SearchAddon } from '@xterm/addon-search';
  import '@xterm/xterm/css/xterm.css';
  import { terminalStore } from '$lib/stores/integrated-terminal.svelte';
  import { theme } from '$lib/stores/theme.svelte';
  import { shortcutStore } from '$lib/stores/shortcuts.svelte';
  import { copyText } from '$lib/utils/clipboard';
  import {
    buildTerminalTheme,
    createDomColorResolver,
    resolveTerminalFontFamily,
  } from '$lib/utils/terminal-theme';

  let {
    sessionId,
    terminalId,
    visible = true,
    exited = false,
  }: { sessionId: string; terminalId: string; visible?: boolean; exited?: boolean } = $props();

  let host = $state<HTMLDivElement | null>(null);
  let term: XTerm | null = null;
  let fit: FitAddon | null = null;
  let search: SearchAddon | null = null;
  let restoreNote = $state('');
  let loadError = $state('');
  let fitFrame = 0;
  // The `visible` effect fires before the async xterm init resolves; remember
  // the user wants focus and apply it once the instance exists (and on every
  // later tab activation), instead of a one-shot microtask that no-ops.
  let wantFocus = $state(false);

  function focusTerminal(): void {
    if (!term) return;
    term.focus();
    const textarea = host?.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea');
    if (textarea && document.activeElement !== textarea) {
      textarea.focus({ preventScroll: true });
    }
  }

  function focusIfWanted(): void {
    if (visible && wantFocus && term) focusTerminal();
  }

  function handleHostPointerDown(): void {
    wantFocus = true;
    focusTerminal();
    requestAnimationFrame(focusIfWanted);
  }

  function handleHostClick(): void {
    wantFocus = true;
    requestAnimationFrame(focusIfWanted);
  }

  function scheduleFit(): void {
    if (fitFrame || !fit || !host) return;
    fitFrame = requestAnimationFrame(() => {
      fitFrame = 0;
      // A hidden tab has no box; fitting it would shrink the shell to 2×1.
      if (!host || host.clientWidth === 0 || host.clientHeight === 0) return;
      try {
        fit?.fit();
      } catch {
        // The renderer is not ready yet; the next resize retries.
      }
      focusIfWanted();
    });
  }

  async function pasteFromClipboard(): Promise<void> {
    try {
      const text = await navigator.clipboard?.readText?.();
      if (text) term?.paste(text);
    } catch {
      // Clipboard read denied: the native paste event still works.
    }
    term?.focus();
  }

  export function copySelection(): boolean {
    const selection = term?.getSelection() ?? '';
    if (!selection) return false;
    void copyText(selection);
    return true;
  }

  export function paste(): void {
    void pasteFromClipboard();
  }

  export function clear(): void {
    term?.clear();
    term?.focus();
  }

  export function focus(): void {
    wantFocus = true;
    focusTerminal();
  }

  export function findNext(query: string): boolean {
    if (!search || !query) return false;
    return search.findNext(query, { caseSensitive: false });
  }

  export function findPrevious(query: string): boolean {
    if (!search || !query) return false;
    return search.findPrevious(query, { caseSensitive: false });
  }

  export function clearSearch(): void {
    search?.clearDecorations();
  }

  /** True when the chord is the platform-neutral copy/paste we own; see AGENTS.md. */
  function handleKey(event: KeyboardEvent): boolean {
    if (event.type !== 'keydown') return true;
    // The panel toggle (Ctrl+J off macOS) must reach the app, not insert a newline.
    if (shortcutStore.matches('toggle_terminal', event)) return false;
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    // Mod+Shift+C / Mod+Shift+V work on every OS; Mod+C copies only when text
    // is selected, so Ctrl+C still interrupts the shell otherwise.
    if (mod && event.shiftKey && !event.altKey && key === 'c') {
      copySelection();
      event.preventDefault();
      return false;
    }
    if (mod && event.shiftKey && !event.altKey && key === 'v') {
      void pasteFromClipboard();
      event.preventDefault();
      return false;
    }
    if (mod && !event.shiftKey && !event.altKey && key === 'c' && term?.hasSelection()) {
      copySelection();
      term.clearSelection();
      event.preventDefault();
      return false;
    }
    // Cmd-chords belong to the app (menus, the panel toggle), never the shell.
    if (event.metaKey) return false;
    return true;
  }

  onMount(() => {
    let disposed = false;
    let detach: (() => void) | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let themeObserver: MutationObserver | null = null;
    let colors: ReturnType<typeof createDomColorResolver> | null = null;

    void (async () => {
      try {
        const [{ Terminal }, { FitAddon }, { WebLinksAddon }, { SearchAddon }] = await Promise.all([
          import('@xterm/xterm'),
          import('@xterm/addon-fit'),
          import('@xterm/addon-web-links'),
          import('@xterm/addon-search'),
        ]);
        if (disposed || !host) return;
        colors = createDomColorResolver(host);
        const instance = new Terminal({
          allowProposedApi: true,
          cursorBlink: true,
          fontFamily: resolveTerminalFontFamily(host),
          fontSize: 12,
          lineHeight: 1.2,
          scrollback: 10_000,
          macOptionIsMeta: true,
          theme: buildTerminalTheme(colors.resolve, theme.isDark),
        });
        term = instance;
        fit = new FitAddon();
        search = new SearchAddon();
        instance.loadAddon(fit);
        instance.loadAddon(search);
        instance.loadAddon(
          new WebLinksAddon((_event, uri) => {
            if (!/^https?:\/\//i.test(uri)) return;
            void import('@tauri-apps/plugin-shell')
              .then(({ open }) => open(uri))
              .catch(() => window.open(uri, '_blank', 'noopener,noreferrer'));
          }),
        );
        instance.attachCustomKeyEventHandler(handleKey);
        instance.open(host);
        instance.onData((data) => {
          if (visible && !exited) terminalStore.write(sessionId, terminalId, data);
        });
        instance.onResize(({ cols, rows }) => terminalStore.resize(sessionId, terminalId, cols, rows));

        const attachment = terminalStore.attach(
          sessionId,
          terminalId,
          { reset: () => instance.reset(), write: (bytes) => instance.write(bytes) },
          {
            onRestored: (scrollback) => {
              loadError = '';
              restoreNote = scrollback.truncated ? 'Older output was trimmed from the scrollback.' : '';
            },
            onError: (error) => {
              loadError = error instanceof Error ? error.message : 'Could not restore this terminal';
            },
          },
        );
        detach = attachment.detach;

        resizeObserver = new ResizeObserver(() => scheduleFit());
        resizeObserver.observe(host);
        scheduleFit();
        // Send the first size even when fit() lands on the server's default.
        requestAnimationFrame(() => {
          if (!disposed) terminalStore.resize(sessionId, terminalId, instance.cols, instance.rows);
        });

        themeObserver = new MutationObserver(() => {
          if (colors) instance.options.theme = buildTerminalTheme(colors.resolve, theme.isDark);
        });
        themeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['style', 'data-theme', 'class'],
        });
        focusIfWanted();
      } catch (error) {
        loadError = error instanceof Error ? error.message : 'Could not start the terminal view';
      }
    })();

    return () => {
      disposed = true;
      if (fitFrame) cancelAnimationFrame(fitFrame);
      fitFrame = 0;
      resizeObserver?.disconnect();
      themeObserver?.disconnect();
      detach?.();
      colors?.dispose();
      term?.dispose();
      term = null;
      fit = null;
      search = null;
    };
  });

  $effect(() => {
    if (visible) {
      wantFocus = true;
      scheduleFit();
      // Retry across rAF frames so focus lands even while xterm is still
      // initializing or the host is mid-layout when the panel opens.
      requestAnimationFrame(() => requestAnimationFrame(focusIfWanted));
    } else {
      wantFocus = false;
    }
  });
</script>

<div class="terminal-view" class:hidden-view={!visible} data-terminal-id={terminalId}>
  {#if loadError}
    <p class="terminal-note error" role="alert">{loadError}</p>
  {:else if restoreNote}
    <p class="terminal-note" role="status">{restoreNote}</p>
  {/if}
  <div
    class="terminal-host"
    bind:this={host}
    tabindex="-1"
    onpointerdown={handleHostPointerDown}
    onclick={handleHostClick}
    onfocus={handleHostClick}
    role="presentation"
  ></div>
  {#if exited}
    <p class="terminal-note" role="status">The process exited. Close this tab or open a new terminal.</p>
  {/if}
</div>

<style>
  .terminal-view {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    background: var(--color-surface-0);
  }

  .hidden-view {
    visibility: hidden;
    pointer-events: none;
  }

  .terminal-host {
    flex: 1;
    min-height: 0;
    padding: var(--space-1, 4px) var(--space-2, 8px);
  }

  .terminal-host :global(.xterm) {
    height: 100%;
  }

  .terminal-host :global(.xterm-viewport) {
    background-color: var(--color-surface-0) !important;
  }

  .terminal-note {
    margin: 0;
    padding: 2px var(--space-2, 8px);
    font-size: var(--text-xs, 11px);
    color: var(--color-text-muted);
    border-bottom: 1px solid var(--color-border);
  }

  .terminal-note.error {
    color: var(--color-error);
    background: var(--color-error-bg);
  }
</style>
