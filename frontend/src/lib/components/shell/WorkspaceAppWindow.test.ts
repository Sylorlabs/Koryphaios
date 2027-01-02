import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const tauri = vi.hoisted(() => ({ invoke: vi.fn(), interval: vi.fn(), stop: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('$lib/utils/visible-interval', () => ({ visibleInterval: tauri.interval }));

import WorkspaceAppWindow from './WorkspaceAppWindow.svelte';
import { windowProfileKey } from './window-profiles';

const sessionInfo = {
  sessionId: 'fixture-session',
  revision: 1,
  control: true,
  canResize: false,
  width: 1200,
  height: 800,
  minWidth: 60,
  minHeight: 60,
  maxWidth: 3840,
  maxHeight: 2160,
};
function nativeFrame(revision = 1, width = 1200, height = 800) {
  const data = new Uint8Array(24);
  data.set([75, 70, 87, 49], 0);
  const header = new DataView(data.buffer);
  header.setUint32(4, revision, true);
  header.setUint32(8, width, true);
  header.setUint32(12, height, true);
  data.set([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0], 16);
  return data;
}
const props = { active: true, ontitle: vi.fn(), onsharing: vi.fn() };
const pick = vi.fn();
const storage = new Map<string, string>();
function fakeStream(surface: string | null = 'window') {
  const track = Object.assign(new EventTarget(), {
    enabled: true,
    stop: vi.fn(),
    readyState: 'live',
    getSettings: () => ({ displaySurface: surface }),
    label: 'Private document name',
  });
  const source = { getTracks: () => [track], getVideoTracks: () => [track] };
  return { source, track };
}
beforeEach(() => {
  storage.clear();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: pick } });
  vi.spyOn(HTMLMediaElement.prototype, 'srcObject', 'set').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('requires a click and releases the chosen window on explicit stop and teardown', async () => {
  const first = fakeStream();
  const second = fakeStream();
  pick.mockResolvedValueOnce(first.source).mockResolvedValueOnce(second.source);
  const view = render(WorkspaceAppWindow, props);
  expect(pick).not.toHaveBeenCalled();
  await fireEvent.click(view.getByText('Choose window'));
  await view.findByText('Stop sharing');
  expect(pick).toHaveBeenCalledWith(
    expect.objectContaining({
      audio: false,
      video: expect.objectContaining({ displaySurface: 'window' }),
    }),
  );
  expect(props.onsharing).toHaveBeenLastCalledWith(true);
  expect(props.ontitle).not.toHaveBeenCalled();
  expect(storage.size).toBe(0);
  await view.rerender({ ...props, active: false });
  expect(first.track.enabled).toBe(false);
  expect(first.track.stop).not.toHaveBeenCalled();
  await view.rerender(props);
  expect(first.track.enabled).toBe(true);
  expect(pick).toHaveBeenCalledTimes(1);
  await fireEvent.click(view.getByText('Stop sharing'));
  expect(first.track.stop).toHaveBeenCalledTimes(1);
  expect(props.onsharing).toHaveBeenLastCalledWith(false);
  await fireEvent.click(view.getByText('Choose window'));
  await view.findByText('Stop sharing');
  view.unmount();
  expect(second.track.stop).toHaveBeenCalledTimes(1);
  expect(props.onsharing).toHaveBeenLastCalledWith(false);
});

it.each(['browser', 'monitor', null])(
  'rejects a %s surface without displaying it',
  async (surface) => {
    const { source, track } = fakeStream(surface);
    pick.mockResolvedValue(source);
    const view = render(WorkspaceAppWindow, props);
    await fireEvent.click(view.getByText('Choose window'));
    expect(await view.findByText(/single app window/)).toBeTruthy();
    expect(track.stop).toHaveBeenCalled();
    expect(props.onsharing).not.toHaveBeenCalled();
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  },
);

it('stops capture if a picker returns after its tab closed', async () => {
  let finish!: (stream: unknown) => void;
  pick.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const { source, track } = fakeStream();
  const view = render(WorkspaceAppWindow, props);
  await fireEvent.click(view.getByText('Choose window'));
  view.unmount();
  finish(source);
  await waitFor(() => expect(track.stop).toHaveBeenCalled());
  expect(props.onsharing).not.toHaveBeenCalled();
});

it('handles the operating system ending sharing and does not restart it', async () => {
  const { source, track } = fakeStream();
  pick.mockResolvedValue(source);
  const view = render(WorkspaceAppWindow, props);
  await fireEvent.click(view.getByText('Choose window'));
  await view.findByText('Stop sharing');
  track.dispatchEvent(new Event('ended'));
  expect(await view.findByText('Window sharing ended.')).toBeTruthy();
  expect(props.onsharing).toHaveBeenLastCalledWith(false);
  expect(pick).toHaveBeenCalledTimes(1);
});

it('stores only explicit profile settings and reopens the system picker for every use', async () => {
  const { source, track } = fakeStream();
  pick.mockResolvedValue(source);
  const view = render(WorkspaceAppWindow, props);
  await fireEvent.click(view.getByLabelText('New profile'));
  await fireEvent.input(view.getByLabelText('Profile name'), {
    target: { value: 'Design review' },
  });
  await fireEvent.click(view.getByLabelText('Preview size'));
  await fireEvent.click(await view.findByText('Actual size'));
  await fireEvent.click(view.getByLabelText('Frame rate'));
  await fireEvent.click(await view.findByText('5 fps'));
  await fireEvent.click(view.getByText('Save'));
  expect(JSON.parse(storage.get(windowProfileKey)!)).toEqual([
    { name: 'Design review', size: 'actual', fps: '5' },
  ]);
  expect(props.ontitle).toHaveBeenLastCalledWith('Design review');
  expect(pick).not.toHaveBeenCalled();
  await fireEvent.click(view.getByText('Choose window'));
  await view.findByText('Stop sharing');
  expect(pick.mock.calls[0][0].video.frameRate).toEqual({ ideal: 5, max: 5 });
  expect(storage.get(windowProfileKey)).not.toContain(track.label);
  await fireEvent.click(view.getByText('Stop sharing'));
  await fireEvent.click(view.getByLabelText('Edit profile'));
  await fireEvent.input(view.getByLabelText('Profile name'), { target: { value: 'Review' } });
  await fireEvent.click(view.getByText('Save'));
  expect(props.ontitle).toHaveBeenLastCalledWith('Review');
  view.unmount();
  const reopened = render(WorkspaceAppWindow, props);
  await fireEvent.click(reopened.getByLabelText('Window profile'));
  await fireEvent.click(await reopened.findByText('Review'));
  expect(pick).toHaveBeenCalledTimes(1);
  await fireEvent.click(reopened.getByLabelText('Delete profile'));
  await fireEvent.click(reopened.getByText('Delete'));
  expect(JSON.parse(storage.get(windowProfileKey)!)).toEqual([]);
});

it('stops on page exit and never resumes capture automatically', async () => {
  const { source, track } = fakeStream();
  pick.mockResolvedValue(source);
  const view = render(WorkspaceAppWindow, props);
  await fireEvent.click(view.getByText('Choose window'));
  await view.findByText('Stop sharing');
  window.dispatchEvent(new Event('pagehide'));
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(props.onsharing).toHaveBeenLastCalledWith(false);
});

it('does not offer capture without platform support', () => {
  vi.stubGlobal('navigator', {});
  const view = render(WorkspaceAppWindow, props);
  expect(view.getByText('Window sharing unavailable')).toBeTruthy();
  expect(view.queryByText('Choose window')).toBeNull();
  expect(pick).not.toHaveBeenCalled();
});

it('lists native desktop windows, streams frames, and forwards interactive control in Tauri', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  tauri.interval.mockReturnValue(tauri.stop);
  tauri.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === 'list_workspace_app_windows') {
      return [
        {
          windowId: 42,
          pid: 9001,
          incarnation: '0123456789abcdef',
          appName: 'Safari',
          title: 'Docs',
          width: 1200,
          height: 800,
          onScreen: true,
        },
      ];
    }
    if (cmd === 'begin_workspace_app_window_session') return sessionInfo;
    if (cmd === 'workspace_app_window_frame') return nativeFrame();
    if (cmd === 'end_workspace_app_window_session') return;
    if (cmd === 'workspace_app_window_input') return;
    throw new Error('Unexpected ' + cmd);
  });

  const view = render(WorkspaceAppWindow, props);
  await fireEvent.click(view.getByText('Choose window'));
  await fireEvent.click(await view.findByText('Safari'));
  await view.findByRole('img', { name: 'Live app window' });
  expect(tauri.invoke).toHaveBeenCalledWith('begin_workspace_app_window_session',{
    windowId:42,pid:9001,title:'Docs',incarnation:'0123456789abcdef',
  });
  expect(tauri.invoke).toHaveBeenCalledWith('workspace_app_window_frame', {
    sessionId: 'fixture-session',
  });
  expect(view.getByText(/Live · Interactive · Safari/)).toBeTruthy();

  const surface = view.getByRole('application', { name: 'Interactive app window' });
  await fireEvent.keyDown(surface, { key: 'k', metaKey: true });
  expect(tauri.invoke).toHaveBeenCalledWith('workspace_app_window_input', {
    sessionId: 'fixture-session',
    revision: 1,
    action: { kind: 'key', key: 'k', modifiers: ['meta'] },
  });

  await fireEvent.click(view.getByText('Focus'));
  expect(tauri.invoke).toHaveBeenCalledWith('workspace_app_window_input', {
    sessionId: 'fixture-session',
    revision: 1,
    action: { kind: 'focus' },
  });

  await fireEvent.click(view.getByText('Stop sharing'));
  expect(tauri.stop).toHaveBeenCalled();
});

