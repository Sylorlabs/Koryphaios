<script lang="ts">
  import type { Snippet } from 'svelte';
  import { workspaceTarget } from '$lib/stores/sidebar-identity.svelte';
  import SidebarIdentityIcon from '../SidebarIdentityIcon.svelte';
  import { projectStore } from '$lib/stores/project.svelte';
  import { sameProjectPath } from '$lib/utils/project-path';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { chatSidebarPrefs } from '$lib/stores/project-sidebar-prefs.svelte';
  import { isGuidedDemo } from '$lib/demo-flags';
  import { buildLineageRows, type LineageRow } from '$lib/utils/session-lineage';
  import { statusPieWedges } from '$lib/utils/status-pie';
  import type { Session } from '@koryphaios/shared';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import FolderOpen from 'lucide-svelte/icons/folder-open';
  import SquarePen from 'lucide-svelte/icons/square-pen';
  import MoreHorizontal from 'lucide-svelte/icons/more-horizontal';
  import ProjectIcon from '../ProjectIcon.svelte';
  import { projectIconMenuId, projectStatusText, type DropEdge } from './sidebar-utils';
  import type { StatusPopoverController } from './status-popover.svelte';
  import type { ProjectIconMenuState, ProjectSessionGroup } from './types';

  interface Props {
    projectGroups: ProjectSessionGroup[];
    collapsedLineageIds: ReadonlySet<string>;
    isWorkspaceExpanded: () => boolean;
    onToggleWorkspace: () => void;
    /** Selected status-detail project — bindable because the orb writes it
     *  and the parent's derived lookup owns the dialog. */
    statusDetailProjectKey: string | null;
    /** The "..." button writes the menu state directly (it measures its own
     *  rect), so this binds rather than taking a setter callback. */
    projectIconContextMenu: ProjectIconMenuState | null;
    onOpenProjectIconContextMenu: (
      event: MouseEvent,
      project: ProjectSessionGroup,
      returnFocus?: HTMLElement | null,
    ) => void;
    onOpenProjectIconContextMenuKey: (event: KeyboardEvent, project: ProjectSessionGroup) => void;
    onOpenWorkspaceIconContextMenu: (
      event: MouseEvent,
      returnFocus?: HTMLElement | null,
    ) => void;
    onOpenWorkspaceIconContextMenuKey: (event: KeyboardEvent) => void;
    statusPopover: StatusPopoverController;
    portalToBody: (node: HTMLElement) => { destroy?: () => void } | void;
    isNewChatBlockedForFolder: (folder: string) => boolean;
    onRequestWorkspaceNewChat: () => void;
    onAction?: (action: string) => void | Promise<void>;
    draggedProjectPath: string | null;
    dragOverProject: { path: string; edge: DropEdge } | null;
    onProjectPointerDown: (event: PointerEvent, path: string) => void;
    draggedWorkspacePath: string | null;
    dragOverWorkspace: { path: string; edge: DropEdge } | null;
    onWorkspacePointerDown: (event: PointerEvent, path: string) => void;
    sessionRow: Snippet<
      [session: Session, projectPath: string | undefined, lineage: LineageRow<Session> | undefined]
    >;
  }

  let {
    projectGroups,
    collapsedLineageIds,
    isWorkspaceExpanded,
    onToggleWorkspace,
    statusDetailProjectKey = $bindable(null),
    projectIconContextMenu = $bindable(null),
    onOpenProjectIconContextMenu,
    onOpenProjectIconContextMenuKey,
    onOpenWorkspaceIconContextMenu,
    onOpenWorkspaceIconContextMenuKey,
    statusPopover,
    portalToBody,
    isNewChatBlockedForFolder,
    onRequestWorkspaceNewChat,
    onAction,
    draggedProjectPath,
    dragOverProject,
    onProjectPointerDown,
    draggedWorkspacePath,
    dragOverWorkspace,
    onWorkspacePointerDown,
    sessionRow,
  }: Props = $props();

  let collapsedProjectKeys = $state<Set<string>>(new Set());

  function toggleProjectGroup(key: string) {
    const next = new Set(collapsedProjectKeys);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    collapsedProjectKeys = next;
  }

  function isProjectGroupExpanded(key: string): boolean {
    return Boolean(sessionStore.searchQuery.trim()) || !collapsedProjectKeys.has(key);
  }

  /** Project folders under the workspace, excluding the workspace node itself. */
  const workspaceProjectCount = $derived(
    projectGroups.filter((project) => !project.isWorkspaceRoot).length,
  );

  /** Chats attached directly to the workspace node. */
  const workspaceRootChatCount = $derived.by(
    () => projectGroups.find((project) => project.isWorkspaceRoot)?.sessions.length ?? 0,
  );
