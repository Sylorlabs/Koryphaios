import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_AGENT_SETTINGS } from '../../agent-settings';
import { getContext, setContext, type AppContext } from '../../context';
import { loadDesktopUiSettings, saveWelcomePreferences } from '../../desktop-ui-settings';
import {
  getEnforcedCaps,
  setEnforcedCaps,
  type EnforcedSpendCap,
} from '../../security/spend-caps-enforced';
import { ManageSettingsTool } from '../manage-settings';
import { readSpendCapStatus, GetUsageSummaryTool } from '../cost-awareness';
import { resolveToolPermissionPolicy } from '../permission-policy';
import { ToolRegistry, type ToolContext } from '../registry';
import { desktopUiRoutes } from '../../routes/v1/desktop-ui';
import { localAuth } from '../../auth/local-auth';
import { buildLocalBearerToken } from '../../auth/local-route-auth';

const previousPath = process.env.KORYPHAIOS_DESKTOP_UI_SETTINGS_PATH;
const root = mkdtempSync(join(tmpdir(), 'billing-settings-'));
const events: string[] = [];
const registry = new ToolRegistry();
registry.register(new ManageSettingsTool());
let original: AppContext | undefined;
let caps: EnforcedSpendCap;
const connected = {
  openrouter: { apiKey: 'private-data' },
  'custom:one': { baseUrl: 'private-url' },
};
beforeAll(async () => {
  try {
    original = getContext();
  } catch (error) {
    // A standalone isolated test starts before the server installs its context.
    if (!(error instanceof Error && error.message.startsWith('AppContext not initialized')))
      throw error;
  }
  process.env.KORYPHAIOS_DESKTOP_UI_SETTINGS_PATH = join(root, 'settings.json');
  setContext({
    wsManager: { broadcast: (event: { type: string }) => events.push(event.type) },
    providers: { getBillingConfigs: () => connected },
  } as unknown as AppContext);
  caps = await getEnforcedCaps();
});
afterAll(async () => {
  await setEnforcedCaps(caps);
  if (original) setContext(original);
  if (previousPath) process.env.KORYPHAIOS_DESKTOP_UI_SETTINGS_PATH = previousPath;
  else delete process.env.KORYPHAIOS_DESKTOP_UI_SETTINGS_PATH;
  rmSync(root, { recursive: true, force: true });
});

function request(
  input: Record<string, unknown>,
  mode: 'guarded' | 'yolo' = 'guarded',
  overrides: Partial<ToolContext> = {},
) {
  return registry.execute(
    {
      sessionId: 'billing-test',
      agentId: 'manager',
      callerRole: 'manager',
      workingDirectory: root,
      permissionPolicy: resolveToolPermissionPolicy({
        ...DEFAULT_AGENT_SETTINGS,
        permissionMode: mode,
      }),
      validateToolInput: true,
      ...overrides,
    },
    { id: 'request', name: 'manage_settings', input },
  );
}

