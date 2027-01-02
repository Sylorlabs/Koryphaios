import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, it, expect, vi } from 'vitest';
import { tick } from 'svelte';
import type { WSMessage } from '@koryphaios/shared';

const stub = vi.hoisted(() => ({
  fetchMessages: vi.fn(),
  openSession: vi.fn(),
  subscribe: vi.fn(),
  cancel: vi.fn(),
  waiting: false,
  busy: false,
  durableWrites: vi.fn(),
  controls: undefined as any,
  planning: false,
  compact: vi.fn(),
}));
vi.mock('$lib/stores/sessions.svelte', () => ({
  sessionStore: {
    get sessions() {
      return [
        {
          id: 'side',
          title: 'Review',
          composerControls: stub.controls,
          interactionMode: stub.planning ? 'plan' : 'act',
        },
      ];
    },
    handleSessionUpdate: vi.fn(),
    activeSessionId: 'main',
    getMessagePageInfo: () => undefined,
    fetchMessages: stub.fetchMessages,
    openSession: stub.openSession,
  },
}));
vi.mock('$lib/stores/websocket.svelte', () => ({
  wsStore: {
    subscribeToSession: stub.subscribe,
    cancelSession: stub.cancel,
    setYoloMode: vi.fn(),
    beginManagerContextPreview: vi.fn(),
    applyManagerContextPreview: vi.fn(),
    pendingPermissions: [],
    providers: [
      {
        name: 'anthropic',
        enabled: true,
        authenticated: true,
        adapterAvailable: true,
        models: ['Model', 'Next'],
        allAvailableModels: [
          { id: 'Model', name: 'Model' },
          { id: 'Next', name: 'Next' },
        ],
      },
    ],
    feed: [],
    contextUsage: { cachedInputTokens: 0, isReliable: false },
    getManagerStatusForSession: (id: string) =>
      id === 'side' && stub.waiting ? 'waiting_user' : 'waiting',
    isSessionBusy: (id: string) => id === 'side' && stub.busy,
    getSessionState: () => undefined,
  },
}));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/api.svelte', () => ({
  apiFetch: async (url: string, init?: RequestInit) => {
    if (url === '/api/sessions/side/composer-controls' && init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body));
      stub.durableWrites(body, new Headers(init.headers).get('X-Koryphaios-Session'));
      if (body.expectedRevision !== (stub.controls?.revision ?? 0)) {
        return { ok: false, json: async () => ({ ok: false, error: 'conflict' }) };
      }
      stub.controls = { ...body.selection, revision: body.expectedRevision + 1 };
      return {
        ok: true,
        json: async () => ({
          ok: true,
          data: { id: 'side', title: 'Review', composerControls: stub.controls },
        }),
      };
    }
    if (url === '/api/sessions/side/compact')
      stub.compact(
        JSON.parse(String(init?.body)),
        new Headers(init?.headers).get('X-Koryphaios-Session'),
      );
    return { ok: true, json: async () => ({ ok: true, data: [] }) };
  },
  parseJsonResponse: async () => ({ ok: true, data: {} }),
}));
vi.mock('$lib/utils/chat-markdown', () => ({ renderChatMarkdown: (text: string) => text }));
vi.mock('$lib/utils/html-sandbox', () => ({ fitHtmlSandboxes: () => ({ destroy: () => {} }) }));
vi.mock('$lib/utils/model-picker-options', async (importOriginal) => {
  const actual = await importOriginal<typeof import('$lib/utils/model-picker-options')>();
  return {
    ...actual,
    formatModelDisplayName: (model: string) => model,
  };
});
vi.mock('$lib/stores/theme.svelte', () => ({ theme: { renderKey: 'dark' } }));

import { composerControlSync } from '$lib/composer/composer-control-api';
import { saveComposerSessionState } from '$lib/stores/composer-session-state';
import { feedStore } from '$lib/stores/feed.svelte';
import { agentStore } from '$lib/stores/agents.svelte';
import WorkspaceSideChat from './WorkspaceSideChat.svelte';
function props() {
  return {
    sessionId: 'side',
    active: true,
    model: 'Parent model must not leak',
    onsend: vi.fn().mockResolvedValue(true),
    ontitle: vi.fn(),
  };
}
function delta(sessionId: string, content: string, sequence = 1) {
  feedStore.applyManagerTurnEvent(sessionId, {
    type: 'stream.delta',
    timestamp: 100 * sequence,
    sessionId,
    epoch: 1,
    sequence,
    payload: { agentId: 'kory-manager', messageId: 'answer', content },
  } as WSMessage);
}
beforeEach(() => {
  vi.clearAllMocks();
  // The side chat is now created with a copy of the parent settings in its own store.
  composerControlSync.forget('side');
  stub.controls = undefined;
  stub.planning = false;
  saveComposerSessionState('side', { model: 'anthropic:Model' });
  stub.waiting = stub.busy = false;
  stub.fetchMessages.mockReset().mockResolvedValue([]);
  feedStore.forgetSessionFeed('side');
  feedStore.activateSessionFeed('main');
});

