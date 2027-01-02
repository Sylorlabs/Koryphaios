import { createHash } from 'node:crypto';
import { createReadStream,lstatSync,readFileSync,writeFileSync,renameSync,unlinkSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import type { BundledV1PackPin } from '../backend/src/kory/bundled-v1-pack-pin';
const MAX_BACKEND_BYTES=512*1024*1024;
const SHA=/^[a-f0-9]{64}$/;
export const bundledSkillsBackendReceiptPath=(raw:string)=>raw+'.skill-pack-pin.json';
export async function backendPayloadDigest(path:string,compressed=false):Promise<{sha256:string,size:number}>{
  const info=lstatSync(path);
  if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.size<1||info.size>MAX_BACKEND_BYTES)throw Error('Prebuilt backend is not a bounded regular payload.');
  const input=createReadStream(path),stream=compressed?input.pipe(createGunzip()):input;
  // Ensure a raw source error also reaches the decompressor iterator.
  if(compressed)input.on('error',error=>stream.destroy(error));
  const hash=createHash('sha256');let size=0;
  try{for await(const chunk of stream){size+=chunk.length;if(size>MAX_BACKEND_BYTES)throw Error('Prebuilt backend exceeds size limit.');hash.update(chunk);}}
  finally{stream.destroy();input.destroy();}
  if(!size)throw Error('Empty prebuilt backend.');
  return {sha256:hash.digest('hex'),size};
}
export interface BackendCompileIdentity {bunTarget:string;bundleHash:string|null}
export async function writeBundledSkillsBackendReceipt(rawBase:string,payload:string,compressed:boolean,pin:BundledV1PackPin,identity:BackendCompileIdentity):Promise<void>{
  const digest=await backendPayloadDigest(payload,compressed);
  const path=bundledSkillsBackendReceiptPath(rawBase),temp=path+'.'+process.pid+'.new';
  try{writeFileSync(temp,JSON.stringify({schemaVersion:2,pin,compile:identity,rawBackend:digest})+'\n',{flag:'wx',mode:0o644});renameSync(temp,path);}
  finally{try{unlinkSync(temp);}catch{}}
}
export async function verifyBundledSkillsBackendReceipt(rawBase:string,compressed:boolean,pin:BundledV1PackPin,identity:BackendCompileIdentity,installedBase=rawBase):Promise<void>{
  const path=bundledSkillsBackendReceiptPath(rawBase);
  const info=lstatSync(path);
  if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.size>4096)throw Error('Missing verified fresh packaged backend receipt.');
  const receipt=JSON.parse(readFileSync(path,'utf8'));
  if(receipt.schemaVersion!==2||receipt.compile?.bunTarget!==identity.bunTarget||receipt.compile?.bundleHash!==identity.bundleHash||receipt.pin?.schemaVersion!==pin.schemaVersion||receipt.pin?.packId!==pin.packId||receipt.pin?.manifestSha256!==pin.manifestSha256||receipt.pin?.expectedPackageCount!==pin.expectedPackageCount||!SHA.test(receipt.rawBackend?.sha256)||!Number.isSafeInteger(receipt.rawBackend?.size))throw Error('Prebuilt backend does not identify the selected authored skill pack.');
  const digest=await backendPayloadDigest(compressed?installedBase+'.gz':installedBase,compressed);
  if(digest.sha256!==receipt.rawBackend.sha256||digest.size!==receipt.rawBackend.size)throw Error('Prebuilt backend differs from its fresh compile receipt.');
}
