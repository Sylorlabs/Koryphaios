<script lang="ts">
  import { onMount } from 'svelte';
  import ArrowRight from 'lucide-svelte/icons/arrow-right';
  import KorySelect from '$lib/components/KorySelect.svelte';
  import { computeNodesStore } from '$lib/stores/compute-nodes.svelte';
  import { deviceStore } from '$lib/stores/devices.svelte';
  import WorkspaceProfileEditor from './WorkspaceProfileEditor.svelte';
  import {
    launchKey,
    readLaunchProfiles,
    startPage,
    type BrowserLaunchProfile,
  } from './browser-launch-profiles';

  let {
    active,
    native,
    onopen,
    oncancel,
  }: {
    active: boolean;
    native: boolean;
    onopen: (url: string) => void;
    oncancel: () => void;
  } = $props();

  let saved = $state.raw<BrowserLaunchProfile[]>([]);
  let id = $state('automatic');
  let name = $state('');
  let address = $state('');
  let invalid = $state(false);
  let error = $state('');
  let notice = $state('');
  const url = $derived(startPage(address));
  const profiles = $derived([{ id: 'automatic', name: 'Unsaved' }, ...saved]);

  // Remote browsing needs a dedicated browser transport. Shell/agent access is
  // not a browser capability, and must not be used to execute browser launches.
  const machines = $derived([
    {
      value: 'local',
      label: 'This machine',
      description: native ? 'Temporary private browser' : 'Sandboxed web preview',
    },
    ...(deviceStore.status?.accountWideDeviceAccess === true
      ? deviceStore.status.peers
          .filter((peer) => peer.kind === 'desktop' && peer.id !== deviceStore.status?.local?.id)
          .map((peer) => ({
            value: 'desktop:' + peer.id,
            label: peer.name,
            description: peer.online ? 'Browser connection unavailable' : 'Offline',
            disabled: true,
          }))
      : []),
    ...computeNodesStore.pairedNodes().map((node) => ({
      value: 'compute:' + node.id,
      label: node.name,
      description: node.online ? 'Browser connection unavailable' : 'Offline',
      disabled: true,
    })),
  ]);

  onMount(() => {
    saved = readLaunchProfiles();
  });

  function choose(value: string) {
    const profile = saved.find((item) => item.id === value);
    id = profile?.id ?? (value === 'automatic' ? 'automatic' : '');
    name = profile?.name ?? '';
    address = profile?.url ?? '';
    error = notice = '';
  }

  function persist(next: BrowserLaunchProfile[], selected: string, message: string) {
    try {
      localStorage.setItem(launchKey(), JSON.stringify(next));
      saved = next;
      choose(selected);
      notice = message;
    } catch {
      error = 'Could not update profiles on this computer.';
    }
  }

  function save() {
    if (!active || invalid || !url || !name.trim()) return;
    const key =
      !id || id === 'automatic'
        ? (globalThis.crypto?.randomUUID?.() ?? 'profile-' + Date.now())
        : id;
    const profile = { id: key, name: name.trim(), url };
    const others = readLaunchProfiles().filter((item) => item.id !== key);
    if (others.some((item) => item.name.toLowerCase() === profile.name.toLowerCase())) {
      error = 'That profile name is already in use.';
      return;
    }
    persist([...others, profile], key, 'Profile saved.');
  }
</script>

<form
  aria-label="Browser profiles"
  oninput={() => (error = notice = '')}
  onsubmit={(event) => {
    event.preventDefault();
    save();
  }}
>
  <div>
    <h3>Browser settings</h3>
    <KorySelect
      label="Browser machine"
      value="local"
      options={machines}
      disabled={!active}
      onchange={() => {}}
    />
    {#if native}
      <p>New browser tabs open in a temporary private webview on this machine.</p>
    {:else}
      <p>This tab is a sandboxed web preview. Use the desktop app for a temporary private browser.</p>
    {/if}
    {#if machines.length > 1}
      <p>Other machines are listed here, but remote browsing is not connected.</p>
    {/if}
  </div>
  <div>
    <h3>Start page profiles</h3>
    <p>A profile saves only its name and start page on this computer, never cookies or sign-ins.</p>
  </div>
  <WorkspaceProfileEditor
    {profiles}
    value={id}
    bind:name
    bind:invalid
    disabled={!active}
    defaultName="My start page"
    label="Browser profile"
    onchange={choose}
    ondelete={(key) =>
      persist(
        readLaunchProfiles().filter((item) => item.id !== key),
        'automatic',
        'Profile deleted.',
      )}
  />
  <div>
    <label
      >Start page
      <input
        type="text"
        inputmode="url"
        placeholder="https://example.com"
        bind:value={address}
        autocomplete="off"
        spellcheck="false"
        aria-invalid={!!address && !url}
      />
    </label>
    {#if address && !url}
      <p role="alert">
        Use a complete HTTP or HTTPS address without credentials, parameters or a fragment.
      </p>
    {:else}
      <p>Use a public address. Keep private links and access tokens out of saved profiles.</p>
    {/if}
  </div>
  {#if error}<p role="alert">{error}</p>{:else if notice}<p role="status">{notice}</p>{/if}
  <div class="actions">
    <button type="button" onclick={oncancel}>Close</button>
    <button type="submit" disabled={!active || invalid || !url || !name.trim()}>Save profile</button
    >
    <button
      class="open"
      type="button"
      disabled={!active || !url}
      onclick={() => {
        if (active && url) onopen(url);
      }}>Open <ArrowRight size={14} /></button
    >
  </div>
</form>

<style>
  form {
    display: flex;
    flex-direction: column;
    gap: 16px;
    align-self: center;
    width: min(100%, 480px);
    padding: 20px;
    overflow: auto;
  }
  h3 {
    font-size: var(--text-sm);
    color: var(--color-text-primary);
    font-weight: var(--font-medium);
  }
  label {
    display: grid;
    gap: 6px;
    font-weight: var(--font-medium);
  }
  input {
    min-width: 0;
    padding: 8px 10px;
    color: var(--color-text-primary);
    border-radius: var(--radius-lg);
    border: 1px solid var(--color-border);
    background: var(--color-surface-1);
    font-weight: normal;
  }
  p {
    margin-top: 5px;
    color: var(--color-text-muted);
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  p[role='alert'] {
    color: var(--color-error);
  }
  .actions,
  button {
    display: flex;
    gap: 6px;
    align-items: center;
  }
  .actions {
    flex-wrap: wrap;
  }
  button {
    cursor: pointer;
    padding: 6px 10px;
    background: var(--color-surface-2);
    border-radius: var(--radius-md);
  }
  button:first-child {
    margin-right: auto;
    background: none;
  }
  .open {
    background: var(--color-accent);
    color: var(--color-on-accent);
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  input:focus,
  button:focus-visible {
    outline: 1px solid var(--color-accent);
  }
  button:hover:not(:disabled) {
    box-shadow: inset 0 0 0 1px var(--color-border);
  }
</style>
