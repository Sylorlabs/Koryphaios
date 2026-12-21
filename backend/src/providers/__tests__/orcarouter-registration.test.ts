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

const BASE_URL = 'https://api.orcarouter.ai/v1';

describe('OrcaRouter registration', () => {
  it('registers the stable ID across shared definitions and API validation', () => {
    expect(ProviderName.OrcaRouter).toBe('orcarouter');
    expect(CompatibilityProviderName.OrcaRouter).toBe('orcarouter');
    expect(isValidProvider('orcarouter')).toBe(true);
    expect(IMPLEMENTED_PROVIDERS).toContain('orcarouter');
    expect(ProviderNameSchema.parse('orcarouter')).toBe('orcarouter');
    expect(ProviderNameSchema.safeParse('orca').success).toBe(false);
    expect(PROVIDER_AUTH_MODES.orcarouter).toBe('api_key');
    expect(PROVIDER_ENV_VARS.orcarouter).toEqual({
      apiKey: 'ORCAROUTER_API_KEY',
      baseUrl: 'ORCAROUTER_BASE_URL',
    });
    expect(PROVIDER_CONFIG_MAP.get('orcarouter')).toEqual({
      name: 'orcarouter',
      baseUrl: BASE_URL,
      authMode: 'api_key',
      envKeys: ['ORCAROUTER_API_KEY'],
      envUrlKey: 'ORCAROUTER_BASE_URL',
    });
    expect(providerDefaultBaseUrl('orcarouter')).toBe(BASE_URL);
    expect(catalogRefreshTier('orcarouter')).toBe('cheap');
    expect(providerSupport('orcarouter')).toMatchObject({
      tier: 'preview',
      capabilities: ['chat', 'gateway'],
      evidence: 'openai-compatible-contract',
      testedUpstreamVersion: '2026.04',
    });
    expect(PROVIDER_SHARE_RISK.orcarouter?.risk).toBe('ok');
  });

  it('exposes official display metadata and verifies through the model catalog', () => {
    expect(getProviderDisplay('orcarouter')).toMatchObject({
      label: 'OrcaRouter',
      iconPath: '/provider-icons/orcarouter-color.png',
      deployment: 'api',
      credentialUrl: 'https://www.orcarouter.ai/console',
    });
    expect(getVerifyUrl('orcarouter')).toBe(`${BASE_URL}/models`);
    expect(getVerifyUrl('orcarouter', 'https://orca-proxy.example/v1')).toBe(
      'https://orca-proxy.example/v1/models',
    );
  });
});