test('manager and desktop share billing filters. Migration cannot undo later edits', async () => {
  const route = 'http://localhost/api/desktop-ui/billing';
  const session = localAuth.createSession();
  const put = async (body: unknown) =>
    desktopUiRoutes.handle(
      new Request(route, {
        method: 'PUT',
        headers: {
          Authorization: buildLocalBearerToken(session),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
    );
  try {
    saveWelcomePreferences({ homeTitle: 'Preserved' });
    expect((await put({ migrateOnly: true, excludedProviders: ['OpenRouter'] })).status).toBe(200);
    const info = await request({ action: 'get', scope: 'billing' });
    expect(info.output).not.toContain('private-');
    expect(JSON.parse(info.output).settings.providers).toEqual({
      openrouter: false,
      'custom:one': true,
    });
    const edit = {
      action: 'update',
      scope: 'billing',
      patch: {
        providers: { openrouter: true, 'custom:one': false },
        viewMode: 'limits',
        showSubscriptionApiEquivalent: false,
      },
    };
    expect((await request(edit)).isError).toBeTrue();
    const approved = await request(edit, 'guarded', {
      waitForToolApproval: async () => 'Allow once',
    });
    expect(approved.isError).toBeFalse();
    expect(approved.output).not.toContain('private-');
    const migrated = await put({ migrateOnly: true, excludedProviders: [] });
    expect((await migrated.json()).data).toEqual({
      excludedProviders: ['custom:one'],
      viewMode: 'limits',
      showSubscriptionApiEquivalent: false,
    });
    expect(loadDesktopUiSettings().welcome.homeTitle).toBe('Preserved');
    expect(events).toContain('desktop.ui.updated');
    for (const patch of [
      { providers: { not_connected: false } },
      { viewMode: 'unknown' },
      { providers: { openrouter: 'no' } },
      { apiKey: 'test' },
      { pay: true },
      { permissionMode: 'yolo' },
    ]) {
      expect((await request({ ...edit, patch }, 'yolo')).isError).toBeTrue();
    }
    expect((await put({ viewMode: 'tokens' })).status).toBe(200);
    expect(loadDesktopUiSettings().billing).toMatchObject({
      viewMode: 'tokens',
      excludedProviders: ['custom:one'],
    });
    expect((await put({ viewMode: 'unknown' })).status).toBe(422);
    const report = await new GetUsageSummaryTool(getContext().providers, undefined, {
      rows: () => [],
      budget: async () => null,
      spendCap: async () => null,
    }).run(
      { sessionId: 'billing-test', workingDirectory: root },
      { id: 'usage', name: 'get_usage_summary', input: {} },
    );
    expect(JSON.parse(report.output).billingDisplay).toMatchObject({
      viewMode: 'tokens',
      filtersAppliedToThisReport: false,
      excludedProviders: ['custom:one'],
    });
    expect(report.output).not.toContain('private-');
  } finally {
    localAuth.revokeSession(session.sessionId);
  }
});

test('limits use integer USD cents, the enforced cap service and regular permission modes', async () => {
  const edit = {
    action: 'update',
    scope: 'spendCaps',
    patch: { enabled: true, action: 'block', globalDailyCents: 1234, perRequestCents: 20 },
  };
  const describe = await request({ action: 'describe', scope: 'spendCaps' });
  expect(JSON.parse(describe.output).spendCaps.hint).toContain('USD cents');
  expect((await request(edit)).isError).toBeTrue();
  expect((await request(edit, 'yolo', { callerRole: 'worker' })).isError).toBeTrue();
  expect((await request(edit, 'yolo')).isError).toBeFalse();
  expect(events).toContain('system.info');
  expect(await getEnforcedCaps()).toMatchObject(edit.patch);
  expect((await readSpendCapStatus(undefined)).limitsUsd).toMatchObject({
    globalDaily: 12.34,
    perRequest: 0.2,
  });
  for (const patch of [
    { globalDailyCents: -1 },
    { globalDailyCents: 2.5 },
    { globalDailyCents: '25' },
    { globalDailyCents: 1000001 },
    { currency: 'EUR' },
    { action: 'resume' },
    { enabled: true, charge: 99 },
  ]) {
    expect((await request({ ...edit, patch }, 'yolo')).isError).toBeTrue();
  }
  expect(await getEnforcedCaps()).toMatchObject(edit.patch);
});

test('account notes use manager permissions, the original account and an exact note id', async () => {
  const scope = 'providerMemory';
  const get = () => request({ action: 'get', scope, keys: ['openrouter'] });
  const first = await get();
  expect(first.isError).toBeFalse();
  expect(first.output).not.toMatch(/private-|custom:one/);
  const { accountRef } = JSON.parse(first.output).settings.openrouter;
  const patch = {
    provider: 'openrouter',
    accountRef,
    body: 'Keep this subscription for review. private-data',
  };
  const edit = { action: 'update', scope, patch };
  expect((await request(edit)).isError).toBeTrue();
  expect((await request(edit, 'yolo', { callerRole: 'worker' })).isError).toBeTrue();
  expect(
    (await request({ ...edit, patch: { ...patch, source: 'api' } }, 'yolo')).isError,
  ).toBeTrue();
  const saved = await request(edit, 'yolo');
  expect(saved.isError).toBeFalse();
  expect(saved.output).not.toContain('private-data');
  expect(events).toContain('desktop.settings.updated');
  const notes = JSON.parse((await get()).output).settings.openrouter.notes;
  expect(notes).toHaveLength(1);
  expect(notes[0]).toMatchObject({
    source: 'agent',
    body: 'Keep this subscription for review. [redacted]',
  });
  const drop = { ...edit, patch: { ...patch, id: notes[0].id, body: '' } };
  connected.openrouter.apiKey = 'different-key';
  try {
    expect((await request(edit, 'yolo')).isError).toBeTrue();
    expect((await request(drop, 'yolo')).isError).toBeTrue();
    expect(JSON.parse((await get()).output).settings.openrouter.notes).toEqual([]);
  } finally {
    connected.openrouter.apiKey = 'private-data';
  }
  expect((await request(drop, 'yolo')).isError).toBeFalse();
  expect((await request(drop, 'yolo')).isError).toBeTrue();
  expect(JSON.parse((await get()).output).settings.openrouter.notes).toEqual([]);
});
