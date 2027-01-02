import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { ProviderConfig } from '@koryphaios/shared';
import { discardTree } from '../../runtime/discard-tree';
import { isUnix } from '../../runtime/platform';
import { QoderCliProvider } from '../qoder-cli';
import type { StreamRequest } from '../types';

const fixture = String.raw`
const {appendFileSync,readFileSync,existsSync}=require('node:fs');
const {join,dirname,basename}=require('node:path');
const root=dirname(process.argv[1]),args=process.argv.slice(2);
const state=readFileSync(join(root,'state'),'utf8');
const opt = name=>args.includes(name) ? args[args.indexOf(name)+1] : '';
const cfg=opt('--config-dir') || process.env.QODER_CONFIG_DIR;
const profile=process.env.QODER_PERSONAL_ACCESS_TOKEN ? 'pat' : cfg ? basename(cfg) : 'none';
const listing=args.includes('--list-models');
appendFileSync(join(root,'audit'),(listing?'list':args.includes('-p')?'run-'+opt('--model'):'unexpected')+' '+profile+'\n');
if(listing){
  if(state==='empty'){console.error('Warning: no models available for your account.');process.exit(0)}
  if(state==='nonzero'){console.log('premium');process.exit(1)}
  if(state==='stderr'){console.error('premium');process.exit(0)}
  if(state==='oversize'){console.log('premium\n'+' '.repeat(70000));process.exit(0)}
  if(state==='wait')while(!existsSync(join(root,'release')))await Bun.sleep(5);
  console.log(JSON.stringify([state==='account'?profile.replace(/^\./,''):state==='wait'||state==='mismatch'?'premium':state]));
  process.exit(0)
}
if(!args.includes('-p'))process.exit(1);
await Bun.stdin.text();
console.log(JSON.stringify({type:'system',subtype:'init',model:state==='mismatch'?'basic':opt('--model')}));
console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'answer'}]}}));
if(state==='partial')process.exit(0);
const result=JSON.stringify({type:'result',is_error:false,result:'answer'});
if(state==='no-newline')process.stdout.write(result);
else console.log(result);
if(state==='twice')console.log(result);
if(state==='failed')process.exitCode=6;`;

