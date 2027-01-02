<script lang="ts">
  import { untrack } from 'svelte';
  import ArrowUp from 'lucide-svelte/icons/arrow-up';
  import FileText from 'lucide-svelte/icons/file-text';
  import Globe from 'lucide-svelte/icons/globe';
  import SquareTerminal from 'lucide-svelte/icons/square-terminal';
  import { isPublicPreview } from '$lib/demo-flags';
  import { getPublicPreviewWorkspaceDiffs } from '$lib/demo-api';
  import { isSampleWorkspace, isSampleWorkspaceView } from '$lib/public-preview-ui';
  import { notesStore } from '$lib/stores/notes.svelte';
  import { getSessionChanges } from '$lib/stores/review-state.svelte';
  import { renderChatMarkdown } from '$lib/utils/chat-markdown';
  import type { ScheduleRow } from '$lib/utils/schedule-format';
  import DiffEditor from '../DiffEditor.svelte';
  import ScheduleList from '../ScheduleList.svelte';
  import WorkspacePlan from './WorkspacePlan.svelte';
  import type { WorkspaceTabs } from './workspace-tabs.svelte';

  let { tabs, projectPath, sessionId, plan, busy }: {
    tabs: WorkspaceTabs;
    projectPath: string | null | undefined;
    sessionId: string;
    plan: string;
    busy: boolean;
  } = $props();

  // They are isolated views of the existing Northstar samples, not new
  // sessions, processes, schedules, browser pages or remote windows.
  const noteIds = ['n1', 'n2', 'n3'] as const;
  const noteLimit = 4000;
  const questions = {
    'pv-chart': [
      ['What is the chart for?', 'The Northstar sample groups weekly signups by local date and includes an empty-week state. The main example can show the exact resulting file changes.'],
      ['What should I verify?', 'Check an empty week and a signup near midnight. This is a scripted question, not a new agent review.'],
    ],
    'pv-plan': [
      ['What does the plan cover?', 'The CSV example asks which rows to include and keeps the existing column order. The parent chat owns the decision and approval.'],
      ['Does this change the plan?', 'No. The side chat is separate and never approves the parent plan or changes its checklist.'],
    ],
    'pv-models': [
      ['Why switch models?', 'The main example simulates an unavailable primary model and follows its sample fallback chain. No provider has been contacted.'],
      ['Does this use real accounts?', 'No. All account and model choices in this preview are illustrative.'],
    ],
  } as const;
  const chatNames: Record<string, string> = {
    'pv-chart': 'Weekly signups',
    'pv-plan': 'Plan a change',
    'pv-models': 'Switch models',
  };
  const welcome = 'Northstar sample terminal. No shell is running. Type help.';
  type SampleState = {
    sideDraft: string;
    sideTurns: { question: string; answer: string }[];
    sideHint: string;
    terminalInput: string;
    terminalLines: string[];
    noteId: string;
    noteDraft: string;
    noteRevision: number;
    noteEditing: boolean;
    noteHint: string;
    diffPath: string;
    scheduleAt: number;
    scheduleCancelled: boolean;
    includeInactive: boolean;
    screen: 'dashboard' | 'export';
    fit: boolean;
  };
  function freshState(): SampleState {
    return {
      sideDraft: '', sideTurns: [], sideHint: '',
      terminalInput: '', terminalLines: [welcome],
      noteId: 'n1', noteDraft: '', noteRevision: 0, noteEditing: false, noteHint: '',
      diffPath: '', scheduleAt: Date.now() + 60 * 60 * 1000,
      scheduleCancelled: false, includeInactive: true, screen: 'dashboard', fit: true,
    };
  }

  const owner = $derived(isPublicPreview && isSampleWorkspace(projectPath, sessionId) &&
    tabs.ownerId === sessionId ? sessionId : '');
  const selected = $derived.by(() => {
    const current = tabs.selected;
    return owner && current && isSampleWorkspaceView(current.kind) &&
      !current.chatId && !current.file && !current.sharing &&
      tabs.tabs.some((tab) => tab.id === current.id && tab.kind === current.kind &&
        !tab.chatId && !tab.file && !tab.sharing)
        ? current : undefined;
  });
  const key = $derived(selected ? owner + ':' + selected.id : '');
  // Bounded by the three fictional owners and one open tab of each sample
  // kind. Closing a tab discards its unsaved local view state.
  let states = $state<Record<string, SampleState>>({});
  const state = $derived(key ? states[key] : undefined);
  $effect(() => {
    if (key && !states[key]) states[key] = freshState();
  });
  $effect(() => {
    if (!owner) return;
    const valid = new Set(tabs.tabs.map((tab) => owner + ':' + tab.id));
    for (const item of Object.keys(states)) {
      if (item.startsWith(owner + ':') && !valid.has(item)) delete states[item];
    }
  });
  function patch(update: Partial<SampleState>, expectedKey = key) {
    if (!owner || !key || key !== expectedKey || !state) return;
    states[key] = { ...state, ...update };
  }

  const sampleQuestions = $derived(owner ? questions[owner as keyof typeof questions] ?? [] : []);
  function ask(question: string) {
    if (!state || selected?.kind !== 'chat') return;
    const match = sampleQuestions.find(([text]) =>
      text.toLowerCase() === question.trim().toLowerCase(),
    );
    if (!match) {
      patch({ sideDraft: '', sideHint: 'This sample answers the displayed questions only.' });
      return;
    }
    patch({
      sideDraft: '', sideHint: '',
      sideTurns: [...state.sideTurns.slice(-9), { question: match[0], answer: match[1] }],
    });
  }
  const changes = $derived.by(() => {
    if (!owner) return [];
    // The controller publishes or clears this exact owner's review map after
    // changing the virtual artifact state. No global change list is read.
    void getSessionChanges().get(owner);
    return getPublicPreviewWorkspaceDiffs(projectPath ?? '', owner);
  });
  const selectedDiff = $derived(changes.find((change) => change.path === state?.diffPath) ?? changes[0]);
  function runTerminal(command: string) {
    if (!state || selected?.kind !== 'terminal') return;
    const input = command.trim().toLowerCase();
    if (input === 'clear') {
      patch({ terminalInput: '', terminalLines: [welcome] });
      return;
    }
    let output: string;
    switch (input) {
      case 'help': output = 'help · pwd · ls · git status · clear'; break;
      case 'pwd': output = '/demo/Northstar'; break;
      case 'ls': output = changes.length
        ? changes.map((change) => change.path).join('\n')
        : 'No generated sample files yet. Run this parent example first.'; break;
      case 'git status': output = changes.length
        ? changes.map((change) => change.operation + '  ' + change.path).join('\n')
        : 'No changes in this sample.'; break;
      default:
        patch({
          terminalInput: '',
          terminalLines: [...state.terminalLines.slice(-38), 'Command not available in the sample. Type help.'],
        });
        return;
    }
    patch({
      terminalInput: '',
      terminalLines: [...state.terminalLines.slice(-38), 'northstar $ ' + input, output],
    });
  }

  $effect(() => {
    if (owner && selected?.kind === 'notes') untrack(() => void notesStore.fetchNotes());
  });
  const notes = $derived(owner ? notesStore.notes.filter((note) =>
    noteIds.some((id) => id === note.id),
  ) : []);
  const note = $derived(notes.find((entry) => entry.id === state?.noteId));
  function chooseNote(id: string) {
    if (!state || selected?.kind !== 'notes' || !noteIds.some((item) => item === id)) return;
    if (state.noteEditing) {
      patch({ noteHint: 'Save or cancel your draft before choosing another note.' });
      return;
    }
    patch({ noteId: id, noteHint: '' });
  }
  function editNote() {
    if (!note || selected?.kind !== 'notes') return;
    patch({ noteEditing: true, noteDraft: note.content, noteRevision: note.revision, noteHint: '' });
  }
  async function saveNote() {
    if (!state || !note || selected?.kind !== 'notes' || !state.noteEditing) return;
    if (note.revision !== state.noteRevision) {
      patch({ noteHint: 'This project note changed. Cancel and reopen to review the current revision.' });
      return;
    }
    if (state.noteDraft.length > noteLimit) {
      patch({ noteHint: 'This sample editor saves up to 4,000 characters. No changes were saved; shorten the draft or use full Notes.' });
      return;
    }
    const exactKey = key;
    const saved = await notesStore.updateNote(note.id, {
      content: state.noteDraft, expectedRevision: state.noteRevision,
    });
    if (saved) patch({ noteEditing: false, noteDraft: '', noteHint: 'Saved in this preview only.' }, exactKey);
    else patch({ noteHint: 'Could not save this sample note.' }, exactKey);
  }
  const scheduleRows = $derived.by((): ScheduleRow[] => {
    if (!owner || !state || selected?.kind !== 'schedules' ||
        (state.scheduleCancelled && !state.includeInactive)) return [];
    return [{
      id: 'preview-schedule:' + owner, sessionId: owner, target: 'same_chat',
      schedule: { kind: 'interval', intervalMs: 60 * 60 * 1000 },
      prompt: 'Review the Northstar sample progress',
      status: state.scheduleCancelled ? 'cancelled' : 'active',
      nextRunAt: state.scheduleAt, lastRunAt: null, lastChatId: null,
      runCount: 0, createdAt: state.scheduleAt - 60 * 60 * 1000,
      consecutiveFailures: 0, lastError: null,
    }];
  });
  function cancelSchedule(row: ScheduleRow) {
    if (selected?.kind === 'schedules' && row.sessionId === owner &&
        row.id === 'preview-schedule:' + owner) patch({ scheduleCancelled: true });
  }
