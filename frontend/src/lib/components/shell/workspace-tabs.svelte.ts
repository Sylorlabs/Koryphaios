import type { AgentRailState } from './useAgentRail.svelte';
import { untrack } from 'svelte';
import type { FeedEntry } from '$lib/types';
import { isPublicPreview } from '$lib/demo-flags';
import { isSampleWorkspaceView } from '$lib/public-preview-ui';
import { isPublicPreviewSessionId } from '$lib/public-preview-workspace';

export const viewNames = {
  chat: 'Side chat',
  terminal: 'Terminal',
  notes: 'Notes',
  file: 'File',
  changes: 'Changes',
  schedules: 'Scheduled tasks',
  plan: 'Plan',
  browser: 'Browser',
  window: 'App window',
  ios: 'iOS Simulator',
  android: 'Android Emulator',
} as const;

export type ViewKind = keyof typeof viewNames;
export interface WorkspaceTab {
  id: string;
  kind: ViewKind;
  title: string;
  chatId?: string;
  file?: File;
  sharing?: boolean;
  expanded?: boolean;
  changesSection?: 'files' | 'pull-request';
  /** Explicit user label, never overwritten by an automatic title. */
  titleOverride?: string;
}

/** A normal answer can contain numbered steps. Only surface actual plan turns. */
export function workspacePlan(entries: readonly FeedEntry[], planning: boolean) {
  return entries.findLast(
    (entry) =>
      entry.type === 'content' &&
      !entry.userHidden &&
      entry.agentId !== 'user' &&
      (/\x3c!--\s*KORY_PLAN_READY\s*-->|^#{1,6}\s+(?:Detailed implementation plan|Implementation plan|Plan)\s*$/im.test(
        entry.text,
      ) ||
        (planning &&
          (hasPlanOpenMarker(entry) ||
            /^#{1,6}\s+(?:Decision summary|Current-state evidence)\s*$/im.test(entry.text)))),
  );
}

/** UI-only directive in an assistant plan message. No destination or authority fields. */
function hasPlanOpenMarker(entry: FeedEntry | undefined): boolean {
  if (
    !entry ||
    entry.type !== 'content' ||
    entry.userHidden ||
    !['kory-manager', 'manager'].includes(entry.agentId)
  )
    return false;
  let fenced = false;
  for (const line of entry.text.split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) fenced = !fenced;
    else if (!fenced && line.trim() === '<!-- KORY_PLAN_OPEN -->') return true;
  }
  return false;
}

/** Copied fork history is context, not the child chat's own plan. */
export function sessionPlanFeed(
  entries: readonly FeedEntry[],
  sessionId: string,
  forkedAt?: number,
): FeedEntry[] {
  if (!sessionId) return [];
  return entries.filter(
    (entry) =>
      entry.metadata?.sessionId === sessionId &&
      (forkedAt === undefined || (!entry.timeUnknown && entry.timestamp >= forkedAt)),
  );
}

/** Only a live turn can request focus; persisted/replayed plan text is inert. */
export function requestsPlanOpen(entry: FeedEntry | undefined): boolean {
  return entry?.metadata?.turnCompleted !== true && hasPlanOpenMarker(entry);
}

interface SessionTabsSnapshot {
  tabs: WorkspaceTab[];
  current: string;
  dismissedPlan: string;
  consumedPlanRequest: string;
  expandedAgents: Map<string, boolean>;
}

/** Agent identity stays in the existing rail so opening a thread from a
 * transcript or Activity selects the same pane. */
interface WorkspaceLayoutPersistence {
  storage: () => Storage | undefined;
  ownsChild: (parentId: string, childId: string) => boolean;
}

const persistentKinds = new Set<ViewKind>(['chat', 'notes', 'changes', 'schedules', 'plan']);
const layoutKey = (id: string) => 'koryphaios-workspace-layout-v1:' + encodeURIComponent(id);

export function useWorkspaceTabs(
  rail: AgentRailState,
  session: () => string,
  planKey: () => string,
  createChat: () => Promise<string | null>,
  beforeOpen: (kind: ViewKind) => void,
  planRequest: () => string = () => '',
  persistence?: WorkspaceLayoutPersistence,
) {
  let owner = $state('');
  let tabs = $state<WorkspaceTab[]>([]);
  let current = $state('');
  // The old global localStorage flag has no pane identity. Do not apply it to
  // newly opened chats; each pane starts collapsed until explicitly expanded.
  let expandedAgents = $state(new Map<string, boolean>());
  let creating = $state(false);
  let dismissedPlan = $state('');
  let consumedPlanRequest = $state('');
  const snapshots = new Map<string, SessionTabsSnapshot>();
  let serial = 0;
  let generation = 0;

  function currentOwner(): string {
    const id = session();
    return isPublicPreview && !isPublicPreviewSessionId(id) ? '' : id;
  }
  const owned = $derived(owner === currentOwner() && !!owner);
  function eligibleTab(parentId: string, tab: WorkspaceTab): boolean {
    if (isPublicPreview) {
      return (
        isPublicPreviewSessionId(parentId) &&
        isSampleWorkspaceView(tab.kind) &&
        !tab.chatId &&
        !tab.file &&
        !tab.sharing
      );
    }
    return (
      tab.kind !== 'chat' ||
      (!!tab.chatId && (!persistence || persistence.ownsChild(parentId, tab.chatId)))
    );
  }

  const visible = $derived(owned ? tabs.filter((tab) => eligibleTab(owner, tab)) : []);
  const selected = $derived(
    rail.selectedAgentId ? undefined : visible.find((t) => t.id === current),
  );

  const expanded = $derived(
    owned &&
      (rail.selectedAgentId
        ? expandedAgents.get(rail.selectedAgentId) === true
        : selected?.expanded === true),
  );

  function pruneInvalidTabs(id: string) {
    const accepted = tabs.filter((tab) => eligibleTab(id, tab));
    if (accepted.length !== tabs.length) tabs = accepted;
    if (current && !accepted.some((tab) => tab.id === current)) current = '';
  }

  function saveSnapshot(id: string) {
    if (!id) return;
    pruneInvalidTabs(id);
    snapshots.set(id, {
      tabs: [...tabs],
      current,
      dismissedPlan,
      consumedPlanRequest,
      expandedAgents: new Map(expandedAgents),
    });
  }

  function readLayout(id: string): WorkspaceTab[] {
    if (isPublicPreview || !id || !persistence) return [];
    try {
      const parsed: unknown = JSON.parse(persistence.storage()?.getItem(layoutKey(id)) ?? 'null');
      if (!Array.isArray(parsed)) return [];
      const ids = new Set<string>();
      const childIds = new Set<string>();
      const result: WorkspaceTab[] = [];
      for (const item of parsed.slice(0, 100)) {
        if (
          !item ||
          typeof item !== 'object' ||
          !persistentKinds.has(item.kind) ||
          typeof item.id !== 'string' ||
          !/^view-[1-9]\d{0,8}$/.test(item.id) ||
          !Number.isSafeInteger(Number(item.id.slice(5))) ||
          ids.has(item.id) ||
          typeof item.title !== 'string' ||
          item.title.length > 160
        )
          continue;
        if (
          item.kind === 'chat' &&
          (typeof item.chatId !== 'string' ||
            childIds.has(item.chatId) ||
            !persistence.ownsChild(id, item.chatId))
        )
          continue;
        if (item.kind !== 'chat' && result.some((tab) => tab.kind === item.kind)) continue;
        if (item.kind === 'chat') childIds.add(item.chatId);
        ids.add(item.id);
        serial = Math.max(serial, Number(item.id.slice(5)));
        result.push({
          id: item.id,
          kind: item.kind,
          title: item.title,
          ...(item.kind === 'chat' ? { chatId: item.chatId } : {}),
          ...(typeof item.titleOverride === 'string' && item.titleOverride.trim()
            ? { titleOverride: item.titleOverride.trim().slice(0, 160) }
            : {}),
          ...(item.kind === 'changes' && item.changesSection === 'pull-request'
            ? { changesSection: 'pull-request' as const }
            : {}),
          ...(item.expanded === true ? { expanded: true } : {}),
        });
      }
      return result;
    } catch {
      return [];
    }
  }

  // Cold-start restores only passive workspace tabs, never launches a PTY,
  // browser, native simulator, window share or stale local File handle.
  // No restored child may be shown until actual session ownership is known.
  function persistLayout(id: string) {
    if (isPublicPreview || !id || !persistence) return;
    try {
      const safe = tabs.filter(
        (tab) =>
          persistentKinds.has(tab.kind) &&
          (tab.kind !== 'chat' || (!!tab.chatId && persistence.ownsChild(id, tab.chatId))),
      );
      persistence.storage()?.setItem(
        layoutKey(id),
        JSON.stringify(
          safe.map((tab) => ({
            id: tab.id,
            kind: tab.kind,
            title: tab.title,
            chatId: tab.chatId,
            titleOverride: tab.titleOverride,
            changesSection: tab.changesSection,
            expanded: tab.expanded,
          })),
        ),
      );
    } catch {
      /* Private browsing or quota failure: in-memory snapshots still work. */
    }
  }

  function switchSession(id: string) {
    if (owner) {
      saveSnapshot(owner);
      persistLayout(owner);
    }
    generation++;
    owner = id;
    creating = false;
    const restored = id ? snapshots.get(id) : undefined;
    if (restored) {
      tabs = restored.tabs.filter((tab) => eligibleTab(id, tab));
      current = tabs.some((tab) => tab.id === restored.current) ? restored.current : '';
      dismissedPlan = restored.dismissedPlan;
      consumedPlanRequest = restored.consumedPlanRequest;
      expandedAgents = new Map(restored.expandedAgents);
    } else {
      tabs = readLayout(id);
      current = '';
      dismissedPlan = '';
      consumedPlanRequest = '';
      expandedAgents = new Map();
    }
  }
  $effect(() => {
    const id = currentOwner();
    if (owner !== id) switchSession(id);
  });

  $effect(() => {
    if (owned) {
      // A child removed from the active ownership graph closes its tab, not
      // merely its rendering. Unarchiving/reinserting cannot restore selection.
      pruneInvalidTabs(owner);
      persistLayout(owner);
    }
  });

  // A thread opened outside the strip must not uncover an older tool when closed.
  $effect(() => {
    if (rail.selectedAgentId) current = '';
  });

  function add(kind: ViewKind, chatId?: string) {
    const tab = { id: 'view-' + ++serial, kind, title: viewNames[kind], chatId };
    tabs.push(tab);
    return tab.id;
  }

  $effect(() => {
    const key = planKey();
    if (!owned || !key || dismissedPlan === key) return;
    untrack(() => {
      if (!tabs.some((t) => t.kind === 'plan')) add('plan');
    });
  });

  // A plan request only reveals its own already-active Main pane. If the
  // reader is in another view, leave that view selected and expose the tab.
  $effect(() => {
    const request = planRequest();
    if (!owned || !request || request === consumedPlanRequest) return;
    untrack(() => {
      consumedPlanRequest = request;
      if (dismissedPlan === planKey()) return;
      const id = tabs.find((t) => t.kind === 'plan')?.id ?? add('plan');
      if (!current && !rail.selectedAgentId) select(id);
    });
  });

  function main() {
    rail.clearSelection();
    current = '';
  }

  function select(id: string) {
    const tab = visible.find((t) => t.id === id);
    if (!tab) return;
    if (!isPublicPreview) beforeOpen(tab.kind);
    rail.clearSelection();
    current = id;
  }

  // User-selected Files stay in the renderer. No uploads, persisted paths or
  // reads are needed until a file's preview becomes visible.
  function openFiles(files: Iterable<File>) {
    if (isPublicPreview || !owned) return;
    let first = '';
    for (const file of files) {
      const id = 'view-' + ++serial;
      tabs.push({ id, kind: 'file', title: file.name || 'File', file });
      first ||= id;
    }
    if (first) select(first);
  }

  function filePicker() {
    const request = generation;
    return (files: FileList) => {
      if (request === generation) openFiles(files);
    };
  }

  async function open(kind: Exclude<ViewKind, 'file'>) {
    const id = currentOwner();
    if (!id) return;
    if (isPublicPreview) {
      if (!isSampleWorkspaceView(kind)) return;
      if (!owned) switchSession(id);
      // One local example tab per kind and owner. Never call createChat,
      // openChanges, or any other desktop action from the public menu.
      const existing = tabs.find((tab) => tab.kind === kind);
      select(existing?.id ?? add(kind));
      return;
    }
    if (!owned) switchSession(id);
    if (kind === 'chat') {
      if (creating) return;
      const request = generation;
      const previous = current;
      const agent = rail.selectedAgentId;
      creating = true;
      try {
        const chatId = await createChat();
        if (!chatId || request !== generation || !owned) return;
        const id = add(kind, chatId);
        // Leave a newer selection alone if creation had to wait on the server.
        if (previous === current && agent === rail.selectedAgentId) select(id);
      } finally {
        if (request === generation) creating = false;
      }
      return;
    }
    if (kind === 'changes') {
      openChanges('files');
      return;
    }
    const existing = kind === 'browser' ? null : tabs.find((t) => t.kind === kind);
    select(existing?.id ?? add(kind));
  }

  function openChanges(section: 'files' | 'pull-request') {
    if (isPublicPreview || !session()) return;
    if (!owned) switchSession(session());
    const id = tabs.find((tab) => tab.kind === 'changes')?.id ?? add('changes');
    setChangesSection(id, section);
    select(id);
  }

  function setChangesSection(id: string, section: 'files' | 'pull-request') {
    if (isPublicPreview) return;
    const tab = visible.find((entry) => entry.id === id && entry.kind === 'changes');
    if (tab) tab.changesSection = section;
  }

  function close(id: string) {
    const closing = visible.find((tab) => tab.id === id);
    if (!closing) return;
    if (closing.kind === 'plan') dismissedPlan = planKey();
    if (selected?.id === id) main();
    tabs = tabs.filter((tab) => tab.id !== id);
  }

  function rename(id: string, title: string) {
    const tab = visible.find((tab) => tab.id === id);
    if (tab && !tab.titleOverride) tab.title = title.trim().slice(0, 160) || viewNames[tab.kind];
  }

  function renameUser(id: string, title: string) {
    const tab = visible.find((entry) => entry.id === id);
    const label = title.trim().slice(0, 160);
    if (!tab || !label) return false;
    tab.titleOverride = label;
    tab.title = label;
    return true;
  }

  function reorder(source: string, target: string, after = false) {
    if (!owned || source === target) return false;
    pruneInvalidTabs(owner);
    const from = tabs.findIndex((tab) => tab.id === source);
    if (from < 0 || !tabs.some((tab) => tab.id === target)) return false;
    const next = [...tabs];
    const [tab] = next.splice(from, 1);
    const to = next.findIndex((entry) => entry.id === target);
    next.splice(to + (after ? 1 : 0), 0, tab!);
    tabs = next;
    return true;
  }

  function setSharing(id: string, sharing: boolean) {
    if (isPublicPreview) return;
    const tab = visible.find((tab) => tab.id === id && tab.kind === 'window');
    if (tab) tab.sharing = sharing;
  }

  return {
    get ownerId() {
      return owned ? owner : '';
    },
    get tabs() {
      return visible;
    },
    get selected() {
      return selected;
    },
    get openPane() {
      return !!(rail.selectedAgent || selected);
    },
    get expanded() {
      return expanded;
    },
    get creating() {
      return creating;
    },
    toggleFull() {
      if (!owned || (isPublicPreview && !selected)) return;
      const agentId = rail.selectedAgentId;
      if (agentId) {
        const next = new Map(expandedAgents);
        if (expanded) next.delete(agentId);
        else next.set(agentId, true);
        expandedAgents = next;
      } else if (selected) {
        selected.expanded = !expanded;
      }
    },
    main,
    select,
    open,
    openChanges,
    setChangesSection,
    openFiles,
    filePicker,
    close,
    rename,
    renameUser,
    reorder,
    setSharing,
  };
}
export type WorkspaceTabs = ReturnType<typeof useWorkspaceTabs>;
