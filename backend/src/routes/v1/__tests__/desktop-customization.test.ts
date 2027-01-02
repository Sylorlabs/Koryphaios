import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'desktop-ui-route-'));
const oldData = process.env.KORYPHAIOS_DATA_DIR;
const oldPath = process.env.KORYPHAIOS_DESKTOP_UI_SETTINGS_PATH;
const oldAppearance = process.env.KORYPHAIOS_APPEARANCE_SETTINGS_PATH;
process.env.KORYPHAIOS_APPEARANCE_SETTINGS_PATH = join(dir, 'appearance.json');
process.env.KORYPHAIOS_DATA_DIR = dir;
process.env.KORYPHAIOS_DESKTOP_UI_SETTINGS_PATH = join(dir, 'ui.json');

const { desktopUiRoutes } = await import('../desktop-ui');
const { localAuth } = await import('../../../auth/local-auth');
const { buildLocalBearerToken } = await import('../../../auth/local-route-auth');
const { saveVideoHistory, deleteVideoHistoryEntry } = await import('../../../images/video-history');
const { ManageDesktopUiTool } = await import('../../../tools/manage-desktop-ui');
const session = localAuth.createSession();
const headers = {
  Authorization: buildLocalBearerToken(session),
  'Content-Type': 'application/json',
};
const base = 'http://localhost/api/desktop-ui';
function post(action: string, revision: number, patch?: unknown) {
  return desktopUiRoutes.handle(
    new Request(base + '/customization', {
      method: 'POST',
      headers,
      body: JSON.stringify({ action, revision, patch }),
    }),
  );
}
afterAll(() => {
  localAuth.revokeSession(session.sessionId);
  if (oldData === undefined) delete process.env.KORYPHAIOS_DATA_DIR;
  else process.env.KORYPHAIOS_DATA_DIR = oldData;
  if (oldAppearance === undefined) delete process.env.KORYPHAIOS_APPEARANCE_SETTINGS_PATH;
  else process.env.KORYPHAIOS_APPEARANCE_SETTINGS_PATH = oldAppearance;
  if (oldPath === undefined) delete process.env.KORYPHAIOS_DESKTOP_UI_SETTINGS_PATH;
  else process.env.KORYPHAIOS_DESKTOP_UI_SETTINGS_PATH = oldPath;
  rmSync(dir, { recursive: true, force: true });
});

test('appearance controls use the same revision and undo path', async () => {
  const response = await post('apply', 0, { background: { kind: 'aquarium' } });
  expect(response.status).toBe(200);
  expect((await response.json()).data.customization.current.background.kind).toBe('aquarium');
  expect((await post('reset', 0)).status).toBe(409);
  const undo = await post('undo', 1);
  expect((await undo.json()).data.customization.current).toEqual({});
});
test('video IDs resolve only to authenticated local gallery media and omit prompts', async () => {
  const entry = await saveVideoHistory({
    videoBase64: Buffer.from('video-fixture').toString('base64'),
    mimeType: 'video/mp4',
    prompt: 'private prompt',
    provider: 'fixture',
    model: 'fixture',
    mode: 'generate',
  });
  if (!entry) throw new Error('Missing video fixture');
  try {
    const tool = new ManageDesktopUiTool();
    const ctx = { sessionId: 'test', agentId: 'kory', workingDirectory: dir };
    const list = await tool.run(ctx, {
      id: 'list',
      name: tool.name,
      input: { action: 'inspect', listVideos: true },
    });
    expect(list.output).toContain(entry.id);
    expect(list.output).not.toContain('private prompt');
    const patch = { background: { kind: 'video', historyId: entry.id } };
    expect(
      (await tool.run(ctx, { id: 'set', name: tool.name, input: { action: 'apply', patch } }))
        .isError,
    ).toBeFalse();
    const saved = (await (await desktopUiRoutes.handle(new Request(base, { headers }))).json()).data
      .customization;
    const reset = await post('apply', saved.revision, { background: null });
    expect((await reset.json()).data.customization.current.background).toBeUndefined();
    const missing = await post('apply', saved.revision + 1, {
      background: { kind: 'video', historyId: crypto.randomUUID() },
    });
    expect(missing.status).toBe(404);
    const selected = await post('apply', saved.revision + 1, patch);
    expect((await selected.json()).data.customization.current.background).toEqual(patch.background);
    const url = base + '/video/' + entry.id;
    expect((await desktopUiRoutes.handle(new Request(url))).status).toBe(401);
    const clip = await desktopUiRoutes.handle(new Request(url, { headers }));
    expect(clip.headers.get('content-type')).toContain('video/mp4');
    expect(await clip.text()).toBe('video-fixture');
  } finally {
    await deleteVideoHistoryEntry(entry.id);
  }
});

test('appearance picker and agent share fonts, zoom, independent palettes and the saved file', async () => {
  const { appearanceRoutes } = await import('../appearance');
  const { ManageSettingsTool } = await import('../../../tools/manage-settings');
  const url = 'http://localhost/api/appearance';
  const config = {
    version: 2,
    mode: 'system',
    font: 'playfair',
    zoom: 1.3,
    dark: { preset: 'nord', accent: 'gold', secondaryAccent: 'violet' },
    light: { preset: 'coffee', accent: 'amber', secondaryAccent: 'cyan' },
  };
  const write = (body: unknown) =>
    appearanceRoutes.handle(
      new Request(url, { method: 'PUT', headers, body: JSON.stringify(body) }),
    );
  expect((await write(config)).status).toBe(200);
  expect((await write({ ...config, font: 'unsupported' })).status).toBe(422);
  const tool = new ManageSettingsTool();
  const edit = await tool.run(
    { sessionId: 'test', agentId: 'kory', workingDirectory: dir },
    {
      name: tool.name,
      id: 'theme',
      input: { action: 'update', scope: 'appearance', patch: { dark: { accent: 'rose' } } },
    },
  );
  expect(edit.isError).toBeFalse();
  const response = await appearanceRoutes.handle(new Request(url, { headers }));
  expect((await response.json()).data).toMatchObject({
    ...config,
    dark: { ...config.dark, accent: 'rose' },
  });
});

test('all three procedural scenes persist through the real authenticated desktop settings route', async () => {
  const getSaved = async () =>
    (await (await desktopUiRoutes.handle(new Request(base, { headers }))).json()).data
      .customization;
  let saved = await getSaved();
  for (const kind of ['aurora', 'orbital', 'tidal']) {
    const response = await post('apply', saved.revision, { background: { kind } });
    expect(response.status).toBe(200);
    saved = await getSaved();
    expect(saved.current.background).toEqual({ kind });
  }
  expect(
    (await post('apply', saved.revision, { background: { kind: 'unrecognized-scene' } })).status,
  ).toBe(422);
  expect((await getSaved()).current.background).toEqual({ kind: 'tidal' });
  const reset = await post('apply', saved.revision, { background: null });
  expect(reset.status).toBe(200);
  expect((await getSaved()).current.background).toBeUndefined();
  const undo = await post('undo', saved.revision + 1);
  expect(undo.status).toBe(200);
  expect((await getSaved()).current.background).toEqual({ kind: 'tidal' });
});
