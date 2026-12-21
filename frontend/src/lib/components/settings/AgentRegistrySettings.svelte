<script lang="ts">
  /**
   * Settings → Providers → Agents. Three sources of ACP agents:
   *   - On this machine: built-in tools found on PATH, plus ACP candidates
   *     (listing is never enablement)
   *   - Registry: the official ACP registry, read-only, searchable and grouped;
   *     entries Kory already supports natively say so instead of "install this"
   *   - Custom: agents the user has added, plus the add form (opened on demand)
   *
   * An added agent becomes the provider `acp:<id>`; the backend pushes
   * `provider.status`, so it shows up in model pickers like any other provider
   * once its probe has passed. Nothing on this page installs or runs a
   * suggestion: Add only prefills the form, and the user confirms it.
   */
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import Copy from 'lucide-svelte/icons/copy';
  import Check from 'lucide-svelte/icons/check';
  import Plus from 'lucide-svelte/icons/plus';
  import X from 'lucide-svelte/icons/x';
  import Search from 'lucide-svelte/icons/search';
  import ProviderIcon from '../icons/ProviderIcon.svelte';
  import AgentIcon from './AgentIcon.svelte';
  import { providersStore } from '$lib/stores/providers.svelte';
  import Trash2 from 'lucide-svelte/icons/trash-2';
  import Eye from 'lucide-svelte/icons/eye';
  import EyeOff from 'lucide-svelte/icons/eye-off';
  import Activity from 'lucide-svelte/icons/activity';
  import ArrowUpRight from 'lucide-svelte/icons/arrow-up-right';
  import KorySelect from '../KorySelect.svelte';
  import SegmentedChoice from '../agent-settings/SegmentedChoice.svelte';
  import { agentRegistryStore } from '$lib/stores/agent-registry.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import { copyText } from '$lib/utils/clipboard';
  import { formatAgo } from '$lib/utils/relative-time';
  import {
    agentIconColor,
    agentStatusBadge,
    builtinStatusBadge,
    groupRegistryAgents,
    matchesAgentSearch,
    customAgentRequestBody,
    describeProbe,
    draftFromListing,
    emptyCustomAgentDraft,
    formatCommandLine,
    partitionAgentListing,
    splitArgs,
    validateCustomAgentDraft,
    type AgentListing,
    type AgentProbeSummary,
    type CustomAgentDraft,
    type StatusTone,
  } from '$lib/utils/agent-registry';

  type AgentTab = 'installed' | 'registry' | 'custom';

  let { active = true }: { active?: boolean } = $props();

  let tab = $state<AgentTab>('installed');
  let draft = $state<CustomAgentDraft>(emptyCustomAgentDraft());
  let argInput = $state('');
  let revealed = $state<Set<number>>(new Set());
  let formError = $state<string | null>(null);
  let submitting = $state(false);
  /** A save without a probe has no step the user could still cancel. */
  let savingOnly = $state(false);
  let lastVerdict = $state<{ label: string; status: string; probe?: AgentProbeSummary } | null>(null);
  let confirmingRemove = $state<string | null>(null);
  let copiedKey = $state<string | null>(null);
  let now = $state(Date.now());
  let query = $state('');
  let formOpen = $state(false);
  /** The tab the add form was opened from, so Cancel returns there. */
  let returnTab: AgentTab = 'custom';
  let submitAbort: AbortController | null = null;
  let probeAborts = new Map<string, AbortController>();

  const partition = $derived(partitionAgentListing(agentRegistryStore.agents));
  const builtinsByProvider = $derived(
    new Map(agentRegistryStore.builtins.map((tool) => [tool.provider, tool])),
  );
  const providerStates = $derived(
    new Map(providersStore.statusList.map((provider) => [provider.name as string, provider])),
  );
  const installedBuiltins = $derived(agentRegistryStore.builtins.filter((tool) => tool.installed));
  const machineCount = $derived(installedBuiltins.length + partition.installed.length);
  const shownBuiltins = $derived(
    installedBuiltins.filter((tool) =>
      matchesAgentSearch(query, tool.name, tool.provider, tool.binaryPath),
    ),
  );
  const shownCandidates = $derived(
    partition.installed.filter((agent) => matchesAgentSearch(query, agent.name, agent.id)),
  );
  const registrySections = $derived(
    groupRegistryAgents(
      partition.registry.filter((agent) =>
        matchesAgentSearch(query, agent.name, agent.id, agent.description),
      ),
    ),
  );
  const shownCustom = $derived(
    partition.custom.filter((agent) =>
      matchesAgentSearch(query, agent.name, agent.id, agent.command),
    ),
  );
  const tabOptions = $derived([
    {
      value: 'installed',
      label: `On this machine (${machineCount})`,
      description: 'Agent tools found on PATH. Built-in ones need no setup on this page.',
    },
    {
      value: 'registry',
      label: `Registry (${partition.registry.length})`,
      description: 'The official ACP registry. Kory only describes these; you install them yourself.',
    },
    {
      value: 'custom',
      label: `Custom (${partition.custom.length})`,
      description: 'Agents you added. Each one is a provider named acp:<id>.',
    },
  ]);

  const PERMISSION_OPTIONS = [
    {
      value: 'bridge-only',
      label: 'Bridge only (default)',
      description: 'Reads and searches natively; edits and commands go through Kory tools.',
    },
    {
      value: 'read-only',
      label: 'Read only',
      description: 'Only native read, search and think. Nothing else is allowed.',
    },
  ];
  const CWD_OPTIONS = [
    { value: 'workspace', label: 'Chat workspace', description: 'Runs in the chat checkout.' },
    { value: 'private', label: 'Private folder', description: 'Runs in an empty private folder.' },
  ];

  // Load on first view, not on mount: the drawer keeps this pane mounted while
  // closed, and the listing reads the network registry.
  $effect(() => {
    if (!active) return;
    if (!agentRegistryStore.loaded && !agentRegistryStore.loading) void agentRegistryStore.load();
    now = Date.now();
    const timer = setInterval(() => (now = Date.now()), 30_000);
    return () => clearInterval(timer);
  });

  function toneStyle(tone: StatusTone): string {
    switch (tone) {
      case 'success':
        return 'background: var(--color-success-bg); color: var(--color-success);';
      case 'warning':
        return 'background: var(--color-warning-bg); color: var(--color-warning);';
      case 'error':
        return 'background: var(--color-error-bg); color: var(--color-error);';
      case 'accent':
        return 'background: color-mix(in srgb, var(--color-accent) 14%, transparent); color: var(--color-accent);';
      default:
        return 'background: var(--color-surface-3); color: var(--color-text-muted);';
    }
  }

  async function copy(key: string, text: string) {
    try {
      await copyText(text);
      copiedKey = key;
      setTimeout(() => {
        if (copiedKey === key) copiedKey = null;
      }, 1500);
    } catch {
      toastStore.error('Could not copy to the clipboard');
    }
  }

  function openForm(from: AgentTab) {
    returnTab = from;
    formOpen = true;
    lastVerdict = null;
    tab = 'custom';
  }

  function startFromSuggestion(agent: AgentListing) {
    // A running probe owns the form until it finishes or is cancelled.
    if (!submitting) {
      draft = draftFromListing(agent);
      argInput = '';
      revealed = new Set();
      formError = null;
      openForm(tab);
    } else tab = 'custom';
  }

  /** Close the add form. A running probe is aborted, so nothing is saved. */
  function cancelForm() {
    submitAbort?.abort();
    submitAbort = null;
    submitting = false;
    resetForm();
    formOpen = false;
    tab = returnTab;
  }

  function commitArgInput() {
    const parts = splitArgs(argInput);
    if (parts.length === 0) return;
    draft.args = [...draft.args, ...parts];
    argInput = '';
  }

  function handleArgKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitArgInput();
    } else if (event.key === 'Backspace' && !argInput && draft.args.length > 0) {
      draft.args = draft.args.slice(0, -1);
    }
  }

  function removeArg(index: number) {
    draft.args = draft.args.filter((_, i) => i !== index);
  }

  function addEnvRow() {
    draft.env = [...draft.env, { name: '', value: '' }];
  }

  function removeEnvRow(index: number) {
    draft.env = draft.env.filter((_, i) => i !== index);
    revealed = new Set();
  }

  function toggleReveal(index: number) {
    const next = new Set(revealed);
    if (next.has(index)) next.delete(index);
    else next.add(index);
    revealed = next;
  }

  function resetForm() {
    draft = emptyCustomAgentDraft();
    argInput = '';
    revealed = new Set();
    formError = null;
  }

  async function submit(probe: boolean) {
    if (argInput.trim()) commitArgInput();
    const problem = validateCustomAgentDraft(draft);
    if (problem) {
      formError = problem;
      return;
    }
    formError = null;
    submitting = true;
    savingOnly = !probe;
    const label = draft.label.trim();
    const abort = new AbortController();
    submitAbort = abort;
    try {
      const result = await agentRegistryStore.addCustom(
        customAgentRequestBody(draft, probe),
        abort.signal,
      );
      // Cancel already reset the form; ignore whatever the old request returns.
      if (abort.signal.aborted) return;
      if (!result.ok) {
        formError = result.error;
        return;
      }
      lastVerdict = { label, status: result.data.status, probe: result.data.probe };
      resetForm();
      formOpen = false;
      if (result.data.status === 'ready') toastStore.success(`${label} is ready as ${result.data.providerName}`);
      else if (result.data.status === 'probe-failed') toastStore.warning(`${label} was added, but its probe failed`);
      else toastStore.success(`${label} was added. Run the probe before using it.`);
    } finally {
      if (submitAbort === abort) {
        submitAbort = null;
        submitting = false;
      }
    }
  }

  async function runProbe(agent: AgentListing) {
    const abort = new AbortController();
    probeAborts.set(agent.id, abort);
    const result = await agentRegistryStore.probe(agent.id, abort.signal);
    probeAborts.delete(agent.id);
    if (!result.ok) {
      if (!result.cancelled) toastStore.error(result.error);
    }
    else if (result.data.ok) toastStore.success(`${agent.name} passed its probe`);
    else toastStore.warning(`${agent.name} failed its probe`);
  }

  async function removeAgent(agent: AgentListing) {
    confirmingRemove = null;
    const result = await agentRegistryStore.remove(agent.id);
    if (!result.ok) toastStore.error(result.error);
    else toastStore.success(`${agent.name} was removed`);
  }
