// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('$lib/api.svelte', () => ({ apiFetch }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/stores/toast.svelte', () => ({
  toastStore: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));
import ImageSettings from './ImageSettings.svelte';

beforeEach(()=>{ apiFetch.mockReset(); });

describe('Image Studio catalog evidence', () => {
  it('does not invent size, quality or codec controls for raw output metadata without option values', async () => {
    apiFetch.mockImplementation(async (url: string) => {
      if (url === '/api/images/providers')
        return Response.json({
          ok: true,
          data: [
            {
              id: 'custom:lab',
              label: 'Lab',
              configured: true,
              adapter: 'openai-images',
              models: [
                {
                  id: 'generator',
                  label: 'Generator',
                  evidence: 'provider-catalog',
                  edits: false,
                },
              ],
            },
          ],
        });
      return Response.json({ ok: true, data: [] });
    });
    render(ImageSettings);
    expect(
      await screen.findByText(
        /Provider-reported model · model access and paid inference unverified/,
      ),
    ).toBeTruthy();
    expect(screen.queryByText('Canvas size')).toBeNull();
    expect(screen.queryByText('Quality')).toBeNull();
    expect(screen.queryByText('File format')).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit an image' })).toBeDisabled();
    expect(apiFetch.mock.calls.some(([url]) => String(url).includes('/generate'))).toBe(false);
  });
});

