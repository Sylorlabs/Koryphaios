import type { SkillRevision } from '$lib/stores/agent-settings.svelte';
import { skillScopeKey, type SkillEditScope } from './skill-edit-scope';
export type DraftBuffer = {
  scope: SkillEditScope;
  revision: SkillRevision;
  sourceContent: string;
  coreInstructions: string;
  generation: number;
  saving: boolean;
  error: string;
  conflict: boolean;
  dirty: boolean;
};
export const storedSource = (skill: SkillRevision) =>
  skill.storageVersion === 2 ? skill.sourceContent : skill.content;
export const skillRevisionKey = (scope: SkillEditScope | null, skill: SkillRevision) =>
  JSON.stringify([skillScopeKey(scope), skill.source, skill.name, skill.state, skill.hash]);
export const skillLaneKey = (scope: SkillEditScope | null, skill: SkillRevision) =>
  JSON.stringify([skillScopeKey(scope), skill.source, skill.name]);
export function initialDraft(scope: SkillEditScope, revision: SkillRevision): DraftBuffer {
  return {
    scope,
    revision,
    sourceContent: storedSource(revision),
    coreInstructions: revision.coreInstructions,
    generation: 0,
    saving: false,
    error: '',
    conflict: false,
    dirty: false,
  };
}
export function updateDraft(
  buffer: DraftBuffer,
  sourceContent: string,
  coreInstructions: string,
): DraftBuffer {
  const dirty =
    buffer.saving ||
    sourceContent !== storedSource(buffer.revision) ||
    coreInstructions !== buffer.revision.coreInstructions;
  return {
    ...buffer,
    sourceContent,
    coreInstructions,
    generation: buffer.generation + 1,
    dirty,
    error: dirty && buffer.conflict ? buffer.error : '',
    conflict: dirty && buffer.conflict,
  };
}
export function settleDraft(
  current: DraftBuffer,
  snapshot: DraftBuffer,
  saved: SkillRevision,
): DraftBuffer {
  if (current.generation === snapshot.generation) return initialDraft(current.scope, saved);
  // The existing legacy save migrates the body to a native document. Preserve
  // newer body edits, but don't silently reinterpret edited frontmatter.
  let source = current.sourceContent,
    core = current.coreInstructions;
  if (snapshot.revision.storageVersion === 1 && saved.storageVersion === 2) {
    const split = (value: string) => value.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n)([\s\S]*)$/);
    const old = split(snapshot.revision.content),
      newer = split(source);
    if ((old?.[1] ?? '') !== (newer?.[1] ?? '')) {
      return {
        ...current,
        revision: saved,
        saving: false,
        dirty: true,
        conflict: true,
        error:
          'Body saved as a native draft, but subsequent legacy frontmatter edits were retained for review. Discard them explicitly or copy them before editing the native draft.',
      };
    }
    source = newer?.[2] ?? source;
    core = source.trim();
  }
  return {
    ...current,
    revision: saved,
    sourceContent: source,
    coreInstructions: core,
    saving: false,
    error: '',
    conflict: false,
    dirty: source !== storedSource(saved) || core !== saved.coreInstructions,
  };
}
