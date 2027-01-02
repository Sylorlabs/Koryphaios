import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import WorkspaceSimulator from './WorkspaceSimulator.svelte';
import SimulatorSettings from './SimulatorSettings.svelte';
import { defaultPreferences, matchSimulatorPreference, readSimulatorPreferences, simulatorKey } from './simulator-preferences';

const native = vi.hoisted(() => ({ invoke: vi.fn(), interval: vi.fn(), stop: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }));
vi.mock('$lib/utils/visible-interval', () => ({ visibleInterval: native.interval }));

const props = { platform: 'android' as const, active: true, ontitle: vi.fn() };

beforeEach(() => {
  const local = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => local.get(key) ?? null,
    setItem: (key: string, value: string) => local.set(key, value),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('explains the desktop dependency without requesting device access from a web preview', () => {
  const view = render(WorkspaceSimulator, props);
  expect(view.getByText('Desktop app required')).toBeTruthy();
  expect(native.invoke).not.toHaveBeenCalled();
});

it('shows create device instructions, reports missing tools and retries discovery', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  native.invoke.mockResolvedValueOnce([]).mockRejectedValueOnce('Install Xcode.');
  const view = render(WorkspaceSimulator, { ...props, platform: 'ios' });
  expect(await view.findByText(/Create a simulator in settings/)).toBeTruthy();
  await fireEvent.click(view.getByText('Try again'));
  expect(await view.findByText('Install Xcode.')).toBeTruthy();
  expect(native.invoke).toHaveBeenCalledTimes(2);
  expect(native.interval).not.toHaveBeenCalled();
});

it('serializes captures and stops on pause, hidden tabs and teardown', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  native.interval.mockReturnValue(native.stop);
  let resolve!: (frame: string) => void;
  const frame = new Promise<string>((done) => {
    resolve = done;
  });
  native.invoke.mockImplementation(async (name) =>
    name === 'list_workspace_simulators'
      ? [{ name: 'Pixel', id: 'emulator-5554', state: 'booted' }]
      : frame,
  );
  const view = render(WorkspaceSimulator, { ...props, active: false });
  expect(native.invoke).not.toHaveBeenCalled();
  await view.rerender(props);
  await waitFor(() => expect(native.invoke).toHaveBeenCalledTimes(2));
  expect(native.invoke).toHaveBeenLastCalledWith('workspace_simulator_frame_bin', {
    platform: 'android',
    id: 'emulator-5554',
  });
  expect(props.ontitle).toHaveBeenCalledWith('Pixel');
  await native.interval.mock.calls[0][0]();
  expect(native.invoke).toHaveBeenCalledTimes(2);
  resolve('iVBORw0KGgo=');
  const image = await view.findByRole('img');
  expect(image.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');
  await fireEvent.click(view.getByLabelText('Pause preview'));
  expect(native.stop).toHaveBeenCalledTimes(1);
  await view.rerender({ ...props, active: false });
  await view.rerender(props);
  expect(native.invoke).toHaveBeenCalledTimes(2);
  await fireEvent.click(view.getByLabelText('Resume preview'));
  await waitFor(() => expect(native.invoke).toHaveBeenCalledTimes(3));
  await view.rerender({ ...props, active: false });
  expect(native.stop).toHaveBeenCalledTimes(2);
  await native.interval.mock.calls[1][0]();
  expect(native.invoke).toHaveBeenCalledTimes(3);
  view.unmount();
});

const iphone = { id: 'phone-1', name: 'Test phone', state: 'shutdown', runtime: 'iOS 27.0' };
const pixel = { id: 'emulator-5554', name: 'Pixel 8', state: 'booted', avdName: 'Pixel_8' };

function simulate(initial: Array<{id:string;name:string;state:string;runtime?:string;avdName?:string}>) {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  native.interval.mockReturnValue(native.stop);
  const fixture = { devices: initial };
  native.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === 'list_workspace_simulators') return fixture.devices;
    if (command === 'workspace_simulator_frame_bin') return 'iVBORw0KGgo=';
    if (command === 'list_workspace_simulator_tools')
      return [{ name: 'Xcode Beta', path: '/Apps/Xcode Beta.app' }];
    if (command === 'list_workspace_simulator_create_options')
      return {
        deviceTypes: [
          {
            id: 'com.apple.CoreSimulator.SimDeviceType.iPad-mini-A17-Pro',
            name: 'iPad mini (A17 Pro)',
            description: 'iPad',
          },
          {
            id: 'pixel_tablet',
            name: 'Pixel Tablet',
            description: '2560 × 1600 · 320 dpi · Tablet',
          },
        ],
        runtimes: [
          {
            id: 'com.apple.CoreSimulator.SimRuntime.iOS-27-0',
            name: 'iOS 27.0',
          },
        ],
      };
    if (command === 'create_workspace_simulator') {
      const created = {
        id: 'created-1',
        name: String(args?.name ?? 'Created'),
        runtime: 'iOS 27.0',
        state: 'shutdown',
      };
      fixture.devices = [...fixture.devices, created];
      return created;
    }
    if (command === 'select_folder_dialog') return '/Developer Tools/Device Set';
    if (command === 'workspace_simulator_input' || command === 'boot_workspace_simulator') return;
    throw new Error('Unexpected ' + command);
  });
  return fixture;
}

