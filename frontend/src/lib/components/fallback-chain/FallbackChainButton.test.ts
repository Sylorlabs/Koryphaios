import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import { createEmptyFallbackChain } from '@koryphaios/shared';

const api = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('$lib/api.svelte', () => ({
  apiFetch: api.apiFetch,
  parseJsonResponse: async (res: Response) => res.json(),
}));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));

import FallbackChainButton from './FallbackChainButton.svelte';
import { fallbackChainStore } from '$lib/stores/fallback-chain.svelte';
import type { ModelPickerOption } from '$lib/utils/model-picker-options';

const OPTIONS: ModelPickerOption[] = [
  {
    provider: 'openai',
    model: 'gpt-5',
    name: 'GPT-5',
    value: 'openai:gpt-5',
    label: '(OpenAI) GPT-5',
  },
];

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200 });
}

function serve(chat: unknown) {
  api.apiFetch.mockImplementation(async (url: string) =>
    url === '/api/agent/fallback-chain'
      ? json({
          ok: true,
          data: {
            chains: {
              default: {
                ...createEmptyFallbackChain(),
                steps: [
                  { provider: 'openai', model: 'gpt-5' },
                  { provider: 'openai', model: 'gpt-4.1' },
                ],
                stepStatuses: ['ready', 'ready'],
              },
            },
          },
        })
      : json({ ok: true, data: { chain: chat } }),
  );
}

function renderButton(sessionId = 'chat-a') {
  return render(FallbackChainButton, {
    sessionId,
    primaryValue: 'anthropic:opus',
    primaryLabel: 'Opus',
    primaryProvider: 'anthropic',
    options: OPTIONS,
  });
}

beforeEach(() => {
  fallbackChainStore.reset();
  api.apiFetch.mockReset();
});
afterEach(() => cleanup());

describe('FallbackChainButton', () => {
  it('shows the count of fallbacks the chat inherits', async () => {
    serve(null);
    renderButton();
    await vi.waitFor(() => expect(screen.getByTestId('fallback-count').textContent).toBe('+2'));
    const trigger = screen.getByTestId('fallback-chain-trigger');
    expect(trigger.getAttribute('title')).toContain('Opus then 2 fallbacks');
  });

  it('briefly shows the step the open chat hopped to, and only for that chat', async () => {
    serve(null);
    renderButton('chat-a');
    await vi.waitFor(() => expect(screen.getByTestId('fallback-count')).toBeTruthy());
    fallbackChainStore.noteHop('chat-b', {
      messageId: 'm',
      fromModel: 'opus',
      toModel: 'gpt-5',
      reason: 'rate_limit',
      stepIndex: 0,
    });
    flushSync();
    expect(screen.queryByTestId('fallback-now-on')).toBeNull();
    fallbackChainStore.noteHop('chat-a', {
      messageId: 'm',
      fromModel: 'opus',
      toModel: 'gpt-5',
      toProvider: 'openai',
      reason: 'usage_limit',
      stepIndex: 1,
    });
    flushSync();
    expect(screen.getByTestId('fallback-now-on').textContent).toBe(
      'Now on GPT-5 via openai · step 2',
    );
    fallbackChainStore.clearHop('chat-a');
    flushSync();
    expect(screen.queryByTestId('fallback-now-on')).toBeNull();
  });

  it('opens on this chat even when it inherits, with the primary model on top', async () => {
    serve(null);
    renderButton();
    await vi.waitFor(() => expect(screen.getByTestId('fallback-count')).toBeTruthy());
    await fireEvent.click(screen.getByTestId('fallback-chain-trigger'));
    expect(screen.getByRole('radio', { name: 'This chat' }).getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.getByTestId('fallback-primary').textContent).toContain('Opus');
    expect(screen.getAllByTestId('fallback-step')).toHaveLength(2);
    await fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    expect(screen.getByRole('radio', { name: /Worker/ })).toBeTruthy();
  });

  it('opens on this chat when it has its own chain, and cannot pick it before a chat exists', async () => {
    serve({
      ...createEmptyFallbackChain(),
      steps: [{ provider: 'openai', model: 'gpt-5' }],
      stepStatuses: ['ready'],
    });
    renderButton();
    await vi.waitFor(() => expect(screen.getByTestId('fallback-count').textContent).toBe('+1'));
    await fireEvent.click(screen.getByTestId('fallback-chain-trigger'));
    expect(screen.getByRole('radio', { name: 'This chat' }).getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(screen.getByRole('button', { name: 'Use default chain' })).toBeTruthy();
    cleanup();

    renderButton('');
    await fireEvent.click(screen.getByTestId('fallback-chain-trigger'));
    expect(screen.getByRole('radio', { name: 'This chat' }).hasAttribute('disabled')).toBe(true);
  });

  it('closes on Escape', async () => {
    serve(null);
    renderButton();
    await fireEvent.click(screen.getByTestId('fallback-chain-trigger'));
    expect(screen.getByTestId('fallback-popover')).toBeTruthy();
    await fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByTestId('fallback-popover')).toBeNull();
  });
});
