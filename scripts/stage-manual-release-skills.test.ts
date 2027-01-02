import { afterAll, expect, test } from 'bun:test';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nsisFileLists } from './stage-manual-release-skills';
import { verifyBundledSkillsBackendReceipt, writeBundledSkillsBackendReceipt } from './bundled-skills-backend-receipt';

const root=mkdtempSync(join(tmpdir(),'kory-manual-skill-pack-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
test('shortcut creation is back at the install root after the generated nested skill paths',()=>{
  const src=readFileSync(join(import.meta.dir,'assemble-windows-installer.sh'),'utf8');
  const lines=src.split(/\r?\n/).map(s=>s.trim());
  const i=lines.indexOf('!include "skill-pack-install.nsh"');
  expect(i).toBeGreaterThan(0);
  expect(lines[i+1]).toBe('SetOutPath "\\$INSTDIR"');
  const shortcuts=lines.findIndex(x=>x.startsWith('CreateShortcut '));
  expect(shortcuts).toBeGreaterThan(i+1);
  expect(lines.slice(i+2,shortcuts).some(x=>x.startsWith('SetOutPath '))).toBe(false);
  expect(src).toContain('bun-windows-x64 "$BACKEND_BIN" "$APP_STAGING" "$VERSION"');
  const mac=readFileSync(join(import.meta.dir,'assemble-macos-bundle.sh'),'utf8');
  expect(mac).toContain('aarch64) BUN_RELEASE_TARGET=bun-darwin-arm64');
  expect(mac).toContain('x86_64) BUN_RELEASE_TARGET=bun-darwin-x64');
});
test('literal file list includes exact extensionless/dot files without recursive removal',()=>{
  const l=nsisFileLists(['kory-skill-pack.json','design/assets/.sample','agent/scripts/check']);
  expect(l.install).toContain('File "skills-v1\\design\\assets\\.sample"');
  expect(l.install).toContain('File "skills-v1\\agent\\scripts\\check"');
  expect(l.uninstall).not.toContain('/r');
  expect(l.uninstall.trimEnd().endsWith('RMDir "$INSTDIR\\skills-v1"')).toBe(true);
  for(const p of ['a/assets/..','a/assets/NUL.txt','a/assets/a.','a/assets/a$var']) expect(()=>nsisFileLists([p])).toThrow();
});
test('verify the bytes actually staged, not only the adjacent build artifact',async()=>{
  const src=join(root,'compiled'), payload=join(root,'copied');
  const pin={schemaVersion:1 as const,packId:'a'.repeat(64),manifestSha256:'b'.repeat(64),expectedPackageCount:186};
  const identity={bunTarget:'bun-windows-x64',bundleHash:'a'.repeat(16)};
  writeFileSync(src,'fixture executable'); copyFileSync(src,payload);
  await writeBundledSkillsBackendReceipt(src,src,false,pin,identity);
  await verifyBundledSkillsBackendReceipt(src,false,pin,identity,payload);
  writeFileSync(payload,'different executable');
  await expect(verifyBundledSkillsBackendReceipt(src,false,pin,identity,payload)).rejects.toThrow('differs');
});