it('asks native discovery to recheck the automatic toolchain on refresh', async () => {
  simulate([iphone]);
  const view = render(WorkspaceSimulator, { ...props, platform: 'ios' });
  await view.findByText('Test phone is shut down');
  expect(view.getByText(/iOS 27\.0 · 0 running/)).toBeTruthy();
  await fireEvent.click(view.getByLabelText('Refresh devices'));
  await waitFor(() =>
    expect(native.invoke).toHaveBeenLastCalledWith('list_workspace_simulators', {
      platform: 'ios',
      options: { refresh: true },
    }),
  );
});

it('uses detected beta Xcode and a custom device set across restarts without reading a stopped device', async () => {
  simulate([iphone]);
  const ios = { ...props, platform: 'ios' as const };
  const view = render(WorkspaceSimulator, ios);
  await view.findByText('Test phone is shut down');
  expect(native.interval).not.toHaveBeenCalled();
  await fireEvent.click(view.getByLabelText('Simulator settings'));
  await fireEvent.click(await view.findByRole('combobox', { name: 'Xcode installation' }));
  await fireEvent.click(await view.findByRole('option', { name: /Xcode Beta/ }));
  await fireEvent.click(view.getByLabelText('Browse for CoreSimulator device set'));
  await waitFor(() =>
    expect(view.getByLabelText('CoreSimulator device set')).toHaveValue(
      '/Developer Tools/Device Set',
    ),
  );
  await fireEvent.click(view.getByText('Apply'));
  await view.findByText('Test phone is shut down');
  const args = {
    platform: 'ios',
    options: { toolPath: '/Apps/Xcode Beta.app', deviceSetPath: '/Developer Tools/Device Set' },
  };
  expect(native.invoke).toHaveBeenLastCalledWith('list_workspace_simulators', args);
  view.unmount();
  const next = render(WorkspaceSimulator, ios);
  await next.findByText('Test phone is shut down');
  expect(native.invoke).toHaveBeenLastCalledWith('list_workspace_simulators', args);
  expect(native.invoke.mock.calls.some(([name]) => name === 'workspace_simulator_frame_bin')).toBe(
    false,
  );
});

