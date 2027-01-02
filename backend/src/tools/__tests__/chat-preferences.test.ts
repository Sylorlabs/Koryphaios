import { afterAll, beforeAll, expect, test } from 'bun:test';
import { getContext, setContext, type AppContext } from '../../context';
import { SessionStore } from '../../stores/session-store';
import { ManageSettingsTool } from '../manage-settings';
import type { ToolContext } from '../registry';

const store = new SessionStore();
const changes: unknown[] = [];
const tool = new ManageSettingsTool();
let original: AppContext | undefined;

beforeAll(() => {
  try {
    original = getContext();
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith('AppContext not initialized')))
      throw error;
  }
  setContext({
    sessions: store,
    wsManager: { broadcastEphemeral: (event: unknown) => changes.push(event) },
  } as unknown as AppContext);
});

afterAll(() => {
  if (original) setContext(original);
});

function invoke(sessionId: string, action: string, input: Record<string, unknown> = {}) {
  return tool.run(
    { sessionId, agentId: 'kory', callerRole: 'manager', workingDirectory: '.' } as ToolContext,
    { id: 'edit', name: 'manage_settings', input: { scope: 'chat', action, ...input } },
  );
}

test('the chat preference is scoped to the calling manager, saved and broadcast on change', async () => {
  const chat = await store.create('local', 'Current chat');
  const other = await store.create('local', 'Unrelated chat');
  expect(JSON.parse((await invoke(chat.id, 'describe')).output)).toEqual({
    chat: { busySendAction: ['steer', 'queue', 'interrupt'] },
  });
  const before = await invoke(chat.id, 'get');
  expect(JSON.parse(before.output)).toEqual({
    scope: 'chat',
    settings: { busySendAction: 'steer' },
  });
  const input = { patch: { busySendAction: 'queue' } };
  const change = await invoke(chat.id, 'update', input);
  expect(change.isError).toBe(false);
  expect(JSON.parse(change.output)).toEqual({ scope: 'chat', settings: input.patch });
  const saved = await store.getActive(chat.id);
  expect(saved?.busySendAction).toBe('queue');
  expect((await store.getActive(other.id))?.busySendAction).toBe('steer');
  expect(changes).toEqual([
    expect.objectContaining({
      sessionId: chat.id,
      type: 'session.updated',
      payload: { session: saved },
    }),
  ]);
  expect((await invoke(chat.id, 'update', input)).isError).toBe(false);
  expect(changes).toHaveLength(1);
  expect((await store.getActive(chat.id))?.version).toBe(saved?.version);
});

test('a chat edit cannot retarget, widen permissions, edit archived chats or race an owner update', async () => {
  const chat = await store.create('local', 'Guarded');
  const originalVersion = chat.version;
  for (const input of [
    { sessionId: 'another-chat', patch: { busySendAction: 'queue' } },
    { patch: { busySendAction: 'queue', agentOverrides: { permissionMode: 'yolo' } } },
    { patch: { busySendAction: 'retry' } },
    { patch: {} },
  ]) {
    expect((await invoke(chat.id, 'update', input)).isError).toBe(true);
  }
  expect((await store.get(chat.id))?.version).toBe(originalVersion);
  const originalGet = store.getActive;
  store.getActive = async (id) => {
    const snapshot = await originalGet.call(store, id);
    await store.update(id, { busySendAction: 'queue' });
    return snapshot;
  };
  const edit = () => invoke(chat.id, 'update', { patch: { busySendAction: 'interrupt' } });
  try {
    const race = await edit();
    expect(race.isError).toBe(true);
    expect(race.output).toContain('changed');
  } finally {
    store.getActive = originalGet;
  }
  await store.archive(chat.id);
  expect((await edit()).isError).toBe(true);
  expect((await store.get(chat.id))?.busySendAction).toBe('queue');
});
