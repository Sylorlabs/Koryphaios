<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import AppWindow from 'lucide-svelte/icons/app-window';
  import Plus from 'lucide-svelte/icons/plus';
  import Pencil from 'lucide-svelte/icons/pencil';
  import Trash2 from 'lucide-svelte/icons/trash-2';
  import Square from 'lucide-svelte/icons/square';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import ExternalLink from 'lucide-svelte/icons/external-link';
  import KorySelect from '$lib/components/KorySelect.svelte';
  import { visibleInterval } from '$lib/utils/visible-interval';
  import { nativeAppZoom } from '$lib/utils/app-zoom';
  import { planPhysicalFit } from './physical-fit';
  import { appWindowImagePoint } from './app-window-image-point';
  import {
    windowProfileKey,
    oneTime,
    readWindowProfiles,
    type WindowProfile,
  } from './window-profiles';

  type NativeWindowInfo = {
    windowId: number;
    pid: number;
    incarnation: string;
    appName: string;
    title: string;
    width: number;
    height: number;
    onScreen: boolean;
  };

  type NativeSession = {
    sessionId: string; revision: number; control: boolean; canResize: boolean;
    controlReason?: string; resizeReason?: string; width: number; height: number;
    minWidth: number; minHeight: number; maxWidth: number; maxHeight: number;
  };
  type ResizeAck = { revision: number; width: number; height: number; applied: boolean; canRestoreOriginal?: boolean; reason?: string };

  let {
    active,
    ontitle,
    onsharing,
  }: { active: boolean; ontitle: (title: string) => void; onsharing?: (value: boolean) => void } =
    $props();

  const native = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  const webSupported =
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getDisplayMedia === 'function';
  const supported = native || webSupported;

  let profiles = $state<WindowProfile[]>([]);
  let selected = $state('');
  const profile = $derived(profiles.find((p) => p.name === selected) ?? oneTime);
  let editor = $state<'' | 'create' | 'edit' | 'delete'>('');
  let draft = $state<WindowProfile>({ ...oneTime });
  let profileError = $state('');
  let status = $state('');
  let choosing = $state(false);
  let live = $state(false);
  let input: HTMLInputElement | undefined = $state();
  let video: HTMLVideoElement | undefined = $state();
  let canvasEl: HTMLCanvasElement | undefined = $state();
  let fallbackImage: HTMLImageElement | undefined = $state();
  let stream: MediaStream | undefined;
  let generation = 0;
  let nativeSession = $state.raw<NativeSession | null>(null);
  let nativeRevision = $state(0);
  let stageEl: HTMLElement | undefined = $state();
  let resizePending = $state(false);
  let resizeNote = $state('');
  let expectedResize: ResizeAck | null = null;
  let fittedRevision: number | null = null;
  let inputEpoch = 0;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  let lastRequestedSize = '';
  let inputTail = Promise.resolve();
  let inputPending = 0;
  let liveSize = $state<WindowProfile['size']>('fit');

  // Native desktop window picker & interactive stream state
  let pickerOpen = $state(false);
  let loadingWindows = $state(false);
  let nativeWindows = $state.raw<NativeWindowInfo[]>([]);
  let showOtherWindows = $state(false);
  const visibleWindows = $derived(nativeWindows.filter((win) => win.onScreen));
  const otherWindows = $derived(nativeWindows.filter((win) => !win.onScreen));

  // CoreGraphics can report the same selected window in multiple snapshots.
  // Never merge separate window IDs by app name, title or size. If an ID is
  // associated with contradictory identities in a snapshot, omit that ID until
  // the next refresh rather than offer an ambiguous native selection.
  function distinctWindows(rows: NativeWindowInfo[]): NativeWindowInfo[] {
    const found = new Map<number, NativeWindowInfo>();
    const ambiguous = new Set<number>();
    for (const row of rows) {
      if (ambiguous.has(row.windowId)) continue;
      const prior = found.get(row.windowId);
      if (prior && (prior.pid !== row.pid || prior.incarnation !== row.incarnation ||
          prior.title !== row.title || prior.appName !== row.appName)) {
        found.delete(row.windowId);
        ambiguous.add(row.windowId);
      } else if (!prior || (!prior.onScreen && row.onScreen)) {
        found.set(row.windowId, row);
      }
    }
    return [...found.values()].sort((a, b) =>
      Number(b.onScreen) - Number(a.onScreen) ||
      a.appName.localeCompare(b.appName) || a.title.localeCompare(b.title) ||
      a.windowId - b.windowId,
    );
  }
  const windowTitles = $derived.by(() => {
    const groups = new Map<string, NativeWindowInfo[]>();
    const labels = new Map<number, string>();
    for (const win of nativeWindows) {
      const key = JSON.stringify([win.appName, win.title, win.onScreen]);
      const group = groups.get(key) ?? [];
      group.push(win);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      for (const [index, win] of group.entries()) {
        const title = win.title || 'Untitled window';
        // Label genuine equal-title windows distinctly; the native ID, not
        // this presentation index, is used for session identity.
        labels.set(win.windowId, group.length > 1 ? title + ' · ' + (index + 1) + ' of ' + group.length : title);
      }
    }
    return labels;
  });
  let selectedNativeWindow = $state.raw<NativeWindowInfo | null>(null);
  let hasNativeFrame = $state(false);
  let fallbackFrameUrl = $state('');
  let frameWidth = $state(0);
  let frameHeight = $state(0);
  let activeButton: 'left' | 'right' | 'middle' | null = null;
  let activePointerId: number | null = null;
  let activePointerSurface: HTMLElement | null = null;
  let lastPointerPoint: { x: number; y: number } | null = null;
  let lastMoveSent = 0;
  let scrollAccum = { x: 0.5, y: 0.5, dx: 0, dy: 0 };
  let scrollTimer: ReturnType<typeof setTimeout> | null = null;
  let visible = $state(typeof document !== 'undefined' && !document.hidden);

  function refreshProfiles() {
    if (live || choosing) return;
    profiles = readWindowProfiles();
    if (selected && !profiles.some((item) => item.name === selected)) selectProfile('');
  }

  function selectProfile(name: string) {
    editor = '';
    selected = name;
    ontitle(name || 'App window');
  }

  async function edit(action: 'create' | 'edit' | 'delete') {
    draft = action === 'edit' ? { ...profile } : { ...oneTime };
    editor = action;
    profileError = '';
    await tick();
    input?.focus();
    input?.select();
  }

  function saveProfile() {
    const name = editor === 'delete' ? '' : draft.name.trim();
    if (editor !== 'delete' && (!name || name.length > 64)) {
      profileError = 'Enter a name with 1 to 64 characters.';
      return;
    }
    if (
      name &&
      profiles.some(
        (item) =>
          !(editor === 'edit' && item.name === selected) &&
          item.name.toLowerCase() === name.toLowerCase(),
      )
    ) {
      profileError = 'That profile name is already in use.';
      return;
    }
    const saved = { name, size: draft.size, fps: draft.fps };
    const next =
      editor === 'create'
        ? [...profiles, saved]
        : editor === 'edit'
          ? profiles.map((item) => (item.name === selected ? saved : item))
          : profiles.filter((item) => item.name !== selected);
    try {
      // Never read MediaStreamTrack.label or persist titles, source IDs or permissions.
      localStorage.setItem(windowProfileKey, JSON.stringify(next));
    } catch {
      profileError = 'Local storage is unavailable. You can still use a one-time preview.';
      return;
    }
    profiles = next;
    selectProfile(name);
  }

  function release(source: MediaStream) {
    for (const track of source.getTracks()) {
      track.removeEventListener('ended', ended);
      track.stop();
    }
  }

  function stop(message = '') {
    invalidateNativeInput();
    const ending = nativeSession;
    if (ending) void invoke('end_workspace_app_window_session', { sessionId: ending.sessionId }).catch(() => {});
    nativeSession = null;
    nativeRevision = 0;
    resizePending = false;
    resizeNote = '';
    expectedResize = null;
    fittedRevision = null;
    lastRequestedSize = '';
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = undefined;
    generation++;
    if (stream) release(stream);
    stream = undefined;
    if (video) video.srcObject = null;
    if (scrollTimer) {
      clearTimeout(scrollTimer);
      scrollTimer = null;
    }
    scrollAccum = { x: 0.5, y: 0.5, dx: 0, dy: 0 };
    selectedNativeWindow = null;
    hasNativeFrame = false;
    fallbackFrameUrl = '';
    frameWidth = 0;
    frameHeight = 0;
    pickerOpen = false;
    if (live) onsharing?.(false);
    choosing = live = false;
    status = message;
  }

  function ended() {
    stop('Window sharing ended.');
  }

  function syncVisibility() {
    const show = active && !document.hidden;
    visible = !document.hidden;
    if (!show) {
      invalidateNativeInput();
      // A hidden/reopened panel needs a newly committed selected-window frame.
      if (native) hasNativeFrame = false;
    }
    if (choosing && !show && !native) stop();
    if (!live || !stream || !video) return;
    const track = stream.getVideoTracks()[0];
    track.enabled = show;
    if (!show) {
      video.pause();
      return;
    }
    const request = generation;
    void video.play().catch(() => {
      if (request === generation && active && !document.hidden)
        stop('Could not display the preview. Try choosing the window again.');
    });
  }

  async function refreshNativeWindows() {
    if (!native) return;
    loadingWindows = true;
    status = '';
    try {
      nativeWindows = distinctWindows(await invoke<NativeWindowInfo[]>('list_workspace_app_windows'));
      if (!nativeWindows.some((win) => win.onScreen)) showOtherWindows = true;
      if (!nativeWindows.length) {
        status = 'No verifiable open app windows were found. Open an app and refresh.';
      }
    } catch (reason) {
      status = String(reason);
      nativeWindows = [];
    } finally {
      loadingWindows = false;
    }
  }

  async function selectNativeWindow(win: NativeWindowInfo) {
    if (choosing || !active || document.hidden) return;
    const request = generation;
    choosing = true;
    status = '';
    try {
      const session = await invoke<NativeSession>('begin_workspace_app_window_session', {
        windowId: win.windowId, pid: win.pid, title: win.title, incarnation: win.incarnation,
      });
      if (request !== generation || !active || document.hidden) {
        void invoke('end_workspace_app_window_session', { sessionId: session.sessionId }).catch(() => {});
        return;
      }
      if (!session || !session.sessionId) throw new Error('Window session could not be started.');
      pickerOpen = false;
      selectedNativeWindow = win;
      nativeSession = session;
      nativeRevision = 0;
      liveSize = profile.size;
      hasNativeFrame = false;
      fallbackFrameUrl = '';
      resizeNote = session.canResize ? '' : session.resizeReason || 'Physical resize is unavailable; preview fit only.';
      live = true;
      onsharing?.(true);
    } catch (reason) {
      if (request === generation) status = String(reason);
    } finally {
      if (request === generation) choosing = false;
    }
  }

  async function chooseWindow() {
    if (!active || document.hidden || choosing || !supported) return;
    if (native) {
      if (loadingWindows) return;
      if (live) stop();
      pickerOpen = true;
      showOtherWindows = false;
      await refreshNativeWindows();
      return;
    }
    stop();
    const request = generation;
    choosing = true;
    try {
      // Picker preferences are hints. Verify the actual source before displaying frames.
      const options = {
        video: {
          displaySurface: 'window',
          frameRate: { ideal: Number(profile.fps), max: Number(profile.fps) },
        },
        audio: false,
        monitorTypeSurfaces: 'exclude',
        selfBrowserSurface: 'exclude',
        surfaceSwitching: 'exclude',
      };
      const source = await navigator.mediaDevices.getDisplayMedia(options);
      if (request !== generation || !active || document.hidden) {
        release(source);
        return;
      }
      stream = source;
      const [track] = source.getVideoTracks();
      if (
        !track ||
        track.readyState === 'ended' ||
        source.getTracks().length !== 1 ||
        track.getSettings().displaySurface !== 'window'
      ) {
        stop(
          'Choose a single app window. This preview cannot show a screen, tab or unverified source.',
        );
        return;
      }
      track.addEventListener('ended', ended);
      if (video) video.srcObject = source;
      liveSize = profile.size;
      live = true;
      choosing = false;
      onsharing?.(true);
    } catch (reason) {
      if (request !== generation) return;
      const name = reason instanceof Error ? reason.name : '';
      stop(
        name === 'NotAllowedError' || name === 'AbortError'
          ? 'No window shared. Try again and allow window sharing when prompted.'
          : name === 'NotFoundError'
            ? 'Open the app window you want to preview, then try again.'
            : 'Could not start the preview. Check screen-sharing permissions or try a browser that supports window sharing.',
      );
    } finally {
      if (generation === request) choosing = false;
    }
  }

  async function renderNativeFrame(raw: ArrayBuffer | Uint8Array, request: number, currentCapture: () => boolean) {
    const wire = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    if (wire.length === 0) {
      // Native returns an empty frame if geometry changed during capture.
      if (currentCapture() && request === generation) {
        invalidateNativeInput();
        fittedRevision = null;
        hasNativeFrame = false;
      }
      return;
    }
    if (wire.length < 24 || String.fromCharCode(...wire.subarray(0,4)) !== 'KFW1')
      throw new Error('Window frame protocol mismatch. Reload Koryphaios.');
    const header = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
    const revision = header.getUint32(4,true);
    const width = header.getUint32(8,true);
    const height = header.getUint32(12,true);
    if (!revision || !width || !height || revision < nativeRevision) return;
    if (expectedResize && revision < expectedResize.revision) return;
    const current = () => currentCapture() && request === generation && !!nativeSession &&
      revision >= nativeRevision && (!expectedResize || revision >= expectedResize.revision) &&
      active && visible && !document.hidden;
    if (!current()) return;
    function commitFrame() {
      if (!current()) return;
      if (nativeRevision && revision !== nativeRevision) {
        invalidateNativeInput();
        if (fittedRevision !== null && revision !== fittedRevision && revision !== expectedResize?.revision)
          fittedRevision = null;
      }
      nativeRevision = revision;
      frameWidth = width;
      frameHeight = height;
      hasNativeFrame = true;
      if (expectedResize && revision >= expectedResize.revision) {
        if (revision !== expectedResize.revision || Math.abs(width-expectedResize.width)>1 ||
            Math.abs(height-expectedResize.height)>1) {
          resizeNote = 'Window geometry changed during Fit. Showing the current preview instead.';
          lastRequestedSize = 'blocked';
        }
        expectedResize = null;
        resizePending = false;
      }
    }
    const source = wire.subarray(16);
    const bytes = new Uint8Array(new ArrayBuffer(source.byteLength));
    bytes.set(source);
    if (bytes.byteLength < 8) return;
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
    const blob = new Blob([bytes], { type: isJpeg ? 'image/jpeg' : 'image/png' });
    if (typeof createImageBitmap === 'function' && canvasEl) {
      const ctx = canvasEl.getContext('2d');
      if (ctx) {
        const bitmap = await createImageBitmap(blob);
        try {
          if (!current() || !canvasEl) return;
          if (canvasEl.width !== bitmap.width) canvasEl.width = bitmap.width;
          if (canvasEl.height !== bitmap.height) canvasEl.height = bitmap.height;
          ctx.drawImage(bitmap, 0, 0);
          fallbackFrameUrl = '';
          commitFrame();
        } finally {
          bitmap.close();
        }
        return;
      }
    }
    const reader = new FileReader();
    const url = await new Promise<string>((resolve, reject) => {
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(new Error('Could not decode app window frame.'));
      reader.readAsDataURL(blob);
    });
    if (!current()) return;
    fallbackFrameUrl = url;
    commitFrame();
  }

  // Native window capture loop
  $effect(() => {
    const session = nativeSession;
    if (!native || !live || !session || !active || !visible) return;
    const request = generation;
    let cancelled = false;
    let pending = false;
    const periodMs = Math.max(33, Math.round(1000 / Math.max(1, Number(profile.fps) || 15)));
    async function capture() {
      if (cancelled || pending || document.hidden || !active) return;
      pending = true;
      try {
        const raw = await invoke<ArrayBuffer | Uint8Array>('workspace_app_window_frame', {
          sessionId: session!.sessionId,
        });
        if (!cancelled && !document.hidden) {
          await renderNativeFrame(raw, request, () => !cancelled && nativeSession?.sessionId === session!.sessionId);
          if (!cancelled && request === generation) status = '';
        }
      } catch (reason) {
        if (!cancelled) {
          stop(String(reason));
        }
      } finally {
        pending = false;
      }
    }
    void capture();
    const stopTimer = visibleInterval(capture, periodMs);
    return () => {
      cancelled = true;
      stopTimer();
    };
  });

  function sendNativeInput(actionPayload: Record<string, unknown>) {
    const session = nativeSession;
    const revision = nativeRevision;
    const request = generation;
    const release = actionPayload.kind === 'pointerUp';
    const epoch = inputEpoch;
    if (!native || !live || !session?.control || !revision || (resizePending && !release)) return;
    // Never build a stale drag-motion backlog. Press/release and key events are ordered.
    if (actionPayload.kind === 'pointerMove' && inputPending) return;
    inputPending++;
    inputTail = inputTail.then(async () => {
      if (!release && (generation !== request || epoch !== inputEpoch ||
          nativeSession?.sessionId !== session.sessionId || nativeRevision !== revision ||
          !active || !visible || document.hidden || !hasNativeFrame || resizePending)) return;
      await invoke('workspace_app_window_input', {
        sessionId: session.sessionId, revision, action: actionPayload,
      });
    }).catch((reason) => { if (generation === request) status = String(reason); })
      .finally(() => { inputPending--; });
  }

  function schedulePhysicalFit() {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = undefined;
    const session = nativeSession;
    const stage = stageEl;
    if (!session?.canResize || !stage || !live || !active || !visible || liveSize !== 'fit' ||
        !nativeRevision || resizePending || activeButton || lastRequestedSize === 'blocked') return;
    const rect = stage.getBoundingClientRect();
    const scale = nativeAppZoom();
    const plan = planPhysicalFit('fit', {width: rect.width * scale, height: rect.height * scale}, {
      supported:true, sessionId:session.sessionId, unit:'logical-point',
      min:{width:session.minWidth,height:session.minHeight}, max:{width:session.maxWidth,height:session.maxHeight},
    });
    if (plan.kind !== 'resize') { resizeNote = plan.kind === 'preview' ? plan.reason : ''; return; }
    const {width,height} = plan.size;
    const sizeKey = width + 'x' + height;
    if (sizeKey === lastRequestedSize || (Math.abs(width-frameWidth)<=1 && Math.abs(height-frameHeight)<=1)) return;
    resizeTimer = setTimeout(() => {
      const request = generation;
      const revision = nativeRevision;
      if (nativeSession?.sessionId !== session.sessionId || !live || !active ||
          !visible || liveSize !== 'fit' || resizePending || activeButton) return;
      lastRequestedSize = sizeKey;
      resizePending = true;
      resizeNote = 'Resizing selected window…';
      void inputTail.then(async () => {
        if (generation !== request || !active || liveSize !== 'fit') return;
        const ack = await invoke<ResizeAck>('resize_workspace_app_window', {
          sessionId: session.sessionId, revision, width, height,
        });
        if (generation !== request) return;
        fittedRevision = ack.applied && ack.canRestoreOriginal ? ack.revision : null;
        expectedResize = ack;
        if (nativeRevision === ack.revision && Math.abs(frameWidth-ack.width)<=1 && Math.abs(frameHeight-ack.height)<=1) expectedResize = null;
        resizeNote = ack.applied ? '' : ack.reason || 'Window did not accept the requested size; preview fit only.';
        if (!ack.applied) lastRequestedSize = 'blocked';
      }).catch((reason) => {
        if (generation !== request) return;
        resizePending = false;
        resizeNote = String(reason);
        lastRequestedSize = 'blocked';
      }).finally(() => {
        if (generation === request && !expectedResize) resizePending = false;
      });
    },180);
  }

  $effect(() => {
    const stage = stageEl;
    const session = nativeSession;
    const ready = nativeRevision;
    const enabled = live && active && visible && liveSize === 'fit' && !resizePending;
    if (!stage || !session?.canResize || !ready || !enabled) return;
    untrack(schedulePhysicalFit);
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedulePhysicalFit) : undefined;
    observer?.observe(stage);
    return () => {
      observer?.disconnect();
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = undefined;
    };
  });

  // Explicit toggle only. Never restore on close, stop, hidden state, or a
  // different frame generation; the host owns original geometry and proof.
  function switchPreviewSize() {
    if (resizePending) return;
    invalidateNativeInput();
    if (liveSize === 'actual') {
      liveSize = 'fit';
      lastRequestedSize = '';
      return;
    }
    liveSize = 'actual';
    resizeNote = '';
    const session = nativeSession;
    const revision = nativeRevision;
    if (!native || !session?.canResize || fittedRevision === null ||
        fittedRevision !== revision || !hasNativeFrame || !active || !visible) {
      if (native) resizeNote = 'Showing the current window at its actual size; no verified original-size restore is available.';
      return;
    }
    const request = generation;
    resizePending = true;
    resizeNote = 'Restoring original window size…';
    fittedRevision = null;
    void inputTail.then(async () => {
      if (generation !== request || nativeSession?.sessionId !== session.sessionId ||
          nativeRevision !== revision || !active || !visible || document.hidden || liveSize !== 'actual') return;
      const ack = await invoke<ResizeAck>('resize_workspace_app_window', {
        sessionId: session.sessionId, revision, width: 0, height: 0, restoreOriginal: true,
      });
      if (generation !== request || nativeSession?.sessionId !== session.sessionId) return;
      expectedResize = ack;
      if (nativeRevision === ack.revision && Math.abs(frameWidth-ack.width)<=1 &&
          Math.abs(frameHeight-ack.height)<=1) expectedResize = null;
      resizeNote = ack.applied ? '' : ack.reason || 'Original size was not restored; showing the current window.';
    }).catch((reason) => {
      if (generation === request) resizeNote = String(reason) + ' Showing the current window.';
    }).finally(() => {
      if (generation === request && !expectedResize) resizePending = false;
    });
  }

  function normalizedCoords(
    event: { clientX: number; clientY: number },
    _surface: HTMLElement,
  ): { x: number; y: number } | null {
    const image = fallbackFrameUrl ? fallbackImage : canvasEl;
    if (!image) return null;
    const pixels = image instanceof HTMLCanvasElement
      ? { width: image.width, height: image.height }
      : { width: image.naturalWidth, height: image.naturalHeight };
    return appWindowImagePoint(event, image.getBoundingClientRect(), pixels);
  }

  function pointerButtonName(button: number): 'left' | 'right' | 'middle' {
    if (button === 2) return 'right';
    if (button === 1) return 'middle';
    return 'left';
  }

  function onNativePointerDown(event: PointerEvent) {
    if (!hasNativeFrame || !nativeSession?.control || resizePending || activePointerId !== null || ![0, 1, 2].includes(event.button)) return;
    const surface = event.currentTarget as HTMLElement;
    const pt = normalizedCoords(event, surface);
    if (!pt) return;
    event.preventDefault();
    surface.focus({ preventScroll: true });
    const btn = pointerButtonName(event.button);
    activeButton = btn;
    activePointerId = event.pointerId;
    activePointerSurface = surface;
    lastPointerPoint = pt;
    try {
      surface.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events in tests.
    }
    sendNativeInput({ kind: 'pointerDown', x: pt.x, y: pt.y, button: btn });
  }

  function onNativePointerMove(event: PointerEvent) {
    if (!hasNativeFrame || !nativeSession?.control || resizePending || (activePointerId !== null && activePointerId !== event.pointerId)) return;
    const now = Date.now();
    if (now - lastMoveSent < 16) return;
    const surface = event.currentTarget as HTMLElement;
    const pt = normalizedCoords(event, surface);
    if (!pt) return;
    lastMoveSent = now;
    if (activeButton) lastPointerPoint = pt;
    sendNativeInput({
      kind: 'pointerMove',
      x: pt.x,
      y: pt.y,
      ...(activeButton ? { button: activeButton } : {}),
    });
  }

  function releaseNativePointer(event?: PointerEvent) {
    if (!activeButton || activePointerId === null) return;
    if (event && event.pointerId !== activePointerId) return;
    const surface = activePointerSurface;
    const pt = event?.type === 'pointerup' && surface
      ? normalizedCoords(event, surface) ?? lastPointerPoint
      : lastPointerPoint;
    const btn = activeButton;
    const pointerId = activePointerId;
    activeButton = null;
    activePointerId = null;
    activePointerSurface = null;
    lastPointerPoint = null;
    if (pt) sendNativeInput({ kind: 'pointerUp', x: pt.x, y: pt.y, button: btn });
    schedulePhysicalFit();
    try {
      surface?.releasePointerCapture(pointerId);
    } catch {
      // Already released or synthetic event.
    }
  }

  function invalidateNativeInput() {
    inputEpoch++;
    releaseNativePointer();
    if (scrollTimer) clearTimeout(scrollTimer);
    scrollTimer = null;
    scrollAccum = { x: 0.5, y: 0.5, dx: 0, dy: 0 };
  }

  function onNativeWheel(event: WheelEvent) {
    if (!hasNativeFrame || !nativeSession?.control || resizePending) return;
    const surface = event.currentTarget as HTMLElement;
    const pt = normalizedCoords(event, surface);
    if (!pt) return;
    event.preventDefault();
    scrollAccum.x = pt.x;
    scrollAccum.y = pt.y;
    scrollAccum.dx += event.deltaX;
    scrollAccum.dy += event.deltaY;
    if (!scrollTimer) {
      scrollTimer = setTimeout(() => {
        scrollTimer = null;
        const { x, y, dx, dy } = scrollAccum;
        scrollAccum = { x: 0.5, y: 0.5, dx: 0, dy: 0 };
        if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
          sendNativeInput({ kind: 'scroll', x, y, dx, dy });
        }
      }, 32);
    }
  }

  function onNativeKeyDown(event: KeyboardEvent) {
    if (!hasNativeFrame || !nativeSession?.control || resizePending) return;
    const modifiers: string[] = [];
    if (event.shiftKey) modifiers.push('shift');
    if (event.ctrlKey) modifiers.push('ctrl');
    if (event.altKey) modifiers.push('alt');
    if (event.metaKey) modifiers.push('meta');

    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      sendNativeInput({ kind: 'text', text: event.key });
      return;
    }
    if (
      event.key === 'Shift' ||
      event.key === 'Control' ||
      event.key === 'Alt' ||
      event.key === 'Meta'
    ) {
      return;
    }
    event.preventDefault();
    sendNativeInput({ kind: 'key', key: event.key, modifiers });
  }

  $effect(() => {
    if (active && !live) untrack(refreshProfiles);
    syncVisibility();
  });

  onMount(() => {
    const pageHide = () => stop();
    const blur = () => invalidateNativeInput();
    const sync = (event: StorageEvent) => {
      if (!event.key || event.key === windowProfileKey) refreshProfiles();
    };
    document.addEventListener('visibilitychange', syncVisibility);
    window.addEventListener('pagehide', pageHide);
    window.addEventListener('blur', blur);
    window.addEventListener('storage', sync);
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
      window.removeEventListener('pagehide', pageHide);
      window.removeEventListener('blur', blur);
      window.removeEventListener('storage', sync);
      stop();
    };
  });
