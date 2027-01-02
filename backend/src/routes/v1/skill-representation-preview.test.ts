import { test, expect, afterAll } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'kory-reader-fixture-'));
const a=join(tmp,'project-A'), b=join(tmp,'project-B'), home=join(tmp,'isolated-personal-skills');
for(const dir of [a,b,home])mkdirSync(dir);
process.env.KORYPHAIOS_SKILLS_HOME=home;
const { Elysia } = await import('elysia');
const { buildLocalBearerToken } = await import('../../auth/local-route-auth');
const { localAuth } = await import('../../auth/local-auth');
const { errorHandler } = await import('../../middleware/error-handling');
const { agentSettingsRoutes } = await import('./agent-settings');
const { listSkills,resolveSkills } = await import('../../kory/skills');
const { createTaskContract } = await import('../../kory/prompts');
const app=new Elysia().onError(errorHandler).use(agentSettingsRoutes);
const owner=localAuth.createSession(['*']),limited=localAuth.createSession(['mcp:fixture']);
const token=buildLocalBearerToken(owner);

function request(project:string|undefined,path:string,method='GET',body?:unknown,auth=token,session:string|null=''){
  const headers=new Headers({authorization:auth,'content-type':'application/json'});
  if(project!==undefined)headers.set('x-koryphaios-project',project);
  if(session!==null)headers.set('x-koryphaios-session',session);
  return app.handle(new Request('http://localhost/api/agent/skills'+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)}));
}
const name='fixture-runtime-reader';
const authored='## Authored operating detail\n\n'+'Check the concrete fixture before recording evidence. Preserve all meaningful whitespace.\n\n'.repeat(110);
const core='Maintain the exact outcome and do not invent a passed behavioral gate. '.repeat(75).trim();
const create=(project:string,body:string)=>request(project,'','POST',{
  source:'project',name,description:'Review synthetic runtime reader instruction bodies for exact scope and serialization.',
  instructions:core,domains:['verification'],activation:['runtime reader fixture'],
  shouldTrigger:['check the runtime reader fixture','verify runtime reader fixture'],
  shouldNotTrigger:['write a marketing line','choose a color'],
  evidence:['Receipt one proves scoped reading.','Receipt two proves exact source.','Receipt three proves runtime compactness.','Receipt four proves ordering.'],
  document:{kind:'markdown',extension:'md',renderer:'markdown',mediaType:'text/markdown'},
  sourceContent:body,coreInstructions:core,
});
function pathFor(skill:{name:string;source:string;state:string;hash:string}){
  return '/'+skill.name+'/representations?'+new URLSearchParams({source:skill.source,state:skill.state,hash:skill.hash});
}
afterAll(()=>{
  localAuth.revokeSession(owner.sessionId);localAuth.revokeSession(limited.sessionId);
  delete process.env.KORYPHAIOS_SKILLS_HOME;rmSync(tmp,{recursive:true,force:true});
});

test('authentic local representation route matches full/compact/minimal runtime bytes and does not activate',async()=>{
  const ra=await create(a,authored), rb=await create(b,authored+'Project B only.');
  expect(ra.status).toBe(200);expect(rb.status).toBe(200);
  const revision=(await ra.json()).data, foreign=(await rb.json()).data;
  expect(revision.storageVersion).toBe(2);expect(revision.state).toBe('draft');
  const response=await request(a,pathFor(revision));expect(response.status).toBe(200);
  const preview=(await response.json()).data;
  expect(preview).toMatchObject({revisionHash:revision.hash,name,source:'project',state:'draft'});
  expect(preview.full).toContain(authored);expect(preview.full).toContain(core);
  expect(preview.compact).toContain(core);expect(preview.minimal).toContain(core);
  expect(preview.compact).not.toContain(authored);expect(preview.minimal).not.toContain('Receipt four');
  expect(preview.compact).toContain('Receipt four');

  // Runtime resolver with the exact stored synthetic revision, made active
  // only in the in-memory test inventory. No activation API/disk mutation.
  const stored=listSkills(a).find(s=>s.name===name&&s.hash===revision.hash)!;
  const runtimeRevision={...stored,state:'active' as const};
  const prompt='Check the runtime reader fixture';
  const resolve=(budget:number)=>resolveSkills(a,prompt,createTaskContract(prompt),
    {pins:[name],skillRevisions:[runtimeRevision],contextBudget:budget});
  const full=resolve(40_000);
  const compact=resolve(full.totalContextCost-Math.floor((preview.full.length-preview.compact.length)/2));
  const minimal=resolve(1);
  for(const [mode,result] of [['full',full],['compact',compact],['minimal',minimal]] as const){
    const selected=result.selected.find(s=>s.skill.name===name)!;
    expect(selected.representation).toBe(mode);
    const header='### '+name+' v'+stored.metadata.version+' (project; '+mode+')';
    const actual=[header,mode==='minimal'?'':'Reason: '+selected.reason,preview[mode]].filter(Boolean).join('\n');
    expect(selected.promptText).toBe(actual);
  }
  expect((await request(b,pathFor(revision))).status).toBe(409);
  expect((await request(a,pathFor(foreign))).status).toBe(409);
  expect((await request(undefined,pathFor(revision))).status).toBe(400);
  expect((await request(a,pathFor(revision),'GET',undefined,token,null)).status).toBe(400);
  expect((await request(a,pathFor(revision),'GET',undefined,token,'other-chat')).status).toBe(400);
  expect((await request(a,pathFor(revision),'GET',undefined,'invalid')).status).toBe(401);
  expect((await request(a,pathFor(revision),'GET',undefined,buildLocalBearerToken(limited))).status).toBe(403);
  expect((await request(a,pathFor({...revision,state:'active'}))).status).toBe(404);

  const updated=await request(a,'/'+name+'/draft','PUT',{
    source:'project',document:revision.document,sourceContent:'## New saved body\n\n'+authored,
    coreInstructions:core,expectedHash:revision.hash,
  });
  expect(updated.status).toBe(200);
  const next=(await updated.json()).data;
  expect((await request(a,pathFor(revision))).status).toBe(409);
  const newer=(await (await request(a,pathFor(next))).json()).data;
  expect(newer.full).toContain('## New saved body');
  expect(newer.revisionHash).toBe(next.hash);
  expect(listSkills(a).filter(s=>s.name===name).map(s=>[s.hash,s.state])).toEqual([[next.hash,'draft']]);
  expect(listSkills(b).find(s=>s.name===name)?.hash).toBe(foreign.hash);
});