describe.skipIf(!isUnix())('Qoder account model discovery and delivery', () => {
  const envKeys = ['PATH', 'HOME', 'QODER_PERSONAL_ACCESS_TOKEN', 'QODER_CONFIG_DIR'];
  let env: Record<string, string | undefined>;
  let root: string;
  let provider: QoderCliProvider;
  let config: ProviderConfig;
  const set = (state: string) => writeFileSync(join(root, 'state'), state);
  const audit = () => {
    const filename = join(root, 'audit');
    return existsSync(filename) ? readFileSync(filename, 'utf8').trim().split('\n') : [];
  };
  const run = (model = 'qoder-premium', extra: Partial<StreamRequest> = {}) =>
    Array.fromAsync(
      provider.streamResponse({
        model,
        messages: [
          { role: 'user', content: 'Private fixture prompt for the selected model only.' },
        ],
        workingDirectory: root,
        ...extra,
      } as StreamRequest),
    );
  const load = async () => {
    await provider.refreshModels();
    for (let i = 0; provider.isModelDiscoveryInFlight() && i < 160; i++) await Bun.sleep(10);
    expect(provider.isModelDiscoveryInFlight()).toBe(false);
    return provider.listModels().map((m) => m.id);
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'kory-qoder-'));
    env = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    process.env.PATH = root + delimiter + process.env.PATH;
    process.env.HOME = root;
    process.env.QODER_PERSONAL_ACCESS_TOKEN = 'fixture';
    delete process.env.QODER_CONFIG_DIR;
    set('premium');
    writeFileSync(join(root, 'qodercli'), '#!' + process.execPath + '\n' + fixture, {
      mode: 0o700,
    });
    config = { name: 'qoder', disabled: false } as ProviderConfig;
    provider = new QoderCliProvider(config);
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(env))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    discardTree(root);
  });

  test('surfaces a skipped forced refresh inside the cooldown without an extra process', async () => {
    expect(await load()).toEqual(['qoder-premium']);
    await provider.refreshModels(true);
    expect(provider.getModelDiscoveryError()).toContain('refreshed moments ago');
    expect(provider.isModelDiscoveryInFlight()).toBe(false);
    expect(audit()).toEqual(['list pat']);
  });
  for (const state of ['empty', 'nonzero', 'stderr', 'oversize']) {
    test(state + ' returns no models and never runs a positional query', async () => {
      set(state);
      expect(await load()).toEqual([]);
      expect(audit()).toEqual(['list pat']);
    });
  }
  test('a downgraded account cannot dispatch a stale exact selection', async () => {
    expect(await load()).toEqual(['qoder-premium']);
    set('basic');
    expect(await run()).toMatchObject([{ type: 'error', errorTransient: false }]);
    expect(provider.listModels().map((m) => m.id)).toEqual(['qoder-basic']);
    expect(audit()).toEqual(['list pat', 'list pat']);
    expect((await run('qoder-basic')).some((e) => e.type === 'complete')).toBe(true);
    expect(audit().at(-1)).toBe('run-basic pat');
  });
  test('selected CLI profile owns discovery and dispatch even with an ambient PAT', async () => {
    const profile = join(root, '.qoder2');
    mkdirSync(profile);
    writeFileSync(join(profile, 'auth.json'), '{}');
    const id = 'cli:qoder:' + Buffer.from(profile).toString('base64url');
    set('account');
    expect(await load()).toEqual(['qoder-pat']);
    config.activeAccountId = id;
    expect(provider.listModels()).toEqual([]);
    expect(await load()).toEqual(['qoder-qoder2']);
    expect((await run('qoder-qoder2')).some((e) => e.type === 'complete')).toBe(true);
    expect(audit()).toEqual(['list pat', 'list .qoder2', 'list .qoder2', 'run-qoder2 .qoder2']);
    const previous = audit();
    expect(await run('qoder-pat', { accountId: 'cli:qoder:missing' })).toMatchObject([
      { type: 'error', errorTransient: false },
    ]);
    expect(audit()).toEqual(previous);
  });
  test('a conflicting served model blocks all answer text and clears the picker', async () => {
    set('mismatch');
    expect(await run()).toMatchObject([{ type: 'error', errorTransient: false }]);
    expect(provider.listModels()).toEqual([]);
    expect(audit()).toEqual(['list pat', 'run-premium pat']);
  });
  for (const state of ['partial', 'failed', 'twice']) {
    test(state + ' results never turn a partial answer into a successful completion', async () => {
      set(state);
      const events = await run('qoder-' + state);
      expect(events.some((e) => e.type === 'content_delta' && e.content === 'answer')).toBe(true);
      expect(events.filter((e) => e.type === 'complete')).toEqual([]);
      expect(events.at(-1)).toMatchObject({ type: 'error', errorTransient: false });
    });
  }

  test('a complete final frame needs no trailing newline', async () => {
    set('no-newline');
    expect((await run('qoder-no-newline')).map((e) => e.type)).toEqual([
      'content_delta',
      'complete',
    ]);
  });

  test('Stop during discovery does not submit a prompt or replace the picker', async () => {
    expect(await load()).toEqual(['qoder-premium']);
    set('wait');
    const abort = new AbortController();
    const events = run('qoder-premium', { signal: abort.signal });
    try {
      for (let i = 0; i < 120 && audit().length < 2; i++) await Bun.sleep(10);
      abort.abort();
      expect(await events).toEqual([]);
      expect(audit()).toEqual(['list pat', 'list pat']);
      expect(provider.listModels().map((m) => m.id)).toEqual(['qoder-premium']);
    } finally {
      writeFileSync(join(root, 'release'), 'ok');
    }
  });
  test('profile change during discovery cannot submit the prompt under a new login', async () => {
    set('wait');
    const events = run();
    try {
      for (let i = 0; i < 120 && !audit().length; i++) await Bun.sleep(10);
      process.env.QODER_PERSONAL_ACCESS_TOKEN = 'changed';
    } finally {
      writeFileSync(join(root, 'release'), 'ok');
    }
    expect(await events).toMatchObject([{ type: 'error', errorTransient: false }]);
    expect(audit()).toEqual(['list pat']);
  });
});