async function mockNativePreview() {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  tauri.interval.mockReturnValue(tauri.stop);
  tauri.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === 'list_workspace_app_windows')
      return [
        {
          windowId: 42,
          pid: 9001,
          incarnation: '0123456789abcdef',
          appName: 'Test Window',
          title: '',
          width: 1200,
          height: 800,
          onScreen: true,
        },
      ];
    if (cmd === 'begin_workspace_app_window_session') return sessionInfo;
    if (cmd === 'workspace_app_window_frame') return nativeFrame();
    if (cmd === 'end_workspace_app_window_session') return;
    if (cmd === 'workspace_app_window_input') return;
    throw new Error('Unexpected ' + cmd);
  });
  const view = render(WorkspaceAppWindow, props);
  await fireEvent.click(view.getByText('Choose window'));
  await fireEvent.click(await view.findByText('Test Window'));
  await view.findByRole('img', { name: 'Live app window' });
  const surface = view.getByRole('application', { name: 'Interactive app window' });
  const image = view.getByRole('img', { name: 'Live app window' });
  const bounds = {
    x: 0, y: 0, left: 0, top: 0, right: 1200, bottom: 1200,
    width: 1200, height: 1200, toJSON: () => ({}),
  };
  vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue(bounds);
  vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(bounds);
  if (image instanceof HTMLImageElement) {
    vi.spyOn(image, 'naturalWidth', 'get').mockReturnValue(1200);
    vi.spyOn(image, 'naturalHeight', 'get').mockReturnValue(800);
  }
  return { view, surface };
}

