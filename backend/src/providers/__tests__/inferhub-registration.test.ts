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

const BASE_URL = 'https://api.inferhub.sh/v1';

describe('InferHub registration', () => {
  it('registers the stable ID across shared definitions and API validation', () => {
    expect(ProviderName.InferHub).toBe('inferhub');
    expect(CompatibilityProviderName.InferHub).toBe('inferhub');
    expect(isValidProvider('inferhub')).toBe(true);
    expect(isValidProvider('logfare')).toBe(false);
    expect(IMPLEMENTED_PROVIDERS).toContain('inferhub');
    expect(IMPLEMENTED_PROVIDERS).not.toContain('logfare');
    expect(ProviderNameSchema.parse('inferhub')).toBe('inferhub');
    expect(ProviderNameSchema.safeParse('infer').success).toBe(false);
    expect(PROVIDER_AUTH_MODES.inferhub).toBe('api_key');
    expect(PROVIDER_ENV_VARS.inferhub).toEqual({ apiKey: 'INFERHUB_API_KEY' });
    expect(PROVIDER_CONFIG_MAP.get('inferhub')).toEqual({
      name: 'inferhub',
      baseUrl: BASE_URL,
      authMode: 'api_key',
      envKeys: ['INFERHUB_API_KEY'],
    });
    expect(providerDefaultBaseUrl('inferhub')).toBe(BASE_URL);
    expect(catalogRefreshTier('inferhub')).toBe('cheap');
    expect(providerSupport('inferhub')).toMatchObject({
      tier: 'preview',
      capabilities: ['chat', 'gateway'],
      evidence: 'openai-compatible-contract',
    });
  });

  it('exposes official display metadata and verifies through the model catalog', () => {
    expect(getProviderDisplay('inferhub')).toMatchObject({
      label: 'InferHub',
      iconPath: '/provider-icons/inferhub-color.svg',
      deployment: 'api',
      credentialUrl: 'https://inferhub.sh/app/api-keys',
    });
    expect(getVerifyUrl('inferhub')).toBe(`${BASE_URL}/models`);
    expect(getVerifyUrl('inferhub', 'https://api.inferhub.sh/p/open/v1')).toBe(
      'https://api.inferhub.sh/p/open/v1/models',
    );
  });
});
