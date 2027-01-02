/**
 * Future no-provider native compile fixture entry. Compile via the actual
 * embeddedBackendBuildConfig/compileEmbeddedBackend into an isolated binary.
 * Launch only in a dedicated, empty HOME + DATA_DIR + SKILLS_HOME and neutral
 * CWD, with the exact staged resource path. Never point at a user's skill home.
 * This exercises real compiled loader/seed/representation code, not Tauri
 * launch or a real provider. The built .app bundle needs a separate smoke.
 */
import { createHash } from 'node:crypto';
import { readFileSync,realpathSync } from 'node:fs';
import { resolve,relative,isAbsolute } from 'node:path';
import {
  BUNDLED_SKILL_DEFINITIONS,LEGACY_BUNDLED_SKILL_DEFINITIONS,V1_SKILL_PACKAGE_CATALOG,
  getBundledSkillContent,listSkills,packageBoundSkillRevisionHash,personalRoot,
  skillRepresentationPreview,
} from '../backend/src/kory/skills';
import { fingerprintV1SkillContract } from '../backend/src/kory/skill-packages';
import { EMBEDDED_BUNDLED_V1_PACK } from '../backend/src/kory/bundled-v1-pack-pin';
import { PROJECT_ROOT } from '../backend/src/runtime/paths';

const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
const requireTruth=(condition:unknown,message:string)=>{if(!condition)throw Error(message);};
const expected=JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as {
  fixtureRoot:string; packId:string; manifestSha256:string; verificationContractHash:string;
  verificationAuthoredBodyHash:string; editedContentHash?:string; expectedRevisionHash?:string;
  expectedNormalizedBodies?:Record<'full'|'compact'|'minimal',string>;
};
const safeRoot=realpathSync(expected.fixtureRoot);
function assertInside(path:string){
  const rel=relative(safeRoot,realpathSync(path));
  requireTruth(rel!==''&&!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('../')&&!rel.startsWith('..\\'),'Smoke path escaped fixture root');
}
assertInside(process.env.HOME!);assertInside(PROJECT_ROOT);assertInside(personalRoot());assertInside(process.cwd());
requireTruth(!!EMBEDDED_BUNDLED_V1_PACK,'Compiled resource pin missing');
requireTruth(EMBEDDED_BUNDLED_V1_PACK!.packId===expected.packId&&EMBEDDED_BUNDLED_V1_PACK!.manifestSha256===expected.manifestSha256,'Wrong compiled pack');
requireTruth(BUNDLED_SKILL_DEFINITIONS.length===186&&V1_SKILL_PACKAGE_CATALOG.packages.length===186,'Incomplete authored package catalog');
const name='verification';
const pkg=V1_SKILL_PACKAGE_CATALOG.packages.find(item=>item.sidecar.name===name)!;
const contract=fingerprintV1SkillContract(pkg);
requireTruth(contract===expected.verificationContractHash&&digest(pkg.instructions)===expected.verificationAuthoredBodyHash,'Wrong authored source/contract');
requireTruth(pkg.instructions!==LEGACY_BUNDLED_SKILL_DEFINITIONS.find(item=>item.name===name)?.instructions,'Legacy fallback selected');
const inventory=listSkills(PROJECT_ROOT);
const personal=inventory.filter(skill=>skill.source==='personal'&&skill.state==='active');
requireTruth(personal.length===186,'Seeded inventory count differs');
const selected=personal.find(item=>item.name===name)!;
requireTruth(!!selected&&selected.metadata.version===pkg.sidecar.version,'Wrong selected authored package version');
requireTruth(selected.hash===packageBoundSkillRevisionHash(selected.content,contract),'Wrong package-bound revision');
requireTruth(selected.content.includes('packageContractHash: '+contract),'Missing selected package provenance');
if(expected.editedContentHash)requireTruth(digest(selected.content)===expected.editedContentHash,'Edited local copy changed');
else {
  requireTruth(selected.content===getBundledSkillContent(name)&&selected.instructions===pkg.instructions,'Fresh installed body is not exact authored content');
  if(expected.expectedRevisionHash)requireTruth(selected.hash===expected.expectedRevisionHash,'Selected revision changed across relocation');
}
const preview=skillRepresentationPreview(selected,inventory);
const body=selected.instructions.replace(/^#\s+[^\n]+\n+/,'').trim();
const normalizedBodies={} as Record<'full'|'compact'|'minimal',string>;
for(const mode of ['full','compact','minimal'] as const){
  requireTruth(preview[mode].startsWith(body+'\n'),'Runtime '+mode+' omitted or changed authored instructions');
  requireTruth(preview[mode].includes('Package resources: '+pkg.directory+'.'),'Runtime '+mode+' points at wrong resource root');
  // Only the expected package locator varies across physical installations.
  normalizedBodies[mode]=digest(preview[mode].replace('Package resources: '+pkg.directory+'.','Package resources: <PACK>.'));
}
if(expected.expectedNormalizedBodies)for(const mode of ['full','compact','minimal'] as const)
  requireTruth(normalizedBodies[mode]===expected.expectedNormalizedBodies[mode],'Physical relocation changed '+mode+' exact runtime body');
console.log(JSON.stringify({
  packageCount:personal.length,packId:EMBEDDED_BUNDLED_V1_PACK!.packId,
  revisionHash:selected.hash,authoredBodyHash:digest(pkg.instructions),contractHash:contract,
  normalizedBodies,edited:!!expected.editedContentHash,
}));