it('waits for iOS startup, omits the website URL bar, and forwards interactive input', async () => {
  const fixture = simulate([iphone]);
  const view = render(WorkspaceSimulator, { ...props, platform: 'ios' });
  await fireEvent.click(await view.findByText('Start simulator'));
  await waitFor(() => expect(native.interval).toHaveBeenCalledTimes(1));
  expect(native.invoke).toHaveBeenCalledWith('boot_workspace_simulator', {
    platform: 'ios',
    id: iphone.id,
  });
  expect(view.queryByRole('img')).toBeNull();
  fixture.devices = [{ ...iphone, state: 'booted' }];
  const poll = native.interval.mock.calls[0][0];
  await waitFor(async () => {
    await poll();
    expect(view.getByRole('img')).toBeVisible();
  });
  expect(native.stop).toHaveBeenCalledTimes(1);
  // Website URL bar is removed.
  expect(view.queryByLabelText('Website address')).toBeNull();
  expect(view.getByText(/Live · Interactive/)).toBeTruthy();

  // Hardware Home button & keyboard input forward to workspace_simulator_input.
  await fireEvent.click(view.getByLabelText('Home'));
  expect(native.invoke).toHaveBeenCalledWith('workspace_simulator_input', {
    platform: 'ios',
    id: iphone.id,
    action: { kind: 'key', key: 'Home' },
  });
  const surface = view.getByRole('application', { name: 'iOS Simulator interactive display' });
  await fireEvent.keyDown(surface, { key: 'a' });
  expect(native.invoke).toHaveBeenCalledWith('workspace_simulator_input', {
    platform: 'ios',
    id: iphone.id,
    action: { kind: 'text', text: 'a' },
  });
});

it('creates a new simulator device directly from settings', async () => {
  simulate([iphone]);
  const view = render(WorkspaceSimulator, { ...props, platform: 'ios' });
  await view.findByText('Test phone is shut down');
  await fireEvent.click(view.getByLabelText('Simulator settings'));
  const nameInput = await view.findByLabelText('New device name');
  await fireEvent.input(nameInput, { target: { value: 'iPad mini QA' } });
  await fireEvent.click(view.getByRole('button', { name: 'Create device' }));
  await waitFor(() =>
    expect(native.invoke).toHaveBeenCalledWith('create_workspace_simulator', {
      platform: 'ios',
      name: 'iPad mini QA',
      deviceType: 'com.apple.CoreSimulator.SimDeviceType.iPad-mini-A17-Pro',
      runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-27-0',
    }),
  );
  expect(await view.findByText('Created iPad mini QA.')).toBeTruthy();
});

it('applies a custom SDK, follows a newly started AVD and remembers that device', async () => {
  const avd = { id: 'avd:Tablet', name: 'Tablet', state: 'shutdown', avdName: 'Tablet' };
  const fixture = simulate([avd, pixel]);
  const view = render(WorkspaceSimulator, props);
  await view.findByRole('img');
  expect(view.getByText('1 running · 2 available')).toBeTruthy();
  await fireEvent.click(view.getByLabelText('Simulator settings'));
  await fireEvent.input(view.getByLabelText('Android SDK folder'), {
    target: { value: '  /Android SDK  ' },
  });
  await fireEvent.click(view.getByText('Apply'));
  await view.findByRole('img');
  const options = { toolPath: '/Android SDK' };
  expect(native.invoke).toHaveBeenCalledWith('workspace_simulator_frame_bin', {
    platform: 'android',
    options,
    id: pixel.id,
  });
  await fireEvent.click(view.getByRole('combobox', { name: 'Simulator device' }));
  await fireEvent.click(await view.findByRole('option', { name: /Tablet/ }));
  await fireEvent.click(await view.findByText('Start emulator'));
  await waitFor(() =>
    expect(native.invoke).toHaveBeenCalledWith('boot_workspace_simulator', {
      platform: 'android',
      options,
      id: avd.id,
    }),
  );
  fixture.devices = [pixel, { ...avd, id: 'emulator-5556', state: 'booted' }];
  await waitFor(() => expect(native.interval.mock.calls.at(-1)?.[1]).toBe(1250));
  const poll = native.interval.mock.calls.at(-1)![0];
  await waitFor(async () => {
    await poll();
    expect(view.getByRole('img')).toBeVisible();
  });
  const expected = { platform: 'android', options, id: 'emulator-5556' };
  expect(native.invoke).toHaveBeenLastCalledWith('workspace_simulator_frame_bin', expected);
  view.unmount();
  fixture.devices = [
    { ...pixel, id: 'emulator-5556' },
    { ...avd, id: 'emulator-5560', state: 'booted' },
  ];
  const next = render(WorkspaceSimulator, props);
  await next.findByRole('img');
  expect(native.invoke).toHaveBeenLastCalledWith('workspace_simulator_frame_bin', {
    ...expected,
    id: 'emulator-5560',
  });
});

