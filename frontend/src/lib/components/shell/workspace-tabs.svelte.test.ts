import { describe, expect, it, vi } from 'vitest';
import { flushSync } from 'svelte';
import {
  useWorkspaceTabs,
  requestsPlanOpen,
  sessionPlanFeed,
  workspacePlan,
} from './workspace-tabs.svelte';
import type { AgentRailState } from './useAgentRail.svelte';

function setup(persistence?: Parameters<typeof useWorkspaceTabs>[6]) {
  let selectedAgentId = $state('');
  let sessionId = $state('session-1');
  let planKey = $state('');
  let planRequest = $state('');
  const rail = {
    get selectedAgentId() {
      return selectedAgentId;
    },
    get selectedAgent() {
      return selectedAgentId ? { id: selectedAgentId } : null;
    },
    clearSelection: vi.fn(() => {
      selectedAgentId = '';
    }),
  } as unknown as AgentRailState;

  let tabs!: ReturnType<typeof useWorkspaceTabs>;
  let sideSerial = 0;
  const cleanup = $effect.root(() => {
    tabs = useWorkspaceTabs(
      rail,
      () => sessionId,
      () => planKey,
      async () => 'side-' + ++sideSerial,
      () => {},
      () => planRequest,
      persistence,
    );
  });
  flushSync();
  return {
    tabs,
    cleanup,
    plan(key: string, request = key) {
      planKey = key;
      planRequest = request;
      flushSync();
    },
    agent(id: string) {
      selectedAgentId = id;
      flushSync();
    },
    session(id: string) {
      selectedAgentId = '';
      sessionId = id;
      planKey = '';
      planRequest = '';
      flushSync();
    },
  };
}

it('keeps PR details in one Changes tab, remembers its section per chat, and schedules are separate', async () => {
  const { tabs, cleanup, session } = setup();
  try {
    tabs.openChanges('pull-request');
    const changeId = tabs.selected!.id;
    expect(tabs.selected).toMatchObject({ kind: 'changes', changesSection: 'pull-request' });
    await tabs.open('schedules');
    expect(tabs.selected?.kind).toBe('schedules');
    expect(tabs.tabs.filter((tab) => tab.kind === 'changes')).toHaveLength(1);
    tabs.select(changeId);
    expect(tabs.selected?.changesSection).toBe('pull-request');
    session('session-2');
    await tabs.open('changes');
    expect(tabs.selected?.changesSection).toBe('files');
    session('session-1');
    expect(tabs.selected?.changesSection).toBe('pull-request');
    await tabs.open('changes');
    expect(tabs.selected).toMatchObject({ id: changeId, changesSection: 'files' });
  } finally {
    cleanup();
  }
});

