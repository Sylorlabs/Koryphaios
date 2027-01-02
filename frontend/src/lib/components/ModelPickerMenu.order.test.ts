// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SOURCES, TRIGGERS } from 'svelte-dnd-action';
import ModelPickerMenu from './ModelPickerMenu.svelte';
import type { ModelPickerOption } from '$lib/utils/model-picker-options';

vi.mock('./icons/ProviderIcon.svelte', async () => ({
  default: (await import('lucide-svelte/icons/circle')).default,
}));

function option(provider: string, model: string): ModelPickerOption {
  return { provider, model, name: model, value: `${provider}:${model}`, label: model };
}

const options = [
  option('openai', 'First API model'),
  option('openai', 'Second API model'),
  option('freebuff', 'First Freebuff model'),
  option('freebuff', 'Second Freebuff model'),
  option('google', 'Flash'),
];
const storageKey = 'koryphaios-composer-model-order';

function rowLabels(list: string) {
  const zone = screen.getByRole('list', { name: list });
  return Array.from(zone.children, (row) => row.getAttribute('aria-label'));
}

async function keyboardMove(label: string, key: 'ArrowUp' | 'ArrowDown') {
  const handle = screen.getByRole('listitem', { name: label });
  handle.focus();
  await fireEvent.keyDown(handle, { key: ' ' });
  await fireEvent.keyDown(document.activeElement!, { key });
  await fireEvent.keyDown(document.activeElement!, { key: ' ' });
}

afterEach(() => {
  cleanup();
  localStorage.removeItem(storageKey);
});

describe('composer model ordering', () => {
  it('moves provider groups and persists their order across a catalog refresh and picker reopen', async () => {
    const onSelect = vi.fn();
    const { unmount } = render(ModelPickerMenu, { options, onSelect, reorderable: true });

    await keyboardMove('Freebuff', 'ArrowUp');
    expect(rowLabels('Providers')).toEqual(['Freebuff', 'OpenAI', 'Google']);
    expect(onSelect).not.toHaveBeenCalled();
    unmount();

    render(ModelPickerMenu, {
      options: [option('local', 'New provider model'), ...options.toReversed()],
      onSelect,
      reorderable: true,
    });
    expect(rowLabels('Providers')).toEqual(['Freebuff', 'OpenAI', 'Google', 'Local']);
  });

  it('preserves enabled provider order through an empty catalog refresh and search', async () => {
    const onSelect = vi.fn();
    const { rerender } = render(ModelPickerMenu, {
      options: [option('openai', 'Alpha')],
      availableProviders: ['freebuff', 'openai', 'google'],
      onSelect,
      reorderable: true,
    });
    expect(rowLabels('Providers')).toEqual(['Freebuff', 'OpenAI', 'Google']);
    await rerender({ options: [option('openai', 'Alpha'), option('freebuff', 'Beta')] });
    expect(rowLabels('Providers')).toEqual(['Freebuff', 'OpenAI', 'Google']);
    const search = screen.getByRole('searchbox');
    await fireEvent.input(search, { target: { value: 'google' } });
    expect(rowLabels('Providers')).toEqual(['Google']);
    await fireEvent.input(search, { target: { value: '' } });
    expect(rowLabels('Providers')).toEqual(['Freebuff', 'OpenAI', 'Google']);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('moves models only within their provider without selecting a model', async () => {
    const onSelect = vi.fn();
    const props = { options, onSelect, reorderable: true, initialExpandedProvider: 'openai' };
    const { unmount } = render(ModelPickerMenu, props);
    await fireEvent.click(screen.getByRole('button', { name: /^Freebuff \(2\)$/ }));

    await keyboardMove('Second Freebuff model', 'ArrowUp');
    expect(rowLabels('Freebuff models')).toEqual(['Second Freebuff model', 'First Freebuff model']);
    expect(rowLabels('OpenAI models')).toEqual(['First API model', 'Second API model']);
    expect(rowLabels('Providers')).toEqual(['OpenAI', 'Freebuff', 'Google']);
    expect(onSelect).not.toHaveBeenCalled();
    unmount();

    render(ModelPickerMenu, { ...props, initialExpandedProvider: 'freebuff' });
    const list = screen.getByRole('list', { name: 'Freebuff models' });
    expect(rowLabels('Freebuff models')).toEqual(['Second Freebuff model', 'First Freebuff model']);
    await fireEvent.click(within(list).getByRole('button', { name: 'Second Freebuff model' }));
    expect(onSelect).toHaveBeenCalledWith('freebuff:Second Freebuff model');
  });

  it('previews pointer movement and writes the order on drop', async () => {
    render(ModelPickerMenu, { options, onSelect: vi.fn(), reorderable: true });
    const zone = screen.getByRole('list', { name: 'Providers' });
    const items = [
      { id: 'google', provider: 'google', label: 'Google', models: [options[4]] },
      { id: 'openai', provider: 'openai', label: 'OpenAI', models: options.slice(0, 2) },
      { id: 'freebuff', provider: 'freebuff', label: 'Freebuff', models: options.slice(2, 4) },
    ];
    const info = { id: 'google', source: SOURCES.POINTER };
    await fireEvent(
      zone,
      new CustomEvent('consider', {
        detail: { items, info: { ...info, trigger: TRIGGERS.DRAGGED_OVER_INDEX } },
      }),
    );
    expect(rowLabels('Providers')).toEqual(['Google', 'OpenAI', 'Freebuff']);
    expect(localStorage.getItem(storageKey)).toBeNull();

    await fireEvent(
      zone,
      new CustomEvent('finalize', {
        detail: { items, info: { ...info, trigger: TRIGGERS.DROPPED_INTO_ZONE } },
      }),
    );
    expect(localStorage.getItem(storageKey)).toContain(
      '"providers":["google","openai","freebuff"]',
    );
  });

  it('reorders search results while keeping the positions of hidden groups', async () => {
    localStorage.setItem(
      storageKey,
      JSON.stringify({ providers: ['freebuff', 'google', 'openai'] }),
    );
    const props = { options, onSelect: vi.fn() };
    const { unmount } = render(ModelPickerMenu, { ...props, reorderable: true });
    expect(rowLabels('Providers')).toEqual(['Freebuff', 'Google', 'OpenAI']);

    const search = screen.getByRole('searchbox');
    await fireEvent.input(search, { target: { value: 'model' } });
    expect(rowLabels('Providers')).toEqual(['Freebuff', 'OpenAI']);
    await keyboardMove('OpenAI', 'ArrowUp');
    await fireEvent.input(search, { target: { value: '' } });
    expect(rowLabels('Providers')).toEqual(['OpenAI', 'Google', 'Freebuff']);
    unmount();

    render(ModelPickerMenu, props);
    expect(rowLabels('Providers')).toEqual(['OpenAI', 'Freebuff', 'Google']);
    expect(screen.queryByRole('button', { name: /^Reorder/ })).toBeNull();
  });
});
