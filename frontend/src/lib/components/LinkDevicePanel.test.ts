import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { tick } from 'svelte';

const mocks = vi.hoisted(() => ({
  load: vi.fn(async () => {}),
  invite: vi.fn(),
  stopInvite: vi.fn(async () => {}),
  configureRelay: vi.fn(async () => {}),
  rename: vi.fn(async () => {}),
  configureAccountWideDeviceAccess: vi.fn(async () => {}),
  pair: vi.fn(),
  copyText: vi.fn(async () => {}),
  toDataURL: vi.fn(async () => 'data:image/png;base64,cXI='),
  replaceStatus: (_next: unknown) => {},
  status: {
    local: { id: 'desktop', name: 'My Mac', os: 'macOS' },
    osName: 'My Mac',
    relayUrl: 'https://relay.example.com',
    accountWideDeviceAccess: true,
    connected: true,
    error: null,
    peers: [],
    requests: [],
  },
}));
vi.mock('$lib/stores/devices.svelte', async () => {
  // Real Svelte reactive replacement semantics, not just a static object mock.
  const { writable, fromStore } = await import('svelte/store');
  const cell = writable(mocks.status);
  const reactive = fromStore(cell);
  mocks.replaceStatus = (next: unknown) => {
    mocks.status = next as typeof mocks.status;
    cell.set(mocks.status);
  };
  return { deviceStore: { ...mocks, get status() { return reactive.current; } } };
});
vi.mock('$lib/utils/clipboard', () => ({ copyText: mocks.copyText }));
vi.mock('qrcode', () => ({ toDataURL: mocks.toDataURL }));
import LinkDevicePanel from './LinkDevicePanel.svelte';
import { createDevicePairingLink } from '@koryphaios/shared/src/device-pairing-link';

const appPairingLink = createDevicePairingLink({
  relayUrl: 'https://relay.example.com',
  code: 'ABCDE-FGHJK-LMNPQ-RSTUV',
  hostId: 'a'.repeat(64),
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.load.mockImplementation(async () => {});
  mocks.status.relayUrl = 'https://relay.example.com';
  mocks.status.connected = true;
  mocks.status.local.id = 'desktop';
  mocks.status.local.name = 'My Mac';
  mocks.replaceStatus(mocks.status);
  mocks.invite.mockResolvedValue({
    code: 'ABCDE-FGHJK-LMNPQ-RSTUV',
    qrUrl: appPairingLink,
    expiresAt: Date.now() + 600_000,
  });
});
afterEach(cleanup);

test('desktop opens by default; mobile pairing is disabled and cannot generate an invitation', async () => {
  render(LinkDevicePanel);
  expect(screen.getByRole('tab', { name: 'Another desktop' })).toHaveAttribute('aria-selected', 'true');
  const mobile = screen.getByRole('tab', { name: /Phone or tablet/ });
  expect(mobile).toBeDisabled();
  expect(mobile).toHaveTextContent('Coming soon');
  await fireEvent.click(mobile);
  expect(mocks.invite).not.toHaveBeenCalled();
  expect(mocks.toDataURL).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: /QR code/ })).toBeNull();
  await fireEvent.click(screen.getByRole('button', { name: 'Create pairing code' }));
  await screen.findByText('ABCDE-FGHJK-LMNPQ-RSTUV');
  expect(mocks.invite).toHaveBeenCalledOnce();
  expect(mocks.toDataURL).not.toHaveBeenCalled();
  await fireEvent.click(screen.getByRole('button', { name: 'Cancel pairing' }));
  await waitFor(() => expect(mocks.stopInvite).toHaveBeenCalledOnce());
  await screen.findByRole('button', { name: 'Create pairing code' });
});

test('copies invite and verification numbers with visible confirmation without approving a link', async () => {
  mocks.pair.mockResolvedValue({ identity: { id: 'vps', name: 'VPS' }, check: '042 846' });
  render(LinkDevicePanel);
  await fireEvent.click(screen.getByRole('button', { name: 'Create pairing code' }));
  await fireEvent.click(await screen.findByRole('button', { name: 'Copy pairing code' }));
  expect(mocks.copyText).toHaveBeenCalledWith('ABCDE-FGHJK-LMNPQ-RSTUV');
  await screen.findByRole('button', { name: 'Copied' });
  await fireEvent.input(screen.getByRole('textbox', { name: 'Device pairing code' }), {
    target: { value: 'ABCDE-FGHJK-LMNPQ-RSTUV' },
  });
  await fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await fireEvent.click(await screen.findByRole('button', { name: 'Copy numbers' }));
  expect(mocks.copyText).toHaveBeenLastCalledWith('042 846');
  expect(screen.getByText(/Confirm that VPS shows these same numbers/)).toBeVisible();
});

test('loopback relay warns that remote desktops need the same reachable HTTPS relay', async () => {
  mocks.status.relayUrl = 'http://127.0.0.1:18080';
  render(LinkDevicePanel);
  expect(screen.getByText(/A localhost relay only connects on this computer/)).toBeVisible();
  await fireEvent.input(screen.getByRole('textbox', { name: 'Device relay URL' }), {
    target: { value: 'https://relay.example.com' },
  });
  await fireEvent.click(screen.getByRole('button', { name: 'Connect relay' }));
  await waitFor(() => expect(mocks.configureRelay).toHaveBeenCalledWith('https://relay.example.com'));
  expect(mocks.toDataURL).not.toHaveBeenCalled();
});


