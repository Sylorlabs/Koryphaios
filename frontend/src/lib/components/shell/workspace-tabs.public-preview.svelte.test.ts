import { expect, it, vi } from 'vitest';
import { flushSync } from 'svelte';
import type { AgentRailState } from './useAgentRail.svelte';
import { useWorkspaceTabs, viewNames } from './workspace-tabs.svelte';
import { isSampleWorkspace, sampleMachine } from '$lib/public-preview-ui';

vi.mock('$lib/demo-flags', () => ({ isPublicPreview: true }));

it('only owns the named fictional workspace and displays fictional machine identities', () => {
  expect(isSampleWorkspace('/demo/Northstar', 'pv-chart')).toBe(true);
  expect(isSampleWorkspace('/demo/Northstar', 'pv-plan')).toBe(true);
  expect(isSampleWorkspace('/demo/Northstar', 'pv-models')).toBe(true);
  expect(isSampleWorkspace('/demo/Northstar', 'other')).toBe(false);
  expect(isSampleWorkspace('/other/path', 'pv-chart')).toBe(false);
  expect(sampleMachine('local')).toMatchObject({ key: 'preview-machine:local', iconId: 'macos' });
  expect(sampleMachine('linked')).toMatchObject({
    key: 'preview-machine:linked',
    iconId: 'ubuntu',
  });
});

it('opens only scoped sample views and never invokes desktop child, file, sharing or storage actions', async () => {
  const createChat = vi.fn(async () => 'unwanted-child');
  const beforeOpen = vi.fn();
  const storage = vi.fn(() => {
    throw new Error('Public sample must not access layout storage');
  });
  const ownsChild = vi.fn(() => {
    throw new Error('Public sample must not resolve real children');
  });
  const rail = {
    selectedAgentId: '',
    selectedAgent: null,
    clearSelection: vi.fn(),
  } as unknown as AgentRailState;
  let owner = $state('pv-chart');
  let tabs!: ReturnType<typeof useWorkspaceTabs>;
  const cleanup = $effect.root(() => {
    tabs = useWorkspaceTabs(
      rail,
      () => owner,
      () => '',
      createChat,
      beforeOpen,
      () => '',
      { storage, ownsChild },
    );
  });
  flushSync();
  try {
    const allowed = [
      'chat',
      'terminal',
      'notes',
      'changes',
      'schedules',
      'browser',
      'window',
      'plan',
    ];
    for (const kind of Object.keys(viewNames) as (keyof typeof viewNames)[]) {
      if (kind !== 'file') await tabs.open(kind);
    }
    tabs.openFiles([new File(['inert example'], 'example.txt')]);
    tabs.filePicker()([new File(['inert example'], 'example.txt')] as unknown as FileList);
    flushSync();
    expect(tabs.tabs.map((tab) => tab.kind).sort()).toEqual([...allowed].sort());
    expect(tabs.tabs.every((tab) => !tab.chatId && !tab.file && !tab.sharing)).toBe(true);
    const chartChat = tabs.tabs.find((tab) => tab.kind === 'chat')!;
    await tabs.open('chat');
    expect(tabs.selected?.id).toBe(chartChat.id);
    expect(tabs.tabs.filter((tab) => tab.kind === 'chat')).toHaveLength(1);
    const changes = tabs.tabs.find((tab) => tab.kind === 'changes')!;
    const window = tabs.tabs.find((tab) => tab.kind === 'window')!;
    tabs.openChanges('pull-request');
    tabs.setChangesSection(changes.id, 'pull-request');
    tabs.setSharing(window.id, true);
    expect(changes.changesSection).toBeUndefined();
    expect(window.sharing).toBeUndefined();

    // The same tab kind belongs to a separate sample owner, not the old
    // chart or a newly created desktop conversation.
    owner = 'pv-plan';
    flushSync();
    expect(tabs.tabs).toEqual([]);
    tabs.select(chartChat.id);
    expect(tabs.selected).toBeUndefined();
    await tabs.open('chat');
    expect(tabs.selected?.kind).toBe('chat');
    expect(tabs.selected?.id).not.toBe(chartChat.id);
    owner = 'pv-chart';
    flushSync();
    expect(tabs.selected?.id).toBe(chartChat.id);
    owner = 'foreign';
    flushSync();
    await tabs.open('notes');
    expect(tabs.tabs).toEqual([]);
    expect(tabs.selected).toBeUndefined();
    expect(createChat).not.toHaveBeenCalled();
    expect(beforeOpen).not.toHaveBeenCalled();
    expect(storage).not.toHaveBeenCalled();
    expect(ownsChild).not.toHaveBeenCalled();
  } finally {
    cleanup();
  }
});
