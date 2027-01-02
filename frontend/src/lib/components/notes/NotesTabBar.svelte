<script lang="ts">
  import { tick } from 'svelte';
  import { notesStore } from '$lib/stores/notes.svelte';
  import { NOTE_WORKSPACE_TEMPLATES, type NoteWithLinks } from '@koryphaios/shared';
  import { formatShortcut } from '$lib/utils/platform';
  import NoteIcon from '../NoteIcon.svelte';
  import KorySelect from '../KorySelect.svelte';
  import type { NotesRecoveryTab } from '../NotesRecoveryDialog.svelte';
  import StickyNote from 'lucide-svelte/icons/sticky-note';
  import FileText from 'lucide-svelte/icons/file-text';
  import Eye from 'lucide-svelte/icons/eye';
  import Table2 from 'lucide-svelte/icons/table-2';
  import Share2 from 'lucide-svelte/icons/share-2';
  import ClipboardCheck from 'lucide-svelte/icons/clipboard-check';
  import LayoutGrid from 'lucide-svelte/icons/layout-grid';
  import Code2 from 'lucide-svelte/icons/code-2';
  import History from 'lucide-svelte/icons/history';
  import Download from 'lucide-svelte/icons/download';
  import Tag from 'lucide-svelte/icons/tag';
  import Pin from 'lucide-svelte/icons/pin';
  import PinOff from 'lucide-svelte/icons/pin-off';
  import BookOpen from 'lucide-svelte/icons/book-open';
  import LoaderCircle from 'lucide-svelte/icons/loader-circle';
  import Check from 'lucide-svelte/icons/check';
  import Save from 'lucide-svelte/icons/save';
  import Trash2 from 'lucide-svelte/icons/trash-2';

  type NotesView =
    | 'editor'
    | 'preview'
    | 'bases'
    | 'graph'
    | 'network'
    | 'review'
    | 'canvas';
  type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error' | 'conflict';

  interface Props {
    isNarrow: boolean;
    showSidebar: boolean;
    activeView: NotesView;
    currentNote: NoteWithLinks | null;
    reviewCount: number;
    tags: string[];
    pinned: boolean;
    includeInContext: boolean;
    isDirty: boolean;
    saveState: SaveState;
    overNoteBudget: boolean;
    availableTags: string[];
    onIconMenuAt: (x: number, y: number) => void;
    onIconContextMenu: (event: MouseEvent) => void;
    onAskAgent: (prompt: string) => void;
    onToggleFormat: () => void;
    onOpenRecovery: (tab: NotesRecoveryTab) => void;
    onAddTag: (tag: string) => void;
    onEdit: () => void;
    onSave: () => void;
    onDelete: (event: MouseEvent) => void;
    onCreateTemplate: (templateId: string) => void;
    onSwitchGraph: () => void;
    onSwitchCanvas: () => void;
  }

  let {
    isNarrow,
    showSidebar = $bindable(false),
    activeView = $bindable('editor' as NotesView),
    currentNote,
    reviewCount,
    tags,
    pinned = $bindable(false),
    includeInContext = $bindable(false),
    isDirty,
    saveState,
    overNoteBudget,
    availableTags,
    onIconMenuAt,
    onIconContextMenu,
    onAskAgent,
    onToggleFormat,
    onOpenRecovery,
    onAddTag,
    onEdit,
    onSave,
    onDelete,
    onCreateTemplate,
    onSwitchGraph,
    onSwitchCanvas,
  }: Props = $props();

  let showTagMenu = $state(false);

  const viewOrder = ['editor', 'preview', 'bases', 'graph', 'network', 'review', 'canvas'] as const;
  function handleViewTabKeydown(event: KeyboardEvent, current: (typeof viewOrder)[number]) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const available = viewOrder.filter((view) => view !== 'preview' || Boolean(currentNote));
    const currentIndex = Math.max(0, available.indexOf(current));
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? available.length - 1
          : (currentIndex + (event.key === 'ArrowRight' ? 1 : -1) + available.length) %
            available.length;
    const next = available[nextIndex];
    activeView = next;
    if (next === 'graph') void notesStore.fetchGraph();
    void tick().then(() => document.getElementById(`notes-tab-${next}`)?.focus());
  }