it('reads the named chat live without activating it and replaces a persisted turn by id', async () => {
  const options = props();
  const { unmount } = render(WorkspaceSideChat, options);
  await screen.findByText('Side chat');
  expect(stub.subscribe).toHaveBeenCalledWith('side');
  expect(options.ontitle).toHaveBeenCalledWith('Review');
  delta('main', 'private main message');
  delta('side', 'First');
  await screen.findByText('First');
  delta('side', ' reply', 2);
  await screen.findByText('First reply');
  expect(screen.queryByText('private main message')).toBeNull();
  expect(feedStore.sessionId).toBe('main');
  unmount();
  stub.fetchMessages.mockResolvedValue([
    {
      id: 'answer',
      role: 'assistant',
      content: 'legacy',
      createdAt: 300,
      parts: [{ kind: 'text', text: 'Stored reply', startedAt: 100 }],
    },
  ]);
  render(WorkspaceSideChat, props());
  await screen.findByText('Stored reply');
  expect(screen.queryByText('First reply')).toBeNull();
  expect(screen.queryByText('legacy')).toBeNull();
});

it('exposes full composer controls and sends through the side chat session', async () => {
  const options = props();
  render(WorkspaceSideChat, options);
  await screen.findByText('Side chat');
  // Verify full composer parity (model, fallback chain, plan mode, permissions, worktree, critic, agent mode).
  expect(screen.getByTestId('composer-model-control')).toHaveTextContent('Model');
  expect(screen.getByTestId('composer-model-control')).not.toHaveTextContent(
    'Parent model must not leak',
  );
  expect(screen.getByTestId('fallback-chain-trigger')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Plan mode' })).toBeTruthy();
  expect(screen.getByRole('button', { name: /Permissions:/ })).toBeTruthy();
  expect(screen.getByTestId('composer-worktree-toggle')).toBeTruthy();
  expect(screen.getByRole('combobox', { name: 'Critic mode' })).toBeTruthy();
  expect(screen.getByRole('button', { name: /Agent mode:/ })).toBeTruthy();

  const input = screen.getByTestId('composer-input');
  await fireEvent.input(input, { target: { value: 'First draft' } });
  stub.fetchMessages.mockResolvedValue([
    { id: 'msg', role: 'user', content: 'First draft', createdAt: 10 },
  ]);
  await fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() =>
    expect(options.onsend).toHaveBeenCalledWith('First draft', expect.any(Function)),
  );
  await waitFor(() => expect(input).toHaveValue(''));
  expect(stub.durableWrites).toHaveBeenCalledWith(
    expect.objectContaining({
      expectedRevision: 0,
      selection: expect.objectContaining({ provider: 'anthropic', model: 'Model' }),
    }),
    'side',
  );
  await screen.findByText('First draft');

  options.onsend.mockResolvedValue(false);
  await fireEvent.input(input, { target: { value: 'Await consent' } });
  await fireEvent.click(screen.getByTestId('composer-primary-action'));
  await waitFor(() => expect(options.onsend).toHaveBeenCalledTimes(2));
  expect(input).toHaveValue('Await consent');
});

it('persists an explicit child model picker change before any message is sent', async () => {
  const options = props();
  const rendered = render(WorkspaceSideChat, options);
  await waitFor(() => expect(stub.controls?.model).toBe('Model'));
  await fireEvent.click(rendered.container.querySelector('.model-picker-trigger')!);
  await fireEvent.click(await screen.findByRole('button', { name: /Next/ }));
  await waitFor(() => expect(stub.controls?.model).toBe('Next'));
  expect(stub.controls.revision).toBe(2);
  expect(stub.durableWrites.mock.calls.every((call) => call[1] === 'side')).toBe(true);
  expect(options.onsend).not.toHaveBeenCalled();
});

it('keeps the draft and subscription when switching workspace tabs', async () => {
  const { rerender } = render(WorkspaceSideChat, props());
  const input = screen.getByTestId('composer-input');
  await fireEvent.input(input, { target: { value: 'Check this patch' } });
  await rerender({ active: false });
  await rerender({ active: true });
  expect(screen.getByTestId('composer-input')).toHaveValue('Check this patch');
  expect(stub.subscribe).toHaveBeenCalledTimes(1);
});

it('does not ask for user input when a provider or terminal is pending', async () => {
  stub.busy = true;
  render(WorkspaceSideChat, props());
  expect(await screen.findByText('Working…')).toBeVisible();
  expect(screen.queryByText(/Waiting for your input/)).toBeNull();
});

