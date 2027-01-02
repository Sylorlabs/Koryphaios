import { afterEach, describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { setContext } from '../../context';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { localAuth } from '../../auth/local-auth';
import { errorHandler } from '../../middleware/error-handling';
import { providerRoutes } from './providers';
import { readModelCapability } from '../../providers/model-capability-catalog';
import { resetDeepgramCatalogForTests } from '../../providers/deepgram-model-catalog';

const realFetch = globalThis.fetch;
const app = new Elysia().onError(errorHandler).use(providerRoutes);
afterEach(() => {
  globalThis.fetch = realFetch;
  resetDeepgramCatalogForTests();
});

function request(provider: string, accountId?: string, authenticated = true) {
  const query = new URLSearchParams({
    provider,
    ...(accountId ? { accountId } : {}),
  });
  return new Request('http://localhost/api/providers/model-capabilities?' + query, {
    headers: authenticated
      ? {
          Authorization: buildLocalBearerToken(localAuth.createSession(['*'])),
        }
      : {},
  });
}

describe('registered authenticated model capabilities API', () => {
  test('anonymous cannot read metadata; dedicated presets are read only and do not disclose config', async () => {
    setContext({
      providers: {
        getConfigs: () => ({
          luma: {
            name: 'luma',
            apiKey: 'sensitive-placeholder',
            activeAccountId: 'a',
            disabled: false,
          },
        }),
        get: () => undefined,
      },
    } as never);
    globalThis.fetch = (async () => {
      throw new Error('unexpected network');
    }) as unknown as typeof fetch;
    expect((await app.handle(request('luma', undefined, false))).status).toBe(401);
    const response = await app.handle(request('luma', 'a'));
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain('sensitive-placeholder');
    expect(JSON.parse(text).data).toMatchObject({
      provider: 'luma',
      accountId: 'a',
      entitlement: 'unverified',
      evidence: 'adapter-contract',
      catalog: { state: 'contract' },
    });
    expect((await app.handle(request('luma', 'other'))).status).toBe(409);
  });

  test('shows raw image/video/text/unknown evidence separately from the chat model list', async () => {
    const config = {
      name: 'custom:lab',
      custom: true,
      kind: 'openai',
      baseUrl: 'https://synthetic.invalid/v1',
      disabled: false,
    };
    setContext({
      providers: {
        getConfigs: () => ({ 'custom:lab': config }),
        get: () => ({
          listModels: () => [],
          getModelCapabilityCatalog: () => ({
            state: 'fresh',
            models: [
              readModelCapability(
                {
                  output_modalities: ['image'],
                  endpoints: ['/v1/images/generations'],
                },
                'neutral',
              ),
              readModelCapability({}, 'unknown'),
            ],
          }),
        }),
      },
    } as never);
    const response = await app.handle(request('custom:lab'));
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data.catalog.models.map((row: { id: string }) => row.id)).toEqual([
      'neutral',
      'unknown',
    ]);
    expect(data.entitlement).toBe('unverified');
  });
});

describe('owner-authenticated explicit custom image declaration',()=>{
  test('exact owner revision/account, unknown H4 allowed, contrary metadata/refused routes blocked',async()=>{
    const config={name:'custom:synthetic',custom:true,kind:'openai',baseUrl:'https://synthetic.invalid/v1',apiKey:'FAKE_KEY',activeAccountId:'A',disabled:false};
    const rows=[
      readModelCapability({},'H4 image'),
      readModelCapability({output_modalities:['text'],input_modalities:['image']},'text-only'),
      readModelCapability({output_modalities:['image'],endpoints:['chat/completions']},'wrong-transport'),
    ];
    setContext({providers:{getConfigs:()=>({'custom:synthetic':config}),get:()=>({getModelCapabilityCatalog:()=>({state:'fresh',models:rows})})}} as never);
    globalThis.fetch=(async()=>{throw Error('no external request');}) as unknown as typeof fetch;
    function req(body?:unknown,auth: boolean | string[] = true){
      return new Request('http://localhost/api/providers/custom:synthetic/custom-image-models',{method:body===undefined?'GET':'PUT',headers:{...(auth?{Authorization:buildLocalBearerToken(localAuth.createSession(Array.isArray(auth) ? auth : ['*']))}:{}),'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
    }
    expect((await app.handle(req(undefined,false))).status).toBe(401);
    expect((await app.handle(req({expectedRevision:null,accountId:'A',models:['H4 image']},false))).status).toBe(401);
    // A valid signed, limited local session is not full-app settings authority.
    for (const permissions of [[],['agent:read'],['agent:read','agent:write']]) {
      expect((await app.handle(req(undefined,permissions))).status).toBe(403);
      expect((await app.handle(req({expectedRevision:null,accountId:'A',models:['H4 image']},permissions))).status).toBe(403);
    }
    const initial=await app.handle(req());expect(initial.status).toBe(200);
    const initialText=await initial.text();expect(initialText).not.toContain('FAKE_KEY');
    expect(JSON.parse(initialText).data).toEqual({revision:null,accountId:'A',models:[],supported:true});
    expect((await app.handle(req({expectedRevision:null,accountId:'B',models:['H4 image']}))).status).toBe(409);
    expect((await app.handle(req({expectedRevision:null,accountId:'A',models:['text-only']}))).status).toBe(422);
    expect((await app.handle(req({expectedRevision:null,accountId:'A',models:['wrong-transport']}))).status).toBe(422);
    const saved=await app.handle(req({expectedRevision:null,accountId:'A',models:['H4 image']}));
    expect(saved.status).toBe(200);const view=(await saved.json()).data;
    expect(view.models).toEqual(['H4 image']);expect(typeof view.revision).toBe('string');
    expect((await app.handle(req({expectedRevision:null,accountId:'A',models:[]}))).status).toBe(409);
    expect((await app.handle(req({expectedRevision:view.revision,accountId:'A',models:[]}))).status).toBe(200);
    expect((await (await app.handle(req())).json()).data.models).toEqual([]);
  });
});
