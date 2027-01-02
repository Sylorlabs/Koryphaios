import { afterAll, describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BUNDLED_V1_MANIFEST_NAME,bundledV1Sha256,makeBundledV1Manifest,manifestBytes,
  pinForManifest,packagedV1ResourceRoot,verifyBundledV1Pack,
  validBundledV1ResourcePath,type BundledV1File,
} from '../bundled-v1-pack';
import { captureBundledV1Pack,stageBundledV1Pack,assertBundledV1SourceUnchanged } from '../../../scripts/build-bundled-v1-pack';
import { loadV1SkillPackages } from '../skill-packages';

const tmp=realpathSync(mkdtempSync(join(tmpdir(),'kory-bundled-v1-pack-')));
afterAll(()=>rmSync(tmp,{recursive:true,force:true}));
let serial=0;
function synthetic(){
  const root=join(tmp,'pack-'+(++serial));mkdirSync(root);
  const entries=[['fixture/SKILL.md','authored'],['fixture/kory.json','sidecar'],['fixture/references/source.md','reference']].sort(([a],[b])=>a<b?-1:a>b?1:0);
  const files:BundledV1File[]=entries.map(([path,text])=>({path,size:Buffer.byteLength(text),sha256:bundledV1Sha256(text)}));
  const contractHash=bundledV1Sha256(JSON.stringify(['kory-v1-package-contract@1',files.map(file=>[file.path.slice('fixture/'.length),file.size,file.sha256])]));
  const manifest=makeBundledV1Manifest([{name:'fixture',contractHash}],files);
  const pin=pinForManifest(manifest);
  mkdirSync(join(root,'fixture','references'),{recursive:true});
  for(const [path,text] of entries)writeFileSync(join(root,path),text);
  writeFileSync(join(root,BUNDLED_V1_MANIFEST_NAME),manifestBytes(manifest));
  return {root,manifest,pin};
}
describe('bundled authored pack trust boundary',()=>{
  test('explicit packaged location cannot substitute writable project/CWD or use missing env',()=>{
    const {root,pin}=synthetic(),data=join(tmp,'data');mkdirSync(data);
    expect(packagedV1ResourceRoot(pin,root,data)).toBe(root);
    expect(()=>packagedV1ResourceRoot(pin,undefined,data)).toThrow('trusted desktop resource location');
    expect(()=>packagedV1ResourceRoot(pin,'relative/path',data)).toThrow('absolute');
    const shadow=join(data,'skills-v1');mkdirSync(shadow);
    expect(()=>packagedV1ResourceRoot(pin,shadow,data)).toThrow('writable project/CWD');
    const cache=join(data,'runtime','bundled-skills-'+pin.packId);mkdirSync(cache,{recursive:true});
    expect(packagedV1ResourceRoot(pin,cache,data)).toBe(cache);
  });
  test('missing, corrupted same length, incomplete, extra file and extra directory refuse',()=>{
    for(const mutation of [
      (r:string)=>rmSync(join(r,BUNDLED_V1_MANIFEST_NAME)),
      (r:string)=>writeFileSync(join(r,'fixture','SKILL.md'),'LEGACY!!'),
      (r:string)=>rmSync(join(r,'fixture','references','source.md')),
      (r:string)=>writeFileSync(join(r,'fixture','extra.txt'),'unexpected'),
      (r:string)=>mkdirSync(join(r,'fixture','references','empty')),
    ]){
      const {root,pin}=synthetic();expect(verifyBundledV1Pack(root,pin).manifest.packages).toHaveLength(1);
      mutation(root);expect(()=>verifyBundledV1Pack(root,pin)).toThrow('Packaged authored skills unavailable');
    }
  });
  test('forged adjacent manifest cannot replace embedded resource identity',()=>{
    const {root,manifest,pin}=synthetic();
    const files=manifest.files.map(file=>file.path==='fixture/SKILL.md'?{...file,sha256:bundledV1Sha256('LEGACY!!')}:file);
    const forged=makeBundledV1Manifest(manifest.packages,files);
    writeFileSync(join(root,'fixture','SKILL.md'),'LEGACY!!');
    writeFileSync(join(root,BUNDLED_V1_MANIFEST_NAME),manifestBytes(forged));
    expect(()=>verifyBundledV1Pack(root,pin)).toThrow('selected compiled snapshot');
  });
  test('invalid resource paths and case collisions refuse, symlink and hardlink never read',()=>{
    for(const path of ['../escape','fixture/../SKILL.md','fixture\\SKILL.md','fixture/extra.txt','fixture/evals/../../x','C:/fixture/SKILL.md','fixture/references/./a'])
      expect(validBundledV1ResourcePath(path)).toBe(false);
    const aliased=synthetic();
    writeFileSync(join(aliased.root,'fixture','references','Source.md'),'different case'); // case-insensitive hosts may overwrite original
    expect(()=>verifyBundledV1Pack(aliased.root,aliased.pin)).toThrow();
    if(process.platform!=='win32'){
      const linked=synthetic();const original=join(linked.root,'fixture','references','source.md');
      const external=join(tmp,'synthetic-external-resource');copyFileSync(original,external);rmSync(original);symlinkSync(external,original);
      expect(()=>verifyBundledV1Pack(linked.root,linked.pin)).toThrow();
      const hard=synthetic();linkSync(join(hard.root,'fixture','SKILL.md'),join(tmp,'fixture-hardlink'));
      expect(()=>verifyBundledV1Pack(hard.root,hard.pin)).toThrow();
      const rootLink=join(tmp,'fixture-pack-link');symlinkSync(hard.root,rootLink);
      expect(()=>verifyBundledV1Pack(rootLink,hard.pin)).toThrow();
    }
  });
  test('development intentionally retains explicit empty catalog behavior',()=>{
    const absent=join(tmp,'intentional-legacy-absent');
    expect(loadV1SkillPackages(absent)).toEqual({root:absent,packages:[],runtimeControls:[],errors:[],warnings:[]});
  });
  test('real selected authored source stages only exact runtime contract, all 186',()=>{
    const captured=captureBundledV1Pack();
    expect(captured.manifest.packages).toHaveLength(186);
    expect(captured.manifest.files.every(file=>validBundledV1ResourcePath(file.path))).toBe(true);
    expect(captured.manifest.files.some(file=>file.path.includes('audit-ledger.json')||file.path.includes('prose-debt.json'))).toBe(false);
    const target=join(tmp,'embedded-skills-v1');
    const output=stageBundledV1Pack(captured,target);
    expect(verifyBundledV1Pack(output,captured.pin).manifest).toEqual(captured.manifest);
    expect(stageBundledV1Pack(captured,target)).toBe(output);
    assertBundledV1SourceUnchanged(captured);
    const actual=loadV1SkillPackages(output);
    expect(actual.errors).toEqual([]);
    expect(actual.packages.length+actual.runtimeControls.length).toBe(186);
    const verification=actual.packages.find(pkg=>pkg.sidecar.name==='verification')!;
    expect(verification.sidecar.version).not.toBe('3.0.0');
    expect(readFileSync(join(output,'verification','SKILL.md'))).toEqual(captured.bytes.get('verification/SKILL.md'));
  });
});