test('a deferred first status load never overwrites edited name or relay drafts', async () => {
  let finish: () => void = () => {};
  mocks.load.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  mocks.status.relayUrl = 'http://127.0.0.1:18080';
  render(LinkDevicePanel);
  const name = screen.getByRole('textbox', { name: 'Desktop name' });
  const relay = screen.getByRole('textbox', { name: 'Device relay URL' });
  await fireEvent.input(name, { target: { value: 'My edited desktop' } });
  await fireEvent.input(relay, { target: { value: 'https://new-relay.example.com' } });
  finish();
  await waitFor(() => expect(name).toHaveValue('My edited desktop'));
  expect(relay).toHaveValue('https://new-relay.example.com');
  await fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));
  await waitFor(() => expect(mocks.rename).toHaveBeenCalledWith('My edited desktop'));
  await fireEvent.click(screen.getByRole('button', { name: 'Connect relay' }));
  await waitFor(() => expect(mocks.configureRelay).toHaveBeenCalledWith('https://new-relay.example.com'));
});

test('untouched initial fields load from the current device and stale owner completion is ignored', async () => {
  mocks.status.relayUrl = 'http://127.0.0.1:18080';
  const first = render(LinkDevicePanel);
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Desktop name' })).toHaveValue('My Mac'));
  expect(screen.getByRole('textbox', { name: 'Device relay URL' })).toHaveValue('http://127.0.0.1:18080');
  first.unmount();
  let finish: () => void = () => {};
  mocks.load.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  const second = render(LinkDevicePanel);
  const name = screen.getByRole('textbox', { name: 'Desktop name' });
  // The fake store changes owner while the first load is awaiting. Its plain
  // status object intentionally does not fire an additional reactive refresh.
  mocks.status.local.id = 'new-desktop';
  mocks.status.local.name = 'Replacement desktop';
  finish();
  await Promise.resolve();
  expect(name).toHaveValue('');
  second.unmount();
});

test('a disconnected relay cannot create or submit a new device code', async () => {
  mocks.status.connected = false;
  render(LinkDevicePanel);
  const create = screen.getByRole('button', { name: 'Create pairing code' });
  expect(create).toBeDisabled();
  await fireEvent.input(screen.getByRole('textbox', { name: 'Device pairing code' }), {
    target: { value: 'ABCDE-FGHJK-LMNPQ-RSTUV' },
  });
  expect(screen.getByRole('button', { name: /^Connect$/ })).toBeDisabled();
  expect(mocks.invite).not.toHaveBeenCalled();
  expect(mocks.pair).not.toHaveBeenCalled();
});

test('activated-device access is visible and defaults on independently of agent grants', async () => {
  render(LinkDevicePanel);
  const access = screen.getByRole('switch', { name: 'Access all activated devices' });
  expect(access).toHaveAttribute('aria-checked', 'true');
  await fireEvent.click(access);
  await waitFor(() => expect(mocks.configureAccountWideDeviceAccess).toHaveBeenCalledWith(false));
});


test('reactive same-owner status replacements do not restart polling or overwrite drafts', async () => {
  vi.useFakeTimers();
  try {
    let maxLoads = 0;
    mocks.load.mockImplementation(async () => {
      // Prevent an old implementation from spinning without bound in a red test.
      if (++maxLoads <= 6) mocks.replaceStatus({ ...mocks.status, local: { ...mocks.status.local } });
    });
    const view = render(LinkDevicePanel);
    await tick();
    await tick();
    expect(mocks.load).toHaveBeenCalledTimes(1);
    const name = screen.getByRole('textbox', { name: 'Desktop name' });
    await fireEvent.input(name, { target: { value: 'Kept draft' } });
    mocks.replaceStatus({ ...mocks.status, local: { ...mocks.status.local, name: 'Server update' } });
    await tick();
    expect(name).toHaveValue('Kept draft');
    expect(mocks.load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(mocks.load).toHaveBeenCalledTimes(2);
    mocks.replaceStatus({ ...mocks.status, local: { ...mocks.status.local, id: 'other', name: 'Other desktop' } });
    await tick();
    await tick();
    expect(name).toHaveValue('Other desktop');
    expect(mocks.load).toHaveBeenCalledTimes(3);
    view.unmount();
    await vi.advanceTimersByTimeAsync(6000);
    expect(mocks.load).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

test.each(['invite', 'pair'] as const)('delayed %s completion cannot restore an old-owner code after identity replacement', async (kind) => {
  let finish: (value: any) => void = () => {};
  mocks[kind].mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(LinkDevicePanel);
  if (kind === 'invite') {
    await fireEvent.click(screen.getByRole('button', { name: 'Create pairing code' }));
  } else {
    await fireEvent.input(screen.getByRole('textbox', { name: 'Device pairing code' }), {
      target: { value: 'ABCDE-FGHJK-LMNPQ-RSTUV' },
    });
    await fireEvent.click(screen.getByRole('button', { name: /^Connect$/ }));
  }
  expect(mocks[kind]).toHaveBeenCalledOnce();
  mocks.replaceStatus({ ...mocks.status, local: { ...mocks.status.local, id: 'new-owner', name: 'New owner' } });
  await tick();
  await tick();
  finish(kind === 'invite'
    ? { code: 'OLDXX-OLDXX-OLDXX-OLDXX', expiresAt: Date.now() + 600000 }
    : { identity: { id: 'old-peer', name: 'Old peer' }, check: '111 222' });
  await tick();
  await tick();
  expect(screen.queryByText('OLDXX-OLDXX-OLDXX-OLDXX')).toBeNull();
  expect(screen.queryByText('111 222')).toBeNull();
  expect(screen.getByRole('button', { name: 'Create pairing code' })).toBeEnabled();
  expect(screen.getByRole('textbox', { name: 'Desktop name' })).toHaveValue('New owner');
});
