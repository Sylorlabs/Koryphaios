import { beforeAll, describe, expect, test } from 'bun:test';
import { createEmptyFallbackChain } from '@koryphaios/shared';
import { initDb } from '../db';
import { SessionStore } from './session-store';

const sessions = new SessionStore();
const chain = {
  ...createEmptyFallbackChain(),
  steps: [{ provider: 'custom:backup', model: 'scripted' }],
};

beforeAll(async () => {
  await initDb();
});

describe('per-chat fallback chain persistence', () => {
  test('survives a read after saving, alongside other chat settings', async () => {
    const chat = await sessions.create('local-user', 'Fallback chat');
    await sessions.update(chat.id, { agentOverrides: { fallbackChain: chain } });
    expect((await sessions.get(chat.id))?.agentOverrides?.fallbackChain).toEqual(chain);
    const current = (await sessions.get(chat.id))!;
    await sessions.update(chat.id, {
      agentOverrides: { ...current.agentOverrides, permissionMode: 'yolo' },
    });
    expect((await sessions.get(chat.id))?.agentOverrides?.fallbackChain).toEqual(chain);
  });

  test('keeps an empty chain, and drops it only when it is removed', async () => {
    const chat = await sessions.create('local-user', 'No fallbacks');
    await sessions.update(chat.id, {
      agentOverrides: { fallbackChain: createEmptyFallbackChain() },
    });
    expect((await sessions.get(chat.id))?.agentOverrides?.fallbackChain?.steps).toEqual([]);
    await sessions.update(chat.id, { agentOverrides: {} });
    expect((await sessions.get(chat.id))?.agentOverrides?.fallbackChain).toBeUndefined();
  });
});
