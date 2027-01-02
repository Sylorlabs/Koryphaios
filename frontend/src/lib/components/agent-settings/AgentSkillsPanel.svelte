<script lang="ts">
  /**
   * Agent skills settings section: the local-skill library list, the selected
   * skill's draft editor, the new-skill creator and the resolution preview.
   * Feature state lives in `agentSkills`; the tab stays mounted while open.
   */
  import { agentSettingsStore } from '$lib/stores/agent-settings.svelte';
  import { agentSkills } from './agent-skills-state.svelte';
  import KorySelect from '../KorySelect.svelte';
  import NumberStepper from '../NumberStepper.svelte';
  import { formatModelDisplayName } from '$lib/utils/model-picker-options';
  import Boxes from 'lucide-svelte/icons/boxes';
  import Plus from 'lucide-svelte/icons/plus';
  import XCircle from 'lucide-svelte/icons/x-circle';

  $effect(() => {
    if (
      agentSkills.selectedSkill &&
      !agentSkills.skillDraftDirty &&
      agentSkills.skillDraftContent !== agentSkills.selectedSkill.content
    )
      agentSkills.skillDraftContent = agentSkills.selectedSkill.content;
  });
  $effect(() => {
    if (agentSkills.selectedSkill)
      void agentSettingsStore.loadSkillEvaluationCard(agentSkills.selectedSkill);
  });
