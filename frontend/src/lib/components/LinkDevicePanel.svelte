<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { localTarget, linkedTarget } from '$lib/stores/sidebar-identity.svelte';
  import SidebarIdentityIcon from './SidebarIdentityIcon.svelte';
  import Monitor from 'lucide-svelte/icons/monitor';
  import Smartphone from 'lucide-svelte/icons/smartphone';
  import Link from 'lucide-svelte/icons/link';
  import Copy from 'lucide-svelte/icons/copy';
  import Check from 'lucide-svelte/icons/check';
  import LoaderCircle from 'lucide-svelte/icons/loader-circle';
  import TriangleAlert from 'lucide-svelte/icons/triangle-alert';
  import { deviceStore } from '$lib/stores/devices.svelte';
  import SettingsSwitch from './SettingsSwitch.svelte';
  import SettingsPage from './settings/SettingsPage.svelte';
  import { copyText } from '$lib/utils/clipboard';
  let {embedded=false, active=true}:{embedded?:boolean;active?:boolean}=$props();
  let name = $state('');
  let code = $state('');
  let relayUrl = $state('');
  let invitation = $state<{ code: string; expiresAt: number } | null>(null);
  let copied = $state('');
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let pairing = $state<{ identity: { name: string; id: string }; check: string } | null>(null);
  let busy = $state(false);
  let error = $state('');
  let now = $state(Date.now());
  const status = $derived(deviceStore.status);
  // The store replaces its status object after every poll. Only changes in
  // the scalar identity may restart the load effect or invalidate a draft.
  const ownerId = $derived(deviceStore.status?.local?.id);
  let observedOwner: string | undefined;
  let ownerGeneration = 0;
  let destroyed = false;
  const remaining = $derived(
    invitation ? Math.max(0, Math.ceil((invitation.expiresAt - now) / 1000)) : 0,
  );
  const desktopRelayReady = $derived(!!status?.relayUrl?.startsWith('https://'));
  function captureOwner() {
    const owner = ownerId;
    const generation = ownerGeneration;
    return () => !destroyed && !!owner && ownerId === owner && ownerGeneration === generation;
  }
  async function act(task: (current: () => boolean) => Promise<unknown>) {
    if (busy) return;
    const current = captureOwner();
    if (!current()) { error = 'Wait for this desktop identity to load.'; return; }
    busy = true;
    error = '';
    try {
      await task(current);
    } catch (e) {
      if (current()) error = e instanceof Error ? e.message : 'Could not complete device action';
    } finally {
      if (current()) busy = false;
    }
  }
  async function invite() {
    if (!status?.connected) return;
    await act(async (current) => {
      const result = await deviceStore.invite();
      if (!current()) return;
      invitation = result;
      now = Date.now();
    });
  }
  async function copy(value: string, key: string) {
    const current = captureOwner();
    if (!current()) return;
    try {
      await copyText(value);
      if (!current()) return;
      copied = key;
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => { if (current()) copied = ''; }, 2000);
    } catch (e) {
      if (current()) error = e instanceof Error ? e.message : 'Could not copy';
    }
  }
  let initialized = false;
  let draftOwnerId: string | undefined;
  let nameTouched = false;
  let relayTouched = false;
  // Preserve an existing pairing/draft when switching device sub-views, but
  // do not keep polling a hidden pane. Return refreshes status without
  // clobbering the user's unfinished name or relay value.
  $effect(() => {
    const ownerAtStart = ownerId;
    // Observe identity changes even while this pane is hidden. An observed
    // A→B→A transition invalidates the earlier pending operation.
    if (ownerAtStart !== observedOwner) {
      observedOwner = ownerAtStart;
      ownerGeneration++;
      busy = false;
      error = copied = '';
      clearTimeout(copyTimer);
      invitation = null;
      pairing = null;
    }
    if (ownerAtStart && draftOwnerId && ownerAtStart !== draftOwnerId) {
      // This is a different device identity, not a settings sub-view switch.
      // Never apply a previous device's name, relay draft or pairing code.
      initialized = false;
      nameTouched = relayTouched = false;
      name = relayUrl = code = '';
      invitation = null;
      pairing = null;
    }
    if (ownerAtStart) draftOwnerId = ownerAtStart;
    if (!active) return;
    const generation = ownerGeneration;
    let disposed=false;
    void untrack(() => deviceStore.load()).then(() => {
      const snapshot = deviceStore.status;
      const owner = snapshot?.local?.id;
      if (disposed || initialized || generation !== ownerGeneration || !owner ||
          (ownerAtStart && owner !== ownerAtStart)) return;
      if (!nameTouched) name = snapshot?.local?.name ?? '';
      if (!relayTouched) relayUrl = snapshot?.relayUrl ?? '';
      initialized = true;
    });
    now=Date.now();
    const timer = setInterval(() => {
      now = Date.now();
      void deviceStore.load();
    }, 3000);
    return () => {disposed=true;clearInterval(timer);};
  });
  onDestroy(() => {
    destroyed = true;
    ownerGeneration++;
    clearTimeout(copyTimer);
  });