describe('workspace tabs full-view persistence', () => {
  it('does not propagate the old global full-view preference into new panes', async () => {
    localStorage.setItem('koryphaios-workspace-full-view', '1');
    const { tabs, cleanup } = setup();
    try {
      await tabs.open('chat');
      expect(tabs.expanded).toBe(false);
      tabs.toggleFull();
      expect(tabs.expanded).toBe(true);
      await tabs.open('chat');
      expect(tabs.expanded).toBe(false);
    } finally {
      cleanup();
      localStorage.removeItem('koryphaios-workspace-full-view');
    }
  });
  it('restores the selected side chat without expanding unrelated chats or Main', async () => {
    const { tabs, cleanup, session } = setup();
    try {
      await tabs.open('chat');
      const a = tabs.selected!.id;
      expect(tabs.expanded).toBe(false);
      tabs.toggleFull();
      expect(tabs.expanded).toBe(true);

      await tabs.open('chat');
      const b = tabs.selected!.id;
      expect(b).not.toBe(a);
      expect(tabs.expanded).toBe(false);
      tabs.select(a);
      expect(tabs.expanded).toBe(true);
      tabs.select(b);
      expect(tabs.expanded).toBe(false);
      tabs.toggleFull();
      tabs.select(a);
      tabs.toggleFull();
      tabs.select(b);
      expect(tabs.expanded).toBe(true);

      tabs.main();
      expect(tabs.openPane).toBe(false);
      expect(tabs.expanded).toBe(false);
      tabs.toggleFull();
      expect(tabs.expanded).toBe(false);
      tabs.select(b);
      expect(tabs.expanded).toBe(true);

      session('session-2');
      expect(tabs.tabs).toHaveLength(0);
      expect(tabs.expanded).toBe(false);
      await tabs.open('chat');
      expect(tabs.expanded).toBe(false);

      session('session-1');
      expect(tabs.selected?.id).toBe(b);
      expect(tabs.expanded).toBe(true);
      tabs.select(a);
      expect(tabs.expanded).toBe(false);
      tabs.select(b);
      tabs.close(b);
      expect(tabs.expanded).toBe(false);
      await tabs.open('chat');
      expect(tabs.expanded).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('keeps agent expansion separate by parent session and agent identity', async () => {
    const { tabs, cleanup, agent, session } = setup();
    try {
      await tabs.open('chat');
      const a = tabs.selected!.id;
      tabs.toggleFull();
      agent('worker');
      expect(tabs.expanded).toBe(false);
      tabs.toggleFull();
      agent('other-worker');
      expect(tabs.expanded).toBe(false);
      agent('worker');
      expect(tabs.expanded).toBe(true);
      tabs.select(a);
      expect(tabs.expanded).toBe(true);
      tabs.toggleFull();
      agent('worker');
      expect(tabs.expanded).toBe(true);
      session('session-2');
      agent('worker');
      expect(tabs.expanded).toBe(false);
      session('session-1');
      agent('worker');
      expect(tabs.expanded).toBe(true);
      tabs.toggleFull();
      tabs.main();
      agent('worker');
      expect(tabs.expanded).toBe(false);
    } finally {
      cleanup();
    }
  });
});

it('reveals only the originating main pane and never replaces a selected side tab', async () => {
  const { tabs, cleanup, session, plan } = setup();
  try {
    plan('plan-one');
    expect(tabs.selected?.kind).toBe('plan');
    tabs.close(tabs.selected!.id);
    plan('plan-one');
    expect(tabs.selected).toBeUndefined();
    await tabs.open('chat');
    const child = tabs.selected!.id;
    plan('plan-two');
    expect(tabs.selected?.id).toBe(child);
    expect(tabs.tabs.some((t) => t.kind === 'plan')).toBe(true);
    session('session-2');
    expect(tabs.tabs).toHaveLength(0);
    plan('plan-other');
    expect(tabs.selected?.kind).toBe('plan');
    session('session-1');
    expect(tabs.selected?.id).toBe(child);
  } finally {
    cleanup();
  }
});
it('requires an assistant plan directive outside a code fence', () => {
  const row = {
    type: 'content',
    agentId: 'kory-manager',
    text: '## Plan\n<!-- KORY_PLAN_OPEN -->',
  } as any;
  expect(requestsPlanOpen(row)).toBe(true);
  expect(requestsPlanOpen({ ...row, type: 'user_message', agentId: 'user' })).toBe(false);
  expect(requestsPlanOpen({ ...row, userHidden: true })).toBe(false);
  expect(requestsPlanOpen({ ...row, text: '```md\n<!-- KORY_PLAN_OPEN -->\n```' })).toBe(false);
});

it('rejects copied fork plans and wrong-session rows and does not reopen replayed text', () => {
  const row = {
    type: 'content',
    agentId: 'kory-manager',
    text: '## Plan\n<!-- KORY_PLAN_OPEN -->',
    timestamp: 10,
    metadata: { sessionId: 'child' },
  } as any;
  expect(sessionPlanFeed([row], 'child', 20)).toEqual([]);
  expect(
    sessionPlanFeed([{ ...row, timestamp: 30, metadata: { sessionId: 'parent' } }], 'child', 20),
  ).toEqual([]);
  const own = { ...row, timestamp: 30, metadata: { sessionId: 'child', turnCompleted: true } };
  expect(workspacePlan(sessionPlanFeed([own], 'child', 20), true)).toBe(own);
  expect(requestsPlanOpen(own)).toBe(false);
});

it('restores safe named/reordered tabs for the same owner, without auto-activating or reviving a foreign side chat', async () => {
  localStorage.clear();
  const persistence = {
    storage: () => localStorage,
    ownsChild: (parent: string, child: string) => parent === 'session-1' && child === 'side-1',
  };
  let state = setup(persistence);
  try {
    await state.tabs.open('changes');
    const changes = state.tabs.selected!.id;
    await state.tabs.open('chat');
    const child = state.tabs.selected!.id;
    await state.tabs.open('terminal');
    const terminal = state.tabs.selected!.id;
    expect(state.tabs.renameUser(child, 'My private review')).toBe(true);
    state.tabs.rename(child, 'Automatic chat title');
    expect(state.tabs.tabs.find((t) => t.id === child)?.title).toBe('My private review');
    expect(state.tabs.reorder(child, changes)).toBe(true);
    expect(state.tabs.reorder(child, 'foreign')).toBe(false);
    expect(state.tabs.selected?.id).toBe(terminal);
    expect(state.tabs.tabs.map((t) => t.id)).toEqual([child, changes, terminal]);
    flushSync();
    state.session('session-2');
    expect(state.tabs.tabs).toHaveLength(0);
    state.session('session-1');
    expect(state.tabs.tabs.map((t) => t.id)).toEqual([child, changes, terminal]);
  } finally {
    state.cleanup();
  }
  state = setup(persistence);
  try {
    expect(state.tabs.tabs.map((t) => [t.kind, t.title])).toEqual([
      ['chat', 'My private review'],
      ['changes', 'Changes'],
    ]);
    expect(state.tabs.selected).toBeUndefined();
    const child = state.tabs.tabs[0]!;
    expect(state.tabs.renameUser(child.id, '  ')).toBe(false);
    state.session('session-2');
    expect(state.tabs.tabs).toHaveLength(0);
  } finally {
    state.cleanup();
    localStorage.clear();
  }
});

it('never restores an unknown or foreign child from local storage', () => {
  localStorage.setItem(
    'koryphaios-workspace-layout-v1:session-1',
    JSON.stringify([
      { id: 'view-1', kind: 'chat', title: 'other project', chatId: 'foreign' },
      { id: 'view-4', kind: 'chat', title: 'archived child', chatId: 'archived' },
      { id: 'view-2', kind: 'window', title: 'not revived' },
      { id: 'view-99999999999999999999999999999999999', kind: 'notes', title: 'bad serial' },
      { id: 'view-3', kind: 'changes', title: 'safe' },
    ]),
  );
  const state = setup({ storage: () => localStorage, ownsChild: () => false });
  try {
    expect(state.tabs.tabs.map((t) => t.kind)).toEqual(['changes']);
  } finally {
    state.cleanup();
    localStorage.clear();
  }
});

it('revalidates archived and removed children on in-memory owner restoration and selection', async () => {
  localStorage.clear();
  let children = $state(['side-1', 'side-2', 'side-3']);
  const state = setup({
    storage: () => localStorage,
    ownsChild: (parent, child) => parent === 'session-1' && children.includes(child),
  });
  try {
    await state.tabs.open('changes');
    const changes = state.tabs.selected!.id;
    await state.tabs.open('chat');
    const genuine = state.tabs.selected!.id;
    await state.tabs.open('chat');
    const removed = state.tabs.selected!.id;
    await state.tabs.open('chat');
    const archived = state.tabs.selected!.id;
    state.session('session-2');
    children = ['side-1'];
    flushSync();
    state.session('session-1');
    expect(state.tabs.tabs.map((tab) => tab.id)).toEqual([changes, genuine]);
    expect(state.tabs.selected).toBeUndefined();
    state.tabs.select(archived);
    expect(state.tabs.selected).toBeUndefined();
    state.tabs.select(removed);
    expect(state.tabs.selected).toBeUndefined();
    state.tabs.select(genuine);
    expect(state.tabs.selected?.id).toBe(genuine);
    children = [];
    flushSync();
    expect(state.tabs.selected).toBeUndefined();
    state.tabs.select(genuine);
    expect(state.tabs.selected).toBeUndefined();
  } finally {
    state.cleanup();
    localStorage.clear();
  }
});

it('prunes an archived first child before reorder and never resurrects its selection on reinsertion', async () => {
  localStorage.clear();
  let children = $state(['side-1', 'side-2', 'side-3']);
  const state = setup({
    storage: () => localStorage,
    ownsChild: (parent, child) => parent === 'session-1' && children.includes(child),
  });
  try {
    await state.tabs.open('chat');
    const hidden = state.tabs.selected!.id;
    await state.tabs.open('chat');
    const first = state.tabs.selected!.id;
    await state.tabs.open('chat');
    const second = state.tabs.selected!.id;
    state.tabs.select(hidden);
    children = ['side-2', 'side-3'];
    // Exercise the same reorder operation as drag/drop and Alt+arrow before
    // a queued ownership effect can prune the invalid child.
    expect(state.tabs.reorder(second, first)).toBe(true);
    flushSync();
    expect(state.tabs.tabs.map((tab) => tab.id)).toEqual([second, first]);
    expect(state.tabs.selected).toBeUndefined();
    expect(state.tabs.reorder(hidden, first)).toBe(false);
    expect(state.tabs.reorder(second, first, true)).toBe(true);
    expect(state.tabs.tabs.map((tab) => tab.id)).toEqual([first, second]);
    children = ['side-1', 'side-2', 'side-3'];
    flushSync();
    expect(state.tabs.tabs.map((tab) => tab.id)).toEqual([first, second]);
    expect(state.tabs.selected).toBeUndefined();
    state.tabs.select(hidden);
    expect(state.tabs.selected).toBeUndefined();
    state.tabs.select(first);
    expect(state.tabs.selected?.id).toBe(first);
    state.session('session-2');
    state.session('session-1');
    expect(state.tabs.tabs.map((tab) => tab.id)).toEqual([first, second]);
    expect(state.tabs.selected?.id).toBe(first);
  } finally {
    state.cleanup();
    localStorage.clear();
  }
});
