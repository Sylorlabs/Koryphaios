<script lang="ts">
  import { untrack } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import Smartphone from 'lucide-svelte/icons/smartphone';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import Play from 'lucide-svelte/icons/play';
  import Pause from 'lucide-svelte/icons/pause';
  import Settings2 from 'lucide-svelte/icons/settings-2';
  import Layers from 'lucide-svelte/icons/layers';
  import House from 'lucide-svelte/icons/house';
  import Undo2 from 'lucide-svelte/icons/undo-2';
  import Plus from 'lucide-svelte/icons/plus';
  import KorySelect from '$lib/components/KorySelect.svelte';
  import { visibleInterval } from '$lib/utils/visible-interval';
  import SimulatorSettings from './SimulatorSettings.svelte';
  import {
    automaticId,
    defaultPreferences,
    profileChoices,
    deviceChoice,
    updateProfile,
    readSimulatorPreferences,
    saveSimulatorPreferences,
    simulatorKey,
    matchSimulatorPreference,
    type SimulatorPaths,
    type SimulatorPlatform,
    type SimulatorPreferences,
    type SimulatorDevice as Device,
  } from './simulator-preferences';

  let {
    platform,
    active,
    ontitle,
  }: {
    platform: SimulatorPlatform;
    active: boolean;
    ontitle: (title: string) => void;
  } = $props();

  const native = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  const title = $derived(platform === 'ios' ? 'iOS Simulator' : 'Android Emulator');
  let devices = $state.raw<Device[]>([]);
  let selected = $state('');
  let prefs = $state.raw(defaultPreferences());
  let storageError = $state(false);
  let preferredUnavailable = $state(false);
  const profile = $derived(
    prefs.profiles.find((item) => item.id === prefs.activeId) ?? prefs.profiles[0],
  );
  let paths = $state.raw<SimulatorPaths>({});
  let settings = $state(false);
  let hasFrame = $state(false);
  let fallbackFrameUrl = $state('');
  let frameWidth = $state(0);
  let frameHeight = $state(0);
  let canvasEl = $state<HTMLCanvasElement | null>(null);
  let error = $state('');
  let operationError = $state('');
  let paused = $state(false);
  let scanning = $state(false);
  let action = $state<'' | 'boot'>('');
  let boot = $state.raw<{
    device: Device;
    alreadyRunning: Set<string>;
    deadline: number;
  } | null>(null);
  let rescan = $state(0);
  let scanned = 0;
  let visible = $state(typeof document !== 'undefined' && !document.hidden);
  let generation = 0;
  let warmingUp: { id: string; deadline: number } | null = null;

  // Interactive gesture tracking
  let pointerSession: {
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    startTime: number;
    moved: boolean;
    lastMoveSent: number;
  } | null = null;
  let scrollAccum = { x: 0.5, y: 0.5, dx: 0, dy: 0 };
  let scrollTimer: ReturnType<typeof setTimeout> | null = null;

  const targetPlatform = $derived(platform);
  const enabled = $derived(active && native && visible);
  const context = $derived({
    platform: targetPlatform,
    ...(paths.toolPath || paths.deviceSetPath ? { options: paths } : {}),
  });
  const device = $derived(devices.find((item) => item.id === selected));
  const running = $derived(devices.filter((item) => item.state === 'booted'));
  const available = $derived([...running, ...devices.filter((item) => item.state === 'shutdown')]);
  const locked = $derived(!enabled || scanning || !!action || !!boot);

  function clearFrame() {
    hasFrame = false;
    fallbackFrameUrl = '';
    frameWidth = 0;
    frameHeight = 0;
  }

  function loadPreferences(next = readSimulatorPreferences(platform)) {
    prefs = next;
    paths = { toolPath: profile.toolPath, deviceSetPath: profile.deviceSetPath };
    paused = false;
    preferredUnavailable = false;
    clearFrame();
    selected = operationError = action = error = '';
    devices = [];
    boot = null;
    warmingUp = null;
    generation++;
  }

  $effect(() => {
    const target = targetPlatform;
    settings = false;
    untrack(loadPreferences);
    const sync = (event: StorageEvent) => {
      if (event.key === simulatorKey(target)) loadPreferences();
    };
    window.addEventListener('storage', sync);
    return () => {
      generation++;
      if (scrollTimer) {
        clearTimeout(scrollTimer);
        scrollTimer = null;
      }
      window.removeEventListener('storage', sync);
    };
  });

  function persist(next: SimulatorPreferences) {
    storageError = !saveSimulatorPreferences(platform, next);
    prefs = next;
  }

  function applyPreferences(next: SimulatorPreferences) {
    persist(next);
    loadPreferences(next);
    settings = false;
    refresh();
  }

  function remember(item?: Device) {
    if (!item) return;
    persist(updateProfile(prefs, { ...profile, deviceId: item.id, deviceName: item.name, deviceAvdName: item.avdName }));
  }

  function choose(id: string) {
    selected = id;
    preferredUnavailable = false;
    remember(devices.find((item) => item.id === id));
    clearFrame();
    operationError = error = '';
    paused = false;
  }

  function refresh() {
    paused = false;
    rescan++;
  }

  async function renderBinaryFrame(raw: ArrayBuffer | Uint8Array | string, current: () => boolean): Promise<void> {
    if (!current()) return;
    if (typeof raw === 'string') {
      fallbackFrameUrl = raw.startsWith('data:') ? raw : 'data:image/png;base64,' + raw;
      hasFrame = true;
      return;
    }
    const source = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const bytes = new Uint8Array(new ArrayBuffer(source.byteLength));
    bytes.set(source);
    if (bytes.byteLength < 8) return;

    // Custom KRGA raw RGBA frame from Android fast screencap:
    // [0..4] = "KRGA", [4..8] = u32le width, [8..12] = u32le height, [12..] = RGBA
    const isKrga =
      bytes[0] === 0x4b && bytes[1] === 0x52 && bytes[2] === 0x47 && bytes[3] === 0x41;
    if (isKrga && bytes.byteLength >= 12) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const w = view.getUint32(4, true);
      const h = view.getUint32(8, true);
      const expected = w * h * 4;
      if (w > 0 && h > 0 && bytes.byteLength >= 12 + expected) {
        frameWidth = w;
        frameHeight = h;
        hasFrame = true;
        fallbackFrameUrl = '';
        const ctx = canvasEl?.getContext('2d');
        if (ctx && canvasEl && typeof ImageData !== 'undefined') {
          if (canvasEl.width !== w) canvasEl.width = w;
          if (canvasEl.height !== h) canvasEl.height = h;
          const pixels = new Uint8ClampedArray(
            bytes.buffer,
            bytes.byteOffset + 12,
            expected,
          );
          ctx.putImageData(new ImageData(pixels, w, h), 0, 0);
        }
        return;
      }
    }

    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
    const mime = isJpeg ? 'image/jpeg' : 'image/png';
    const blob = new Blob([bytes], { type: mime });
    if (typeof createImageBitmap === 'function' && canvasEl) {
      const ctx = canvasEl.getContext('2d');
      if (ctx) {
        const bitmap = await createImageBitmap(blob);
        try {
          if (!current() || !canvasEl) return;
          frameWidth = bitmap.width;
          frameHeight = bitmap.height;
          if (canvasEl.width !== bitmap.width) canvasEl.width = bitmap.width;
          if (canvasEl.height !== bitmap.height) canvasEl.height = bitmap.height;
          ctx.drawImage(bitmap, 0, 0);
          fallbackFrameUrl = '';
          hasFrame = true;
        } finally {
          bitmap.close();
        }
        return;
      }
    }
    // Fallback for environments without canvas 2D / createImageBitmap (e.g. jsdom tests).
    const reader = new FileReader();
    const dataUrl = await new Promise<string>((resolve, reject) => {
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(new Error('Could not decode preview image.'));
      reader.readAsDataURL(blob);
    });
    if (!current()) return;
    fallbackFrameUrl = dataUrl;
    hasFrame = true;
  }

  // Serialize native work, including in-flight captures from a previous device.
  let queue = Promise.resolve();
  $effect(() => {
    const starting = untrack(() => boot);
    const request = rescan;
    const args = context;
    if (!enabled || settings || untrack(() => paused && hasFrame)) return;
    let cancelled = false;
    scanning = true;
    clearFrame();
    error = operationError = '';
    if (!starting) devices = [];
    let stop: (() => void) | undefined;
    let pending = false;
    const scan = async () => {
      if (cancelled || pending || document.hidden || !enabled) return;
      pending = true;
      queue = queue.then(async () => {
        if (cancelled || document.hidden || !enabled) return;
        let waiting = false;
        try {
          const recheck = request !== scanned && !starting && !args.options?.toolPath;
          scanned = request;
          const list = await invoke<Device[]>(
            'list_workspace_simulators',
            recheck ? { ...args, options: { ...args.options, refresh: true } } : args,
          );
          if (cancelled) return;
          if (starting) {
            // Android assigns a port at launch, replacing the stopped AVD id.
            // Never switch to an unrelated emulator that was already running.
            const started = list.filter(
              (item) => item.state === 'booted' && !starting.alreadyRunning.has(item.id),
            );
            const match = matchSimulatorPreference(args.platform, started, {
              deviceId: starting.device.id, deviceAvdName: starting.device.avdName,
            });
            if (!match && Date.now() < starting.deadline) {
              waiting = true;
              return;
            }
            if (match) {
              // Both simctl and adb can report a running device before its
              // display server has a frame. Allow a short settling period.
              warmingUp = { id: match.id, deadline: Date.now() + 20000 };
              remember(match);
            } else {
              operationError =
                'The device has not finished starting. Refresh devices to check again.';
            }
          }
          devices = list;
          // AVD ports are reassigned between launches. A saved port alone
          // can identify a different virtual device after an emulator restart.
          const preferred = profile.deviceId;
          const matched = matchSimulatorPreference(args.platform,list,profile);
          // Automatic means first running only when no explicit preference exists.
          // Never remember an implicit automatic choice or substitute for a saved one.
          preferredUnavailable = !!preferred && !matched;
          const choice = preferredUnavailable ? undefined
            : (matched ?? list.find((item) => item.state === 'booted') ?? list[0]);
          selected = choice?.id ?? '';
          if (matched && matched.id !== preferred) remember(matched);
        } catch (reason) {
          if (!cancelled) {
            error = String(reason);
          }
        } finally {
          if (!cancelled && !waiting) {
            cancelled = true;
            scanning = false;
            boot = null;
            stop?.();
            stop = undefined;
          }
        }
      });
      await queue;
      pending = false;
    };
    void scan();
    if (starting) stop = visibleInterval(scan, 1250);
    return () => {
      cancelled = true;
      stop?.();
    };
  });

  $effect(() => {
    const name = device?.name ?? title;
    if (active) untrack(() => ontitle(name));
  });

  $effect(() => {
    if (!enabled || settings || scanning || paused || error || device?.state !== 'booted') return;
    const args = { ...context, id: device.id };
    let cancelled = false;
    let pending = false;
    async function capture() {
      if (cancelled || document.hidden || pending) return;
      pending = true;
      queue = queue.then(async () => {
        if (cancelled || document.hidden || !enabled) return;
        try {
          const data = await invoke<ArrayBuffer | Uint8Array | string>(
            'workspace_simulator_frame_bin',
            args,
          );
          const current = () => !cancelled && enabled && !document.hidden &&
            device?.id === args.id && context.platform === args.platform;
          if (current()) {
            await renderBinaryFrame(data,current);
            if (current()) warmingUp = null;
          }
        } catch (reason) {
          if (cancelled || (warmingUp?.id === args.id && Date.now() < warmingUp.deadline)) return;
          clearFrame();
          error = String(reason);
        }
      });
      await queue;
      pending = false;
    }
    void capture();
    // Smooth adaptive stream (~30 FPS ceiling, serialized by `pending` so frames never stack).
    const stop = visibleInterval(capture, 33);
    return () => {
      cancelled = true;
      stop();
    };
  });

  function sendInput(actionPayload: Record<string, unknown>) {
    if (!enabled || settings || !hasFrame || paused || !device || device.state !== 'booted') return;
    const args = { ...context, id: device.id, action: actionPayload };
    void invoke('workspace_simulator_input', args).catch((reason) => {
      operationError = String(reason);
    });
  }

  function normalizedCoords(
    event: { clientX: number; clientY: number },
    element: HTMLElement,
  ): { x: number; y: number } | null {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const mw = frameWidth || rect.width;
    const mh = frameHeight || rect.height;
    const scale = Math.min(rect.width / mw, rect.height / mh);
    const renderW = mw * scale;
    const renderH = mh * scale;
    const offsetX = (rect.width - renderW) / 2;
    const offsetY = (rect.height - renderH) / 2;
    const x = (event.clientX - rect.left - offsetX) / renderW;
    const y = (event.clientY - rect.top - offsetY) / renderH;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x, y };
  }

  function onSurfacePointerDown(event: PointerEvent) {
    if (event.button !== 0 || !hasFrame || paused) return;
    const surface = event.currentTarget as HTMLElement;
    const pt = normalizedCoords(event, surface);
    if (!pt) return;
    surface.focus({ preventScroll: true });
    try {
      surface.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointer events in tests may not have an active pointer capture target.
    }
    pointerSession = {
      pointerId: event.pointerId,
      startX: pt.x,
      startY: pt.y,
      lastX: pt.x,
      lastY: pt.y,
      startTime: Date.now(),
      moved: false,
      lastMoveSent: 0,
    };
    if (targetPlatform === 'ios') {
      sendInput({ kind: 'pointerDown', x: pt.x, y: pt.y });
    }
  }

  function onSurfacePointerMove(event: PointerEvent) {
    if (!pointerSession || pointerSession.pointerId !== event.pointerId) return;
    const surface = event.currentTarget as HTMLElement;
    const pt = normalizedCoords(event, surface);
    if (!pt) return;
    const dist = Math.hypot(pt.x - pointerSession.startX, pt.y - pointerSession.startY);
    if (dist > 0.012) pointerSession.moved = true;
    pointerSession.lastX = pt.x;
    pointerSession.lastY = pt.y;
    if (targetPlatform === 'ios') {
      const now = Date.now();
      if (now - pointerSession.lastMoveSent >= 16) {
        pointerSession.lastMoveSent = now;
        sendInput({ kind: 'pointerMove', x: pt.x, y: pt.y });
      }
    }
  }

  function onSurfacePointerUp(event: PointerEvent) {
    if (!pointerSession || pointerSession.pointerId !== event.pointerId) return;
    const surface = event.currentTarget as HTMLElement;
    try {
      surface.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore if capture was not set.
    }
    const pt = normalizedCoords(event, surface) ?? {
      x: pointerSession.lastX,
      y: pointerSession.lastY,
    };
    const session = pointerSession;
    pointerSession = null;

    if (targetPlatform === 'ios') {
      sendInput({ kind: 'pointerUp', x: pt.x, y: pt.y });
    } else if (session.moved) {
      sendInput({
        kind: 'drag',
        x1: session.startX,
        y1: session.startY,
        x2: pt.x,
        y2: pt.y,
        duration_ms: Math.max(60, Math.min(1200, Date.now() - session.startTime)),
      });
    } else {
      sendInput({ kind: 'tap', x: pt.x, y: pt.y });
    }
  }

  function onSurfaceWheel(event: WheelEvent) {
    if (!hasFrame || paused) return;
    const surface = event.currentTarget as HTMLElement;
    const pt = normalizedCoords(event, surface);
    if (!pt) return;
    event.preventDefault();
    const rect = surface.getBoundingClientRect();
    const normScale = Math.max(240, Math.min(rect.width, rect.height));
    scrollAccum.x = pt.x;
    scrollAccum.y = pt.y;
    scrollAccum.dx += event.deltaX / normScale;
    scrollAccum.dy += event.deltaY / normScale;
    if (!scrollTimer) {
      scrollTimer = setTimeout(() => {
        scrollTimer = null;
        const { x, y, dx, dy } = scrollAccum;
        scrollAccum = { x: 0.5, y: 0.5, dx: 0, dy: 0 };
        if (Math.abs(dx) > 0.005 || Math.abs(dy) > 0.005) {
          sendInput({ kind: 'scroll', x, y, dx, dy });
        }
      }, 60);
    }
  }

  function onSurfaceKeyDown(event: KeyboardEvent) {
    if (!hasFrame || paused) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const specialKeys = new Set([
      'Enter',
      'Backspace',
      'Delete',
      'Escape',
      'Tab',
      'ArrowUp',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
    ]);
    if (specialKeys.has(event.key)) {
      event.preventDefault();
      sendInput({ kind: 'key', key: event.key });
      return;
    }
    if (event.key.length === 1) {
      event.preventDefault();
      sendInput({ kind: 'text', text: event.key });
    }
  }

  async function bootDevice() {
    if (locked || settings || !device || device.state !== 'shutdown') return;
    const target = device;
    const id = target.id;
    const alreadyRunning = new Set(running.map((item) => item.id));
    const args = { ...context, id };
    const token = generation;
    operationError = '';
    action = 'boot';
    queue = queue.then(async () => {
      if (token !== generation || !enabled || document.hidden) return;
      try {
        await invoke('boot_workspace_simulator', args);
        if (token === generation) {
          remember(target);
          boot = { device: target, alreadyRunning, deadline: Date.now() + 90000 };
          refresh();
        }
      } catch (reason) {
        if (token === generation) operationError = String(reason);
      }
    });
    await queue;
    if (token === generation) action = '';
  }
