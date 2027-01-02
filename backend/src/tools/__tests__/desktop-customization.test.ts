import { beforeEach, afterEach, describe, test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManageSettingsTool } from '../manage-settings';
import { loadAppearanceSettings, saveAppearanceSettings } from '../../appearance-settings';
import { ManageDesktopUiTool } from '../manage-desktop-ui';
import { ConnectCustomProviderTool } from '../connect-custom-provider';
import { ToolRegistry, type ToolContext } from '../registry';
import { DEFAULT_AGENT_SETTINGS } from '../../agent-settings';
import { resolveToolPermissionPolicy } from '../permission-policy';
import { loadDesktopUiSettings, saveWelcomePreferences } from '../../desktop-ui-settings';
import { getContext, setContext, type AppContext } from '../../context';
import { toolsForRole } from '../../providers/kory-mcp-bridge';

let root: string;
let events: { type: string; sessionId?: string }[];
const originalAppearance = process.env.KORYPHAIOS_APPEARANCE_SETTINGS_PATH;
const original = process.env.KORYPHAIOS_DESKTOP_UI_SETTINGS_PATH;
const configs: Record<string, unknown> = {};
let oldContext: AppContext | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'desktop-customizations-'));
  process.env.KORYPHAIOS_DESKTOP_UI_SETTINGS_PATH = join(root, 'desktop.json');
  process.env.KORYPHAIOS_APPEARANCE_SETTINGS_PATH = join(root, 'appearance.json');
  events = [];
  try {
    oldContext = getContext();
  } catch {
    oldContext = undefined;
  }
  setContext({
    wsManager: {
      broadcast: (event: { type: string }) => events.push(event),
      broadcastEphemeralToSession: (sessionId: string, event: { type: string }) =>
        events.push({ ...event, sessionId }),
    },
    providers: {
      getConfigs: () => configs,
      registerCustomProvider: (provider: { id: string }) => {
        configs[provider.id] = provider;
        return { success: true };
      },
      removeCustomProvider: (id: string) => delete configs[id],
      getStatus: () => [],
    },
  } as unknown as AppContext);
});
afterEach(() => {
  if (oldContext) setContext(oldContext);
  for (const key of Object.keys(configs)) delete configs[key];
  if (originalAppearance === undefined) delete process.env.KORYPHAIOS_APPEARANCE_SETTINGS_PATH;
  else process.env.KORYPHAIOS_APPEARANCE_SETTINGS_PATH = originalAppearance;
  if (original === undefined) delete process.env.KORYPHAIOS_DESKTOP_UI_SETTINGS_PATH;
  else process.env.KORYPHAIOS_DESKTOP_UI_SETTINGS_PATH = original;
  rmSync(root, { recursive: true, force: true });
});
const registry = new ToolRegistry();
const ui = new ManageDesktopUiTool();
registry.register(ui);
registry.register(new ManageSettingsTool());
function settings(input: Record<string, unknown>, ctx = context()) {
  return registry.execute(ctx, { id: 'settings', name: 'manage_settings', input });
}
function context(
  mode: typeof DEFAULT_AGENT_SETTINGS.permissionMode = 'guarded',
  options: Partial<ToolContext> = {},
) {
  return {
    sessionId: 'ui-test',
    workingDirectory: root,
    agentId: 'manager',
    callerRole: 'manager',
    validateToolInput: true,
    permissionPolicy: resolveToolPermissionPolicy({
      ...DEFAULT_AGENT_SETTINGS,
      permissionMode: mode,
    }),
    ...options,
  } as ToolContext;
}
function run(input: Record<string, unknown>, ctx = context()) {
  return registry.execute(ctx, { id: 'call-1', name: ui.name, input });
}
const visuals = {
  composer: { tint: '#00ff99', font: 'mono', radius: 8 },
  background: { kind: 'aquarium', count: 8 },
} as const;
const buttons = [{ label: 'Check', action: 'insert' as const, text: 'Review these changes' }];
describe('desktop agent controls', () => {
  test('preview, CAS, atomic persistence, broadcast, reset and one-level undo across unrelated changes', async () => {
    const preview = await run({ action: 'preview', patch: visuals }, context('ask'));
    expect(preview.isError).toBeFalse();
    expect(JSON.parse(preview.output).preview).toEqual(visuals);
    expect(events).toHaveLength(0);
    expect(loadDesktopUiSettings().customization).toBeUndefined();
    const first = await run({ action: 'apply', patch: visuals, revision: 0 });
    expect(first.isError).toBeFalse();
    expect(events.map((e) => e.type)).toEqual(['desktop.ui.updated']);
    expect(loadDesktopUiSettings().customization?.current).toEqual(visuals);
    expect(
      (await run({ action: 'apply', patch: { accent: '#123456' }, revision: 0 })).isError,
    ).toBeTrue();
    await run({
      action: 'apply',
      revision: 1,
      patch: { composer: { radius: 24 }, background: null },
    });
    expect(loadDesktopUiSettings().customization?.current).toEqual({
      composer: { ...visuals.composer, radius: 24 },
    });
    saveWelcomePreferences({ homeTitle: 'My title' });
    await run({ action: 'undo', revision: 2 }, context('yolo'));
    expect(loadDesktopUiSettings().customization?.current).toEqual(visuals);
    expect(loadDesktopUiSettings().welcome.homeTitle).toBe('My title');
    expect((await run({ action: 'undo' }, context('yolo'))).isError).toBeTrue();
    await run({ action: 'reset' }, context('yolo'));
    expect(loadDesktopUiSettings().customization?.current).toEqual({});
  });
  test('user approval, explicit tier overrides, host constraints and role checks stay authoritative', async () => {
    const edit = {
      action: 'apply',
      patch: { buttons, providerIcons: [{ provider: 'codex', glyph: '🐠' }] },
    };
    for (const mode of ['ask', 'edits', 'guarded'] as const)
      expect((await run(edit, context(mode))).isError).toBeTrue();
    expect(
      (await run(edit, context('guarded', { waitForToolApproval: async () => 'Allow once' })))
        .isError,
    ).toBeFalse();
    expect((await run(edit, context('yolo', { callerRole: 'worker' }))).isError).toBeTrue();
    const locked = context('yolo');
    locked.permissionPolicy!.hostReadOnly = true;
    expect((await run(edit, locked)).isError).toBeTrue();
    expect((await run({ action: 'inspect' }, locked)).isError).toBeFalse();
    const tier = context('yolo');
    tier.permissionPolicy!.toolBlocklist = [ui.name];
    expect((await run(edit, tier)).isError).toBeTrue();
    const strict = context();
    strict.permissionPolicy!.toolAsklist = [ui.name];
    expect((await run({ action: 'apply', patch: visuals }, strict)).isError).toBeTrue();
    expect((await run(edit, context('yolo'))).isError).toBeFalse();
    expect(loadDesktopUiSettings().customization?.current).toEqual(edit.patch);
    for (const name of ['kory__manage_desktop_ui', 'kory__connect_custom_provider']) {
      expect(toolsForRole('manager').some((t) => t.name === name)).toBeTrue();
      expect(toolsForRole('worker').some((t) => t.name === name)).toBeFalse();
    }
  });
  test('a single request styles several buttons without changing their actions', async () => {
    const patch = {
      composer: { sendColor: '#209974', sendRadius: 12 },
      buttons: [
        {
          label: 'Review',
          glyph: '✦',
          action: 'insert',
          text: 'Check this change',
          variant: 'solid',
          color: '#AABBCC',
          radius: 18,
        },
        { label: 'Usage', action: 'settings', section: 'billing', variant: 'outline' },
      ],
    };
    expect(
      (await run({ action: 'apply', patch, revision: 0 }, context('yolo'))).isError,
    ).toBeFalse();
    expect(loadDesktopUiSettings().customization?.current).toEqual(patch);
    const cap = toolsForRole('manager').find((t) => t.name === 'kory__manage_settings')!;
    expect((cap.inputSchema as { properties: Record<string, unknown> }).properties.scope).toEqual(
      new ManageSettingsTool().inputSchema.properties.scope,
    );
  });

  test('invalid actions, media URLs, CSS and permissions are rejected even in YOLO', async () => {
    for (const patch of [
      { composer: { tint: 'url(https://invalid.example)' } },
      { buttons: [{ label: 'Bad', action: 'focus', color: 'url(https://invalid.example)' }] },
      { composer: { sendColor: 'var(--other)' } },
      { buttons: [{ label: 'Bad', action: 'focus', radius: 999 }] },
      { permissionMode: 'yolo' },
      { buttons: [{ action: 'shell', label: 'Exec', command: 'noop' }] },
      { background: { kind: 'video', historyId: 'https://invalid.example' } },
      { background: { kind: 'glyphs', count: 9000 } },
    ]) {
      expect((await run({ action: 'apply', patch }, context('yolo'))).isError).toBeTrue();
    }
    expect(events).toHaveLength(0);
  });
  test('setup requires manager approval and hands off only public fields without probing or saving', async () => {
    const provider = new ConnectCustomProviderTool(
      async () => {
        throw new Error('unexpected probe');
      },
      () => {
        throw new Error('unexpected save');
      },
    );
    registry.register(provider);
    const input = {
      action: 'setup',
      label: 'Test',
      baseUrl: 'https://demo.invalid/v1/',
      kind: 'gemini',
    };
    const setup = (ctx: ToolContext, extra = {}) =>
      registry.execute(ctx, { name: provider.name, id: 'setup', input: { ...input, ...extra } });
    for (const mode of ['ask', 'guarded', 'edits'] as const)
      expect((await setup(context(mode))).isError).toBeTrue();
    for (const extra of [
      { label: 'sk-0123456789abcdef' },
      { apiKey: 'private' },
      { headers: {} },
      { baseUrl: 'https://demo.invalid/?token=private' },
    ])
      expect((await setup(context('yolo'), extra)).isError).toBeTrue();
    const blocked = context('yolo');
    blocked.permissionPolicy!.toolBlocklist = [provider.name];
    expect((await setup(blocked)).isError).toBeTrue();
    expect((await setup(context('yolo', { callerRole: 'worker' }))).isError).toBeTrue();
    expect(events).toHaveLength(0);
    const result = await setup(
      context('guarded', { waitForToolApproval: async () => 'Allow once' }),
    );
    expect(result.isError).toBeFalse();
    expect(JSON.parse(result.output)).toMatchObject({ status: 'awaiting_user', connected: false });
    expect(events).toEqual([
      {
        type: 'session.provider_setup',
        sessionId: 'ui-test',
        timestamp: expect.any(Number),
        payload: { label: 'Test', baseUrl: 'https://demo.invalid/v1', kind: 'gemini' },
      },
    ]);
    expect(configs).toEqual({});
  });
  test('provider connection disallows credentials and existing providers, verifies before persistence and rolls back save failures', async () => {
    let probes = 0;
    let saves = 0;
    const provider = new ConnectCustomProviderTool(
      async () => {
        probes++;
        return { success: probes > 1, models: ['test-model'], canSaveUnverified: false };
      },
      () => ++saves > 1,
    );
    registry.register(provider);
    const connect = (input: Record<string, unknown>) =>
      registry.execute(context('yolo'), { name: provider.name, id: 'p', input });
    const input = { label: 'Demo', baseUrl: 'https://example.invalid/v1' };
    expect((await connect({ ...input, apiKey: 'never' })).isError).toBeTrue();
    expect(
      (await connect({ ...input, baseUrl: input.baseUrl + '?token=never' })).isError,
    ).toBeTrue();
    expect(probes).toBe(0);
    expect((await connect(input)).isError).toBeTrue();
    expect(saves).toBe(0);
    expect((await connect(input)).isError).toBeTrue();
    expect(configs).toEqual({});
    expect((await connect(input)).isError).toBeFalse();
    expect((await connect(input)).isError).toBeTrue();
    expect(probes).toBe(3);
    expect(events.map((e) => e.type)).toEqual(['provider.status']);
  });
});

