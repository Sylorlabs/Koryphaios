/**
 * Update conflict detection for installed bundled skills.
 *
 * A personal (installed) bundled skill carries a `baseHash` in its
 * frontmatter: the fingerprint of the bundled version it was seeded from.
 * Three fingerprints decide what an update means:
 *
 *   base    the bundled version the installed copy started from
 *   local   the fingerprint of the installed copy today
 *   next    the fingerprint of the bundled version now shipped
 *
 * - local === base: the user never edited the copy, so an update can apply
 *   silently (the seeder already does this).
 * - local === next: the copy is already current.
 * - next === base: nothing shipped changed, so an edit is just an edit.
 * - otherwise all three differ: the user edited their copy AND the bundled
 *   version moved. That is a conflict and must never resolve silently.
 *
 * This module is pure logic over strings so the detection, the section
 * split used for cherry-picking, and the merge all stay testable without
 * touching the filesystem.
 */

export type SkillUpdateConflictKind =
  | 'up-to-date'
  | 'no-bundled-change'
  | 'local-only'
  | 'clean-update'
  | 'conflict'
  | 'unknown-base';

export interface SkillUpdateConflict {
  kind: SkillUpdateConflictKind;
  /** True only when the user must choose before anything changes. */
  isConflict: boolean;
  /** True when the installed copy carries local edits. */
  hasLocalEdits: boolean;
  /** True when the shipped bundled version differs from the base. */
  hasBundledUpdate: boolean;
  baseFingerprint: string | null;
  localFingerprint: string;
  bundledFingerprint: string;
  summary: string;
}

export interface SkillSectionChoice {
  /** Stable section key: the heading text, or a positional fallback. */
  section: string;
  /** 'bundled' takes the shipped section, 'local' keeps the installed one. */
  source: 'bundled' | 'local';
}

export interface SkillSection {
  key: string;
  heading: string | null;
  body: string;
  /** The exact source slice to splice back when this section is chosen. */
  raw: string;
}

export interface SkillUpdateFingerprints {
  /** Fingerprint of the bundled version the installed copy started from. */
  baseFingerprint: string | null;
  localFingerprint: string;
  bundledFingerprint: string;
}

export function classifySkillUpdate(input: SkillUpdateFingerprints): SkillUpdateConflict {
  const { baseFingerprint, localFingerprint, bundledFingerprint } = input;
  const hasLocalEdits = baseFingerprint !== null && localFingerprint !== baseFingerprint;
  const hasBundledUpdate = baseFingerprint !== null && bundledFingerprint !== baseFingerprint;

  if (baseFingerprint === null) {
    return {
      kind: 'unknown-base',
      isConflict: false,
      hasLocalEdits: false,
      hasBundledUpdate: localFingerprint !== bundledFingerprint,
      baseFingerprint,
      localFingerprint,
      bundledFingerprint,
      summary:
        'The installed copy has no recorded base version, so its edits cannot be told apart from a shipped change.',
    };
  }
  if (localFingerprint === bundledFingerprint) {
    return {
      kind: 'up-to-date',
      isConflict: false,
      hasLocalEdits,
      hasBundledUpdate,
      baseFingerprint,
      localFingerprint,
      bundledFingerprint,
      summary: 'The installed copy already matches the shipped bundled version.',
    };
  }
  if (!hasBundledUpdate) {
    return {
      kind: hasLocalEdits ? 'local-only' : 'up-to-date',
      isConflict: false,
      hasLocalEdits,
      hasBundledUpdate,
      baseFingerprint,
      localFingerprint,
      bundledFingerprint,
      summary: hasLocalEdits
        ? 'The shipped version has not changed. The installed copy only carries local edits.'
        : 'The installed copy matches the shipped version.',
    };
  }
  if (!hasLocalEdits) {
    return {
      kind: 'clean-update',
      isConflict: false,
      hasLocalEdits,
      hasBundledUpdate,
      baseFingerprint,
      localFingerprint,
      bundledFingerprint,
      summary: 'A shipped update is available and the installed copy has no local edits.',
    };
  }
  return {
    kind: 'conflict',
    isConflict: true,
    hasLocalEdits,
    hasBundledUpdate,
    baseFingerprint,
    localFingerprint,
    bundledFingerprint,
    summary:
      'The installed copy has local edits and a shipped update also changed it. Choose how to combine them before anything is overwritten.',
  };
}

/**
 * Split a skill body into sections at Markdown headings. The preamble before
 * the first heading is the first section. Heading-less files fall back to
 * paragraph blocks, and a single block file yields one section, so the
 * cherry-pick UI always has at least one choice to offer.
 */
