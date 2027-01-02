import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { createEmptyFallbackChain, type FallbackChain } from '@koryphaios/shared';
import FallbackChainEditor, { FALLBACK_LIST_SCROLL_THRESHOLD } from './FallbackChainEditor.svelte';
import type {
  DescribedFallbackChain,
  FallbackSaveResult,
  FallbackStepDisplayStatus,
} from '$lib/stores/fallback-chain.svelte';
import type { ModelPickerOption } from '$lib/utils/model-picker-options';
import { formatShortcut, setPlatformForTesting } from '$lib/utils/platform';

function option(provider: string, model: string, name = model): ModelPickerOption {
  return { provider, model, name, value: `${provider}:${model}`, label: `(${provider}) ${name}` };
}

const OPTIONS: ModelPickerOption[] = [
  option('openai', 'gpt-5', 'GPT-5'),
  option('openai', 'gpt-4.1', 'GPT-4.1'),
  option('anthropic', 'sonnet', 'Sonnet'),
  ...Array.from({ length: 8 }, (_, i) => option('local', `m${i}`, `Local ${i}`)),
];

function described(
  models: string[][],
  statuses: FallbackStepDisplayStatus[] = [],
): DescribedFallbackChain {
  return {
    ...createEmptyFallbackChain(),
    steps: models.map(([provider, model]) => ({ provider, model })),
    stepStatuses: models.map((_, i) => statuses[i] ?? 'ready'),
  };
}

function stepNames(): string[] {
  return screen
    .getAllByTestId('fallback-step')
    .map((row) => row.querySelector('.fallback-step-text span')?.textContent?.trim() ?? '');
}

async function pick(value: string) {
  await fireEvent.click(screen.getByTestId('fallback-add'));
  const picker = screen.getByTestId('fallback-picker');
  await fireEvent.input(within(picker).getByLabelText('Search fallback models'), {
    target: { value: value.split(':')[1] },
  });
  await fireEvent.click(picker.querySelector(`[data-model-value="${value}"]`)!);
}

type SaveMock = Mock<(chain: FallbackChain) => Promise<FallbackSaveResult>>;

function setup(
  chain: DescribedFallbackChain | null,
  onSave: SaveMock = vi.fn(async (_chain: FallbackChain): Promise<FallbackSaveResult> => ({
    ok: true,
  })),
) {
  render(FallbackChainEditor, {
    chain,
    options: OPTIONS,
    primary: { label: 'Claude Opus', provider: 'anthropic', value: 'anthropic:opus' },
    onSave,
  });
  return onSave;
}

beforeEach(() => setPlatformForTesting('linux'));
afterEach(() => {
  cleanup();
  setPlatformForTesting(null);
});