it('discards changed paths on cancel and can recover from corrupt settings', async () => {
  simulate([pixel]);
  localStorage.setItem('koryphaios-simulator-android', 'invalid json');
  const view = render(WorkspaceSimulator, props);
  await view.findByRole('img');
  await fireEvent.click(view.getByLabelText('Simulator settings'));
  await fireEvent.input(view.getByLabelText('Android SDK folder'), {
    target: { value: '/Other SDK' },
  });
  await fireEvent.click(view.getByText('Cancel'));
  await view.findByRole('img');
  expect(native.invoke).toHaveBeenLastCalledWith('workspace_simulator_frame_bin', {
    platform: 'android',
    id: pixel.id,
  });
});

it('never displays a delayed frame from a previously selected device', async () => {
  const second = { ...pixel, name: 'Small tablet', avdName:'Small_tablet', id: 'emulator-5560' };
  simulate([pixel, second]);
  let finish!: (value: string) => void;
  const late = new Promise<string>((resolve) => {
    finish = resolve;
  });
  native.invoke.mockResolvedValueOnce([pixel, second]).mockReturnValueOnce(late);
  const view = render(WorkspaceSimulator, props);
  await waitFor(() => expect(native.invoke).toHaveBeenCalledTimes(2));
  await fireEvent.click(view.getByRole('combobox', { name: 'Simulator device' }));
  await fireEvent.click(await view.findByRole('option', { name: /Small tablet/ }));
  expect(native.invoke).toHaveBeenCalledTimes(2);
  finish('stale');
  expect(await view.findByRole('img')).toHaveAttribute('src', 'data:image/png;base64,iVBORw0KGgo=');
  expect(native.invoke).toHaveBeenLastCalledWith('workspace_simulator_frame_bin', {
    platform: 'android',
    id: second.id,
  });
});

it('migrates the old iOS setup without copying paths to Android and restores automatic discovery', async () => {
  simulate([iphone]);
  const settings = {
    toolPath: '/Apps/Beta.app',
    deviceSetPath: '/Tools/Next',
    deviceId: iphone.id,
    deviceName: iphone.name,
  };
  localStorage.setItem(simulatorKey('ios'), JSON.stringify(settings));
  const view = render(WorkspaceSimulator, { ...props, platform: 'ios' });
  await view.findByText('Test phone is shut down');
  expect(native.invoke).toHaveBeenLastCalledWith('list_workspace_simulators', {
    platform: 'ios',
    options: { toolPath: settings.toolPath, deviceSetPath: settings.deviceSetPath },
  });
  expect(readSimulatorPreferences('ios').profiles[1]).toMatchObject({
    ...settings,
    name: 'My setup',
  });
  expect(readSimulatorPreferences('android').profiles).toHaveLength(1);
  const picker = view.getByRole('combobox', { name: 'Simulator profile' });
  expect(picker).toHaveTextContent('My setup');
  await fireEvent.click(picker);
  await fireEvent.click(await view.findByRole('option', { name: /Automatic/ }));
  await view.findByText('Test phone is shut down');
  expect(native.invoke).toHaveBeenLastCalledWith('list_workspace_simulators', {
    platform: 'ios',
    options: { refresh: true },
  });
  expect(readSimulatorPreferences('ios').activeId).toBe('automatic');
});

