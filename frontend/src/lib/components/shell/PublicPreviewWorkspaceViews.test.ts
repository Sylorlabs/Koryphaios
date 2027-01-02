import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';
import PublicPreviewWorkspaceViews from './PublicPreviewWorkspaceViews.svelte';
import type { ViewKind, WorkspaceTab, WorkspaceTabs } from './workspace-tabs.svelte';
import {
  applyPreviewChartArtifacts,
  applyPreviewExportArtifacts,
  resetPreviewScenario,
} from '$lib/demo-api';
import { notesStore } from '$lib/stores/notes.svelte';

const fixtures = vi.hoisted(() => ({
  invoke: vi.fn(async () => {
    throw new Error('Native invocation in sample view');
  }),
}));

vi.mock('$lib/demo-flags', async (importOriginal) => {
  const actual = await importOriginal<typeof import('$lib/demo-flags')>();
  return {
    ...actual,
    isPublicPreview: true,
    isPublicPreviewBuild: true,
    isDemoMode: true,
    isFullDemo: false,
    isGuidedDemo: false,
    demoVariant: 'preview',
  };
});
vi.mock('$lib/demo.svelte', () => ({
  isPublicPreview: true,
  isDemoMode: true,
  isFullDemo: false,
  isGuidedDemo: false,
  demoVariant: 'preview',
}));
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tauri-apps/api/core')>()),
  invoke: fixtures.invoke,
}));

function sampleTabs(ownerId: string, selected?: WorkspaceTab): WorkspaceTabs {
  return { ownerId, tabs: selected ? [selected] : [], selected } as unknown as WorkspaceTabs;
}

function mount(
  kind: ViewKind,
  sessionId = 'pv-chart',
  projectPath = '/demo/Northstar',
  extra: Partial<WorkspaceTab> = {},
  ownerId = sessionId,
) {
  const tab = { id: 'view-1', kind, title: kind, ...extra };
  return render(PublicPreviewWorkspaceViews, {
    props: {
      tabs: sampleTabs(ownerId, tab),
      sessionId,
      projectPath,
      plan: '',
      busy: false,
    },
  });
}

beforeEach(() => {
  // The actual demo Notes store seeds only fictional data, and project
  // transition clears its in-memory collection before every test.
  notesStore.beginProjectTransition();
});

afterEach(() => {
  vi.restoreAllMocks();
  fixtures.invoke.mockClear();
  resetPreviewScenario('pv-chart');
  resetPreviewScenario('pv-plan');
});

it('answers only explicit scripted side questions and never invokes a provider or native action', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network in preview'));
  mount('chat');
  await fireEvent.click(await screen.findByRole('button', { name: 'What is the chart for?' }));
  const log = screen.getByRole('log', { name: 'Sample side chat messages' });
  expect(log).toHaveTextContent('weekly signups by local date');
  await fireEvent.input(screen.getByLabelText('Example side chat question'), {
    target: { value: 'UNRECOGNIZED_INPUT' },
  });
  await fireEvent.click(screen.getByRole('button', { name: 'Send example question' }));
  expect(
    await screen.findByText('This sample answers the displayed questions only.'),
  ).toBeInTheDocument();
  expect(log).not.toHaveTextContent('UNRECOGNIZED_INPUT');
  expect(network).not.toHaveBeenCalled();
  expect(fixtures.invoke).not.toHaveBeenCalled();
});

it('simulates only whitelisted terminal commands and never echoes unknown input', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network in preview'));
  mount('terminal');
  const input = await screen.findByLabelText('Sample terminal command');
  await fireEvent.input(input, { target: { value: 'pwd' } });
  await fireEvent.click(screen.getByRole('button', { name: 'Run sample' }));
  const log = screen.getByRole('log', { name: 'Sample terminal output' });
  expect(log).toHaveTextContent('/demo/Northstar');
  await fireEvent.input(input, { target: { value: 'UNSUPPORTED_COMMAND' } });
  await fireEvent.click(screen.getByRole('button', { name: 'Run sample' }));
  expect(log).toHaveTextContent('Command not available in the sample.');
  expect(log).not.toHaveTextContent('UNSUPPORTED_COMMAND');
  expect(network).not.toHaveBeenCalled();
  expect(fixtures.invoke).not.toHaveBeenCalled();
});