</script>

{#snippet dashboard(screen: 'dashboard' | 'export')}
  <div class="dashboard">
    <div class="dashboard-nav">
      <strong>Northstar Analytics</strong>
      <span>Sample data</span>
    </div>
    {#if screen === 'dashboard'}
      <h3>Weekly signups</h3>
      <div class="chart" aria-label="Illustrative weekly signup counts">
        {#each [24, 37, 29, 46, 35, 53, 41] as count, i}
          <div><span style:height={count + '%'} title={String(count)}></span><small>{['M', 'T', 'W', 'T', 'F', 'S', 'S'][i]}</small></div>
        {/each}
      </div>
      <p class="muted">Example counts, not live analytics.</p>
    {:else}
      <h3>CSV export</h3>
      <pre>date,signups
Monday,24
Tuesday,37
Wednesday,29</pre>
      <p class="muted">Illustrative CSV, not a generated download.</p>
    {/if}
  </div>
{/snippet}

{#if selected && state}
  {#if selected.kind === 'plan'}
    <WorkspacePlan {sessionId} text={plan} {busy} ready={false} approve={async () => {}} />
  {:else}
    <section class="sample-view" aria-label={selected.title + ' sample'}>
      {#if selected.kind === 'chat'}
        <header><h2>Side chat</h2><small>Scripted example · {chatNames[owner]}</small></header>
        <div class="sample-thread" role="log" aria-label="Sample side chat messages">
          {#if !state.sideTurns.length}
            <p class="muted">Ask about the parent example without changing its conversation.</p>
          {/if}
          {#each state.sideTurns as turn}
            <div class="user-message">{turn.question}</div>
            <div class="markdown-content">{@html renderChatMarkdown(turn.answer)}</div>
          {/each}
        </div>
        <div class="side-controls">
          <div class="quick-actions">
            {#each sampleQuestions as question}
              <button type="button" onclick={() => ask(question[0])}>{question[0]}</button>
            {/each}
          </div>
          <form class="composer" onsubmit={(event) => { event.preventDefault(); ask(state?.sideDraft ?? ''); }}>
            <input aria-label="Example side chat question" maxlength={200} placeholder="Ask an example question" value={state.sideDraft} oninput={(event) => patch({ sideDraft: event.currentTarget.value })} />
            <button type="submit" disabled={!state.sideDraft.trim()} aria-label="Send example question"><ArrowUp size={17} /></button>
          </form>
          {#if state.sideHint}<p role="status" class="muted">{state.sideHint}</p>{/if}
          <small>No real chat or provider request is created.</small>
        </div>
      {:else if selected.kind === 'terminal'}
        <header><h2><SquareTerminal size={16} />Terminal</h2><small>Sample shell · /demo/Northstar</small></header>
        <div class="terminal" role="log" aria-label="Sample terminal output">
          {#each state.terminalLines as line}<pre>{line}</pre>{/each}
        </div>
        <form class="terminal-command" onsubmit={(event) => { event.preventDefault(); runTerminal(state?.terminalInput ?? ''); }}>
          <span>northstar $</span>
          <input aria-label="Sample terminal command" maxlength={128} autocomplete="off" spellcheck={false} value={state.terminalInput} oninput={(event) => patch({ terminalInput: event.currentTarget.value })} />
          <button type="submit">Run sample</button>
        </form>
      {:else if selected.kind === 'notes'}
        <header><h2>Notes</h2><small>Northstar project · saved locally in the preview</small></header>
        <div class="note-layout">
          <nav aria-label="Sample notes" class="note-list">
            {#each notes as entry}
              <button type="button" aria-pressed={entry.id === state.noteId} onclick={() => chooseNote(entry.id)}><FileText size={13} />{entry.title}</button>
            {/each}
          </nav>
          <div class="note-document">
            {#if note}
              <h3>{note.title}</h3>
              <p class="muted">Revision {note.revision} · Project note</p>
              {#if state.noteEditing}
                <textarea aria-label="Edit sample note" value={state.noteDraft}
                  oninput={(event) => patch({ noteDraft: event.currentTarget.value })}></textarea>
                <small>Sample editor limit: 4,000 characters. Longer notes can be edited in full Notes.</small>
                <div class="quick-actions">
                  <button type="button" onclick={() => void saveNote()}>Save note</button>
                  <button type="button" onclick={() => patch({ noteEditing: false, noteDraft: '', noteHint: '' })}>Cancel</button>
                </div>
              {:else}
                <article class="note-body">
                  {#each note.content.split('\n') as line}
                    {#if line.startsWith('## ')}<h4>{line.slice(3)}</h4>
                    {:else if line.startsWith('# ')}<h3>{line.slice(2)}</h3>
                    {:else if line.startsWith('- ')}<p>• {line.slice(2)}</p>
                    {:else if line}<p>{line}</p>{/if}
                  {/each}
                </article>
                <button type="button" class="action" onclick={editNote}>Edit note</button>
              {/if}
              {#if state.noteHint}<p role="status" class="muted">{state.noteHint}</p>{/if}
              <p class="muted">Saved notes are shared by this fictional project. Scripted runs are not reinterpreted by an AI.</p>
            {:else}<p role="status" class="muted">Opening sample note…</p>{/if}
          </div>
        </div>
      {:else if selected.kind === 'changes'}
        <header><h2>Changes</h2><small>Read-only · this sample chat</small></header>
        {#if changes.length && selectedDiff}
          <nav class="change-list" aria-label="Sample changed files">
            {#each changes as change}
              <button type="button" aria-pressed={change.path === selectedDiff.path} onclick={() => patch({ diffPath: change.path })}>
                <FileText size={14} /><span>{change.path}</span>
                <small>+{change.linesAdded} −{change.linesDeleted}</small>
              </button>
            {/each}
          </nav>
          <div class="diff-view">
            {#key selectedDiff.path}
              <DiffEditor embedded={{ sessionId: owner, file: selectedDiff.path, staged: false,
                diff: selectedDiff.diff, content: selectedDiff.content, locked: true,
                revision: 0, onMutation: () => {} }} />
            {/key}
          </div>
        {:else}<p class="muted padded">No changes in this sample chat yet. Run the main example to inspect its generated files.</p>{/if}
      {:else if selected.kind === 'schedules'}
        <header><h2>Scheduled tasks</h2><small>Sample only · nothing runs</small></header>
        <div class="padded">
          <label class="filter"><input type="checkbox" checked={state.includeInactive} onchange={(event) => patch({ includeInactive: event.currentTarget.checked })} /> Show cancelled</label>
          <ScheduleList rows={scheduleRows} isCancelling={() => false} onCancel={cancelSchedule} />
          <p class="muted">Cancel changes this example only. No schedule is registered.</p>
        </div>
      {:else if selected.kind === 'browser'}
        <header><h2><Globe size={16} />Browser</h2><small>Local example · no network</small></header>
        <div class="browser-bar"><input aria-label="Sample browser address" value={'northstar.example/' + state.screen} readonly /><span>Preview</span></div>
        <div class="quick-actions padded">
          <button type="button" aria-pressed={state.screen === 'dashboard'} onclick={() => patch({ screen: 'dashboard' })}>Dashboard</button>
          <button type="button" aria-pressed={state.screen === 'export'} onclick={() => patch({ screen: 'export' })}>CSV export</button>
        </div>
        <div class="preview-surface">{@render dashboard(state.screen)}</div>
      {:else if selected.kind === 'window'}
        <header><h2>App window</h2><small>Fictional window · no device sharing</small></header>
        <div class="quick-actions padded">
          <button type="button" aria-pressed={state.fit} onclick={() => patch({ fit: true })}>Fit</button>
          <button type="button" aria-pressed={!state.fit} onclick={() => patch({ fit: false })}>Full size</button>
          <button type="button" onclick={() => patch({ screen: state?.screen === 'dashboard' ? 'export' : 'dashboard' })}>{state.screen === 'dashboard' ? 'Show CSV export' : 'Show dashboard'}</button>
        </div>
        <div class="preview-surface">
          <div class="sample-window" class:fit={state.fit}>
            <div class="window-title">Northstar — example window</div>
            {@render dashboard(state.screen)}
          </div>
        </div>
      {/if}
    </section>
  {/if}
{/if}

<style>
  .sample-view { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; height: 100%; overflow: auto; color: var(--color-text-primary); }
  header { display: flex; flex-direction: column; gap: 4px; border-bottom: 1px solid var(--color-border); padding: 12px 16px; }
  h2, h3, h4, p { margin: 0; }
  h2 { display: flex; gap: 8px; align-items: center; font-size: 14px; font-weight: 600; }
  h3 { font-size: 16px; font-weight: 600; }
  h4 { font-size: 14px; font-weight: 600; }
  small, .muted { font-size: 12px; color: var(--color-text-muted); }
  .muted { line-height: 1.5; }
  button { border-radius: 6px; padding: 6px 9px; background: var(--color-surface-2); color: var(--color-text-primary); font-size: 12px; }
  button:hover, button[aria-pressed='true'] { background: var(--color-surface-3); }
  button:focus-visible, input:focus-visible, textarea:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
  button:disabled { opacity: .5; }
  .sample-thread { flex: 1; overflow: auto; min-height: 100px; display: flex; flex-direction: column; gap: 16px; padding: 16px; font-size: 13px; line-height: 1.6; }
  .user-message { align-self: flex-end; max-width: 90%; background: var(--color-surface-2); border-radius: 12px; padding: 10px; }
  .markdown-content { overflow-wrap: anywhere; }
  .side-controls { padding: 10px; display: grid; gap: 8px; }
  .quick-actions { display: flex; flex-wrap: wrap; gap: 6px; }
  .composer, .terminal-command { display: flex; align-items: center; gap: 10px; padding: 6px 8px; background: var(--color-surface-2); border: 1px solid var(--color-border); border-radius: 10px; }
  .composer input, .terminal-command input, .browser-bar input { flex: 1; background: transparent; min-width: 0; font-size: 13px; }
  .composer button { background: var(--color-accent); color: var(--color-on-accent); padding: 6px; }
  .terminal { flex: 1; min-height: 100px; padding: 14px; background: var(--color-surface-0); overflow: auto; }
  .terminal pre, .terminal-command, .dashboard pre { font-family: var(--font-mono, monospace); font-size: 12px; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; }
  .terminal-command { margin: 8px; flex-wrap: wrap; }
  .terminal-command input { min-width: 70px; }
  .padded { padding: 12px; }
  .note-layout { display: flex; flex-direction: column; flex: 1; min-height: 0; }
  .note-list, .change-list { display: flex; flex-direction: column; gap: 4px; border-bottom: 1px solid var(--color-border); padding: 8px; }
  .note-list button, .change-list button { display: flex; align-items: center; gap: 8px; text-align: left; min-width: 0; }
  .change-list button span { flex: 1; overflow-wrap: anywhere; font-family: var(--font-mono, monospace); }
  .note-document { display: flex; flex-direction: column; align-items: flex-start; flex: 1; gap: 10px; padding: 16px; min-width: 0; }
  .note-body { display: grid; gap: 8px; font-size: 13px; line-height: 1.55; overflow-wrap: anywhere; }
  .note-body h3 { margin-top: 8px; }
  .note-document textarea { resize: vertical; width: 100%; min-height: 180px; padding: 10px; background: var(--color-surface-1); border: 1px solid var(--color-border); border-radius: 8px; font-size: 13px; line-height: 1.5; }
  .diff-view { flex: 1; min-height: 200px; min-width: 0; }
  .filter { display: flex; align-items: center; gap: 8px; font-size: 12px; margin-bottom: 10px; }
  .browser-bar { display: flex; align-items: center; gap: 8px; margin: 8px; padding: 6px 8px; border: 1px solid var(--color-border); border-radius: 6px; background: var(--color-surface-2); font-size: 11px; }
  .preview-surface { padding: 12px; flex: 1; min-height: 200px; overflow: auto; background: var(--color-surface-1); }
  .sample-window { width: 620px; max-width: none; border: 1px solid var(--color-border); border-radius: 8px; overflow: hidden; background: var(--color-surface-0); }
  .sample-window.fit { width: 100%; max-width: 620px; }
  .window-title { font-size: 12px; text-align: center; padding: 8px; background: var(--color-surface-2); }
  .dashboard { display: grid; gap: 14px; padding: 14px; background: var(--color-surface-0); min-width: 0; border-radius: 8px; }
  .dashboard-nav { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; }
  .dashboard-nav span { color: var(--color-text-muted); }
  .chart { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 8px; min-height: 150px; }
  .chart div { display: flex; flex-direction: column; align-items: center; justify-content: flex-end; min-width: 0; }
  .chart span { width: 65%; background: var(--color-accent); min-height: 2px; border-radius: 4px 4px 0 0; }
  .chart small { margin-top: 5px; }
</style>
