import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { BundledV1PackPin } from './bundled-v1-pack-pin';

export const BUNDLED_V1_MANIFEST_NAME = 'kory-skill-pack.json';
export const MAX_BUNDLED_V1_FILES = 8_192;
export const MAX_BUNDLED_V1_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_BUNDLED_V1_TOTAL_BYTES = 32 * 1024 * 1024;
export const MAX_BUNDLED_V1_MANIFEST_BYTES = 2 * 1024 * 1024;
export const BUNDLED_V1_RESOURCE_ROOTS = new Set(['references', 'scripts', 'assets', 'evals']);
const ID = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const SHA = /^[a-f0-9]{64}$/;
const PART = /^[A-Za-z0-9._-]+$/;
const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

export interface BundledV1File { path: string; size: number; sha256: string }
export interface BundledV1Package { name: string; contractHash: string }
export interface BundledV1Manifest {
  schemaVersion: 1;
  packages: BundledV1Package[];
  files: BundledV1File[];
  packId: string;
}
export class BundledV1PackError extends Error {
  constructor(message: string) {
    super('Packaged authored skills unavailable: ' + message);
    this.name = 'BundledV1PackError';
  }
}
function fail(message:string):never { throw new BundledV1PackError(message); }
export const validBundledV1Name = (name: unknown): name is string => typeof name === 'string' && ID.test(name);
export function validBundledV1ResourcePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 512 || !value) return false;
  const parts = value.split('/');
  if (parts.length < 2 || parts.length > 8 || !ID.test(parts[0]!)) return false;
  if (parts.some(part => !PART.test(part) || part === '.' || part === '..')) return false;
  return parts.length === 2
    ? parts[1] === 'SKILL.md' || parts[1] === 'kory.json'
    : BUNDLED_V1_RESOURCE_ROOTS.has(parts[1]!);
}
export const bundledV1Sha256 = digest;

/** Canonicalize the selected platform root (system aliases such as macOS
 * /var are legitimate); never follow links below that boundary. */
