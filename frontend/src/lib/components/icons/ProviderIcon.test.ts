import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProviderIcon from './ProviderIcon.svelte';
import { desktopCustomization } from '$lib/stores/desktop-customization.svelte';

const { getCustomProviderIcon } = vi.hoisted(() => ({
  getCustomProviderIcon: vi.fn(),
}));

// Exercise asset classification before the deployment base is added.
vi.mock('$app/paths', () => ({ base: '/demo-app' }));
vi.mock('$lib/stores/providers.svelte', () => ({
  providersStore: { getCustomProviderIcon },
}));

beforeEach(() => getCustomProviderIcon.mockReset());
afterEach(() => cleanup());

describe('ProviderIcon', () => {
  it.each(['xai', 'XAI'])(
    'labels %s as SpaceXSI while retaining the existing local Grok mark',
    (provider) => {
      render(ProviderIcon, { provider });
      const icon = screen.getByRole('img', { name: 'SpaceXSI logo' });
      expect(icon).toHaveAttribute('src', '/demo-app/provider-icons/lobehub/xai.svg');
      expect(icon).toHaveClass('theme-adaptive');
    },
  );

  it('applies and removes a desktop override without replacing the original asset', async () => {
    render(ProviderIcon, { provider: 'Beam' });
    desktopCustomization.apply({
      revision: 1,
      current: { providerIcons: [{ provider: 'beam', glyph: '🐟' }] },
    });
    expect(await screen.findByRole('img', { name: 'Beam custom icon' })).toHaveTextContent('🐟');
    desktopCustomization.apply({ revision: 2, current: {} });
    expect(await screen.findByRole('img', { name: 'Beam logo' })).toHaveAttribute(
      'src',
      '/demo-app/provider-icons/reflection.svg',
    );
  });
  it.each(['beam', 'Beam'])(
    'renders %s with the local, theme-adaptive Reflection symbol',
    (provider) => {
      render(ProviderIcon, { provider });
      const icon = screen.getByRole('img', { name: `${provider} logo` });
      expect(icon).toHaveAttribute('src', '/demo-app/provider-icons/reflection.svg');
      expect(icon).toHaveClass('provider-icon', 'theme-adaptive');
    },
  );

  it('falls back gracefully if the bundled Reflection symbol fails to load', async () => {
    render(ProviderIcon, { provider: 'beam' });
    await fireEvent.error(screen.getByRole('img', { name: 'beam logo' }));
    expect(screen.getByRole('img', { name: 'beam logo' })).toHaveClass('provider-icon-placeholder');
  });

  it.each(['experientiallabs', 'ExperientialLabs'])(
    'renders %s using the bundled theme-adaptive mark',
    (provider) => {
      render(ProviderIcon, { provider, size: 20, class: 'shrink-0' });
      const icon = screen.getByRole('img', { name: `${provider} logo` });
      expect(icon).toHaveAttribute('src', '/demo-app/provider-icons/experientiallabs-color.svg');
      expect(icon).toHaveClass('provider-icon', 'theme-adaptive', 'shrink-0');
      expect(icon).toHaveAttribute('width', '20');
      expect(icon).toHaveAttribute('height', '20');
    },
  );

  it('renders the official HydraLabs emblem as a color mark', () => {
    render(ProviderIcon, { provider: 'hydralabs' });
    const icon = screen.getByRole('img', { name: 'hydralabs logo' });
    expect(icon).toHaveAttribute('src', '/demo-app/provider-icons/hydralabs-color.svg');
    expect(icon).not.toHaveClass('theme-adaptive');
  });

  it('renders the official InferHub hub mark as a color mark', () => {
    render(ProviderIcon, { provider: 'inferhub' });
    const icon = screen.getByRole('img', { name: 'inferhub logo' });
    expect(icon).toHaveAttribute('src', '/demo-app/provider-icons/inferhub-color.svg');
    expect(icon).not.toHaveClass('theme-adaptive');
  });

  it('renders the official IBM Bob mark as a color mark', () => {
    render(ProviderIcon, { provider: 'bob' });
    const icon = screen.getByRole('img', { name: 'bob logo' });
    expect(icon).toHaveAttribute('src', '/demo-app/provider-icons/bob-color.svg');
    expect(icon).not.toHaveClass('theme-adaptive');
  });

  it('renders the official OrcaRouter mark as a color mark', () => {
    render(ProviderIcon, { provider: 'orcarouter' });
    const icon = screen.getByRole('img', { name: 'orcarouter logo' });
    expect(icon).toHaveAttribute('src', '/demo-app/provider-icons/orcarouter-color.png');
    expect(icon).not.toHaveClass('theme-adaptive');
  });

  it.each(['commandcode', 'unorouter'])('preserves the fixed-color %s mark', (provider) => {
    render(ProviderIcon, { provider });
    const icon = screen.getByRole('img', { name: `${provider} logo` });
    expect(icon).toHaveAttribute('src', `/demo-app/provider-icons/${provider}-color.svg`);
    expect(icon).not.toHaveClass('theme-adaptive');
  });

  it.each([
    ['experientiallabs', 'experientiallabs-color.svg'],
    ['beam', 'reflection.svg'],
  ])(
    'preserves custom artwork for %s and falls back to the themed mark if it fails',
    async (provider, asset) => {
      getCustomProviderIcon.mockReturnValue({
        url: 'blob:custom-logo',
        revision: '1',
        shape: 'circle',
      });
      render(ProviderIcon, { provider });
      const custom = screen.getByRole('img', { name: `${provider} custom logo` });
      expect(custom).toHaveAttribute('src', 'blob:custom-logo');
      expect(custom).toHaveClass('custom-provider-icon-circle');
      expect(custom).not.toHaveClass('theme-adaptive');

      await fireEvent.error(custom);
      const fallback = screen.getByRole('img', { name: `${provider} logo` });
      expect(fallback).toHaveAttribute('src', `/demo-app/provider-icons/${asset}`);
      expect(fallback).toHaveClass('theme-adaptive');
    },
  );

  it.each([
    'kiro',
    'junie',
    'factory',
    'goose',
    'cortexcode',
    'amp',
    'auggie',
    'autohand',
    'corust',
    'crow-cli',
    'deepagents',
    'dimcode',
    'dirac',
    'fast-agent',
    'harn',
    'kimchi',
    'minion-code',
    'muse-code',
    'nova',
    'pi-acp',
    'poolside',
    'sigit',
    'stakpak',
    'vtcode',
  ])('renders promoted ACP built-in %s with its brand-colored mark', (provider) => {
    render(ProviderIcon, { provider });
    const icon = screen.getByRole('img', { name: `${provider} logo` });
    expect(icon).toHaveAttribute('src', `/demo-app/provider-icons/${provider}-color.svg`);
    expect(icon).not.toHaveClass('theme-adaptive');
  });

  it('renders a color-tinted initial badge for custom acp:<id> providers', () => {
    render(ProviderIcon, { provider: 'acp:crow-cli', size: 20 });
    const badge = screen.getByRole('img', { name: 'acp:crow-cli logo' });
    expect(badge).toHaveClass('provider-icon-placeholder');
    expect(badge.textContent?.trim()).toBe('C');
    expect(badge.getAttribute('style')).toContain('#e11d48');
  });
});