</script>

      <div class="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <Boxes size={28} class="text-[var(--color-accent)]" />
        <h3 class="text-lg font-semibold">Skills V0.5 Preview</h3>
        <p class="text-sm text-[var(--color-text-muted)]">
          Explore all 186 first-party preview skills and their individual readiness labels from Knowledge → Skills. Available does not mean qualified; blocked skills cannot run automatically.
        </p>
      </div>
    {#if Boolean(agentSettingsStore.skills) && false}
      <div class="flex h-full min-h-0 flex-col">
        <section class="border-b border-[var(--color-border)] bg-[var(--color-surface-2)] p-3">
          <div class="mb-3 flex items-center justify-between gap-3">
            <div>
              <h3 class="text-sm font-semibold text-[var(--color-text-primary)]">Skills</h3>
              <p class="mt-1 text-xs text-[var(--color-text-muted)]">
                Manage, test, and create local instructions available to the agent.
              </p>
            </div>
            <div class="flex items-center gap-2">
              <button
                type="button"
                onclick={() => (agentSkills.showSkillCreator = !agentSkills.showSkillCreator)}
                aria-expanded={agentSkills.showSkillCreator}
                aria-label="Create a new skill"
                class="inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--color-on-accent)] hover:opacity-90"
              >
                <Plus size={14} strokeWidth={2.5} />
                New skill
              </button>
            </div>
          </div>
          {#if agentSkills.showSkillCreator}
            <div
              class="mb-3 rounded-xl border border-[var(--color-accent)]/40 bg-[var(--color-surface-1)] p-3"
            >
              <div class="mb-3 flex items-start justify-between gap-3">
                <div>
                  <h4 class="text-xs font-semibold text-[var(--color-text-primary)]">
                    Create a skill draft
                  </h4>
                  <p class="mt-1 text-[11px] leading-relaxed text-[var(--color-text-muted)]">
                    {agentSkills.skillCreatorMode === 'template'
                      ? 'Start with concrete triggers, non-triggers, a real workflow, and evidence. The draft stays inactive until its trigger tests pass and you activate it.'
                      : 'Write the skill in your own words without completing the routing template. You can edit its generated metadata before activation.'}
                  </p>
                </div>
                <div class="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onclick={() =>
                      (agentSkills.skillCreatorMode =
                        agentSkills.skillCreatorMode === 'template' ? 'freeform' : 'template')}
                    class="rounded-md border border-[var(--color-border)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-secondary)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
                    >{agentSkills.skillCreatorMode === 'template' ? 'Skip template' : 'Use template'}</button
                  >
                  <button
                    type="button"
                    onclick={() => (agentSkills.showSkillCreator = false)}
                    class="rounded-md px-2 py-1 text-[11px] text-[var(--color-text-muted)] hover:bg-[var(--color-surface-3)]"
                    >Close</button
                  >
                </div>
              </div>
              <div class="grid gap-3 lg:grid-cols-2">
                <label class="text-[11px] font-medium text-[var(--color-text-secondary)]">
                  Skill name
                  <input
                    value={agentSkills.newSkillName}
                    oninput={(event) =>
                      (agentSkills.newSkillName = agentSkills.normalizeSkillName(event.currentTarget.value))}
                    placeholder="release-notes-review"
                    class="mt-1 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)] px-3 py-2 text-xs text-[var(--color-text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                  />
                </label>
                <div class="text-[11px] font-medium text-[var(--color-text-secondary)]">
                  Save for
                  <div
                    class="mt-1 flex rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)] p-1"
                  >
                    {#each ['personal', 'project'] as source (source)}
                      <button
                        type="button"
                        onclick={() => (agentSkills.newSkillSource = source as 'personal' | 'project')}
                        class="flex-1 rounded-md px-3 py-1.5 text-xs capitalize transition-colors {agentSkills.newSkillSource ===
                        source
                          ? 'bg-[var(--color-accent)] text-[var(--color-on-accent)]'
                          : 'text-[var(--color-text-muted)] hover:bg-[var(--color-surface-3)]'}"
                        >{source}</button
                      >
                    {/each}
                  </div>
                </div>
                <label
                  class="text-[11px] font-medium text-[var(--color-text-secondary)] lg:col-span-2"
                >
                  What it does and when to use it
                  <input
                    bind:value={agentSkills.newSkillDescription}
                    placeholder="Review release notes for accuracy, user impact, and missing migration guidance."
                    class="mt-1 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)] px-3 py-2 text-xs text-[var(--color-text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                  />
                </label>
                <label class="text-[11px] font-medium text-[var(--color-text-secondary)]">
                  Trigger phrases <span class="font-normal text-[var(--color-text-muted)]"
                    >· one per line</span
                  >
                  <textarea
                    bind:value={agentSkills.newSkillTriggers}
                    rows="2"
                    placeholder={'release notes\nchangelog review'}
                    class="mt-1 w-full resize-none rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)] px-3 py-2 text-xs text-[var(--color-text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                  ></textarea>
                </label>
                <label class="text-[11px] font-medium text-[var(--color-text-secondary)]">
                  Domains <span class="font-normal text-[var(--color-text-muted)]"
                    >· one per line</span
                  >
                  <textarea
                    bind:value={agentSkills.newSkillDomains}
                    rows="2"
                    placeholder={'release\ncommunication'}
                    class="mt-1 w-full resize-none rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)] px-3 py-2 text-xs text-[var(--color-text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                  ></textarea>
                </label>
                <div
                  class="space-y-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-2)] p-3 lg:col-span-2"
                >
                  <div>
                    <h5 class="text-[11px] font-semibold text-[var(--color-text-primary)]">
                      Professional relationships
                    </h5>
                    <p class="mt-1 text-[11px] leading-relaxed text-[var(--color-text-muted)]">
                      Broader concepts form the hierarchy. Facets add cross-cutting practice;
                      requirements are mandatory dependencies; conflicts cannot be selected
                      together.
                    </p>
                  </div>
                  <div class="grid gap-3 lg:grid-cols-2">
                    <div class="space-y-1.5">
                      <span class="text-[11px] font-medium text-[var(--color-text-secondary)]"
                        >Broader concepts</span
                      >
                      <KorySelect
                        compact
                        allowCustom
                        value=""
                        label="Add broader concept"
                        placeholder="Add a broader discipline…"
                        customLabel="Custom skill ID"
                        customPlaceholder="Type a skill ID…"
                        options={agentSkills.skillRelationOptions(agentSkills.newSkillBroader)}
                        onchange={agentSkills.addBroader}
                      />
                      <div class="flex flex-wrap gap-1">
                        {#each agentSkills.newSkillBroader as relation (relation)}
                          <button
                            type="button"
                            aria-label={`Remove broader concept ${relation}`}
                            onclick={() => agentSkills.removeBroader(relation)}
                            class="inline-flex items-center gap-1 rounded-md bg-[var(--color-accent)]/10 px-2 py-1 text-[11px] text-[var(--color-accent)]"
                            >{relation}<XCircle size={11} /></button
                          >
                        {/each}
                      </div>
                    </div>
                    <div class="space-y-1.5">
                      <span class="text-[11px] font-medium text-[var(--color-text-secondary)]"
                        >Cross-cutting facets</span
                      >
                      <KorySelect
                        compact
                        allowCustom
                        value=""
                        label="Add cross-cutting facet"
                        placeholder="Add a professional facet…"
                        customLabel="Custom skill ID"
                        customPlaceholder="Type a skill ID…"
                        options={agentSkills.skillRelationOptions(agentSkills.newSkillFacets)}
                        onchange={(value) => {
                          const relation = agentSkills.normalizeSkillName(value);
                          if (relation)
                            agentSkills.newSkillFacets = [...new Set([...agentSkills.newSkillFacets, relation])];
                        }}
                      />
                      <div class="flex flex-wrap gap-1">
                        {#each agentSkills.newSkillFacets as relation (relation)}
                          <button
                            type="button"
                            aria-label={`Remove facet ${relation}`}
                            onclick={() =>
                              (agentSkills.newSkillFacets = agentSkills.newSkillFacets.filter((name) => name !== relation))}
                            class="inline-flex items-center gap-1 rounded-md bg-[var(--color-surface-3)] px-2 py-1 text-[11px] text-[var(--color-text-secondary)]"
                            >{relation}<XCircle size={11} /></button
                          >
                        {/each}
                      </div>
                    </div>
                    <div class="space-y-1.5">
                      <span class="text-[11px] font-medium text-[var(--color-text-secondary)]"
                        >Required skills</span
                      >
                      <KorySelect
                        compact
                        allowCustom
                        value=""
                        label="Add required skill"
                        placeholder="Add a required skill…"
                        customLabel="Custom skill ID"
                        customPlaceholder="Type a skill ID…"
                        options={agentSkills.skillRelationOptions(agentSkills.newSkillRequires)}
                        onchange={(value) => {
                          const relation = agentSkills.normalizeSkillName(value);
                          if (relation)
                            agentSkills.newSkillRequires = [...new Set([...agentSkills.newSkillRequires, relation])];
                        }}
                      />
                      <div class="flex flex-wrap gap-1">
                        {#each agentSkills.newSkillRequires as relation (relation)}
                          <button
                            type="button"
                            aria-label={`Remove required skill ${relation}`}
                            onclick={() =>
                              (agentSkills.newSkillRequires = agentSkills.newSkillRequires.filter(
                                (name) => name !== relation,
                              ))}
                            class="inline-flex items-center gap-1 rounded-md bg-[var(--color-surface-3)] px-2 py-1 text-[11px] text-[var(--color-text-secondary)]"
                            >{relation}<XCircle size={11} /></button
                          >
                        {/each}
                      </div>
                    </div>
                    <div class="space-y-1.5">
                      <span class="text-[11px] font-medium text-[var(--color-text-secondary)]"
                        >Conflicting skills</span
                      >
                      <KorySelect
                        compact
                        allowCustom
                        value=""
                        label="Add conflicting skill"
                        placeholder="Add an incompatible skill…"
                        customLabel="Custom skill ID"
                        customPlaceholder="Type a skill ID…"
                        options={agentSkills.skillRelationOptions(agentSkills.newSkillConflicts)}
                        onchange={(value) => {
                          const relation = agentSkills.normalizeSkillName(value);
                          if (relation)
                            agentSkills.newSkillConflicts = [...new Set([...agentSkills.newSkillConflicts, relation])];
                        }}
                      />
                      <div class="flex flex-wrap gap-1">
                        {#each agentSkills.newSkillConflicts as relation (relation)}
                          <button
                            type="button"
                            aria-label={`Remove conflicting skill ${relation}`}
                            onclick={() =>
                              (agentSkills.newSkillConflicts = agentSkills.newSkillConflicts.filter(
                                (name) => name !== relation,
                              ))}
                            class="inline-flex items-center gap-1 rounded-md bg-[var(--color-warning)]/10 px-2 py-1 text-[11px] text-[var(--color-warning)]"
                            >{relation}<XCircle size={11} /></button
                          >
                        {/each}
                      </div>
                    </div>
                  </div>
                </div>
                <div class="space-y-1.5">
                  <span class="text-[11px] font-medium text-[var(--color-text-secondary)]"
                    >Target media</span
                  >
                  <KorySelect
                    compact
                    allowCustom
                    value=""
                    label="Add target medium"
                    placeholder="Add a target medium…"
                    customLabel="Custom medium"
                    customPlaceholder="Type your own medium…"
                    options={[
                      { value: 'any', label: 'Any medium' },
                      { value: 'web', label: 'Web' },
                      { value: 'native', label: 'Native desktop' },
                      { value: 'mobile', label: 'Mobile' },
                      { value: 'terminal', label: 'Terminal' },
                      { value: 'game', label: 'Game' },
                      { value: 'spatial', label: 'Spatial' },
                      { value: 'embedded', label: 'Embedded' },
                    ].filter((option) => !agentSkills.newSkillTargetMedia.includes(option.value))}
                    onchange={agentSkills.addTargetMedium}
                  />
                  <div class="flex flex-wrap gap-1">
                    {#each agentSkills.newSkillTargetMedia as medium (medium)}
                      <button
                        type="button"
                        aria-label={`Remove target medium ${medium}`}
                        disabled={agentSkills.newSkillTargetMedia.length === 1}
                        onclick={() =>
                          (agentSkills.newSkillTargetMedia = agentSkills.newSkillTargetMedia.filter(
                            (value) => value !== medium,
                          ))}
                        class="inline-flex items-center gap-1 rounded-md bg-[var(--color-surface-3)] px-2 py-1 text-[11px] text-[var(--color-text-secondary)] disabled:cursor-not-allowed disabled:opacity-50"
                        >{medium}<XCircle size={11} /></button
                      >
                    {/each}
                  </div>
                </div>
                <label class="text-[11px] font-medium text-[var(--color-text-secondary)]">
                  Exclusion phrases <span class="font-normal text-[var(--color-text-muted)]"
                    >· one per line</span
                  >
                  <textarea
                    bind:value={agentSkills.newSkillExcludes}
                    rows="3"
                    placeholder={'marketing-only rewrite\nunrelated deployment'}
                    class="mt-1 w-full resize-none rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)] px-3 py-2 text-xs text-[var(--color-text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                  ></textarea>
                </label>
                <div
                  class="grid gap-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-2)] p-3 lg:col-span-2 sm:grid-cols-2"
                >
                  <div>
                    <div class="mb-2 text-[11px] font-medium text-[var(--color-text-secondary)]">
                      Hierarchy depth
                    </div>
                    <NumberStepper
                      compact
                      value={agentSkills.newSkillDepth}
                      min={0}
                      max={32}
                      label="Skill hierarchy depth"
                      onchange={(value) => (agentSkills.newSkillDepth = value)}
                    />
                    <p class="mt-1 text-[11px] text-[var(--color-text-muted)]">
                      Updated from broader concepts and verified server-side against the graph.
                    </p>
                  </div>
                  <div>
                    <div class="mb-2 text-[11px] font-medium text-[var(--color-text-secondary)]">
                      Context budget
                    </div>
                    <NumberStepper
                      compact
                      value={agentSkills.newSkillContextBudget}
                      min={100}
                      max={20000}
                      step={100}
                      label="Skill context budget"
                      onchange={(value) => (agentSkills.newSkillContextBudget = value)}
                    />
                    <p class="mt-1 text-[11px] text-[var(--color-text-muted)]">
                      Maximum injected characters for this skill, including its prompt header.
                    </p>
                  </div>
                </div>
                <label class="text-[11px] font-medium text-[var(--color-text-secondary)]">
                  Should trigger <span class="font-normal text-[var(--color-text-muted)]"
                    >· at least two, one per line</span
                  >
                  <textarea
                    bind:value={agentSkills.newSkillPositiveExample}
                    rows="3"
                    placeholder={'Review these release notes before launch\nCheck this changelog for missing migration guidance'}
                    class="mt-1 w-full resize-none rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)] px-3 py-2 text-xs text-[var(--color-text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                  ></textarea>
                </label>
                <label class="text-[11px] font-medium text-[var(--color-text-secondary)]">
                  Should not trigger <span class="font-normal text-[var(--color-text-muted)]"
                    >· at least two, one per line</span
                  >
                  <textarea
                    bind:value={agentSkills.newSkillNegativeExample}
                    rows="3"
                    placeholder={'Fix this runtime crash\nDesign a settings screen'}
                    class="mt-1 w-full resize-none rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)] px-3 py-2 text-xs text-[var(--color-text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                  ></textarea>
                </label>
                <label
                  class="text-[11px] font-medium text-[var(--color-text-secondary)] lg:col-span-2"
                >
                  Instructions
                  <textarea
                    bind:value={agentSkills.newSkillInstructions}
                    rows="5"
                    placeholder={'Describe the workflow in order. Include decisions, constraints, failure and recovery behavior, and what must be verified before completion.'}
                    class="mt-1 w-full resize-y rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)] px-3 py-2 font-mono text-xs leading-relaxed text-[var(--color-text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                  ></textarea>
                </label>
                <label
                  class="text-[11px] font-medium text-[var(--color-text-secondary)] lg:col-span-2"
                >
                  Completion evidence <span class="font-normal text-[var(--color-text-muted)]"
                    >· one item per line</span
                  >
                  <textarea
                    bind:value={agentSkills.newSkillEvidence}
                    rows="2"
                    placeholder={'Factual review complete\nRendered output verified'}
                    class="mt-1 w-full resize-none rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)] px-3 py-2 text-xs text-[var(--color-text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
                  ></textarea>
                </label>
              </div>
              <div class="mt-3 flex items-center justify-between gap-3">
                <p class="text-[11px] text-[var(--color-text-muted)]">
                  Personal skills follow you. Project skills live with this workspace.
                </p>
                <button
                  type="button"
                  onclick={() => void agentSkills.createSkill()}
                  disabled={!agentSkills.normalizeSkillName(agentSkills.newSkillName) ||
                    agentSkills.newSkillDescription.trim().length < 40 ||
                    agentSkills.newSkillInstructions.trim().length < 40 ||
                    agentSkills.splitSkillLines(agentSkills.newSkillDomains).length < 1 ||
                    agentSkills.splitSkillLines(agentSkills.newSkillTriggers).length < 1 ||
                    agentSkills.splitSkillLines(agentSkills.newSkillPositiveExample).length < 2 ||
                    agentSkills.splitSkillLines(agentSkills.newSkillNegativeExample).length < 2 ||
                    agentSkills.splitSkillLines(agentSkills.newSkillEvidence).length < 1}
                  class="rounded-lg bg-[var(--color-accent)] px-4 py-2 text-xs font-semibold text-[var(--color-on-accent)] disabled:cursor-not-allowed disabled:bg-[var(--color-surface-3)] disabled:text-[var(--color-text-muted)] disabled:shadow-none"
                  >Create draft</button
                >
              </div>
            </div>
          {/if}
          <div class="flex gap-2">
            <input
              bind:value={agentSkills.skillPreviewPrompt}
              onkeydown={(event) => event.key === 'Enter' && void agentSkills.runSkillPreview()}
              aria-label="Task to preview skill selection"
              placeholder="Preview which local skills a task will use…"
              class="min-w-0 flex-1 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)] px-3 py-2 text-xs text-[var(--color-text-primary)] focus:border-[var(--color-accent)] focus:outline-none"
            />
            <button
              type="button"
              onclick={() => void agentSkills.runSkillPreview()}
              disabled={!agentSkills.skillPreviewPrompt.trim()}
              class="rounded-lg bg-[var(--color-accent)] px-3 py-2 text-xs font-medium text-[var(--color-on-accent)] disabled:cursor-not-allowed disabled:bg-[var(--color-surface-3)] disabled:text-[var(--color-text-muted)] disabled:shadow-none"
              >Preview routing plan</button
            >
          </div>
          {#if agentSettingsStore.skillResolutionPreview}
            {@const preview = agentSettingsStore.skillResolutionPreview!}
            <div class="mt-2 text-[11px] text-[var(--color-text-muted)]">
              Planning-only routing preview · {preview.selected.length} selected ·
              {preview.totalContextCost}/{preview.contextBudget} context characters ({preview.contextOverheadCost}
              manifest/header) ·
              {preview.blocked ? 'routing blocked pending a decision' : 'routing valid'}
            </div>
            <p class="mt-1 text-[11px] leading-relaxed text-[var(--color-text-muted)]">
              {preview.planningLimit} This preview never claims that the current manager turn will fit.
            </p>
            {#if preview.selected.length}
              <div class="mt-2 flex flex-wrap gap-1.5">
                {#each preview.selected as item (item.skill.hash)}
                  <span
                    title={`${item.reason}${item.representation === 'full' ? '' : ` · ${item.omittedDetailChars} detailed characters omitted to fit context`}`}
                    class="rounded px-2 py-1 text-[11px] {item.representation === 'full'
                      ? 'bg-[var(--color-accent)]/10 text-[var(--color-accent)]'
                      : 'bg-[var(--color-warning)]/10 text-[var(--color-warning)]'}"
                    >{item.skill.name} · {item.representation} · {item.contextCost}</span
                  >
                {/each}
              </div>
            {/if}
            {#if preview.compressedByBudget.length}
              <div
                class="mt-2 rounded-lg border border-[var(--color-warning)]/30 bg-[var(--color-warning)]/5 p-2 text-[11px] leading-relaxed text-[var(--color-text-secondary)]"
              >
                Context-aware compression is active. Koryphaios retained each affected skill’s
                operating contract, safety boundaries, and completion evidence while omitting
                extended rationale and examples:
                {preview.compressedByBudget
                  .map(
                    (item) =>
                      `${item.name} (${item.representation}, ${item.contextCost}/${item.fullContextCost} chars)`,
                  )
                  .join(' · ')}
              </div>
            {/if}
            {#if preview.rejectedCandidates.length}
              <details
                class="mt-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-1)] p-2 text-[11px]"
              >
                <summary class="cursor-pointer text-[var(--color-text-secondary)]">
                  Why {preview.rejectedCandidateCount} other skill candidates were not selected
                  {preview.rejectedCandidatesTruncated
                    ? '(showing the highest-signal reasons)'
                    : ''}
                </summary>
                <div class="mt-2 grid gap-1.5">
                  {#each preview.rejectedCandidates as candidate (candidate.name)}
                    <div class="grid grid-cols-[minmax(8rem,0.32fr)_minmax(0,1fr)] gap-2">
                      <span class="font-medium text-[var(--color-text-primary)]"
                        >{candidate.name}</span
                      >
                      <span class="text-[var(--color-text-muted)]">{candidate.reason}</span>
                    </div>
                  {/each}
                </div>
              </details>
            {/if}
            {#each preview.collisions as collision (collision.name)}
              <div
                class="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--color-warning)]/40 bg-[var(--color-warning)]/5 p-2 text-[11px]"
              >
                <span class="text-[var(--color-text-secondary)]"
                  >Choose {collision.name} for this preview:</span
                >
                {#each ['project', 'personal'] as source (source)}
                  <button
                    type="button"
                    onclick={() => {
                      agentSkills.skillCollisionChoices = {
                        ...agentSkills.skillCollisionChoices,
                        [collision.name]: source as 'personal' | 'project',
                      };
                      void agentSkills.runSkillPreview();
                    }}
                    class="rounded px-2 py-1 {agentSkills.skillCollisionChoices[collision.name] === source
                      ? 'bg-[var(--color-accent)] text-[var(--color-on-accent)]'
                      : 'bg-[var(--color-surface-3)] text-[var(--color-text-secondary)]'}"
                    >Use {source}</button
                  >
                {/each}
              </div>
            {/each}
            {#if preview.selectionConflicts.length || preview.hierarchyErrors.length || preview.omittedByBudget.length}
              <div class="mt-2 text-[11px] text-[var(--color-error)]">
                {[
                  ...preview.selectionConflicts.map(
                    (item) => `${item.left} conflicts with ${item.right}`,
                  ),
                  ...preview.hierarchyErrors,
                  ...preview.omittedByBudget.map((name) => `${name} omitted by context budget`),
                ].join(' · ')}
              </div>
            {/if}
          {/if}
        </section>
        <div class="grid min-h-0 flex-1 grid-cols-[minmax(190px,0.36fr)_minmax(0,1fr)]">
          <aside
            class="min-h-0 overflow-y-auto border-r border-[var(--color-border)] bg-[var(--color-surface-1)] p-2"
          >
            <div
              class="px-2 py-2 text-[10px] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]"
            >
              Local library · {agentSkills.activeSkillCount} active
              {#if agentSettingsStore.bundledUpdateCount > 0}
                <span
                  class="ml-1 rounded bg-[var(--color-accent)]/15 px-1.5 py-0.5 text-[var(--color-accent)]"
                  >{agentSettingsStore.bundledUpdateCount} update{agentSettingsStore.bundledUpdateCount >
                  1
                    ? 's'
                    : ''} available</span
                >
              {/if}
            </div>
            {#each agentSettingsStore.skills as skill (`${skill.source}:${skill.name}:${skill.state}`)}
              <button
                onclick={() => {
                  agentSkills.selectedSkillKey = `${skill.source}:${skill.name}:${skill.state}`;
                  agentSkills.skillDraftDirty = false;
                }}
                class="mb-1 w-full rounded-lg border py-2 pr-2.5 text-left transition-colors {agentSkills.selectedSkill?.name ===
                  skill.name &&
                agentSkills.selectedSkill?.source === skill.source &&
                agentSkills.selectedSkill?.state === skill.state
                  ? 'border-[var(--color-accent)] bg-[var(--color-surface-3)]'
                  : 'border-transparent hover:bg-[var(--color-surface-2)]'}"
                style="padding-left: 10px"
              >
                <div class="flex items-center justify-between gap-2">
                  <span class="truncate text-xs font-medium text-[var(--color-text-primary)]"
                    >{skill.name}</span
                  >
                  <div class="flex shrink-0 items-center gap-1">
                    {#if skill.bundledUpdateAvailable}
                      <span
                        class="rounded bg-[var(--color-accent)]/15 px-1.5 py-0.5 text-[11px] text-[var(--color-accent)]"
                        title="A newer bundled version is available. Use Compare to review and merge."
                        >update</span
                      >
                    {/if}
                    <span
                      class="rounded px-1.5 py-0.5 text-[11px] {skill.state === 'active'
                        ? 'bg-[var(--color-success)]/15 text-[var(--color-success)]'
                        : 'bg-[var(--color-warning)]/15 text-[var(--color-warning)]'}"
                      >{skill.state}</span
                    >
                  </div>
                </div>
                <div class="mt-1 text-[11px] text-[var(--color-text-muted)]">
                  {skill.source} · v{skill.metadata.version}
                </div>
              </button>
            {/each}
          </aside>
          {#if agentSkills.selectedSkill}
            <section class="flex min-h-0 flex-col">
              <div
                class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--color-border)] bg-[var(--color-surface-2)] px-4 py-2"
              >
                <div class="min-w-0">
                  <div class="text-sm font-semibold text-[var(--color-text-primary)]">
                    {agentSkills.selectedSkill.name}
                  </div>
                  <div class="truncate text-[11px] text-[var(--color-text-muted)]">
                    {agentSkills.selectedSkill.description} · base {agentSkills.selectedSkill.metadata.baseVersion} · budget {agentSkills.selectedSkill
                      .metadata.contextBudget}
                  </div>
                </div>
                <div class="flex items-center gap-2">
                  <button
                    onclick={() => {
                      agentSkills.skillDraftContent = agentSkills.selectedSkill.content;
                      agentSkills.skillDraftDirty = false;
                    }}
                    disabled={!agentSkills.skillDraftDirty}
                    class="rounded-md border border-[var(--color-border)] px-2 py-1 text-xs text-[var(--color-text-secondary)] disabled:opacity-40"
                    >Reset</button
                  >
                  <button
                    onclick={() => void agentSkills.saveSelectedSkillDraft()}
                    disabled={!agentSkills.skillDraftDirty}
                    class="rounded-md bg-[var(--color-accent)] px-2 py-1 text-xs text-[var(--color-on-accent)] disabled:cursor-not-allowed disabled:bg-[var(--color-surface-3)] disabled:text-[var(--color-text-muted)] disabled:shadow-none"
                    >Save draft</button
                  >
                  {#if agentSkills.selectedSkill.state === 'draft'}<button
                      onclick={() => agentSettingsStore.testAndActivateSkill(agentSkills.selectedSkill)}
                      class="rounded-md bg-[var(--color-success)] px-2 py-1 text-xs text-[var(--color-on-success)]"
                      >Test & activate</button
                    >{/if}
                </div>
              </div>
              <div
                class="flex flex-wrap gap-1.5 border-b border-[var(--color-border)] px-4 py-2 text-[11px] text-[var(--color-text-muted)]"
              >
                {#each agentSkills.selectedSkill.metadata.broader as broader (broader)}<span
                    class="rounded bg-[var(--color-accent)]/10 px-1.5 py-0.5 text-[var(--color-accent)]"
                    >broader: {broader}</span
                  >{/each}
                {#each agentSkills.selectedSkill.metadata.facets as facet (facet)}<span
                    class="rounded bg-[var(--color-info)]/10 px-1.5 py-0.5 text-[var(--color-info)]"
                    >facet: {facet}</span
                  >{/each}
                {#each agentSkills.selectedSkill.metadata.domains as domain (domain)}<span
                    class="rounded bg-[var(--color-surface-3)] px-1.5 py-0.5">{domain}</span
                  >{/each}
                {#each agentSkills.selectedSkill.metadata.activation as term (term)}<span
                    class="rounded bg-[var(--color-surface-3)] px-1.5 py-0.5">trigger: {term}</span
                  >{/each}
                {#each agentSkills.selectedSkill.metadata.requires as requirement (requirement)}<span
                    class="rounded bg-[var(--color-info)]/10 px-1.5 py-0.5 text-[var(--color-info)]"
                    >requires: {requirement}</span
                  >{/each}
                {#each agentSkills.selectedSkill.metadata.conflicts as conflict (conflict)}<span
                    class="rounded bg-[var(--color-warning)]/10 px-1.5 py-0.5 text-[var(--color-warning)]"
                    >conflicts: {conflict}</span
                  >{/each}
                {#if agentSkills.selectedSkill.validation.warnings.length}<span
                    class="text-[var(--color-warning)]"
                    >{agentSkills.selectedSkill.validation.warnings.join(' · ')}</span
                  >{/if}
                {#if agentSkills.selectedSkill.validation.errors.length}<span class="text-[var(--color-error)]"
                    >{agentSkills.selectedSkill.validation.errors.join(' · ')}</span
                  >{/if}
              </div>
              <div
                class="border-b border-[var(--color-border)] px-4 py-2 text-[11px] text-[var(--color-text-muted)]"
              >
                {#if agentSkills.selectedSkillQualifications.length}
                  <span class="font-semibold text-[var(--color-text-secondary)]"
                    >Measured harness evidence:</span
                  >
                  {#each agentSkills.selectedSkillQualifications as record, i (i)}
                    <span class="ml-2"
                      >{record.provider}:{formatModelDisplayName(record.model, {
                        provider: record.provider,
                      })} · {record.role} · {record.successes}/{record.sampleSize}
                      pass · quality {Math.round(record.quality * 100)}%</span
                    >
                  {/each}
                {:else}
                  No measured harness qualification yet. Unknown models are not assigned a
                  fabricated rank.
                {/if}
              </div>
              <div
                class="border-b border-[var(--color-border)] px-4 py-2 text-[11px] text-[var(--color-text-muted)]"
              >
                {#if agentSkills.selectedSkillEvaluation}
                  {@const gate = agentSkills.selectedSkillEvaluation!.gate}
                  <span class="font-semibold text-[var(--color-text-secondary)]"
                    >Promotion evidence:</span
                  >
                  <span
                    class="ml-2 rounded px-1.5 py-0.5 {gate.status === 'ready'
                      ? 'bg-[var(--color-success)]/15 text-[var(--color-success)]'
                      : gate.status === 'blocked'
                        ? 'bg-[var(--color-error)]/15 text-[var(--color-error)]'
                        : 'bg-[var(--color-warning)]/15 text-[var(--color-warning)]'}"
                    >{gate.status}</span
                  >
                  <span class="ml-2"
                    >{gate.candidateRuns} observed runs · {gate.distinctProviders} providers · {gate.distinctModels}
                    models · {gate.humanBlindReviews} blinded review{gate.humanBlindReviews === 1
                      ? ''
                      : 's'}</span
                  >
                  {#if gate.reasons.length}<div class="mt-1">{gate.reasons.join(' · ')}</div>{/if}
                  <div class="mt-1">
                    {agentSkills.selectedSkillEvaluation!.cases.length} evaluation cases are derived from the skill’s
                    visible trigger and non-trigger contract. No model score is shown until evidence is
                    recorded.
                  </div>
                {:else}
                  Loading the evidence card…
                {/if}
              </div>
            </section>
          {:else}
            <div class="flex items-center justify-center text-sm text-[var(--color-text-muted)]">
              No local skills found.
            </div>
          {/if}
        </div>
      </div>
    {/if}