it('reads and saves only the exact fictional project note through its in-memory store', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network in preview'));
  await notesStore.fetchNotes();
  const unrelated = await notesStore.createNote({
    title: 'UNRELATED_NOTE',
    content: 'UNRELATED_BODY',
  });
  expect(unrelated).not.toBeNull();
  expect(notesStore.notes.some((note) => note.id === unrelated?.id)).toBe(true);
  const fetchNotes = vi.spyOn(notesStore, 'fetchNotes');
  const updateNote = vi.spyOn(notesStore, 'updateNote');
  mount('notes');
  await fireEvent.click(await screen.findByRole('button', { name: 'Edit note' }));
  expect(screen.queryByText('UNRELATED_NOTE')).toBeNull();
  expect(screen.queryByText('UNRELATED_BODY')).toBeNull();
  await fireEvent.input(screen.getByLabelText('Edit sample note'), {
    target: { value: '# Sample edit' },
  });
  await fireEvent.click(screen.getByRole('button', { name: 'Save note' }));
  expect(await screen.findByText('Saved in this preview only.')).toBeInTheDocument();
  expect(fetchNotes).toHaveBeenCalled();
  expect(updateNote).toHaveBeenCalledTimes(1);
  expect(updateNote).toHaveBeenCalledWith('n1', { content: '# Sample edit', expectedRevision: 1 });
  expect(notesStore.notes.find((note) => note.id === 'n1')).toMatchObject({
    content: '# Sample edit',
    revision: 2,
  });
  expect(notesStore.notes.find((note) => note.id === unrelated?.id)).toMatchObject({
    content: 'UNRELATED_BODY',
    revision: 1,
  });
  expect(network).not.toHaveBeenCalled();
  expect(fixtures.invoke).not.toHaveBeenCalled();
});

it('rejects a long existing or changed note draft without truncating shared project data', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network in preview'));
  await notesStore.fetchNotes();
  const original = '# Long sample\n' + 'a'.repeat(4001);
  expect(
    (await notesStore.updateNote('n1', { content: original, expectedRevision: 1 }))?.revision,
  ).toBe(2);
  const updateNote = vi.spyOn(notesStore, 'updateNote');
  mount('notes');
  await fireEvent.click(await screen.findByRole('button', { name: 'Edit note' }));
  const draft = screen.getByLabelText('Edit sample note');
  expect(draft).toHaveValue(original);
  await fireEvent.click(screen.getByRole('button', { name: 'Save note' }));
  expect(await screen.findByText(/No changes were saved; shorten the draft/)).toBeInTheDocument();
  expect(draft).toHaveValue(original);
  expect(updateNote).not.toHaveBeenCalled();
  expect(notesStore.notes.find((note) => note.id === 'n1')).toMatchObject({
    content: original,
    revision: 2,
  });

  const oversized = '# Changed long draft\n' + 'b'.repeat(4001);
  await fireEvent.input(draft, { target: { value: oversized } });
  expect(draft).toHaveValue(oversized);
  await fireEvent.click(screen.getByRole('button', { name: 'Save note' }));
  expect(updateNote).not.toHaveBeenCalled();
  expect(notesStore.notes.find((note) => note.id === 'n1')).toMatchObject({
    content: original,
    revision: 2,
  });

  await fireEvent.input(draft, { target: { value: '# Intentionally shortened' } });
  await fireEvent.click(screen.getByRole('button', { name: 'Save note' }));
  expect(await screen.findByText('Saved in this preview only.')).toBeInTheDocument();
  expect(updateNote).toHaveBeenCalledTimes(1);
  expect(updateNote).toHaveBeenCalledWith('n1', {
    content: '# Intentionally shortened',
    expectedRevision: 2,
  });
  expect(notesStore.notes.find((note) => note.id === 'n1')).toMatchObject({
    content: '# Intentionally shortened',
    revision: 3,
  });
  expect(network).not.toHaveBeenCalled();
  expect(fixtures.invoke).not.toHaveBeenCalled();
});

