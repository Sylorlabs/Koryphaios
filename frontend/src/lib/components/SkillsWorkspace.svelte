<script lang="ts">
  import { base as appBase } from '$app/paths';
  import { onMount, tick, untrack } from 'svelte';
  import { captureSkillEditScope,isCurrentSkillScope,skillScopeKey } from '$lib/utils/skill-edit-scope';
  import { initialDraft,updateDraft,settleDraft,storedSource,skillRevisionKey,skillLaneKey,type DraftBuffer } from '$lib/utils/skill-draft-buffer';
  import {
    agentSettingsStore,
    type SkillConversionPreview,
    type SkillDocumentSpec,
    type SkillFormatKind,
    type SkillRevision,
  } from '$lib/stores/agent-settings.svelte';
  import SkillPreviewBadge from './SkillPreviewBadge.svelte';
  import KorySelect from './KorySelect.svelte';
  import NumberStepper from './NumberStepper.svelte';
  import DocumentEditor from './DocumentEditor.svelte';
  import SkillInstructionReader from './SkillInstructionReader.svelte';
  import BookOpen from 'lucide-svelte/icons/book-open';
  import PenLine from 'lucide-svelte/icons/pen-line';
  import Code2 from 'lucide-svelte/icons/code-2';
  import Columns2 from 'lucide-svelte/icons/columns-2';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { saveComposerDraft } from '$lib/stores/composer-drafts';
  import KnowledgeScope from './KnowledgeScope.svelte';
  import { projectDisplayName, projectStore } from '$lib/stores/project.svelte';
  import SkillHierarchy from './SkillHierarchy.svelte';
  import { skillInventoryCounts } from './skill-hierarchy';
  import ArrowLeft from 'lucide-svelte/icons/arrow-left';
  import CheckCircle from 'lucide-svelte/icons/check-circle';
  import FileDiff from 'lucide-svelte/icons/file-diff';
  import FlaskConical from 'lucide-svelte/icons/flask-conical';
  import Plus from 'lucide-svelte/icons/plus';
  import Save from 'lucide-svelte/icons/save';
  import Search from 'lucide-svelte/icons/search';
  import Sparkles from 'lucide-svelte/icons/sparkles';
  import X from 'lucide-svelte/icons/x';

  let { active = true }: { active?: boolean } = $props();

  type DetailTab = 'overview' | 'editor' | 'evidence' | 'health';
  type EditorMode = 'visual' | 'source' | 'split';
  type LibraryGroup = 'Drafts' | 'Updates' | 'Needs attention' | 'Active';

  let selectedKey = $state('');
  let detailTab = $state<DetailTab>('editor');
  let editorMode = $state<EditorMode>('visual');
  let reading = $state(true);
  let searchQuery = $state('');
  let sourceFilter = $state('all');
  let statusFilter = $state('all');
  let buffers = $state<Record<string,DraftBuffer>>({});
  const saveTimers=new Map<string,ReturnType<typeof setTimeout>>();
  let activating=$state<string|null>(null);
  let mounted=true;
  const scope=$derived(agentSettingsStore.skillEditScope);
  const visibleScope=$derived(skillScopeKey(scope));
  let lastScope='';
  const scopeSelections=new Map<string,string>();
  const pendingFor=(skill:SkillRevision)=>buffers[skillLaneKey(scope,skill)];
  const putBuffer=(lane:string,buffer:DraftBuffer)=>{buffers={...buffers,[lane]:buffer};};
  function cancelTimer(lane:string){const timer=saveTimers.get(lane);if(timer)clearTimeout(timer);saveTimers.delete(lane);}
  function scheduleSave(lane:string,delay=650){
    cancelTimer(lane);
    const buffer=buffers[lane];
    if(!mounted||!buffer?.dirty||buffer.saving||buffer.conflict||buffer.error||!isCurrentSkillScope(buffer.scope))return;
    saveTimers.set(lane,setTimeout(()=>{saveTimers.delete(lane);void flushDraft(lane);},delay));
  }

  let showDetailOnNarrow = $state(false);
  let routingOpen = $state(false);
  let creatorOpen = $state(false);
  let creatorStep = $state<1 | 2 | 3>(1);
  let comparisonMode = $state<'revision' | 'bundled' | null>(null);
  let conversionTarget = $state<SkillFormatKind>('html');
  let conversionExtension = $state('prompt');
  let conversionRenderer = $state<'markdown' | 'plain' | 'html'>('plain');
  let conversionPreview = $state<SkillConversionPreview | null>(null);
  let liveStatus = $state('');
  let sectionChoices = $state<Record<string, 'local' | 'bundled'>>({});
  let cherryPickOpen = $state(false);
  let handingToAgent = $state(false);
  let modalReturnFocus: HTMLElement | null = null;

  let newName = $state('');
  let newSource = $state<'personal' | 'project'>('personal');
  let newDescription = $state('');
  let newFormat = $state<SkillFormatKind>('markdown');
  let newExtension = $state('prompt');
  let newRenderer = $state<'markdown' | 'plain' | 'html'>('plain');
  let newInstructions = $state('');
  let newDomains = $state('');
  let newTriggers = $state('');
  let newPositive = $state('');
  let newNegative = $state('');
  let newEvidence = $state('');
  let newBroader = $state('');
  let newRequires = $state('');
  let newConflicts = $state('');
  let newExcludes = $state('');
  let newTargetMedium = $state('any');
  let newContextBudget = $state(4000);

  const revisionKey=(skill:SkillRevision)=>skillRevisionKey(scope,skill);
  const hasDirtySkillBuffer=(skill:SkillRevision)=>Boolean(pendingFor(skill)?.dirty);
  const isBundled=(skill:SkillRevision)=>skill.source==='personal'&&(Boolean(skill.updateConflict)||agentSettingsStore.skills.some(row=>row.source==='personal'&&row.name===skill.name&&Boolean(row.updateConflict)));
  const splitLines = (value: string) =>
    value
      .split(/\r?\n|,/)
      .map((item) => item.trim())
      .filter(Boolean);
  const normalizeName = (value: string) =>
    value
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64);
  const normalizeExtension = (value: string) =>
    value
      .toLowerCase()
      .trim()
      .replace(/^\.+/, '')
      .replace(/[^a-z0-9_-]/g, '')
      .slice(0, 17);
  const isSafeCustomExtension = (value: string) => {
    const extension = normalizeExtension(value);
    return (
      /^[a-z0-9](?:[a-z0-9_-]{0,15}[a-z0-9])?$/.test(extension) &&
      !['json', 'kory'].includes(extension)
    );
  };

  let selectedSkill = $derived(
    (scope ? agentSettingsStore.skills.find((skill) => revisionKey(skill) === selectedKey) ??
      Object.values(buffers).find(buffer=>buffer.dirty&&skillRevisionKey(buffer.scope,buffer.revision)===selectedKey&&skillScopeKey(buffer.scope)===visibleScope)?.revision ??
      agentSettingsStore.skills.find((skill) => skill.state === 'draft') ??
      agentSettingsStore.skills[0] : undefined),
  );
  let selectedScope = $derived(creatorOpen ? newSource : (selectedSkill?.source ?? 'personal'));
  let inventory = $derived(skillInventoryCounts(agentSettingsStore.skills));
  let dirtyCount = $derived(Object.values(buffers).filter((buffer) => buffer.dirty).length);
  let creatorDirty = $derived(
    Boolean(
      newName ||
      newDescription ||
      newInstructions ||
      newDomains ||
      newTriggers ||
      newPositive ||
      newNegative ||
      newEvidence ||
      newBroader ||
      newRequires ||
      newConflicts ||
      newExcludes ||
      newSource !== 'personal' ||
      newFormat !== 'markdown' ||
      newExtension !== 'prompt' ||
      newRenderer !== 'plain' ||
      newTargetMedium !== 'any' ||
      newContextBudget !== 4000,
    ),
  );
  let unsavedCount = $derived(dirtyCount + (creatorDirty ? 1 : 0));
  const previewByRevision=$derived(new Map((agentSettingsStore.skillHealth?.records??[]).map(row=>[row.source+':'+row.name+':'+row.state+':'+row.hash,row.preview])));
  function previewFor(skill:SkillRevision){return previewByRevision.get(skill.source+':'+skill.name+':'+skill.state+':'+skill.hash);}
  let filteredSkills = $derived.by(() => {
    const query = searchQuery.trim().toLowerCase();
    return agentSettingsStore.skills.filter((skill) => {
      if (sourceFilter !== 'all' && skill.source !== sourceFilter) return false;
      if (statusFilter === 'active' && skill.state !== 'active') return false;
      if (statusFilter === 'draft' && skill.state !== 'draft') return false;
      if (statusFilter === 'invalid' && skill.validation.valid) return false;
      if (statusFilter === 'updates' && !skill.bundledUpdateAvailable) return false;
      if(statusFilter.startsWith('preview:')&&previewFor(skill)?.status!==statusFilter.slice(8))return false;
      if (!query) return true;
      return [skill.name, skill.description, skill.source, ...skill.metadata.domains]
        .join(' ')
        .toLowerCase()
        .includes(query);
    });
  });
  let groupedSkills = $derived.by(() => {
    const groups: Record<LibraryGroup, SkillRevision[]> = {
      Drafts: [],
      Updates: [],
      'Needs attention': [],
      Active: [],
    };
    for (const skill of filteredSkills) {
      if (!skill.validation.valid) groups['Needs attention'].push(skill);
      else if (skill.state === 'draft') groups.Drafts.push(skill);
      else if (skill.bundledUpdateAvailable) groups.Updates.push(skill);
      else groups.Active.push(skill);
    }
    return (Object.entries(groups) as Array<[LibraryGroup, SkillRevision[]]>).filter(
      ([, skills]) => skills.length,
    );
  });
  let selectedLane=$derived(selectedSkill?skillLaneKey(scope,selectedSkill):'');
  let selectedBuffer=$derived(selectedSkill&&pendingFor(selectedSkill)?.revision.hash===selectedSkill.hash&&pendingFor(selectedSkill)?.revision.state===selectedSkill.state?pendingFor(selectedSkill):undefined);
  let editorBlocked=$derived(!scope||!selectedSkill||Boolean(activating===selectedLane)||
    Boolean(pendingFor(selectedSkill)?.dirty&&!selectedBuffer)||
    (selectedSkill.state==='active'&&agentSettingsStore.skills.some(row=>row.source===selectedSkill.source&&row.name===selectedSkill.name&&row.state==='draft')));
  let saveLabel=$derived(selectedBuffer?.conflict?'Save conflict':selectedBuffer?.error?'Save failed':selectedBuffer?.saving?'Saving…':selectedBuffer?.dirty?'Waiting to save':selectedSkill?.state==='draft'?'Draft saved':'Active revision unchanged');
  let selectedSkillHasDirtyBuffer = $derived(
    selectedSkill ? hasDirtySkillBuffer(selectedSkill) : false,
  );
  let selectedSource = $derived(
    selectedBuffer?.sourceContent ??
      (selectedSkill?.storageVersion === 2
        ? selectedSkill.sourceContent
        : selectedSkill?.content) ??
      '',
  );
  let selectedCore = $derived(
    selectedBuffer?.coreInstructions ?? selectedSkill?.coreInstructions ?? '',
  );
  let selectedHealth = $derived(
    selectedSkill
      ? agentSettingsStore.skillHealth?.records.find(
          (record) =>
            record.name === selectedSkill.name &&
            record.source === selectedSkill.source &&
            record.state === selectedSkill.state &&
            record.hash === selectedSkill.hash,
        )
      : undefined,
  );

  let creatorIssues = $derived.by(() => {
    const issues: string[] = [];
    if (!normalizeName(newName)) issues.push('Use a lowercase skill name.');
    if (newDescription.trim().length < 40)
      issues.push('Describe the skill in at least 40 characters.');
    if (newFormat === 'custom' && !isSafeCustomExtension(newExtension)) {
      issues.push('Use a safe custom extension such as rst or prompt.');
    }
    if (newInstructions.trim().length < 40)
      issues.push('Add at least 40 characters of operating instructions.');
    if (splitLines(newDomains).length < 1) issues.push('Add a professional domain.');
    if (splitLines(newTriggers).length < 1) issues.push('Add a routing phrase.');
    if (splitLines(newPositive).length < 2)
      issues.push('Add two examples that should use the skill.');
    if (splitLines(newNegative).length < 2)
      issues.push('Add two examples that should not use the skill.');
    if (splitLines(newEvidence).length < 1) issues.push('Add completion evidence.');
    return issues;
  });

  // A scope is ready only after the matching scoped inventory has arrived.
  // The old editor map remains in memory but cannot be sent to another owner.
  $effect(()=>{
    const next=skillScopeKey(captureSkillEditScope());
    untrack(()=>{
      if(next!==lastScope){
        if(lastScope&&selectedKey)scopeSelections.set(lastScope,selectedKey);
        lastScope=next;selectedKey=scopeSelections.get(next)??'';reading=true;
        comparisonMode=null;conversionPreview=null;cherryPickOpen=false;routingOpen=false;
        for(const key of saveTimers.keys())cancelTimer(key);
        if(next)void agentSettingsStore.loadSkills();
      }
      if(next)for(const [key,buffer] of Object.entries(buffers))if(skillScopeKey(buffer.scope)===next)scheduleSave(key);
    });
  });
  $effect(()=>{
    if(!selectedSkill||!scope)return;
    const skill=selectedSkill,key=revisionKey(skill);
    untrack(()=>{
      if(!selectedKey||!agentSettingsStore.skills.some(row=>revisionKey(row)===selectedKey)&&!Object.values(buffers).some(buffer=>buffer.dirty&&skillRevisionKey(buffer.scope,buffer.revision)===selectedKey))selectedKey=key;
      void agentSettingsStore.loadSkillEvaluationCard(skill);
    });
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(
      new CustomEvent('koryphaios:skills-dirty', { detail: { dirty: unsavedCount > 0 } }),
    );
  });

  function selectSkill(skill: SkillRevision) {
    creatorOpen = false;
    selectedKey = revisionKey(skill);
    reading = true;
    showDetailOnNarrow = true;
  }

  function rememberModalTrigger() {
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      modalReturnFocus = document.activeElement;
    }
  }

  function focusModal(selector: string) {
    void tick().then(() => document.querySelector<HTMLElement>(selector)?.focus());
  }

  function restoreModalFocus() {
    const target = modalReturnFocus;
    modalReturnFocus = null;
    void tick().then(() => target?.focus());
  }

  function openRoutingTool() {
    rememberModalTrigger();
    routingOpen = true;
    focusModal('#routing-prompt');
  }

  function closeRoutingTool() {
    routingOpen = false;
    restoreModalFocus();
  }

  function closeComparison() {
    comparisonMode = null;
    restoreModalFocus();
  }

  function handleDialogKey(event: KeyboardEvent, close: () => void) {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    const dialog = event.currentTarget as HTMLElement;
    const controls = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((control) => control.offsetParent !== null);
    if (!controls.length) return;
    const first = controls[0];
    const last = controls.at(-1)!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function updateBuffer(sourceContent:string,coreInstructions=selectedCore){
    if(!selectedSkill||!scope||editorBlocked)return;
    const lane=skillLaneKey(scope,selectedSkill);
    const base=selectedBuffer??initialDraft(scope,selectedSkill);
    const next=updateDraft(base,sourceContent,coreInstructions);
    putBuffer(lane,next);
    cancelTimer(lane);
    if(next.dirty)scheduleSave(lane);
  }

  async function flushDraft(lane:string){
    cancelTimer(lane);
    const current=buffers[lane];
    if(!current?.dirty||current.saving||current.conflict||!isCurrentSkillScope(current.scope))return;
    const snapshot={...current,error:'',saving:true};
    putBuffer(lane,snapshot);
    const originalKey=skillRevisionKey(snapshot.scope,snapshot.revision);
    const result=await agentSettingsStore.persistSkillDraft(snapshot.scope,snapshot.revision,snapshot.sourceContent,snapshot.coreInstructions);
    const latest=buffers[lane];
    if(!latest)return;
    if(result.kind!=='saved'){
      putBuffer(lane,{...latest,saving:false,dirty:true,error:result.message,conflict:result.kind==='conflict'});
      if(result.kind==='conflict'&&isCurrentSkillScope(snapshot.scope))void agentSettingsStore.loadSkills();
      return;
    }
    const settled=settleDraft(latest,snapshot,result.skill);
    putBuffer(lane,settled);
    // Selection changes during IO must not be stolen by an old save.
    const savedKey=skillRevisionKey(snapshot.scope,result.skill);
    if(mounted&&isCurrentSkillScope(snapshot.scope)&&selectedKey===originalKey)selectedKey=savedKey;
    else if(scopeSelections.get(skillScopeKey(snapshot.scope))===originalKey)scopeSelections.set(skillScopeKey(snapshot.scope),savedKey);
    agentSettingsStore.publishSavedSkill(snapshot.scope,result.skill);
    if(mounted&&isCurrentSkillScope(snapshot.scope)&&selectedKey===skillRevisionKey(snapshot.scope,result.skill))liveStatus=settled.dirty?'Saving newer edits':`${result.skill.name} saved as an inactive draft`;
    if(settled.dirty)scheduleSave(lane);
  }

  async function saveSelected(){if(selectedBuffer?.dirty){await flushDraft(selectedLane);}}

  function discardSelected(){
    if(!scope||!selectedSkill||!selectedBuffer||selectedBuffer.saving)return;
    const original=selectedSkill,lane=selectedLane;
    const actual=agentSettingsStore.skills.find(row=>row.source===original.source&&row.name===original.name&&row.state===original.state);
    cancelTimer(lane);
    // Select the replacement before deleting the stale buffer; otherwise a
    // reactive fallback may select a different first library item mid-action.
    if(actual)selectedKey=revisionKey(actual);
    const next={...buffers};delete next[lane];buffers=next;
  }

  async function activateSelected(){
    if(!selectedSkill||!scope||hasDirtySkillBuffer(selectedSkill)||activating)return;
    const original=selectedSkill, originalScope=scope, originalKey=revisionKey(original),lane=selectedLane;
    activating=lane;
    try{
      const activated=await agentSettingsStore.testAndActivateSkill(original,originalScope);
      if(!activated)return;
      if(mounted&&isCurrentSkillScope(originalScope)&&selectedKey===originalKey){
        selectedKey=skillRevisionKey(originalScope,activated);
        liveStatus=`${activated.name} validated and activated`;
      }
    }finally{activating=null;}
  }

  function previewSource(skill: SkillRevision | undefined, source: string): string {
    if (!skill) return source;
    if (skill.storageVersion === 1) {
      return source.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n([\s\S]*)$/)?.[1] ?? source;
    }
    return source;
  }

  function updateVisualSource(sourceContent: string) {
    if (!selectedSkill) return;
    if (selectedSkill.storageVersion === 2) {
      updateBuffer(sourceContent);
      return;
    }
    const legacy = selectedSource.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n)([\s\S]*)$/);
    updateBuffer(legacy ? `${legacy[1]}${sourceContent}` : sourceContent);
  }

  function handleTabKey(event: KeyboardEvent) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const tablist = event.currentTarget as HTMLElement;
    const tabs: DetailTab[] = ['editor', 'overview', 'evidence', 'health'];
    if (event.key === 'Home') detailTab = tabs[0];
    else if (event.key === 'End') detailTab = tabs.at(-1)!;
    else {
      const direction = event.key === 'ArrowRight' ? 1 : -1;
      detailTab = tabs[(tabs.indexOf(detailTab) + direction + tabs.length) % tabs.length];
    }
    void tick().then(() =>
      tablist.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus(),
    );
  }

  function documentSpec(): SkillDocumentSpec {
    if (newFormat === 'markdown')
      return {
        kind: 'markdown',
        extension: 'md',
        renderer: 'markdown',
        mediaType: 'text/markdown',
      };
    if (newFormat === 'text')
      return { kind: 'text', extension: 'txt', renderer: 'plain', mediaType: 'text/plain' };
    if (newFormat === 'html')
      return { kind: 'html', extension: 'html', renderer: 'html', mediaType: 'text/html' };
    return {
      kind: 'custom',
      extension: normalizeExtension(newExtension),
      renderer: newRenderer,
      mediaType:
        newRenderer === 'html'
          ? 'text/html'
          : newRenderer === 'markdown'
            ? 'text/markdown'
            : 'text/plain',
    };
  }

  function conversionDocument(): SkillDocumentSpec {
    if (conversionTarget === 'markdown') {
      return {
        kind: 'markdown',
        extension: 'md',
        renderer: 'markdown',
        mediaType: 'text/markdown',
      };
    }
    if (conversionTarget === 'text') {
      return { kind: 'text', extension: 'txt', renderer: 'plain', mediaType: 'text/plain' };
    }
    if (conversionTarget === 'html') {
      return { kind: 'html', extension: 'html', renderer: 'html', mediaType: 'text/html' };
    }
    return {
      kind: 'custom',
      extension: normalizeExtension(conversionExtension),
      renderer: conversionRenderer,
      mediaType:
        conversionRenderer === 'html'
          ? 'text/html'
          : conversionRenderer === 'markdown'
            ? 'text/markdown'
            : 'text/plain',
    };
  }

  function resetCreatorForm() {
    newName = '';
    newSource = 'personal';
    newDescription = '';
    newFormat = 'markdown';
    newExtension = 'prompt';
    newRenderer = 'plain';
    newInstructions = '';
    newDomains = '';
    newTriggers = '';
    newPositive = '';
    newNegative = '';
    newEvidence = '';
    newBroader = '';
    newRequires = '';
    newConflicts = '';
    newExcludes = '';
    newTargetMedium = 'any';
    newContextBudget = 4000;
  }

  async function previewConversion() {
    if (!selectedSkill) return;
    conversionPreview = await agentSettingsStore.convertSkill(
      selectedSkill,
      conversionDocument(),
      true,
    );
  }

  async function confirmConversion() {
    if (!selectedSkill || !conversionPreview) return;
    const converted = await agentSettingsStore.convertSkill(
      selectedSkill,
      conversionPreview.targetDocument,
      false,
    );
    if (!converted?.draft) return;
    conversionPreview = null;
    selectedKey = revisionKey(converted.draft);
    detailTab = 'editor';
  }

  async function createSkill() {
    if (creatorIssues.length) return;
    const created = await agentSettingsStore.createSkillDraft({
      source: newSource,
      name: normalizeName(newName),
      description: newDescription.trim(),
      instructions: newInstructions.trim(),
      sourceContent: newInstructions.trim(),
      coreInstructions: newInstructions.trim(),
      document: documentSpec(),
      domains: splitLines(newDomains),
      activation: splitLines(newTriggers),
      shouldTrigger: splitLines(newPositive),
      shouldNotTrigger: splitLines(newNegative),
      evidence: splitLines(newEvidence),
      broader: splitLines(newBroader),
      requires: splitLines(newRequires),
      conflicts: splitLines(newConflicts),
      excludes: splitLines(newExcludes),
      targetMedia: [newTargetMedium],
      contextBudget: newContextBudget,
    });
    if (!created) return;
    creatorOpen = false;
    creatorStep = 1;
    resetCreatorForm();
    selectedKey = revisionKey(created);
    detailTab = 'editor';
    showDetailOnNarrow = true;
    liveStatus = `${created.name} draft created`;
  }

  async function openRevisionComparison() {
    if (!selectedSkill) return;
    if (await agentSettingsStore.compareSkillDraft(selectedSkill)) {
      rememberModalTrigger();
      comparisonMode = 'revision';
      focusModal('[aria-label="Close comparison"]');
    }
  }

  async function openBundledComparison() {
    if (!selectedSkill) return;
    if (await agentSettingsStore.compareBundledSkill(selectedSkill)) {
      rememberModalTrigger();
      comparisonMode = 'bundled';
      focusModal('[aria-label="Close comparison"]');
    }
  }

  async function applyBundledUpdate(
    choice: 'replace' | 'merge' | 'keep-local' | 'merge-with-agent' | 'cherry-pick',
  ) {
    if (!selectedSkill || selectedSkillHasDirtyBuffer) return;
    const choices =
      choice === 'cherry-pick'
        ? Object.entries(sectionChoices).map(([section, source]) => ({ section, source }))
        : undefined;
    const updated = await agentSettingsStore.applyBundledSkillUpdate(
      selectedSkill,
      choice,
      choices,
    );
    if (!updated) return;
    closeComparison();
    selectedKey = revisionKey(updated);
    if (updated.state === 'draft') detailTab = 'editor';
    liveStatus =
      updated.state === 'draft'
        ? `${updated.name} update saved as an inactive draft`
        : `${updated.name} bundled update choice applied`;
  }

  function openCherryPick() {
    const comparison = agentSettingsStore.bundledComparison;
    if (!comparison || selectedSkillHasDirtyBuffer) return;
    const defaults: Record<string, 'local' | 'bundled'> = {};
    for (const section of comparison.sections) {
      if (section.choosable) defaults[section.key] = 'local';
    }
    sectionChoices = defaults;
    cherryPickOpen = true;
  }

  function buildAgentConflictPrompt(): string | null {
    if (!selectedSkill) return null;
    const comparison = agentSettingsStore.bundledComparison;
    const sectionLine = comparison
      ? `${comparison.choosableSectionCount} section${
          comparison.choosableSectionCount === 1 ? '' : 's'
        } differ between your copy and the shipped update.`
      : 'Your copy and the shipped update differ.';
    return [
      'Resolve the update conflicts for the following skills, preserving my existing customizations. Ask me before discarding anything I added:',
      '',
      `- ${selectedSkill.name}: ${sectionLine} Open the skill in Settings, compare it with the bundled update, and merge the two without dropping my local edits.`,
    ].join('\n');
  }

  async function handConflictToAgent() {
    if (handingToAgent || selectedSkillHasDirtyBuffer) return;
    const prompt = buildAgentConflictPrompt();
    if (!prompt) return;
    handingToAgent = true;
    try {
      const sessionId = await sessionStore.newChat();
      if (!sessionId) return;
      await saveComposerDraft(sessionId, prompt, []);
      closeComparison();
      window.dispatchEvent(new CustomEvent('kory:close-settings'));
      await tick();
      window.dispatchEvent(new CustomEvent('kory:focus-input'));
      liveStatus = 'New chat opened with the conflict prompt ready to edit and send.';
    } finally {
      handingToAgent = false;
    }
  }

  onMount(() => {
    mounted=true;
    const keydown = (event: KeyboardEvent) => {
      if (!active) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void saveSelected();
      }
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!Object.values(buffers).some((buffer) => buffer.dirty) && !creatorDirty) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('keydown', keydown);
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      mounted=false;
      for(const lane of saveTimers.keys())cancelTimer(lane);
      window.removeEventListener('keydown', keydown);
      window.removeEventListener('beforeunload', beforeUnload);
      window.dispatchEvent(
        new CustomEvent('koryphaios:skills-dirty', { detail: { dirty: false } }),
      );
    };
  });
