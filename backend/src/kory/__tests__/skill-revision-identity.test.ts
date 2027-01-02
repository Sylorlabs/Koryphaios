import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  fingerprintV1SkillContract,
  loadV1SkillPackages,
  validateV1SkillPackage,
} from '../skill-packages';
import { canonicalSkillContentForHash, packageBoundSkillRevisionHash } from '../skills';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'kory-revision-root-')));
const original = loadV1SkillPackages();
const roots = ['host-a', 'host-b'].map((name) => join(root, name));
const name = 'verification';
const digest = (s: string) => createHash('sha256').update(s).digest('hex');

beforeAll(() => {
  for (const host of roots) {
    mkdirSync(host);
    cpSync(original.root, join(host, 'skills-v1'), { recursive: true });
  }
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function seed(host: string, profile: string) {
  const home = join(host, profile);
  mkdirSync(home, { recursive: true });
  const source = resolve(import.meta.dir, '..', 'skills.ts');
  const code = `
    import { listSkills, getBundledSkillContent, resolveSkills } from ${JSON.stringify(source)};
    import { createTaskContract } from ${JSON.stringify(resolve(import.meta.dir, '..', 'prompts', 'index.ts'))};
    const all=listSkills(${JSON.stringify(host)}).filter(s=>s.source==='personal' && s.state==='active' && s.validation.valid);
    const content=getBundledSkillContent('verification');
    const selection=resolveSkills(${JSON.stringify(host)}, 'Verify the change',createTaskContract('Verify the change'),{pins:['verification']});
    console.log(JSON.stringify({revisions:Object.fromEntries(all.map(s=>[s.name,s.hash])),content,selection:selection.selected.find(s=>s.skill.name==='verification')?.promptText}));
  `;
  const proc = Bun.spawn([process.execPath, '--no-env-file', '-e', code], {
    cwd: host,
    env: { ...process.env, KORYPHAIOS_DATA_DIR: host, KORYPHAIOS_SKILLS_HOME: home },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [status, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (status !== 0) throw new Error(stderr + '\n' + stdout);
  return JSON.parse(stdout.trim().split('\n').at(-1)!);
}

function oldSeed(content: string, host: string): string {
  const raw =
    content
      .replace(/^    packageContractHash: [a-f0-9]{64}\n/m, '')
      .replace(/(^---\n[\s\S]*?\n---\n)/, '$1# verification\n\n')
      .trimEnd() +
    '\n\n## Kory package resources\n\nRoot: ' +
    JSON.stringify(join(host, 'skills-v1', name)) +
    '. Resolve links there; read selectively. The presence of scripts or other files does not grant execution authority.\n';
  // Historical seed fingerprint, not the new package-bound hash.
  const placeholder = raw.replace(/^\s*baseHash:\s*.+$/m, '    baseHash: __BASE_HASH__');
  return placeholder.replace('__BASE_HASH__', digest(placeholder));
}

describe('first-party skill revisions are independent of installation location', () => {
  test('all fresh active revisions and intact legacy upgrades match across distinct physical roots', async () => {
    const [a, b] = await Promise.all(roots.map((host) => seed(host, 'fresh')));
    expect(Object.keys(a.revisions)).toHaveLength(186);
    expect(a.revisions).toEqual(b.revisions);
    expect(a.content).toBe(b.content);
    expect(a.content).not.toContain(roots[0]);
    expect(a.content).not.toContain('## Kory package resources');
    expect(a.content).toContain('packageContractHash: ');
    expect(a.selection).toContain(join(roots[0]!, 'skills-v1', name));
    expect(a.selection).not.toContain(roots[1]);
    expect(b.selection).toContain(join(roots[1]!, 'skills-v1', name));
    expect(b.selection).not.toContain(roots[0]);
    const previousHashes: string[] = [];
    for (const host of roots) {
      const path = join(host, 'upgrade', name, 'SKILL.md');
      mkdirSync(join(host, 'upgrade', name), { recursive: true });
      const old = oldSeed(a.content, host);
      previousHashes.push(digest(canonicalSkillContentForHash(old)));
      writeFileSync(path, old);
    }
    expect(previousHashes[0]).not.toBe(previousHashes[1]);
    const [upA, upB] = await Promise.all(roots.map((host) => seed(host, 'upgrade')));
    expect(upA.revisions).toEqual(a.revisions);
    expect(upB.revisions).toEqual(a.revisions);
    expect(upA.selection).toBe(a.selection);
    expect(upB.selection).toBe(b.selection);
    expect(readFileSync(join(roots[0]!, 'upgrade', name, 'SKILL.md'), 'utf8')).toBe(a.content);
    // A user edit to the previous seed's body must not be mistaken for an untouched wrapper.
    const editedPath = join(roots[0]!, 'edited', name, 'SKILL.md');
    mkdirSync(join(roots[0]!, 'edited', name), { recursive: true });
    const edited = oldSeed(a.content, roots[0]!) + '\nUser-specific verification constraint.\n';
    writeFileSync(editedPath, edited);
    const local = await seed(roots[0]!, 'edited');
    expect(readFileSync(editedPath, 'utf8')).toBe(edited);
    expect(local.revisions[name]).not.toBe(a.revisions[name]);
  }, 60_000);

  test('authored instructions, routing and supporting resources independently invalidate identity', () => {
    const p = join(roots[0]!, 'skills-v1', name);
    const validated = () => validateV1SkillPackage(p).package!;
    const first = validated(),
      manifest = fingerprintV1SkillContract(first);
    const relocated = validateV1SkillPackage(join(roots[1]!, 'skills-v1', name)).package!;
    expect(fingerprintV1SkillContract(relocated)).toBe(manifest);
    const local = '---\nname: verification\ndepth: 0\n---\n# Authored contract\ndepth: 4\n';
    expect(packageBoundSkillRevisionHash(local, manifest)).not.toBe(
      packageBoundSkillRevisionHash(local.replace('depth: 4', 'depth: 5'), manifest),
    );
    const source = join(p, 'SKILL.md'),
      originalBody = readFileSync(source, 'utf8');
    writeFileSync(source, originalBody + '\nAdditional authored requirement.\n');
    expect(fingerprintV1SkillContract(validated())).not.toBe(manifest);
    writeFileSync(source, originalBody);
    const sidecar = join(p, 'kory.json'),
      meta = readFileSync(sidecar, 'utf8');
    const changed = JSON.parse(meta);
    changed.activation.push('verify synthetic additional condition');
    writeFileSync(sidecar, JSON.stringify(changed));
    const routingManifest = fingerprintV1SkillContract(validated());
    expect(routingManifest).not.toBe(manifest);
    expect(packageBoundSkillRevisionHash(local, routingManifest)).not.toBe(
      packageBoundSkillRevisionHash(local, manifest),
    );
    writeFileSync(sidecar, meta);
    const asset = join(
      p,
      first.supportingResources.find((x) => x.startsWith('references/'))!,
    );
    const originalAsset = readFileSync(asset, 'utf8');
    writeFileSync(asset, originalAsset + '\n<!-- changed supporting resource -->\n');
    const assetManifest = fingerprintV1SkillContract(validated());
    expect(assetManifest).not.toBe(manifest);
    expect(packageBoundSkillRevisionHash(local, assetManifest)).not.toBe(
      packageBoundSkillRevisionHash(local, manifest),
    );
    writeFileSync(asset, originalAsset);
    expect(fingerprintV1SkillContract(validated())).toBe(manifest);
  });
});