it('creates, switches and renames a profile with its own SDK and preferred device', async () => {
  const tablet = { ...pixel, id: 'emulator-5560', name: 'Tablet', avdName:'Tablet' };
  simulate([pixel, tablet]);
  const view = render(WorkspaceSimulator, props);
  await view.findByRole('img');
  await fireEvent.click(view.getByLabelText('Simulator settings'));
  await fireEvent.click(view.getByRole('button', { name: 'New profile' }));
  const field = view.getByLabelText('Profile name');
  await waitFor(() => expect(field).toHaveFocus());
  expect(view.getByText('Apply')).toBeDisabled();
  await fireEvent.input(field, { target: { value: ' Automatic ' } });
  expect(view.getByText('Apply')).toBeDisabled();
  await fireEvent.input(field, { target: { value: 'Tablet QA' } });
  await fireEvent.input(view.getByLabelText('Android SDK folder'), {
    target: { value: '/SDK preview' },
  });
  await fireEvent.click(view.getByLabelText('Find devices'));
  const devices = view.getByRole('combobox', { name: 'Preferred device' });
  await waitFor(() => expect(devices).toBeEnabled());
  await fireEvent.click(devices);
  await fireEvent.click(await view.findByRole('option', { name: /Tablet/ }));
  await fireEvent.click(view.getByText('Apply'));
  await view.findByRole('img');
  expect(native.invoke).toHaveBeenLastCalledWith('workspace_simulator_frame_bin', {
    platform: 'android',
    options: { toolPath: '/SDK preview' },
    id: tablet.id,
  });
  const id = readSimulatorPreferences('android').activeId;
  expect(id).not.toBe('automatic');
  await fireEvent.click(view.getByLabelText('Simulator settings'));
  await fireEvent.input(view.getByLabelText('Profile name'), { target: { value: 'Tablet lab' } });
  await fireEvent.click(view.getByText('Apply'));
  await view.findByRole('img');
  expect(readSimulatorPreferences('android').profiles).toHaveLength(2);
  expect(readSimulatorPreferences('android').profiles[1]).toMatchObject({
    id,
    name: 'Tablet lab',
    deviceId: tablet.id,
    toolPath: '/SDK preview',
  });
  const picker = view.getByRole('combobox', { name: 'Simulator profile' });
  await fireEvent.click(picker);
  await fireEvent.click(await view.findByRole('option', { name: /Automatic/ }));
  await view.findByRole('img');
  expect(native.invoke).toHaveBeenLastCalledWith('workspace_simulator_frame_bin', {
    platform: 'android',
    id: pixel.id,
  });
  await fireEvent.click(picker);
  await fireEvent.click(await view.findByRole('option', { name: /Tablet lab/ }));
  await view.findByRole('img');
  expect(native.invoke).toHaveBeenLastCalledWith('workspace_simulator_frame_bin', {
    platform: 'android',
    options: { toolPath: '/SDK preview' },
    id: tablet.id,
  });
});

it('confirms local deletion, never deletes a device and falls back to Automatic', async () => {
  simulate([iphone]);
  localStorage.setItem(simulatorKey('ios'), JSON.stringify({ toolPath: '/Apps/Preview.app' }));
  const view = render(WorkspaceSimulator, { ...props, platform: 'ios' });
  await view.findByText('Test phone is shut down');
  await fireEvent.click(view.getByLabelText('Simulator settings'));
  await fireEvent.click(view.getByLabelText('Delete profile'));
  const dialog = await view.findByRole('alertdialog');
  await fireEvent.click(within(dialog).getByText('Cancel'));
  expect(readSimulatorPreferences('ios').profiles).toHaveLength(2);
  await fireEvent.click(view.getByLabelText('Delete profile'));
  await fireEvent.click(within(await view.findByRole('alertdialog')).getByText('Delete profile'));
  await view.findByText('Test phone is shut down');
  expect(readSimulatorPreferences('ios')).toMatchObject({
    activeId: 'automatic',
    profiles: [{ name: 'Automatic' }],
  });
  expect(
    native.invoke.mock.calls.every(([name]) => name.startsWith('list_workspace_simulator')),
  ).toBe(true);
});

it('keeps valid profiles and recovers the automatic selection if the saved id disappears', () => {
  const profile = { id: 'qa', name: 'QA', toolPath: '/SDK' };
  localStorage.setItem(
    simulatorKey('android'),
    JSON.stringify({
      activeId: 'gone',
      profiles: [null, profile, { ...profile, name: 'Duplicate' }, { id: 'other', name: 'qa' }],
    }),
  );
  const saved = readSimulatorPreferences('android');
  expect(saved.activeId).toBe('automatic');
  expect(saved.profiles).toHaveLength(2);
  expect(saved.profiles[1]).toMatchObject(profile);
});

