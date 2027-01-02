import { expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createFreeformSkillDraft,
  invalidateSkillScanCache,
  listSkills,
  observeSkillInventoryForHealth,
  type SkillRevision,
} from '../skills';

const name = 'synthetic-health-inventory-observation';
const identity = (revision: SkillRevision) =>
  [revision.name, revision.source, revision.state, revision.hash] as const;

// This is the inventory helper only, not a shortened full health test. No
// evaluator, host-readiness probe, qualification or provider is invoked.
test('health inventory captures exact root/order/revision facts and only detached clones', () => {
  const root = mkdtempSync(join(tmpdir(), 'kory-health-inventory-'));
  const priorHome = process.env.KORYPHAIOS_SKILLS_HOME;
  const home = join(root, 'personal-skills');
  const projectA = join(root, 'project-a');
  const projectB = join(root, 'project-b');
  try {
    process.env.KORYPHAIOS_SKILLS_HOME = home;
    invalidateSkillScanCache();
    mkdirSync(home, { recursive: true });
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });

    // All three are real ordinary local drafts in owned disposable roots.
    // The first call runs the unchanged genuine default library seeder.
    const personal = createFreeformSkillDraft(projectA, {
      source: 'personal',
      name,
      description: 'Personal synthetic inventory documentation.',
      instructions: 'Write a brief note about the personal example.',
    });
    const draftA = createFreeformSkillDraft(projectA, {
      source: 'project',
      name,
      description: 'Project A synthetic inventory documentation.',
      instructions: 'Write a brief note about project A example.',
    });
    const draftB = createFreeformSkillDraft(projectB, {
      source: 'project',
      name,
      description: 'Project B synthetic inventory documentation.',
      instructions: 'Write a brief note about project B example.',
    });
    expect(new Set([personal.hash, draftA.hash, draftB.hash]).size).toBe(3);

    const listedA = listSkills(projectA);
    const a = observeSkillInventoryForHealth(projectA);
    const b = observeSkillInventoryForHealth(projectB);
    const listedB = listSkills(projectB);
    // Exact previous healthKey tuples and ordered JSON, not a set or sorting.
    expect(a.identities).toEqual(listedA.map(identity));
    expect(JSON.stringify(a.identities)).toBe(JSON.stringify(listedA.map(identity)));
    expect(b.identities).toEqual(listedB.map(identity));
    expect(JSON.stringify(b.identities)).toBe(JSON.stringify(listedB.map(identity)));
    expect(a.identities.some((row) => row[1] === 'personal' && row[2] === 'active')).toBe(true);
    expect(a.identities.filter((row) => row[0] === name)).toEqual([
      identity(personal),
      identity(draftA),
    ]);
    expect(b.identities.filter((row) => row[0] === name)).toEqual([
      identity(personal),
      identity(draftB),
    ]);
    expect(a.identities.some((row) => row[3] === draftB.hash)).toBe(false);
    expect(b.identities.some((row) => row[3] === draftA.hash)).toBe(false);
    expect(Object.isFrozen(a.identities)).toBe(true);
    expect(a.identities.every((row) => Object.isFrozen(row))).toBe(true);

    const clone = a.cloneRevisions();
    expect(clone).not.toBe(listedA);
    expect(clone).toEqual(listedA);
    const ownedClone = clone.find((row) => row.name === name && row.source === 'project')!;
    const listedOwn = listedA.find((row) => row.name === name && row.source === 'project')!;
    expect(ownedClone).not.toBe(listedOwn);
    expect(ownedClone.metadata).not.toBe(listedOwn.metadata);
    expect(ownedClone.metadata.activation).not.toBe(listedOwn.metadata.activation);
    expect(ownedClone.validation.errors).not.toBe(listedOwn.validation.errors);
    ownedClone.description = 'Mutated only in the detached test copy.';
    ownedClone.metadata.activation.push('synthetic-copy-only');
    ownedClone.validation.errors.push('synthetic-copy-only');
    ownedClone.hash = 'synthetic-copy-only';
    expect(a.cloneRevisions()).toEqual(listedA);
    expect(listSkills(projectA)).toEqual(listedA);
    expect(a.identities).toEqual(listedA.map(identity));

    // External write, not a service write that calls invalidateSkillScanCache.
    // An actual size change avoids dependence on filesystem mtime resolution.
    const sizeBefore = statSync(draftA.path).size;
    appendFileSync(
      draftA.path,
      '\nAdd a second sentence about the ordinary synthetic example.\n',
      'utf8',
    );
    expect(statSync(draftA.path).size).toBeGreaterThan(sizeBefore);
    const edited = observeSkillInventoryForHealth(projectA);
    const editedListed = listSkills(projectA);
    const editedOwn = editedListed.find((row) => row.name === name && row.source === 'project')!;
    expect(editedOwn.state).toBe('draft');
    expect(editedOwn.hash).not.toBe(draftA.hash);
    expect(edited.identities).toEqual(editedListed.map(identity));
    expect(edited.identities).toEqual(
      a.identities.map((row) =>
        row[0] === name && row[1] === 'project' && row[2] === 'draft' ? identity(editedOwn) : row,
      ),
    );
    expect(JSON.stringify(edited.identities)).not.toBe(JSON.stringify(a.identities));
    expect(edited.cloneRevisions()).toEqual(editedListed);
    // The previously captured private entry remains the old exact snapshot;
    // no edit or later clone can mutate its tuples or its captured revision.
    expect(a.identities.filter((row) => row[0] === name)).toEqual([
      identity(personal),
      identity(draftA),
    ]);
    expect(a.cloneRevisions()).toEqual(listedA);
    expect(observeSkillInventoryForHealth(projectB).identities).toEqual(b.identities);
    expect(b.cloneRevisions()).toEqual(listedB);
  } finally {
    if (priorHome === undefined) delete process.env.KORYPHAIOS_SKILLS_HOME;
    else process.env.KORYPHAIOS_SKILLS_HOME = priorHome;
    invalidateSkillScanCache();
    rmSync(root, { recursive: true, force: true });
  }
});
