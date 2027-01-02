import { afterEach, describe, expect, test } from 'bun:test';
import { dedicatedModelCatalog } from '../dedicated-model-catalog';
import { capabilityAdapterProviders } from '../capabilities';
import {
  getDeepgramCatalog,
  parseDeepgramCatalog,
  resetDeepgramCatalogForTests,
} from '../deepgram-model-catalog';
import { hasCatalogOutput } from '../model-capability-catalog';
import type { ProviderConfig } from '@koryphaios/shared';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  resetDeepgramCatalogForTests();
});

describe('dedicated adapter capability evidence', () => {
  test('audits all eight dedicated contracts without invoking network, entitlement or generation', () => {
    globalThis.fetch = (async () => {
      throw new Error('unexpected fetch');
    }) as unknown as typeof fetch;
    const catalog = capabilityAdapterProviders().map(
      (id) => [id, dedicatedModelCatalog(id)!] as const,
    );
    expect(catalog).toHaveLength(8);
    for (const [provider, result] of catalog) {
      expect(result.catalog.state).toBe('contract');
      for (const model of result.catalog.models) {
        expect(model.source).toBe('adapter-contract');
        expect(model.availability).toBe('declared');
        expect(model.parameters.state).toBe('unknown');
        expect(model.adapterRoute?.forwardedParameters.length).toBeGreaterThan(0);
        expect(hasCatalogOutput(model, 'image')).toBe(false); // never promoted to provider facts
        if (['luma', 'klingai', 'prodia', 'replicate'].includes(provider))
          expect(model.input).toEqual({ state: 'stated', values: ['text'] });
      }
      if (provider === 'mem0' || provider === 'letta') {
        expect(result.catalog.models).toEqual([]);
        expect(result.services[0]?.surface).toBe('memory');
      }
    }
    const voyage = dedicatedModelCatalog('voyageai')!;
    expect(voyage.catalog.models.some((row) => row.adapterRoute?.surface === 'embedding')).toBe(
      true,
    );
    expect(voyage.catalog.models.some((row) => row.adapterRoute?.surface === 'rerank')).toBe(true);
    expect(
      dedicatedModelCatalog('lmnt')?.catalog.models.every(
        (row) => row.output.state === 'stated' && row.output.values.includes('audio'),
      ),
    ).toBe(true);
    expect(
      dedicatedModelCatalog('replicate')?.services.some((row) => row.surface === 'speech'),
    ).toBe(true);
  });

  test('Deepgram public typed groups classify batch and streaming independently, and ignore untrusted asset URLs', () => {
    const models = parseDeepgramCatalog({
      stt: [
        {
          canonical_name: 'ordinary-id',
          batch: true,
          streaming: true,
          languages: ['en', 'fr'],
          formatted_output: false,
        },
        { canonical_name: 'stream-only', batch: false, streaming: true },
        { canonical_name: 'unknown-mode' },
      ],
      tts: [
        {
          canonical_name: 'also-ordinary-id',
          metadata: { sample: 'https://malicious.invalid/sample' },
        },
      ],
    });
    expect(models.map((model) => model.id)).toEqual([
      'ordinary-id',
      'stream-only',
      'unknown-mode',
      'also-ordinary-id',
    ]);
    expect(models[0]?.adapterRoute?.endpoint).toBe('deepgram-listen');
    expect(models[0]?.adapterRoute?.forwardedParameters).not.toContain('smart_format');
    expect(models[1]?.adapterRoute).toBeUndefined();
    expect(models[1]?.endpoints).toEqual({
      state: 'stated',
      values: ['deepgram-stream'],
    });
    expect(models[2]?.endpoints.state).toBe('unknown');
    expect(models[3]?.adapterRoute?.endpoint).toBe('deepgram-speak');
    expect(JSON.stringify(models)).not.toContain('malicious.invalid');
    expect(() => parseDeepgramCatalog({ models: [] })).toThrow();
    expect(parseDeepgramCatalog({ stt: [], tts: [] })).toEqual([]);
  });

  test('public metadata does not send credentials, follow redirects or reuse changed account/proxy evidence', async () => {
    const config: ProviderConfig = {
      name: 'deepgram',
      baseUrl: 'https://api.deepgram.com/v1',
      apiKey: 'synthetic-secret',
      activeAccountId: 'a',
      disabled: false,
    };
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      expect(String(input)).toBe('https://api.deepgram.com/v1/models');
      expect(new Headers(init?.headers).has('Authorization')).toBe(false);
      expect(init?.redirect).toBe('error');
      return Response.json({
        stt: [{ canonical_name: 'some-id', batch: true, streaming: false }],
        tts: [],
      });
    }) as unknown as typeof fetch;
    expect((await getDeepgramCatalog(config)).state).toBe('fresh');
    expect((await getDeepgramCatalog(config)).state).toBe('fresh');
    expect(calls).toBe(1);
    expect((await getDeepgramCatalog({ ...config, activeAccountId: 'other' })).state).toBe('fresh');
    expect(calls).toBe(2);
    expect(
      (
        await getDeepgramCatalog({
          ...config,
          baseUrl: 'https://proxy.invalid/v1',
        })
      ).state,
    ).toBe('not-integrated');
    expect(calls).toBe(2);
  });

  test('an in-flight old-account response is discarded on a new account read', async () => {
    const one: ProviderConfig = {
      name: 'deepgram',
      baseUrl: 'https://api.deepgram.com/v1',
      apiKey: 'test',
      activeAccountId: 'one',
      disabled: false,
    };
    let release: ((response: Response) => void) | undefined;
    let calls = 0;
    globalThis.fetch = (async () => {
      if (++calls === 1)
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      return Response.json({
        stt: [],
        tts: [{ canonical_name: 'new-speech' }],
      });
    }) as unknown as typeof fetch;
    const old = getDeepgramCatalog(one);
    const current = await getDeepgramCatalog({
      ...one,
      activeAccountId: 'two',
    });
    release!(
      Response.json({
        stt: [{ canonical_name: 'old-private-looking', batch: true }],
        tts: [],
      }),
    );
    expect((await old).state).toBe('stale');
    expect(current.models.map((row) => row.id)).toEqual(['new-speech']);
  });
});