</script>

<section class="agent-registry" data-testid="agent-registry-settings" aria-labelledby="agent-registry-heading">
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div class="min-w-0">
      <h3 id="agent-registry-heading" class="text-sm font-semibold text-[var(--color-text-primary)]">Agents</h3>
      <p class="mt-1 max-w-xl text-xs leading-relaxed text-[var(--color-text-muted)]">
        Any agent that speaks the Agent Client Protocol can run in Kory. Its native edits and commands
        are refused; it works through Kory's own tools, under your approval rules. An agent is
        selectable only after its capability probe passes.
      </p>
    </div>
    <button
      type="button"
      class="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[var(--color-border)] px-2.5 py-1.5 text-xs text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)] disabled:opacity-60"
      disabled={agentRegistryStore.loading}
      onclick={() => void agentRegistryStore.load({ refresh: true })}
      aria-label="Refresh agent list"
    >
      <RefreshCw size={12} class={agentRegistryStore.loading ? 'animate-spin' : ''} />
      Refresh
    </button>
  </div>

  <div class="mt-3 flex flex-wrap items-start justify-between gap-3">
    <SegmentedChoice
      label="Agent source"
      value={tab}
      options={tabOptions}
      onchange={(value) => {
        tab = value as AgentTab;
      }}
    />
    <div class="search-field">
      <Search size={13} class="shrink-0 text-[var(--color-text-muted)]" />
      <input
        type="text"
        class="search-input"
        placeholder="Search agents"
        aria-label="Search agents"
        bind:value={query}
        onkeydown={(event) => {
          if (event.key === 'Escape' && query) {
            event.stopPropagation();
            query = '';
          }
        }}
        spellcheck="false"
        autocomplete="off"
      />
      {#if query}
        <button type="button" class="icon-btn" aria-label="Clear search" onclick={() => (query = '')}>
          <X size={12} />
        </button>
      {/if}
    </div>
  </div>

  {#if agentRegistryStore.error}
    <p class="mt-3 rounded-lg px-3 py-2 text-xs" style="background: var(--color-error-bg); color: var(--color-error);" role="alert">
      {agentRegistryStore.error}
    </p>
  {/if}

  {#if !agentRegistryStore.loaded && agentRegistryStore.loading}
    <p class="mt-3 text-xs text-[var(--color-text-muted)]">Loading agents…</p>
  {:else if tab === 'installed'}
    <div class="mt-3" data-testid="agent-tab-installed">
      {#if machineCount === 0}
        <p class="text-xs text-[var(--color-text-muted)]">
          No agent CLI was found on PATH. Install one, then refresh, or add it under Custom.
        </p>
      {:else if shownBuiltins.length + shownCandidates.length === 0}
        <p class="text-xs text-[var(--color-text-muted)]">No agent on this machine matches “{query}”.</p>
      {/if}
      <div class="agent-grid">
        {#each shownBuiltins as tool (tool.provider)}
          {@const badge = builtinStatusBadge(tool, providerStates.get(tool.provider))}
          {@const color = agentIconColor({ builtinProvider: tool.provider, name: tool.name })}
          <div class="agent-card" style={`--agent-color: ${color}`} data-testid={`builtin-agent-${tool.provider}`}>
            <div class="agent-card-head">
              <span class="agent-card-icon"><ProviderIcon provider={tool.provider} size={20} /></span>
              <div class="min-w-0 flex-1">
                <div class="truncate text-sm font-medium text-[var(--color-text-primary)]">{tool.name}</div>
                <span class="badge" style={toneStyle(badge.tone)}>{badge.label}</span>
              </div>
            </div>
            <code class="block truncate text-[11px] text-[var(--color-text-muted)]" title={tool.binaryPath}>
              {tool.binaryPath}
            </code>
            <p class="text-[11px] text-[var(--color-text-muted)]">
              Built into Kory. Manage it in the provider list above.
            </p>
          </div>
        {/each}
        {#each shownCandidates as agent (agent.id)}
          {@const badge = agentStatusBadge(agent.status)}
          {@const color = agentIconColor(agent)}
          <div class="agent-card" style={`--agent-color: ${color}`}>
            <div class="agent-card-head">
              <span class="agent-card-icon"><AgentIcon name={agent.name} icon={agent.iconData} /></span>
              <div class="min-w-0 flex-1">
                <div class="truncate text-sm font-medium text-[var(--color-text-primary)]">{agent.name}</div>
                <span class="badge" style={toneStyle(badge.tone)}>{badge.label}</span>
              </div>
              <button type="button" class="btn-secondary" onclick={() => startFromSuggestion(agent)}>
                <Plus size={12} /> Add
              </button>
            </div>
            <code class="block truncate text-[11px] text-[var(--color-text-muted)]" title={agent.binaryPath}>
              {formatCommandLine(agent.command, agent.args)}
            </code>
            {#if agent.argsVerified === false}
              <p class="text-[11px] text-[var(--color-text-muted)]">
                Suggested arguments, not verified. Review them before adding; the probe decides.
              </p>
            {/if}
          </div>
        {/each}
      </div>
    </div>
  {:else if tab === 'registry'}
    <div class="mt-3 space-y-3" data-testid="agent-tab-registry">
      {#if agentRegistryStore.registry}
        {@const meta = agentRegistryStore.registry}
        <p class="text-[11px] text-[var(--color-text-muted)]" data-testid="agent-registry-meta">
          {#if meta.ok}
            Official ACP registry · {meta.source === 'cache' ? 'cached' : 'fetched'} {formatAgo(meta.fetchedAt, now)}
          {:else}
            Registry unavailable: {meta.error ?? 'the index could not be read'}
          {/if}
        </p>
      {/if}
      {#if partition.registry.length === 0 && agentRegistryStore.registry?.ok}
        <p class="text-xs text-[var(--color-text-muted)]">The registry lists no agents.</p>
      {:else if partition.registry.length > 0 && registrySections.length === 0}
        <p class="text-xs text-[var(--color-text-muted)]">No registry agent matches “{query}”.</p>
      {/if}
      {#each registrySections as section (section.key)}
        <section aria-label={section.title} data-testid={`agent-section-${section.key}`}>
          <h4 class="section-title">{section.title} <span>{section.agents.length}</span></h4>
          <div class="agent-grid">
            {#each section.agents as agent (agent.id)}
              {@const tool = agent.builtinProvider ? builtinsByProvider.get(agent.builtinProvider) : undefined}
              {@const badge =
                section.key === 'builtin'
                  ? builtinStatusBadge(tool, providerStates.get(agent.builtinProvider ?? ''))
                  : agentStatusBadge(agent.status)}
              {@const installLine = formatCommandLine(agent.install?.command, agent.install?.args ?? [])}
              {@const color = agentIconColor(agent)}
              <article class="agent-card" style={`--agent-color: ${color}`}>
                <div class="agent-card-head">
                  <span class="agent-card-icon">
                    {#if agent.builtinProvider}
                      <ProviderIcon provider={agent.builtinProvider} size={20} />
                    {:else}
                      <AgentIcon name={agent.name} icon={agent.iconData} />
                    {/if}
                  </span>
                  <div class="min-w-0 flex-1">
                    <div class="flex min-w-0 items-baseline gap-1.5">
                      <span class="truncate text-sm font-medium text-[var(--color-text-primary)]" title={agent.name}>{agent.name}</span>
                      {#if agent.version}<span class="shrink-0 text-[11px] text-[var(--color-text-muted)]">v{agent.version}</span>{/if}
                    </div>
                    {#if section.key !== 'available'}
                      <span class="badge" style={toneStyle(badge.tone)}>{badge.label}</span>
                    {/if}
                  </div>
                  {#if section.key === 'available'}
                    <button
                      type="button"
                      class="btn-secondary"
                      aria-label={`Add ${agent.name}`}
                      onclick={() => startFromSuggestion(agent)}
                    >
                      <Plus size={12} /> Add
                    </button>
                  {/if}
                </div>
                {#if agent.description}
                  <p class="line-clamp-2 text-xs leading-relaxed text-[var(--color-text-secondary)]" title={agent.description}>{agent.description}</p>
                {/if}
                {#if section.key === 'builtin'}
                  <p class="text-[11px] text-[var(--color-text-muted)]">
                    {badge.tone === 'success'
                      ? 'Nothing to add. Use it from the model picker.'
                      : tool?.apiProvider
                        ? 'Supported natively. Connect it in the provider list above.'
                        : tool?.installed
                          ? 'Nothing to add. Connect it in the provider list above.'
                          : 'Supported natively. Install its CLI, then connect it in the provider list above.'}
                  </p>
                {:else if section.key === 'added'}
                  <p class="text-[11px] text-[var(--color-text-muted)]">Provider {agent.providerName}</p>
                {/if}
                <details class="agent-details">
                  <summary>Details</summary>
                  <div class="mt-2 space-y-2">
                    <p class="text-[11px] text-[var(--color-text-muted)]">{agent.install?.instructions ?? 'No install information published.'}</p>
                    {#if installLine}
                      <div class="flex items-center gap-2 rounded-lg bg-[var(--color-surface-1)] p-2">
                        <code class="min-w-0 flex-1 truncate text-[11px] text-[var(--color-text-primary)]" title={installLine}>{installLine}</code>
                        <button
                          type="button"
                          class="icon-btn"
                          aria-label={`Copy install command for ${agent.name}`}
                          onclick={() => void copy(`install-${agent.id}`, installLine)}
                        >
                          {#if copiedKey === `install-${agent.id}`}<Check size={12} />{:else}<Copy size={12} />{/if}
                        </button>
                      </div>
                    {/if}
                    <div class="flex flex-wrap items-center gap-3 text-[11px] text-[var(--color-text-muted)]">
                      {#if agent.license}<span>{agent.license}</span>{/if}
                      {#if agent.website}
                        <a class="link" href={agent.website} target="_blank" rel="noopener noreferrer">Website <ArrowUpRight size={10} /></a>
                      {/if}
                      {#if agent.repository}
                        <a class="link" href={agent.repository} target="_blank" rel="noopener noreferrer">Repository <ArrowUpRight size={10} /></a>
                      {/if}
                      {#if section.key === 'builtin'}
                        <button type="button" class="link" onclick={() => startFromSuggestion(agent)}>
                          Add the ACP version separately
                        </button>
                      {/if}
                    </div>
                  </div>
                </details>
              </article>
            {/each}
          </div>
        </section>
      {/each}
    </div>
  {:else}
    <div class="mt-3 space-y-4" data-testid="agent-tab-custom">
      <div class="space-y-2">
        {#if partition.custom.length === 0}
          <p class="text-xs text-[var(--color-text-muted)]">No agents added yet.</p>
        {:else if shownCustom.length === 0}
          <p class="text-xs text-[var(--color-text-muted)]">No added agent matches “{query}”.</p>
        {/if}
        {#each shownCustom as agent (agent.id)}
          {@const badge = agentStatusBadge(agent.status)}
          {@const probing = agentRegistryStore.isProbing(agent.id)}
          {@const color = agentIconColor(agent)}
          <div class="agent-row items-start" style={`--agent-color: ${color}`} data-testid={`custom-agent-${agent.id}`}>
            <span class="agent-card-icon"><AgentIcon name={agent.name} icon={agent.iconData} /></span>
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-sm font-medium text-[var(--color-text-primary)]">{agent.name}</span>
                <span class="badge" style={toneStyle(badge.tone)} data-testid="custom-agent-status">{badge.label}</span>
                <span class="text-[11px] text-[var(--color-text-muted)]">{agent.providerName}</span>
              </div>
              <code class="mt-1 block truncate text-[11px] text-[var(--color-text-muted)]">
                {formatCommandLine(agent.command, agent.args)}
              </code>
              <p class="mt-1 text-[11px] text-[var(--color-text-muted)]" data-testid="custom-agent-probe">
                {describeProbe(agent.probe)}{#if agent.probe} · {formatAgo(agent.probe.checkedAt, now)}{/if}
              </p>
              <p class="mt-0.5 text-[11px] text-[var(--color-text-muted)]">
                {agent.permissionProfile === 'read-only' ? 'Read only' : 'Bridge only'} ·
                {agent.cwdPolicy === 'private' ? 'private folder' : 'chat workspace'}{#if agent.envNames?.length}
                  · env: {agent.envNames.join(', ')}{/if}
              </p>
            </div>
            <div class="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                class="btn-secondary"
                disabled={probing}
                onclick={() => void runProbe(agent)}
                aria-label={`Probe ${agent.name}`}
              >
                <Activity size={12} class={probing ? 'animate-pulse' : ''} />
                {probing ? 'Probing…' : 'Probe'}
              </button>
              {#if probing}
                <button
                  type="button"
                  class="btn-secondary"
                  aria-label={`Cancel probe of ${agent.name}`}
                  onclick={() => probeAborts.get(agent.id)?.abort()}
                >
                  Cancel
                </button>
              {/if}
              {#if confirmingRemove === agent.id}
                <button
                  type="button"
                  class="btn-danger"
                  disabled={agentRegistryStore.isRemoving(agent.id)}
                  onclick={() => void removeAgent(agent)}
                >
                  Confirm remove
                </button>
                <button
                  type="button"
                  class="btn-secondary"
                  aria-label="Cancel remove"
                  onclick={() => (confirmingRemove = null)}
                >
                  Cancel
                </button>
              {:else}
                <button
                  type="button"
                  class="icon-btn"
                  aria-label={`Remove ${agent.name}`}
                  onclick={() => (confirmingRemove = agent.id)}
                >
                  <Trash2 size={12} />
                </button>
              {/if}
            </div>
          </div>
        {/each}
      </div>

      {#if lastVerdict}
        <div
          class="rounded-lg px-3 py-2 text-xs"
          style={toneStyle(agentStatusBadge(lastVerdict.status as AgentListing['status']).tone)}
          data-testid="agent-probe-verdict"
          role="status"
        >
          {lastVerdict.label}: {describeProbe(lastVerdict.probe)}
        </div>
      {/if}

      {#if !formOpen}
        <button type="button" class="btn-secondary" onclick={() => openForm('custom')}>
          <Plus size={12} /> Add an agent
        </button>
      {:else}
      <form
        class="space-y-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-2)] p-3"
        aria-label="Add a custom agent"
        onsubmit={(event) => {
          event.preventDefault();
          void submit(true);
        }}
      >
        <div class="flex items-center justify-between">
          <h4 class="text-xs font-semibold text-[var(--color-text-primary)]">Add an agent</h4>
          {#if draft.registryId}
            <span class="text-[11px] text-[var(--color-text-muted)]">From registry: {draft.registryId}</span>
          {/if}
        </div>
        <label class="block">
          <span class="field-label">Name</span>
          <input class="input w-full py-1.5 text-sm" bind:value={draft.label} placeholder="My agent" maxlength="80" />
        </label>
        <label class="block">
          <span class="field-label">Command</span>
          <input
            class="input w-full py-1.5 font-mono text-xs"
            bind:value={draft.command}
            placeholder="Program on PATH, or an absolute path"
            spellcheck="false"
            autocomplete="off"
          />
        </label>
        <div>
          <span class="field-label" id="agent-args-label">Arguments</span>
          <div class="chip-field" role="group" aria-labelledby="agent-args-label">
            {#each draft.args as arg, index (index)}
              <span class="chip" data-testid="agent-arg-chip">
                <code>{arg}</code>
                <button type="button" aria-label={`Remove argument ${arg}`} onclick={() => removeArg(index)}><X size={10} /></button>
              </span>
            {/each}
            <input
              class="chip-input"
              bind:value={argInput}
              onkeydown={handleArgKeydown}
              onblur={commitArgInput}
              placeholder={draft.args.length ? '' : 'Type an argument, press Enter'}
              aria-label="Add argument"
              spellcheck="false"
              autocomplete="off"
            />
          </div>
        </div>
        <div>
          <div class="flex items-center justify-between">
            <span class="field-label">Environment</span>
            <button type="button" class="link text-[11px]" onclick={addEnvRow}><Plus size={10} /> Add variable</button>
          </div>
          {#if draft.env.length === 0}
            <p class="text-[11px] text-[var(--color-text-muted)]">
              Values are stored in Kory's secret store and never shown again. PATH and loader variables are refused.
            </p>
          {/if}
          <div class="space-y-1.5">
            {#each draft.env as row, index (index)}
              <div class="flex items-center gap-1.5" data-testid="agent-env-row">
                <input
                  class="input w-2/5 py-1.5 font-mono text-xs"
                  bind:value={row.name}
                  placeholder="NAME"
                  aria-label="Variable name"
                  spellcheck="false"
                  autocomplete="off"
                />
                <input
                  class="input min-w-0 flex-1 py-1.5 font-mono text-xs"
                  type={revealed.has(index) ? 'text' : 'password'}
                  bind:value={row.value}
                  placeholder="value"
                  aria-label={`Value for ${row.name || 'variable'}`}
                  autocomplete="off"
                />
                <button
                  type="button"
                  class="icon-btn"
                  aria-label={revealed.has(index) ? 'Hide value' : 'Show value'}
                  onclick={() => toggleReveal(index)}
                >
                  {#if revealed.has(index)}<EyeOff size={12} />{:else}<Eye size={12} />{/if}
                </button>
                <button type="button" class="icon-btn" aria-label="Remove variable" onclick={() => removeEnvRow(index)}>
                  <X size={12} />
                </button>
              </div>
            {/each}
          </div>
        </div>
        <div class="grid gap-3 sm:grid-cols-2">
          <KorySelect
            label="Permission profile"
            value={draft.permissionProfile}
            options={PERMISSION_OPTIONS}
            onchange={(value) => (draft.permissionProfile = value as CustomAgentDraft['permissionProfile'])}
          />
          <KorySelect
            label="Working folder"
            value={draft.cwdPolicy}
            options={CWD_OPTIONS}
            onchange={(value) => (draft.cwdPolicy = value as CustomAgentDraft['cwdPolicy'])}
          />
        </div>
        {#if draft.command.trim() && /^(npx|uvx|bunx|pnpx)$/.test(draft.command.trim())}
          <p class="text-[11px] text-[var(--color-warning)]">
            This command may download the agent the first time the probe runs it.
          </p>
        {/if}
        {#if formError}
          <p class="text-xs text-[var(--color-error)]" role="alert" data-testid="agent-form-error">{formError}</p>
        {/if}
        <div class="flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            class="btn-secondary mr-auto"
            disabled={submitting && savingOnly}
            onclick={cancelForm}
          >
            {submitting && !savingOnly ? 'Cancel probe' : 'Cancel'}
          </button>
          <button type="button" class="btn-secondary" disabled={submitting} onclick={() => void submit(false)}>
            Save without probe
          </button>
          <button type="submit" class="btn-primary" disabled={submitting}>
            <Activity size={12} class={submitting ? 'animate-pulse' : ''} />
            {submitting && !savingOnly ? 'Probing…' : 'Add and probe'}
          </button>
        </div>
      </form>
      {/if}
    </div>
  {/if}
</section>

<style>
  .agent-registry {
    border-top: 1px solid var(--color-border);
    padding-top: 1rem;
  }
  .agent-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    border: 1px solid var(--color-border);
    border-radius: 0.75rem;
    background: var(--color-surface-2);
    background: linear-gradient(
      135deg,
      color-mix(in srgb, var(--agent-color, transparent) 5%, var(--color-surface-2)) 0%,
      var(--color-surface-2) 55%
    );
    padding: 0.65rem 0.75rem;
    transition: border-color 150ms ease-out;
  }
  .agent-row:hover {
    border-color: color-mix(in srgb, var(--agent-color, var(--color-accent)) 45%, var(--color-border));
  }
  .agent-row.items-start {
    align-items: flex-start;
  }
  .agent-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 19rem), 1fr));
    align-items: start;
    gap: 0.6rem;
  }
  .agent-card {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: 0.5rem;
    border: 1px solid var(--color-border);
    border-radius: 0.75rem;
    background: var(--color-surface-2);
    background: linear-gradient(
      135deg,
      color-mix(in srgb, var(--agent-color, transparent) 6%, var(--color-surface-2)) 0%,
      var(--color-surface-2) 55%
    );
    padding: 0.75rem;
    transition: border-color 150ms ease-out;
  }
  .agent-card:hover {
    border-color: color-mix(in srgb, var(--agent-color, var(--color-accent)) 45%, var(--color-border));
  }
  .agent-card-head {
    display: flex;
    align-items: center;
    gap: 0.6rem;
  }
  .agent-card-icon {
    display: inline-flex;
    height: 2.25rem;
    width: 2.25rem;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    border-radius: 0.55rem;
    border: 1px solid color-mix(in srgb, var(--agent-color, var(--color-border)) 26%, var(--color-border));
    background: var(--color-surface-3);
    background: color-mix(in srgb, var(--agent-color, var(--color-accent)) 14%, var(--color-surface-3));
    color: var(--agent-color, var(--color-text-primary));
  }
  .section-title {
    margin-bottom: 0.45rem;
    font-size: 12px;
    font-weight: 600;
    color: var(--color-text-primary);
  }
  .section-title span {
    margin-left: 0.25rem;
    font-weight: 400;
    color: var(--color-text-muted);
  }
  .agent-details summary {
    cursor: pointer;
    font-size: 11px;
    color: var(--color-text-muted);
  }
  .agent-details summary:hover {
    color: var(--color-text-primary);
  }
  .search-field {
    display: flex;
    min-width: min(100%, 15rem);
    align-items: center;
    gap: 0.4rem;
    border: 1px solid var(--color-border);
    border-radius: 0.6rem;
    background: var(--color-surface-2);
    padding: 0.1rem 0.35rem 0.1rem 0.6rem;
  }
  .search-field:focus-within {
    border-color: var(--color-accent);
  }
  .search-input {
    min-width: 0;
    flex: 1;
    background: transparent;
    padding: 0.3rem 0;
    font-size: 12px;
    color: var(--color-text-primary);
    outline: none;
  }
  .badge {
    border-radius: 9999px;
    padding: 0.1rem 0.45rem;
    font-size: 11px;
    font-weight: 500;
  }
  .field-label {
    display: block;
    margin-bottom: 0.25rem;
    font-size: 11px;
    font-weight: 500;
    color: var(--color-text-secondary);
  }
  .btn-secondary,
  .btn-primary,
  .btn-danger {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    gap: 0.35rem;
    border-radius: 0.45rem;
    padding: 0.3rem 0.65rem;
    font-size: 12px;
    font-weight: 500;
    transition: background-color 150ms ease-out;
  }
  .btn-secondary {
    border: 1px solid var(--color-border);
    color: var(--color-text-secondary);
  }
  .btn-secondary:hover:not(:disabled) {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  .btn-primary {
    background: var(--color-accent);
    color: var(--color-on-accent);
  }
  .btn-primary:hover:not(:disabled) {
    filter: brightness(1.08);
  }
  .btn-danger {
    background: var(--color-error-bg);
    color: var(--color-error);
  }
  .btn-secondary:disabled,
  .btn-primary:disabled,
  .btn-danger:disabled {
    cursor: not-allowed;
    opacity: 0.6;
  }
  .icon-btn {
    display: inline-flex;
    height: 1.6rem;
    width: 1.6rem;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    border-radius: 0.4rem;
    color: var(--color-text-muted);
  }
  .icon-btn:hover {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  .link {
    display: inline-flex;
    align-items: center;
    gap: 0.2rem;
    color: var(--color-accent);
  }
  .link:hover {
    text-decoration: underline;
  }
  .chip-field {
    display: flex;
    min-height: 2.1rem;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.3rem;
    border: 1px solid var(--color-border);
    border-radius: 0.5rem;
    background: var(--color-surface-1);
    padding: 0.25rem 0.4rem;
  }
  .chip-field:focus-within {
    border-color: var(--color-accent);
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    border-radius: 0.35rem;
    background: var(--color-surface-3);
    padding: 0.1rem 0.35rem;
    font-size: 11px;
    color: var(--color-text-primary);
  }
  .chip button {
    color: var(--color-text-muted);
  }
  .chip button:hover {
    color: var(--color-text-primary);
  }
  .chip-input {
    min-width: 8rem;
    flex: 1;
    background: transparent;
    font-family: var(--font-mono, ui-monospace, monospace);
    font-size: 12px;
    color: var(--color-text-primary);
    outline: none;
  }
</style>