export function canonicalBundledV1Root(path: string): string {
  if (!isAbsolute(path)) fail('resource root must be absolute.');
  try {
    const raw = lstatSync(path);
    if (raw.isSymbolicLink() || !raw.isDirectory()) fail('resource root is not a regular directory.');
    return realpathSync(path);
  } catch (error) {
    if (error instanceof BundledV1PackError) throw error;
    fail('resource root is missing or unreadable.');
  }
}
export function readBundledV1File(root: string, spelling: string, maxBytes = MAX_BUNDLED_V1_FILE_BYTES): Buffer {
  const parts = spelling.split('/');
  if (parts.some(part => !PART.test(part) || part === '.' || part === '..')) fail('invalid resource path.');
  let path = root;
  try {
    for (let i=0;i<parts.length;i++) {
      path=join(path,parts[i]!);
      const info=lstatSync(path), final=i===parts.length-1;
      if (info.isSymbolicLink() || (final ? !info.isFile() || info.nlink!==1 : !info.isDirectory())) {
        fail('resource path contains a link or nonregular entry.');
      }
      if (final && info.size>maxBytes) fail('resource exceeds its byte limit.');
    }
    const before=lstatSync(path);
    if(realpathSync(path)!==path || before.size>maxBytes || !before.isFile() || before.nlink!==1)fail('resource path changed.');
    const fd=openSync(path,constants.O_RDONLY | (constants.O_NOFOLLOW??0));
    try{
      const opened=fstatSync(fd);
      if(!opened.isFile()||opened.nlink!==1||opened.dev!==before.dev||opened.ino!==before.ino||opened.size!==before.size)fail('resource changed before reading.');
      const bounded=Buffer.alloc(opened.size+1);let n=0;
      while(n<bounded.length){const k=readSync(fd,bounded,n,bounded.length-n,null);if(!k)break;n+=k;}
      const after=fstatSync(fd),actual=lstatSync(path);
      if(n!==opened.size||after.size!==opened.size||after.ino!==opened.ino||after.mtimeMs!==opened.mtimeMs||after.nlink!==1||actual.dev!==opened.dev||actual.ino!==opened.ino||realpathSync(path)!==path)fail('resource changed while reading.');
      return bounded.subarray(0,n);
    }finally{closeSync(fd);}
  } catch(error) {
    if(error instanceof BundledV1PackError)throw error;
    fail('resource is missing or unreadable.');
  }
}
export function makeBundledV1Manifest(packages: BundledV1Package[], files: BundledV1File[]): BundledV1Manifest {
  const payload={schemaVersion:1 as const,packages,files};
  return {...payload,packId:digest(JSON.stringify(payload))};
}
export function manifestBytes(manifest: BundledV1Manifest): string { return JSON.stringify(manifest)+'\n'; }
export function pinForManifest(manifest: BundledV1Manifest): BundledV1PackPin {
  return {schemaVersion:1,packId:manifest.packId,manifestSha256:digest(manifestBytes(manifest)),expectedPackageCount:manifest.packages.length};
}
function exactKeys(value: object, keys: string[]): boolean {
  return Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k));
}
function verifyManifestShape(value: unknown, pin: BundledV1PackPin): BundledV1Manifest {
  if (!value || typeof value!=='object' || Array.isArray(value) ||
      !exactKeys(value,['schemaVersion','packages','files','packId'])) fail('manifest shape is invalid.');
  const m=value as BundledV1Manifest;
  if (m.schemaVersion!==1 || m.packId!==pin.packId || !SHA.test(m.packId) ||
      !Array.isArray(m.packages) || m.packages.length!==pin.expectedPackageCount ||
      !Array.isArray(m.files) || m.files.length>MAX_BUNDLED_V1_FILES || m.files.length<2*m.packages.length) {
    fail('manifest package count or identity differs.');
  }
  const names=new Set<string>(), paths=new Set<string>(), folded=new Set<string>();
  let previous='',total=0;
  for(const pkg of m.packages) {
    if (!pkg || typeof pkg!=='object' || !exactKeys(pkg,['name','contractHash']) ||
        !validBundledV1Name(pkg.name) || typeof pkg.contractHash!=='string' || !SHA.test(pkg.contractHash) ||
        pkg.name<=previous) fail('invalid or duplicate package identity.');
    names.add(pkg.name);previous=pkg.name;
  }
  previous='';
  for(const file of m.files) {
    if (!file || typeof file!=='object' || !exactKeys(file,['path','size','sha256']) ||
        !validBundledV1ResourcePath(file.path) || !names.has(file.path.split('/')[0]!) ||
        file.path<=previous || folded.has(file.path.toLowerCase()) ||
        !Number.isSafeInteger(file.size) || file.size<0 || file.size>MAX_BUNDLED_V1_FILE_BYTES ||
        typeof file.sha256!=='string' || !SHA.test(file.sha256)) fail('invalid or duplicate manifest resource.');
    total+=file.size;
    if(total>MAX_BUNDLED_V1_TOTAL_BYTES)fail('manifest resource total exceeds its limit.');
    paths.add(file.path);folded.add(file.path.toLowerCase());previous=file.path;
  }
  for(const pkg of m.packages){
    const prefix=pkg.name+'/';
    if(!paths.has(prefix+'SKILL.md')||!paths.has(prefix+'kory.json'))fail('package is incomplete.');
    const records=m.files.filter(file=>file.path.startsWith(prefix)).map(file=>[file.path.slice(prefix.length),file.size,file.sha256]);
    if(digest(JSON.stringify(['kory-v1-package-contract@1',records]))!==pkg.contractHash)fail('package contract identity differs.');
  }
  if(makeBundledV1Manifest(m.packages,m.files).packId!==m.packId)fail('manifest content identity differs.');
  return m;
}

/** Compare the actual tree to the compiled expected manifest, not an adjacent
 * self-declared checksum. Extra files or empty extra directories also refuse. */
