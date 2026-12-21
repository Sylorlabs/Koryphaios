import { describe, expect, it } from 'bun:test';
import {
  IMPLEMENTED_PROVIDERS,
  PROVIDER_AUTH_MODES,
  PROVIDER_ENV_VARS,
  ProviderName,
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

const BASE_URL = 'https://inference.hydralabs.ai/v1';

describe('HydraLabs registration', () => {
  it('registers the stable ID across shared definitions and API validation', () => {
    expect(ProviderName.HydraLabs).toBe('hydralabs');
    expect(CompatibilityProviderName.HydraLabs).toBe('hydralabs');
    expect(isValidProvider('hydralabs')).toBe(true);
    expect(IMPLEMENTED_PROVIDERS).toContain('hydralabs');
    expect(ProviderNameSchema.parse('hydralabs')).toBe('hydralabs');
    expect(ProviderNameSchema.safeParse('hydra').success).toBe(false);
    expect(PROVIDER_AUTH_MODES.hydralabs).toBe('api_key');
    expect(PROVIDER_ENV_VARS.hydralabs).toEqual({ apiKey: 'HYDRALABS_API_KEY' });
    expect(PROVIDER_CONFIG_MAP.get('hydralabs')).toEqual({
      name: 'hydralabs',
      baseUrl: BASE_URL,
      authMode: 'api_key',
      envKeys: ['HYDRALABS_API_KEY', 'NEURION_API_KEY'],
    });
    expect(providerDefaultBaseUrl('hydralabs')).toBe(BASE_URL);
    expect(catalogRefreshTier('hydralabs')).toBe('cheap');
    expect(providerSupport('hydralabs')).toMatchObject({
      tier: 'preview',
      capabilities: ['chat', 'gateway'],
      evidence: 'openai-compatible-contract',
    });
  });

  it('exposes official display metadata and verifies through the authenticated model catalog', () => {
    expect(getProviderDisplay('hydralabs')).toMatchObject({
      label: 'HydraLabs',
      iconPath: '/provider-icons/hydralabs-color.svg',
      deployment: 'api',
      credentialUrl: 'https://platform.hydralabs.ai/api-keys',
    });
    expect(getVerifyUrl('hydralabs')).toBe(`${BASE_URL}/models`);
    expect(getVerifyUrl('hydralabs', 'https://hydra-proxy.example/v1')).toBe(
      'https://hydra-proxy.example/v1/models',
    );
  });
});