</script>

    {#if projectStore.workspaceRoot}
      {@const workspaceExpanded = isWorkspaceExpanded()}
      {@const workspacePath = projectStore.workspaceRoot ?? ''}
      {@const workspace = workspaceTarget(workspacePath)}
      <div class="workspace-header-row mb-1 flex items-center gap-0.5">
        <button
          type="button"
          class="workspace-row relative flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-2 text-left transition-colors hover:bg-[var(--color-surface-2)]"
          aria-label={`${workspaceExpanded ? 'Collapse' : 'Expand'} workspace ${workspace.identity.name}. ${workspaceProjectCount} ${workspaceProjectCount === 1 ? 'project' : 'projects'}, ${workspaceRootChatCount} ${workspaceRootChatCount === 1 ? 'chat' : 'chats'}`}
          aria-expanded={workspaceExpanded}
          aria-controls="workspace-project-tree"
          data-sidebar-drag-kind="workspace"
          data-sidebar-drag-id={workspacePath}
          class:dragging={draggedWorkspacePath === workspacePath}
          class:drag-over={dragOverWorkspace?.path === workspacePath}
          class:drag-before={dragOverWorkspace?.path === workspacePath &&
            dragOverWorkspace?.edge === 'before'}
          class:drag-after={dragOverWorkspace?.path === workspacePath &&
            dragOverWorkspace?.edge === 'after'}
          onpointerdown={(event) => onWorkspacePointerDown(event, workspacePath)}
          onclick={onToggleWorkspace}
          oncontextmenu={(event) =>
            onOpenWorkspaceIconContextMenu(event, event.currentTarget as HTMLElement)}
          onkeydown={(event) => onOpenWorkspaceIconContextMenuKey(event)}
          title={workspacePath}
        >
          <span
            class="flex h-4 w-4 shrink-0 items-center justify-center"
            style="color: var(--color-text-muted);"
          >
            {#if workspaceExpanded}<ChevronDown size={13} />{:else}<ChevronRight size={13} />{/if}
          </span>
           <span class="workspace-folder-icon flex h-5 w-5 shrink-0 items-center justify-center">
             <SidebarIdentityIcon target={workspace} size={18} />
           </span>
          <span
            class="min-w-0 flex-1 truncate text-xs font-semibold"
            style="color: var(--color-text-primary);"
          >
            {workspace.identity.name}
          </span>
          <span class="shrink-0 text-[11px]" style="color: var(--color-text-muted);">
            {workspaceProjectCount}
          </span>
        </button>
        <button
          type="button"
          class="workspace-new-chat flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-[var(--color-surface-2)]"
          style="color: var(--color-text-muted);"
          disabled={isGuidedDemo || isNewChatBlockedForFolder(projectStore.workspaceRoot ?? '')}
          onclick={onRequestWorkspaceNewChat}
          aria-label={`New chat in workspace ${workspace.identity.name}`}
          title={isGuidedDemo
            ? 'Sample sessions are read-only in the guided demo'
            : isNewChatBlockedForFolder(projectStore.workspaceRoot ?? '')
              ? 'Finish naming this chat before starting another in this folder'
              : `New chat in workspace ${workspace.identity.name}`}
        >
          <SquarePen size={12} />
        </button>
      </div>
    {/if}

    {#if !projectStore.workspaceRoot || isWorkspaceExpanded()}
      <div
        id={projectStore.workspaceRoot ? 'workspace-project-tree' : undefined}
        class:workspace-children={Boolean(projectStore.workspaceRoot)}
      >
        {#each projectGroups as project (project.key)}
          {@const expanded = isProjectGroupExpanded(project.key)}
          {@const statusTotal = project.statusSlices.reduce((sum, slice) => sum + slice.count, 0)}
          <!-- Workspace-root chats hang off the workspace node itself, so they get a
           plain labelled group rather than a nested "Workspace root" folder. -->
          <section
            class="project-group mb-1"
            role={project.isWorkspaceRoot ? 'group' : undefined}
            aria-label={project.isWorkspaceRoot ? 'workspace chats' : `${project.label} chats`}
            data-project-key={project.key}
          >
            {#if !project.isWorkspaceRoot}
              <div class="project-header flex items-center gap-0.5">
                <button
                  type="button"
                  class="project-row relative flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--color-surface-2)]"
                  class:is-current-project={sameProjectPath(project.path, projectStore.currentPath)}
                  aria-label={`${expanded ? 'Collapse' : 'Expand'} ${project.label}. ${projectStatusText(project)}`}
                  aria-expanded={expanded}
                  aria-controls={`project-chats-${project.key.replace(/[^a-zA-Z0-9_-]/g, '-')}`}
                  data-sidebar-drag-kind="project"
                  data-sidebar-drag-id={project.path}
                  data-sidebar-drag-workspace={projectStore.workspaceRoot ?? ''}
                  class:drag-over={dragOverProject?.path === project.path}
                  class:drag-before={dragOverProject?.path === project.path &&
                    dragOverProject?.edge === 'before'}
                  class:drag-after={dragOverProject?.path === project.path &&
                    dragOverProject?.edge === 'after'}
                  class:dragging={draggedProjectPath === project.path}
                  onpointerdown={(event) => onProjectPointerDown(event, project.path)}
                  onclick={() => toggleProjectGroup(project.key)}
                  oncontextmenu={(event) =>
                    onOpenProjectIconContextMenu(event, project, event.currentTarget as HTMLElement)}
                  onkeydown={(event) => onOpenProjectIconContextMenuKey(event, project)}
                >
                  <span
                    class="flex h-4 w-4 shrink-0 items-center justify-center"
                    style="color: var(--color-text-muted);"
                  >
                    {#if expanded}<ChevronDown size={13} />{:else}<ChevronRight size={13} />{/if}
                  </span>
                  {#if project.projectIdentity}
                     <ProjectIcon
                       identity={project.projectIdentity.identity}
                       icon={project.projectIdentity.identity.icon}
                       size={20}
                       oncontextmenu={(event) =>
                         onOpenProjectIconContextMenu(event, project, event.currentTarget as HTMLElement)}
                     />
                  {:else}
                    <span
                      class="project-folder-icon flex h-4 w-4 shrink-0 items-center justify-center"
                    >
                      <FolderOpen size={14} />
                    </span>
                  {/if}
                  <span
                    class="min-w-0 flex-1 truncate text-xs font-semibold"
                    style="color: var(--color-text-primary);"
                  >
                    {project.label}
                  </span>
                    {#if statusTotal > 0}
                    <span
                      class="project-status-indicator relative inline-flex shrink-0 items-center justify-center"
                      role="group"
                      aria-label={project.statusSlices
                        .map((slice) => `${slice.count} ${slice.label.toLowerCase()}`)
                        .join(', ')}
                      onmouseenter={(event) => statusPopover.open(project.key, event.currentTarget as HTMLElement)}
                      onmouseleave={statusPopover.close}
                    >
                      <span
                        class="status-orb"
                        aria-label={`Show ${project.label} chat activity`}
                        onclick={(event) => {
                          event.stopPropagation();
                          statusDetailProjectKey = project.key;
                        }}
                        onkeydown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            event.stopPropagation();
                            statusDetailProjectKey = project.key;
                          }
                        }}
                        role="button"
                        tabindex="0"
                      >
                        <svg viewBox="0 0 32 32">
                          {#each statusPieWedges(project.statusSlices) as wedge (wedge.key)}
                            <path
                              d={wedge.d}
                              fill={wedge.color}
                              stroke={wedge.color}
                              stroke-width="0.6"
                            />
                          {/each}
                          {#if project.statusSlices.length === 0}
                            <circle cx="16" cy="16" r="16" fill="var(--color-surface-4)" />
                          {/if}
                        </svg>
                      </span>
                      {#if statusPopover.hoveredKey === project.key && statusPopover.anchor}
                        <span
                          class="status-popover"
                          role="tooltip"
                          use:portalToBody
                          style="position: fixed; left: {statusPopover.anchor.left}px; top: {statusPopover.anchor.top}px; transform: translate(-50%, 0); z-index: 9999; opacity: 1;"
                        >
                          <span class="status-popover-heading">
                            <span class="status-pie" aria-hidden="true">
                              <svg viewBox="0 0 32 32">
                                {#each statusPieWedges(project.statusSlices) as wedge (wedge.key)}
                                  <path
                                    d={wedge.d}
                                    fill={wedge.color}
                                    stroke={wedge.color}
                                    stroke-width="0.6"
                                  />
                                {/each}
                                {#if project.statusSlices.length === 0}
                                  <circle cx="16" cy="16" r="16" fill="var(--color-surface-4)" />
                                {/if}
                              </svg>
                            </span>
                            <span>
                              <strong>{statusTotal}</strong>
                              <small>{statusTotal === 1 ? 'chat tracked' : 'chats tracked'}</small>
                            </span>
                          </span>
                          <span class="status-legend">
                            {#each project.statusSlices as slice (slice.key)}
                              <span class="status-legend-row">
                                <span class="status-swatch" style:background={slice.color}></span>
                                <span class="status-legend-label">{slice.label}</span>
                                <strong>{slice.count}</strong>
                                <small>{Math.round((slice.count / statusTotal) * 100)}%</small>
                              </span>
                            {/each}
                          </span>
                        </span>
                      {/if}
                    </span>
                    {/if}
                  </button>
                  {#if project.projectIdentity}
                    <button
                      type="button"
                      class="project-icon-actions flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-[var(--color-surface-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/70"
                      aria-label={`Project actions for ${project.label}`}
                      aria-haspopup="menu"
                      aria-expanded={projectIconContextMenu?.projectPath === project.path}
                      aria-controls={projectIconContextMenu?.projectPath === project.path
                        ? projectIconContextMenu.id
                        : undefined}
                      title="Project actions"
                      onclick={(event) => {
                        event.stopPropagation();
                        const trigger = event.currentTarget as HTMLElement;
                        const rect = trigger.getBoundingClientRect();
                        projectIconContextMenu = {
                          id: projectIconMenuId(project.path),
                          projectName: project.label,
                          projectPath: project.path,
                          x: rect.left,
                          y: rect.bottom + 4,
                          returnFocus: trigger,
                        };
                      }}
                      oncontextmenu={(event) =>
                        onOpenProjectIconContextMenu(event, project, event.currentTarget as HTMLElement)}
                      onkeydown={(event) => onOpenProjectIconContextMenuKey(event, project)}
                    >
                      <MoreHorizontal size={14} />
                    </button>
                    <button
                      type="button"
                      class="project-new-chat flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-[var(--color-surface-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/70"
                      disabled={isNewChatBlockedForFolder(project.path)}
                      title={isNewChatBlockedForFolder(project.path)
                        ? 'Finish naming this chat before starting another in this folder'
                        : `New chat in ${project.label}`}
                      aria-label="New chat"
                      onclick={(event) => {
                        event.stopPropagation();
                        void onAction?.(`new_project_chat:${encodeURIComponent(project.path)}`);
                      }}
                    >
                      <SquarePen size={14} />
                    </button>
                  {/if}
                </div>
            {/if}

            {#if project.isWorkspaceRoot || expanded}
              <div
                id={`project-chats-${project.key.replace(/[^a-zA-Z0-9_-]/g, '-')}`}
                class="project-children"
              >

                <!-- Forks and agent-created chats nest under the chat they came
                     from. The rows are this project's only, so nesting never
                     crosses projects. -->
                {#each buildLineageRows(project.sessions.filter((s) => !chatSidebarPrefs.isPinned(s.id)), collapsedLineageIds) as row (row.session.id)}
                  {@render sessionRow(row.session, project.path, row)}
                {/each}
              </div>
            {/if}
          </section>
        {/each}
      </div>
    {/if}
<style>
  .project-row .project-folder-icon {
    color: var(--color-text-muted);
    transition: color var(--duration-fast) var(--ease-out);
  }

  .project-row:hover .project-folder-icon,
  .project-row.is-current-project .project-folder-icon {
    color: var(--color-accent);
  }

  .project-status-indicator {
    width: 14px;
    height: 14px;
  }

  .status-orb {
    width: 100%;
    height: 100%;
    overflow: hidden;
    border-radius: var(--radius-full);
    transition: transform var(--duration-fast) var(--ease-out);
  }

  .status-orb svg,
  .status-pie svg {
    display: block;
    width: 100%;
    height: 100%;
    border-radius: inherit;
  }

  .project-status-indicator:hover .status-orb {
    transform: scale(1.08);
  }

  .status-popover {
    position: absolute;
    top: calc(100% + 9px);
    /* Center the popover under the indicator instead of flushing right, so it
       never drifts off the left edge of the sidebar/screen. */
    left: 50%;
    z-index: 9999;
    display: flex;
    width: 200px;
    flex-direction: column;
    gap: var(--space-3);
    padding: var(--space-3);
    border: 1px solid var(--color-border-bright);
    border-radius: var(--radius-lg);
    color: var(--color-text-secondary);
    background: color-mix(in srgb, var(--color-surface-3) 94%, var(--color-surface-0));
    box-shadow: 0 14px 34px color-mix(in srgb, var(--color-surface-0) 76%, transparent);
    pointer-events: none;
    opacity: 0;
    transform: translate(-50%, -3px) scale(0.98);
    transform-origin: top center;
    transition:
      opacity var(--duration-fast) var(--ease-out),
      transform var(--duration-fast) var(--ease-out);
  }

  .project-status-indicator:hover .status-popover {
    opacity: 1;
    transform: translate(-50%, 0) scale(1);
    transition-delay: 160ms;
  }

  .status-popover-heading {
    display: flex;
    align-items: center;
    gap: var(--space-3);
  }

  .status-pie {
    width: 46px;
    height: 46px;
    flex-shrink: 0;
    border: 1px solid color-mix(in srgb, var(--color-text-primary) 18%, transparent);
    border-radius: var(--radius-full);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-surface-0) 26%, transparent);
  }

  .status-popover-heading > span:last-child {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
  }

  .status-popover-heading strong {
    color: var(--color-text-primary);
    font-size: var(--text-xl);
    line-height: var(--leading-none);
  }

  .status-popover-heading small {
    margin-top: var(--space-1);
    color: var(--color-text-muted);
    font-size: 11px;
  }

  .status-legend {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .status-legend-row {
    display: grid;
    grid-template-columns: 7px 1fr auto 28px;
    align-items: center;
    gap: var(--space-2);
    font-size: 11px;
  }

  .status-swatch {
    width: 7px;
    height: 7px;
    border-radius: var(--radius-full);
  }

  .status-legend-label {
    color: var(--color-text-secondary);
    text-align: left;
  }

  .status-legend-row strong {
    color: var(--color-text-primary);
    font-weight: var(--font-semibold);
  }

  .status-legend-row small {
    color: var(--color-text-muted);
    text-align: right;
  }

  .project-new-chat:hover:not(:disabled) {
    color: var(--color-accent) !important;
    background: color-mix(in srgb, var(--color-accent) 10%, transparent);
  }

  .project-new-chat:disabled {
    cursor: not-allowed;
    opacity: 0.4;
  }

  .workspace-row {
    border: 1px solid color-mix(in srgb, var(--color-border) 76%, transparent);
    background: color-mix(in srgb, var(--color-surface-2) 48%, transparent);
  }

  .workspace-row.drag-over,
  .project-row.drag-over {
    background: color-mix(in srgb, var(--color-accent) 8%, var(--color-surface-2));
  }
  .workspace-row.drag-before::after,
  .workspace-row.drag-after::after,
  .project-row.drag-before::after,
  .project-row.drag-after::after {
    content: '';
    position: absolute;
    left: 4px;
    right: 4px;
    height: 2px;
    border-radius: 2px;
    background: var(--color-accent);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--color-accent) 35%, transparent);
    pointer-events: none;
    z-index: 30;
  }
  .workspace-row.drag-before::after,
  .project-row.drag-before::after {
    top: -1px;
  }
  .workspace-row.drag-after::after,
  .project-row.drag-after::after {
    bottom: -1px;
  }
  .workspace-row.dragging,
  .project-row.dragging {
    opacity: 0.5;
  }

  .workspace-folder-icon {
    color: var(--color-accent);
  }

  .workspace-children {
    position: relative;
    margin-left: 16px;
    padding-left: 9px;
    border-left: 1px solid color-mix(in srgb, var(--color-accent) 24%, var(--color-border));
  }

  .project-children {
    position: relative;
    margin-left: 10px;
    padding: 2px 0 3px 5px;
    border-left: 1px solid var(--color-border);
  }


  @media (prefers-reduced-motion: reduce) {
    .status-orb,
    .status-popover {
      transition: none;
    }

    .project-status-indicator:hover .status-popover {
      transition-delay: 0ms;
    }
  }
</style>
