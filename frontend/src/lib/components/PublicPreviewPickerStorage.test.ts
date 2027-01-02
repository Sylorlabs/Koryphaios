// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildReasoningConfigFromLevels } from '@koryphaios/shared';
import ModelPickerMenu from './ModelPickerMenu.svelte';
import ComposerReasoningControl from '../composer/ComposerReasoningControl.svelte';
import type { ModelPickerOption } from '$lib/utils/model-picker-options';
import { previewPreferenceStorage } from '$lib/utils/preview-preference-storage';

beforeEach(() => vi.stubEnv('VITE_KORY_PUBLIC_PREVIEW', '1'));
vi.mock('./icons/ProviderIcon.svelte', async () => ({
  default: (await import('lucide-svelte/icons/circle')).default,
}));

Element.prototype.getAnimations ??= () => [];
const reasonKey = 'koryphaios-composer-reasoning-order-v1';
const modelKey = 'koryphaios-composer-model-order';

afterEach(() => {
  cleanup();
  previewPreferenceStorage()?.clear();
  vi.unstubAllEnvs();
  localStorage.removeItem(reasonKey);
  localStorage.removeItem(modelKey);
});

function reasoningRows() {
  return within(screen.getByRole('list', { name: 'Reasoning options' }))
    .getAllByRole('listitem').map((row) => row.getAttribute('aria-label'));
}

async function moveUp(handle: HTMLElement) {
  handle.focus();
  await fireEvent.keyDown(handle, { key: ' ' });
  await fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
  await fireEvent.keyDown(document.activeElement!, { key: ' ' });
}

it('reorders the actual reasoning options within the sample only, without selecting a tier', async () => {
  const desktop = JSON.stringify(['max', 'low', 'medium', 'high']);
  localStorage.setItem(reasonKey, desktop);
  const onSelect = vi.fn();
  const props = {
    open: true,
    config: buildReasoningConfigFromLevels(['low', 'medium', 'high', 'max'])!,
    level: 'medium',
    isValid: true,
    label: (value: string) => value,
    modelDisplayName: 'Example model',
    sampleOrderScope: 'example-account-and-model',
    onSelect,
  };
  const first = render(ComposerReasoningControl, props);
  expect(reasoningRows()).toEqual(['Low', 'Medium', 'High', 'Max']);
  await moveUp(screen.getByRole('button', { name: 'Reorder Max' }));
  expect(reasoningRows()).toEqual(['Low', 'Medium', 'Max', 'High']);
  expect(onSelect).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Reasoning: medium' })).toBeTruthy();
  first.unmount();

  const second = render(ComposerReasoningControl, props);
  expect(reasoningRows()).toEqual(['Low', 'Medium', 'Max', 'High']);
  second.unmount();
  render(ComposerReasoningControl, { ...props, sampleOrderScope: 'different-sample-model' });
  expect(reasoningRows()).toEqual(['Low', 'Medium', 'High', 'Max']);
  expect(localStorage.getItem(reasonKey)).toBe(desktop);
});

function providerRows() {
  return Array.from(screen.getByRole('list', { name: 'Providers' }).children,
    (row) => row.getAttribute('aria-label'));
}

it('reorders the actual model-provider groups in memory without selecting a model', async () => {
  const desktop = JSON.stringify({ providers: ['google', 'openai'], models: {} });
  localStorage.setItem(modelKey, desktop);
  const option = (provider: string, model: string): ModelPickerOption => ({
    provider, model, name: model, value: provider + ':' + model, label: model,
  });
  const props = {
    options: [option('openai', 'Example A'), option('google', 'Example B')],
    onSelect: vi.fn(),
    reorderable: true,
  };
  const first = render(ModelPickerMenu, props);
  expect(providerRows()).toEqual(['OpenAI', 'Google']);
  await moveUp(screen.getByRole('listitem', { name: 'Google' }));
  expect(providerRows()).toEqual(['Google', 'OpenAI']);
  expect(props.onSelect).not.toHaveBeenCalled();
  first.unmount();
  render(ModelPickerMenu, props);
  expect(providerRows()).toEqual(['Google', 'OpenAI']);
  expect(localStorage.getItem(modelKey)).toBe(desktop);
});