function syntheticStudio(reasons:string[], state='fresh', accountId='A', revision:string|null='r1', models:unknown[]=[]){
  return {id:'custom:lab',label:'Lab',configured:true,adapter:'openai-images',accountId,
    discovery:{catalogState:state,reasons,canRefreshMetadata:true,canDeclare:true,connectionRevision:revision},models};
}
const reportedImage={id:'H4 image',label:'H4 image',evidence:'provider-catalog',edits:false};
const reply=(data:unknown)=>Response.json({ok:true,data});
describe('Image Studio explicit metadata and owner declaration',()=>{
  it('explains a connected cold catalog, refreshes only the selected account on explicit click, then reloads',async()=>{
    let refreshed=false;const commands:unknown[]=[];
    apiFetch.mockImplementation(async (url:string,init?:RequestInit)=>{
      if(url==='/api/images/providers')return reply([refreshed?syntheticStudio([], 'fresh','A','r1',[reportedImage]):syntheticStudio(['catalog-pending'],'pending')]);
      if(url==='/api/providers/custom%3Alab/refresh'){
        commands.push(JSON.parse(String(init?.body)));refreshed=true;return Response.json({ok:true});
      }
      return reply([]);
    });
    render(ImageSettings);
    expect(await screen.findByText('Connected · no eligible models')).toBeTruthy();
    expect(screen.getByText('The provider model catalog has not finished loading.')).toBeTruthy();
    expect(screen.queryByText('Ready')).toBeNull();expect(commands).toEqual([]);
    await fireEvent.click(screen.getByRole('button',{name:'Refresh provider metadata'}));
    expect(await screen.findByText(/Provider-reported model · model access and paid inference unverified/)).toBeTruthy();
    expect(commands).toEqual([{catalogOnly:true,expectedAccountId:'A',expectedImageRevision:'r1'}]);
    expect(apiFetch.mock.calls.filter(([url])=>url==='/api/images/providers')).toHaveLength(2);
    expect(apiFetch.mock.calls.some(([url])=>String(url).includes('/generate'))).toBe(false);
  });
  it("drops old selectable metadata after an explicitly failed refresh",async()=>{
    apiFetch.mockImplementation(async(url:string)=>{
      if(url==="/api/images/providers")return reply([syntheticStudio([], "fresh","A","r1",[reportedImage])]);
      if(url==="/api/providers/custom%3Alab/refresh")return Response.json({ok:true,skipped:"catalog_unavailable"});
      return reply([]);
    });
    render(ImageSettings);await screen.findByText(/Provider-reported model ·/);
    await fireEvent.click(screen.getByRole("button",{name:"Refresh provider metadata"}));
    expect(await screen.findByText("Connected · no eligible models")).toBeTruthy();
    expect(screen.queryByText(/Provider-reported model ·/)).toBeNull();
    expect(screen.getByText(/Model metadata could not be refreshed/)).toBeTruthy();
    expect(apiFetch.mock.calls.filter(([url])=>url==="/api/images/providers")).toHaveLength(1);
    expect(apiFetch.mock.calls.some(([url])=>String(url).includes("/generate"))).toBe(false);
  });
  it('discards post-refresh list when the account or declaration revision changed in flight',async()=>{
    let changed=false;let resolve!: (value:Response)=>void;
    apiFetch.mockImplementation(async (url:string)=>{
      if(url==='/api/images/providers')return reply([changed?syntheticStudio([], 'fresh','B','r2',[reportedImage]):syntheticStudio(['output-unknown'])]);
      if(url==='/api/providers/custom%3Alab/refresh')return new Promise<Response>(r=>{resolve=r;});
      return reply([]);
    });
    render(ImageSettings);await screen.findByText(/output modality is not reported/);
    await fireEvent.click(screen.getByRole('button',{name:'Refresh provider metadata'}));
    await waitFor(()=>expect(typeof resolve).toBe('function'));
    changed=true;resolve(Response.json({ok:true}));
    expect(await screen.findByText('The provider account or image declaration changed. Reload the current model list.')).toBeTruthy();
    expect(screen.queryByText(/Provider-reported model ·/)).toBeNull();
    expect(apiFetch.mock.calls.some(([url])=>String(url).includes('/generate'))).toBe(false);
  });
  it('uses existing owner declaration with explicit save and revision-bound Studio reload',async()=>{
    let declared=false;const saves:unknown[]=[];
    const record={id:'H4 image',label:'H4 image',source:'user-declared',availability:'declared',input:{state:'unknown'},output:{state:'unknown'},endpoints:{state:'unknown'},parameters:{state:'unknown'}};
    apiFetch.mockImplementation(async (url:string,init?:RequestInit)=>{
      if(url==='/api/images/providers' && !init?.method)return reply([declared?syntheticStudio([], 'fresh','A','r2',[{...reportedImage,evidence:'user-declared',declarationRevision:'r2'}]):syntheticStudio(['output-unknown'])]);
      if(url==='/api/images/history?limit=12' && !init?.method)return reply([]);
      if(url==='/api/providers/model-capabilities?provider=custom%3Alab&accountId=A' && !init?.method)return reply({provider:'custom:lab',accountId:'A',configured:true,entitlement:'unverified',evidence:'provider-metadata',catalog:{state:'fresh',models:[record]},services:[]});
      if(url==='/api/providers/custom%3Alab/custom-image-models'){
        if(init?.method==='PUT'){saves.push(JSON.parse(String(init.body)));declared=true;return reply({revision:'r2',accountId:'A',models:['H4 image'],supported:true});}
        if(!init?.method)return reply({revision:'r1',accountId:'A',models:[],supported:true});
      }
      throw new Error('Unexpected owner declaration fixture API call: '+String(url));
    });
    render(ImageSettings);await screen.findByText(/output modality is not reported/);
    await fireEvent.click(screen.getByRole('button',{name:'Inspect model capabilities'}));
    await fireEvent.click(await screen.findByRole('button',{name:'Configure image model declarations'}));
    const model=await screen.findByRole('checkbox',{name:'H4 image'});
    await fireEvent.click(model);expect(saves).toEqual([]);
    await fireEvent.click(screen.getByRole('button',{name:'Save image declarations'}));
    expect(await screen.findByText(/Your declared image model · model access and paid inference unverified/)).toBeTruthy();
    expect(saves).toEqual([{expectedRevision:'r1',accountId:'A',models:['H4 image']}]);
    expect(apiFetch.mock.calls.map(([url,init])=>[url,init?.method??'GET'])).toEqual([
      ['/api/images/providers','GET'], ['/api/images/history?limit=12','GET'],
      ['/api/providers/model-capabilities?provider=custom%3Alab&accountId=A','GET'],
      ['/api/providers/custom%3Alab/custom-image-models','GET'],
      ['/api/providers/custom%3Alab/custom-image-models','PUT'],
      ['/api/images/providers','GET'],
    ]);
    expect(apiFetch.mock.calls.some(([url])=>String(url).includes('/generate'))).toBe(false);
  });
});
