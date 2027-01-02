import type {
  DeviceChat,
  DeviceMachineTree,
  DeviceMachineProject,
} from '@koryphaios/shared/src/devices';

/** IDs are meaningful only on the linked desktop that issued them. Never
 * infer membership from a basename or try to open a remote path locally. */
export function checkedMachineTree(tree: DeviceMachineTree, owner: string): DeviceMachineTree {
  const invalid = () => new Error('This desktop did not return a compatible workspace list.');
  if (tree?.deviceId !== owner || !Array.isArray(tree.workspaces)) throw invalid();
  const valid = (text: unknown) => typeof text === 'string' && text.length > 0;
  function checkFolders(folders: DeviceMachineProject[]) {
    const ids = new Set<string>();
    if (!Array.isArray(folders)) throw invalid();
    for (const folder of folders) {
      if (
        !valid(folder?.id) ||
        ids.has(folder.id) ||
        typeof folder.name !== 'string' ||
        !Array.isArray(folder.chats)
      )
        throw invalid();
      ids.add(folder.id);
      const seen = new Set<string>();
      for (const chat of folder.chats) {
        if (
          chat?.deviceId !== owner ||
          !valid(chat.id) ||
          seen.has(chat.id) ||
          typeof chat.title !== 'string' ||
          typeof chat.workspaceName !== 'string'
        )
          throw invalid();
        seen.add(chat.id);
      }
    }
  }
  checkFolders(tree.workspaces);
  for (const workspace of tree.workspaces) checkFolders(workspace.projects);
  return tree;
}

export function filterMachineTree(
  tree: DeviceMachineTree | null,
  query: string,
  displayName?: (folder: DeviceMachineProject, kind: 'workspace' | 'project') => string,
) {
  if (!tree || !query) return tree?.workspaces ?? [];
  const matches = (name: string) => name.toLowerCase().includes(query);
  const matchChat = (chat: DeviceChat) => matches(chat.title);
  return tree.workspaces.flatMap((workspace) => {
    if (matches(workspace.name) || matches(displayName?.(workspace, 'workspace') ?? ''))
      return [workspace];
    const chats = workspace.chats.filter(matchChat);
    const projects = workspace.projects.flatMap((project) => {
      if (matches(project.name) || matches(displayName?.(project, 'project') ?? ''))
        return [project];
      const found = project.chats.filter(matchChat);
      return found.length ? [{ ...project, chats: found }] : [];
    });
    return chats.length || projects.length ? [{ ...workspace, chats, projects }] : [];
  });
}
