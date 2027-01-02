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
  expect(sampleMachine('linked')).toMatchObject({ key: 'preview-machine:linked', iconId: 'ubuntu' });
});

it('opens only the passive example Plan tab without invoking native or child-chat actions', async () => {
  const createChat = vi.fn(async () => 'unwanted-child');
  const beforeOpen = vi.fn();
  const rail = {
    selectedAgentId: '',
    selectedAgent: null,
    clearSelection: vi.fn(),
  } as unknown as AgentRailState;
  let tabs!: ReturnType<typeof useWorkspaceTabs>;
  const cleanup = $effect.root(() => {
    tabs = useWorkspaceTabs(rail, () => 'pv-chart', () => '', createChat, beforeOpen);
  });
  flushSync();
  try {
    for (const kind of Object.keys(viewNames) as (keyof typeof viewNames)[]) {
      if (kind !== 'file' && kind !== 'plan') await tabs.open(kind);
    }
    tabs.openChanges('pull-request');
    tabs.openFiles([new File(['inert example'], 'example.txt')]);
    expect(tabs.tabs).toEqual([]);
    expect(createChat).not.toHaveBeenCalled();
    expect(beforeOpen).not.toHaveBeenCalled();

    await tabs.open('plan');
    flushSync();
    expect(tabs.selected?.kind).toBe('plan');
    expect(beforeOpen).toHaveBeenCalledTimes(1);
    expect(beforeOpen).toHaveBeenCalledWith('plan');
    tabs.main();
    expect(tabs.selected).toBeUndefined();
  } finally {
    cleanup();
  }
});