it('selects a named profile by keyboard and never previews a different running device if the preferred one is missing', async () => {
  simulate([pixel]);
  localStorage.setItem(
    simulatorKey('android'),
    JSON.stringify({
      activeId: 'automatic',
      profiles: [
        { id: 'tablet', name: 'Tablet QA', deviceId: 'emulator-5554', deviceName: 'My tablet' },
      ],
    }),
  );
  const view = render(WorkspaceSimulator, props);
  await view.findByRole('img');
  const picker = view.getByRole('combobox', { name: 'Simulator profile' });
  await fireEvent.keyDown(picker, { key: 'End' });
  await fireEvent.keyDown(picker, { key: 'Enter' });
  expect(await view.findByText('Preferred device unavailable')).toBeVisible();
  expect(view.queryByRole('img')).toBeNull();
  expect(
    native.invoke.mock.calls.filter(([cmd]) => cmd === 'workspace_simulator_frame_bin'),
  ).toHaveLength(1);
  expect(readSimulatorPreferences('android').activeId).toBe('tablet');
  await fireEvent.click(view.getByLabelText('Simulator settings'));
  expect(view.getByRole('combobox', { name: 'Preferred device' })).toHaveTextContent('My tablet');
  await fireEvent.click(view.getByText('Cancel'));
  await view.findByText('Preferred device unavailable');
  await fireEvent.click(view.getByRole('combobox', { name: 'Simulator device' }));
  await fireEvent.click(await view.findByRole('option', { name: /Pixel 8/ }));
  await view.findByRole('img');
  expect(readSimulatorPreferences('android').profiles[1].deviceName).toBe('Pixel 8');
});

it('checks only the selected simulator toolchain and displays detected versions', async () => {
  simulate([iphone]);
  const original = native.invoke.getMockImplementation()!;
  native.invoke.mockImplementation(async (name, args) =>
    name === 'check_workspace_simulator_toolchain'
      ? {
          location: '/Apps/Xcode Beta.app/Contents/Developer',
          version: 'Xcode 27.0',
          sdkVersion: '27.0',
        }
      : original(name, args),
  );
  const view = render(WorkspaceSimulator, { ...props, platform: 'ios' });
  await view.findByText('Test phone is shut down');
  await fireEvent.click(view.getByLabelText('Simulator settings'));
  await fireEvent.input(view.getByLabelText('Xcode app or Developer directory'), {
    target: { value: '/Apps/Xcode Beta.app' },
  });
  await fireEvent.click(view.getByRole('button', { name: 'Check toolchain' }));
  expect(await view.findByText('Xcode 27.0 · iOS Simulator SDK 27.0')).toBeTruthy();
  expect(native.invoke).toHaveBeenCalledWith('check_workspace_simulator_toolchain', {
    platform: 'ios',
    options: { refresh: true, toolPath: '/Apps/Xcode Beta.app', deviceSetPath: undefined },
  });
  expect(native.invoke.mock.calls.some(([name]) => name === 'boot_workspace_simulator')).toBe(
    false,
  );
  expect(readSimulatorPreferences('ios').activeId).toBe('automatic');
});

it('does not show an obsolete check after the configured Android SDK changes', async () => {
  simulate([]);
  const original = native.invoke.getMockImplementation()!;
  let complete!: (value: { location: string; version: string; emulatorPresent: boolean }) => void;
  native.invoke.mockImplementation(async (name, args) =>
    name === 'check_workspace_simulator_toolchain'
      ? new Promise((resolve) => (complete = resolve))
      : original(name, args),
  );
  const view = render(WorkspaceSimulator, props);
  await view.findByText('No available emulators');
  await fireEvent.click(view.getByLabelText('Simulator settings'));
  const sdk = view.getByLabelText('Android SDK folder');
  await fireEvent.input(sdk, { target: { value: '/custom/old' } });
  await fireEvent.click(view.getByRole('button', { name: 'Check toolchain' }));
  await fireEvent.input(sdk, { target: { value: '/custom/new' } });
  complete({
    location: '/custom/old/platform-tools/adb',
    version: 'Version 37.0.1',
    emulatorPresent: false,
  });
  await waitFor(() => expect(view.getByRole('button', { name: 'Check toolchain' })).toBeEnabled());
  expect(view.queryByText(/Version 37\.0\.1/)).toBeNull();
});