it('opens and stops only the waiting side session', async () => {
  stub.waiting = stub.busy = true;
  render(WorkspaceSideChat, props());
  await fireEvent.click(screen.getByRole('button', { name: 'Open chat' }));
  expect(stub.openSession).toHaveBeenCalledWith('side');
  await fireEvent.click(screen.getByRole('button', { name: 'Stop current turn' }));
  expect(stub.cancel).toHaveBeenCalledWith('side');
});

it('retries history errors and ignores late results from a previous session', async () => {
  stub.fetchMessages.mockRejectedValueOnce(new Error('Offline'));
  const { rerender } = render(WorkspaceSideChat, props());
  await screen.findByRole('alert');
  let resolve!: (value: unknown) => void;
  stub.fetchMessages.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await rerender({ sessionId: 'next' });
  await screen.findByText('Side chat');
  resolve([{ id: 'late', role: 'user', content: 'Other chat', createdAt: 1 }]);
  await waitFor(() => expect(stub.subscribe).toHaveBeenCalledWith('next'));
  expect(screen.queryByText('Other chat')).toBeNull();
});

it('opens only the side chat plan from its own live manager transcript', async () => {
  stub.planning = true;
  // This test reuses a synthetic event id and sequence; reset only its parent lane.
  feedStore.forgetSessionFeed('main');
  expect(feedStore.sessionId).toBe('main');
  expect(feedStore.feed).toHaveLength(0);
  const { container } = render(WorkspaceSideChat, props());
  // Match the actual named panel, as the workspace-tabs browser fixture does.
  const sidePlan = () => container.querySelector('[aria-label="Side chat plan"]');
  await screen.findByText('Side chat');
  const openPlan = screen.getByRole('button', { name: 'View side chat plan' });
  expect(openPlan.getAttribute('aria-expanded')).toBe('false');
  // Prove the selector can find a rendered panel before asserting its absence.
  await fireEvent.click(openPlan);
  expect(sidePlan()).not.toBeNull();
  await fireEvent.click(screen.getByRole('button', { name: 'Back to side chat' }));
  expect(sidePlan()).toBeNull();

  const parentPlan = '## Plan\nParent private plan\n<!-- KORY_PLAN_OPEN -->';
  delta('main', parentPlan);
  // Prove this exact source text and open marker reached the parent feed.
  await waitFor(() => {
    expect(feedStore.sessionId).toBe('main');
    expect(feedStore.feed.some((row) => row.type === 'content' && row.text === parentPlan)).toBe(true);
  });
  await tick();
  expect(sidePlan()).toBeNull();
  expect(screen.getByRole('button', { name: 'View side chat plan' }).getAttribute('aria-expanded')).toBe('false');
  delta('side', '## Plan\nChild private plan\n<!-- KORY_PLAN_OPEN -->');
  await screen.findByRole('button', { name: 'Back to side chat' });
  expect(sidePlan()).not.toBeNull();
  expect(screen.getByText(/Child private plan/)).toBeTruthy();
  expect(screen.queryByText(/Parent private plan/)).toBeNull();
  expect(feedStore.sessionId).toBe('main');
  await fireEvent.click(screen.getByRole('button', { name: 'Back to side chat' }));
  expect(sidePlan()).toBeNull();
  expect(screen.getByRole('button', { name: 'View side chat plan' })).toBeTruthy();
});

it('renders the shared child-only context and refuses unpinned side compaction', async () => {
  agentStore.beginManagerContextPreview('main', 'anthropic', 'Next', 100_000);
  agentStore.beginManagerContextPreview('side', 'anthropic', 'Model', 200_000);
  agentStore.updateUsage('main', 'kory-manager', {
    provider: 'anthropic',
    model: 'Next',
    usageKnown: true,
    contextKnown: true,
    contextWindow: 100_000,
    tokensUsed: 99_000,
  } as any);
  agentStore.updateUsage('side', 'kory-manager', {
    provider: 'anthropic',
    model: 'Model',
    usageKnown: true,
    contextKnown: true,
    contextWindow: 200_000,
    tokensUsed: 23_000,
  } as any);
  render(WorkspaceSideChat, props());
  const bar = await screen.findByRole('group', { name: 'Context window usage' });
  expect(bar).toHaveTextContent('23.0k / 200.0k');
  expect(bar).not.toHaveTextContent('99.0k');
  const compact = screen.getByRole('button', { name: 'Compact context' });
  expect(compact).toBeDisabled();
  expect(compact).toHaveAttribute('title', expect.stringContaining('selected account'));
  await fireEvent.click(compact);
  expect(stub.compact).not.toHaveBeenCalled();
  expect(feedStore.sessionId).toBe('main');
});
