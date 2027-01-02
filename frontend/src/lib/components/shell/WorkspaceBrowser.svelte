<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { getCurrentWebview } from '@tauri-apps/api/webview';
  import ArrowLeft from 'lucide-svelte/icons/arrow-left';
  import ArrowRight from 'lucide-svelte/icons/arrow-right';
  import RotateCw from 'lucide-svelte/icons/rotate-cw';
  import Globe from 'lucide-svelte/icons/globe';
  import ExternalLink from 'lucide-svelte/icons/external-link';
  import ComputerUseIndicator from '../ComputerUseIndicator.svelte';
  import KorySelect from '$lib/components/KorySelect.svelte';
  import Settings2 from 'lucide-svelte/icons/settings-2';
  import BrowserLaunchProfiles from './BrowserLaunchProfiles.svelte';
  import { isMac } from '$lib/utils/platform';
  import { connectWorkspaceBrowser } from './workspace-browser-control';
  import {
    browserAddress,
    browserBounds,
    type BrowserPage,
    type InstalledBrowser,
  } from './workspace-browser';

  let {
    tabId,
    sessionId = '',
    active,
    initialUrl,
    ontitle,
  }: {
    tabId: string;
    sessionId?: string;
    active: boolean;
    initialUrl?: string;
    ontitle: (title: string) => void;
  } = $props();

  const native = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  let profilesOpen = $state(false);
  const profileLabel = 'Browser profiles';
  let host: HTMLDivElement;
  let input = $state<HTMLInputElement>();
  let address = $state('');
  let current = $state('');
  let error = $state('');
  let loading = $state(false);
  let browsers = $state<InstalledBrowser[]>([]);
  let ready = $state(false);
  let loadedOrigin = $state('');
  let revision = $state(0);
  let id = '';
  let lastLayout = '';
  let pending = '';
  let mounted = false;
  let lastPage = '';
  let disposed = false;
  let queue = Promise.resolve();

  function command(action: { type: string; bounds?: object; url?: string }) {
    // A close during the first navigation must run after add_child completes.
    queue = queue
      .then(() => invoke<void>('workspace_browser', { id, action }))
      .catch((reason) => {
        if (disposed) return;
        if (action.type === 'navigate' && action.url === current) {
          current = lastPage;
          if (!lastPage) {
            command({ type: 'close' });
            mounted = false;
            lastLayout = '';
          }
          ontitle(lastPage ? new URL(lastPage).host : 'Browser');
        }
        loading = false;
        error = String(reason);
      });
  }

  function layout() {
    if (!native || !ready || disposed) return;
    const bounds = active && !profilesOpen ? browserBounds(host) : null;
    if (!bounds) {
      if (lastLayout) command({ type: 'hide' });
      lastLayout = '';
      return;
    }
    const key = JSON.stringify(bounds);
    if (pending) {
      command({ type: 'navigate', url: pending, bounds });
      pending = '';
      mounted = true;
    } else if (!mounted || key === lastLayout) return;
    else command({ type: 'layout', bounds });
    lastLayout = key;
  }

  function navigate() {
    const url = browserAddress(address);
    if (!url || url.origin === location.origin) {
      error = 'Enter an HTTP or HTTPS address outside the app.';
      return;
    }
    error = '';
    address = current = url.href;
    ontitle(url.host);
    if (native) {
      loading = true;
      pending = current;
      layout();
    } else revision++;
  }

  async function openExternal(browserId: string) {
    const url = browserAddress(address);
    if (!url || url.origin === location.origin) {
      error = 'Enter a valid website address outside the app first.';
      return;
    }
    error = '';
    try {
      await invoke('open_in_installed_browser', { browserId, url: url.href });
    } catch (reason) {
      error = String(reason);
    }
  }

  async function openDefaultBrowser() {
    const url = browserAddress(address);
    if (!url || url.origin === location.origin) {
      error = 'Enter a valid website address outside the app first.';
      return;
    }
    error = '';
    try {
      // Explicit human click only. Use the same installed system URL opener
      // as other app links; no native child/profile transfer or hidden proxy.
      const { open } = await import('@tauri-apps/plugin-shell');
      await open(url.href);
    } catch (reason) {
      error = String(reason);
    }
  }

  onMount(() => {
    if (initialUrl) {
      address = initialUrl;
      navigate();
    } else if (active) input?.focus();
    if (!native) return;
    // Give remounts their own identity while old native closes finish.
    id = crypto.randomUUID();
    void invoke<InstalledBrowser[]>('list_installed_browsers')
      .then((list) => {
        browsers = list;
      })
      .catch(() => {
        error = 'Could not load installed browsers.';
      });
    const listening = getCurrentWebview().listen<BrowserPage>(
      'workspace-browser-page',
      ({ payload }) => {
        if (disposed || payload.id !== id) return;
        const url = browserAddress(payload.url);
        if (!url) return;
        if (document.activeElement !== input || address === current) address = url.href;
        current = lastPage = url.href;
        loading = payload.loading;
        if (!payload.loading) loadedOrigin = url.origin;
        ontitle(url.host);
      },
    );
    void listening.then(
      () => {
        ready = true;
      },
      (reason) => {
        error = String(reason);
      },
    );
    return () => {
      disposed = true;
      void listening.then(
        (off) => off(),
        () => {},
      );
      if (mounted) command({ type: 'close' });
    };
  });

  $effect(() => {
    if (!native || !isMac() || !sessionId || !ready || !loadedOrigin) return;
    return connectWorkspaceBrowser(id, sessionId, tabId, new URL(loadedOrigin));
  });

  $effect(() => {
    if (!ready || !current) return;
    if (!active || profilesOpen) {
      untrack(layout);
      return;
    }
    let frame = 0;
    function schedule() {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          layout();
        });
    }
    const resize = new ResizeObserver(schedule);
    const mutations = new MutationObserver(schedule);
    resize.observe(host);
    mutations.observe(document.body, {
      childList: true,
      attributes: true,
      subtree: true,
      attributeFilter: ['style', 'class', 'hidden', 'open'],
    });
    document.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    document.addEventListener('visibilitychange', layout);
    document.addEventListener('transitionend', schedule);
    schedule();
    return () => {
      resize.disconnect();
      mutations.disconnect();
      document.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      document.removeEventListener('visibilitychange', layout);
      document.removeEventListener('transitionend', schedule);
      cancelAnimationFrame(frame);
    };
  });