export interface VerifiedBundledV1Pack { root:string; manifest:BundledV1Manifest; contents:ReadonlyMap<string,Buffer> }
export function verifyBundledV1Pack(path: string, pin: BundledV1PackPin): VerifiedBundledV1Pack {
  if(pin.schemaVersion!==1 || !SHA.test(pin.packId)||!SHA.test(pin.manifestSha256)||
      !Number.isSafeInteger(pin.expectedPackageCount)||pin.expectedPackageCount<1||pin.expectedPackageCount>512)fail('compiled pack identity is invalid.');
  const root=canonicalBundledV1Root(path);
  const bytes=readBundledV1File(root,BUNDLED_V1_MANIFEST_NAME,MAX_BUNDLED_V1_MANIFEST_BYTES);
  if(digest(bytes)!==pin.manifestSha256)fail('manifest is not the selected compiled snapshot.');
  let raw:unknown;
  try{raw=JSON.parse(bytes.toString('utf8'));}catch{fail('manifest is not valid JSON.');}
  const manifest=verifyManifestShape(raw,pin);
  const files=new Map(manifest.files.map(file=>[file.path,file]));
  const dirs=new Set<string>();
  for(const name of files.keys()){
    const parts=name.split('/');
    for(let i=1;i<parts.length;i++)dirs.add(parts.slice(0,i).join('/'));
  }
  const contents=new Map<string,Buffer>();
  const visitedFiles=new Set<string>(),visitedDirs=new Set<string>(),folded=new Set<string>();
  let actualCount=0;
  const walk=(directory:string,prefix='')=>{
    for(const name of readdirSync(directory)){
      const spelling=prefix?prefix+'/'+name:name;
      if(++actualCount>MAX_BUNDLED_V1_FILES*2 || spelling.length>512 || !PART.test(name) ||
        name==='.'||name==='..'||folded.has(spelling.toLowerCase()))fail('unexpected or overlapping packaged resource.');
      folded.add(spelling.toLowerCase());
      const file=join(directory,name),stat=lstatSync(file);
      if(stat.isSymbolicLink())fail('pack contains a symlink.');
      if(stat.isDirectory()){
        if(!dirs.has(spelling))fail('pack contains an extra directory.');
        visitedDirs.add(spelling);walk(file,spelling);
      }else if(stat.isFile()&&stat.nlink===1){
        if(spelling===BUNDLED_V1_MANIFEST_NAME)continue;
        const expected=files.get(spelling);
        if(!expected)fail('pack contains an extra file.');
        const bytes=readBundledV1File(root,spelling,expected.size);
        if(bytes.length!==expected.size||digest(bytes)!==expected.sha256)fail('pack resource differs from compiled snapshot.');
        contents.set(spelling,bytes);visitedFiles.add(spelling);
      }else fail('pack contains a nonregular or hardlinked entry.');
    }
  };
  try{walk(root);}catch(error){
    if(error instanceof BundledV1PackError)throw error;
    fail('pack tree is unreadable.');
  }
  if(visitedFiles.size!==files.size||visitedDirs.size!==dirs.size)fail('pack resource set is incomplete.');
  return {root,manifest,contents};
}

/** Tauri supplies an explicit resource location. A source checkout/data/CWD
 * fallback is never valid when the compiled binary carries an identity.
 * Linux's controlled runtime generation is the sole allowed data-dir path. */
export function packagedV1ResourceRoot(pin: BundledV1PackPin, raw: string|undefined, projectRoot: string): string {
  if(!raw?.trim())fail('trusted desktop resource location was not supplied.');
  const root=canonicalBundledV1Root(raw);
  let project:string;
  try{project=realpathSync(resolve(projectRoot));}catch{fail('data directory unavailable.');}
  const rel=relative(project!,root);
  const inside=rel===''||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('../')&&!rel.startsWith('..\\'));
  if(inside&&root!==join(project!,'runtime','bundled-skills-'+pin.packId))fail('writable project/CWD package substitution is not allowed.');
  return root;
}

// The real server dispatcher calls this before importing the DB/startup graph.
// The same in-process, append-free verified bytes feed the initial catalog.
// No source/PROJECT_ROOT module import, directory creation, or persistent writes.
let admittedPack:VerifiedBundledV1Pack|undefined;
export function hasAdmittedBundledV1Pack():boolean{return admittedPack!==undefined;}
export function preflightBundledV1Pack(pin:BundledV1PackPin|null,env:NodeJS.ProcessEnv=process.env):void{
  if(!pin){if(env.KORYPHAIOS_BUNDLED_SKILLS_ROOT!==undefined)fail('desktop resource location requires a compiled pack identity.');return;}
  const data=env.KORYPHAIOS_DATA_DIR;
  if(!data||!isAbsolute(data))fail('trusted desktop data directory was not supplied.');
  const dataRoot=canonicalBundledV1Root(data);
  const owner=process.getuid?.();
  if(owner!==undefined&&lstatSync(dataRoot).uid!==owner)fail('desktop data root belongs to another owner.');
  const root=packagedV1ResourceRoot(pin,env.KORYPHAIOS_BUNDLED_SKILLS_ROOT,dataRoot);
  if(admittedPack){if(admittedPack.root!==root||admittedPack.manifest.packId!==pin.packId)fail('pack selection changed after preflight.');return;}
  admittedPack=verifyBundledV1Pack(root,pin);
}
export function admittedBundledV1Pack(pin:BundledV1PackPin,env:NodeJS.ProcessEnv=process.env):VerifiedBundledV1Pack{
  preflightBundledV1Pack(pin,env);
  return admittedPack!;
}
