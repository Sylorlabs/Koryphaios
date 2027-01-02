/**
 * Agent skills editor state — the skill-creation form, skill selection and
 * draft/preview state that used to live in `AgentSettings.svelte`.
 * Module singleton so in-progress drafts survive the pane's mount boundary.
 */

import { agentSettingsStore } from '$lib/stores/agent-settings.svelte';

function createAgentSkillsState() {
  let selectedSkillKey = $state('');
  let skillDraftContent = $state('');
  let skillDraftDirty = $state(false);
  let skillPreviewPrompt = $state('');
  let skillCollisionChoices = $state<Record<string, 'personal' | 'project'>>({});
  let showSkillCreator = $state(false);
  let skillCreatorMode = $state<'template' | 'freeform'>('template');
  let newSkillSource = $state<'personal' | 'project'>('personal');
  let newSkillName = $state('');
  let newSkillDescription = $state('');
  let newSkillDomains = $state('');
  let newSkillTriggers = $state('');
  let newSkillPositiveExample = $state('');
  let newSkillNegativeExample = $state('');
  let newSkillEvidence = $state('');
  let newSkillInstructions = $state('');
  let newSkillBroader = $state<string[]>([]);
  let newSkillFacets = $state<string[]>([]);
  let newSkillRequires = $state<string[]>([]);
  let newSkillConflicts = $state<string[]>([]);
  let newSkillExcludes = $state('');
  let newSkillTargetMedia = $state<string[]>(['any']);
  let newSkillDepth = $state(0);
  let newSkillContextBudget = $state(4000);

  const splitSkillLines = (value: string) =>
    value
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean);

  function normalizeSkillName(value: string) {
    return value
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64);
  }

  function skillRelationOptions(selected: string[]) {
    const ownName = normalizeSkillName(newSkillName);
    const seen = new Set<string>();
    const usedRelations = new Set([
      ...newSkillBroader,
      ...newSkillFacets,
      ...newSkillRequires,
      ...newSkillConflicts,
    ]);
    return agentSettingsStore.skills
      .filter((skill) => {
        if (
          skill.state !== 'active' ||
          skill.name === ownName ||
          selected.includes(skill.name) ||
          usedRelations.has(skill.name) ||
          seen.has(skill.name)
        ) {
          return false;
        }
        seen.add(skill.name);
        return true;
      })
      .map((skill) => ({
        value: skill.name,
        label: skill.name,
        description: skill.description,
      }))
      .sort((left, right) => left.label.localeCompare(right.label));
  }

  function expectedSkillDepth(broader: string[]) {
    if (broader.length === 0) return 0;
    const depths = broader.map(
      (name) =>
        agentSettingsStore.skills.find((skill) => skill.state === 'active' && skill.name === name)
          ?.metadata.depth ?? 0,
    );
    return Math.max(...depths) + 1;
  }

  function addBroader(value: string) {
    const relation = normalizeSkillName(value);
    if (!relation) return;
    newSkillBroader = [...new Set([...newSkillBroader, relation])];
    newSkillDepth = expectedSkillDepth(newSkillBroader);
  }

  function removeBroader(value: string) {
    newSkillBroader = newSkillBroader.filter((name) => name !== value);
    newSkillDepth = expectedSkillDepth(newSkillBroader);
  }

  function addTargetMedium(value: string) {
    const medium = value.trim().toLowerCase();
    if (!medium) return;
    newSkillTargetMedia =
      medium === 'any'
        ? ['any']
        : [...new Set([...newSkillTargetMedia.filter((item) => item !== 'any'), medium])];
  }

  async function createSkill() {
    const created = await agentSettingsStore.createSkillDraft({
      source: newSkillSource,
      name: normalizeSkillName(newSkillName),
      description: newSkillDescription.trim(),
      instructions: newSkillInstructions.trim(),
      domains: splitSkillLines(newSkillDomains),
      activation: splitSkillLines(newSkillTriggers),
      shouldTrigger: splitSkillLines(newSkillPositiveExample),
      shouldNotTrigger: splitSkillLines(newSkillNegativeExample),
      evidence: splitSkillLines(newSkillEvidence),
      broader: newSkillBroader,
      facets: newSkillFacets,
      requires: newSkillRequires,
      conflicts: newSkillConflicts,
      excludes: splitSkillLines(newSkillExcludes),
      targetMedia: newSkillTargetMedia,
      depth: newSkillDepth,
      contextBudget: newSkillContextBudget,
    });
    if (!created) return;
    selectedSkillKey = `${created.source}:${created.name}:${created.state}`;
    skillDraftDirty = false;
    showSkillCreator = false;
    newSkillName = '';
    newSkillDescription = '';
    newSkillDomains = '';
    newSkillTriggers = '';
    newSkillPositiveExample = '';
    newSkillNegativeExample = '';
    newSkillEvidence = '';
    newSkillInstructions = '';
    newSkillBroader = [];
    newSkillFacets = [];
    newSkillRequires = [];
    newSkillConflicts = [];
    newSkillExcludes = '';
    newSkillTargetMedia = ['any'];
    newSkillDepth = 0;
    newSkillContextBudget = 4000;
    skillCreatorMode = 'template';
  }

  async function createFreeformSkill() {
    const created = await agentSettingsStore.createFreeformSkillDraft({
      source: newSkillSource,
      name: normalizeSkillName(newSkillName),
      description: newSkillDescription.trim(),
      instructions: newSkillInstructions.trim(),
    });
    if (!created) return;
    selectedSkillKey = `${created.source}:${created.name}:${created.state}`;
    skillDraftDirty = false;
    showSkillCreator = false;
    newSkillName = '';
    newSkillDescription = '';
    newSkillInstructions = '';
    skillCreatorMode = 'template';
  }

  async function runSkillPreview() {
    if (!skillPreviewPrompt.trim()) return;
    await agentSettingsStore.previewSkillResolution(
      skillPreviewPrompt.trim(),
      skillCollisionChoices,
    );
  }

  async function saveSelectedSkillDraft() {
    if (!selectedSkill) return;
    if (await agentSettingsStore.saveSkillDraft(selectedSkill, skillDraftContent))
      skillDraftDirty = false;
  }

  const selectedSkill = $derived(
    agentSettingsStore.skills.find(
      (skill) => `${skill.source}:${skill.name}:${skill.state}` === selectedSkillKey,
    ) ??
      agentSettingsStore.skills.find((skill) => skill.state === 'draft') ??
      agentSettingsStore.skills[0],
  );
  const selectedSkillQualifications = $derived(
    selectedSkill
      ? agentSettingsStore.skillQualifications.filter(
          (record) => record.skill === selectedSkill.name,
        )
      : [],
  );
  const selectedSkillEvaluation = $derived(
    selectedSkill
      ? agentSettingsStore.skillEvaluationCards[
          `${selectedSkill.source}:${selectedSkill.name}:${selectedSkill.state}:${selectedSkill.hash}`
        ]
      : undefined,
  );
  const activeSkillCount = $derived(
    agentSettingsStore.skills.filter((skill) => skill.state === 'active' && skill.validation.valid)
      .length,
  );

  return {
    get selectedSkillKey() {
      return selectedSkillKey;
    },
    set selectedSkillKey(value) {
      selectedSkillKey = value;
    },
    get skillDraftContent() {
      return skillDraftContent;
    },
    set skillDraftContent(value) {
      skillDraftContent = value;
    },
    get skillDraftDirty() {
      return skillDraftDirty;
    },
    set skillDraftDirty(value) {
      skillDraftDirty = value;
    },
    get skillPreviewPrompt() {
      return skillPreviewPrompt;
    },
    set skillPreviewPrompt(value) {
      skillPreviewPrompt = value;
    },
    get skillCollisionChoices() {
      return skillCollisionChoices;
    },
    set skillCollisionChoices(value) {
      skillCollisionChoices = value;
    },
    get showSkillCreator() {
      return showSkillCreator;
    },
    set showSkillCreator(value) {
      showSkillCreator = value;
    },
    get skillCreatorMode() {
      return skillCreatorMode;
    },
    set skillCreatorMode(value) {
      skillCreatorMode = value;
    },
    get newSkillSource() {
      return newSkillSource;
    },
    set newSkillSource(value) {
      newSkillSource = value;
    },
    get newSkillName() {
      return newSkillName;
    },
    set newSkillName(value) {
      newSkillName = value;
    },
    get newSkillDescription() {
      return newSkillDescription;
    },
    set newSkillDescription(value) {
      newSkillDescription = value;
    },
    get newSkillDomains() {
      return newSkillDomains;
    },
    set newSkillDomains(value) {
      newSkillDomains = value;
    },
    get newSkillTriggers() {
      return newSkillTriggers;
    },
    set newSkillTriggers(value) {
      newSkillTriggers = value;
    },
    get newSkillPositiveExample() {
      return newSkillPositiveExample;
    },
    set newSkillPositiveExample(value) {
      newSkillPositiveExample = value;
    },
    get newSkillNegativeExample() {
      return newSkillNegativeExample;
    },
    set newSkillNegativeExample(value) {
      newSkillNegativeExample = value;
    },
    get newSkillEvidence() {
      return newSkillEvidence;
    },
    set newSkillEvidence(value) {
      newSkillEvidence = value;
    },
    get newSkillInstructions() {
      return newSkillInstructions;
    },
    set newSkillInstructions(value) {
      newSkillInstructions = value;
    },
    get newSkillBroader() {
      return newSkillBroader;
    },
    set newSkillBroader(value) {
      newSkillBroader = value;
    },
    get newSkillFacets() {
      return newSkillFacets;
    },
    set newSkillFacets(value) {
      newSkillFacets = value;
    },
    get newSkillRequires() {
      return newSkillRequires;
    },
    set newSkillRequires(value) {
      newSkillRequires = value;
    },
    get newSkillConflicts() {
      return newSkillConflicts;
    },
    set newSkillConflicts(value) {
      newSkillConflicts = value;
    },
    get newSkillExcludes() {
      return newSkillExcludes;
    },
    set newSkillExcludes(value) {
      newSkillExcludes = value;
    },
    get newSkillTargetMedia() {
      return newSkillTargetMedia;
    },
    set newSkillTargetMedia(value) {
      newSkillTargetMedia = value;
    },
    get newSkillDepth() {
      return newSkillDepth;
    },
    set newSkillDepth(value) {
      newSkillDepth = value;
    },
    get newSkillContextBudget() {
      return newSkillContextBudget;
    },
    set newSkillContextBudget(value) {
      newSkillContextBudget = value;
    },
    get selectedSkill() {
      return selectedSkill;
    },
    get selectedSkillQualifications() {
      return selectedSkillQualifications;
    },
    get selectedSkillEvaluation() {
      return selectedSkillEvaluation;
    },
    get activeSkillCount() {
      return activeSkillCount;
    },
    splitSkillLines,
    normalizeSkillName,
    skillRelationOptions,
    expectedSkillDepth,
    addBroader,
    removeBroader,
    addTargetMedium,
    createSkill,
    createFreeformSkill,
    runSkillPreview,
    saveSelectedSkillDraft,
  };
}

export const agentSkills = createAgentSkillsState();
