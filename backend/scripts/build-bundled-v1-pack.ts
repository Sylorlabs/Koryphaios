/** Authoring/source build only. Select exactly the canonical package files
 * used by the runtime loader and package contract. No root audit/evidence,
 * user skill home, project files, generated outputs or traversal. */
import {
  existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,
  renameSync,rmSync,writeFileSync,
} from 'node:fs';
import { basename,dirname,join,resolve } from 'node:path';
import type { BunPlugin } from 'bun';
import release from '../../skills-v1/release.json';
import { fingerprintV1SkillContract,loadV1SkillPackages } from '../src/kory/skill-packages';
import {
  BUNDLED_V1_MANIFEST_NAME,BUNDLED_V1_RESOURCE_ROOTS,MAX_BUNDLED_V1_FILES,
  MAX_BUNDLED_V1_FILE_BYTES,MAX_BUNDLED_V1_TOTAL_BYTES,MAX_BUNDLED_V1_MANIFEST_BYTES,
  bundledV1Sha256,canonicalBundledV1Root,makeBundledV1Manifest,manifestBytes,
  pinForManifest,readBundledV1File,validBundledV1Name,validBundledV1ResourcePath,
  verifyBundledV1Pack,type BundledV1Manifest,type BundledV1File,
} from '../src/kory/bundled-v1-pack';
import type { BundledV1PackPin } from '../src/kory/bundled-v1-pack-pin';

const SOURCE_ROOT=resolve(import.meta.dir,'../../skills-v1');
const GENERATED_ROOT=resolve(import.meta.dir,'../../desktop/src-tauri/embedded-skills-v1');
const STUB=resolve(import.meta.dir,'../src/kory/bundled-v1-pack-pin.ts');

export interface CapturedBundledV1Pack {
  root:string; manifest:BundledV1Manifest; text:string; pin:BundledV1PackPin;
  bytes:ReadonlyMap<string,Buffer>;
}

/** Preflight exactly the resource roots the loader would traverse, BEFORE
 * validation can follow a symlink in a package root or its resource root. */
function sourcePaths(root:string):string[] {
  const paths:string[]=[];
  const folded=new Set<string>();const ancestors=new Map<string,string>();let count=0,total=0;
  const file=(spelling:string)=>{
    if(!validBundledV1ResourcePath(spelling)||folded.has(spelling.toLowerCase()))throw Error('Invalid or case-colliding package file.');
    folded.add(spelling.toLowerCase());
    const parts=spelling.split('/');
    for(let index=1;index<parts.length;index++){
      const prefix=parts.slice(0,index).join('/'),key=prefix.toLowerCase(), prior=ancestors.get(key);
      if(prior!==undefined&&prior!==prefix)throw Error('Case-colliding package resource directories.');
      ancestors.set(key,prefix);
    }
    const stat=lstatSync(join(root,spelling));
    if(stat.isSymbolicLink()||!stat.isFile()||stat.nlink!==1||stat.size>MAX_BUNDLED_V1_FILE_BYTES)throw Error('Package resource is not a bounded regular file.');
    paths.push(spelling);total+=stat.size;
    if(paths.length>MAX_BUNDLED_V1_FILES||total>MAX_BUNDLED_V1_TOTAL_BYTES)throw Error('Package selection exceeds resource budget.');
  };
  const walk=(prefix:string,depth:number)=>{
    if(depth>7||++count>MAX_BUNDLED_V1_FILES*2)throw Error('Package resource tree exceeds its walk budget.');
    const path=join(root,prefix),stat=lstatSync(path);
    if(stat.isSymbolicLink()||!stat.isDirectory())throw Error('Package resource directory is not regular.');
    for(const name of readdirSync(path)){
      if(!/^[A-Za-z0-9._-]+$/.test(name)||name==='.'||name==='..')throw Error('Invalid package resource spelling.');
      const child=prefix+'/'+name,entry=lstatSync(join(root,child));
      if(entry.isSymbolicLink())throw Error('Package resource symlink is forbidden.');
      if(entry.isDirectory())walk(child,depth+1);else file(child);
    }
  };
  for(const name of readdirSync(root)){
    const entry=lstatSync(join(root,name));
    if(entry.isSymbolicLink())throw Error('Source package root contains a symlink.');
    if(!entry.isDirectory())continue; // root-level ledgers/manifests are never copied
    const directory=join(root,name);
    if(!existsSync(join(directory,'SKILL.md'))&&!existsSync(join(directory,'kory.json')))continue;
    if(!validBundledV1Name(name))throw Error('Invalid authored package name.');
    file(name+'/SKILL.md');file(name+'/kory.json');
    for(const resource of BUNDLED_V1_RESOURCE_ROOTS){
      const candidate=join(directory,resource);
      try{lstatSync(candidate);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}
      walk(name+'/'+resource,1);
    }
  }
  return paths.sort();
}
export function captureBundledV1Pack(sourceRoot=SOURCE_ROOT):CapturedBundledV1Pack {
  const root=canonicalBundledV1Root(resolve(sourceRoot));
  const names=sourcePaths(root);
  const catalog=loadV1SkillPackages(root);
  const all=[...catalog.packages,...catalog.runtimeControls];
  if(catalog.errors.length||all.length!==release.expectedPackageCount)throw Error('Authored V1 source package catalog is invalid or incomplete.');
  const packagePaths=all.flatMap(pkg=>['SKILL.md','kory.json',...pkg.supportingResources].map(file=>pkg.sidecar.name+'/'+file)).sort();
  if(JSON.stringify(packagePaths)!==JSON.stringify(names))throw Error('Authored contract resource selection differs from the loader.');
  const bytes=new Map<string,Buffer>(),files:BundledV1File[]=[];
  for(const path of names){
    const contents=readBundledV1File(root,path);
    bytes.set(path,contents);files.push({path,size:contents.length,sha256:bundledV1Sha256(contents)});
  }
  const packages=all.map(pkg=>{
    const prefix=pkg.sidecar.name+'/';
    const records=files.filter(file=>file.path.startsWith(prefix)).map(file=>[file.path.slice(prefix.length),file.size,file.sha256]);
    const contractHash=bundledV1Sha256(JSON.stringify(['kory-v1-package-contract@1',records]));
    if(contractHash!==fingerprintV1SkillContract(pkg)||
        bundledV1Sha256(pkg.sourceContent)!==bundledV1Sha256(bytes.get(prefix+'SKILL.md')!)){
      throw Error('Authored package changed during selected snapshot capture.');
    }
    return {name:pkg.sidecar.name,contractHash};
  }).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  const manifest=makeBundledV1Manifest(packages,files);
  const pin=pinForManifest(manifest);
  return {root,manifest,text:manifestBytes(manifest),pin,bytes};
}
export function assertBundledV1SourceUnchanged(captured:CapturedBundledV1Pack):void{
  const actual=sourcePaths(captured.root);
  if(JSON.stringify(actual)!==JSON.stringify(captured.manifest.files.map(file=>file.path)))throw Error('Authored package resource set drifted.');
  for(const file of captured.manifest.files){
    const current=readBundledV1File(captured.root,file.path,file.size);
    if(current.length!==file.size||bundledV1Sha256(current)!==file.sha256)throw Error('Authored package source drifted.');
  }
}

