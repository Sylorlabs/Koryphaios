<script lang="ts">
  import '../app.css';
  import '$lib/utils/chat-markdown.css';
  import { loadFont, loadMonoFont } from '$lib/fonts';
  import { theme } from '$lib/stores/theme.svelte';
  import { onMount, untrack } from 'svelte';
  import { loadProvidersFromApi } from '$lib/stores/providers.svelte';
  import { authStore } from '$lib/stores/auth.svelte';
  import { isDemoMode, isPublicPreview } from '$lib/demo.svelte';
  import { apiUrl, initUrls } from '$lib/utils/api-url';
  import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import {
    backendHealth,
    startBackendHealthSentinel,
    waitForBackendHealthy,
  } from '$lib/stores/backend-health.svelte';
  import BackendDownOverlay from '$lib/components/BackendDownOverlay.svelte';
  import UpdateDialog from '$lib/components/UpdateDialog.svelte';
  import LaunchUpdateOverlay from '$lib/components/LaunchUpdateOverlay.svelte';
  import WindowResizeHandles from '$lib/components/WindowResizeHandles.svelte';
  import GlobalTooltip from '$lib/components/GlobalTooltip.svelte';
  import DesktopExitDialog from '$lib/components/DesktopExitDialog.svelte';
  import DOMPurify from 'dompurify';
  import { dispatchNoteLinkClick } from '$lib/utils/kory-link-favicon';
  import { handleCodeCopyClick } from '$lib/utils/code-block';
  import { pinchFactorFromDeltaY, zoomIntentFromKeyEvent } from '$lib/utils/app-zoom';

  let { children } = $props();
  let showInitialLoad = $state(true);
  let loadError = $state<string | null>(null);
  let appReady = $state(false);
  let retrying = $state(false);
  /** A normal boot finishes well inside this; past it, say what is wrong. */
  const STARTUP_NOTICE_DELAY_MS = 5_000;
  let startupSlow = $state(false);
  let backendWasAway = false;

  // The startup wait eventually gives up. If the backend answers after that,
  // carry on without making the user press anything.
  $effect(() => {
    if (backendHealth.status !== 'healthy') {
      backendWasAway = true;
      return;
    }
    if (!backendWasAway) return;
    backendWasAway = false;
    untrack(() => {
      if (loadError && !appReady && !retrying) void retryStartup();
    });
  });
  const reportedBoundaryErrors = new WeakSet<object>();

  // The root boundary is the last resort, not a black hole. Keep the full
  // error in the local console; the error monitor's transport remains
  // structural-only and never forwards prompt/tool content.
  function reportRenderBoundaryError(error: unknown): string {
    if (typeof error === 'object' && error !== null) {
      if (!reportedBoundaryErrors.has(error)) {
        reportedBoundaryErrors.add(error);
        if (typeof window !== 'undefined') {
          (window as unknown as { __koryBoundaryError?: unknown }).__koryBoundaryError =
            error instanceof Error
              ? { name: error.name, message: error.message, stack: error.stack }
              : error;
        }
        console.error('Koryphaios render boundary caught an error', error);
      }
    } else {
      console.error('Koryphaios render boundary caught an error', error);
    }
    return '';
  }

  onMount(() => {
    // Direct DOM fallback for hiding loading screen
    const hideLoading = () => {
      showInitialLoad = false;
      // Also directly hide via DOM as fallback
      const el = document.querySelector('.initial-load');
      if (el) (el as HTMLElement).style.display = 'none';
    };

    // Lazy-load only the selected UI font + JetBrains Mono (for code blocks).
    // Previously all 13 font packages (60 CSS files) were eagerly imported.
    void loadMonoFont();
    void loadFont(theme.font);

    import('$lib/utils/error-monitor')
      .then((m) => m.initErrorMonitoring())
      .catch((err: unknown) => {
        console.warn(
          'Error monitor init failed:',
          err instanceof Error ? err.message : String(err),
        );
      });

    // Renderer stall monitor: rAF-gap + longtask tracking that reports
    // main-thread freezes through the error monitor above, so a UI freeze
    // leaves backend log + diagnostics evidence instead of no trace.
    import('$lib/utils/error-monitor')
      .then((m) => m.initStallMonitoring())
      .catch((err: unknown) => {
        console.warn(
          'Stall monitor init failed:',
          err instanceof Error ? err.message : String(err),
        );
      });

    // Demo builds have no backend at all: skip the health sentinel (its
    // overlay would block the whole demo after a few failed polls) and seed
    // the in-memory workspace instead.
    if (isDemoMode) {
      const preview = isPublicPreview;
      void (preview
        ? import('$lib/public-preview.svelte').then((m) => m.seedPublicPreview())
        : import('$lib/demo.svelte').then((m) => m.seedDemo()))
        .then(() => {
          appReady = true;
          hideLoading();
        })
        .catch((error: unknown) => {
          loadError =
            error instanceof Error
              ? `Koryphaios demo could not start: ${error.message}`
              : 'Koryphaios demo could not start.';
        });
      return;
    }

    const startupNotice = setTimeout(() => (startupSlow = true), STARTUP_NOTICE_DELAY_MS);

    // Resolve backend URLs first (in Tauri this discovers the runtime
    // backend), then start the health sentinel so its very first poll hits
    // the real backend rather than a baked dev URL — it surfaces the
    // BackendDownOverlay if the backend goes away or the version contract
    // rejects this frontend. A working UI without a working backend is never
    // allowed.
    void Promise.resolve()
      .then(() => initUrls())
      .then(() => startBackendHealthSentinel())
      .then(() => waitForBackendHealthy())
      .then(() => authStore.initialize())
      .then((authReady) => {
        if (!authReady) throw new Error('Backend authentication did not initialize.');
        // Registry initialization already warms enabled catalogs. Startup only
        // needs the current status; forcing here re-probes every rejected custom
        // credential before the user has asked to retry it.
        return loadProvidersFromApi();
      })
      .then((providersReady) => {
        if (!providersReady) throw new Error('Backend provider catalog failed to load.');
        appReady = true;
        hideLoading();
      })
      .catch((error: unknown) => {
        loadError = error instanceof Error ? error.message : 'Koryphaios could not initialize.';
        showInitialLoad = true;
      });

    // Global link interceptor for workspace file:// links, session links, and external browser links
    const handleExternalLinks = async (e: MouseEvent) => {
      if (dispatchNoteLinkClick(e)) return;
      const target = e.target as HTMLElement | null;
      const anchor = target?.closest('a');
      if (!anchor) return;

      const sessionId = anchor.getAttribute('data-kory-session-id');
      if (sessionId) {
        e.preventDefault();
        sessionStore.activeSessionId = sessionId;
        void sessionStore.fetchMessages(sessionId);
        return;
      }

      const filePath = anchor.getAttribute('data-kory-file-path');
      if (filePath) {
        e.preventDefault();
        const lineAttr = anchor.getAttribute('data-kory-line-start');
        const line = lineAttr ? Number.parseInt(lineAttr, 10) : undefined;
        try {
          const res = await apiFetch(apiUrl('/api/workspace/open-file'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              path: filePath,
              ...(Number.isFinite(line) ? { line } : {}),
            }),
          });
          const json = await parseJsonResponse<{ ok?: boolean; error?: string }>(res);
          if (!res.ok || !json?.ok) {
            toastStore.error(json?.error ?? `Could not open ${filePath}`);
          }
        } catch {
          toastStore.error(`Could not open ${filePath}`);
        }
        return;
      }

      const href = anchor.getAttribute('href');
      if (!href) return;

      // Check if it's an external link
      const isExternal = href.startsWith('http://') || href.startsWith('https://');
      const isLocalhost = href.includes('localhost:') || href.includes('127.0.0.1:');

      if (isExternal && !isLocalhost) {
        const inTauri =
          typeof window !== 'undefined' &&
          ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);

        if (inTauri) {
          e.preventDefault();
          try {
            const { open } = await import('@tauri-apps/plugin-shell');
            await open(href);
          } catch (err) {
            console.error('Failed to open external link in browser:', err);
          }
        }
      }
    };

    window.addEventListener('click', handleExternalLinks);
    // Code block copy buttons live inside sanitized Markdown, so one capture
    // listener serves every transcript; capture runs before the feed row's own
    // click (selection) handler, which the copy click must not trigger.
    const handleCodeCopy = (e: MouseEvent) => {
      handleCodeCopyClick(e);
    };
    window.addEventListener('click', handleCodeCopy, true);

    // Global copy handler: the feed uses a virtual list with position:absolute
    // items, which can fragment the browser's native selection → copy pipeline.
    // Intercept every copy event, read the full live selection via
    // getSelection().toString(), and write that to the clipboard so the user
    // always gets exactly what they highlighted — never a partial fragment.
    const handleCopy = (e: ClipboardEvent) => {
      const selection = window.getSelection();
      const text = selection?.toString() ?? '';
      if (!text) return; // Let the default handle empty selections
      e.preventDefault();
      e.clipboardData?.setData('text/plain', text);
      // Best-effort HTML copy for rich-text targets (notes editors, docs)
      try {
        const contents = selection?.getRangeAt(0)?.cloneContents();
        if (contents) {
          const container = document.createElement('div');
          container.append(contents);
          const html = DOMPurify.sanitize(container.innerHTML);
          e.clipboardData?.setData('text/html', html || text);
        } else {
          e.clipboardData?.setData('text/html', text);
        }
      } catch {
        /* range extraction can throw on cross-shadow selections */
      }
    };
    document.addEventListener('copy', handleCopy);

    // App zoom: Mod/Ctrl +/-/0 and pinch (ctrl+wheel, and Safari's gesturestart
    // family) scale the whole interface through the theme store instead of the
    // browser page zoom. Capture phase + preventDefault stops the webview's
    // own zoom; the zoom is persisted with the appearance config.
    const handleZoomKey = (e: KeyboardEvent) => {
      const intent = zoomIntentFromKeyEvent(e);
      if (!intent) return;
      e.preventDefault();
      if (intent === 'in') theme.zoomIn();
      else if (intent === 'out') theme.zoomOut();
      else theme.resetZoom();
    };
    let pinchActive = false;
    const handlePinchWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      pinchActive = true;
      theme.setZoom(theme.zoom * pinchFactorFromDeltaY(e.deltaY, e.deltaMode));
    };
    const handleGestureStart = (e: Event) => {
      e.preventDefault();
      pinchActive = true;
    };
    const handleGestureChange = (e: Event) => {
      e.preventDefault();
      const scale = (e as unknown as { scale?: number }).scale;
      if (pinchActive && typeof scale === 'number' && Number.isFinite(scale) && scale > 0) {
        theme.setZoom(scale);
      }
    };
    const handleGestureEnd = (e: Event) => {
      e.preventDefault();
      pinchActive = false;
    };
    window.addEventListener('keydown', handleZoomKey, true);
    window.addEventListener('wheel', handlePinchWheel, { passive: false });
    window.addEventListener('gesturestart', handleGestureStart as EventListener);
    window.addEventListener('gesturechange', handleGestureChange as EventListener);
    window.addEventListener('gestureend', handleGestureEnd as EventListener);

    return () => {
      clearTimeout(startupNotice);
      if (isPublicPreview) {
        void import('$lib/public-preview.svelte').then((m) => m.disposePublicPreview());
      }
      window.removeEventListener('click', handleExternalLinks);
      window.removeEventListener('click', handleCodeCopy, true);
      document.removeEventListener('copy', handleCopy);
      window.removeEventListener('keydown', handleZoomKey, true);
      window.removeEventListener('wheel', handlePinchWheel);
      window.removeEventListener('gesturestart', handleGestureStart as EventListener);
      window.removeEventListener('gesturechange', handleGestureChange as EventListener);
      window.removeEventListener('gestureend', handleGestureEnd as EventListener);
    };
  });

  async function retryStartup() {
    retrying = true;
    loadError = null;
    try {
      await waitForBackendHealthy();
      const authReady = await authStore.initialize();
      if (!authReady || !(await loadProvidersFromApi({ forceRefreshModels: true })))
        throw new Error('Backend initialization is still incomplete.');
      appReady = true;
      showInitialLoad = false;
      const el = document.querySelector('.initial-load');
      if (el) (el as HTMLElement).style.display = 'none';
    } catch (error: unknown) {
      loadError = error instanceof Error ? error.message : 'Koryphaios could not initialize.';
      showInitialLoad = true;
    } finally {
      retrying = false;
    }
  }