</script>

<svelte:document onvisibilitychange={() => (visible = !document.hidden)} />

<section class="simulator" aria-label={title}>
  <div class="toolbar">
    <Smartphone size={16} />
    {#if native}<span title="Simulators run on this desktop, not on a linked or remote workspace.">Local</span>{/if}
    {#if available.length && !settings}
      <div class="picker">
        <KorySelect
          label="Simulator device"
          value={selected}
          flat
          dense
          disabled={locked}
          searchable={available.length > 6}
          options={available.map(deviceChoice)}
          onchange={choose}
        />
      </div>
    {:else}
      <strong>{title}</strong>
    {/if}
    {#if !settings && hasFrame}
      {#if platform === 'android'}
        <button
          type="button"
          title="Back"
          aria-label="Back"
          onclick={() => sendInput({ kind: 'key', key: 'Back' })}
        >
          <Undo2 size={14} />
        </button>
      {/if}
      <button
        type="button"
        title="Home"
        aria-label="Home"
        onclick={() => sendInput({ kind: 'key', key: 'Home' })}
      >
        <House size={14} />
      </button>
      <button
        type="button"
        title={paused ? 'Resume preview' : 'Pause preview'}
        aria-label={paused ? 'Resume preview' : 'Pause preview'}
        onclick={() => (paused = !paused)}
      >
        {#if paused}<Play size={15} />{:else}<Pause size={15} />{/if}
      </button>
    {/if}
    {#if native}
      {#if !settings}
        <button
          type="button"
          title="Refresh devices"
          aria-label="Refresh devices"
          disabled={locked}
          onclick={refresh}
        >
          <RefreshCw size={14} />
        </button>
      {/if}
      <button
        type="button"
        title="Simulator settings"
        aria-label="Simulator settings"
        aria-expanded={settings}
        disabled={!!action || !!boot}
        onclick={() => (settings = !settings)}><Settings2 size={16} /></button
      >
    {/if}
  </div>
  {#if storageError}
    <p role="alert">Local storage is unavailable. Changes will last only in this tab.</p>
  {/if}
  {#if settings}
    <SimulatorSettings
      {platform}
      active={enabled}
      {prefs}
      devices={available}
      onapply={applyPreferences}
      oncancel={() => (settings = false)}
      ondevicecreated={(created) => {
        devices = [...devices.filter((item) => item.id !== created.id), created];
      }}
    />
  {:else}
    {#if native && prefs.profiles.length > 1}
      <div class="profile">
        <Layers size={14} /> Profile
        <div class="picker">
          <KorySelect
            label="Simulator profile"
            value={prefs.activeId}
            flat
            dense
            disabled={!enabled || !!action || !!boot}
            options={profileChoices(prefs)}
            onchange={(id) => {
              if (id !== prefs.activeId) applyPreferences({ ...prefs, activeId: id });
            }}
          />
        </div>
      </div>
    {/if}
    {#if operationError}<p role="alert">{operationError}</p>{/if}
    <div class="stage">
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <div
        class="surface"
        class:hidden-surface={!hasFrame}
        tabindex={hasFrame ? 0 : -1}
        role="application"
        aria-label={title + ' interactive display'}
        onpointerdown={onSurfacePointerDown}
        onpointermove={onSurfacePointerMove}
        onpointerup={onSurfacePointerUp}
        onpointercancel={onSurfacePointerUp}
        onwheel={onSurfaceWheel}
        onkeydown={onSurfaceKeyDown}
      >
        <canvas
          bind:this={canvasEl}
          class:hidden-el={!!fallbackFrameUrl}
          role={hasFrame && !fallbackFrameUrl ? 'img' : undefined}
          aria-label={title + ' preview'}
        ></canvas>
        {#if fallbackFrameUrl}
          <img src={fallbackFrameUrl} alt={title + ' preview'} draggable="false" />
        {/if}
      </div>
      {#if !hasFrame}
        <div class="message" role="status">
          <Smartphone size={30} strokeWidth={1.5} />
          {#if !native}
            <strong>Desktop app required</strong>
            <span>Open Koryphaios on the computer running {title} to preview its screen.</span>
          {:else if boot || action === 'boot'}
            <strong>Starting {device?.name ?? 'simulator'}…</strong>
          {:else if scanning}
            <strong>Looking for devices…</strong>
          {:else if error}
            <strong>Preview unavailable</strong>
            <span>{error}</span>
            <button class="retry" type="button" onclick={refresh}>Try again</button>
          {:else if preferredUnavailable}
            <strong>Preferred device unavailable</strong>
            <span
              >{profile.deviceName || profile.deviceId} is missing from this installation.
              {available.length
                ? 'Choose another device above to update this profile.'
                : 'Check the profile paths in settings.'}</span
            >
            <button class="retry" type="button" onclick={refresh}>Try again</button>
          {:else if device?.state === 'shutdown'}
            <strong>{device.name} is shut down</strong>
            <button class="start" type="button" disabled={locked} onclick={bootDevice}
              ><Play size={13} />{platform === 'ios' ? 'Start simulator' : 'Start emulator'}</button
            >
          {:else if device?.state === 'booted'}
            <strong>Loading preview…</strong>
          {:else}
            <strong
              >{platform === 'ios' ? 'No available simulators' : 'No available emulators'}</strong
            >
            <span
              >{platform === 'ios'
                ? 'Create a simulator in settings, or choose a different Xcode installation.'
                : 'Create an Android virtual device in settings, or check your Android SDK path.'}</span
            >
            <div class="empty-actions">
              <button class="start" type="button" onclick={() => (settings = true)}
                ><Plus size={13} />Create device</button
              >
              <button class="retry" type="button" onclick={refresh}>Try again</button>
            </div>
          {/if}
        </div>
      {/if}
    </div>
    {#if devices.length}
      <footer>
        {#if hasFrame}<span class:paused></span>{paused ? 'Paused' : 'Live · Interactive'}{/if}
        <small
          >{device?.runtime ? device.runtime + ' · ' : ''}{running.length} running · {devices.length}
          available</small
        >
      </footer>
    {/if}
  {/if}
</section>

<style>
  .profile {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 12px;
    border-bottom: 1px solid var(--color-border);
    color: var(--color-text-muted);
  }
  .simulator {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    min-width: 0;
    color: var(--color-text-secondary);
    background: var(--color-surface-0);
    font-size: var(--text-xs);
  }
  .toolbar,
  button,
  footer,
  .message,
  .empty-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .toolbar {
    flex: none;
    padding: 6px 10px;
    min-height: 41px;
    border-bottom: 1px solid var(--color-border);
  }
  .picker,
  .toolbar strong {
    flex: 1;
    min-width: 0;
  }
  button {
    justify-content: center;
    min-width: 28px;
    height: 28px;
    border-radius: var(--radius-md);
    cursor: pointer;
  }
  button[aria-expanded='true'],
  button:hover:not(:disabled) {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  button:focus-visible,
  .surface:focus-visible {
    outline: 1px solid var(--color-accent);
    outline-offset: -1px;
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  p[role='alert'] {
    padding: 8px 12px;
    color: var(--color-error);
    overflow-wrap: anywhere;
    max-height: 24%;
    overflow: auto;
  }
  .stage {
    flex: 1;
    min-height: 0;
    position: relative;
    display: grid;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    place-items: center;
    padding: 0;
    overflow: hidden;
  }
  .surface {
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    user-select: none;
    touch-action: none;
  }
  .hidden-surface,
  .hidden-el {
    display: none;
  }
  canvas,
  img {
    width: 100%;
    height: 100%;
    object-fit: contain;
    display: block;
    user-select: none;
    -webkit-user-drag: none;
  }
  .message {
    text-align: center;
    max-width: min(300px, 100%);
    gap: 10px;
    flex-direction: column;
    color: var(--color-text-muted);
    overflow-wrap: anywhere;
    max-height: 100%;
    overflow: auto;
    padding: 16px;
    line-height: 1.5;
  }
  strong {
    color: var(--color-text-primary);
  }
  .message strong {
    font-size: var(--text-sm);
  }
  .message button {
    padding: 0 12px;
    flex: none;
  }
  .retry {
    background: var(--color-surface-1);
    color: var(--color-text-primary);
  }
  .start,
  button.start:hover:not(:disabled) {
    color: var(--color-on-accent);
    background: var(--color-accent);
  }
  footer {
    flex: none;
    flex-wrap: wrap;
    justify-content: center;
    padding: 6px 12px;
    border-top: 1px solid var(--color-border);
    color: var(--color-text-muted);
  }
  footer span {
    background: var(--color-accent);
    width: 6px;
    height: 6px;
    border-radius: 50%;
  }
  footer span.paused {
    background: currentColor;
  }
  footer small {
    font-size: inherit;
    margin-left: auto;
  }
</style>
