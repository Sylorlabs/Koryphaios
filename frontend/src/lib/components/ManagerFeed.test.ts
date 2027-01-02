import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  removeEntries: vi.fn(),
  deleteEntry: vi.fn(),
  sessionStore: { activeSessionId: 'session-1' },
  isLoadingSession: false,
  isReplaying: false,
  feed: [] as Array<Record<string, unknown>>,
}));

vi.mock('$lib/stores/websocket.svelte', () => ({
  wsStore: {
    get groupedFeed() {
      return mocks.feed;
    },
    managerStatus: 'idle',
    get isLoadingSession() {
      return mocks.isLoadingSession;
    },
    removeEntries: mocks.removeEntries,
  },
}));

vi.mock('$lib/stores/sessions.svelte', () => ({
  sessionStore: mocks.sessionStore,
}));

vi.mock('$lib/stores/feed.svelte', () => ({
  feedStore: {
    sessionId: 'session-1',
    deleteEntry: mocks.deleteEntry,
    isReplayingSession: () => mocks.isReplaying,
  },
}));

vi.mock('$lib/stores/toast.svelte', () => ({
  toastStore: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

vi.mock('$lib/stores/auth.svelte', () => ({
  authStore: { token: undefined },
}));

vi.mock('$lib/stores/project.svelte', () => ({
  // ManagerFeed's empty-state (with the suggestion cards and the Pro
  // Tips/Workflow panels the test exercises) only renders once the project
  // store reports a ready workspace. Tests that don't care about project
  // state must still supply a non-empty `currentPath` so the empty state
  // appears instead of the perpetual "Loading workspace…" placeholder.
  projectStore: {
    currentPath: '/tmp/project',
    workspaceRoot: '/tmp',
    revision: 1,
    scope: 'project',
    setScope: vi.fn(),
  },
  projectDisplayName: (path: string) => path.split('/').at(-1) ?? path,
}));

vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/api.svelte', () => ({ apiFetch: vi.fn(), parseJsonResponse: vi.fn() }));

const autoScroll = vi.hoisted(() => ({
  follow: true,
  hasContentBelow: false,
  unseenCount: 0,
  attach: vi.fn(),
  requestPin: vi.fn(),
  notifyNewEntry: vi.fn(),
  jumpToBottom: vi.fn(),
  setFollow: vi.fn(),
  setSuspended: vi.fn(),
}));

vi.mock('$lib/utils/autoscroll.svelte', () => ({
  createAutoScroll: () => autoScroll,
}));

import ManagerFeed from './ManagerFeed.svelte';
import { desktopCustomization } from '$lib/stores/desktop-customization.svelte';
import { welcomePreferencesStore } from '$lib/stores/welcome-preferences.svelte';

const BACKGROUND = {
  source: 'data:image/png;base64,aGk=',
  fit: 'cover' as const,
  position: 'center' as const,
  opacity: 1,
};

describe('ManagerFeed suggestion controls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isLoadingSession = false;
    mocks.isReplaying = false;
    mocks.feed = [];
    welcomePreferencesStore.setBackground(undefined);
  });

  it('shows the chat loading surface instead of empty-chat suggestions while history loads', () => {
    mocks.isLoadingSession = true;
    render(ManagerFeed);
    expect(screen.getByRole('status').textContent).toContain('Loading chat');
    expect(
      screen.queryByRole('button', { name: 'Load Map the codebase into composer' }),
    ).toBeNull();
  });

  it('keeps customized welcome copy visible when suggestions are hidden', () => {
    const revision = desktopCustomization.state.revision + 1;
    desktopCustomization.apply({
      revision,
      current: { home: { title: 'Welcome aboard', subtitle: 'All systems ready', suggestions: false } },
    });
    try {
      render(ManagerFeed);
      expect(screen.getByRole('heading', { name: 'Welcome aboard' })).toBeTruthy();
      expect(screen.getByText('All systems ready')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Load Map the codebase into composer' })).toBeNull();
    } finally {
      desktopCustomization.apply({ revision: revision + 1, current: {} });
    }
  });

  it('starts bottom-anchored and covers the transcript until it has landed', async () => {
    mocks.feed = [
      {
        id: 'entry-1',
        timestamp: Date.now(),
        type: 'content',
        agentId: 'agent-1',
        agentName: 'Agent',
        glowClass: '',
        text: 'hello there',
      },
    ];
    const { container } = render(ManagerFeed);

    // A parked position from the previous chat must not make this one paint
    // from the top and then crawl down to the bottom.
    expect(autoScroll.setFollow).toHaveBeenCalledWith(true);
    // The list is mounted underneath but hidden until its rows stop measuring.
    expect(screen.getByText('hello there')).toBeTruthy();
    expect(container.querySelector('.chat-loading.cover')).not.toBeNull();

    await waitFor(() => expect(container.querySelector('.chat-loading.cover')).toBeNull());
    expect(screen.getByText('hello there')).toBeTruthy();
  });

  it('does not hold the transcript cover for a replay burst once landed', async () => {
    mocks.feed = [
      {
        id: 'entry-1',
        timestamp: Date.now(),
        type: 'content',
        agentId: 'agent-1',
        agentName: 'Agent',
        glowClass: '',
        text: 'hello there',
      },
    ];
    mocks.isReplaying = true;
    const { container } = render(ManagerFeed);

    // Replayed events fold without touching the visible rows and merge in one
    // settle at the burst's end, so the reader is not kept behind a spinner
    // for the remainder of the log.
    await waitFor(() => expect(container.querySelector('.chat-loading.cover')).toBeNull());
  });

  it('keeps load and edit actions as sibling buttons with independent behavior', async () => {
    const onUseSuggestion = vi.fn();
    const { container } = render(ManagerFeed, { props: { onUseSuggestion } });

    const load = screen.getByRole('button', { name: 'Load Map the codebase into composer' });
    const edit = screen.getByRole('button', { name: 'Edit Map the codebase' });
    expect(load.contains(edit)).toBe(false);
    expect(container.querySelector('button button, [role="button"] button')).toBeNull();

    await fireEvent.click(load);
    expect(onUseSuggestion).toHaveBeenCalledWith(
      expect.stringContaining('Inspect this project and summarize the architecture'),
    );

    await fireEvent.click(edit);
    expect(screen.getByRole('textbox')).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'Load Map the codebase into composer' }),
    ).toBeNull();
    expect(container.querySelector('button button, [role="button"] button')).toBeNull();
  });
});

