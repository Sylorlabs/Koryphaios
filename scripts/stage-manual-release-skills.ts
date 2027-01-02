/** Manual installer assembly, not a user/profile migration tool. */
import { lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { captureBundledV1Pack, stageBundledV1Pack } from '../backend/scripts/build-bundled-v1-pack';
import { BUNDLED_V1_MANIFEST_NAME, verifyBundledV1Pack } from '../backend/src/kory/bundled-v1-pack';
import { verifyBundledSkillsBackendReceipt } from './bundled-skills-backend-receipt';
import release from '../package.json';

const FILES = {
  'bun-darwin-arm64': 'koryphaios-backend-aarch64-apple-darwin',
  'bun-darwin-x64': 'koryphaios-backend-x86_64-apple-darwin',
  'bun-windows-x64': 'koryphaios-backend-x86_64-pc-windows-msvc.exe',
} as const;
function assertAbsent(path: string) {
  try { lstatSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
  throw Error('Manual release staging must use a new namespace.');
}
function productionFrontendIdentity(path:string, version:string):string {
  const st=lstatSync(path);
  if(!st.isFile()||st.nlink!==1||st.size<1||st.size>4096) throw Error('Invalid frontend release identity file.');
  const v=JSON.parse(readFileSync(path,'utf8'));
  if(v.schemaVersion!==1||v.kind!=='koryphaios-frontend-bundle'||v.version!==version||v.version!==release.version||typeof v.bundleHash!=='string'||!/^[a-f0-9]{16}$/.test(v.bundleHash)) throw Error('Frontend identity does not describe this production release.');
  return v.bundleHash;
}
export function nsisFileLists(paths:readonly string[]):{install:string,uninstall:string} {
  // Only exact verified ASCII manifest paths; no recursive wildcard, untrusted text or shell command.
  const dirs=new Set<string>(['skills-v1']);
  const install:string[]=[], remove:string[]=[];
  for(const path of paths) {
    const parts=path.split('/');
    if(!parts.length||parts.some(p=>!p||p==='.'||p==='..'||p.endsWith('.')||/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(p)||!/^[A-Za-z0-9._-]+$/.test(p))) throw Error('Unexpected path in NSIS package generation.');
    const relative=['skills-v1',...parts].join('\\');
    const dir=relative.slice(0,relative.lastIndexOf('\\'));
    install.push('SetOutPath "$INSTDIR\\'+dir+'"','File "'+relative+'"');
    remove.push('Delete "$INSTDIR\\'+relative+'"');
    for(let i=0;i<parts.length;i++) dirs.add(['skills-v1',...parts.slice(0,i)].join('\\'));
  }
  // Only remove empty directories. Never recursively remove unrecognized files.
  const deep=[...dirs].sort((a,b)=>b.split('\\').length-a.split('\\').length||a.localeCompare(b));
  return {install:install.join('\n')+'\n',uninstall:[...remove,...deep.map(d=>'RMDir "$INSTDIR\\'+d+'"')].join('\n')+'\n'};
}
export async function stageManualReleaseSkills(args:readonly string[]) {
  if(args.length!==4) throw Error('Expected target, backend artifact, assembly resource directory, version.');
  const [target,raw,parent,version]=args as [string,string,string,string];
  if(!Object.hasOwn(FILES,target)||basename(raw)!==FILES[target as keyof typeof FILES]) throw Error('Backend filename and target disagree.');
  const resource=realpathSync(parent), source=resolve(raw), packaged=join(resource,'backend',basename(raw));
  const output=join(resource,'skills-v1'), frontend=join(resource,'frontend','kory-bundle.json');
  if(!lstatSync(parent).isDirectory()||!lstatSync(join(resource,'frontend')).isDirectory()||!lstatSync(join(resource,'backend')).isDirectory()) throw Error('Invalid assembly resource root.');
  assertAbsent(output);
  const pinSource=captureBundledV1Pack(); // fixed repo-owned authored tree, not HOME, settings or a caller-selected folder
  const bundleHash=productionFrontendIdentity(frontend,version);
  await verifyBundledSkillsBackendReceipt(source,false,pinSource.pin,{bunTarget:target,bundleHash},packaged);
  const work=mkdtempSync(join(resource,'.manual-skill-pack-'));
  const next=stageBundledV1Pack(pinSource,join(work,'embedded-skills-v1'));
  assertAbsent(output);
  renameSync(next,output); rmdirSync(work);
  const verified=verifyBundledV1Pack(output,pinSource.pin);
  if(target==='bun-windows-x64'){
    const lists=nsisFileLists([BUNDLED_V1_MANIFEST_NAME,...verified.manifest.files.map(x=>x.path)]);
    writeFileSync(join(resource,'skill-pack-install.nsh'),lists.install,{flag:'wx'});
    writeFileSync(join(resource,'skill-pack-uninstall.nsh'),lists.uninstall,{flag:'wx'});
  }
  console.log('Manual installer skill pack: '+JSON.stringify({packId:pinSource.pin.packId,manifestSha256:pinSource.pin.manifestSha256,packages:verified.manifest.packages.length,files:verified.manifest.files.length,bundleHash,target}));
}
if(import.meta.main) await stageManualReleaseSkills(process.argv.slice(2));
