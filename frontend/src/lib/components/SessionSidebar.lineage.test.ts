// Sidebar lineage: forks and agent-created chats nest under their source chat.
import { fireEvent, render, screen } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = {
  id: string;
  title: string;
  updatedAt: number;
  workingDirectory: string;
  messageCount: number;
  totalCost: number;
  forkedFromSessionId?: string;
  forkMergedAt?: number;
  createdByAgent?: { sessionId: string; agentId: string };
};

const session: Row = {
  id: 'session-2',
  title: 'Accessibility review',
  updatedAt: Date.now(),
  workingDirectory: '/tmp/project',
  messageCount: 2,
  totalCost: 0,
};

const mocks = vi.hoisted(() => ({
  billingApiFetch: vi.fn(),
  deviceStore: { openCreator: vi.fn(), closeChat: vi.fn(), chats: [], activeChat: null },
  sessionStore: {
    activeSessionId: 'session-1',
    sessions: [] as (typeof session)[],
    groupedSessions: [] as Array<{ label: string; sessions: (typeof session)[] }>,
    filteredSessions: [] as (typeof session)[],
    archivedSessions: [] as (typeof session)[],
    archivedError: null as string | null,
    searchQuery: '',
    newChat: vi.fn(),
    createSession: vi.fn(),
    fetchMessages: vi.fn(),
    renameSession: vi.fn(),
    archiveSession: vi.fn(async () => true),
    fetchArchivedSessions: vi.fn(async () => true),
    deleteSession: vi.fn(),
    deleteAllSessions: vi.fn(),
    // SessionSidebar's mount-time $effect calls sessionsForProject(path) when
    // a project becomes ready. The mock previously omitted this method and the
    // component crashed on first render, so add a default empty result here.
    sessionsForProject: vi.fn(() => [] as (typeof session)[]),
  },
  projectStore: {
    currentPath: '/tmp/project',
    displayName: 'project',
    scope: 'project' as const,
    workspaceRoot: null as string | null,
    workspaceProjects: [] as Array<{ path: string; name: string; modifiedAt: number }>,
    hiddenProjects: [] as string[],
    openedProjects: [] as string[],
    isProjectHidden(path: string) {
      return this.hiddenProjects.includes(path);
    },
    isProjectOpened(path: string) {
      return this.openedProjects.includes(path);
    },
    setScope: vi.fn(),
  },
  projectIdentityProjection: (entry: { path: string; name: string; modifiedAt: number }) => ({
    identity: { id: `path:${entry.path}`, name: entry.name, icon: { mode: 'automatic' as const } },
    icon: {
      mode: 'monogram' as const,
      value: entry.name.slice(0, 2).toUpperCase(),
      color: 'accent' as const,
    },
  }),
}));

vi.mock('$lib/stores/sessions.svelte', () => ({ sessionStore: mocks.sessionStore }));
vi.mock('$lib/stores/devices.svelte', () => ({ deviceStore: mocks.deviceStore }));
vi.mock('$lib/api.svelte', () => ({ apiFetch: mocks.billingApiFetch, parseJsonResponse: vi.fn() }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/stores/websocket.svelte', () => ({
  wsStore: {
    pendingPermissions: [],
    koryPhase: '',
    getManagerStatusForSession: vi.fn(() => 'idle'),
    getAgentStatusesForSession: vi.fn(() => []),
    isSessionRunning: vi.fn(() => false),
    loadSessionMessages: vi.fn(),
  },
}));
vi.mock('$lib/stores/project.svelte', () => ({
  projectStore: mocks.projectStore,
  projectDisplayName: (path: string) => path.split('/').at(-1) ?? path,
  projectIdentityProjection: mocks.projectIdentityProjection,
}));
vi.mock('$lib/stores/collaboration.svelte', () => ({
  collaborationStore: {
    activeJoinedSession: null,
    joinedSessions: [],
    closeJoinedSession: vi.fn(),
    openJoinedSession: vi.fn(),
    leaveJoinedSession: vi.fn(),
  },
}));
vi.mock('$lib/stores/goals.svelte', () => ({
  goalStore: { goals: [], refresh: vi.fn(), selectedGoalId: null },
}));
vi.mock('$lib/stores/goal-display.svelte', () => ({
  goalDisplayStore: { composer: true, update: vi.fn() },
}));
vi.mock('$lib/utils/now-signal.svelte', () => ({
  useNow: () => ({ now: Date.now(), unsubscribe: vi.fn() }),
}));
vi.mock('$lib/demo-flags', () => ({ isFullDemo: false, isGuidedDemo: false, isPublicPreview: false, PUBLIC_PREVIEW_NOTICE: '' }));