it.each(['outside', 'cancel', 'lost capture', 'stop', 'hidden', 'blur'] as const)(
  'releases pressed button exactly once when %s',
  async (reason) => {
    const { view, surface } = await mockNativePreview();
    const down = { pointerId: 4, button: 0, clientX: 600, clientY: 600 };
    await fireEvent.pointerDown(surface, down);
    expect(tauri.invoke).toHaveBeenCalledWith('workspace_app_window_input', {
      sessionId: 'fixture-session',
      revision: 1,
      action: { kind: 'pointerDown', x: 0.5, y: 0.5, button: 'left' },
    });
    if (reason === 'outside') await fireEvent.pointerUp(surface, { ...down, clientY: 0 });
    if (reason === 'cancel') await fireEvent.pointerCancel(surface, { ...down, clientY: 0 });
    if (reason === 'lost capture')
      surface.dispatchEvent(new PointerEvent('lostpointercapture', down));
    if (reason === 'stop') await fireEvent.click(view.getByText('Stop sharing'));
    if (reason === 'hidden') await view.rerender({ ...props, active: false });
    if (reason === 'blur') await fireEvent.blur(surface);
    const ups = () =>
      tauri.invoke.mock.calls.filter(
        ([cmd, args]) => cmd === 'workspace_app_window_input' && args.action.kind === 'pointerUp',
      );
    await waitFor(() =>
      expect(ups()).toEqual([
        [
          'workspace_app_window_input',
          {
            sessionId: 'fixture-session',
            revision: 1,
            action: { kind: 'pointerUp', x: 0.5, y: 0.5, button: 'left' },
          },
        ],
      ]),
    );
    await fireEvent.pointerUp(surface, down);
    expect(ups()).toHaveLength(1);
  },
);

