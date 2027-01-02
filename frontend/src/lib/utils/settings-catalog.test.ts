import { describe, expect, it } from 'vitest';
import {
  filterSettingsCatalog,
  resolveSettingsTab,
  settingsDestination,
  settingsSearchDestination,
  SETTINGS_CATALOG,
  SETTINGS_GROUPS,
} from './settings-catalog';

describe('settings catalog', () => {
  it('keeps every destination unique and in stable group order', () => {
    expect(new Set(SETTINGS_CATALOG.map((entry) => entry.id)).size).toBe(SETTINGS_CATALOG.length);
    const groupIndexes = SETTINGS_CATALOG.map((entry) => SETTINGS_GROUPS.indexOf(entry.group));
    expect(groupIndexes).toEqual([...groupIndexes].sort((left, right) => left - right));
  });

  it('searches behavior, scope, and synonyms without reordering matches', () => {
    expect(
      filterSettingsCatalog(SETTINGS_CATALOG, 'token budget').map((entry) => entry.id),
    ).toEqual(['memory']);
    expect(
      filterSettingsCatalog(SETTINGS_CATALOG, 'current project').map((entry) => entry.id),
    ).toEqual(['agent', 'project', 'schedules', 'notes', 'memory', 'skills', 'chat']);
    expect(filterSettingsCatalog(SETTINGS_CATALOG, 'PAUSE').map((entry) => entry.id)).toEqual([
      'experimental',
    ]);
    expect(
      filterSettingsCatalog(SETTINGS_CATALOG, 'chat history').map((entry) => entry.id),
    ).toEqual(['archived']);
  });

  it('groups the three knowledge destinations separately from workspace management', () => {
    const archivedIndex = SETTINGS_CATALOG.findIndex((entry) => entry.id === 'archived');
    expect(archivedIndex).toBeGreaterThan(0);
    expect(SETTINGS_CATALOG[archivedIndex]?.group).toBe('Workspace');
    expect(SETTINGS_CATALOG[archivedIndex]?.scope).toBe('This app');
    expect(
      SETTINGS_CATALOG.filter((entry) => entry.group === 'Knowledge').map((entry) => entry.id),
    ).toEqual(['notes', 'memory', 'skills']);
    expect(resolveSettingsTab('skills', undefined)).toBe('skills');
  });

  it('exposes a video pane covering every supported video provider', () => {
    const video = SETTINGS_CATALOG.find((entry) => entry.id === 'video');
    expect(video).toBeDefined();
    expect(video?.group).toBe('Operations');
    // The pane must be reachable by searching for any provider it serves, so a
    // user who only knows "Kling" can find it.
    for (const query of ['video', 'clip', 'luma', 'kling', 'prodia', 'replicate']) {
      expect(
        filterSettingsCatalog(SETTINGS_CATALOG, query).map((entry) => entry.id),
        query,
      ).toContain('video');
    }
    expect(resolveSettingsTab('video', undefined)).toBe('video');
  });

  it('consolidates Devices and ACP without invalidating legacy destinations', () => {
    expect(SETTINGS_CATALOG.filter((entry) => entry.id === 'devices')).toHaveLength(1);
    expect(SETTINGS_CATALOG.map((entry) => entry.id)).not.toContain('compute');
    expect(SETTINGS_CATALOG.map((entry) => entry.id)).not.toContain('agents');
    expect(settingsDestination(resolveSettingsTab(undefined, 'compute'))).toEqual({
      tab: 'devices',
      deviceView: 'compute',
    });
    expect(settingsDestination(resolveSettingsTab('agents', 'devices'))).toEqual({
      tab: 'providers',
      providerView: 'acp',
    });
    expect(settingsSearchDestination('devices', 'compute nodes')).toBe('compute');
    expect(settingsSearchDestination('devices', 'linked devices')).toBe('devices');
    expect(settingsSearchDestination('providers', 'ACP')).toBe('agents');
    expect(settingsSearchDestination('providers', 'API key')).toBe('providers');
  });

  it('renames Chat to Defaults without invalidating saved navigation', () => {
    expect(SETTINGS_CATALOG.find(entry => entry.id === 'chat')?.label).toBe('Defaults');
    expect(resolveSettingsTab('chat', undefined)).toBe('chat');
    expect(filterSettingsCatalog(SETTINGS_CATALOG, 'critic').map(entry => entry.id)).toContain('chat');
  });

  it('prefers a contextual destination, then a valid saved pane, then the default', () => {
    expect(resolveSettingsTab('agent', 'appearance')).toBe('agent');
    expect(resolveSettingsTab(undefined, 'appearance')).toBe('appearance');
    expect(resolveSettingsTab(undefined, 'removed-pane')).toBe('providers');
  });
});
