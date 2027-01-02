import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fingerprintV1SkillContract } from '../skill-packages';
import {
  V1_SKILL_PACKAGE_CATALOG,
  getBundledSkillContent,
  packageBoundSkillRevisionHash,
  readCurrentAuthoredV1AuditRevisions,
  validateSkillContent,
} from '../skills';

test('official audit requires the exact existing authored personal revision, without seeding', () => {
  const root = mkdtempSync(join(tmpdir(), 'kory-authored-audit-receipt-'));
  const previous = process.env.KORYPHAIOS_SKILLS_HOME;
  const home = join(root, 'personal');
  const name = 'verification';
  const projectDir = join(root, 'project', '.koryphaios', 'skills', name);
  const projectPath = join(projectDir, 'SKILL.md');
  const personalDir = join(home, name);
  const personalPath = join(personalDir, 'SKILL.md');
  const nativeMetadata = join(personalDir, 'SKILL.kory.json');
  try {
    mkdirSync(home);
    mkdirSync(projectDir, { recursive: true });
    process.env.KORYPHAIOS_SKILLS_HOME = home;
    const skillPackage = V1_SKILL_PACKAGE_CATALOG.packages.find(
      (item) => item.sidecar.name === name,
    )!;
    const bundled = getBundledSkillContent(name)!;
    const packageHash = fingerprintV1SkillContract(skillPackage);
    const hash = packageBoundSkillRevisionHash(bundled, packageHash);
    const receipt = { name, hash };
    const read = () => readCurrentAuthoredV1AuditRevisions([skillPackage]).get(name);

    // A valid same-name project copy is insufficient, even if byte-identical.
    // The census never seeds a missing personal library or reads project skills.
    expect(validateSkillContent(bundled).valid).toBe(true);
    writeFileSync(projectPath, bundled);
    expect(read()).toBeUndefined();
    expect(readdirSync(home)).toEqual([]);

    mkdirSync(personalDir);
    writeFileSync(personalPath, bundled);
    const localEdit = bundled + '\nSynthetic ordinary verification constraint.\n';
    expect(validateSkillContent(localEdit).valid).toBe(true);
    writeFileSync(projectPath, localEdit);
    expect(read()).toEqual(receipt);
    expect(readFileSync(projectPath, 'utf8')).toBe(localEdit);

    // An edited personal copy does not certify the official package. Do not
    // substitute the valid exact project copy or rewrite either document.
    writeFileSync(personalPath, localEdit);
    writeFileSync(projectPath, bundled);
    expect(read()).toBeUndefined();
    expect(readFileSync(personalPath, 'utf8')).toBe(localEdit);
    expect(readFileSync(projectPath, 'utf8')).toBe(bundled);

    // Any active sidecar has precedence over the old Markdown revision.
    // Even invalid v2 metadata is not permission to use that stale copy.
    writeFileSync(personalPath, bundled);
    writeFileSync(nativeMetadata, '{}');
    expect(read()).toBeUndefined();
    expect(readFileSync(nativeMetadata, 'utf8')).toBe('{}');
    expect(readFileSync(personalPath, 'utf8')).toBe(bundled);
    rmSync(nativeMetadata);
    expect(read()).toEqual(receipt);

    // An incompatible package resource set cannot inherit the current
    // package hash, even with the exact installed personal text.
    expect(skillPackage.supportingResources.length).toBeGreaterThan(0);
    const incomplete = { ...skillPackage, supportingResources: [] };
    expect(fingerprintV1SkillContract(incomplete)).not.toBe(packageHash);
    expect(readCurrentAuthoredV1AuditRevisions([incomplete]).get(name)).toBeUndefined();
    expect(
      readCurrentAuthoredV1AuditRevisions([skillPackage, skillPackage]).get(name),
    ).toBeUndefined();
    expect(read()).toEqual(receipt);
    expect(readFileSync(personalPath, 'utf8')).toBe(bundled);
    expect(readdirSync(home)).toEqual([name]);
  } finally {
    if (previous === undefined) delete process.env.KORYPHAIOS_SKILLS_HOME;
    else process.env.KORYPHAIOS_SKILLS_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