</script>

<section class="app-window" aria-label="App window preview">
  <div class="toolbar">
    <AppWindow size={16} />
    <div class="picker">
      <KorySelect
        label="Window profile"
        value={selected}
        flat
        dense
        disabled={live || choosing || !!editor}
        options={[
          { value: '', label: 'One-time preview' },
          ...profiles.map((item) => ({
            value: item.name,
            label: item.name,
            description:
              (item.size === 'actual' ? 'Actual size' : 'Fit to panel') + ' · ' + item.fps + ' fps',
          })),
        ]}
        onchange={selectProfile}
      />
    </div>
    {#if live}
      <button
        type="button"
        aria-label="Switch preview size"
        aria-pressed={liveSize === 'actual'}
        title={liveSize === 'fit' ? (native ? 'Restore original size when verified; otherwise actual preview' : 'Switch to actual size') : 'Fit to panel'}
        disabled={resizePending}
        onclick={switchPreviewSize}>{liveSize === 'fit' ? 'Fit' : native ? 'Original' : 'Actual'}</button
      >
      <button class="stop" onclick={() => stop('Window sharing stopped.')}
        ><Square size={12} />Stop sharing</button
      >
    {:else}
      <button
        title="New profile"
        aria-label="New profile"
        disabled={choosing || !!editor}
        onclick={() => edit('create')}><Plus size={15} /></button
      >
      {#if selected}
        <button
          title="Edit profile"
          aria-label="Edit profile"
          disabled={choosing || !!editor}
          onclick={() => edit('edit')}><Pencil size={14} /></button
        >
        <button
          title="Delete profile"
          aria-label="Delete profile"
          disabled={choosing || !!editor}
          onclick={() => edit('delete')}><Trash2 size={14} /></button
        >
      {/if}
    {/if}
  </div>
  {#if editor}
    <form
      onsubmit={(event) => {
        event.preventDefault();
        saveProfile();
      }}
    >
      {#if editor === 'delete'}
        <strong>Delete “{selected}”?</strong>
      {:else}
        <label
          >Profile name
          <input
            bind:this={input}
            bind:value={draft.name}
            placeholder="e.g. Design review"
            maxlength="64"
            autocomplete="off"
            onkeydown={(event) => {
              if (event.key === 'Escape') editor = '';
            }}
          />
        </label>
        <div class="fields">
          <KorySelect
            label="Preview size"
            value={draft.size}
            dense
            options={[
              { value: 'fit', label: 'Fit to panel' },
              { value: 'actual', label: 'Actual size' },
            ]}
            onchange={(value) => {
              draft.size = value === 'fit' ? 'fit' : 'actual';
            }}
          />
          <KorySelect
            label="Frame rate"
            value={draft.fps}
            dense
            options={['5', '15', '30'].map((value) => ({ value, label: value + ' fps' }))}
            onchange={(value) => {
              draft.fps = value as WindowProfile['fps'];
            }}
          />
        </div>
        <span>Only the name, size and capture rate limit are saved. Delivered frame rate depends on the window and machine. Choose a window each time.</span>
      {/if}
      {#if profileError}<span role="alert">{profileError}</span>{/if}
      <div class="actions">
        <button type="button" onclick={() => (editor = '')}>Cancel</button>
        <button type="submit" class="primary">{editor === 'delete' ? 'Delete' : 'Save'}</button>
      </div>
    </form>
  {/if}
  {#if status && live}
    <p class="inline-alert" role="alert">{status}</p>
  {/if}
  {#if live && native && nativeSession && !nativeSession.control}
    <p class="capability-note" role="status">{nativeSession.controlReason || 'Direct window input is unavailable. Viewing and supported physical Fit remain available.'}</p>
  {/if}
  {#if live && native && resizeNote}<p class="inline-alert" role="status">{resizeNote}</p>{/if}
  <div bind:this={stageEl} class="stage" class:actual={live && liveSize === 'actual'}>
    {#if native}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <div
        class="native-surface"
        class:hidden-surface={!live || !hasNativeFrame}
        tabindex={live && hasNativeFrame && nativeSession?.control && !resizePending ? 0 : -1}
        role="application"
        aria-label={nativeSession?.control ? 'Interactive app window' : 'App window preview (view only)'}
        onpointerdown={onNativePointerDown}
        onpointermove={onNativePointerMove}
        onpointerup={releaseNativePointer}
        onpointercancel={releaseNativePointer}
        onlostpointercapture={releaseNativePointer}
        onblur={invalidateNativeInput}
        oncontextmenu={(event) => event.preventDefault()}
        onwheel={onNativeWheel}
        onkeydown={onNativeKeyDown}
      >
        <canvas
          bind:this={canvasEl}
          class:hidden-el={!!fallbackFrameUrl}
          role={live && hasNativeFrame && !fallbackFrameUrl ? 'img' : undefined}
          aria-label="Live app window"
        ></canvas>
        {#if fallbackFrameUrl}
          <img bind:this={fallbackImage} src={fallbackFrameUrl} alt="Live app window" draggable="false" />
        {/if}
      </div>
    {:else}
      <video
        bind:this={video}
        muted
        playsinline
        hidden={!live}
        aria-label="Live app window"
        onerror={() => {
          if (live) stop('The preview could not be displayed. Choose a window to retry.');
        }}
      ></video>
    {/if}

    {#if native && live && !hasNativeFrame}
      <div class="empty" role="status">
        <AppWindow size={32} strokeWidth={1.5} />
        <strong>Connecting to {selectedNativeWindow?.appName ?? 'window'}…</strong>
      </div>
    {:else if native && pickerOpen && !live}
      <div class="window-picker">
        <div class="window-picker-head">
          <strong>Choose an app window</strong>
          <button
            type="button"
            aria-label="Refresh windows"
            title="Refresh open windows"
            disabled={loadingWindows}
            onclick={() => void refreshNativeWindows()}
          >
            <RefreshCw size={14} />
          </button>
        </div>
        {#if loadingWindows}
          <p class="picker-note" role="status">Looking for open windows…</p>
        {:else if nativeWindows.length}
          {#if visibleWindows.length}
            <ul class="window-list" role="listbox" aria-label="On-screen app windows">
              {#each visibleWindows as win (win.windowId)}
                <li>
                  <button type="button" class="window-item" onclick={() => selectNativeWindow(win)}>
                    <span class="window-app">{win.appName}</span>
                    <span class="window-title">{windowTitles.get(win.windowId)}</span>
                    <span class="window-dims">{win.width} × {win.height}</span>
                  </button>
                </li>
              {/each}
            </ul>
          {:else}
            <p class="picker-note">No on-screen windows. Open a window or choose another available source below.</p>
          {/if}
          {#if otherWindows.length}
            <div class="other-windows">
              <button type="button" class="other-toggle" aria-expanded={showOtherWindows}
                onclick={() => (showOtherWindows = !showOtherWindows)}>
                {showOtherWindows ? 'Hide' : 'Show'} other windows ({otherWindows.length})
              </button>
              <span>Minimized, off-screen or on another space</span>
            </div>
            {#if showOtherWindows}
              <ul class="window-list" role="listbox" aria-label="Other app windows">
                {#each otherWindows as win (win.windowId)}
                  <li>
                    <button type="button" class="window-item" onclick={() => selectNativeWindow(win)}>
                      <span class="window-app">{win.appName}</span>
                      <span class="window-title">{windowTitles.get(win.windowId)}</span>
                      <span class="window-dims">{win.width} × {win.height}</span>
                    </button>
                  </li>
                {/each}
              </ul>
            {/if}
          {/if}
        {:else if status}
          <p class="picker-note" role="status">{status}</p>
        {/if}
      </div>
    {:else if !live}
      <div class="empty">
        <AppWindow size={32} strokeWidth={1.5} />
        {#if supported}
          <strong>{selected || 'Show an app window'}</strong>
          <span
            >{native
              ? 'Choose one open app window to preview. Physical Fit and direct input depend on verified native capability.'
              : 'Choose one open window for a live view. Sharing stays on across tabs until you stop or close this preview.'}</span
          >
          <button class="primary" disabled={!active || choosing || !!editor} onclick={chooseWindow}>
            {choosing ? 'Waiting for selection…' : 'Choose window'}
          </button>
          {#if status}<span role="status">{status}</span>{/if}
        {:else}
          <strong>Window sharing unavailable</strong>
          <span
            >Use the desktop app or open this workspace over HTTPS or localhost in a desktop browser
            that supports window sharing.</span
          >
        {/if}
      </div>
    {/if}
  </div>
  {#if live}
    <footer>
      <span class="indicator"></span>
      {#if native}
        Live · {nativeSession?.control ? 'Interactive' : 'View only'}{selectedNativeWindow ? ` · ${selectedNativeWindow.appName}` : ''}
        <div class="footer-actions">
          <button
            type="button"
            title="Bring window to front"
            disabled={!nativeSession?.control || resizePending}
            onclick={() => sendNativeInput({ kind: 'focus' })}
          >
            <ExternalLink size={12} />Focus
          </button>
          <button type="button" onclick={chooseWindow}>Change window</button>
        </div>
      {:else}
        Sharing · Live
        <button type="button" onclick={chooseWindow}>Change window</button>
      {/if}
    </footer>
  {/if}
</section>

<style>
  .app-window {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    min-height: 0;
    background: var(--color-surface-0);
    color: var(--color-text-secondary);
    font-size: var(--text-xs);
  }
  .toolbar,
  footer,
  button,
  .actions,
  .fields,
  .footer-actions,
  .window-picker-head {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .toolbar,
  footer {
    flex: none;
    padding: 6px 10px;
    min-height: 41px;
  }
  .toolbar,
  form {
    border-bottom: 1px solid var(--color-border);
  }
  .picker {
    flex: 1;
    min-width: 0;
  }
  button {
    min-width: 26px;
    min-height: 26px;
    border-radius: 7px;
    justify-content: center;
    cursor: pointer;
  }
  button:enabled:hover {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  form {
    display: grid;
    gap: 9px;
    padding: 12px;
    color: var(--color-text-muted);
    overflow-wrap: anywhere;
    overflow: auto;
  }
  input {
    width: 100%;
    margin-top: 5px;
    background: var(--color-surface-2);
    color: var(--color-text-primary);
    border: none;
    border-radius: 7px;
    padding: 7px 9px;
  }
  .actions {
    justify-content: end;
  }
  .actions button,
  footer button,
  .stop {
    padding: 4px 9px;
  }
  button.primary {
    padding: 7px 13px;
    background: var(--color-accent);
    color: var(--color-on-accent);
    font-weight: 600;
  }
  button.primary:enabled:hover {
    background: color-mix(in srgb, var(--color-accent) 88%, var(--color-text-primary));
    color: var(--color-on-accent);
  }
  .capability-note { margin: 0; padding: 6px 12px; color: var(--color-text-muted); border-bottom: 1px solid var(--color-border); }
  .inline-alert {
    margin: 0;
    padding: 6px 12px;
    color: var(--color-error);
    border-bottom: 1px solid var(--color-border);
  }
  .stage {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    place-items: center;
    overflow: hidden;
  }
  .native-surface {
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    user-select: none;
    touch-action: none;
  }
  .native-surface:focus-visible {
    outline: 1px solid var(--color-accent);
    outline-offset: -1px;
  }
  .hidden-surface,
  .hidden-el {
    display: none;
  }
  video,
  canvas,
  img {
    width: 100%;
    height: 100%;
    object-fit: contain;
    display: block;
    user-select: none;
    -webkit-user-drag: none;
  }
  video[hidden] {
    display: none;
  }
  .actual {
    display: block;
    overflow: auto;
  }
  .actual .native-surface {
    width: fit-content;
    height: fit-content;
    margin: auto;
  }
  .actual video,
  .actual canvas,
  .actual img {
    width: auto;
    height: auto;
    max-width: none;
    margin: auto;
  }
  .window-picker {
    width: min(100%, 420px);
    max-height: 100%;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 16px;
    overflow: hidden;
  }
  .window-picker-head {
    justify-content: space-between;
  }
  .window-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
    overflow: auto;
  }
  .window-item {
    width: 100%;
    justify-content: flex-start;
    text-align: left;
    padding: 8px 10px;
    background: var(--color-surface-1);
    border-radius: var(--radius-md);
    gap: 8px;
  }
  .window-item:hover {
    background: var(--color-surface-2);
  }
  .window-app {
    font-weight: 600;
    color: var(--color-text-primary);
    flex: none;
  }
  .window-title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--color-text-secondary);
  }
  .window-dims {
    flex: none;
    color: var(--color-text-muted);
    font-family: var(--font-mono);
    margin-left: auto;
  }
  .other-windows {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 12px;
    margin-top: 8px;
    color: var(--color-text-muted);
    font-size: 12px;
  }
  .other-toggle {
    justify-content: flex-start;
    padding: 6px 10px;
    background: var(--color-surface-2);
    border-radius: var(--radius-md);
  }
  .window-app, .window-dims {
    max-width: 45%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .picker-note {
    margin: 0;
    color: var(--color-text-muted);
    line-height: 1.5;
  }
  .empty {
    text-align: center;
    max-width: 315px;
    display: flex;
    align-items: center;
    flex-direction: column;
    gap: 11px;
    line-height: 1.5;
    padding: 18px;
    max-height: 100%;
    overflow: auto;
    color: var(--color-text-muted);
    overflow-wrap: anywhere;
  }
  strong,
  label {
    color: var(--color-text-primary);
  }
  strong {
    font-size: var(--text-sm);
  }
  footer {
    border-top: 1px solid var(--color-border);
  }
  .footer-actions {
    margin-left: auto;
  }
  footer > button {
    margin-left: auto;
  }
  .indicator {
    height: 7px;
    width: 7px;
    border-radius: 50%;
    background: var(--color-accent);
  }
  .stop,
  [role='alert'] {
    color: var(--color-error);
  }
</style>