describe('app settings through the manager tool', () => {
  test('discovers available values and preserves the opposite scheme across legacy updates', async () => {
    const catalog = JSON.parse((await settings({ action: 'describe' })).output);
    expect(catalog.project.goalPlanningDepth).toContain('minimal');
    expect(catalog.project).not.toHaveProperty('sandbox');
    expect(catalog.appearance.patch.properties.font.enum).toContain('lora');
    expect(catalog.shortcuts.ids).toContain('toggle_zen_mode');
    saveAppearanceSettings({
      preset: 'nord',
      font: 'inter',
      accent: 'amber',
      secondaryAccent: 'cyan',
    });
    const edit = {
      action: 'update',
      scope: 'appearance',
      patch: {
        mode: 'light',
        font: 'lora',
        zoom: 1.2,
        light: { preset: 'mint', customAccent: { main: '#123456', hover: '#ABCDEF' } },
      },
    };
    expect((await settings(edit)).isError).toBeTrue();
    expect(
      (await settings(edit, context('guarded', { waitForToolApproval: async () => 'Allow once' })))
        .isError,
    ).toBeFalse();
    expect(events.map((e) => e.type)).toEqual(['desktop.settings.updated']);
    expect(loadAppearanceSettings()).toMatchObject({
      version: 2,
      font: 'lora',
      mode: 'light',
      zoom: 1.2,
      dark: { preset: 'nord', accent: 'amber', secondaryAccent: 'cyan' },
      light: { preset: 'mint', accent: 'custom', customAccent: { main: '#123456' } },
    });
    expect(
      JSON.parse(
        (await settings({ action: 'get', scope: 'appearance', keys: ['font', 'zoom'] })).output,
      ).settings,
    ).toEqual({ font: 'lora', zoom: 1.2 });
    for (const patch of [
      { dark: { preset: 'mint' } },
      { font: 'unknown' },
      { zoom: 12 },
      { light: { customBaseColor: 'url(example)' } },
      { mode: 'dark', permissions: {} },
    ]) {
      expect((await settings({ ...edit, patch }, context('yolo'))).isError).toBeTrue();
    }
    expect(events).toHaveLength(1);
  });
  test('navigation shortcuts merge by ID and preserve existing bindings and private welcome settings', async () => {
    saveWelcomePreferences({
      homeTitle: 'Title',
      suggestionPrompts: { private: 'confidential' },
      background: { source: 'private.png', fit: 'cover', position: 'center', opacity: 0.5 },
    });
    const edit = {
      action: 'update',
      scope: 'shortcuts',
      patch: { toggle_terminal: ['Mod', 'Shift', 'J'] },
    };
    expect((await settings(edit)).isError).toBeTrue();
    const locked = context('yolo');
    locked.permissionPolicy!.hostReadOnly = true;
    expect((await settings(edit, locked)).isError).toBeTrue();
    expect((await settings({ action: 'describe', scope: 'welcome' }, locked)).isError).toBeFalse();
    expect((await settings(edit, context('yolo'))).isError).toBeFalse();
    for (const patch of [
      { send: ['Mod', 'J'] },
      { settings: ['Mod', 'K'] },
      { settings: ['A'] },
      { fake: ['Mod', 'X'] },
    ]) {
      expect((await settings({ ...edit, patch }, context('yolo'))).isError).toBeTrue();
    }
    const change = await settings(
      {
        action: 'update',
        scope: 'welcome',
        patch: { suggestions: false, background: { opacity: 0.3 } },
      },
      context('yolo'),
    );
    expect(change.isError).toBeFalse();
    expect(change.output).not.toContain('private.png');
    expect(change.output).not.toContain('confidential');
    expect(
      (
        await settings(
          {
            action: 'update',
            scope: 'welcome',
            patch: { background: { source: 'https://example.com' } },
          },
          context('yolo'),
        )
      ).isError,
    ).toBeTrue();
    const saved = loadDesktopUiSettings();
    expect(saved.welcome).toMatchObject({
      homeTitle: 'Title',
      enabled: { suggestions: false },
      background: { source: 'private.png', opacity: 0.3 },
      suggestionPrompts: { private: 'confidential' },
    });
    expect(saved.shortcuts.find((s) => s.id === 'toggle_terminal')?.keys).toEqual([
      'Mod',
      'Shift',
      'J',
    ]);
    expect(saved.shortcuts.find((s) => s.id === 'settings')?.keys).toEqual(['Mod', ',']);
    expect(events.map((e) => e.type)).toEqual(['desktop.ui.updated', 'desktop.ui.updated']);
  });
});
