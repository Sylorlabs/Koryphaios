// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  vi.stubEnv('VITE_KORY_PUBLIC_PREVIEW', '1');
  return {
    apiFetch: vi.fn(async () => {
      throw new Error('The fictional sample must never call the Notes API');
    }),
    projectStore: { currentPath: '/demo/Northstar' },
  };
});
vi.mock('$lib/api.svelte', () => ({ apiFetch: mocks.apiFetch }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/demo.svelte', () => ({ isDemoMode: true }));
vi.mock('$lib/stores/project.svelte', () => ({ projectStore: mocks.projectStore }));
vi.mock('$lib/stores/toast.svelte', () => ({
  toastStore: { info: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

// Share the same Svelte runtime as the statically imported testing library.
// Resetting the module graph between a renderer and its component can orphan effects.
import { notesStore } from '$lib/stores/notes.svelte';
import NoteAppearances from './NoteAppearances.svelte';

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  mocks.projectStore.currentPath = '/demo/Northstar';
  mocks.apiFetch.mockClear();
});

it('derives exact fictional links and canvas references, updates current sample data, and refuses other projects', async () => {
  vi.stubEnv('VITE_KORY_PUBLIC_PREVIEW', '1');
  expect(await notesStore.fetchNotes()).toBe(true);
  const first = await notesStore.loadNoteAppearances('n1');
  expect(first).toMatchObject({
    noteId: 'n1',
    revision: 1,
    backlinks: [{ noteId: 'n2', title: 'Design decisions', folderPath: '/' }],
    canvases: [
      { noteId: 'n4', title: 'Northstar map', cardId: 'c-spec', cardText: 'Project note' },
    ],
    relationships: [],
    bases: [],
    counts: { backlinks: 1, relationships: 0, canvases: 1, bases: 0 },
  });
  expect(await notesStore.loadNoteAppearances('n2')).toMatchObject({
    backlinks: [{ noteId: 'n1' }, { noteId: 'n3' }],
    canvases: [{ noteId: 'n4', cardId: 'c-decisions' }],
  });
  expect(await notesStore.loadNoteAppearances('n3')).toMatchObject({
    backlinks: [],
    canvases: [{ noteId: 'n4', cardId: 'c-a11y' }],
  });
  const original = notesStore.notes.find((note) => note.id === 'n2')?.content;
  if (typeof original !== 'string') throw new Error('Missing sample Design decisions body');
  try {
    expect(await notesStore.updateNote('n2', { content: '# No linking text' })).not.toBeNull();
    expect(await notesStore.loadNoteAppearances('n1')).toMatchObject({
      backlinks: [],
      canvases: [{ noteId: 'n4', cardId: 'c-spec' }],
    });
    expect(await notesStore.loadNoteAppearances('unknown-note')).toBeNull();
    mocks.projectStore.currentPath = '/another-project';
    expect(await notesStore.loadNoteAppearances('n1')).toBeNull();
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  } finally {
    // Restore the original fixture body through the real store, not module
    // reset or a fake Notes store. The following component test sees the same links.
    mocks.projectStore.currentPath = '/demo/Northstar';
    expect(await notesStore.updateNote('n2', { content: original })).not.toBeNull();
  }
  expect(await notesStore.loadNoteAppearances('n1')).toMatchObject({
    backlinks: [{ noteId: 'n2', title: 'Design decisions', folderPath: '/' }],
    canvases: [{ noteId: 'n4', cardId: 'c-spec' }],
  });
  expect(mocks.apiFetch).not.toHaveBeenCalled();
});

it('shows actual sample appearance rows and the honest unavailable state without a backend', async () => {
  vi.stubEnv('VITE_KORY_PUBLIC_PREVIEW', '1');
  expect(await notesStore.fetchNotes()).toBe(true);
  const onOpenNote = vi.fn();
  const onOpenCanvas = vi.fn();
  const onShowBases = vi.fn();
  const props = { noteId: 'n1', onOpenNote, onOpenCanvas, onShowBases };
  const view = render(NoteAppearances, { props });

  await waitFor(() => expect(screen.getByText(/Fictional sample: document links/)).toBeTruthy());
  expect(screen.getByText('2 places')).toBeTruthy();
  await fireEvent.click(screen.getByRole('button', { name: 'Design decisions · document link' }));
  expect(onOpenNote).toHaveBeenCalledWith('n2');
  await fireEvent.click(
    screen.getByRole('button', { name: 'Northstar map · Project note · Canvas' }),
  );
  expect(onOpenCanvas).toHaveBeenCalledWith('n4');

  await view.rerender({ ...props, noteId: 'unknown-note' });
  await waitFor(() =>
    expect(screen.getByText(/sample does not include appearance data/)).toBeTruthy(),
  );
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Design decisions · document link' })).toBeNull();
  expect(mocks.apiFetch).not.toHaveBeenCalled();
});
