import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import UpdateDialog from './UpdateDialog.svelte';

const state = vi.hoisted(() => ({
  dialogOpen: true,
  updateAvailable: true,
  updateInfo: { version: '0.6.0', pubDate: null },
  checking: false,
  installing: false,
  error: null,
  downloadProgress: 0,
  getCleanNotes: () => '',
  installUpdateAndRestart: vi.fn(),
  closeDialog: vi.fn(),
  dismissUpdate: vi.fn(),
  resetInstallState: vi.fn(),
  checkForUpdates: vi.fn(),
  openChangelog: vi.fn(),
}));
vi.mock('$lib/stores/updater.svelte', () => ({ updater: state }));

beforeEach(() => {
  vi.clearAllMocks();
  state.checking = false;
  state.installing = false;
});
afterEach(cleanup);

test('Escape and backdrop cannot dismiss an in-progress install, but Later still works afterwards', async () => {
  let complete!: (value: boolean) => void;
  const pending = new Promise<boolean>((resolve) => {
    complete = resolve;
  });
  state.installUpdateAndRestart.mockReturnValue(pending);
  const { container } = render(UpdateDialog);
  const overlay = container.querySelector('.dialog-overlay')!;
  expect(overlay).toBeInTheDocument();

  await fireEvent.click(screen.getByRole('button', { name: 'Install & Restart' }));
  try {
    expect(state.installUpdateAndRestart).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Later' })).toBeDisabled();
    await fireEvent.keyDown(window, { key: 'Escape' });
    await fireEvent.mouseDown(overlay);
    expect(state.closeDialog).not.toHaveBeenCalled();
    expect(state.dismissUpdate).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  } finally {
    complete(true);
    await pending;
  }
  await waitFor(() => expect(screen.getByRole('button', { name: 'Later' })).toBeEnabled());
  await fireEvent.keyDown(window, { key: 'Escape' });
  expect(state.closeDialog).toHaveBeenCalledTimes(1);
  expect(state.dismissUpdate).toHaveBeenCalledTimes(1);
});

test('an already running store-owned install blocks dismissal and another install', async () => {
  state.installing = true;
  const { container } = render(UpdateDialog);
  expect(screen.getByRole('button', { name: 'Later' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Installing…' })).toBeDisabled();
  await fireEvent.keyDown(window, { key: 'Escape' });
  await fireEvent.mouseDown(container.querySelector('.dialog-overlay')!);
  expect(state.closeDialog).not.toHaveBeenCalled();
  expect(state.dismissUpdate).not.toHaveBeenCalled();
  expect(state.installUpdateAndRestart).not.toHaveBeenCalled();
});

test('a pending check disables install before the offer settles', async () => {
  state.checking = true;
  render(UpdateDialog);
  const install = screen.getByRole('button', { name: 'Install & Restart' });
  expect(install).toBeDisabled();
  await fireEvent.click(install);
  expect(state.installUpdateAndRestart).not.toHaveBeenCalled();
});