it('preserves a stale draft when full Notes updates the same fictional note', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network in preview'));
  mount('notes');
  await fireEvent.click(await screen.findByRole('button', { name: 'Edit note' }));
  const draft = screen.getByLabelText('Edit sample note');
  await fireEvent.input(draft, { target: { value: '# Older draft' } });
  // This is the actual shared demo store, not a mocked revision response.
  expect(
    (await notesStore.updateNote('n1', { content: '# Newer revision', expectedRevision: 1 }))
      ?.revision,
  ).toBe(2);
  expect(await screen.findByText('Revision 2 · Project note')).toBeInTheDocument();
  const updateNote = vi.spyOn(notesStore, 'updateNote');
  await fireEvent.click(screen.getByRole('button', { name: 'Save note' }));
  expect(
    await screen.findByText(
      'This project note changed. Cancel and reopen to review the current revision.',
    ),
  ).toBeInTheDocument();
  expect(draft).toHaveValue('# Older draft');
  expect(updateNote).not.toHaveBeenCalled();
  expect(notesStore.notes.find((note) => note.id === 'n1')).toMatchObject({
    content: '# Newer revision',
    revision: 2,
  });
  await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Edit note' }));
  expect(screen.getByLabelText('Edit sample note')).toHaveValue('# Newer revision');
  expect(network).not.toHaveBeenCalled();
  expect(fixtures.invoke).not.toHaveBeenCalled();
});

it('keeps a mounted view owner-local and discards state when its tab closes', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network in preview'));
  const view = mount('terminal');
  const tab: WorkspaceTab = { id: 'view-1', kind: 'terminal', title: 'terminal' };
  await fireEvent.input(await screen.findByLabelText('Sample terminal command'), {
    target: { value: 'pwd' },
  });
  await fireEvent.click(screen.getByRole('button', { name: 'Run sample' }));
  expect(screen.getByRole('log', { name: 'Sample terminal output' })).toHaveTextContent(
    'northstar $ pwd',
  );

  // A same-instance owner/session mismatch must render nothing, even though
  // both session IDs are valid sample owners.
  await view.rerender({ sessionId: 'pv-plan', tabs: sampleTabs('pv-chart', tab) });
  expect(view.container.querySelector('.sample-view')).toBeNull();
  // Deliberately reuse the tab ID to catch state keyed by the ID alone.
  await view.rerender({ sessionId: 'pv-plan', tabs: sampleTabs('pv-plan', tab) });
  expect(await screen.findByRole('log', { name: 'Sample terminal output' })).not.toHaveTextContent(
    'northstar $ pwd',
  );
  await fireEvent.input(screen.getByLabelText('Sample terminal command'), {
    target: { value: 'help' },
  });
  await fireEvent.click(screen.getByRole('button', { name: 'Run sample' }));

  await view.rerender({ sessionId: 'pv-chart', tabs: sampleTabs('pv-chart', tab) });
  const chartLog = await screen.findByRole('log', { name: 'Sample terminal output' });
  expect(chartLog).toHaveTextContent('northstar $ pwd');
  expect(chartLog).not.toHaveTextContent('northstar $ help');

  // Even a stale selected handle cannot keep a closed tab mounted.
  await view.rerender({ tabs: { ...sampleTabs('pv-chart'), selected: tab } as WorkspaceTabs });
  expect(view.container.querySelector('.sample-view')).toBeNull();
  await view.rerender({ tabs: sampleTabs('pv-chart', tab) });
  const reopened = await screen.findByRole('log', { name: 'Sample terminal output' });
  expect(reopened).toHaveTextContent('Northstar sample terminal. No shell is running.');
  expect(reopened).not.toHaveTextContent('northstar $ pwd');

  await view.rerender({ sessionId: 'pv-plan', tabs: sampleTabs('pv-plan', tab) });
  const planLog = await screen.findByRole('log', { name: 'Sample terminal output' });
  expect(planLog).toHaveTextContent('northstar $ help');
  expect(planLog).not.toHaveTextContent('northstar $ pwd');
  expect(network).not.toHaveBeenCalled();
  expect(fixtures.invoke).not.toHaveBeenCalled();
});

