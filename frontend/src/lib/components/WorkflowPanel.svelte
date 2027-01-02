<script lang="ts">
  import CheckCircle2 from 'lucide-svelte/icons/check-circle-2';
  import Circle from 'lucide-svelte/icons/circle';
  import Play from 'lucide-svelte/icons/play';
  import Square from 'lucide-svelte/icons/square';
  import Workflow from 'lucide-svelte/icons/workflow';
  import X from 'lucide-svelte/icons/x';
  import { apiFetch } from '$lib/api.svelte';
  import { apiUrl } from '$lib/utils/api-url';
  import { toastStore } from '$lib/stores/toast.svelte';
  import { loadLocalFormDraft, saveLocalFormDraft } from '$lib/utils/local-form-drafts';

  type Scope = 'session' | 'project' | 'workspace';
  const scopeLabel = (scope?: Scope) => scope === 'session' ? 'Chat' : scope === 'project' ? 'Project' : scope === 'workspace' ? 'Workspace' : 'Built-in';
  type Stage = { id: string; label: string; description: string; requiresEvidence: boolean };
  type Definition = {
    id: string;
    name: string;
    description: string;
    autoStartSafe: boolean;
    scope?: Scope;
    stages: Stage[];
  };
  type Run = {
    id: string;
    workflowId: string;
    sessionId: string;
    task: string;
    scope?: Scope;
    workflowName?: string;
    definition?: Definition;
    status: 'running' | 'blocked' | 'completed' | 'stopped';
    stageIndex: number;
    evidence: Array<{ stageId: string; value: string; createdAt: number }>;
    blocker?: string;
  };
  type Draft = Definition & { status: 'draft' | 'activated'; goalId: string; goalItemId: string };
  interface Props {
    open: boolean;
    sessionId?: string;
    initialTask?: string;
    onclose: () => void;
    onchange?: () => void;
  }
  let { open, sessionId, initialTask = '', onclose, onchange }: Props = $props();
  let definitions = $state<Definition[]>([]);
  let runs = $state<Run[]>([]);
  let drafts = $state<Draft[]>([]);
  let catalogOwner = $state('');
  let selectedDefinitionId = $state('task-workflow');
  let runScope = $state<Scope>('session');
  let activationScope = $state<Scope>('session');
  let startingNew = $state(false);
  let refreshSequence = 0;
  let task = $state('');
  let evidence = $state('');
  let loading = $state(false);
  let hydratedDraftFor = $state<string | null>(null);
  let openedFor = $state('');
  let recoveredLocalDraft = $state(false);
  let availableRuns = $derived(catalogOwner === sessionId ? runs : []);
  let selectedRun = $derived(startingNew ? undefined :
    availableRuns.find((run) => run.sessionId === sessionId && (run.status === 'running' || run.status === 'blocked')) ??
    availableRuns.find((run) => run.status === 'running' || run.status === 'blocked'),
  );

  async function refresh() {
    if (!sessionId) return;
    const owner = sessionId;
    const request = ++refreshSequence;
    loading = true;
    try {
      const res = await apiFetch(
        apiUrl(`/api/agent/workflows?sessionId=${encodeURIComponent(owner)}`),
        { headers: { 'X-Koryphaios-Session': owner } },
      );
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error ?? 'Unable to load workflows');
      if (sessionId !== owner || request !== refreshSequence) return;
      definitions = data.data.definitions;
      runs = data.data.runs;
      drafts = data.data.drafts ?? [];
      catalogOwner = owner;
    } catch (error) {
      if (sessionId === owner && request === refreshSequence) toastStore.error(error instanceof Error ? error.message : 'Unable to load workflows');
    } finally {
      if (request === refreshSequence) loading = false;
    }
  }

  $effect(() => {
    if (!open) {
      openedFor = '';
      return;
    }
    const scope = sessionId ?? '';
    if (!scope) return;
    const openKey = `${scope}:${initialTask}`;
    if (openedFor === openKey) return;
    openedFor = openKey;
    if (hydratedDraftFor !== scope) {
      catalogOwner = '';
      startingNew = false; selectedDefinitionId = 'task-workflow'; runScope = 'session'; activationScope = 'session';
      const recovered = loadLocalFormDraft('workflow', scope);
      hydratedDraftFor = scope;
      recoveredLocalDraft = Boolean(recovered.task || recovered.evidence);
      task = initialTask.trim() || recovered.task || '';
      evidence = recovered.evidence || '';
    } else if (initialTask.trim()) {
      task = initialTask;
    }
    void refresh();
  });
  $effect(() => {
    const scope = sessionId ?? '';
    if (!scope || hydratedDraftFor !== scope) return;
    saveLocalFormDraft('workflow', scope, { task, evidence });
  });

  async function start() {
    if (!sessionId || !task.trim()) return;
    const owner = sessionId;
    const res = await apiFetch(apiUrl('/api/agent/workflows/start'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Koryphaios-Session': owner },
      body: JSON.stringify({ sessionId: owner, task: task.trim(), ...(selectedDefinitionId === 'task-workflow' ? {} : { workflowId: selectedDefinitionId }), ...(runScope === 'session' ? {} : { scope: runScope }) }),
    });
    const data = await res.json();
    if (sessionId !== owner) return;
    if (!res.ok || !data.ok) return toastStore.error(data.error ?? 'Unable to start workflow');
    startingNew = false;
    task = '';
    evidence = '';
    recoveredLocalDraft = false;
    await refresh();
    onchange?.();
    toastStore.success('Workflow attached to this task');
  }

  async function advance(block = false) {
    if (!sessionId || !selectedRun || !evidence.trim()) return;
    const owner = sessionId;
    const res = await apiFetch(apiUrl(`/api/agent/workflows/${selectedRun.id}/advance`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Koryphaios-Session': owner },
      body: JSON.stringify({ evidence: evidence.trim(), block }),
    });
    const data = await res.json();
    if (sessionId !== owner) return;
    if (!res.ok || !data.ok) return toastStore.error(data.error ?? 'Unable to update workflow');
    evidence = '';
    await refresh();
    onchange?.();
  }

  async function stop() {
    if (!sessionId || !selectedRun) return;
    const owner = sessionId;
    const res = await apiFetch(apiUrl(`/api/agent/workflows/${selectedRun.id}/stop`), {
      method: 'POST', headers: { 'X-Koryphaios-Session': owner },
    });
    const data = await res.json();
    if (sessionId !== owner) return;
    if (!res.ok || !data.ok) return toastStore.error(data.error ?? 'Unable to stop workflow');
    await refresh();
    onchange?.();
  }
  async function activate(draft: Draft) {
    if (!sessionId) return;
    const owner = sessionId;
    const res = await apiFetch(apiUrl(`/api/agent/workflows/drafts/${draft.id}/activate`), {
      method:'POST', headers: { 'Content-Type':'application/json','X-Koryphaios-Session':owner },
      body: JSON.stringify({scope:activationScope}),
    });
    const data=await res.json();
    if (sessionId !== owner) return;
    if (!res.ok || !data.ok) return toastStore.error(data.error ?? 'Unable to activate workflow draft');
    activationScope = 'session';
    await refresh();
    onchange?.();
  }
