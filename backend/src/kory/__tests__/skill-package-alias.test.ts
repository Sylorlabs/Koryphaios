import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import {
  loadV1SkillPackages,
  resolveSkillsPackageRoot,
  type V1SkillPackageCatalog,
} from '../skill-packages';

const digest = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

function packageBytes(catalog: V1SkillPackageCatalog): string[] {
  return catalog.packages.map((skillPackage) => {
    const files = [
      skillPackage.sourcePath,
      skillPackage.sidecarPath,
      ...skillPackage.supportingResources.map((resource) => join(skillPackage.directory, resource)),
    ].sort();
    return files
      .map(
        (path) =>
          `${relative(skillPackage.directory, path)}\0${readFileSync(path).toString('base64')}`,
      )
      .join('\0');
  });
}

function packageFingerprints(catalog: V1SkillPackageCatalog): string[] {
  return packageBytes(catalog).map(digest);
}

describe('Skills package-root terminology aliases', () => {
  test('loads canonical skills-v1 and its bare-name alias through the same bytes', () => {
    const canonical = loadV1SkillPackages('skills-v1');
    const skills = loadV1SkillPackages('skills');
    const skillsV1 = loadV1SkillPackages('skills-v1');

    expect(canonical.errors).toEqual([]);
    expect(skills.errors).toEqual([]);
    expect(skillsV1.errors).toEqual([]);
    expect(canonical.packages).toHaveLength(186);
    expect(skills.packages).toHaveLength(186);
    expect(skillsV1.packages).toHaveLength(186);
    expect(resolveSkillsPackageRoot('skills')).toBe(canonical.root);
    expect(resolveSkillsPackageRoot('skills-v1')).toBe(canonical.root);

    expect(packageBytes(skills)).toEqual(packageBytes(canonical));
    expect(packageBytes(skillsV1)).toEqual(packageBytes(canonical));
    expect(packageFingerprints(skills)).toEqual(packageFingerprints(canonical));
    expect(packageFingerprints(skillsV1)).toEqual(packageFingerprints(canonical));
  });

  test('does not treat inherited names as aliases or hijack custom roots', () => {
    for (const customRoot of ['__proto__', 'constructor', 'toString', 'custom-skills']) {
      expect(resolveSkillsPackageRoot(customRoot)).toBe(resolve(customRoot));
    }

    const absoluteCustomRoot = resolve('custom-skills');
    expect(resolveSkillsPackageRoot(absoluteCustomRoot)).toBe(absoluteCustomRoot);
  });
});