describe('ManagerFeed home background', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isLoadingSession = false;
    mocks.isReplaying = false;
    mocks.feed = [];
    welcomePreferencesStore.setBackground(undefined);
  });

  it('renders the home background layer for an empty feed', () => {
    welcomePreferencesStore.setBackground({ ...BACKGROUND });
    const { container } = render(ManagerFeed);
    expect(container.querySelector('.welcome-background-layer')).not.toBeNull();
  });

  it('keeps the home background mounted after the feed has entries', () => {
    welcomePreferencesStore.setBackground({ ...BACKGROUND });
    mocks.feed = [
      {
        id: 'entry-1',
        timestamp: Date.now(),
        type: 'content',
        agentId: 'agent-1',
        agentName: 'Agent',
        glowClass: '',
        text: 'hello there',
      },
    ];
    const { container } = render(ManagerFeed);
    // Invoking a prompt populates the feed; it must not reset the user's
    // selected background.
    expect(screen.getByText('hello there')).toBeTruthy();
    expect(container.querySelector('.welcome-background-layer')).not.toBeNull();
    expect(container.querySelector('.welcome-background')).toHaveAttribute(
      'src',
      BACKGROUND.source,
    );
  });
  it('renders one compare card after the row that finished a compare group', () => {
    const attempt = (id: string, n: number, model: string) => ({
      id,
      timestamp: Date.now() + n,
      type: 'tool_result',
      agentId: 'kory-manager',
      agentName: 'Kory',
      glowClass: '',
      text: '',
      metadata: {
        sessionId: 'session-1',
        toolCall: {
          id: `call-${id}`,
          name: 'delegate_to_worker',
          input: { task: 'Auth', model, worktree: true, compare: { groupId: 'auth' } },
        },
        toolResult: {
          callId: `call-${id}`,
          name: 'delegate_to_worker',
          output: `[compare auth · attempt ${n} · ${model}]\nDone by ${model}`,
          isError: false,
          durationMs: 2_000,
        },
      },
    });
    mocks.feed = [attempt('a1', 1, 'openai:gpt-5'), attempt('a2', 2, 'xai:grok')];
    render(ManagerFeed);
    const cards = screen.getAllByTestId('compare-results-card');
    expect(cards).toHaveLength(1);
    expect(cards[0].getAttribute('data-group-id')).toBe('auth');
    expect(cards[0].textContent).toContain('openai:gpt-5');
    expect(cards[0].textContent).toContain('xai:grok');
  });
});