/** Generated Tauri resource tree only. Replace a prior validated generated
 * pack atomically; refuse unexpected existing content rather than deleting it. */
export function stageBundledV1Pack(captured:CapturedBundledV1Pack,target=GENERATED_ROOT):string {
  const parent=realpathSync(dirname(resolve(target)));
  const output=join(parent,'embedded-skills-v1');
  if(basename(resolve(target))!=='embedded-skills-v1')throw Error('Generated pack must use its reserved directory name.');
  assertBundledV1SourceUnchanged(captured);
  let previousPin:BundledV1PackPin|undefined;
  if(existsSync(output)){
    try{verifyBundledV1Pack(output,captured.pin);return output;}catch{}
    // An old generated pack may be updated; verify its own closed tree first.
    const previousRoot=canonicalBundledV1Root(output);
    const oldText=readBundledV1File(previousRoot,BUNDLED_V1_MANIFEST_NAME,MAX_BUNDLED_V1_MANIFEST_BYTES);
    const old=JSON.parse(oldText.toString('utf8')) as BundledV1Manifest;
    previousPin={schemaVersion:1,packId:old.packId,manifestSha256:bundledV1Sha256(oldText),expectedPackageCount:release.expectedPackageCount};
    verifyBundledV1Pack(previousRoot,previousPin);
  }else{
    try{lstatSync(output);throw Error('Unexpected generated resource link.');}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  }
  const scratch=mkdtempSync(join(parent,'.kory-bundled-skills-'));
  const stage=join(scratch,'next'),previous=join(scratch,'previous');mkdirSync(stage,{mode:0o755});
  let displaced=false,published=false,cleanup=true;
  try{
    for(const file of captured.manifest.files){
      const path=join(stage,file.path);
      mkdirSync(dirname(path),{recursive:true});
      const contents=captured.bytes.get(file.path);
      if(!contents||contents.length!==file.size||bundledV1Sha256(contents)!==file.sha256)throw Error('Captured package snapshot drifted.');
      writeFileSync(path,contents,{flag:'wx',mode:0o644});
    }
    writeFileSync(join(stage,BUNDLED_V1_MANIFEST_NAME),captured.text,{flag:'wx',mode:0o644});
    verifyBundledV1Pack(stage,captured.pin);
    assertBundledV1SourceUnchanged(captured);
    if(previousPin){
      verifyBundledV1Pack(output,previousPin);
      renameSync(output,previous);displaced=true;
    }else{
      try{lstatSync(output);throw Error('Generated resource destination appeared during preparation.');}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    }
    renameSync(stage,output);published=true;
    verifyBundledV1Pack(output,captured.pin);
    return output;
  }catch(error){
    try{
      if(published)renameSync(output,stage);
      if(displaced)renameSync(previous,output);
      if(displaced&&previousPin)verifyBundledV1Pack(output,previousPin);
    }catch(rollbackError){
      // Never remove the only remaining previously generated pack if an
      // unexpected filesystem error or concurrent writer prevented rollback.
      cleanup=false;
      throw new AggregateError([error,rollbackError],'Generated pack swap failed; retained its private staging directory for recovery.');
    }
    throw error;
  }finally{
    // Only this fresh generated staging directory; unexpected existing
    // output was refused before the swap and failed rollback retains backup.
    if(cleanup)rmSync(scratch,{recursive:true,force:true});
  }
}
export function bundledV1PackPinPlugin(captured:CapturedBundledV1Pack):BunPlugin{
  const literal=JSON.stringify(captured.pin);
  return {name:'bundled-v1-skill-pack-pin',setup(build){
    build.onLoad({filter:/bundled-v1-pack-pin\.ts$/},args=>{
      if(args.path!==STUB)return undefined;
      return {loader:'js',contents:'export const EMBEDDED_BUNDLED_V1_PACK = Object.freeze('+literal+');'};
    });
  }};
}