</script>

<LaunchUpdateOverlay />

{#if showInitialLoad}
  <div class="initial-load" aria-live="polite" data-tauri-drag-region>
    {#if loadError}
      <div class="startup-error" data-tauri-drag-region="false">
        <h1>Koryphaios needs its backend</h1>
        <p>{loadError}</p>
        <button type="button" onclick={retryStartup} disabled={retrying}>
          {retrying ? 'Reconnecting…' : 'Retry connection'}
        </button>
      </div>
    {:else}
      <span data-tauri-drag-region>
        {startupSlow
          ? 'The Koryphaios backend is not responding yet.'
          : 'Starting backend services…'}
      </span>
    {/if}
  </div>
{/if}

<!-- Also shown before the app is ready, so a backend that is down at launch
     is reported with its reason instead of an endless startup screen. -->
{#if appReady || startupSlow}
  <BackendDownOverlay />
{/if}

{#if appReady}
  <WindowResizeHandles />
  <GlobalTooltip />
  <UpdateDialog />
  <DesktopExitDialog />
  <svelte:boundary>
    {@render children()}
    {#snippet failed(error, reset)}
      <div class="app-render-error" role="alert">
        <span class="sr-only">{reportRenderBoundaryError(error)}</span>
        <h1>Koryphaios hit a rendering error</h1>
        <p>Reload the window to restore the workspace.</p>
        <button type="button" onclick={reset}>Retry</button>
      </div>
    {/snippet}
  </svelte:boundary>
{/if}

<style>
  .initial-load {
    position: fixed;
    inset: 0;
    z-index: 99999;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    background: var(--color-surface-0, #09090b);
    color: var(--color-text-muted, #a1a1aa);
    font-family: var(--font-sans, system-ui, sans-serif);
    font-size: 13px;
    letter-spacing: 0.02em;
  }

  .startup-error {
    max-width: 440px;
    border: 1px solid var(--color-border, #27272a);
    border-radius: 14px;
    padding: 20px;
    background: var(--color-surface-1, #111113);
    color: var(--color-text-primary, #f4f4f5);
  }

  .startup-error h1 {
    margin: 0 0 8px;
    font-size: 16px;
    font-weight: 600;
  }

  .startup-error p {
    margin: 0 0 14px;
    color: var(--color-text-secondary, #a1a1aa);
    line-height: 1.5;
  }

  .startup-error button {
    min-height: 36px;
    border: 1px solid var(--color-border, #3f3f46);
    border-radius: 9px;
    padding: 0 14px;
    background: var(--color-surface-2, #18181b);
    color: var(--color-text-primary, #f4f4f5);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }

  .startup-error button:disabled {
    opacity: 0.6;
    cursor: default;
  }

  .app-render-error {
    position: fixed;
    inset: 0;
    z-index: 99998;
    display: grid;
    place-content: center;
    gap: 8px;
    padding: 24px;
    background: var(--color-surface-0, #09090b);
    color: var(--color-text-primary, #f4f4f5);
    text-align: center;
  }

  .app-render-error h1 {
    margin: 0;
    font-size: 16px;
  }

  .app-render-error p {
    margin: 0 0 8px;
    color: var(--color-text-secondary, #a1a1aa);
  }

  .app-render-error button {
    justify-self: center;
    min-height: 34px;
    border: 1px solid var(--color-border, #3f3f46);
    border-radius: 8px;
    padding: 0 14px;
    background: var(--color-surface-2, #18181b);
    color: var(--color-text-primary, #f4f4f5);
    cursor: pointer;
  }
</style>