describe('FallbackChainEditor', () => {
  it('shows the primary model above the steps', () => {
    setup(described([['openai', 'gpt-5']]));
    expect(within(screen.getByTestId('fallback-primary')).getByText('Claude Opus')).toBeTruthy();
    expect(stepNames()).toEqual(['GPT-5']);
  });

  it('adds a step through the shared model picker, hiding models already in the chain', async () => {
    const onSave = setup(described([['openai', 'gpt-5']]));
    await fireEvent.click(screen.getByTestId('fallback-add'));
    const picker = screen.getByTestId('fallback-picker');
    await fireEvent.input(within(picker).getByLabelText('Search fallback models'), {
      target: { value: 'gpt' },
    });
    expect(picker.querySelector('[data-model-value="openai:gpt-5"]')).toBeNull();
    await fireEvent.click(picker.querySelector('[data-model-value="openai:gpt-4.1"]')!);
    expect(stepNames()).toEqual(['GPT-5', 'GPT-4.1']);
    expect(screen.queryByTestId('fallback-picker')).toBeNull();
    // A new step is unsaved until the server checks it.
    expect(
      screen
        .getAllByTestId('fallback-step')[1]
        .querySelector('[data-status]')
        ?.getAttribute('data-status'),
    ).toBe('unsaved');

    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    await vi.waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          steps: [
            { provider: 'openai', model: 'gpt-5' },
            { provider: 'openai', model: 'gpt-4.1' },
          ],
        }),
      ),
    );
    await vi.waitFor(() =>
      expect(screen.getByTestId('fallback-save-state').textContent?.trim()).toBe('Saved'),
    );
  });

  it('saves nothing until something changes', async () => {
    const onSave = setup(described([['openai', 'gpt-5']]));
    await Promise.resolve();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('writes one save at a time and sends edits made meanwhile in the next one', async () => {
    const finish: Array<() => void> = [];
    const onSave: SaveMock = vi.fn(
      (_chain: FallbackChain) =>
        new Promise<FallbackSaveResult>((resolve) => finish.push(() => resolve({ ok: true }))),
    );
    setup(
      described([
        ['openai', 'gpt-5'],
        ['openai', 'gpt-4.1'],
        ['anthropic', 'sonnet'],
      ]),
      onSave,
    );
    await fireEvent.click(screen.getByRole('button', { name: 'Remove GPT-5' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Remove GPT-4.1' }));
    expect(onSave).toHaveBeenCalledTimes(1);
    finish[0]!();
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSave.mock.calls[1]![0].steps).toEqual([{ provider: 'anthropic', model: 'sonnet' }]);
    finish[1]!();
    await vi.waitFor(() =>
      expect(screen.getByTestId('fallback-save-state').textContent?.trim()).toBe('Saved'),
    );
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it('reorders with the move buttons and removes a step', async () => {
    setup(
      described([
        ['openai', 'gpt-5'],
        ['openai', 'gpt-4.1'],
        ['anthropic', 'sonnet'],
      ]),
    );
    await fireEvent.click(screen.getByRole('button', { name: 'Move Sonnet up' }));
    expect(stepNames()).toEqual(['GPT-5', 'Sonnet', 'GPT-4.1']);
    await fireEvent.click(screen.getByRole('button', { name: 'Remove GPT-5' }));
    expect(stepNames()).toEqual(['Sonnet', 'GPT-4.1']);
    expect(screen.getByRole('button', { name: 'Move Sonnet up' }).hasAttribute('disabled')).toBe(
      true,
    );
  });

  it('reorders from the keyboard with Alt+Arrow and keeps focus on the moved step', async () => {
    setup(
      described([
        ['openai', 'gpt-5'],
        ['openai', 'gpt-4.1'],
        ['anthropic', 'sonnet'],
      ]),
    );
    const handle = screen.getByRole('button', { name: /Reorder GPT-5/ });
    expect(handle.getAttribute('title')).toContain(formatShortcut('Alt+ArrowUp'));
    handle.focus();
    await fireEvent.keyDown(handle, { key: 'ArrowDown', altKey: true });
    expect(stepNames()).toEqual(['GPT-4.1', 'GPT-5', 'Sonnet']);
    await vi.waitFor(() =>
      expect(document.activeElement?.getAttribute('aria-label')).toMatch(
        /Reorder GPT-5, fallback 2/,
      ),
    );
    await fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp', altKey: true });
    expect(stepNames()).toEqual(['GPT-5', 'GPT-4.1', 'Sonnet']);
    // A bare arrow does nothing.
    await fireEvent.keyDown(screen.getByRole('button', { name: /Reorder GPT-5/ }), {
      key: 'ArrowDown',
    });
    expect(stepNames()).toEqual(['GPT-5', 'GPT-4.1', 'Sonnet']);
  });

  it('reorders by drag and drop', async () => {
    setup(
      described([
        ['openai', 'gpt-5'],
        ['openai', 'gpt-4.1'],
        ['anthropic', 'sonnet'],
      ]),
    );
    const rows = screen.getAllByTestId('fallback-step');
    await fireEvent.dragStart(rows[0]);
    await fireEvent.dragOver(rows[2]);
    await fireEvent.drop(rows[2]);
    expect(stepNames()).toEqual(['GPT-4.1', 'Sonnet', 'GPT-5']);
  });

  it(`scrolls the list inside the editor past ${FALLBACK_LIST_SCROLL_THRESHOLD} steps`, async () => {
    const six = Array.from({ length: FALLBACK_LIST_SCROLL_THRESHOLD }, (_, i) => [
      'local',
      `m${i}`,
    ]);
    setup(described(six));
    expect(screen.getByTestId('fallback-steps').getAttribute('data-scrolling')).toBe('false');
    await pick('openai:gpt-5');
    const list = screen.getByTestId('fallback-steps');
    expect(list.getAttribute('data-scrolling')).toBe('true');
    expect(list.classList.contains('fallback-steps-scroll')).toBe(true);
  });

  it('shows a status chip per step with its explanation', () => {
    setup(
      described(
        [
          ['openai', 'gpt-5'],
          ['openai', 'gpt-4.1'],
          ['anthropic', 'sonnet'],
        ],
        ['ready', 'provider_disconnected', 'model_unavailable'],
      ),
    );
    const chips = screen
      .getAllByTestId('fallback-step')
      .map((row) => row.querySelector('[data-status]')!);
    expect(chips.map((chip) => chip.getAttribute('data-status'))).toEqual([
      'ready',
      'provider_disconnected',
      'model_unavailable',
    ]);
    expect(chips[1].textContent).toContain('Disconnected');
    expect(chips[1].getAttribute('title')).toMatch(/skipped until you connect/);
    expect(chips[2].textContent).toContain('Unavailable');
  });

  it('shows a rejected save, marks the step and keeps the draft', async () => {
    const onSave: SaveMock = vi.fn(async (_chain: FallbackChain): Promise<FallbackSaveResult> => ({
      ok: false,
      error: 'Step 2: gpt-4.1 is not a chat model offered by openai.',
      stepIndex: 1,
      status: 422,
    }));
    setup(described([['openai', 'gpt-5']]), onSave);
    await pick('openai:gpt-4.1');
    await vi.waitFor(() =>
      expect(screen.getByTestId('fallback-error').textContent).toContain('Step 2: gpt-4.1'),
    );
    const rows = screen.getAllByTestId('fallback-step');
    expect(rows).toHaveLength(2);
    expect(rows[1].classList.contains('is-error')).toBe(true);
    expect(screen.getByTestId('fallback-save-state').textContent?.trim()).toBe('Not saved');
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
  });

  it('toggles triggers with native switches and saves them', async () => {
    const onSave = setup(described([['openai', 'gpt-5']]));
    await fireEvent.click(screen.getByRole('button', { name: /When to fall back/ }));
    await fireEvent.click(screen.getByRole('switch', { name: 'Timeout' }));
    await vi.waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].triggers).toEqual({
      usageLimit: true,
      rateLimit: true,
      providerError: true,
      timeout: false,
    });
  });

  it('shows only exact Freebuff account ladder choices and saves the unchanged wire value', async () => {
    const first = 'freebuff-account:YQ:freebuff/catalog-alpha';
    const second = 'freebuff-account:Yg:freebuff/catalog-alpha';
    const absent = 'freebuff-account:Yw:freebuff/catalog-alpha';
    const chain: DescribedFallbackChain = {
      ...createEmptyFallbackChain(),
      steps: [
        { provider: 'freebuff', model: first, reasoningLevel: 'low' },
        { provider: 'freebuff', model: second, reasoningLevel: 'medium' },
        { provider: 'freebuff', model: absent, reasoningLevel: 'high' },
      ],
      stepStatuses: ['ready', 'ready', 'model_unverified'],
    };
    const onSave = vi.fn(async (_chain: FallbackChain): Promise<FallbackSaveResult> => ({
      ok: true,
    }));
    render(FallbackChainEditor, {
      chain,
      options: [
        { ...option('freebuff', first), reasoningLevels: ['minimal', 'low', 'high', 'max'] },
        { ...option('freebuff', second), reasoningLevels: ['low', 'medium', 'xhigh'] },
        { ...option('freebuff', absent), reasoningLevels: [] },
      ],
      onSave,
    });
    const firstControl = screen.getByRole('combobox', { name: 'Reasoning for fallback 1' });
    const secondControl = screen.getByRole('combobox', { name: 'Reasoning for fallback 2' });
    const absentControl = screen.getByRole('combobox', { name: 'Reasoning for fallback 3' });
    expect(firstControl.textContent).toContain('Balanced');
    expect(secondControl.textContent).toContain('Balanced');
    expect(absentControl.textContent).toContain('high (not currently offered)');
    expect(onSave).not.toHaveBeenCalled();
    await fireEvent.click(absentControl);
    const unavailableList = screen.getByRole('listbox', { name: 'Reasoning for fallback 3' });
    expect(within(unavailableList).getAllByRole('option')).toHaveLength(2);
    expect(
      within(unavailableList)
        .getByRole('option', { name: 'high (not currently offered)' })
        .hasAttribute('disabled'),
    ).toBe(true);
    await fireEvent.click(absentControl);
    await fireEvent.click(firstControl);
    const firstList = screen.getByRole('listbox', { name: 'Reasoning for fallback 1' });
    expect(within(firstList).getAllByRole('option')).toHaveLength(3);
    expect(within(firstList).getByRole('option', { name: 'Balanced' })).toBeTruthy();
    await fireEvent.click(within(firstList).getByRole('option', { name: 'High' }));
    await vi.waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          steps: [
            { provider: 'freebuff', model: first, reasoningLevel: 'high' },
            { provider: 'freebuff', model: second, reasoningLevel: 'medium' },
            { provider: 'freebuff', model: absent, reasoningLevel: 'high' },
          ],
        }),
      ),
    );
  });

  it('highlights the step the chat is running on', () => {
    render(FallbackChainEditor, {
      chain: described([
        ['openai', 'gpt-5'],
        ['openai', 'gpt-4.1'],
      ]),
      options: OPTIONS,
      activeStepIndex: 1,
      onSave: vi.fn(),
    });
    const rows = screen.getAllByTestId('fallback-step');
    expect(rows[1].classList.contains('is-active')).toBe(true);
    expect(rows[1].textContent).toContain('Running now');
    expect(rows[0].classList.contains('is-active')).toBe(false);
  });
});
