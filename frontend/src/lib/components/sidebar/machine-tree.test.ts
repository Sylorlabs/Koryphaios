import { describe, expect, it } from 'vitest';
import { checkedMachineTree, filterMachineTree } from './machine-tree';
import type { DeviceMachineTree } from '@koryphaios/shared/src/devices';

function fixture(): DeviceMachineTree {
  const chat = {
    id: 'chat',
    title: 'Preview settings',
    deviceId: 'a',
    deviceName: 'Mac',
    workspaceName: 'Mobile',
  };
  return {
    deviceId: 'a',
    truncated: false,
    workspaces: [
      {
        name: 'Design',
        id: 'd',
        chats: [{ ...chat, id: 'chat2', title: 'Weekly review', workspaceName: 'Design' }],
        projects: [
          { name: 'Mobile', id: 'm', chats: [chat] },
          { name: 'Mobile', id: 'm2', chats: [] },
        ],
      },
    ],
  };
}

describe('linked desktop workspace tree', () => {
  it('rejects a response or a nested chat for a different desktop', () => {
    const tree = fixture();
    expect(() => checkedMachineTree(tree, 'b')).toThrow();
    tree.workspaces[0].projects[0].chats[0].deviceId = 'b';
    expect(() => checkedMachineTree(tree, 'a')).toThrow();
  });

  it('allows equal names but rejects duplicate sibling ids', () => {
    const tree = fixture();
    expect(checkedMachineTree(tree, 'a')).toBe(tree);
    tree.workspaces[0].projects[1].id = 'm';
    expect(() => checkedMachineTree(tree, 'a')).toThrow();
  });

  it('preserves matching ancestors, direct chats and the unfiltered tree', () => {
    const tree = fixture();
    const [workspace] = tree.workspaces;
    expect(filterMachineTree(tree, 'design')).toEqual([workspace]);
    expect(filterMachineTree(tree, 'mobile')).toEqual([{ ...workspace, chats: [] }]);
    expect(filterMachineTree(tree, 'weekly')).toEqual([{ ...workspace, projects: [] }]);
    expect(filterMachineTree(tree, 'settings')).toEqual([
      { ...workspace, chats: [], projects: [workspace.projects[0]] },
    ]);
    expect(filterMachineTree(tree, 'no match')).toEqual([]);
    expect(tree).toEqual(fixture());
  });
});
