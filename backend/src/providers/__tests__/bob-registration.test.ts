import { describe, expect, it } from 'bun:test';
import {
  IMPLEMENTED_PROVIDERS,
  PROVIDER_AUTH_MODES,
  PROVIDER_ENV_VARS,
  ProviderName,
  PROVIDER_SHARE_RISK,
  providerSupport,
} from '@koryphaios/shared';
import { ProviderName as CompatibilityProviderName } from '../../../../shared/src/providers';
import { isValidProvider } from '../../../../shared/src/providers/ProviderNames';
import { ProviderNameSchema } from '../../validation/schemas';
import { getVerifyUrl } from '../api-endpoints';
import { catalogRefreshTier } from '../catalog-refresh';
import { providerDefaultBaseUrl } from '../constants';
import { PROVIDER_CONFIG_MAP } from '../provider-configs';
import { getProviderDisplay } from '../provider-display';
import { detectBuiltinAgentTools } from '../acp/builtins';

const BASE_URL = 'https://api.us-east.bob.ibm.com/inference/v1';

describe('IBM Bob registration', () => {
  it('registers the stable ID across shared definitions and API validation', () => {
    expect(ProviderName.Bob).toBe('bob');
    expect(CompatibilityProviderName.Bob).toBe('bob');
    expect(isValidProvider('bob')).toBe(true);
    expect(IMPLEMENTED_PROVIDERS).toContain('bob');
    expect(ProviderNameSchema.parse('bob')).toBe('bob');
    expect(PROVIDER_AUTH_MODES.bob).toBe('api_key');
    expect(PROVIDER_ENV_VARS.bob).toEqual({
      apiKey: 'BOB_API_KEY',
      baseUrl: 'BOB_BASE_URL',
    });
    expect(PROVIDER_CONFIG_MAP.get('bob')).toEqual({
      name: 'bob',
      baseUrl: BASE_URL,
      authMode: 'api_key',
      envKeys: ['BOB_API_KEY', 'IBM_BOB_API_KEY', 'IBM_BOB_KEY'],
      envUrlKey: 'BOB_BASE_URL',
    });
    expect(providerDefaultBaseUrl('bob')).toBe(BASE_URL);
    expect(catalogRefreshTier('bob')).toBe('cheap');
    expect(providerSupport('bob')).toMatchObject({
      tier: 'preview',
      capabilities: ['chat', 'gateway'],
      evidence: 'openai-compatible-contract',
      testedUpstreamVersion: '2.1.0',
    });
    expect(PROVIDER_SHARE_RISK.bob?.risk).toBe('ok');
  });

  it('exposes official display metadata and verifies through /model/info', () => {
    expect(getProviderDisplay('bob')).toMatchObject({
      label: 'IBM Bob',
      iconPath: '/provider-icons/bob-color.svg',
      deployment: 'api',
      credentialUrl: 'https://bob.ibm.com/',
    });
    expect(getVerifyUrl('bob')).toBe(`${BASE_URL}/model/info`);
    expect(getVerifyUrl('bob', 'https://bob-proxy.example/v1')).toBe(
      'https://bob-proxy.example/v1/model/info',
    );
  });

  it('recognizes the ACP registry bob entry as the built-in API provider', () => {
    const bob = detectBuiltinAgentTools(() => null).find((tool) => tool.provider === 'bob');
    expect(bob).toMatchObject({
      provider: 'bob',
      name: 'IBM Bob',
      installed: false,
      registryIds: ['bob'],
      apiProvider: true,
    });
  });
});
