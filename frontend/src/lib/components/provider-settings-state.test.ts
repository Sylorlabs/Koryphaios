import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { IMPLEMENTED_PROVIDERS, PROVIDER_AUTH_MODES } from '@koryphaios/shared';

describe('provider settings state semantics', () => {
  it('keeps CLI providers in the shared catalog with CLI-owned authentication', () => {
    for (const provider of ['cursor', 'devin']) {
      expect(IMPLEMENTED_PROVIDERS).toContain(provider);
      expect(PROVIDER_AUTH_MODES[provider]).toBe('auth_only');
    }
  });

  it('treats Cline as an API-key provider, not a local CLI connect', () => {
    expect(IMPLEMENTED_PROVIDERS).toContain('cline');
    expect(PROVIDER_AUTH_MODES.cline).toBe('api_key');
  });

  it('never renders a Cline CLI sign-in path', () => {
    const source = readFileSync(
      join(process.cwd(), 'src/lib/components/settings/providers/provider-pane-utils.ts'),
      'utf8',
    );

    expect(source).not.toContain('clineSignInCommand');
    expect(source).not.toContain('cline auth --provider cline');
    expect(source).not.toContain("prov.key === 'cline'");
    expect(source).toMatch(
      /function showTokenInput[\s\S]*?usesLocalCliConnection\(name\)[\s\S]*?usesBrowserAuth\(name\)[\s\S]*?return false/,
    );
  });

  it('does not gate Cline behind the local-CLI connect flow', () => {
    const source = readFileSync(join(process.cwd(), 'src/lib/stores/providers.svelte.ts'), 'utf8');

    const start = source.indexOf('export const localCliConnectProviders');
    const localCliConnect = source.slice(start, source.indexOf(']);', start));
    expect(localCliConnect).not.toContain("'cline'");
    expect(source).not.toContain("cline: 'Cline'");
  });

  it('keeps API-key connection actions concise', () => {
    const source = readFileSync(
      join(process.cwd(), 'src/lib/components/settings/providers/ProviderCredentialSection.svelte'),
      'utf8',
    );

    expect(source).toContain(": 'Connect'}</button");
    expect(source).not.toContain("? 'Connect with API Key' : 'Connect Provider'");
    expect(source).not.toContain('or use API key');
  });

  it('uses compact provider-specific CLI status and login copy', () => {
    const paneSource = [
      'src/lib/components/settings/providers/provider-pane-utils.ts',
      'src/lib/components/settings/providers/ProviderCardExpanded.svelte',
      'src/lib/components/settings/providers/ProviderCredentialSection.svelte',
      'src/lib/components/settings/providers/ProviderAccountsSection.svelte',
    ]
      .map((path) => readFileSync(join(process.cwd(), path), 'utf8'))
      .join('\n');
    const drawerSource = paneSource;
    const providersSource = readFileSync(
      join(process.cwd(), 'src/lib/stores/providers.svelte.ts'),
      'utf8',
    );

    expect(drawerSource).toContain("? 'CLI' : 'Local endpoint'");
    expect(drawerSource).not.toContain("'CLI provider'");
    expect(drawerSource).toContain('providersStore.getLocalCliConnectLabel(prov.key)');
    expect(drawerSource).not.toContain('Runs through the provider CLI.');
    expect(providersSource).toContain('`Check ${label} CLI Login`');
    expect(drawerSource).not.toContain(": 'Auth'}");
    // The label helpers live on the store; the pane renders through them.
    expect(providersSource).toContain('function getCliLoginLabel');
    expect(drawerSource).toContain('providersStore.getLocalCliConnectLabel(prov.key)');
  });

  it('keeps GitHub Copilot in browser auth, not CLI login, flows', () => {
    const drawerSource = readFileSync(
      join(process.cwd(), 'src/lib/components/settings/providers/provider-pane-utils.ts'),
      'utf8',
    );
    const providersSource = readFileSync(
      join(process.cwd(), 'src/lib/stores/providers.svelte.ts'),
      'utf8',
    );

    const cliCategories = drawerSource.slice(
      drawerSource.indexOf('const CLI_SUBSCRIPTION_PROVIDER_KEYS'),
      drawerSource.indexOf('const LOCAL_ENDPOINT_PROVIDER_KEYS'),
    );
    const cliLabels = providersSource.slice(
      providersSource.indexOf('export const cliLoginProviders'),
      providersSource.indexOf('// Provider display labels'),
    );
    // The category set now derives from the store's cliLoginProviders, so the
    // membership assertions target that single source of truth.
    expect(cliCategories).toContain('cliLoginProviders');
    expect(cliLabels).not.toContain("'copilot'");
    expect(cliLabels).toContain("'kimicode'");
    expect(providersSource).toContain("'copilot',\n  'codex-auth'");
  });

  it('avoids a duplicate Refresh button in ProviderAccountsSection and refreshes accounts from refreshProvider', () => {
    const accountsSource = readFileSync(
      join(process.cwd(), 'src/lib/components/settings/providers/ProviderAccountsSection.svelte'),
      'utf8',
    );
    const providersSource = readFileSync(
      join(process.cwd(), 'src/lib/stores/providers.svelte.ts'),
      'utf8',
    );

    expect(accountsSource).not.toContain('loadProviderAccounts(prov.key, true)');
    expect(accountsSource).not.toContain('>Refresh<');
    expect(accountsSource).toContain('submitCliAccountLoginInput');
    expect(providersSource).toMatch(
      /async function refreshProvider[\s\S]*?if \(providerAccounts\[name\] !== undefined\)[\s\S]*?await loadProviderAccounts\(name, true\)/,
    );
  });
});
