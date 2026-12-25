import { describe, expect, it } from 'bun:test';
import {
  classifySkillUpdate,
  countChoosableSections,
  diffSkillSections,
  mergeSkillSections,
  splitSkillSections,
} from '../skill-update-conflicts';

const base = 'a'.repeat(64);
const local = 'b'.repeat(64);
const next = 'c'.repeat(64);

describe('classifySkillUpdate', () => {
  it('calls out a conflict only when local edits and a shipped update both happened', () => {
    const conflict = classifySkillUpdate({
      baseFingerprint: base,
      localFingerprint: local,
      bundledFingerprint: next,
    });
    expect(conflict.kind).toBe('conflict');
    expect(conflict.isConflict).toBe(true);
    expect(conflict.hasLocalEdits).toBe(true);
    expect(conflict.hasBundledUpdate).toBe(true);
  });

  it('treats an unedited copy as a clean update', () => {
    const clean = classifySkillUpdate({
      baseFingerprint: base,
      localFingerprint: base,
      bundledFingerprint: next,
    });
    expect(clean.kind).toBe('clean-update');
    expect(clean.isConflict).toBe(false);
  });

  it('treats local edits alone as no conflict', () => {
    const localOnly = classifySkillUpdate({
      baseFingerprint: base,
      localFingerprint: local,
      bundledFingerprint: base,
    });
    expect(localOnly.kind).toBe('local-only');
    expect(localOnly.isConflict).toBe(false);
  });

  it('treats an already current copy as up to date', () => {
    const current = classifySkillUpdate({
      baseFingerprint: base,
      localFingerprint: next,
      bundledFingerprint: next,
    });
    expect(current.kind).toBe('up-to-date');
    expect(current.isConflict).toBe(false);
  });

  it('never claims a conflict without a recorded base', () => {
    const unknown = classifySkillUpdate({
      baseFingerprint: null,
      localFingerprint: local,
      bundledFingerprint: next,
    });
    expect(unknown.kind).toBe('unknown-base');
    expect(unknown.isConflict).toBe(false);
  });
});

describe('skill sections', () => {
  it('splits on headings and keeps the preamble', () => {
    const sections = splitSkillSections('Intro text\n\n## Rules\n\nDo the thing.\n\n## Style\n\nBe brief.');
    expect(sections.map((section) => section.heading)).toEqual([null, '## Rules', '## Style']);
  });

  it('falls back to paragraphs when there are no headings', () => {
    const sections = splitSkillSections('First block.\n\nSecond block.');
    expect(sections).toHaveLength(2);
    expect(sections[0].body).toBe('First block.');
  });

  it('diffs by heading and reports added and removed sections', () => {
    const local = '## Rules\n\nMy rule.\n\n## Mine only\n\nKeep this.';
    const bundled = '## Rules\n\nTheir rule.\n\n## New bits\n\nTake this.';
    const diffs = diffSkillSections(local, bundled);
    expect(diffs.map((diff) => diff.status)).toEqual(['changed', 'removed', 'added']);
    expect(countChoosableSections(diffs)).toBe(3);
  });

  it('marks identical sections as not choosable', () => {
    const body = '## Rules\n\nSame rule.';
    const diffs = diffSkillSections(body, body);
    expect(diffs[0].status).toBe('same');
    expect(diffs[0].choosable).toBe(false);
  });

  it('merges per-section choices and defaults to keeping local', () => {
    const local = '## Rules\n\nMy rule.\n\n## Style\n\nMy style.';
    const bundled = '## Rules\n\nTheir rule.\n\n## Style\n\nTheir style.';
    const merged = mergeSkillSections(local, bundled, [{ section: 'rules', source: 'bundled' }]);
    expect(merged).toContain('Their rule.');
    expect(merged).toContain('My style.');
    expect(merged).not.toContain('My rule.');
  });

  it('keeps bundled-only sections when their choice says bundled and local extras by default', () => {
    const local = '## Mine\n\nLocal only.';
    const bundled = '## Fresh\n\nBundled only.';
    const merged = mergeSkillSections(local, bundled, [{ section: 'fresh', source: 'bundled' }]);
    expect(merged).toContain('Local only.');
    expect(merged).toContain('Bundled only.');
  });
});
