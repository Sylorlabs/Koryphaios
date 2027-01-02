import { afterEach, expect, test } from 'bun:test';
import { HundredMillionSeekProvider } from '../hundredmillionseek';
import { AzureProvider } from '../openai';
import type { ProviderConfig } from '@koryphaios/shared';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test('100MillionSeek raw provider rows preserve nonchat route and exact model output evidence', async () => {
  let gets = 0;
  let malformed = false;
  globalThis.fetch = (async (input, options) => {
    expect(String(input)).toBe('https://100milionseek.top/v1/models');
    expect(new Headers(options?.headers).get('authorization')).toBe('Bearer synthetic');
    gets++;
    return Response.json(malformed ? { bad: true } : { data: [
      { id: 'm-017', endpoint: '/v1/chat/completions', output_modalities: ['image'], input_modalities: ['text'] },
      { id: 'image-looking-name', endpoint: '/v1/chat/completions', output_modalities: ['text'] },
      { id: 'jev', endpoint: '/v1/systemone' },
      { id: 'bare' },
      { id: 'dup', endpoint: '/v1/chat/completions', output_modalities: ['text'] },
      { id: 'dup', endpoint: '/v1/chat/completions', output_modalities: ['image'] },
    ] });
  }) as typeof fetch;
  const config: ProviderConfig = { name: 'hundredmillionseek', apiKey: 'synthetic', activeAccountId: 'one', disabled: false };
  const provider = new HundredMillionSeekProvider(config);
  await provider.refreshModels(true);
  const result = provider.getModelCapabilityCatalog(config);
  expect(result.state).toBe('fresh');
  expect(result.models).toHaveLength(5);
  expect(result.models.find(row => row.id === 'jev')).toMatchObject({ endpoints: { state: 'stated', values: ['system-one'] }, output: { state: 'unknown' } });
  expect(result.models.find(row => row.id === 'dup')?.output.state).toBe('conflict');
  expect(provider.listModels().map(row => row.id).sort()).toEqual(['bare', 'image-looking-name']);
  expect(provider.getModelCapabilityCatalog({ ...config, activeAccountId: 'other' }).state).toBe('stale');
  expect(provider.getModelCapabilityCatalog({ ...config, baseUrl: 'https://other.invalid/v1' }).state).toBe('stale');
  malformed = true;
  await provider.refreshModels(true);
  expect(provider.getModelCapabilityCatalog(config)).toEqual({ state: 'unavailable', models: [] });
  expect(gets).toBe(2);
});

test('Azure deployment name never claims provider modalities and no model metadata request', async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error('Unexpected request'); }) as typeof fetch;
  const config: ProviderConfig = { name: 'azure', apiKey: 'synthetic', baseUrl: 'https://fixture.invalid', deployment: 'image-looking-deployment', disabled: false };
  const provider = new AzureProvider(config);
  expect(provider.getModelCapabilityCatalog(config)).toEqual({ state: 'not-integrated', models: [
    { id: 'image-looking-deployment', label: 'image-looking-deployment', source: 'user-declared',
      availability: 'declared', input: { state: 'unknown' }, output: { state: 'unknown' },
      endpoints: { state: 'unknown' }, parameters: { state: 'unknown' } },
  ] });
  expect(provider.listModels().map(row => row.id)).toEqual(['image-looking-deployment']);
  expect(provider.getModelCapabilityCatalog({ ...config, deployment: 'other' }).state).toBe('stale');
  expect(provider.getModelCapabilityCatalog({ ...config, baseUrl: 'https://different.invalid' }).state).toBe('stale');
  expect(await provider.refreshModels()).toBeUndefined();
  expect(calls).toBe(0);
});