</script>

{#if open}
  <section
    class="mx-2 flex max-h-[min(34rem,45dvh)] flex-col overflow-hidden rounded-lg"
    style="background: color-mix(in srgb, var(--color-surface-2) 42%, transparent);"
    data-testid="workflow-composer-panel"
    aria-labelledby="workflow-panel-title"
  >
    <header class="flex items-start gap-3 px-4 pb-2 pt-3">
      <div class="flex h-8 w-8 shrink-0 items-center justify-center text-[var(--color-accent)]">
        <Workflow size={18} />
      </div>
      <div class="min-w-0 flex-1">
        <h2
          id="workflow-panel-title"
          class="text-sm font-semibold text-[var(--color-text-primary)]"
        >
          Workflow
        </h2>
        <p class="mt-0.5 text-xs text-[var(--color-text-muted)]">
          Give Kory a task to run as a staged, evidence based workflow.
        </p>
        {#if recoveredLocalDraft}<p class="mt-1 text-[11px] text-[var(--color-success)]">
            Recovered unsent task or evidence from this device.
          </p>{/if}
      </div>
      <button
        type="button"
        class="rounded-lg p-2 text-[var(--color-text-muted)] hover:bg-[var(--color-surface-3)]"
        onclick={onclose}
        aria-label="Close workflows"><X size={16} /></button
      >
    </header>
    <div class="min-h-0 overflow-y-auto px-4 pb-4 pt-2">
      {#if selectedRun}
        {@const definition = selectedRun.definition ?? definitions.find((item) => item.id === selectedRun.workflowId)}
        {@const stage = definition?.stages[selectedRun.stageIndex]}
        <div class="bg-[var(--color-accent)]/[0.035] px-1 py-3">
          <div class="flex items-start gap-3">
            <div class="min-w-0 flex-1">
              <div class="text-xs font-semibold text-[var(--color-text-primary)]">
                {definition?.name ?? selectedRun.workflowName ?? selectedRun.workflowId} · {scopeLabel(selectedRun.scope)}
              </div>
              <div class="mt-1 text-xs text-[var(--color-text-muted)]">{selectedRun.task}</div>
            </div>
            <button
              type="button"
              class="rounded-lg border border-[var(--color-border)] p-2 text-[var(--color-text-muted)] hover:text-[var(--color-error)]"
              title="Stop workflow"
              onclick={() => void stop()}><Square size={14} /></button
            >
          </div>
          <button type="button" class="mt-2 text-xs" onclick={() => (startingNew = true)}>New workflow</button>
          <ol class="mt-4 space-y-2">
            {#each definition?.stages ?? [] as item, index (item.id)}
              <li
                class="flex gap-2 text-xs {index === selectedRun.stageIndex
                  ? 'text-[var(--color-text-primary)]'
                  : index < selectedRun.stageIndex
                    ? 'text-[var(--color-text-muted)]'
                    : 'text-[var(--color-text-muted)]/60'}"
              >
                <span class="mt-0.5 shrink-0"
                  >{#if index < selectedRun.stageIndex}<CheckCircle2
                      size={14}
                      class="text-[var(--color-success)]"
                    />{:else}<Circle size={14} />{/if}</span
                ><span
                  ><strong>{item.label}</strong>{#if index === selectedRun.stageIndex}<span
                      class="block pt-0.5 text-[var(--color-text-secondary)]"
                      >{item.description}</span
                    >{/if}</span
                >
              </li>
            {/each}
          </ol>
          {#if selectedRun.status === 'blocked'}<p
              class="mt-3 bg-[var(--color-warning)]/10 px-2 py-2 text-xs text-[var(--color-warning)]"
            >
              Blocked: {selectedRun.blocker}
            </p>{/if}
          {#if stage && selectedRun.status === 'running'}
            <div class="mt-4">
              <label
                class="text-[11px] font-medium text-[var(--color-text-secondary)]"
                for="workflow-evidence">Evidence for {stage.label}</label
              ><textarea
                id="workflow-evidence"
                bind:value={evidence}
                rows="3"
                placeholder="What was inspected, built, rendered, tested, or found?"
                class="mt-1.5 w-full resize-none rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)] p-2.5 text-xs text-[var(--color-text-primary)] outline-none focus:border-[var(--color-accent)]"
              ></textarea>
              <div class="mt-2 flex justify-end gap-2">
                <button
                  type="button"
                  class="rounded-lg px-3 py-2 text-xs text-[var(--color-warning)] hover:bg-[var(--color-warning)]/10"
                  onclick={() => void advance(true)}>Report blocker</button
                ><button
                  type="button"
                  disabled={!evidence.trim()}
                  class="rounded-lg bg-[var(--color-accent)] px-3 py-2 text-xs font-medium text-[var(--color-on-accent)] disabled:opacity-40"
                  onclick={() => void advance(false)}>Record & continue</button
                >
              </div>
            </div>
          {/if}
        </div>
      {:else}
        <div class="px-1 py-2">
          <div class="mb-2 flex gap-2 text-xs">
            <label>Workflow <select aria-label="Workflow definition" bind:value={selectedDefinitionId}>
              {#each (catalogOwner === sessionId ? definitions : []) as definition (definition.id)}
                <option value={definition.id}>{definition.name} · {scopeLabel(definition.scope)}</option>
              {/each}
            </select></label>
            <label>Scope <select aria-label="Workflow scope" bind:value={runScope}>
              <option value="session">Chat</option><option value="project">Project</option><option value="workspace">Workspace</option>
            </select></label>
          </div>
          <label
            class="block text-[11px] font-medium text-[var(--color-text-secondary)]"
            for="workflow-task">Task</label
          >
          <textarea
            id="workflow-task"
            bind:value={task}
            rows="5"
            placeholder="What should this workflow help accomplish?"
            class="mt-1.5 w-full resize-none rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)] p-2.5 text-xs text-[var(--color-text-primary)] outline-none focus:border-[var(--color-accent)]"
          ></textarea>
          <button
            type="button"
            disabled={!task.trim() || loading}
            class="mt-3 inline-flex items-center gap-2 rounded-lg bg-[var(--color-accent)] px-3 py-2 text-xs font-medium text-[var(--color-on-accent)] disabled:opacity-40"
            onclick={() => void start()}
            ><Play size={14} fill="currentColor" /> Start workflow</button
          >
        </div>
      {/if}
      {#if catalogOwner === sessionId && drafts.some((draft) => draft.status === 'draft')}
        <div class="mt-4 border-t border-[var(--color-border)] pt-2 text-xs">
          <h3>Workflow drafts</h3>
          <label>Activate for <select aria-label="Activation scope" bind:value={activationScope}>
            <option value="session">Chat</option><option value="project">Project</option><option value="workspace">Workspace</option>
          </select></label>
          {#each drafts.filter((draft) => draft.status === 'draft') as draft (draft.id)}
            <div class="mt-2 flex items-center justify-between">
              <span>{draft.name} · {scopeLabel(draft.scope)} · Draft</span>
              <button type="button" onclick={() => void activate(draft)}>Activate</button>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </section>
{/if}
