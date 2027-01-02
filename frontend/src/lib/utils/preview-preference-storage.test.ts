// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { previewPreferenceStorage } from './preview-preference-storage';
import { loadComposerPreference, saveComposerPreference } from '$lib/stores/composer-preferences';
import { loadComposerSessionState, saveComposerSessionState } from '$lib/stores/composer-session-state';
import { loadLastSessionId, saveLastSessionId } from '$lib/stores/navigation-preferences';
import { ACCOUNT_STORAGE_KEY, loadStoredAccounts } from './model-config';

beforeEach(() => vi.stubEnv('VITE_KORY_PUBLIC_PREVIEW', '1'));

afterEach(() => {
  vi.restoreAllMocks();
  previewPreferenceStorage()?.clear();
  vi.unstubAllEnvs();
  for (const key of [
    'koryphaios-composer-preferences-v1',
    'koryphaios-composer-session-state-v1',
    'koryphaios-navigation-preferences-v1',
    ACCOUNT_STORAGE_KEY,
  ]) localStorage.removeItem(key);
});

it('never reads or changes ambient desktop control preferences in the sample', () => {
  const desktop = {
    'koryphaios-composer-preferences-v1': JSON.stringify({ sample: { reasoningLevel: 'max' } }),
    'koryphaios-composer-session-state-v1': JSON.stringify({ 'pv-chart': { model: 'other-model' } }),
    'koryphaios-navigation-preferences-v1': JSON.stringify({ lastSessionId: 'desktop-session' }),
    [ACCOUNT_STORAGE_KEY]: JSON.stringify({ codex: 'desktop-account' }),
  };
  for (const [key, value] of Object.entries(desktop)) localStorage.setItem(key, value);
  const read = vi.spyOn(Storage.prototype, 'getItem');
  const write = vi.spyOn(Storage.prototype, 'setItem');
  const remove = vi.spyOn(Storage.prototype, 'removeItem');

  expect(loadComposerPreference('sample')).toEqual({});
  expect(loadComposerSessionState('pv-chart')).toEqual({});
  expect(loadLastSessionId()).toBe('');
  expect(loadStoredAccounts()).toEqual({});

  saveComposerPreference('sample', { reasoningLevel: 'high' });
  saveComposerSessionState('pv-chart', { model: 'sample', reasoningLevel: 'high' });
  saveLastSessionId('pv-chart');
  expect(loadComposerPreference('sample')).toEqual({ reasoningLevel: 'high' });
  expect(loadComposerSessionState('pv-chart')).toEqual({ model: 'sample', reasoningLevel: 'high' });
  expect(loadLastSessionId()).toBe('pv-chart');

  expect(read).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(desktop)) expect(localStorage.getItem(key)).toBe(value);
});