</script>

<section class="workspace-browser" data-tab-id={tabId} aria-label="Workspace browser">
  <form
    onsubmit={(e) => {
      e.preventDefault();
      if (!profilesOpen) navigate();
    }}
  >
    {#if profilesOpen}
      <strong class="settings-title">Browser</strong>
    {:else}
      {#if native}
        <button
          type="button"
          title="Back"
          aria-label="Back"
          disabled={!current}
          onclick={() => command({ type: 'back' })}><ArrowLeft size={15} /></button
        >
        <button
          type="button"
          title="Forward"
          aria-label="Forward"
          disabled={!current}
          onclick={() => command({ type: 'forward' })}><ArrowRight size={15} /></button
        >
      {/if}
      <button
        type="button"
        title="Reload"
        aria-label="Reload"
        disabled={!current}
        onclick={() => {
          if (native) command({ type: 'reload' });
          else revision++;
        }}><RotateCw size={14} /></button
      >
      <div class="address">
        <Globe size={14} />
        <input
          bind:this={input}
          aria-label="Website address"
          placeholder="Enter a URL"
          spellcheck="false"
          autocomplete="off"
          bind:value={address}
          onfocus={() => input?.select()}
          onkeydown={(event) => {
            if (event.key === 'Escape') {
              address = current;
              input?.blur();
              error = '';
            }
          }}
        />
        <button type="submit" title="Go" aria-label="Go" disabled={!address.trim()}
          ><ArrowRight size={14} /></button
        >
      </div>
      {#if native}
        <button type="button" title="Open in default browser" aria-label="Open in default browser"
          disabled={!address.trim()} onclick={openDefaultBrowser}><ExternalLink size={15} /></button>
      {/if}
      {#if native && browsers.length}
        <div class="external">
          <KorySelect
            value=""
            label="Open in installed browser"
            placeholder="Open in"
            flat
            dense
            disabled={!address.trim()}
            onchange={openExternal}
            options={browsers.map((browser) => ({
              value: browser.id,
              label: browser.name,
              description: browser.isDefault ? 'System default' : undefined,
            }))}
          />
        </div>
      {:else if !native && current}
        <a
          href={current}
          target="_blank"
          rel="noopener noreferrer"
          title="Open in a new tab"
          aria-label="Open in a new tab"><ExternalLink size={15} /></a
        >
      {/if}
    {/if}
    <button
      type="button"
      aria-label={profileLabel}
      title={profileLabel}
      aria-expanded={profilesOpen}
      onclick={() => (profilesOpen = !profilesOpen)}><Settings2 size={15} /></button
    >
  </form>
  {#if active && !profilesOpen}<ComputerUseIndicator {tabId} />{/if}
  {#if profilesOpen}
    <BrowserLaunchProfiles
      {active}
      {native}
      oncancel={() => (profilesOpen = false)}
      onopen={(url) => {
        profilesOpen = false;
        address = url;
        navigate();
      }}
    />
  {/if}
  {#if !profilesOpen && error}<p role="alert">{error}</p>{/if}
  {#if !profilesOpen && !native && current}
    <p>
      Some sites block previews. <a href={current} target="_blank" rel="noopener noreferrer"
        >Open in a new tab</a
      >
    </p>
  {/if}
  <div class="viewport" hidden={profilesOpen} bind:this={host} aria-busy={loading}>
    {#if !current}
      <div class="empty">
        <Globe size={30} strokeWidth={1.5} />
        <strong>{native ? 'Built-in browser' : 'Web preview'}</strong>
        {#if native}
          <span>Enter a URL to browse privately here. Sign in on the site as usual.</span>
          <span>Already signed in elsewhere? Enter the URL, then use <b>Open in default browser</b>{browsers.length ? ' or choose an installed browser' : ''}.</span>
        {:else}
          <span>Enter a website or localhost address above.</span>
        {/if}
      </div>
    {:else if native}
      <span class="status">{loading ? 'Loading…' : 'Browser paused'}</span>
    {:else}
      {#key revision}
        <iframe
          title="Website preview"
          sandbox="allow-scripts allow-forms"
          referrerpolicy="no-referrer"
          src={current}
        ></iframe>
      {/key}
    {/if}
  </div>
</section>

<style>
  /* Native child webviews sit above the document. Reserve a narrow gutter
     for the glow so it never covers the page or intercepts a pointer event. */
  .workspace-browser:has(> :global(.computer-indicator)) .viewport {
    margin: 3px;
    box-shadow: 0 0 0 1px var(--color-accent), 0 0 8px var(--color-accent);
  }
  .viewport[hidden] {
    display: none;
  }
  .settings-title {
    flex: 1;
    padding-left: 6px;
  }
  button[aria-expanded='true'] {
    background: var(--color-surface-3);
    color: var(--color-accent);
  }
  .workspace-browser {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    min-width: 0;
    color: var(--color-text-secondary);
    background: var(--color-surface-0);
    font-size: var(--text-xs);
  }
  form,
  .address,
  button,
  form a,
  .viewport,
  .empty {
    display: flex;
    align-items: center;
  }
  form {
    padding: 6px 8px;
    gap: 2px;
    border-bottom: 1px solid var(--color-border);
  }
  .address {
    background: var(--color-surface-2);
    border: 1px solid var(--color-border);
    border-radius: 8px;
    padding: 0 2px 0 9px;
    flex: 1;
    min-width: 0;
    gap: 6px;
    margin-inline: 3px;
  }
  .address:focus-within {
    border-color: var(--color-accent);
  }
  input {
    flex: 1;
    width: 0;
    min-width: 0;
    color: var(--color-text-primary);
    background: none;
    outline: none;
  }
  button,
  form a {
    width: 26px;
    height: 26px;
    flex: none;
    border-radius: 6px;
    justify-content: center;
  }
  button:disabled {
    opacity: 0.4;
  }
  button:enabled:hover,
  form a:hover {
    color: var(--color-text-primary);
    background: var(--color-surface-3);
  }
  .external {
    width: 96px;
  }
  p {
    margin: 0;
    padding: 6px 12px;
    overflow-wrap: anywhere;
  }
  p a {
    color: var(--color-accent);
  }
  p[role='alert'] {
    color: var(--color-error);
  }
  .viewport {
    flex: 1;
    min-height: 0;
    overflow: hidden;
    justify-content: center;
  }
  .empty {
    text-align: center;
    line-height: 1.5;
    flex-direction: column;
    gap: 8px;
    color: var(--color-text-muted);
    padding: 20px;
    max-width: 320px;
  }
  .empty b {
    color: var(--color-text-primary);
    font-weight: 500;
  }
  strong {
    font-size: var(--text-sm);
    color: var(--color-text-primary);
  }
  .status {
    color: var(--color-text-muted);
  }
  iframe {
    width: 100%;
    height: 100%;
    border: 0;
  }
</style>