</script>

    <!-- Tab bar -->
    <div
      class="flex flex-wrap items-center gap-1 px-4 py-2 border-b shrink-0"
      style="border-color: var(--color-border); background: var(--color-surface-0);"
    >
      {#if isNarrow}
        <button
          type="button"
          class="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors"
          style="background: var(--color-surface-3); color: var(--color-text-primary);"
          onclick={() => (showSidebar = !showSidebar)}
          aria-label="Toggle note list"
        >
          <StickyNote size={13} />
          Notes
        </button>
      {/if}
      <div class="w-44 shrink-0">
        <KorySelect compact label="Create from template" value="" options={NOTE_WORKSPACE_TEMPLATES.map((template) => ({ value: template.id, label: template.label }))} onchange={(value) => onCreateTemplate(value)} />
      </div>
      <div class="flex min-w-0 max-w-full overflow-x-auto items-center gap-1" role="tablist" aria-label="Notes views">
        <button
          id="notes-tab-editor"
          type="button"
          role="tab"
          aria-selected={activeView === 'editor'}
          aria-controls="notes-view-panel"
          tabindex={activeView === 'editor' ? 0 : -1}
          class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
          style="
          background: {activeView === 'editor' ? 'var(--color-surface-3)' : 'transparent'};
          color: {activeView === 'editor'
            ? 'var(--color-text-primary)'
            : 'var(--color-text-muted)'};
        "
          onclick={() => {
            activeView = 'editor';
          }}
          onkeydown={(event) => handleViewTabKeydown(event, 'editor')}
        >
          <FileText size={12} />
          Editor
        </button>
        {#if currentNote}
          <button
            id="notes-tab-preview"
            type="button"
            role="tab"
            aria-selected={activeView === 'preview'}
            aria-controls="notes-view-panel"
            tabindex={activeView === 'preview' ? 0 : -1}
            class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
            style="background: {activeView === 'preview'
              ? 'var(--color-surface-3)'
              : 'transparent'}; color: {activeView === 'preview'
              ? 'var(--color-text-primary)'
              : 'var(--color-text-muted)'};"
            onclick={() => {
              activeView = 'preview';
            }}
            onkeydown={(event) => handleViewTabKeydown(event, 'preview')}
            title={currentNote.format === 'html'
              ? 'Sandboxed HTML preview'
              : 'Rendered Markdown preview'}
          >
            <Eye size={12} />
            Preview
          </button>
        {/if}
        <button
          id="notes-tab-bases"
          type="button"
          role="tab"
          aria-selected={activeView === 'bases'}
          aria-controls="notes-view-panel"
          tabindex={activeView === 'bases' ? 0 : -1}
          class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
          style="background: {activeView === 'bases'
            ? 'var(--color-surface-3)'
            : 'transparent'}; color: {activeView === 'bases'
            ? 'var(--color-text-primary)'
            : 'var(--color-text-muted)'};"
          onclick={() => (activeView = 'bases')}
          onkeydown={(event) => handleViewTabKeydown(event, 'bases')}
        >
          <Table2 size={12} />
          Bases
        </button>
        <button
          id="notes-tab-graph"
          type="button"
          role="tab"
          aria-selected={activeView === 'graph'}
          aria-controls="notes-view-panel"
          tabindex={activeView === 'graph' ? 0 : -1}
          class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
          style="
          background: {activeView === 'graph' ? 'var(--color-surface-3)' : 'transparent'};
          color: {activeView === 'graph' ? 'var(--color-text-primary)' : 'var(--color-text-muted)'};
        "
          onclick={onSwitchGraph}
          onkeydown={(event) => handleViewTabKeydown(event, 'graph')}
        >
          <Share2 size={12} />
          Graph
        </button>
        <button
          id="notes-tab-network"
          type="button"
          role="tab"
          aria-selected={activeView === 'network'}
          aria-controls="notes-view-panel"
          tabindex={activeView === 'network' ? 0 : -1}
          class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
          style="background: {activeView === 'network'
            ? 'var(--color-surface-3)'
            : 'transparent'}; color: {activeView === 'network'
            ? 'var(--color-text-primary)'
            : 'var(--color-text-muted)'};"
          onclick={() => (activeView = 'network')}
          onkeydown={(event) => handleViewTabKeydown(event, 'network')}
        >
          <Share2 size={12} />
          Network
        </button>
        <button
          id="notes-tab-review"
          type="button"
          role="tab"
          aria-selected={activeView === 'review'}
          aria-controls="notes-view-panel"
          tabindex={activeView === 'review' ? 0 : -1}
          class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
          style="background: {activeView === 'review'
            ? 'var(--color-surface-3)'
            : 'transparent'}; color: {activeView === 'review'
            ? 'var(--color-text-primary)'
            : 'var(--color-text-muted)'};"
          onclick={() => (activeView = 'review')}
          onkeydown={(event) => handleViewTabKeydown(event, 'review')}
        >
          <ClipboardCheck size={12} />
          Review
          {#if reviewCount > 0}
            <span
              class="rounded-full px-1.5 text-[11px] tabular-nums"
              style="background: rgba(var(--color-accent-rgb), 0.18); color: var(--color-accent);"
              >{reviewCount}</span
            >
          {/if}
        </button>
        <button
          id="notes-tab-canvas"
          type="button"
          role="tab"
          aria-selected={activeView === 'canvas'}
          aria-controls="notes-view-panel"
          tabindex={activeView === 'canvas' ? 0 : -1}
          class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
          style="
          background: {activeView === 'canvas' ? 'var(--color-surface-3)' : 'transparent'};
          color: {activeView === 'canvas'
            ? 'var(--color-text-primary)'
            : 'var(--color-text-muted)'};
        "
          onclick={onSwitchCanvas}
          onkeydown={(event) => handleViewTabKeydown(event, 'canvas')}
        >
          <LayoutGrid size={12} />
          Canvas
        </button>
      </div>

      {#if (activeView === 'editor' || activeView === 'preview') && currentNote}
        <!-- Note actions -->
        <div class="ml-auto flex flex-wrap items-center gap-1">
          <button type="button" class="rounded-lg p-1.5 hover:bg-[var(--color-surface-3)]"
            aria-label="Customize note icon" title="Customize note icon"
            onclick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              onIconMenuAt(rect.left, rect.bottom + 6);
            }} oncontextmenu={onIconContextMenu}><NoteIcon icon={currentNote.icon} size={15} /></button>
          <button type="button" class="rounded-lg px-2 py-1 text-xs text-[var(--color-accent)] hover:bg-[var(--color-surface-3)]" onclick={() => onAskAgent(`Investigate note "${currentNote!.title}" [${currentNote!.id}] at revision ${currentNote!.revision}. Retrieve focused evidence, cite revisions, and follow Notes permissions for any edits.`)}>Ask agent</button>
          <!-- Format toggle: HTML notes render charts/diagrams in the sandboxed preview -->
          <button
            type="button"
            class="flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-colors hover:bg-[var(--color-surface-3)]"
            style="color: {currentNote.format === 'html'
              ? 'var(--color-accent)'
              : 'var(--color-text-muted)'};"
            onclick={() => onToggleFormat()}
            title={currentNote.format === 'html'
              ? 'Convert to Markdown note'
              : 'Convert to HTML note (renders HTML+CSS)'}
          >
            <Code2 size={12} />
            <span class="text-[11px]">{currentNote.format === 'html' ? 'HTML' : 'MD'}</span>
          </button>

          {#if currentNote.format === 'html'}
            <button
              type="button"
              class="flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-colors hover:bg-[var(--color-surface-3)]"
              style="color: var(--color-text-muted);"
              onclick={() => (activeView = activeView === 'preview' ? 'editor' : 'preview')}
              title={activeView === 'preview' ? 'Edit HTML source' : 'Render preview'}
            >
              {activeView === 'preview' ? 'Edit' : 'Preview'}
            </button>
          {/if}

          <button
            type="button"
            class="flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-colors hover:bg-[var(--color-surface-3)]"
            style="color: var(--color-text-muted);"
            onclick={() => onOpenRecovery('history')}
            title="Saved revision history"
          >
            <History size={12} />
            <span class="text-[11px]">History</span>
          </button>

          <button
            type="button"
            class="flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-colors hover:bg-[var(--color-surface-3)]"
            style="color: var(--color-text-muted);"
            onclick={() => void notesStore.exportNote(currentNote.id)}
            title="Export this note"
          >
            <Download size={12} />
            <span class="text-[11px]">Export</span>
          </button>

          <!-- Tag picker: quick selection of tags already used in this workspace. -->
          <div class="relative">
            <button
              type="button"
              class="flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-colors hover:bg-[var(--color-surface-3)]"
              style="color: {showTagMenu || tags.length > 0
                ? 'var(--color-accent)'
                : 'var(--color-text-muted)'};"
              onclick={() => (showTagMenu = !showTagMenu)}
              title="Choose tags"
            >
              <Tag size={12} />
              <span class="text-[11px]">{tags.length ? `Tags (${tags.length})` : 'Tags'}</span>
            </button>
            {#if showTagMenu}
              <div
                class="absolute right-0 top-full z-30 mt-1 min-w-40 rounded-lg border p-1 shadow-xl"
                style="background: var(--color-surface-2); border-color: var(--color-border);"
              >
                {#each availableTags as tag (tag)}
                  <button
                    type="button"
                    class="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-[var(--color-surface-3)]"
                    style="color: var(--color-text-secondary);"
                    onclick={() => {
                      onAddTag(tag);
                      onEdit();
                      showTagMenu = false;
                    }}
                  >
                    <Tag size={11} />
                    {tag}
                  </button>
                {:else}
                  <span class="block px-2 py-1.5 text-xs" style="color: var(--color-text-muted);">
                    Add a tag below
                  </span>
                {/each}
              </div>
            {/if}
          </div>

          <!-- Pin toggle -->
          <button
            type="button"
            class="flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-colors hover:bg-[var(--color-surface-3)]"
            style="color: {pinned ? 'var(--color-accent)' : 'var(--color-text-muted)'};"
            onclick={() => {
              pinned = !pinned;
              onEdit();
            }}
            title={pinned
              ? 'Unpin from the top of the Notes list'
              : 'Pin near the top of the Notes list (does not add agent context)'}
            aria-pressed={pinned}
          >
            {#if pinned}<Pin size={12} />{:else}<PinOff size={12} />{/if}
            <span class="text-[11px]">{pinned ? 'Pinned' : 'Pin'}</span>
          </button>

          <!-- Include in context toggle -->
          <button
            type="button"
            class="flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-colors hover:bg-[var(--color-surface-3)]"
            style="color: {includeInContext ? 'var(--color-accent)' : 'var(--color-text-muted)'};"
            onclick={() => {
              includeInContext = !includeInContext;
              onEdit();
            }}
            title={includeInContext ? 'Remove from agent context' : 'Include in agent context'}
            aria-pressed={includeInContext}
          >
            <BookOpen size={12} />
            <span class="text-[11px]">{includeInContext ? 'In context' : 'Add to context'}</span>
          </button>

          <!-- Save -->
          <button
            type="button"
            class="flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors"
            style="
              background: {isDirty ? 'var(--color-accent)' : 'var(--color-surface-3)'};
              color: {isDirty ? 'var(--color-on-accent)' : 'var(--color-text-muted)'};
            "
            onclick={() => onSave()}
            title="Save ({formatShortcut('Mod+S')})"
            disabled={saveState === 'saving' || overNoteBudget}
          >
            {#if saveState === 'saving'}<LoaderCircle size={12} class="animate-spin" /> Saving…{:else if !isDirty}<Check
                size={12}
              /> Saved{:else}<Save size={12} /> Save{/if}
          </button>

          <!-- Delete -->
          <button
            type="button"
            class="p-1.5 rounded-lg text-xs transition-colors hover:bg-[var(--color-surface-3)]"
            style="color: var(--color-text-muted);"
            onclick={(event) => onDelete(event)}
            title="Move note to Trash"
            aria-label="Move note to Trash"
          >
            <Trash2 size={12} />
          </button>
        </div>
      {/if}
    </div>