</script>

<div class="skills-shell">
  <header class="skills-header">
    <div class="skills-heading min-w-0">
      <h2 class="workspace-title">Skills <small>V0.5 Preview</small></h2>
      <p>186 first-party skills in preview. Individual content revisions and their qualification evidence are tracked separately. Blocked skills remain visible but cannot run automatically.</p>
      <div class="skills-scope">
        <KnowledgeScope
          scope={selectedScope === 'project' ? 'Project' : 'Personal'}
          description="Personal skills are available to this user across projects. Project skills live with the selected project. Active skills provide instructions when selected for a relevant task; drafts do not run. Keep project facts in Memory and reports or reference documents in Notes." />
      </div>
    </div>
    <div class="header-actions">
      <button class="secondary-action" type="button" onclick={openRoutingTool}
        ><FlaskConical size={17} />Test routing</button
      >
      <button
        class="primary-action"
        type="button"
        onclick={() => {
          creatorOpen = true;
          showDetailOnNarrow = true;
        }}><Plus size={18} />New skill</button
      >
    </div>
  </header>

  {#if agentSettingsStore.skillHealth?.summary.previewCounts}
    {@const counts=agentSettingsStore.skillHealth.summary.previewCounts}
    <div class="health-summary" aria-label="Preview qualification summary">
      <span><strong>{counts.qualified}</strong> qualified</span><span><strong>{counts.evaluating}</strong> evaluating</span><span class="health-warning"><strong>{counts.blocked}</strong> blocked</span><span><strong>{counts.unmeasured}</strong> unmeasured</span>
    </div>
  {/if}
  {#if agentSettingsStore.skillHealth && detailTab === 'health'}
    <div class="health-summary" aria-label="Skill library health">
      <span><strong>{agentSettingsStore.skillHealth.summary.ready}</strong> promotion-ready</span>
      <span><strong>{agentSettingsStore.skillHealth.summary.blocked}</strong> blocked</span>
      <span class:health-warning={agentSettingsStore.skillHealth.summary.openRegressions > 0}
        ><strong>{agentSettingsStore.skillHealth.summary.openRegressions}</strong> open regressions</span
      >
    </div>
  {/if}

  <div class="workspace-body">
    <aside
      class:hidden-on-narrow={showDetailOnNarrow}
      class="skill-library"
      aria-label="Skill library"
    >
      <div class="library-tools">
        <div class="library-caption"><span>Skill library</span><span>{inventory.skills} skills{unsavedCount ? ` · ${unsavedCount} unsaved` : ''}</span></div>
        <label class="search-field">
          <Search size={17} />
          <input
            bind:value={searchQuery}
            aria-label="Search skills"
            placeholder="Search all skills"
          />
        </label>
        <div class="filter-grid">
          <KorySelect
            compact
            value={sourceFilter}
            label="Filter by skill source"
            options={[
              { value: 'all', label: 'All sources' },
              { value: 'personal', label: 'Personal' },
              { value: 'project', label: 'Project' },
            ]}
            onchange={(value) => (sourceFilter = value)}
          />
          <KorySelect
            compact
            value={statusFilter}
            label="Filter by skill status"
            options={[
              { value: 'all', label: 'All states' },
              { value: 'draft', label: 'Drafts' },
              { value: 'active', label: 'Active' },
              { value: 'updates', label: 'Updates' },
              { value: 'invalid', label: 'Needs attention' },
              {value:'preview:qualified',label:'Qualified'},
              {value:'preview:evaluating',label:'Evaluating'},
              {value:'preview:blocked',label:'Blocked'},
              {value:'preview:unmeasured',label:'Unmeasured'},
            ]}
            onchange={(value) => (statusFilter = value)}
          />
        </div>
      </div>
      <div class="library-scroll">
        {#each groupedSkills as [group, skills] (group)}
          <section class="library-group">
            <h3>{group}<span>{skills.length}</span></h3>
            {#each skills as skill (revisionKey(skill))}
              {@const assessment=previewFor(skill)}
              <button
                type="button"
                class:selected={selectedSkill && revisionKey(selectedSkill) === revisionKey(skill)}
                class="skill-row"
                onclick={() => selectSkill(skill)}
              >
                <span class="skill-row-main"
                  ><strong class="skill-display-name"
                    >{skill.name.replaceAll('-', ' ')}{#if isBundled(skill)}<span class="bundled-badge" title="Bundled by Koryphaios"><img src={`${appBase}/logo-64.png`} alt="Koryphaios bundled skill" /></span>{:else if skill.storageVersion === 2}<span
                        class="native-badge"
                        role="img"
                        title="Koryphaios native skill"
                        aria-label="Koryphaios native skill"><Sparkles size={10} /></span
                      >{/if}</strong
                  ><small>{skill.description}</small></span
                >
                <span class="skill-row-meta">
                  {#if assessment}<SkillPreviewBadge preview={assessment} version={skill.metadata.version}/>{/if}
                  {#if hasDirtySkillBuffer(skill)}<span
                      class="dirty-dot"
                      title="Unsaved changes">Unsaved</span
                    >{/if}
                  <span>{skill.document?.extension?.toUpperCase() ?? 'MD'}</span><span
                    >{skill.source}</span
                  >
                </span>
              </button>
            {/each}
          </section>
        {:else}
          <div class="empty-library">No skills match these filters.</div>
        {/each}
      </div>
    </aside>

    <section
      class:hidden-on-narrow={!showDetailOnNarrow}
      class="skill-detail"
      aria-label="Skill detail workspace"
    >
      {#if creatorOpen}
        {@render creatorPane()}
      {:else if selectedSkill}
        {#if selectedHealth?.preview}
          <div class="preview-explanation" aria-label="Skill preview readiness">
            <strong>Content v{selectedSkill.metadata.version} · {selectedHealth.preview.automaticAllowed?'Preview guidance available':'Automatic use blocked'}</strong>
            <span>{selectedHealth.preview.reasons[0]??'Exact current revision passed its eligibility gate.'}</span>
            <span>{selectedHealth.preview.evaluationScenarios-selectedHealth.preview.unavailableScenarios}/{selectedHealth.preview.evaluationScenarios} evaluator scenarios have no known blocker. Registration is not a completed evaluation.{#if selectedHealth.preview.priorRevisionRuns} {selectedHealth.preview.priorRevisionRuns} prior-revision observations retained, not counted for this revision.{#if selectedHealth.preview.priorRevisionFailures} Includes {selectedHealth.preview.priorRevisionFailures} historical unsuccessful candidate observations.{/if}{/if}</span>
            {#if selectedHealth.preview.reasons.length>1}<details><summary>All readiness reasons</summary><ul>{#each selectedHealth.preview.reasons as reason}<li>{reason}</li>{/each}</ul></details>{/if}
          </div>
        {/if}
        <div class="detail-heading">
          <button class="back-action" type="button" onclick={() => (showDetailOnNarrow = false)}
            ><ArrowLeft size={17} />Library</button
          >
          <div class="detail-title">
            <div class="revision-labels">
              <span>{selectedSkill.source === 'personal' ? 'Personal' : 'Project'}</span>
              <span class:active-revision={selectedSkill.state === 'active'}>{selectedSkill.state === 'draft' ? 'Inactive draft' : 'Active revision'}</span>
              {#if selectedHealth?.preview}<SkillPreviewBadge preview={selectedHealth.preview} version={selectedSkill.metadata.version}/>{/if}
              <span class="unsaved-label" class:save-error={selectedBuffer?.error} role="status">{saveLabel}</span>
            </div>
            <h2 class="skill-display-name"
              >{selectedSkill.name.replaceAll('-', ' ')}{#if isBundled(selectedSkill)}<span class="bundled-badge" title="Bundled by Koryphaios"><img src={`${appBase}/logo-64.png`} alt="Koryphaios bundled skill" /></span>{:else if selectedSkill.storageVersion === 2}<span
                  class="native-badge native-badge-large"
                  role="img"
                  title="Koryphaios native skill"
                  aria-label="Koryphaios native skill"><Sparkles size={12} /></span
                >{/if}</h2
            >
            <p>{selectedSkill.description}</p>
          </div>
          <div class="detail-actions">
            <button
              type="button"
              class="secondary-action"
              disabled={!selectedBuffer?.dirty||Boolean(selectedBuffer?.saving)}
              onclick={discardSelected}>Discard edits</button>
            <button
              type="button"
              class="primary-action"
              disabled={!selectedBuffer?.dirty||Boolean(selectedBuffer?.saving)||Boolean(selectedBuffer?.conflict)}
              onclick={() => void saveSelected()}><Save size={17} />{selectedBuffer?.error ? 'Retry save' : 'Save now'}</button
            >
          </div>
        </div>

        <div
          class="detail-tabs"
          role="tablist"
          tabindex="-1"
          aria-label="Skill details"
          onkeydown={handleTabKey}
        >
          {#each [{ id: 'editor', label: 'Instructions' }, { id: 'overview', label: 'Setup & routing' }, { id: 'evidence', label: 'Test & activate' }, { id: 'health', label: 'Health' }] as tab (tab.id)}
            <button
              type="button"
              role="tab"
              aria-selected={detailTab === tab.id}
              tabindex={detailTab === tab.id ? 0 : -1}
              onclick={() => (detailTab = tab.id as DetailTab)}>{tab.label}</button
            >
          {/each}
        </div>

        <div class="detail-scroll">
          {#if selectedBuffer?.error}<div class="draft-save-error" role="alert">{selectedBuffer.error} Your edits remain in this editor.</div>{/if}
          {#if selectedSkillHasDirtyBuffer&&!selectedBuffer}
            <div class="draft-save-error">Another revision has unfinished edits. <button type="button" onclick={()=>{const pending=pendingFor(selectedSkill!);if(pending)selectedKey=skillRevisionKey(pending.scope,pending.revision);}}>Review pending edits</button></div>
          {/if}

          {#if detailTab === 'overview'}
            <div class="overview-grid">
              <section class="info-card">
                <span>Status</span><strong
                  >{selectedSkill.state === 'draft' ? 'Inactive draft' : 'Active'}</strong
                >
                <p>
                  {selectedSkill.validation.valid
                    ? 'The document contract is valid.'
                    : 'This revision needs attention before activation.'}
                </p>
              </section>
              <section class="info-card">
                <span>Native format</span><strong
                  >{selectedSkill.document.kind} · .{selectedSkill.document.extension}</strong
                >
                <p>
                  {selectedSkill.storageVersion === 1
                    ? 'Legacy Markdown. Migrates only when you save or convert.'
                    : `${selectedSkill.document.renderer} rendering · ${selectedSkill.document.mediaType}`}
                </p>
              </section>
              <section class="info-card">
                <span>Scope</span><strong>{selectedSkill.source}</strong>
                <p>
                  {selectedSkill.source === 'personal'
                    ? 'Available across your workspaces.'
                    : `Stored with ${projectDisplayName(projectStore.currentPath) || 'this project'}.`}
                </p>
              </section>
              <section class="info-card">
                <span>Context budget</span><strong
                  >{selectedSkill.metadata.contextBudget.toLocaleString()} characters</strong
                >
                <p>Compact loading uses the format-neutral core instructions.</p>
              </section>
            </div>
            <SkillHierarchy
              skills={agentSettingsStore.skills}
              selected={selectedSkill}
              onselect={selectSkill}
            />
            <section class="wide-card">
              <div>
                <h3>Routing contract</h3>
                <p>Triggers and boundaries decide when this local instruction set is loaded.</p>
              </div>
              <div class="chip-list">
                {#each selectedSkill.metadata.activation as item (item)}<span>Use: {item}</span
                  >{/each}{#each selectedSkill.metadata.excludes as item (item)}<span
                    class="warning-chip">Avoid: {item}</span
                  >{/each}
              </div>
            </section>
            <section class="wide-card">
              <div>
                <h3>Revision comparison</h3>
                <p>
                  Review active versus draft or compare a customized bundled skill with its update.
                </p>
              </div>
              <div class="card-actions">
                <button
                  type="button"
                  class="secondary-action"
                  onclick={() => void openRevisionComparison()}
                  ><FileDiff size={16} />Active vs draft</button
                >{#if selectedSkill.bundledUpdateAvailable}<button
                    type="button"
                    class="secondary-action"
                    disabled={selectedSkillHasDirtyBuffer}
                    onclick={() => void openBundledComparison()}>Bundled update</button
                  >{/if}
              </div>
            </section>
            <section class="wide-card conversion-card">
              <div>
                <h3>Change native format</h3>
                <p>
                  Conversion creates a reviewable draft. The active revision stays untouched until
                  validation and trigger tests pass.
                </p>
              </div>
              <div class="conversion-actions">
                <KorySelect
                  compact
                  value={conversionTarget}
                  label="Conversion target format"
                  options={[
                    { value: 'markdown', label: 'Markdown' },
                    { value: 'text', label: 'Plain text' },
                    { value: 'html', label: 'Sandboxed HTML' },
                    { value: 'custom', label: 'Custom extension' },
                  ]}
                  onchange={(value) => {
                    conversionTarget = value as SkillFormatKind;
                    conversionPreview = null;
                  }}
                />
                {#if conversionTarget === 'custom'}
                  <label class="conversion-field">
                    <span>Extension</span>
                    <input
                      value={conversionExtension}
                      oninput={(event) => {
                        conversionExtension = normalizeExtension(event.currentTarget.value);
                        conversionPreview = null;
                      }}
                      placeholder="rst"
                    />
                  </label>
                  <KorySelect
                    compact
                    value={conversionRenderer}
                    label="Custom preview behavior"
                    options={[
                      { value: 'plain', label: 'Plain text' },
                      { value: 'markdown', label: 'Markdown-like' },
                      { value: 'html', label: 'Sandboxed HTML' },
                    ]}
                    onchange={(value) => {
                      conversionRenderer = value as 'markdown' | 'plain' | 'html';
                      conversionPreview = null;
                    }}
                  />
                {/if}
                <button
                  type="button"
                  class="secondary-action"
                  disabled={selectedSkillHasDirtyBuffer ||
                    (conversionTarget === 'custom' && !isSafeCustomExtension(conversionExtension))}
                  onclick={() => void previewConversion()}>Preview conversion</button
                >
                {#if selectedSkillHasDirtyBuffer}<p class="conversion-blocked">
                    Save this revision before converting its native format.
                  </p>{/if}
              </div>
            </section>
            {#if conversionPreview}<section class="conversion-preview">
                <div class="conversion-warning">
                  <strong
                    >{conversionPreview.lossy
                      ? 'Lossy conversion'
                      : 'Source-preserving conversion'}</strong
                  >
                  <p>
                    {conversionPreview.warnings.join(' · ') ||
                      'No format-specific warnings were reported.'}
                  </p>
                </div>
                <div class="comparison-grid">
                  <div>
                    <h3>Before</h3>
                    <pre>{conversionPreview.sourceContent}</pre>
                  </div>
                  <div>
                    <h3>After</h3>
                    <pre>{conversionPreview.convertedContent}</pre>
                  </div>
                </div>
                <div class="conversion-confirm">
                  <button
                    type="button"
                    class="primary-action"
                    onclick={() => void confirmConversion()}>Create converted draft</button
                  >
                </div>
              </section>{/if}
          {:else if detailTab === 'editor'}
            <div class="editing-context">
              <div><h3>Operating instructions</h3><p>{reading?'Read the actual runtime instruction bodies for this saved revision.':'Describe the approach, decisions, and checks an agent should follow.'}</p></div>
              <span>{selectedSkill.state === 'active' ? 'Edits autosave to an inactive draft' : 'Autosave draft → test → activate'}</span>
            </div>
            {#if reading}
              <div class="skill-reader-toolbar" role="group" aria-label="Editor mode">
                <button type="button" class="selected" aria-pressed="true"><BookOpen size={14}/>Read</button>
                <button type="button" aria-pressed="false" onclick={() => {editorMode='visual';reading=false;}}><PenLine size={14}/>Write</button>
                <button type="button" aria-pressed="false" onclick={() => {editorMode='source';reading=false;}}><Code2 size={14}/>Source</button>
                <button type="button" aria-pressed="false" onclick={() => {editorMode='split';reading=false;}}><Columns2 size={14}/>Split view</button>
              </div>
              {#key visibleScope + ':' + selectedSkill.source + ':' + selectedSkill.name + ':' + selectedSkill.state}
                <SkillInstructionReader skill={selectedSkill} scopeKey={visibleScope} unsaved={selectedSkillHasDirtyBuffer}/>
              {/key}
            {:else}
            {#if editorBlocked}<p class="draft-save-error">This revision is read-only while another draft exists, an activation is running, or its original scope is unavailable. Choose the inactive draft to edit.</p>{/if}
            <DocumentEditor readonly={editorBlocked} wide value={selectedSource} visualValue={previewSource(selectedSkill, selectedSource)}
              format={selectedSkill.document.kind} renderer={selectedSkill.document.renderer} bind:mode={editorMode} onread={() => reading=true}
              onchange={(value) => updateBuffer(value)} onvisualchange={updateVisualSource}
              onstatus={(message) => (liveStatus = message)} label={`Visual editor for ${selectedSkill.name}`} sourceLabel="Exact skill source" />
            {#if selectedSkill.storageVersion === 1}<details class="source-details">
                <summary>Source format &amp; metadata</summary>
                <p>This legacy SKILL.md remains untouched until you save or convert it. Source mode includes its frontmatter; Write edits the instruction body.</p>
              </details>{/if}
            {#if selectedSkill.storageVersion === 2}<details class="core-editor">
                <summary>Compact instructions <span>Advanced</span></summary>
                <p>The mandatory format-neutral core included in full, compact and minimal representations. The runtime formatter adds other required context and evidence.</p>
                <textarea
                  value={selectedCore}
                  readonly={editorBlocked}
                  oninput={(event) => updateBuffer(selectedSource, event.currentTarget.value)}
                  aria-label="Format-neutral core instructions"
                ></textarea><small
                  >Full also includes this core, the authored native document when distinct, and applicable metadata. Read shows the exact saved runtime bodies.</small
                ></details>{/if}
            {/if}
          {:else if detailTab === 'evidence'}
            {@const evaluation =
              agentSettingsStore.skillEvaluationCards[
                `${selectedSkill.source}:${selectedSkill.name}:${selectedSkill.state}:${selectedSkill.hash}`
              ]}
            <div class="evidence-state {evaluation?.gate.status ?? 'unmeasured'}">
              <CheckCircle size={22} />
              <div>
                <h3>
                  {evaluation?.gate.status === 'ready'
                    ? 'Ready for activation'
                    : evaluation?.gate.status === 'blocked'
                      ? 'Activation blocked'
                      : evaluation?.gate.status === 'insufficient-evidence'
                        ? 'More evidence needed'
                        : 'Not measured'}
                </h3>
                <p>
                  {evaluation?.gate.reasons.join(' · ') ||
                    'No provider/model qualification evidence has been recorded for this revision.'}
                </p>
              </div>
            </div>
            <div class="overview-grid">
              <section class="info-card">
                <span>Trigger cases</span><strong>{evaluation?.cases.length ?? 0}</strong>
                <p>Positive and negative examples derived from visible routing metadata.</p>
              </section>
              <section class="info-card">
                <span>Observed runs</span><strong>{evaluation?.gate.candidateRuns ?? 0}</strong>
                <p>Evidence is never inferred from metadata alone.</p>
              </section>
              <section class="info-card">
                <span>Providers</span><strong>{evaluation?.gate.distinctProviders ?? 0}</strong>
                <p>Independent provider families represented.</p>
              </section>
              <section class="info-card">
                <span>Blind reviews</span><strong>{evaluation?.gate.humanBlindReviews ?? 0}</strong>
                <p>Human quality comparisons recorded.</p>
              </section>
            </div>
            {#if selectedSkill.state === 'draft'}<button
                type="button"
                class="activate-action"
                disabled={selectedSkillHasDirtyBuffer||Boolean(activating)}
                onclick={() => void activateSelected()}>Validate triggers and activate</button
              >{#if selectedSkillHasDirtyBuffer}<p class="activation-blocked">
                  Save or reset every unsaved revision of this skill before activation.
                </p>{/if}{/if}
          {:else}
            <div class="health-detail-heading">
              <div>
                <h3>Skill health</h3>
                <p>Observed routing, benchmark, usage, and dependency signals.</p>
              </div>
              <button
                type="button"
                class="secondary-action"
                onclick={() => void agentSettingsStore.loadSkillHealth()}>Refresh health</button
              >
            </div>
            <div class="overview-grid">
              <section class="info-card">
                <span>Routing precision</span><strong
                  >{selectedHealth?.routingPrecision == null
                    ? 'Unmeasured'
                    : `${Math.round(selectedHealth.routingPrecision * 100)}%`}</strong
                >
                <p>
                  Recall:
                  {selectedHealth?.routingRecall == null
                    ? 'unmeasured'
                    : `${Math.round(selectedHealth.routingRecall * 100)}%`}
                </p>
              </section>
              <section class="info-card">
                <span>Quality delta</span><strong
                  >{selectedHealth?.qualityDelta == null
                    ? 'Unmeasured'
                    : `${selectedHealth.qualityDelta >= 0 ? '+' : ''}${(selectedHealth.qualityDelta * 100).toFixed(1)} pts`}</strong
                >
                <p>Measured against the recorded baseline when paired evidence exists.</p>
              </section>
              <section class="info-card">
                <span>Regressions</span><strong>{selectedHealth?.openRegressions ?? 0} open</strong>
                <p>Promotion remains evidence-gated when a regression is unresolved.</p>
              </section>
              <section class="info-card">
                <span>Usage</span><strong>{selectedHealth?.usageCount ?? 0} selections</strong>
                <p>
                  {selectedHealth?.lastUsedAt
                    ? `Last selected ${new Date(selectedHealth.lastUsedAt).toLocaleString()}`
                    : 'No runtime selections recorded yet.'}
                </p>
              </section>
              <section class="info-card">
                <span>Last benchmark</span><strong
                  >{selectedHealth?.lastBenchmarkAt
                    ? new Date(selectedHealth.lastBenchmarkAt).toLocaleDateString()
                    : 'Never'}</strong
                >
                <p>Promotion state: {selectedHealth?.promotionState ?? 'unmeasured'}.</p>
              </section>
              <section class="info-card">
                <span>Dependencies</span><strong>{selectedHealth?.dependencies.length ?? 0}</strong>
                <p>{selectedHealth?.dependencies.join(' · ') || 'No declared dependencies.'}</p>
              </section>
              <section class="info-card">
                <span>Conflicts</span><strong>{selectedHealth?.conflicts.length ?? 0}</strong>
                <p>{selectedHealth?.conflicts.join(' · ') || 'No declared conflicts.'}</p>
              </section>
            </div>
          {/if}
        </div>
      {:else}<div class="empty-detail">No local skills found.</div>{/if}
    </section>
  </div>
</div>

{#if routingOpen}<div class="tool-overlay" role="presentation">
    <div
      class="tool-panel"
      role="dialog"
      tabindex="-1"
      aria-modal="true"
      aria-labelledby="routing-title"
      onkeydown={(event) => handleDialogKey(event, closeRoutingTool)}
    >
      <div class="tool-title">
        <div>
          <h2 id="routing-title">Test routing</h2>
          <p>Preview local skill selection without changing the current agent run.</p>
        </div>
        <button type="button" aria-label="Close routing test" onclick={closeRoutingTool}
          ><X size={20} /></button
        >
      </div>
      <div class="routing-input">
        <input
          id="routing-prompt"
          aria-label="Task to test"
          placeholder="Describe a task to test…"
          onkeydown={(event) => {
            if (event.key === 'Enter') {
              const value = event.currentTarget.value.trim();
              if (value) void agentSettingsStore.previewSkillResolution(value, {});
            }
          }}
        /><button
          type="button"
          class="primary-action"
          onclick={() => {
            const input = document.getElementById('routing-prompt') as HTMLInputElement | null;
            if (input?.value.trim())
              void agentSettingsStore.previewSkillResolution(input.value.trim(), {});
          }}>Run test</button
        >
      </div>
      {#if agentSettingsStore.skillResolutionPreview}{@const preview =
          agentSettingsStore.skillResolutionPreview}
        <div class="routing-result" aria-live="polite">
          <strong
            >{preview.blocked
              ? 'Routing needs a decision'
              : `${preview.selected.length} skills selected`}</strong
          >
          <p>
            {preview.totalContextCost.toLocaleString()} of {preview.contextBudget.toLocaleString()} context
            characters
          </p>
          <div class="chip-list">
            {#each preview.selected as item (item.skill.hash)}<span
                >{item.skill.name} · {item.representation}</span
              >{/each}
          </div>
          {#if preview.rejectedCandidates.length}<details>
              <summary>Why other skills were skipped</summary
              >{#each preview.rejectedCandidates as item (item.name)}<p>
                  <strong>{item.name}</strong>. {item.reason}
                </p>{/each}
            </details>{/if}
        </div>{/if}
    </div>
  </div>{/if}

{#snippet creatorPane()}<div class="creator-workspace">
    <div class="creator-panel" role="region" aria-labelledby="creator-title">
      <div class="tool-title">
        <div>
          <h2 id="creator-title">New skill</h2>
          <p>Step {creatorStep} of 3 · saved as an inactive draft</p>
        </div>
        <button type="button" aria-label="Close skill creator" onclick={() => (creatorOpen = false)}
          ><X size={20} /></button
        >
      </div>
      <div class="stepper" aria-label="Creation progress">
        {#each ['Basics', 'Behavior', 'Advanced'] as label, index (label)}<span
            class:active={creatorStep === index + 1}>{index + 1}. {label}</span
          >{/each}
      </div>
      <div class="creator-scroll">
        {#if creatorStep === 1}<div class="form-grid">
            <label
              ><span>Name</span><input
                value={newName}
                oninput={(event) => (newName = normalizeName(event.currentTarget.value))}
                placeholder="release-notes-review"
              /></label
            ><label
              ><span>Scope</span><KorySelect
                value={newSource}
                label="Skill scope"
                options={[
                  {
                    value: 'personal',
                    label: 'Personal',
                    description: 'Available to you across projects',
                  },
                  { value: 'project', label: 'Project', description: `Only ${projectDisplayName(projectStore.currentPath) || 'the selected project'}`, disabled: !projectStore.currentPath },
                ]}
                onchange={(value) => (newSource = value as 'personal' | 'project')}
              /></label
            ><label class="full"
              ><span>Description</span><textarea
                bind:value={newDescription}
                rows="3"
                placeholder="Explain what this skill does and when an agent should use it."
              ></textarea><small>{newDescription.trim().length}/40 minimum</small></label
            ><label
              ><span>File format</span><KorySelect
                value={newFormat}
                label="Skill file format"
                options={[
                  {
                    value: 'markdown',
                    label: 'Markdown',
                    description: 'Recommended for structured instructions',
                  },
                  { value: 'text', label: 'Plain text' },
                  { value: 'html', label: 'Sandboxed HTML' },
                  { value: 'custom', label: 'Custom extension' },
                ]}
                onchange={(value) => (newFormat = value as SkillFormatKind)}
              /></label
            >{#if newFormat === 'custom'}<label
                ><span>Extension</span><input
                  value={newExtension}
                  oninput={(event) =>
                    (newExtension = normalizeExtension(event.currentTarget.value))}
                  placeholder="rst"
                /></label
              ><label
                ><span>Preview behavior</span><KorySelect
                  value={newRenderer}
                  label="Custom preview behavior"
                  options={[
                    { value: 'plain', label: 'Plain text' },
                    { value: 'markdown', label: 'Markdown-like' },
                    { value: 'html', label: 'Sandboxed HTML' },
                  ]}
                  onchange={(value) => (newRenderer = value as 'markdown' | 'plain' | 'html')}
                /></label
              >{/if}
          </div>
        {:else if creatorStep === 2}<div class="form-grid">
            <div class="full">
              <p class="form-label">Operating instructions</p>
              <DocumentEditor value={newInstructions} format={newFormat} renderer={documentSpec().renderer}
                onchange={(value) => (newInstructions = value)} label="New skill instructions" sourceLabel="New skill source" />
            </div>
            <label
              ><span>Professional domains</span><textarea
                bind:value={newDomains}
                rows="3"
                placeholder="release\ncommunication"
              ></textarea></label
            ><label
              ><span>Routing phrases</span><textarea
                bind:value={newTriggers}
                rows="3"
                placeholder="release notes\nchangelog review"
              ></textarea></label
            ><label
              ><span>Should use this skill</span><textarea
                bind:value={newPositive}
                rows="4"
                placeholder="One example per line. Add at least two."
              ></textarea></label
            ><label
              ><span>Should not use this skill</span><textarea
                bind:value={newNegative}
                rows="4"
                placeholder="One example per line. Add at least two."
              ></textarea></label
            ><label class="full"
              ><span>Completion evidence</span><textarea
                bind:value={newEvidence}
                rows="3"
                placeholder="What proves the task was completed correctly?"
              ></textarea></label
            >
          </div>
        {:else}<div class="form-grid">
            <label
              ><span>Broader skills</span><textarea
                bind:value={newBroader}
                rows="3"
                placeholder="Optional skill IDs"
              ></textarea></label
            ><label
              ><span>Required skills</span><textarea
                bind:value={newRequires}
                rows="3"
                placeholder="Optional dependencies"
              ></textarea></label
            ><label
              ><span>Conflicts</span><textarea
                bind:value={newConflicts}
                rows="3"
                placeholder="Skills that cannot run together"
              ></textarea></label
            ><label
              ><span>Do not use when</span><textarea
                bind:value={newExcludes}
                rows="3"
                placeholder="Exclusion phrases"
              ></textarea></label
            ><label
              ><span>Target medium</span><KorySelect
                value={newTargetMedium}
                label="Target medium"
                options={[
                  'any',
                  'web',
                  'native',
                  'mobile',
                  'terminal',
                  'game',
                  'spatial',
                  'embedded',
                ].map((value) => ({ value, label: value === 'any' ? 'Any medium' : value }))}
                onchange={(value) => (newTargetMedium = value)}
              /></label
            ><label
              ><span>Context budget</span><NumberStepper
                value={newContextBudget}
                min={100}
                max={20000}
                step={100}
                label="Context budget"
                onchange={(value) => (newContextBudget = value)}
              /></label
            >
          </div>{/if}
      </div>
      <div class="creator-footer">
        <div class="requirements" aria-live="polite">
          {#if creatorIssues.length}<strong>Still needed</strong><span
              >{creatorIssues.slice(0, 3).join(' · ')}</span
            >{:else}<strong>Ready to create</strong><span
              >The skill will remain inactive until validation and trigger tests pass.</span
            >{/if}
        </div>
        <div class="card-actions">
          {#if creatorStep > 1}<button
              type="button"
              class="secondary-action"
              onclick={() => (creatorStep = (creatorStep - 1) as 1 | 2)}>Back</button
            >{/if}{#if creatorStep < 3}<button
              type="button"
              class="primary-action"
              onclick={() => (creatorStep = (creatorStep + 1) as 2 | 3)}>Continue</button
            >{:else}<button
              type="button"
              class="primary-action"
              disabled={creatorIssues.length > 0}
              onclick={() => void createSkill()}>Create draft</button
            >{/if}
        </div>
      </div>
    </div>
  </div>{/snippet}

{#if comparisonMode}<div class="tool-overlay" role="presentation">
    <div
      class="comparison-panel"
      role="dialog"
      tabindex="-1"
      aria-modal="true"
      aria-labelledby="comparison-title"
      onkeydown={(event) => handleDialogKey(event, closeComparison)}
    >
      <div class="tool-title">
        <div>
          <h2 id="comparison-title">
            {comparisonMode === 'revision'
              ? 'Active and draft comparison'
              : 'Bundled update comparison'}
          </h2>
          <p>Review exact native contents before choosing an update.</p>
        </div>
        <button type="button" aria-label="Close comparison" onclick={closeComparison}
          ><X size={20} /></button
        >
      </div>
      {#if comparisonMode === 'revision' && agentSettingsStore.skillComparison}<div
          class="comparison-grid"
        >
          <div>
            <h3>
              Active · .{agentSettingsStore.skillComparison.activeDocument?.extension ?? 'md'}
            </h3>
            <pre>{agentSettingsStore.skillComparison.active}</pre>
          </div>
          <div>
            <h3>Draft · .{agentSettingsStore.skillComparison.draftDocument?.extension ?? 'md'}</h3>
            <pre>{agentSettingsStore.skillComparison.draft}</pre>
          </div>
        </div>{:else if comparisonMode === 'bundled' && agentSettingsStore.bundledComparison}<div
          class="comparison-grid"
        >
          <div>
            <h3>
              Local · .{agentSettingsStore.bundledComparison.localDocument?.extension ?? 'md'}
            </h3>
            <pre>{agentSettingsStore.bundledComparison.local}</pre>
          </div>
          <div>
            <h3>
              Bundled · .{agentSettingsStore.bundledComparison.bundledDocument?.extension ?? 'md'}
            </h3>
            <pre>{agentSettingsStore.bundledComparison.bundled}</pre>
          </div>
        </div>
        <div class="comparison-actions">
          {#if agentSettingsStore.bundledComparison.updateConflict.isConflict}
            <div class="conflict-banner" role="alert">
              <strong>Update conflict for {selectedSkill?.name ?? 'this skill'}</strong>
              <p>
                Your copy has local edits, and the shipped version also changed. Nothing is
                overwritten until you choose below.
              </p>
              <p>{agentSettingsStore.bundledComparison.updateConflict.summary}</p>
            </div>
          {/if}
          <p>
            Replacing returns this skill to bundled Markdown. Both merge options create an inactive
            review draft in the current native format.
          </p>
          <div class="card-actions">
            <button
              type="button"
              class="secondary-action"
              onclick={() => void applyBundledUpdate('keep-local')}
              >Keep my current version</button
            >
            <button
              type="button"
              class="secondary-action"
              onclick={() => void applyBundledUpdate('merge')}>Merge to draft</button
            >
            <button
              type="button"
              class="secondary-action"
              disabled={!agentSettingsStore.bundledComparison.choosableSectionCount}
              onclick={openCherryPick}
              >Cherry-pick sections ({agentSettingsStore.bundledComparison
                .choosableSectionCount})</button
            >
            <button
              type="button"
              class="secondary-action"
              disabled={agentSettingsStore.isMergingSkill}
              onclick={() => void applyBundledUpdate('merge-with-agent')}
              >{agentSettingsStore.isMergingSkill ? 'Merging…' : 'Agent merge to draft'}</button
            >
            <button
              type="button"
              class="secondary-action"
              disabled={handingToAgent}
              onclick={() => void handConflictToAgent()}
              >{handingToAgent ? 'Opening chat…' : 'Let an agent handle it'}</button
            >
            <button
              type="button"
              class="replace-action"
              onclick={() => void applyBundledUpdate('replace')}
              >Update (replace mine)</button
            >
          </div>
          {#if cherryPickOpen}
            <div class="cherry-pick" aria-label="Cherry-pick sections">
              <h4>Choose a source for each section</h4>
              <p>Sections start on your copy. Switch any section to take the shipped version.</p>
              <div class="cherry-pick-list">
                {#each agentSettingsStore.bundledComparison.sections as section (section.key)}
                  <div class="cherry-pick-row" class:unchanged={!section.choosable}>
                    <div class="cherry-pick-head">
                      <strong>{section.heading ?? section.key}</strong>
                      <span>
                        {#if section.status === 'added'}Added in update{:else if section.status === 'removed'}Only in your copy{:else if section.status === 'same'}Unchanged{:else}Changed{/if}
                      </span>
                    </div>
                    {#if section.choosable}
                      <div class="card-actions" role="group" aria-label="Source for {section.heading ?? section.key}">
                        <button
                          type="button"
                          class="secondary-action"
                          class:picked={sectionChoices[section.key] === 'local'}
                          aria-pressed={sectionChoices[section.key] === 'local'}
                          onclick={() => (sectionChoices = { ...sectionChoices, [section.key]: 'local' })}
                          >Keep mine</button
                        >
                        <button
                          type="button"
                          class="secondary-action"
                          class:picked={sectionChoices[section.key] === 'bundled'}
                          aria-pressed={sectionChoices[section.key] === 'bundled'}
                          onclick={() => (sectionChoices = { ...sectionChoices, [section.key]: 'bundled' })}
                          >Take update</button
                        >
                      </div>
                      <div class="cherry-pick-previews">
                        {#if section.local}<div><h5>Your copy</h5><pre>{section.local}</pre></div>{/if}
                        {#if section.bundled}<div><h5>Shipped update</h5><pre>{section.bundled}</pre></div>{/if}
                      </div>
                    {/if}
                  </div>
                {/each}
              </div>
              <div class="card-actions">
                <button
                  type="button"
                  class="secondary-action"
                  onclick={() => (cherryPickOpen = false)}>Cancel cherry-pick</button
                >
                <button
                  type="button"
                  class="replace-action"
                  onclick={() => void applyBundledUpdate('cherry-pick')}
                  >Apply cherry-picked draft</button
                >
              </div>
            </div>
          {/if}
        </div>{/if}
    </div>
  </div>{/if}

<p class="sr-only" aria-live="polite">{liveStatus}</p>

<style>
  .skill-reader-toolbar { display:flex; align-items:center; flex-wrap:wrap; gap:4px; margin:8px 0 12px; width:max-content; max-width:100%; padding:4px; border-radius:8px; background:var(--color-surface-2); }
  .skill-reader-toolbar button { display:inline-flex; gap:6px; align-items:center; padding:7px 10px; border-radius:6px; font-size:12px; color:var(--color-text-muted); }
  .skill-reader-toolbar button.selected { background:var(--color-surface-4); color:var(--color-text-primary); }
  .skill-reader-toolbar button:focus-visible { outline:2px solid var(--color-accent); outline-offset:1px; }

  .skills-shell {
    display: flex;
    min-height: 0;
    height: 100%;
    flex-direction: column;
    background: var(--color-surface-1);
    color: var(--color-text-primary);
  }
  .skills-header,
  .detail-heading,
  .tool-title,
  .creator-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    border-bottom: 1px solid var(--color-border);
    background: var(--color-surface-1);
    padding: 18px 24px;
  }
  .skills-header h2,
  .detail-title h2,
  .tool-title h2 {
    font-size: 20px;
    font-weight: 650;
  }
  .skills-header p,
  .detail-title p,
  .tool-title p {
    margin-top: 3px;
    font-size: 13px;
    color: var(--color-text-muted);
  }
  .preview-explanation{display:flex;flex-direction:column;gap:4px;padding:12px 24px;font-size:12px;color:var(--color-text-muted);background:var(--color-surface-2);}
  .preview-explanation strong{color:var(--color-text-primary);}
  .workspace-title small{font-size:12px;color:var(--color-text-muted);}
  .health-summary {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 18px;
    border-bottom: 1px solid var(--color-border);
    background: var(--color-surface-1);
    padding: 8px 18px;
    font-size: 11px;
    color: var(--color-text-muted);
  }
  .health-summary strong {
    color: var(--color-text-primary);
    font-weight: 700;
  }
  .health-summary .health-warning,
  .health-summary .health-warning strong {
    color: var(--color-warning);
  }
  .header-actions,
  .detail-actions,
  .card-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }
  .primary-action,
  .secondary-action,
  .activate-action {
    display: inline-flex;
    min-height: 36px;
    align-items: center;
    justify-content: center;
    gap: 8px;
    border-radius: 10px;
    padding: 0 14px;
    font-size: 13px;
    font-weight: 650;
    outline: none;
  }
  .primary-action {
    border: 1px solid var(--color-accent);
    background: var(--color-accent);
    color: var(--color-on-accent);
  }
  .secondary-action {
    border: 1px solid var(--color-border);
    background: var(--color-surface-1);
    color: var(--color-text-primary);
  }
  button:focus-visible,
  input:focus-visible,
  textarea:focus-visible {
    outline: 2px solid var(--color-accent);
    outline-offset: 2px;
  }
  .primary-action:disabled,
  .secondary-action:disabled {
    cursor: not-allowed;
    border-color: var(--color-border);
    background: var(--color-surface-3);
    color: var(--color-text-muted);
  }
  .workspace-body {
    display: grid;
    min-height: 0;
    flex: 1;
    grid-template-columns: 280px minmax(0, 1fr);
  }
  .skill-library {
    display: flex;
    min-height: 0;
    flex-direction: column;
    border-right: 1px solid var(--color-border);
    background: var(--color-surface-2);
  }
  .library-tools {
    display: grid;
    gap: 10px;
    border-bottom: 0;
    padding: 12px;
  }
  .search-field {
    display: flex;
    min-height: 42px;
    align-items: center;
    gap: 9px;
    border: 1px solid transparent;
    border-radius: 8px;
    background: var(--color-surface-1);
    padding: 0 12px;
    color: var(--color-text-muted);
  }
  .search-field input {
    min-width: 0;
    flex: 1;
    background: transparent;
    font-size: 14px;
    color: var(--color-text-primary);
    outline: none;
  }
  .search-field input::placeholder {
    color: var(--color-text-muted);
  }
  .filter-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  .library-scroll,
  .detail-scroll,
  .creator-scroll {
    min-height: 0;
    overflow: auto;
  }
  .library-scroll {
    padding: 10px;
  }
  .library-group h3 {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 8px 6px;
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--color-text-muted);
  }
  .library-group h3 span {
    border-radius: 999px;
    background: var(--color-surface-3);
    padding: 2px 7px;
  }
  .skill-row {
    display: flex;
    width: 100%;
    min-height: 64px;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    border: 1px solid transparent;
    border-radius: 10px;
    padding: 9px 10px;
    text-align: left;
  }
  .skill-row:hover {
    background: var(--color-surface-2);
  }
  .skill-row.selected {
    border-color: color-mix(in srgb, var(--color-accent) 35%, var(--color-border));
    background: var(--color-accent-transparent);
  }
  .skill-row-main {
    min-width: 0;
  }
  .skill-row-main strong {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: 14px;
  }
  /* In-border native-format marker: a small accent chip riding the name
     baseline, non-invasive, with the exact hover copy the owner asked for. */
  .bundled-badge{display:inline-flex;vertical-align:middle;margin-left:6px;width:18px;height:18px}.bundled-badge img{width:100%;height:100%;object-fit:contain}
  .draft-save-error{padding:10px 12px;background:var(--color-warning-bg);color:var(--color-warning);font-size:13px;border-radius:7px;margin-bottom:12px}.draft-save-error button{text-decoration:underline}.save-error{color:var(--color-warning)}
  .native-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    vertical-align: 1px;
    margin-left: 6px;
    width: 16px;
    height: 16px;
    border-radius: 5px;
    border: 1px solid color-mix(in srgb, var(--color-accent) 55%, transparent);
    background: var(--color-accent-transparent);
    color: var(--color-accent);
  }
  .native-badge-large {
    width: 20px;
    height: 20px;
    border-radius: 6px;
    margin-left: 8px;
  }
  .skill-row-main small {
    display: -webkit-box;
    margin-top: 3px;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 1;
    line-clamp: 1;
    font-size: 12px;
    color: var(--color-text-muted);
  }
  .skill-row-meta {
    display: flex;
    flex-shrink: 0;
    flex-direction: column;
    align-items: flex-end;
    gap: 3px;
    font-size: 11px;
    color: var(--color-text-muted);
  }
  .dirty-dot {
    color: var(--color-warning);
  }
  .empty-library,
  .empty-detail {
    display: grid;
    min-height: 180px;
    place-items: center;
    padding: 24px;
    font-size: 14px;
    color: var(--color-text-muted);
  }
  .skill-detail {
    display: flex;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    background: var(--color-surface-1);
  }
  .creator-workspace {
    display: flex;
    min-height: 0;
    flex: 1;
    flex-direction: column;
  }
  .creator-workspace .creator-panel {
    width: 100%;
    height: 100%;
    max-height: none;
    border: 0;
    border-radius: 0;
    box-shadow: none;
  }
  .back-action {
    display: none;
    min-height: 40px;
    align-items: center;
    gap: 7px;
    color: var(--color-text-secondary);
  }
  .detail-title {
    min-width: 0;
    flex: 1;
  }
  .detail-title p {
    max-width: 80ch;
    font-size: 13px;
    line-height: 1.6;
  }
  .detail-tabs {
    display: flex;
    gap: 4px;
    border-bottom: 1px solid var(--color-border);
    padding: 0 18px;
  }
  .detail-tabs button {
    min-height: 44px;
    border-bottom: 2px solid transparent;
    padding: 0 14px;
    font-size: 14px;
    color: var(--color-text-muted);
  }
  .detail-tabs button[aria-selected='true'] {
    border-color: var(--color-accent);
    color: var(--color-text-primary);
  }
  .detail-scroll {
    flex: 1;
    padding: 24px 28px 36px;
  }
  .overview-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 0 18px;
  }
  .info-card,
  .wide-card {
    border-top: 1px solid color-mix(in srgb, var(--color-text-muted) 14%, transparent);
    border-radius: 0;
    background: transparent;
    padding: 16px;
  }
  .overview-grid .info-card:nth-child(-n + 4) {
    border-top-color: transparent;
  }
  .info-card span {
    font-size: 12px;
    color: var(--color-text-muted);
  }
  .info-card strong {
    display: block;
    margin-top: 7px;
    font-size: 15px;
  }
  .info-card p,
  .wide-card p {
    margin-top: 7px;
    font-size: 13px;
    line-height: 1.5;
    color: var(--color-text-muted);
  }
  .wide-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 18px;
    margin-top: 12px;
  }
  .wide-card h3,
  .evidence-state h3 {
    font-size: 15px;
    font-weight: 700;
  }
  .chip-list {
    display: flex;
    flex-wrap: wrap;
    gap: 7px;
  }
  .chip-list span {
    border-radius: 999px;
    background: var(--color-surface-3);
    padding: 6px 9px;
    font-size: 12px;
    color: var(--color-text-secondary);
  }
  .chip-list .warning-chip {
    background: var(--color-warning-bg);
    color: var(--color-warning);
  }
  .conversion-actions {
    display: grid;
    min-width: 230px;
    gap: 8px;
  }
  .conversion-field span {
    display: block;
    margin-bottom: 5px;
    font-size: 12px;
    font-weight: 650;
    color: var(--color-text-secondary);
  }
  .conversion-field input {
    min-height: 40px;
    width: 100%;
    border: 1px solid var(--color-border);
    border-radius: 9px;
    background: var(--color-surface-1);
    padding: 0 11px;
    font-size: 14px;
    color: var(--color-text-primary);
  }
  .conversion-blocked,
  .activation-blocked {
    font-size: 12px;
    line-height: 1.45;
    color: var(--color-warning);
  }
  .conversion-preview {
    margin-top: 12px;
    overflow: hidden;
    border: 1px solid var(--color-border);
    border-radius: 14px;
    background: var(--color-surface-1);
  }
  .conversion-warning,
  .conversion-confirm {
    padding: 14px 16px;
  }
  .conversion-warning {
    border-bottom: 1px solid var(--color-border);
  }
  .conversion-warning p {
    margin-top: 5px;
    font-size: 13px;
    color: var(--color-text-muted);
  }
  .conversion-confirm {
    display: flex;
    justify-content: flex-end;
    border-top: 1px solid var(--color-border);
  }
  .comparison-grid pre {
    white-space: pre-wrap;
    font: 13px/1.6 var(--font-mono, monospace);
    color: var(--color-text-secondary);
  }
  .comparison-actions {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    justify-content: flex-start;
    gap: 12px;
    border-top: 1px solid var(--color-border);
    padding: 14px 16px;
  }
  .conflict-banner {
    width: 100%;
    border: 1px solid var(--color-warning);
    border-radius: 10px;
    background: var(--color-warning-bg);
    padding: 12px 14px;
    color: var(--color-text-primary);
  }
  .conflict-banner strong {
    font-size: 14px;
  }
  .conflict-banner p {
    margin-top: 4px;
    color: var(--color-text-primary);
  }
  .cherry-pick {
    width: 100%;
    border: 1px solid var(--color-border);
    border-radius: 10px;
    background: var(--color-surface-2);
    padding: 14px;
  }
  .cherry-pick h4 {
    font-size: 14px;
  }
  .cherry-pick p {
    margin-top: 4px;
  }
  .cherry-pick-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-top: 12px;
  }
  .cherry-pick-row {
    border: 1px solid var(--color-border);
    border-radius: 8px;
    background: var(--color-surface-1);
    padding: 10px 12px;
  }
  .cherry-pick-row.unchanged {
    opacity: 0.75;
  }
  .cherry-pick-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
  }
  .cherry-pick-head span {
    font-size: 12px;
    color: var(--color-text-muted);
  }
  .cherry-pick-previews {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 10px;
    margin-top: 10px;
  }
  .cherry-pick-previews h5 {
    font-size: 12px;
    color: var(--color-text-muted);
    margin-bottom: 4px;
  }
  .cherry-pick-previews pre {
    max-height: 180px;
    overflow: auto;
    white-space: pre-wrap;
    font: 12px/1.5 var(--font-mono, monospace);
    color: var(--color-text-secondary);
  }
  .secondary-action.picked {
    border-color: var(--color-accent);
    color: var(--color-accent);
  }
  .comparison-actions p {
    max-width: 42rem;
    font-size: 12px;
    line-height: 1.5;
    color: var(--color-text-muted);
  }
  .replace-action {
    min-height: 40px;
    border: 1px solid var(--color-warning);
    border-radius: 10px;
    background: var(--color-warning-bg);
    padding: 0 14px;
    color: var(--color-text-primary);
    font-size: 13px;
    font-weight: 650;
  }
  .core-editor {
    display: block;
    margin-top: 16px;
    border: 1px solid var(--color-border);
    border-radius: 12px;
    background: var(--color-surface-1);
    padding: 14px 18px;
  }
  .core-editor summary {
    cursor: pointer;
    font-size: 13px;
    font-weight: 600;
    color: var(--color-text-primary);
  }
  .core-editor summary span {
    margin-left: 8px;
    font-size: 11px;
    font-weight: 400;
    color: var(--color-text-muted);
  }
  .core-editor p {
    margin: 12px 0;
    font-size: 13px;
    line-height: 1.7;
    color: var(--color-text-secondary);
  }
  .core-editor textarea {
    min-height: 130px;
    width: 100%;
    resize: vertical;
    border: 1px solid var(--color-border);
    border-radius: 12px;
    background: var(--color-surface-1);
    padding: 13px;
    font-size: 14px;
    color: var(--color-text-primary);
  }
  .core-editor small {
    display: block;
    margin-top: 6px;
    font-size: 12px;
    color: var(--color-text-muted);
  }
  .evidence-state {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    border: 1px solid var(--color-border);
    border-radius: 14px;
    background: var(--color-surface-1);
    padding: 16px;
    margin-bottom: 12px;
  }
  .evidence-state p {
    margin-top: 5px;
    font-size: 13px;
    color: var(--color-text-muted);
  }
  .evidence-state.ready {
    border-color: var(--color-success);
    color: var(--color-success);
  }
  .evidence-state.blocked {
    border-color: var(--color-error);
    color: var(--color-error);
  }
  .health-detail-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 12px;
  }
  .health-detail-heading h3 {
    font-size: 14px;
    font-weight: 700;
  }
  .health-detail-heading p {
    margin-top: 4px;
    font-size: 12px;
    color: var(--color-text-muted);
  }
  .activate-action {
    margin-top: 14px;
    border: 1px solid var(--color-success);
    background: var(--color-success);
    color: var(--color-on-success);
  }
  .activate-action:disabled {
    cursor: not-allowed;
    border-color: var(--color-border);
    background: var(--color-surface-3);
    color: var(--color-text-muted);
  }
  .activation-blocked {
    margin-top: 7px;
  }
  .tool-overlay {
    position: fixed;
    inset: 0;
    z-index: 150;
    display: grid;
    place-items: center;
    background: rgb(0 0 0 / 0.58);
    padding: 24px;
  }
  .tool-panel,
  .creator-panel,
  .comparison-panel {
    display: flex;
    max-height: min(820px, calc(100vh - 48px));
    width: min(820px, calc(100vw - 48px));
    flex-direction: column;
    overflow: hidden;
    border: 1px solid var(--color-border);
    border-radius: 18px;
    background: var(--color-surface-1);
    box-shadow: 0 24px 80px rgb(0 0 0 / 0.45);
  }
  .creator-panel,
  .comparison-panel {
    width: min(1040px, calc(100vw - 48px));
  }
  .tool-title button {
    display: grid;
    min-height: 40px;
    min-width: 40px;
    place-items: center;
    border-radius: 9px;
  }
  .routing-input {
    display: flex;
    gap: 10px;
    padding: 18px;
  }
  .routing-input input {
    min-height: 42px;
    min-width: 0;
    flex: 1;
    border: 1px solid var(--color-border);
    border-radius: 10px;
    background: var(--color-surface-0);
    padding: 0 13px;
    font-size: 14px;
    color: var(--color-text-primary);
  }
  .routing-result {
    margin: 0 18px 18px;
    border: 1px solid var(--color-border);
    border-radius: 14px;
    padding: 16px;
  }
  .routing-result > p {
    margin: 5px 0 12px;
    font-size: 13px;
    color: var(--color-text-muted);
  }
  .routing-result details {
    margin-top: 14px;
    font-size: 13px;
    color: var(--color-text-secondary);
  }
  .stepper {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    border-bottom: 1px solid var(--color-border);
  }
  .stepper span {
    padding: 13px 16px;
    text-align: center;
    font-size: 13px;
    color: var(--color-text-muted);
  }
  .stepper span.active {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  .creator-scroll {
    padding: 18px;
  }
  .form-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 16px;
  }
  .form-grid label {
    display: block;
  }
  .form-grid .full {
    grid-column: 1/-1;
  }
  .form-grid label > span {
    display: block;
    margin-bottom: 7px;
    font-size: 13px;
    font-weight: 650;
  }
  .form-grid input,
  .form-grid textarea {
    width: 100%;
    border: 1px solid var(--color-border);
    border-radius: 10px;
    background: var(--color-surface-0);
    padding: 11px 12px;
    font-size: 14px;
    color: var(--color-text-primary);
  }
  .form-grid textarea {
    resize: vertical;
  }
  .form-grid small {
    display: block;
    margin-top: 5px;
    font-size: 12px;
    color: var(--color-text-muted);
  }
  .creator-footer {
    border-top: 1px solid var(--color-border);
    border-bottom: 0;
  }
  .requirements {
    min-width: 0;
  }
  .requirements strong {
    display: block;
    font-size: 13px;
  }
  .requirements span {
    display: block;
    margin-top: 4px;
    font-size: 12px;
    color: var(--color-text-muted);
  }
  .comparison-grid {
    display: grid;
    min-height: 0;
    grid-template-columns: 1fr 1fr;
    overflow: auto;
  }
  .comparison-grid > div {
    min-width: 0;
    padding: 16px;
  }
  .comparison-grid > div + div {
    border-left: 1px solid var(--color-border);
  }
  .comparison-grid h3 {
    margin-bottom: 10px;
    font-size: 13px;
    font-weight: 700;
  }
  .comparison-grid pre {
    max-height: 620px;
    overflow: auto;
    border: 1px solid var(--color-border);
    border-radius: 10px;
    background: var(--color-surface-0);
    padding: 14px;
  }
  .hidden {
    display: none;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
  }
  @media (max-width: 1100px) {
    .overview-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
  @media (max-width: 1100px) {
    .workspace-body {
      display: block;
    }
    .skill-library,
    .skill-detail {
      height: 100%;
    }
    .hidden-on-narrow {
      display: none;
    }
    .back-action {
      display: inline-flex;
    }
    .detail-heading {
      align-items: flex-start;
      flex-wrap: wrap;
    }
    .detail-actions {
      margin-left: auto;
    }
    .wide-card {
      align-items: flex-start;
      flex-direction: column;
    }
  }
  @media (max-width: 640px) {
    .skills-header {
      align-items: flex-start;
      flex-direction: column;
    }
    .header-actions {
      width: 100%;
    }
    .header-actions button {
      flex: 1;
    }
    .overview-grid,
    .form-grid,
    .comparison-grid {
      grid-template-columns: 1fr;
    }
    .form-grid .full {
      grid-column: auto;
    }
    .comparison-grid > div + div {
      border-top: 1px solid var(--color-border);
      border-left: 0;
    }
    .comparison-actions,
    .comparison-actions .card-actions {
      align-items: stretch;
      flex-direction: column;
    }
    .tool-overlay {
      padding: 10px;
    }
    .tool-panel,
    .creator-panel,
    .comparison-panel {
      width: calc(100vw - 20px);
      max-height: calc(100vh - 20px);
    }
    .creator-footer {
      align-items: flex-start;
      flex-direction: column;
    }
    .detail-scroll {
      padding: 12px;
    }
  }
  .skills-shell { container: skills / inline-size; }
  .library-caption { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 11px; color: var(--color-text-muted); }
  .library-caption > span:first-child { color: var(--color-text-secondary); font-weight: 600; }
  .skill-display-name { text-transform: capitalize; }
  .revision-labels { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 8px; }
  .revision-labels span { border-radius: 4px; background: var(--color-surface-2); padding: 2px 7px; font-size: 11px; color: var(--color-text-muted); }
  .revision-labels .active-revision { color: var(--color-success); background: var(--color-success-bg); }
  .revision-labels .unsaved-label { color: var(--color-warning); }
  .editing-context { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
  .editing-context h3 { font-size: 14px; font-weight: 600; }
  .editing-context p { margin-top: 4px; font-size: 13px; color: var(--color-text-muted); }
  .editing-context > span { font-size: 12px; color: var(--color-text-muted); }
  .source-details { margin-top: 16px; font-size: 12px; color: var(--color-text-muted); }
  .source-details summary { cursor: pointer; }
  .source-details p { margin-top: 8px; line-height: 1.7; }
  .form-label { margin-bottom: 10px; font-size: 13px; font-weight: 600; }
  /* Page header matches the shared SettingsPage shell metrics. */
  .skills-header { flex-wrap: wrap; align-items: flex-start; gap: 12px 24px; border-bottom: 0; padding: 28px 32px 16px; }
  .skills-heading { flex: 1 1 320px; }
  .skills-header h2 { margin: 0; line-height: 1.3; font-weight: 600; color: var(--color-text-primary); }
  .skills-header p { margin: 4px 0 0; max-width: 64ch; line-height: 1.55; }
  .skills-scope { margin-top: 12px; }
  .skills-scope :global(.knowledge-scope-row) { justify-content: flex-start; padding: 0; }
  .detail-heading, .detail-tabs { border-color: var(--color-border); }
  .secondary-action { border-color: transparent; border-radius: 7px; background: var(--color-surface-2); }
  .primary-action { border-color: transparent; }
  .detail-actions button:disabled { border-color: transparent; background: transparent; opacity: 0.55; }
  /* A disabled solid action turns into a neutral surface instead of a faded accent. */
  .detail-actions .primary-action:disabled { background: var(--color-surface-3); color: var(--color-text-muted); box-shadow: none; opacity: 1; cursor: not-allowed; }
  .filter-grid :global(button[aria-haspopup='listbox']) { border-color: var(--color-border); border-radius: 7px; background: var(--color-surface-1); }
  .health-summary { border-bottom: 0; background: transparent; padding: 0 32px 12px; }

  /* The supporting tabs use rhythm and typography to group content. Keep the
     main Instructions editor as the visual anchor instead of stacking cards
     and outlines around every metric. */
  .overview-grid {
    gap: 18px;
  }
  .info-card,
  .wide-card,
  .conversion-preview,
  .evidence-state {
    border: 0;
    border-radius: 0;
    background: transparent;
    padding-inline: 0;
  }
  .wide-card {
    margin-top: 20px;
  }
  .conversion-preview {
    margin-top: 20px;
  }
  .conversion-warning,
  .conversion-confirm {
    border: 0;
  }
  .evidence-state {
    padding-block: 4px 18px;
  }
  .evidence-state.ready {
    background: transparent;
  }
  .evidence-state.blocked {
    background: transparent;
  }
  .activate-action {
    border-color: transparent;
  }
  @container skills (max-width: 820px) {
    .workspace-body { display: block; }
    .skill-library, .skill-detail { height: 100%; }
    .hidden-on-narrow { display: none; }
    .back-action { display: inline-flex; }
    .detail-heading { align-items: flex-start; flex-wrap: wrap; }
    .detail-actions { margin-left: auto; }
  }
  @container skills (max-width: 560px) {
    .skills-header { padding: 20px 16px 12px; }
    .detail-heading { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; padding: 16px; }
    .detail-title { width: 100%; }
    .detail-actions { margin-left: 0; width: 100%; }
    .detail-actions button { flex: 1; }
    .detail-tabs { padding: 0 8px; }
    .detail-tabs button { padding: 8px; font-size: 12px; }
  }
</style>