it('uses verified unique AVD names rather than reassigned serials or display labels',()=>{
  const known={id:'emulator-5554',name:'Pixel',avdName:'Tablet_QA',state:'booted' as const};
  const reused={id:'emulator-5554',name:'Tablet_QA',avdName:'Different',state:'booted' as const};
  const moved={...known,id:'emulator-5558'};
  const pref={deviceId:known.id,deviceAvdName:'Tablet_QA'};
  expect(matchSimulatorPreference('android',[reused],pref)).toBeUndefined();
  expect(matchSimulatorPreference('android',[reused,moved],pref)).toEqual(moved);
  expect(matchSimulatorPreference('android',[moved,{...moved,id:'emulator-5560'}],pref)).toBeUndefined();
  expect(matchSimulatorPreference('android',[known],{deviceId:known.id})).toBeUndefined();
  expect(matchSimulatorPreference('android',[moved],{deviceId:'avd:Tablet_QA'})).toEqual(moved);
  expect(matchSimulatorPreference('ios',[known],{deviceId:known.id})).toEqual(known);
});

it('never previews a sole unrelated emulator after a different AVD was requested',async()=>{
  const requested={id:'avd:Tablet_QA',name:'Tablet_QA',avdName:'Tablet_QA',state:'shutdown'};
  const fixture=simulate([requested]);
  const view=render(WorkspaceSimulator,props);
  await view.findByText('Tablet_QA is shut down');
  await fireEvent.click(view.getByText('Start emulator'));
  await waitFor(()=>expect(native.interval.mock.calls.at(-1)?.[1]).toBe(1250));
  fixture.devices=[pixel];
  const poll=native.interval.mock.calls.at(-1)![0];
  await poll();
  expect(view.queryByRole('img')).toBeNull();
  expect(native.invoke.mock.calls.filter(([cmd])=>cmd==='workspace_simulator_frame_bin')).toHaveLength(0);
  vi.spyOn(Date,'now').mockReturnValue(Date.now()+120000);
  await poll();
  await view.findByText('Preferred device unavailable');
  expect(native.invoke.mock.calls.filter(([cmd])=>cmd==='workspace_simulator_frame_bin')).toHaveLength(0);
  expect(readSimulatorPreferences('android').profiles[0].deviceAvdName).toBe('Tablet_QA');
});

it('Automatic is first-running only without an explicit preference; missing remembered AVD is not substituted',async()=>{
  simulate([pixel]);
  localStorage.setItem(simulatorKey('android'),JSON.stringify({
    activeId:'automatic',profiles:[{id:'automatic',name:'Automatic',
      deviceId:'emulator-5554',deviceName:'Previous tablet',deviceAvdName:'Previous_Tablet'}],
  }));
  const view=render(WorkspaceSimulator,props);
  await view.findByText('Preferred device unavailable');
  expect(native.invoke.mock.calls.filter(([cmd])=>cmd==='workspace_simulator_frame_bin')).toHaveLength(0);
  await fireEvent.click(view.getByRole('combobox',{name:'Simulator device'}));
  await fireEvent.click(await view.findByRole('option',{name:/Pixel 8/}));
  await view.findByRole('img');
  expect(readSimulatorPreferences('android').profiles[0].deviceAvdName).toBe('Pixel_8');
});

it('labels found SDK executable without a verified version differently from a verified emulator version',async()=>{
  simulate([]);
  const original=native.invoke.getMockImplementation()!;
  let confirmed=false;
  native.invoke.mockImplementation(async(name,args)=>name==='check_workspace_simulator_toolchain'
    ? {location:'/synthetic/sdk',version:'Version 37.0.1',emulatorPresent:true,
       ...(confirmed?{emulatorVersion:'Android emulator version 36.4.9.0 (fixture)'}:{})}
    : original(name,args));
  const view=render(WorkspaceSimulator,props);
  await view.findByText('No available emulators');
  await fireEvent.click(view.getByLabelText('Simulator settings'));
  await fireEvent.click(view.getByRole('button',{name:'Check toolchain'}));
  await view.findByText(/Emulator executable found; version unverified/);
  confirmed=true;
  await fireEvent.click(view.getByRole('button',{name:'Check toolchain'}));
  await view.findByText(/Android emulator version 36\.4\.9\.0/);
  expect(native.invoke.mock.calls.filter(([cmd])=>cmd==='boot_workspace_simulator')).toHaveLength(0);
});