it('defaults to fit and switches live preview size without reopening picker', async () => {
  const { view, surface } = await mockNativePreview();
  const toggle = view.getByRole('button', { name: 'Switch preview size' });
  expect(toggle.textContent).toBe('Fit');
  expect(surface.parentElement?.classList.contains('actual')).toBe(false);
  await fireEvent.click(toggle);
  expect(toggle.textContent).toBe('Original');
  expect(surface.parentElement?.classList.contains('actual')).toBe(true);
  await fireEvent.click(toggle);
  expect(surface.parentElement?.classList.contains('actual')).toBe(false);
  expect(
    tauri.invoke.mock.calls.filter(([cmd]) => cmd === 'list_workspace_app_windows'),
  ).toHaveLength(1);
  expect(storage.size).toBe(0);
});

it('physically fits a selected native session after the panel settles and waits for acknowledged frame', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  let observed: ResizeObserverCallback | undefined;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        observed = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  tauri.interval.mockReturnValue(tauri.stop);
  let revision = 1,
    width = 1200,
    height = 800;
  let ack: (() => void) | undefined;
  tauri.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === 'list_workspace_app_windows')
      return [
        {
          windowId: 42,
          pid: 9001,
          incarnation: '0123456789abcdef',
          appName: 'Fixture',
          title: 'Fixture window',
          width: 1200,
          height: 800,
          onScreen: true,
        },
      ];
    if (cmd === 'begin_workspace_app_window_session') return { ...sessionInfo, canResize: true };
    if (cmd === 'workspace_app_window_frame') return nativeFrame(revision, width, height);
    if (cmd === 'end_workspace_app_window_session' || cmd === 'workspace_app_window_input') return;
    if (cmd === 'resize_workspace_app_window') {
      return new Promise((resolve) => {
        ack = () => {
          revision = 2;
          width = Number(args.width);
          height = Number(args.height);
          resolve({ revision, width, height, applied: true, canRestoreOriginal: !args.restoreOriginal });
        };
      });
    }
    throw new Error('Unexpected ' + cmd);
  });
  const view = render(WorkspaceAppWindow, props);
  await fireEvent.click(view.getByText('Choose window'));
  await fireEvent.click(await view.findByText('Fixture'));
  await view.findByRole('img', { name: 'Live app window' });
  const surface = view.getByRole('application', { name: 'Interactive app window' });
  const stage = surface.parentElement!;
  vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 900,
    bottom: 600,
    width: 900,
    height: 600,
    toJSON: () => ({}),
  });
  observed?.([], {} as ResizeObserver);
  observed?.([], {} as ResizeObserver);
  await waitFor(
    () =>
      expect(tauri.invoke).toHaveBeenCalledWith('resize_workspace_app_window', {
        sessionId: 'fixture-session',
        revision: 1,
        width: 900,
        height: 600,
      }),
    { timeout: 2000 },
  );
  expect(
    tauri.invoke.mock.calls.filter(([cmd]) => cmd === 'resize_workspace_app_window'),
  ).toHaveLength(1);
  expect(surface.getAttribute('tabindex')).toBe('-1');
  await fireEvent.keyDown(surface, { key: 'x' });
  expect(
    tauri.invoke.mock.calls.filter(([cmd]) => cmd === 'workspace_app_window_input'),
  ).toHaveLength(0);
  ack?.();
  await waitFor(() => expect(view.queryByText('Resizing selected window…')).toBeNull());
  expect(surface.getAttribute('tabindex')).toBe('-1');
  const capture = tauri.interval.mock.calls[0][0];
  await capture();
  await waitFor(() => expect(surface.getAttribute('tabindex')).toBe('0'));
  await fireEvent.keyDown(surface, { key: 'x' });
  await waitFor(() =>
    expect(tauri.invoke).toHaveBeenCalledWith('workspace_app_window_input', {
      sessionId: 'fixture-session',
      revision: 2,
      action: { kind: 'text', text: 'x' },
    }),
  );
  await fireEvent.click(view.getByText('Stop sharing'));
  await waitFor(() =>
    expect(tauri.invoke).toHaveBeenCalledWith('end_workspace_app_window_session', {
      sessionId: 'fixture-session',
    }),
  );
});

