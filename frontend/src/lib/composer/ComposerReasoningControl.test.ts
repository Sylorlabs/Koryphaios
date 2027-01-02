import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { beforeEach, expect, it, vi } from 'vitest';
import { buildReasoningConfigFromLevels } from '@koryphaios/shared';
import { SHADOW_PLACEHOLDER_ITEM_ID, SOURCES, TRIGGERS } from 'svelte-dnd-action';
import ComposerReasoningControl from './ComposerReasoningControl.svelte';

Element.prototype.getAnimations ??= () => [];

function props(levels = ['low', 'medium', 'high', 'max']) {
  return {
    open: true,
    config: buildReasoningConfigFromLevels(levels)!,
    level: 'medium',
    isValid: true,
    label: (value: string) => value,
    modelDisplayName: 'Example model',
    onSelect: vi.fn(),
  };
}

function choices() {
  return within(screen.getByRole('list', { name: 'Reasoning options' }))
    .getAllByRole('listitem')
    .map((row) => row.getAttribute('aria-label'));
}

beforeEach(() => localStorage.clear());

it('previews the new ordering during a pointer drag and keeps the selected level on drop', async () => {
  const model = props();
  render(ComposerReasoningControl, model);
  const list = screen.getByRole('list', { name: 'Reasoning options' });
  const [low, medium, high, max] = model.config.options.map((option) => ({ ...option, id: option.value }));
  await fireEvent(list, new CustomEvent('consider', {
    detail: {
      items: [low, { ...max, id: SHADOW_PLACEHOLDER_ITEM_ID }, medium, high],
      info: { trigger: TRIGGERS.DRAGGED_OVER_INDEX, id: 'max', source: SOURCES.POINTER },
    },
  }));
  expect(choices()).toEqual(['Low', 'Max', 'Medium', 'High']);
  expect(localStorage.length).toBe(0);

  await fireEvent(list, new CustomEvent('finalize', {
    detail: {
      items: [low, max, medium, high],
      info: { trigger: TRIGGERS.DROPPED_INTO_ZONE, id: 'max', source: SOURCES.POINTER },
    },
  }));
  expect(choices()).toEqual(['Low', 'Max', 'Medium', 'High']);
  expect(screen.getByRole('button', { name: 'Reasoning: medium' })).toBeDefined();
  expect(model.onSelect).not.toHaveBeenCalled();
});

it('moves Max into the middle without changing the selected effort and keeps the order on remount', async () => {
  const config = props();
  const { unmount } = render(ComposerReasoningControl, config);
  expect(choices()).toEqual(['Low', 'Medium', 'High', 'Max']);

  const handle = screen.getByRole('button', { name: 'Reorder Max' });
  handle.focus();
  await fireEvent.keyDown(handle, { key: ' ' });
  await fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
  await fireEvent.keyDown(document.activeElement!, { key: ' ' });

  expect(choices()).toEqual(['Low', 'Medium', 'Max', 'High']);
  expect(config.onSelect).not.toHaveBeenCalled();
  unmount();

  render(ComposerReasoningControl, config);
  expect(choices()).toEqual(['Low', 'Medium', 'Max', 'High']);
  await fireEvent.click(screen.getByRole('button', { name: /maximum capability/i }));
  expect(config.onSelect).toHaveBeenCalledWith('max');
});

it('shows only the current model’s options and keeps hidden choices in the saved order', async () => {
  localStorage.setItem(
    'koryphaios-composer-reasoning-order-v1',
    JSON.stringify(['low', 'max', 'medium', 'high']),
  );
  const { rerender } = render(ComposerReasoningControl, props(['low', 'high', 'unlimited']));
  expect(choices()).toEqual(['Low', 'High', 'Unlimited']);

  const handle = screen.getByRole('button', { name: 'Reorder Unlimited' });
  handle.focus();
  await fireEvent.keyDown(handle, { key: ' ' });
  await fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
  await fireEvent.keyDown(document.activeElement!, { key: ' ' });
  expect(choices()).toEqual(['Low', 'Unlimited', 'High']);

  await rerender(props(['low', 'medium', 'high', 'max']));
  expect(choices()).toEqual(['Low', 'Max', 'Medium', 'High']);
});