it('never presents stale create options for another SDK, including going away and back',async()=>{
  simulate([]);
  const original=native.invoke.getMockImplementation()!;
  const pending:Array<{path:string;resolve:(value:unknown)=>void}>=[];
  native.invoke.mockImplementation(async(name,args)=>{
    if(name==='list_workspace_simulator_create_options'){
      const options=(args as {options?:{toolPath?:string}}|undefined)?.options;
      if(options?.toolPath)return new Promise(resolve=>pending.push({path:options.toolPath!,resolve}));
    }
    return original(name,args);
  });
  const view=render(WorkspaceSimulator,props);
  await view.findByText('No available emulators');
  await fireEvent.click(view.getByLabelText('Simulator settings'));
  const sdk=view.getByLabelText('Android SDK folder');
  await fireEvent.input(sdk,{target:{value:'/sdk/A'}});
  await waitFor(()=>expect(pending).toHaveLength(1));
  await fireEvent.input(sdk,{target:{value:'/sdk/B'}});
  await waitFor(()=>expect(pending).toHaveLength(2));
  await fireEvent.input(sdk,{target:{value:'/sdk/A'}});
  await waitFor(()=>expect(pending).toHaveLength(3));
  const options=(name:string)=>({deviceTypes:[{id:name,name}],runtimes:[{id:'runtime',name:'Fixture runtime'}]});
  pending[0].resolve(options('STALE model'));
  pending[1].resolve(options('Other model'));
  pending[2].resolve(options('Current model'));
  expect(await view.findByRole('combobox',{name:'Device model'})).toHaveTextContent('Current model');
  expect(view.queryByText('STALE model')).toBeNull();
  expect(view.queryByText('Other model')).toBeNull();
});


it('a created device in an unapplied draft SDK never populates the active profile or late unmounted callback',async()=>{
  simulate([]);
  const original=native.invoke.getMockImplementation()!;
  let resolveCreate!:(value:unknown)=>void;
  native.invoke.mockImplementation(async(name,args)=>name==='create_workspace_simulator'
    ? new Promise(resolve=>{resolveCreate=resolve;}) : original(name,args));
  const ondevicecreated=vi.fn();
  const onapply=vi.fn();
  const view=render(SimulatorSettings,{
    platform:'android', active:true, prefs:defaultPreferences(), devices:[],
    ondevicecreated,onapply,oncancel:vi.fn(),
  });
  await view.findByRole('combobox',{name:'Device model'});
  await fireEvent.input(view.getByLabelText('Android SDK folder'),{target:{value:'/draft-sdk'}});
  await view.findByRole('combobox',{name:'Device model'});
  await fireEvent.input(view.getByLabelText('New device name'),{target:{value:'Synthetic Tablet'}});
  await fireEvent.click(view.getByRole('button',{name:'Create device'}));
  expect(native.invoke).toHaveBeenCalledWith('create_workspace_simulator',expect.objectContaining({
    platform:'android',name:'Synthetic Tablet',options:{toolPath:'/draft-sdk',deviceSetPath:undefined},
  }));
  resolveCreate({id:'avd:Synthetic_Tablet',name:'Synthetic_Tablet',avdName:'Synthetic_Tablet',state:'shutdown'});
  await view.findByText('Created Synthetic_Tablet.');
  expect(ondevicecreated).not.toHaveBeenCalled();
  expect(onapply).not.toHaveBeenCalled();
  await fireEvent.input(view.getByLabelText('Android SDK folder'),{target:{value:''}});
  await view.findByRole('combobox',{name:'Device model'});
  await fireEvent.input(view.getByLabelText('New device name'),{target:{value:'Late'}});
  await fireEvent.click(view.getByRole('button',{name:'Create device'}));
  view.unmount();
  resolveCreate({id:'avd:Late',name:'Late',avdName:'Late',state:'shutdown'});
  await Promise.resolve();
  await Promise.resolve();
  expect(ondevicecreated).not.toHaveBeenCalled();
  expect(onapply).not.toHaveBeenCalled();
});