it('reports native view-only capability and never forwards pointer or keyboard input', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  tauri.interval.mockReturnValue(tauri.stop);
  tauri.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === 'list_workspace_app_windows')
      return [
        {
          windowId: 42,
          pid: 9001,
          incarnation: '0123456789abcdef',
          appName: 'Fixture',
          title: 'Fixture window',
          width: 1200,
          height: 800,
          onScreen: true,
        },
      ];
    if (cmd === 'begin_workspace_app_window_session')
      return {
        ...sessionInfo,
        control: false,
        canResize: true,
        controlReason: 'Direct input unavailable; Fit remains available.',
      };
    if (cmd === 'workspace_app_window_frame') return nativeFrame();
    if (cmd === 'end_workspace_app_window_session') return;
    throw new Error('Unexpected ' + cmd);
  });
  const view = render(WorkspaceAppWindow, props);
  await fireEvent.click(view.getByText('Choose window'));
  await fireEvent.click(await view.findByText('Fixture'));
  await view.findByRole('img', { name: 'Live app window' });
  const surface = view.getByRole('application', { name: 'App window preview (view only)' });
  expect(surface.getAttribute('tabindex')).toBe('-1');
  expect(view.getByText('Direct input unavailable; Fit remains available.')).toBeTruthy();
  expect(view.getByText(/Live · View only · Fixture/)).toBeTruthy();
  await fireEvent.pointerDown(surface, { pointerId: 1, button: 0, clientX: 10, clientY: 10 });
  await fireEvent.keyDown(surface, { key: 'a' });
  expect(
    tauri.invoke.mock.calls.filter(([cmd]) => cmd === 'workspace_app_window_input'),
  ).toHaveLength(0);
  await fireEvent.click(view.getByText('Stop sharing'));
  await waitFor(() =>
    expect(tauri.invoke).toHaveBeenCalledWith('end_workspace_app_window_session', {
      sessionId: 'fixture-session',
    }),
  );
});


it('restores original only after explicit toggle and host acknowledged current Fit; no input or restore on stop', async()=>{
  vi.stubGlobal('__TAURI_INTERNALS__',{});
  let observer: ResizeObserverCallback | undefined;
  vi.stubGlobal('ResizeObserver',class {
    constructor(callback:ResizeObserverCallback){observer=callback;}
    observe(){} disconnect(){}
  });
  tauri.interval.mockReturnValue(tauri.stop);
  let revision=1,width=1200,height=800;
  const original={width,height};
  const calls: Record<string,unknown>[]=[];
  tauri.invoke.mockImplementation(async(cmd:string,args:Record<string,unknown>)=>{
    if(cmd==='list_workspace_app_windows')return [{windowId:42,pid:9001,incarnation:'0123456789abcdef',appName:'Disposable fixture',title:'fixture',width,height,onScreen:true}];
    if(cmd==='begin_workspace_app_window_session')return {...sessionInfo,control:false,canResize:true};
    if(cmd==='workspace_app_window_frame')return nativeFrame(revision,width,height);
    if(cmd==='end_workspace_app_window_session')return;
    if(cmd==='resize_workspace_app_window'){
      calls.push(args);
      revision++;
      width=args.restoreOriginal?original.width:Number(args.width);
      height=args.restoreOriginal?original.height:Number(args.height);
      return {revision,width,height,applied:true,canRestoreOriginal:!args.restoreOriginal};
    }
    throw new Error('Unexpected '+cmd);
  });
  const view=render(WorkspaceAppWindow,props);
  await fireEvent.click(view.getByText('Choose window'));
  await fireEvent.click(await view.findByText('Disposable fixture'));
  await view.findByRole('img',{name:'Live app window'});
  const surface=view.getByRole('application',{name:'App window preview (view only)'});
  vi.spyOn(surface.parentElement!,'getBoundingClientRect').mockReturnValue({
    x:0,y:0,left:0,top:0,right:900,bottom:600,width:900,height:600,toJSON:()=>({}),
  });
  observer?.([],{} as ResizeObserver);
  const toggle=view.getByRole('button',{name:'Switch preview size'});
  await waitFor(()=>expect(calls).toHaveLength(1),{timeout:2000});
  const capture=tauri.interval.mock.calls[0][0];
  await capture();
  await waitFor(()=>expect((toggle as HTMLButtonElement).disabled).toBe(false));
  expect(calls[0]).toEqual({sessionId:'fixture-session',revision:1,width:900,height:600});
  await fireEvent.click(toggle);
  await waitFor(()=>expect(calls).toHaveLength(2));
  expect(calls[1]).toEqual({sessionId:'fixture-session',revision:2,width:0,height:0,restoreOriginal:true});
  await capture();
  await waitFor(()=>expect((toggle as HTMLButtonElement).disabled).toBe(false));
  expect(toggle.textContent).toBe('Original');
  await fireEvent.click(view.getByText('Stop sharing'));
  expect(calls).toHaveLength(2);
  expect(tauri.invoke.mock.calls.filter(([cmd])=>cmd==='workspace_app_window_input')).toHaveLength(0);
});

