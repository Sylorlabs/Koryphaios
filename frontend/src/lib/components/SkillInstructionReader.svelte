<script lang="ts">
  import { renderInertSkillInstructions } from '$lib/utils/render-inert-skill-instructions';
  import BookOpen from 'lucide-svelte/icons/book-open';
  import Code2 from 'lucide-svelte/icons/code-2';
  import { agentSettingsStore, type SkillRevision, type SkillRepresentationPreview } from '$lib/stores/agent-settings.svelte';
  import '$lib/styles/document.css';
  let { skill, scopeKey, unsaved = false }: { skill: SkillRevision; scopeKey: string; unsaved?: boolean } = $props();
  const modes = [
    { id:'full' as const, label:'Full', help:'Full runtime instruction body, including mandatory core and available professional detail.' },
    { id:'compact' as const, label:'Compact', help:'The runtime compact form. Some packages retain their complete instructions rather than truncate them.' },
    { id:'minimal' as const, label:'Minimal', help:'The context-pressure fallback. Mandatory operating contracts are retained.' },
  ];
  let mode = $state<'full'|'compact'|'minimal'>('full');
  let exact = $state(false);
  let data = $state<SkillRepresentationPreview|null>(null);
  let error = $state('');
  let loading = $state(false);
  let requestRevision = $state(0);
  $effect(() => {
    const revision=skill, scope=scopeKey, retry=requestRevision;
    void retry;
    data=null;error='';loading=false;
    if (!scope || !revision.hash) { error='Select a local skill revision.'; return; }
    const controller = new AbortController();
    loading=true;
    agentSettingsStore.readSkillRepresentationPreview(revision, controller.signal).then(result => {
      if (!controller.signal.aborted) { data=result;loading=false; }
    }).catch(err => {
      if (!controller.signal.aborted) { error=err instanceof Error?err.message:'Saved instructions unavailable.';loading=false; }
    });
    return () => controller.abort();
  });
  const body=$derived(data?.[mode] ?? '');
  // Skill instructions are inert reading material. No external resources,
  // navigation, styles, scripts, forms or embedded contexts in the read view.
  // Exact text remains available without transforming the stored bytes.
  const rendered=$derived(renderInertSkillInstructions(body));
</script>

<section class="instruction-reader" aria-label="Runtime skill instructions">
  <header class="reader-header">
    <div>
      <h4>What the agent receives</h4>
      <p>Saved revision · {skill.source} · {skill.state === 'draft' ? 'Inactive draft preview' : skill.validation.valid ? 'Active revision' : 'Invalid revision'}</p>
    </div>
    <button type="button" class="exact-toggle" aria-pressed={exact} onclick={() => exact=!exact}>
      {#if exact}<BookOpen size={14}/> Rendered view{:else}<Code2 size={14}/> Exact text{/if}
    </button>
  </header>
  <div class="representation-tabs" role="group" aria-label="Runtime instruction representation">
    {#each modes as item (item.id)}
      <button type="button" aria-pressed={mode===item.id} class:selected={mode===item.id} onclick={() => mode=item.id}>{item.label}</button>
    {/each}
  </div>
  <p class="reader-hint">{modes.find(item=>item.id===mode)?.help}</p>
  {#if skill.state==='draft'}<p class="reader-notice">This is an inactive draft. No agent receives it until it is validated, activated and selected.</p>{/if}
  {#if !skill.validation.valid}<p class="reader-notice">This revision is invalid and cannot be selected as active guidance.</p>{/if}
  {#if unsaved}<p class="reader-notice">Showing the last saved revision. Pending edits appear here after autosave succeeds.</p>{/if}
  {#if loading}<p class="reader-status" role="status">Loading exact saved instructions…</p>
  {:else if error}<div class="reader-status" role="status">{error} <button type="button" onclick={() => requestRevision++}>Retry</button></div>
  {:else if data}
    {#if exact}<pre class="exact-body" aria-label="Exact runtime instruction body">{body}</pre>
    {:else}<article class="kory-document rendered-body" aria-label="Rendered runtime instruction body">{@html rendered}</article>{/if}
  {/if}
  <footer>Uses the runtime formatter and the current default skill inventory. Actual selection, collision choices, context budget, task reason, header and reminder mode are determined at run time. Rendered view omits active resources; Exact text is the unchanged body.</footer>
</section>

<style>
  .instruction-reader { border-radius: var(--radius-lg); background: var(--color-surface-1); overflow: hidden; min-width: 0; }
  .reader-header { display:flex; gap:12px; align-items:center; justify-content:space-between; padding:18px 22px 6px; flex-wrap:wrap; }
  .reader-header h4 { font-size:16px; font-weight:650; color:var(--color-text-primary); margin:0 0 4px; }
  .reader-header p,.reader-hint,.instruction-reader footer { color:var(--color-text-muted); font-size:12px; line-height:1.6; }
  .exact-toggle { display:inline-flex; align-items:center; gap:7px; padding:7px 11px; border-radius:7px; background:var(--color-surface-3); font-size:12px; color:var(--color-text-primary); }
  .representation-tabs { display:flex; flex-wrap:wrap; gap:4px; margin:12px 22px 8px; width:max-content; max-width:calc(100% - 44px); background:var(--color-surface-2); border-radius:8px; padding:4px; }
  .representation-tabs button { padding:7px 13px; border-radius:6px; font-size:13px; color:var(--color-text-muted); }
  .representation-tabs .selected { background:var(--color-surface-4); color:var(--color-text-primary); font-weight:600; }
  .reader-hint,.reader-notice,.reader-status { margin:8px 22px; }
  .reader-notice { color:var(--color-text-secondary); font-size:12px; padding:8px 10px; border-radius:7px; background:var(--color-surface-2); }
  .reader-status { color:var(--color-text-muted); font-size:13px; padding:14px; }
  .reader-status button { color:var(--color-accent); text-decoration:underline; }
  .rendered-body,.exact-body { min-width:0; max-width:100%; padding:20px 24px; overflow-wrap:anywhere; }
  .exact-body { margin:0; white-space:pre-wrap; font:13px/1.75 var(--font-mono); background:var(--color-surface-0); color:var(--color-text-primary); }
  .instruction-reader footer { padding:12px 22px 18px; border-top:1px solid var(--color-border); }
  button:focus-visible { outline:2px solid var(--color-accent); outline-offset:2px; }
</style>