import SessionSidebar from './SessionSidebar.svelte';

function chat(id: string, title: string, extra: Partial<Row> = {}): Row {
  return { ...session, id, title, updatedAt: Date.now(), ...extra };
}

function setSessions(list: Row[]) {
  mocks.sessionStore.sessions = list;
  mocks.sessionStore.filteredSessions = list;
  mocks.sessionStore.groupedSessions = [{ label: 'Today', sessions: list }];
}

function rowFor(title: string): HTMLElement {
  return screen
    .getByRole('button', { name: `Open session ${title}` })
    .closest('.session-row') as HTMLElement;
}

describe('SessionSidebar lineage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mocks.sessionStore.activeSessionId = 'another-chat';
    mocks.billingApiFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, sessions: {} }),
    } as Response);
    mocks.projectStore.currentPath = '/tmp/project';
    mocks.projectStore.workspaceRoot = null;
    mocks.projectStore.workspaceProjects = [];
  });

  it('nests forks and agent-created chats under their source with a glyph, and collapses them', async () => {
    setSessions([
      chat('fork-1', 'Try the other approach', { forkedFromSessionId: 'root' }),
      chat('root', 'Plan the release'),
      chat('agent-1', 'Research subtask', {
        createdByAgent: { sessionId: 'root', agentId: 'kory-manager' },
      }),
    ]);
    render(SessionSidebar);

    expect(rowFor('Plan the release').dataset.lineageDepth).toBe('0');
    expect(rowFor('Try the other approach').dataset.lineageDepth).toBe('1');
    expect(rowFor('Research subtask').dataset.lineageDepth).toBe('1');
    expect(
      rowFor('Try the other approach').querySelector('[data-testid="lineage-glyph-fork"]'),
    ).not.toBeNull();
    expect(
      rowFor('Research subtask').querySelector('[data-testid="lineage-glyph-agent"]'),
    ).not.toBeNull();

    // The source is listed before its children, children in their own order.
    const titles = [...document.querySelectorAll('.session-row')].map((row) =>
      row.querySelector('.session-copy .truncate')?.textContent?.trim(),
    );
    expect(titles).toEqual(['Plan the release', 'Try the other approach', 'Research subtask']);

    const toggle = screen.getByRole('button', {
      name: 'Hide 2 chats branched from Plan the release',
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await fireEvent.click(toggle);
    expect(
      screen.queryByRole('button', { name: 'Open session Try the other approach' }),
    ).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open session Research subtask' })).toBeNull();
    // Collapsing never opens the chat.
    expect(mocks.sessionStore.activeSessionId).toBe('another-chat');

    await fireEvent.click(
      screen.getByRole('button', { name: 'Show 2 chats branched from Plan the release' }),
    );
    expect(
      screen.getByRole('button', { name: 'Open session Try the other approach' }),
    ).toBeVisible();
  });

  it('never nests a fork under a source in another project', () => {
    mocks.projectStore.currentPath = '/tmp/project';
    setSessions([
      chat('root', 'Plan the release'),
      chat('fork-x', 'Elsewhere fork', {
        forkedFromSessionId: 'root',
        workingDirectory: '/tmp/other',
      }),
    ]);
    render(SessionSidebar);

    expect(rowFor('Elsewhere fork').dataset.lineageDepth).toBe('0');
    expect(screen.queryByRole('button', { name: /branched from Plan the release/ })).toBeNull();
    // It is still marked as a fork.
    expect(
      rowFor('Elsewhere fork').querySelector('[data-testid="lineage-glyph-fork"]'),
    ).not.toBeNull();
  });
});
