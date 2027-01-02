<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import FolderOpen from 'lucide-svelte/icons/folder-open';
  import Plus from 'lucide-svelte/icons/plus';
  import KorySelect from '$lib/components/KorySelect.svelte';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import WorkspaceProfileEditor from './WorkspaceProfileEditor.svelte';
  import {
    automaticId,
    deviceChoice,
    updateProfile,
    removeProfile,
    matchSimulatorPreference,
    type SimulatorPlatform,
    type SimulatorDevice,
    type SimulatorPreferences,
  } from './simulator-preferences';

  let {
    platform,
    active,
    prefs,
    devices,
    onapply,
    oncancel,
    ondevicecreated,
  }: {
    platform: SimulatorPlatform;
    active: boolean;
    prefs: SimulatorPreferences;
    devices: SimulatorDevice[];
    onapply: (value: SimulatorPreferences) => void;
    oncancel: () => void;
    ondevicecreated?: (device: SimulatorDevice) => void;
  } = $props();

  type Tool = { path: string; name: string };
  type ToolchainCheck = {
    location: string;
    version: string;
    sdkVersion?: string;
    emulatorPresent?: boolean;
    emulatorVersion?: string;
  };
  type OptionItem = { id: string; name: string; description?: string };
  type CreateOptions = { deviceTypes: OptionItem[]; runtimes: OptionItem[] };

  const ios = $derived(platform === 'ios');
  let tools = $state<Tool[]>([]);
  let toolPath = $state('');
  let deviceSetPath = $state('');
  let scanning = $state(false);
  let picking = $state(false);
  let error = $state('');
  let checkingTools = $state(false);
  let checkResult = $state.raw<{ key: string; value?: ToolchainCheck; error?: string }>();
  const pathLabel = $derived(ios ? 'Xcode app or Developer directory' : 'Android SDK folder');
  const detected = $derived(tools.find((tool) => tool.path === toolPath.trim()));
  const options = $derived([
    { value: '', label: 'Automatic' },
    ...tools.map((tool) => ({ value: tool.path, label: tool.name, description: tool.path })),
    ...(toolPath.trim() && !detected ? [{ value: toolPath.trim(), label: 'Custom location' }] : []),
  ]);

  let profileId = $state('');
  let name = $state('');
  let invalid = $state(false);
  let preferredId = $state('');
  let preferredName = $state('');
  let preferredAvdName = $state('');
  let finding = $state(false);
  let discovered = $state.raw<{ key: string; list: SimulatorDevice[] }>();

  // Create new virtual device state
  let createOptions = $state.raw<CreateOptions | null>(null);
  let createOptionsOwner = $state('');
  let createDiscoveryError = $state('');
  let createOptionsSequence = 0;
  let draftGeneration = 0;
  let mounted = true;
  onMount(() => () => { mounted = false; draftGeneration++; });
  let loadingCreateOptions = $state(false);
  let newDeviceName = $state('');
  let newDeviceType = $state('');
  let newDeviceRuntime = $state('');
  let creatingDevice = $state(false);
  let createError = $state('');
  let createStatus = $state('');

  const current = $derived(prefs.profiles.find((item) => item.id === prefs.activeId)!);
  const draftPaths = $derived({
    toolPath: toolPath.trim() || undefined,
    deviceSetPath: ios ? deviceSetPath.trim() || undefined : undefined,
  });
  const locationKey = $derived(JSON.stringify([platform,profileId,draftPaths]));
  const currentCheck = $derived(checkResult?.key === locationKey ? checkResult : undefined);
  const candidates = $derived(
    discovered?.key === locationKey
      ? discovered.list
      : current.toolPath === draftPaths.toolPath &&
          current.deviceSetPath === draftPaths.deviceSetPath
        ? devices
        : [],
  );
  // A reused Android port must not label an unavailable preference as
  // another AVD. Keep the old choice until the user explicitly changes it.
  const preferredMatch = $derived(matchSimulatorPreference(platform,candidates,{
    deviceId: preferredId || undefined, deviceAvdName: preferredAvdName || undefined,
  }));
  const missingDevice = $derived(!!preferredId && !preferredMatch);
  const choices = $derived([
    { value: '', label: 'First running device' },
    ...candidates.map(deviceChoice),
    ...(missingDevice
      ? [
          {
            value: 'saved-device',
            label: preferredName || preferredId,
            description: 'Saved device',
          },
        ]
      : []),
  ]);
  const automatic = $derived(profileId === automaticId);
  const defaultName = $derived.by(() => {
    let next = 'My setup';
    let suffix = 2;
    while (prefs.profiles.some((profile) => profile.name.toLowerCase() === next.toLowerCase()))
      next = 'My setup ' + suffix++;
    return next;
  });
  const saveAsNew = $derived(
    automatic && !!(name.trim() || draftPaths.toolPath || draftPaths.deviceSetPath),
  );

  const deviceTypeOptions = $derived(
    (createOptions?.deviceTypes ?? []).map((item) => ({
      value: item.id,
      label: item.name,
      description: item.description,
    })),
  );
  const runtimeOptions = $derived(
    (createOptions?.runtimes ?? []).map((item) => ({
      value: item.id,
      label: item.name,
      description: item.description,
    })),
  );
  const canCreateDevice = $derived(
    active &&
      !creatingDevice &&
      !loadingCreateOptions &&
      !!newDeviceName.trim() &&
      !!newDeviceType &&
      !!newDeviceRuntime,
  );

  function edit(id: string) {
    profileId = id;
    name = '';
    error = '';
    const profile = prefs.profiles.find((item) => item.id === id);
    // Start new profiles from the current draft, including its device.
    if (!profile) return;
    name = id === automaticId ? '' : profile.name;
    toolPath = profile.toolPath ?? '';
    deviceSetPath = profile.deviceSetPath ?? '';
    preferredId = profile.deviceId ?? '';
    preferredName = profile.deviceName ?? '';
    preferredAvdName = profile.deviceAvdName ?? '';
  }
  $effect(() => {
    const source = prefs;
    untrack(() => edit(source.activeId));
  });

  async function checkTools() {
    if (!active || checkingTools) return;
    const key = locationKey;
    const revision = draftGeneration;
    checkingTools = true;
    checkResult = undefined;
    try {
      const value = await invoke<ToolchainCheck>('check_workspace_simulator_toolchain', {
        platform,
        options: { ...draftPaths, refresh: true },
      });
      if (mounted && active && key === locationKey && revision === draftGeneration) checkResult = { key, value };
    } catch (reason) {
      if (mounted && active && key === locationKey && revision === draftGeneration) checkResult = { key, error: String(reason) };
    } finally {
      checkingTools = false;
    }
  }

  async function findDevices() {
    if (!active || finding) return;
    const key = locationKey;
    const revision = draftGeneration;
    finding = true;
    error = '';
    try {
      const list = await invoke<SimulatorDevice[]>('list_workspace_simulators', {
        platform,
        options: draftPaths,
      });
      if (mounted && active && key === locationKey && revision === draftGeneration) discovered = { key, list };
    } catch (reason) {
      if (mounted && active && key === locationKey && revision === draftGeneration) error = String(reason);
    } finally {
      finding = false;
    }
  }

  async function loadCreateOptions() {
    if (!active) return;
    const key = locationKey;
    const revision = draftGeneration;
    const sequence = ++createOptionsSequence;
    loadingCreateOptions = true;
    createOptions = null;
    createOptionsOwner = '';
    createDiscoveryError = '';
    createError = '';
    try {
      const result = await invoke<CreateOptions>('list_workspace_simulator_create_options', {
        platform,
        ...(draftPaths.toolPath || draftPaths.deviceSetPath ? { options: draftPaths } : {}),
      });
      if (!mounted || !active || key !== locationKey || revision !== draftGeneration || sequence !== createOptionsSequence) return;
      createOptions = result;
      createOptionsOwner = key;
      if (!result.deviceTypes.some((item) => item.id === newDeviceType)) {
        newDeviceType = result.deviceTypes[0]?.id ?? '';
      }
      if (!result.runtimes.some((item) => item.id === newDeviceRuntime)) {
        newDeviceRuntime = result.runtimes[0]?.id ?? '';
      }
    } catch (reason) {
      if (mounted && active && key === locationKey && revision===draftGeneration && sequence===createOptionsSequence) {
        createOptions = null;
        createDiscoveryError = String(reason);
      }
    } finally {
      if (sequence===createOptionsSequence) loadingCreateOptions = false;
    }
  }

  async function createDevice() {
    if (!canCreateDevice) return;
    creatingDevice = true;
    createError = '';
    createStatus = '';
    const key = locationKey;
    const revision = draftGeneration;
    const startingList = [...candidates];
    const activePaths = current.toolPath === draftPaths.toolPath && current.deviceSetPath === draftPaths.deviceSetPath &&
      profileId === prefs.activeId;
    try {
      const created = await invoke<SimulatorDevice>('create_workspace_simulator', {
        platform,
        name: newDeviceName.trim(),
        deviceType: newDeviceType,
        runtime: newDeviceRuntime,
        ...(draftPaths.toolPath || draftPaths.deviceSetPath ? { options: draftPaths } : {}),
      });
      if (!mounted || !active || key !== locationKey || revision !== draftGeneration) return;
      const nextList = [...startingList.filter((item) => item.id !== created.id), created];
      discovered = { key, list: nextList };
      preferredId = created.id;
      preferredName = created.name;
      preferredAvdName = created.avdName ?? '';
      newDeviceName = '';
      createStatus = `Created ${created.name}.`;
      if (activePaths) ondevicecreated?.(created);
    } catch (reason) {
      if (mounted && active && key === locationKey && revision === draftGeneration) createError = String(reason);
    } finally {
      creatingDevice = false;
    }
  }

  function apply() {
    if (!active || picking || invalid || finding || creatingDevice) return;
    const id =
      saveAsNew || !profileId
        ? (globalThis.crypto?.randomUUID?.() ??
          `profile-${Date.now()}-${Math.random().toString(36).slice(2)}`)
        : profileId;
    onapply(
      updateProfile(prefs, {
        id,
        name: id === automaticId ? 'Automatic' : name.trim() || defaultName,
        ...draftPaths,
        deviceId: preferredId || undefined,
        deviceName: preferredName || undefined,
        deviceAvdName: ios ? undefined : preferredAvdName || undefined,
      }),
    );
  }

  $effect(() => {
    if (!active) return;
    let cancelled = false;
    scanning = true;
    error = '';
    void invoke<Tool[]>('list_workspace_simulator_tools', { platform })
      .then((items) => {
        if (!cancelled) tools = items;
      })
      .catch((reason) => {
        if (!cancelled) error = String(reason);
      })
      .finally(() => {
        if (!cancelled) scanning = false;
      });
    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    const enabled = active;
    void locationKey;
    draftGeneration++;
    // A→B→A is a new draft generation, not the first request's authority.
    createOptions = null;
    createOptionsOwner = '';
    discovered = undefined;
    createStatus = '';
    createError = '';
    createDiscoveryError = '';
    checkResult = undefined;
    if (!enabled) return;
    void untrack(loadCreateOptions);
  });

  async function browse(deviceSet: boolean) {
    if (!active || picking || creatingDevice) return;
    const revision = draftGeneration;
    const key = locationKey;
    error = '';
    picking = true;
    try {
      const selected = await invoke<string | null>('select_folder_dialog');
      if (selected && mounted && active && revision===draftGeneration && key===locationKey) {
        if (deviceSet) deviceSetPath = selected;
        else toolPath = selected;
      }
    } catch (reason) {
      error = String(reason);
    } finally {
      picking = false;
    }
  }