it('shows the actual sample virtual diff for this owner and not a completed sibling', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network in preview'));
  applyPreviewChartArtifacts();
  applyPreviewExportArtifacts(true);
  const view = mount('changes');
  expect(await screen.findByRole('button', { name: /WeeklySignups\.svelte/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /exportRows\.ts/ })).toBeNull();
  expect(view.container.querySelector('.diff-view')).toHaveTextContent(
    '+ <p>No signups this week</p>',
  );
  expect(view.container.querySelector('.diff-view')).not.toHaveTextContent('escapeCsvField');
  await fireEvent.click(screen.getByRole('button', { name: /weekly-signups\.test\.ts/ }));
  expect(view.container.querySelector('.diff-view')).toHaveTextContent(
    'an empty week shows the empty state',
  );
  expect(view.container.querySelector('.diff-view')).not.toHaveTextContent(
    'No signups this week</p>',
  );

  const tab: WorkspaceTab = { id: 'view-1', kind: 'changes', title: 'changes' };
  await view.rerender({ sessionId: 'pv-plan', tabs: sampleTabs('pv-plan', tab) });
  expect(await screen.findByRole('button', { name: /exportRows\.ts/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /WeeklySignups\.svelte/ })).toBeNull();
  expect(view.container.querySelector('.diff-view')).toHaveTextContent(
    '+export function escapeCsvField',
  );
  expect(view.container.querySelector('.diff-view')).not.toHaveTextContent(
    'an empty week shows the empty state',
  );
  expect(
    screen.queryByRole('button', { name: /send .* comment|stage hunk|revert hunk/i }),
  ).toBeNull();
  expect(network).not.toHaveBeenCalled();
  expect(fixtures.invoke).not.toHaveBeenCalled();
});

it('cancels the example schedule in memory, not a real task', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network in preview'));
  mount('schedules');
  await fireEvent.click(await screen.findByRole('button', { name: /Cancel scheduled task/ }));
  expect(await screen.findByText('Cancelled')).toBeInTheDocument();
  expect(network).not.toHaveBeenCalled();
  expect(fixtures.invoke).not.toHaveBeenCalled();
});

it('changes the sample browser view without an iframe, navigation or network', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network in preview'));
  const open = vi.spyOn(window, 'open').mockImplementation(() => null);
  const { container } = mount('browser');
  await fireEvent.click(await screen.findByRole('button', { name: 'CSV export' }));
  expect(screen.getByLabelText('Sample browser address')).toHaveValue('northstar.example/export');
  expect(container.querySelector('iframe, a[href], webview')).toBeNull();
  expect(open).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
  expect(fixtures.invoke).not.toHaveBeenCalled();
});

it('fits and interacts with the fictional app window without starting a share', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network in preview'));
  mount('window');
  await fireEvent.click(await screen.findByRole('button', { name: 'Full size' }));
  expect(screen.getByRole('button', { name: 'Full size' })).toHaveAttribute('aria-pressed', 'true');
  await fireEvent.click(screen.getByRole('button', { name: 'Show CSV export' }));
  expect(screen.getByRole('heading', { name: 'CSV export' })).toBeInTheDocument();
  expect(network).not.toHaveBeenCalled();
  expect(fixtures.invoke).not.toHaveBeenCalled();
});

it('refuses foreign scope and native file handles before mounting any sample view', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network in preview'));
  const fetchNotes = vi.spyOn(notesStore, 'fetchNotes');
  const updateNote = vi.spyOn(notesStore, 'updateNote');
  const first = mount('notes', 'pv-chart', '/other/project');
  expect(first.container.querySelector('.sample-view')).toBeNull();
  first.unmount();
  const second = mount('notes', 'foreign');
  expect(second.container.querySelector('.sample-view')).toBeNull();
  second.unmount();
  const third = mount('notes', 'pv-chart', '/demo/Northstar', {
    file: new File(['DO_NOT_READ'], 'private.txt'),
  });
  expect(third.container.querySelector('.sample-view')).toBeNull();
  third.unmount();
  const fourth = mount('notes', 'pv-chart', '/demo/Northstar', {}, 'pv-plan');
  expect(fourth.container.querySelector('.sample-view')).toBeNull();
  expect(fetchNotes).not.toHaveBeenCalled();
  expect(updateNote).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
  expect(fixtures.invoke).not.toHaveBeenCalled();
});
