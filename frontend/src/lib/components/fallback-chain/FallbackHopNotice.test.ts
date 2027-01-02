import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import FallbackHopNotice, { fallbackHopDetail } from './FallbackHopNotice.svelte';
import ModelPickerMenu from '../ModelPickerMenu.svelte';
import type { ModelPickerOption } from '$lib/utils/model-picker-options';

afterEach(() => cleanup());

describe('FallbackHopNotice', () => {
  it('reads the fallback detail only from a hop row', () => {
    expect(
      fallbackHopDetail({
        fallback: { fromModel: 'a', toModel: 'b', reason: 'timeout', stepIndex: 2 },
      }),
    ).toEqual({
      fromModel: 'a',
      toModel: 'b',
      reason: 'timeout',
      stepIndex: 2,
    });
    expect(fallbackHopDetail({})).toBeNull();
    expect(fallbackHopDetail({ fallback: { fromModel: 'a' } })).toBeNull();
    expect(fallbackHopDetail(undefined)).toBeNull();
  });

  it('names both providers and the affected worker even for identical model IDs', () => {
    const detail = fallbackHopDetail({
      fallback: {
        fromProvider: 'local',
        toProvider: 'custom:cloud',
        fromModel: 'sample',
        toModel: 'sample',
        reason: 'timeout',
        stepIndex: 0,
      },
      fallbackAgentId: 'worker-3',
      fallbackAgentName: 'Designer',
    });
    render(FallbackHopNotice, { detail: detail! });
    const notice = screen.getByTestId('fallback-hop-notice');
    expect(notice.querySelector('.fallback-hop-from')?.textContent).toBe('local:sample');
    expect(notice.querySelector('.fallback-hop-to')?.textContent).toBe('custom:cloud:sample');
    expect(notice.textContent).toContain('Designer');
  });

  it('renders the reason, both models and the step', () => {
    render(FallbackHopNotice, {
      detail: { fromModel: 'opus', toModel: 'gpt-5', reason: 'usage_limit', stepIndex: 1 },
      text: 'opus usage limit reached; continuing on gpt-5 (fallback 2).',
    });
    const notice = screen.getByTestId('fallback-hop-notice');
    expect(notice.textContent).toContain('Usage limit');
    expect(notice.querySelector('.fallback-hop-from')?.textContent).toBe('opus');
    expect(notice.querySelector('.fallback-hop-to')?.textContent).toBe('gpt-5');
    expect(notice.textContent).toContain('fallback 2');
  });
});

describe('ModelPickerMenu', () => {
  const options: ModelPickerOption[] = [
    { provider: 'openai', model: 'gpt-5', name: 'GPT-5', value: 'openai:gpt-5', label: '' },
    {
      provider: 'anthropic',
      model: 'sonnet',
      name: 'Sonnet',
      value: 'anthropic:sonnet',
      label: '',
    },
  ];

  it('opens on the given provider and expands every group while searching', async () => {
    const onSelect = vi.fn();
    const { container } = render(ModelPickerMenu, {
      options,
      onSelect,
      initialExpandedProvider: 'openai',
    });
    expect(container.querySelector('[data-model-value="openai:gpt-5"]')).toBeTruthy();
    expect(container.querySelector('[data-model-value="anthropic:sonnet"]')).toBeNull();
    await fireEvent.input(screen.getByLabelText('Search models'), { target: { value: 'son' } });
    expect(container.querySelector('[data-model-value="openai:gpt-5"]')).toBeNull();
    await fireEvent.click(container.querySelector('[data-model-value="anthropic:sonnet"]')!);
    expect(onSelect).toHaveBeenCalledWith('anthropic:sonnet');
  });

  it('says when nothing is connected', () => {
    render(ModelPickerMenu, { options: [], onSelect: vi.fn() });
    expect(screen.getByText('No provider connected.')).toBeTruthy();
  });
});