it('does not issue original restore after external geometry revision changes',async()=>{
  vi.stubGlobal('__TAURI_INTERNALS__',{});
  let observer:ResizeObserverCallback|undefined;
  vi.stubGlobal('ResizeObserver',class{constructor(callback:ResizeObserverCallback){observer=callback;}observe(){}disconnect(){}});
  tauri.interval.mockReturnValue(tauri.stop);
  let revision=1,width=1200,height=800;
  const calls: Record<string,unknown>[]=[];
  tauri.invoke.mockImplementation(async(cmd:string,args:Record<string,unknown>)=>{
    if(cmd==='list_workspace_app_windows')return [{windowId:42,pid:9001,incarnation:'0123456789abcdef',appName:'Disposable drift fixture',title:'fixture',width,height,onScreen:true}];
    if(cmd==='begin_workspace_app_window_session')return {...sessionInfo,control:false,canResize:true};
    if(cmd==='workspace_app_window_frame')return nativeFrame(revision,width,height);
    if(cmd==='end_workspace_app_window_session')return;
    if(cmd==='resize_workspace_app_window'){
      calls.push(args);revision++;width=Number(args.width);height=Number(args.height);
      return {revision,width,height,applied:true,canRestoreOriginal:true};
    }
    throw new Error('Unexpected '+cmd);
  });
  const view=render(WorkspaceAppWindow,props);
  await fireEvent.click(view.getByText('Choose window'));
  await fireEvent.click(await view.findByText('Disposable drift fixture'));
  await view.findByRole('img',{name:'Live app window'});
  const surface=view.getByRole('application',{name:'App window preview (view only)'});
  vi.spyOn(surface.parentElement!,'getBoundingClientRect').mockReturnValue({
    x:0,y:0,left:0,top:0,right:900,bottom:600,width:900,height:600,toJSON:()=>({}),
  });
  observer?.([],{} as ResizeObserver);
  const toggle=view.getByRole('button',{name:'Switch preview size'});
  await waitFor(()=>expect(calls).toHaveLength(1),{timeout:2000});
  const capture=tauri.interval.mock.calls[0][0];
  await capture();
  await waitFor(()=>expect((toggle as HTMLButtonElement).disabled).toBe(false));
  revision++;width=890;
  await capture();
  await fireEvent.click(toggle);
  expect(calls).toHaveLength(1);
  expect(view.getByText(/no verified original-size restore/)).toBeTruthy();
  expect(tauri.invoke.mock.calls.filter(([cmd])=>cmd==='workspace_app_window_input')).toHaveLength(0);
});


it('does not paint an asynchronously decoded stale frame after the active preview is hidden', async()=>{
  vi.stubGlobal('__TAURI_INTERNALS__',{});
  tauri.interval.mockReturnValue(tauri.stop);
  const drawImage=vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockImplementation(
    ()=>({drawImage}) as unknown as CanvasRenderingContext2D,
  );
  let finish:(value:unknown)=>void=()=>{};
  const decode=vi.fn(()=>new Promise(resolve=>{finish=resolve;}));
  vi.stubGlobal('createImageBitmap',decode);
  tauri.invoke.mockImplementation(async(cmd:string)=>{
    if(cmd==='list_workspace_app_windows')return [{windowId:42,pid:9001,incarnation:'0123456789abcdef',appName:'Decode fixture',title:'fixture',width:1200,height:800,onScreen:true}];
    if(cmd==='begin_workspace_app_window_session')return {...sessionInfo,control:false};
    if(cmd==='workspace_app_window_frame')return nativeFrame();
    if(cmd==='end_workspace_app_window_session')return;
    throw new Error('Unexpected '+cmd);
  });
  const view=render(WorkspaceAppWindow,props);
  await fireEvent.click(view.getByText('Choose window'));
  await fireEvent.click(await view.findByText('Decode fixture'));
  await waitFor(()=>expect(decode).toHaveBeenCalledTimes(1));
  await view.rerender({...props,active:false});
  const close=vi.fn();
  finish({width:1200,height:800,close});
  await waitFor(()=>expect(close).toHaveBeenCalledTimes(1));
  expect(drawImage).not.toHaveBeenCalled();
  expect(tauri.invoke.mock.calls.filter(([cmd])=>cmd==='workspace_app_window_input')).toHaveLength(0);
});