</script>

<form
  aria-label="Simulator settings"
  onsubmit={(event) => {
    event.preventDefault();
    apply();
  }}
>
  <section class="section">
    <h3>{ios ? 'iOS Simulator' : 'Android Emulator'} profiles</h3>
    <p>Profiles configure the local desktop only, not linked or remote machines. iOS requires macOS and Xcode; Android requires local platform-tools and an emulator installation to create or boot virtual devices.</p>
    <div class="group">
      <WorkspaceProfileEditor
        profiles={prefs.profiles}
        value={profileId}
        bind:name
        bind:invalid
        {defaultName}
        disabled={picking || creatingDevice || !active}
        onchange={edit}
        ondelete={(id) => onapply(removeProfile(prefs, id))}
      />
      {#if automatic}
        <p>
          {saveAsNew
            ? 'Applying these settings creates a new profile.'
            : 'Choose custom paths or enter a name to save a new profile.'}
        </p>
      {/if}
    </div>
  </section>

  <section class="section">
    <div class="field-group">
      <span>{ios ? 'Xcode installation' : 'Android SDK installation'}</span>
      <KorySelect
        label={ios ? 'Xcode installation' : 'Android SDK installation'}
        value={toolPath.trim()}
        {options}
        disabled={picking || creatingDevice}
        onchange={(value) => (toolPath = value)}
      />
      {#if scanning}<p role="status">Looking for installations…</p>{/if}
    </div>

    <div class="field-group">
      <span>{pathLabel}</span>
      <div class="field">
        <input
          aria-label={pathLabel}
          placeholder="Automatic"
          bind:value={toolPath}
          disabled={creatingDevice}
          spellcheck="false"
          autocomplete="off"
        />
        <button
          type="button"
          aria-label={'Browse for ' + pathLabel}
          title="Choose folder"
          disabled={picking || creatingDevice}
          onclick={() => browse(false)}><FolderOpen size={15} /></button
        >
      </div>
      {#if ios}<p>
          Paste an Xcode app path, including a beta, or choose its Contents/Developer folder.
        </p>
      {:else}<p>Choose the SDK folder containing platform-tools.</p>{/if}
    </div>

    {#if ios}
      <div class="field-group">
        <span>CoreSimulator device set</span>
        <div class="field">
          <input
            aria-label="CoreSimulator device set"
            placeholder="Default device set"
            bind:value={deviceSetPath}
            disabled={creatingDevice}
            spellcheck="false"
            autocomplete="off"
          />
          <button
            type="button"
            aria-label="Browse for CoreSimulator device set"
            title="Choose folder"
            disabled={picking || creatingDevice}
            onclick={() => browse(true)}><FolderOpen size={15} /></button
          >
        </div>
      </div>
    {/if}

    <div class="field-group">
      <div class="field">
        <button
          type="button"
          disabled={!active || picking || checkingTools || creatingDevice}
          onclick={() => void checkTools()}
        >{checkingTools ? 'Checking toolchain…' : 'Check toolchain'}</button>
      </div>
      {#if currentCheck?.value}
        {@const result = currentCheck.value}
        <p role="status">
          {result.version}{result.sdkVersion ? ' · iOS Simulator SDK ' + result.sdkVersion : ''}
          {result.emulatorVersion ? ' · ' + result.emulatorVersion : result.emulatorPresent === true ? ' · Emulator executable found; version unverified' : result.emulatorPresent === false ? ' · Emulator tool missing' : ''}
        </p>
        <p>{result.location}</p>
      {:else if currentCheck?.error}
        <p role="alert">{currentCheck.error}</p>
      {/if}
    </div>

    <div class="field-group">
      <span>Preferred device</span>
      <div class="profile-row">
        <div class="profile-picker">
          <KorySelect
            label="Preferred device"
            value={missingDevice ? 'saved-device' : preferredMatch?.id ?? ''}
            options={choices}
            searchable={choices.length > 7}
            disabled={picking || finding || creatingDevice}
            onchange={(id) => {
              if (id === 'saved-device') return;
              preferredId = id;
              const chosen = candidates.find((device) => device.id === id);
              preferredName = chosen?.name ?? (id ? preferredName : '');
              preferredAvdName = chosen?.avdName ?? '';
            }}
          />
        </div>
        <button
          type="button"
          disabled={finding || picking || creatingDevice || !active}
          aria-label="Find devices"
          title="Find devices with these settings"
          onclick={findDevices}><RefreshCw size={14} /></button
        >
      </div>
      {#if finding}<p role="status">Looking for devices…</p>
      {:else if !candidates.length}<p>
          Use Find devices to check these paths, or create a new device below.
        </p>{/if}
    </div>
  </section>

  <section class="section create-section" aria-label="Create new device">
    <div class="section-head">
      <h3>Create new device</h3>
      <button
        type="button"
        class="subtle"
        disabled={loadingCreateOptions || !active}
        aria-label="Reload device models"
        title="Reload available models and OS versions"
        onclick={loadCreateOptions}><RefreshCw size={13} /></button
      >
    </div>
    <p>
      {ios
        ? 'Add an iPhone, iPad mini, iPad Air, or iPad Pro simulator directly.'
        : 'Add a new Android phone, tablet, or foldable virtual device from detected image files (not boot-tested).'}
    </p>
    {#if loadingCreateOptions}
      <p role="status">Loading available models…</p>
    {:else if createDiscoveryError}
      <p role="alert">Could not verify available models and runtimes: {createDiscoveryError}</p>
    {:else if deviceTypeOptions.length && runtimeOptions.length}
      <div class="field-group">
        <span>Device name</span>
        <div class="field">
          <input
            aria-label="New device name"
            placeholder={ios ? 'e.g. iPad mini' : 'e.g. Pixel Tablet'}
            bind:value={newDeviceName}
            maxlength="80"
            autocomplete="off"
            disabled={creatingDevice}
          />
        </div>
      </div>
      <div class="field-group">
        <span>Device model</span>
        <KorySelect
          label="Device model"
          value={newDeviceType}
          options={deviceTypeOptions}
          searchable={deviceTypeOptions.length > 6}
          disabled={creatingDevice}
          onchange={(value) => {
            newDeviceType = value;
            if (!newDeviceName.trim()) {
              const selectedModel = deviceTypeOptions.find((item) => item.value === value);
              if (selectedModel) newDeviceName = selectedModel.label;
            }
          }}
        />
      </div>
      <div class="field-group">
        <span>{ios ? 'iOS version' : 'System image'}</span>
        <KorySelect
          label={ios ? 'iOS version' : 'System image'}
          value={newDeviceRuntime}
          options={runtimeOptions}
          disabled={creatingDevice}
          onchange={(value) => (newDeviceRuntime = value)}
        />
      </div>
      <div class="create-actions">
        <button
          type="button"
          class="create-btn"
          disabled={!canCreateDevice}
          onclick={() => void createDevice()}
        >
          <Plus size={14} />{creatingDevice ? 'Creating…' : 'Create device'}
        </button>
      </div>
    {:else}
      <p>
        {ios
          ? 'No installed iOS runtimes found in this Xcode installation.'
          : 'No complete Android system-image files detected under this SDK. Check the SDK Manager.'}
      </p>
    {/if}
    {#if createStatus}<p class="success" role="status">{createStatus}</p>{/if}
    {#if createError}<p role="alert">{createError}</p>{/if}
  </section>

  {#if error}<p role="alert">{error}</p>{/if}
  <div class="actions">
    <button
      type="button"
      class="reset"
      disabled={picking || creatingDevice}
      onclick={() => {
        toolPath = '';
        deviceSetPath = '';
        preferredName = preferredId = preferredAvdName = '';
      }}>Use defaults</button
    >
    <button type="button" onclick={oncancel}>Cancel</button>
    <button
      type="submit"
      class="apply"
      disabled={!active || picking || invalid || finding || creatingDevice}>Apply</button
    >
  </div>
</form>

<style>
  .profile-row,
  .section-head,
  .create-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .section-head {
    justify-content: space-between;
  }
  .profile-picker {
    flex: 1;
    min-width: 0;
  }
  form {
    width: min(100%, 500px);
    margin: 0 auto;
    padding: 20px;
    overflow: auto;
    display: flex;
    flex-direction: column;
    gap: 20px;
    color: var(--color-text-secondary);
  }
  .section {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .create-section {
    padding-top: 16px;
    border-top: 1px solid var(--color-border);
  }
  .group,
  .field-group {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  h3 {
    font-size: var(--text-sm);
    font-weight: var(--font-medium);
    color: var(--color-text-primary);
  }
  p {
    color: var(--color-text-muted);
    margin-top: 2px;
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  p[role='alert'] {
    color: var(--color-error);
  }
  p.success {
    color: var(--color-success);
  }
  span {
    display: block;
    margin-bottom: 4px;
    font-weight: var(--font-medium);
  }
  .field,
  .actions,
  button {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .actions {
    flex-wrap: wrap;
    padding-top: 8px;
  }
  .field {
    background: var(--color-surface-1);
    border: none;
    border-radius: var(--radius-lg);
    padding: 2px 4px 2px 10px;
  }
  .field:focus-within,
  button:focus-visible {
    outline: 1px solid var(--color-accent);
  }
  input {
    min-width: 0;
    min-height: 32px;
    flex: 1;
    color: var(--color-text-primary);
    font-family: var(--font-mono);
    background: transparent;
    border: none;
    outline: none;
  }
  button {
    cursor: pointer;
    color: var(--color-text-secondary);
    min-height: 30px;
    padding: 0 9px;
    border: none;
    background: transparent;
    border-radius: var(--radius-md);
  }
  button:hover:not(:disabled) {
    background: var(--color-surface-2);
    color: var(--color-text-primary);
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .create-btn {
    color: var(--color-accent);
    background: var(--color-surface-1);
    padding: 0 12px;
    font-weight: var(--font-medium);
  }
  .create-btn:hover:not(:disabled) {
    background: var(--color-surface-2);
    color: var(--color-accent);
  }
  .reset {
    margin-right: auto;
  }
  .apply,
  button.apply:hover:not(:disabled) {
    color: var(--color-on-accent);
    background: var(--color-accent);
  }
</style>