describe('ManagerFeed worked-for collapse and response checkpoints', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isLoadingSession = false;
    mocks.isReplaying = false;
    mocks.feed = [];
    welcomePreferencesStore.setBackground(undefined);
  });

  it('collapses completed turn work behind Worked for and expands on click', async () => {
    mocks.feed = [
      {
        id: 'u1',
        timestamp: 1_000,
        type: 'user_message',
        agentId: 'user',
        agentName: 'You',
        glowClass: '',
        text: 'Refactor the feed',
      },
      {
        id: 'turn-m1-0',
        timestamp: 2_000,
        thinkingStartedAt: 2_000,
        durationMs: 3_000,
        thinkingFinalized: true,
        type: 'thinking',
        agentId: 'kory-manager',
        agentName: 'Kory',
        glowClass: 'glow-kory',
        text: 'Reading feed components',
        metadata: { sessionId: 'session-1', turnMessageId: 'm1', turnCompleted: true, turnCompletedAt: 16_000 },
      },
      {
        id: 'turn-m1-1',
        timestamp: 6_000,
        type: 'content',
        agentId: 'kory-manager',
        agentName: 'Kory',
        glowClass: 'glow-kory',
        text: 'Let me check one more file before editing.',
        metadata: { sessionId: 'session-1', turnMessageId: 'm1', turnCompleted: true, turnCompletedAt: 16_000 },
      },
      {
        id: 'turn-m1-2',
        timestamp: 9_000,
        type: 'tool_result',
        agentId: 'kory-manager',
        agentName: 'Kory',
        glowClass: 'glow-kory',
        text: 'Tool result (2000ms): ok',
        metadata: {
          sessionId: 'session-1',
          turnMessageId: 'm1',
          turnCompleted: true,
          turnCompletedAt: 16_000,
          toolCall: { id: 'c1', name: 'read_file', input: { path: 'a.ts' } },
          toolResult: { callId: 'c1', name: 'read_file', output: 'ok', isError: false, durationMs: 2_000 },
        },
      },
      {
        id: 'turn-m1-3',
        timestamp: 14_000,
        type: 'content',
        agentId: 'kory-manager',
        agentName: 'Kory',
        glowClass: 'glow-kory',
        text: 'Done! The feed refactor is complete.',
        metadata: { sessionId: 'session-1', turnMessageId: 'm1', turnCompleted: true, turnCompletedAt: 16_000 },
      },
    ];

    render(ManagerFeed);

    const toggle = screen.getByRole('button', { name: /Worked for 14s/i });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText('Done! The feed refactor is complete.')).toBeTruthy();
    expect(screen.queryByText('Let me check one more file before editing.')).toBeNull();

    await fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Let me check one more file before editing.')).toBeTruthy();

    await fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Let me check one more file before editing.')).toBeNull();
  });

  it('shows left-side checkpoint ticks only for completed final responses and jumps on click', async () => {
    mocks.feed = [
      {
        id: 'u1',
        timestamp: 1_000,
        type: 'user_message',
        agentId: 'user',
        agentName: 'You',
        glowClass: '',
        text: 'First question',
      },
      {
        id: 'turn-m1-0',
        timestamp: 2_000,
        type: 'content',
        agentId: 'kory-manager',
        agentName: 'Kory',
        glowClass: 'glow-kory',
        text: 'Thinking out loud before a tool...',
        metadata: { sessionId: 'session-1', turnMessageId: 'm1', turnCompleted: true, turnCompletedAt: 8_000 },
      },
      {
        id: 'turn-m1-1',
        timestamp: 4_000,
        type: 'tool_result',
        agentId: 'kory-manager',
        agentName: 'Kory',
        glowClass: 'glow-kory',
        text: 'Tool result',
        metadata: {
          sessionId: 'session-1',
          turnMessageId: 'm1',
          turnCompleted: true,
          turnCompletedAt: 8_000,
          toolCall: { id: 'c1', name: 'grep', input: { pattern: 'foo' } },
          toolResult: { callId: 'c1', name: 'grep', output: 'match', isError: false, durationMs: 1_000 },
        },
      },
      {
        id: 'turn-m1-2',
        timestamp: 7_000,
        type: 'content',
        agentId: 'kory-manager',
        agentName: 'Kory',
        glowClass: 'glow-kory',
        text: 'First final answer.',
        metadata: { sessionId: 'session-1', turnMessageId: 'm1', turnCompleted: true, turnCompletedAt: 8_000 },
      },
      {
        id: 'u2',
        timestamp: 10_000,
        type: 'user_message',
        agentId: 'user',
        agentName: 'You',
        glowClass: '',
        text: 'Second question',
      },
      {
        id: 'turn-m2-0',
        timestamp: 11_000,
        type: 'content',
        agentId: 'kory-manager',
        agentName: 'Kory',
        glowClass: 'glow-kory',
        text: 'Second final answer.',
        metadata: { sessionId: 'session-1', turnMessageId: 'm2', turnCompleted: true, turnCompletedAt: 12_000 },
      },
      {
        id: 'turn-live-0',
        timestamp: 15_000,
        type: 'content',
        agentId: 'kory-manager',
        agentName: 'Kory',
        glowClass: 'glow-kory',
        text: 'Still streaming live...',
        metadata: { sessionId: 'session-1', turnMessageId: 'm-live' },
      },
    ];

    render(ManagerFeed);

    await waitFor(() => {
      expect(screen.getAllByTestId('response-checkpoint-tick')).toHaveLength(2);
    });

    const ticks = screen.getAllByTestId('response-checkpoint-tick');
    await fireEvent.mouseEnter(ticks[0]);
    const popover = screen.getByTestId('response-checkpoint-popover');
    expect(popover.textContent).toContain('Response #1');
    expect(popover.textContent).toContain('First final answer.');
    expect(popover.textContent).toContain('Worked for 6s');

    await fireEvent.click(ticks[0]);
    expect(autoScroll.setFollow).toHaveBeenCalledWith(false);
  });
});