it('a native empty geometry-drift frame invalidates the old preview until a fresh frame commits',async()=>{
  const {view,surface}=await mockNativePreview();
  const original=tauri.invoke.getMockImplementation()!;
  let next:Uint8Array=new Uint8Array(0);
  tauri.invoke.mockImplementation(async(cmd:string,...args:unknown[])=>{
    if(cmd==='workspace_app_window_frame')return next;
    return original(cmd,...args);
  });
  const capture=tauri.interval.mock.calls[0][0];
  await capture();
  await waitFor(()=>expect(surface.getAttribute('tabindex')).toBe('-1'));
  const before=tauri.invoke.mock.calls.filter(([cmd])=>cmd==='workspace_app_window_input').length;
  await fireEvent.keyDown(surface,{key:'x'});
  expect(tauri.invoke.mock.calls.filter(([cmd])=>cmd==='workspace_app_window_input')).toHaveLength(before);
  next=nativeFrame(2,1200,800);
  await capture();
  await waitFor(()=>expect(surface.getAttribute('tabindex')).toBe('0'));
});

it('separates off-screen sources without merging distinct windows or duplicated snapshots', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  const win = { windowId: 1, pid: 9001, incarnation: '0123456789abcdef', appName: 'Brave', title: 'Docs', width: 1200, height: 800, onScreen: true };
  tauri.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === 'list_workspace_app_windows') return [
      win, { ...win, onScreen: false }, // same native identity: only one row
      { ...win, windowId: 2 }, // genuine identical-title second window: keep
      { ...win, windowId: 3, title: '', onScreen: false },
      { ...win, windowId: 4, title: '', onScreen: false },
      { ...win, windowId: 5 }, { ...win, windowId: 5, pid: 9002 }, // ambiguous reused ID: refuse
    ];
    if (cmd === 'begin_workspace_app_window_session') throw new Error('Fixture: no native session');
    throw new Error('Unexpected ' + cmd);
  });
  const view = render(WorkspaceAppWindow, props);
  await fireEvent.click(view.getByText('Choose window'));
  const visible = await view.findByRole('listbox', { name: 'On-screen app windows' });
  expect(within(visible).getAllByRole('button')).toHaveLength(2);
  expect(within(visible).getByText('Docs · 1 of 2')).toBeTruthy();
  expect(within(visible).getByText('Docs · 2 of 2')).toBeTruthy();
  expect(view.queryByRole('listbox', { name: 'Other app windows' })).toBeNull();
  expect(tauri.invoke.mock.calls).toEqual([['list_workspace_app_windows']]);
  const more = view.getByRole('button', { name: 'Show other windows (2)' });
  await fireEvent.click(more);
  const other = view.getByRole('listbox', { name: 'Other app windows' });
  expect(within(other).getAllByRole('button')).toHaveLength(2);
  await fireEvent.click(within(other).getByText('Untitled window · 2 of 2'));
  await waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith('begin_workspace_app_window_session', {
    windowId: 4, pid: 9001, incarnation: '0123456789abcdef', title: '',
  }));
});

it('keeps off-screen-only genuine sources reachable without opening a session', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  tauri.invoke.mockResolvedValue([{ windowId: 12, pid: 42, incarnation: '0123456789abcdef',
    appName: 'Fixture', title: 'Minimized', width: 200, height: 200, onScreen: false }]);
  const view = render(WorkspaceAppWindow, props);
  await fireEvent.click(view.getByText('Choose window'));
  const list = await view.findByRole('listbox', { name: 'Other app windows' });
  expect(within(list).getByText('Minimized')).toBeTruthy();
  expect(tauri.invoke.mock.calls).toEqual([['list_workspace_app_windows']]);
});