export function splitSkillSections(body: string): SkillSection[] {
  const lines = body.split('\n');
  const headingPattern = /^#{1,6}\s+.*$/;
  const starts: Array<{ index: number; heading: string | null }> = [];
  lines.forEach((line, index) => {
    if (headingPattern.test(line)) starts.push({ index, heading: line.trim() });
  });

  if (starts.length === 0) {
    const paragraphs = body
      .split(/\n{2,}/)
      .map((block) => block.trim())
      .filter(Boolean);
    const blocks = paragraphs.length > 0 ? paragraphs : [body.trim()].filter(Boolean);
    return blocks.map((block, index) => ({
      key: `section-${index + 1}`,
      heading: null,
      body: block,
      raw: block,
    }));
  }

  const sections: SkillSection[] = [];
  const push = (from: number, to: number, heading: string | null, ordinal: number) => {
    const slice = lines.slice(from, to);
    const raw = slice.join('\n').trim();
    if (!raw) return;
    sections.push({
      key: heading ?? `section-${ordinal}`,
      heading,
      body: raw,
      raw,
    });
  };

  let ordinal = 1;
  if (starts[0].index > 0) {
    push(0, starts[0].index, null, ordinal);
    ordinal += 1;
  }
  starts.forEach((start, position) => {
    const next = starts[position + 1]?.index ?? lines.length;
    push(start.index, next, start.heading, ordinal);
    ordinal += 1;
  });
  return sections;
}

export interface SkillSectionDiff {
  key: string;
  heading: string | null;
  /** 'added' exists only in the bundled version, 'removed' only locally. */
  status: 'same' | 'changed' | 'added' | 'removed';
  local: string | null;
  bundled: string | null;
  /** False when both sides agree, so there is nothing to choose. */
  choosable: boolean;
}

function sectionKey(heading: string | null, ordinal: number): string {
  return heading ? heading.replace(/^#{1,6}\s+/, '').trim().toLowerCase() : `section-${ordinal}`;
}

/** Pair local sections against bundled sections by heading, in order. */
export function diffSkillSections(localBody: string, bundledBody: string): SkillSectionDiff[] {
  const local = splitSkillSections(localBody);
  const bundled = splitSkillSections(bundledBody);
  const bundledByKey = new Map<string, SkillSection>();
  bundled.forEach((section, index) => {
    const key = sectionKey(section.heading, index + 1);
    if (!bundledByKey.has(key)) bundledByKey.set(key, section);
  });

  const diffs: SkillSectionDiff[] = [];
  const seenBundled = new Set<SkillSection>();
  local.forEach((section, index) => {
    const key = sectionKey(section.heading, index + 1);
    const partner = bundledByKey.get(key);
    if (partner && !seenBundled.has(partner)) {
      seenBundled.add(partner);
      const same = section.raw.trim() === partner.raw.trim();
      diffs.push({
        key,
        heading: section.heading,
        status: same ? 'same' : 'changed',
        local: section.raw,
        bundled: partner.raw,
        choosable: !same,
      });
    } else {
      diffs.push({
        key,
        heading: section.heading,
        status: 'removed',
        local: section.raw,
        bundled: null,
        choosable: true,
      });
    }
  });
  bundled.forEach((section, index) => {
    if (seenBundled.has(section)) return;
    const key = sectionKey(section.heading, index + 1);
    diffs.push({
      key,
      heading: section.heading,
      status: 'added',
      local: null,
      bundled: section.raw,
      choosable: true,
    });
  });
  return diffs;
}

/**
 * Assemble a merged body from per-section choices. Sections keep their
 * bundled order when the bundled side is chosen and their local order
 * otherwise; branches that differ only in ordering keep it simple: local
 * sections first in local order, then bundled-only additions appended.
 * Missing choices default to the local side so local edits are preserved.
 */
export function mergeSkillSections(
  localBody: string,
  bundledBody: string,
  choices: readonly SkillSectionChoice[],
): string {
  const choiceByKey = new Map(choices.map((choice) => [choice.section, choice.source]));
  const diffs = diffSkillSections(localBody, bundledBody);
  const parts: string[] = [];
  for (const diff of diffs) {
    const wanted = choiceByKey.get(diff.key) ?? 'local';
    const picked = wanted === 'bundled' ? diff.bundled ?? diff.local : diff.local ?? diff.bundled;
    if (picked && picked.trim()) parts.push(picked.trim());
  }
  return parts.join('\n\n');
}

/** Count sections a user can meaningfully choose between. */
export function countChoosableSections(diffs: readonly SkillSectionDiff[]): number {
  return diffs.filter((diff) => diff.choosable).length;
}