</script>

<SettingsPage
  title={embedded ? "Linked devices" : "Link device"}
  {embedded}
  description="Connect your desktops. Your work stays on the device you choose; phone and tablet pairing is coming soon."
  width="narrow"
>
<div class="link-device">
  {#if status?.error && !status.connected}<p class="notice" role="status">
      <TriangleAlert size={15} />{status.error}
    </p>{/if}
  <div class="local-device">
    <div class="device-heading">
      <SidebarIdentityIcon target={localTarget()} size={22} />
      <div>
        <strong>{status?.local?.name ?? 'This desktop'}</strong><span
          >{status?.local?.os ?? 'Loading device…'} · This device</span
        >
      </div>
      <span class="badge">You are here</span>
    </div>
    <SettingsSwitch
      compact
      checked={status?.accountWideDeviceAccess !== false}
      label="Access all activated devices"
      description="After a device is paired and approved, you can use it and the other desktops linked through this device. This is local and account-optional; it does not trust unknown devices."
      onchange={() =>
        act(() =>
          deviceStore.configureAccountWideDeviceAccess(
            !(status?.accountWideDeviceAccess !== false),
          ),
        )}
    />
    <form
      class="field"
      onsubmit={(event) => {
        event.preventDefault();
        void act(() => deviceStore.rename(name));
      }}
    >
      <label for="device-name">Desktop name</label>
      <div class="input-row">
        <input
          id="device-name"
          bind:value={name}
          oninput={() => (nameTouched = true)}
          maxlength="80"
          placeholder={status?.osName ?? 'Device name'}
        /><button class="secondary" disabled={busy || !name.trim() || name === status?.local?.name}
          >Save</button
        >
      </div>
      <p class="hint">
        OS name: {status?.osName ?? '…'}. This name appears on your linked devices and new chats.
      </p>
    </form>
  </div>
  <div class="pairing-card">
    <div class="tabs" role="tablist" aria-label="Device to link">
      <button type="button" role="tab" aria-selected="true"><Monitor size={16} /> Another desktop</button>
      <button type="button" role="tab" aria-selected="false" disabled>
        <Smartphone size={16} /> Phone or tablet <small>Coming soon</small>
      </button>
    </div>
    <h3>Connect desktop to desktop</h3>
    <p>Open Devices → Linked devices on the other desktop and enter this device’s code. Confirm the same verification numbers on both screens.</p>
    {#if invitation && remaining > 0}
      <div class="invite-layout">
        <div class="code-block">
          <span>One-time device code</span>
          <div class="copy-row">
            <code>{invitation.code}</code><button
              class="icon-button"
              aria-label="Copy pairing code"
              onclick={() => void copy(invitation!.code, 'invite')}
              >{#if copied === 'invite'}<Check size={16} />{:else}<Copy size={16} />{/if}</button
            >
          </div>
          <span
            >Expires in {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, '0')}</span
          >
          <div class="actions">
            <button class="secondary" onclick={() => void copy(invitation!.code, 'invite')}
              >{#if copied === 'invite'}<Check size={14} /> Copied{:else}<Copy size={14} /> Copy code{/if}</button
            ><button
              class="text-button"
              onclick={() =>
                void act(async (current) => {
                  await deviceStore.stopInvite();
                  if (current()) invitation = null;
                })}>Cancel pairing</button
            >
          </div>
        </div>
      </div>
    {:else}
      <div class="actions">
        <button class="primary" disabled={busy || !status?.connected} onclick={invite}>
          {#if busy}<LoaderCircle size={15} class="animate-spin" />{:else}<Link size={15} />{/if}
          Create pairing code
        </button>
      </div>
      {#if invitation}<p class="hint">That code expired. Create a new one to continue.</p>{/if}
    {/if}
    {#if !desktopRelayReady}<div class="relay-setup">
        <h3>Connect both desktops to a relay</h3>
        <p>
          Use the same HTTPS relay reachable from both desktops. A localhost relay only connects on this computer.
        </p>
        <form
          class="input-row"
          onsubmit={(event) => {
            event.preventDefault();
            void act(async (current) => {
              await deviceStore.configureRelay(relayUrl.trim());
              if (!current()) return;
              invitation = null;
              pairing = null;
            });
          }}
        >
          <input
            type="url"
            aria-label="Device relay URL"
            placeholder="https://relay.example.com"
            pattern="https://.*"
            required
            bind:value={relayUrl}
            oninput={() => (relayTouched = true)}
          />
          <button class="secondary" disabled={busy || !relayUrl.trim().startsWith('https://')}
            >Connect relay</button
          >
        </form>
      </div>{/if}
    <div class="manual-link">
      <h3>Have a code from another desktop?</h3>
      <form
        class="input-row"
        onsubmit={(event) => {
          event.preventDefault();
          if (!status?.connected || code.replace(/[\s-]/g, '').length !== 20) return;
          void act(async (current) => {
            const result = await deviceStore.pair(code);
            if (current()) pairing = result;
          });
        }}
      >
        <input
          aria-label="Device pairing code"
          bind:value={code}
          maxlength="30"
          autocomplete="off"
          spellcheck="false"
          placeholder="XXXXX-XXXXX-XXXXX-XXXXX"
        /><button class="secondary" disabled={busy || !status?.connected || code.replace(/[\s-]/g, '').length !== 20}
          >Connect</button
        >
      </form>
    </div>
    {#if pairing}<div class="verification">
        <strong>Check both screens</strong>
        <div class="copy-row">
          <code>{pairing.check}</code><button
            class="secondary"
            onclick={() => void copy(pairing!.check, 'check')}
            >{#if copied === 'check'}<Check size={14} /> Copied{:else}<Copy size={14} /> Copy numbers{/if}</button
          >
        </div>
        <p>
          Confirm that {pairing.identity.name} shows these same numbers, then approve the request on that
          desktop.
        </p>
        {#if status?.peers.some((p) => p.id === pairing!.identity.id)}<strong class="success"
            >Device linked</strong
          >{/if}
      </div>{/if}
  </div>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#each status?.requests ?? [] as request (request.id)}
    <div class="verification">
      <h3>{request.identity.name} wants to link</h3>
      <span>{request.identity.os} · {request.identity.kind}</span>
      <div class="copy-row">
        <code>{request.check}</code><button
          class="secondary"
          onclick={() => void copy(request.check, request.id)}
          >{#if copied === request.id}<Check size={14} /> Copied{:else}<Copy size={14} /> Copy numbers{/if}</button
        >
      </div>
      <p>
        Approve only when these numbers match on the other device. Existing linked-device access is governed by your current device permissions.
      </p>
      <div class="input-row">
        <button
          class="primary"
          disabled={busy}
          onclick={() => void act(() => deviceStore.decide(request.id, true))}
          >Numbers match · Link</button
        ><button
          class="secondary"
          disabled={busy}
          onclick={() => void act(() => deviceStore.decide(request.id, false))}>Decline</button
        >
      </div>
    </div>
  {/each}
  <section class="linked">
    <h3>Linked devices <span class="count">{status?.peers.length ?? 0}</span></h3>
    {#if !status?.peers.length}<p class="empty">No linked devices yet.</p>{/if}
    {#each status?.peers ?? [] as peer (peer.id)}
      <article class="peer">
        <div class="device-heading">
          {#if peer.kind === 'mobile'}<Smartphone size={20} />{:else}<SidebarIdentityIcon target={linkedTarget(peer)} size={20} />{/if}
          <div>
            <strong>{peer.name}</strong><span
              >{peer.os} · {status?.authenticationRequired ? 'Sign-in required' : peer.online ? 'Connected' : 'Offline'}</span
            >
          </div>
          <button
            class="text-button"
            disabled={busy}
            onclick={() => void act(() => deviceStore.unlink(peer.id))}>Unlink</button
          >
        </div>
        {#if peer.kind === 'desktop'}<SettingsSwitch
            flat
            compact
            checked={peer.agentRouting}
            label={`Let agents on this desktop use ${peer.name}`}
            description="Outbound delegation only. Agents running here may discover workspaces and delegate work to this linked desktop. Off by default."
            onchange={() =>
              act(() => deviceStore.grants(peer.id, peer.allowAgents, !peer.agentRouting))}
          /><SettingsSwitch
            flat
            compact
            checked={peer.allowAgents}
            label={`Accept agents from ${peer.name} on this desktop`}
            description="Inbound delegation only. Agents running on the linked desktop may request work here. Off by default; user control remains available."
            onchange={() =>
              act(() => deviceStore.grants(peer.id, !peer.allowAgents, peer.agentRouting))}
          />{/if}
      </article>
    {/each}
  </section>
</div>
</SettingsPage>

<style>
  .link-device {
    display: grid;
    gap: 32px;
    min-width: 0;
    color: var(--color-text-primary);
  }
  h3 {
    font-size: 14px;
    font-weight: 600;
    margin: 0;
  }
  p {
    font-size: 13px;
    line-height: 1.55;
    color: var(--color-text-muted);
    margin: 0;
  }
  .local-device,
  .pairing-card,
  .relay-setup,
  .manual-link,
  .linked {
    display: grid;
    gap: 14px;
    min-width: 0;
  }
  .local-device {
    gap: 18px;
  }
  .pairing-card,
  .linked {
    padding-top: 28px;
    border-top: 1px solid var(--color-border);
  }
  .pairing-card > h3 {
    margin-top: 6px;
  }
  .pairing-card > p {
    margin-top: -6px;
  }
  .relay-setup,
  .manual-link {
    margin-top: 10px;
    padding-top: 22px;
    border-top: 1px solid var(--color-border);
  }
  .relay-setup p {
    margin-top: -6px;
  }
  .device-heading {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
    color: var(--color-text-secondary);
  }
  .device-heading > div {
    display: grid;
    gap: 3px;
    flex: 1;
    min-width: 0;
  }
  .device-heading strong {
    font-size: 14px;
    color: var(--color-text-primary);
    overflow-wrap: anywhere;
  }
  .device-heading span {
    font-size: 12px;
    color: var(--color-text-muted);
  }
  .badge {
    padding: 4px 9px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 500;
    color: var(--color-text-secondary);
    background: var(--color-surface-3);
    white-space: nowrap;
  }
  .field {
    display: grid;
    gap: 8px;
  }
  label {
    display: block;
    font-size: 12px;
    font-weight: 500;
    color: var(--color-text-secondary);
  }
  .input-row {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  input {
    min-width: 0;
    flex: 1;
    width: 100%;
    height: 38px;
    background: var(--color-surface-1);
    border: 1px solid var(--color-border);
    border-radius: 9px;
    padding: 0 12px;
    color: var(--color-text-primary);
    font-size: 13px;
    transition: border-color 0.15s;
  }
  input::placeholder {
    color: var(--color-text-muted);
  }
  input:focus {
    outline: none;
    border-color: var(--color-accent);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-accent) 18%, transparent);
  }
  button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    min-height: 38px;
    font-size: 13px;
    font-weight: 600;
    border-radius: 9px;
    padding: 0 14px;
    cursor: pointer;
    white-space: nowrap;
    transition:
      background-color 0.15s,
      border-color 0.15s,
      color 0.15s;
  }
  button:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .primary:disabled {
    background: var(--color-surface-3);
    color: var(--color-text-muted);
    box-shadow: none;
    opacity: 1;
  }
  button:focus-visible {
    outline: 2px solid var(--color-accent);
    outline-offset: 2px;
  }
  .primary {
    background: var(--color-accent);
    color: var(--color-on-accent);
    border: 1px solid transparent;
  }
  .primary:hover:not(:disabled) {
    background: var(--color-accent-hover);
  }
  .secondary {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
    border: 1px solid var(--color-border);
  }
  .secondary:hover:not(:disabled) {
    border-color: var(--color-border-bright);
  }
  .text-button {
    min-height: 32px;
    color: var(--color-text-muted);
    background: transparent;
    padding: 0 8px;
    border: 0;
  }
  .text-button:hover:not(:disabled) {
    color: var(--color-text-primary);
  }
  .hint {
    font-size: 12px;
  }
  .tabs {
    display: flex;
    gap: 4px;
    padding: 4px;
    background: var(--color-surface-1);
    border: 1px solid var(--color-border);
    border-radius: 11px;
  }
  .tabs button {
    flex: 1;
    min-height: 34px;
    background: transparent;
    color: var(--color-text-muted);
    border: 0;
    border-radius: 8px;
  }
  .tabs button small {
    font-size: 10px;
    font-weight: 500;
  }
  .tabs button:disabled {
    opacity: 0.6;
    flex-wrap: wrap;
    white-space: normal;
  }
  .tabs button:hover:not(:disabled) {
    color: var(--color-text-primary);
  }
  .tabs button[aria-selected='true'] {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  .invite-layout {
    display: flex;
    gap: 24px;
    align-items: center;
    margin-top: 8px;
  }
  .code-block {
    display: grid;
    gap: 12px;
    width: 100%;
    min-width: 0;
  }
  .code-block code {
    font-size: 18px;
    letter-spacing: 0.04em;
    overflow-wrap: anywhere;
  }
  .code-block span {
    font-size: 12px;
    color: var(--color-text-muted);
  }
  .copy-row,
  .actions {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .copy-row {
    justify-content: space-between;
    flex-wrap: wrap;
  }
  .actions {
    flex-wrap: wrap;
  }
  .icon-button {
    min-height: 34px;
    padding: 0 9px;
    border: 1px solid var(--color-border);
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  .verification {
    display: grid;
    gap: 10px;
    padding: 22px;
    border: 1px solid color-mix(in srgb, var(--color-accent) 55%, var(--color-border));
    border-radius: 12px;
    background: color-mix(in srgb, var(--color-accent) 6%, var(--color-surface-2));
  }
  .verification code {
    display: block;
    font-size: 28px;
    letter-spacing: 0.15em;
    margin: 6px 0;
  }
  .verification > span {
    font-size: 12px;
    color: var(--color-text-muted);
  }
  .verification > .input-row {
    margin-top: 6px;
  }
  .pairing-card > .verification {
    margin-top: 8px;
  }
  .count {
    display: inline-flex;
    min-width: 20px;
    justify-content: center;
    padding: 1px 6px;
    margin-left: 6px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 500;
    color: var(--color-text-secondary);
    background: var(--color-surface-3);
  }
  .empty {
    padding: 16px 18px;
    border: 1px dashed var(--color-border);
    border-radius: 12px;
  }
  .peer {
    display: grid;
    gap: 4px;
    padding: 14px 16px;
    border-radius: 12px;
    background: var(--color-surface-1);
  }
  .success {
    color: var(--color-success);
    font-size: 13px;
  }
  .notice,
  .error {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 12px 14px;
    border-radius: 10px;
    font-size: 13px;
    line-height: 1.5;
  }
  .notice {
    color: var(--color-text-secondary);
    background: var(--color-warning-bg);
    border: 1px solid color-mix(in srgb, var(--color-warning) 35%, transparent);
  }
  .notice :global(svg) {
    flex-shrink: 0;
    margin-top: 2px;
    color: var(--color-warning);
  }
  .error {
    color: var(--color-error);
    background: var(--color-error-bg);
    border: 1px solid color-mix(in srgb, var(--color-error) 35%, transparent);
  }
  @media (max-width: 600px) {
    .link-device {
      gap: 24px;
    }
    .invite-layout {
      flex-direction: column;
      align-items: flex-start;
    }
    .input-row {
      flex-wrap: wrap;
    }
    .input-row input {
      flex-basis: 100%;
    }
    .tabs button {
      font-size: 12px;
    }
    .badge {
      display: none;
    }
  }
</style>
