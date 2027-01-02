import { describe, expect, test } from 'bun:test';
import { initDb } from '../db';
import { MessageStore } from './message-store';
import { SessionStore } from './session-store';
import { forkSessionAtMessage } from '../services/session-fork-service';
import { updateSessionComposerControls } from '../services/session-composer-controls';

describe('authoritative recipient composer controls', () => {
  test('preserves all receiver parameters independently of approval posture and rejects stale edits', async () => {
    await initDb();
    const store = new SessionStore();
    const a = await store.create('local-user', 'Chat A');
    const b = await store.create('local-user', 'Chat B');
    await store.update(a.id, { agentOverrides: { permissionMode: 'ask' } });
    const first = await updateSessionComposerControls(store, a.id, 0, {
      provider: 'codex',
      model: 'astra',
      accountId: 'account-a',
      reasoningLevel: 'high',
      speedTier: 'priority',
      contextWindow: 128000,
      modelParameters: { temperature: 0.2 },
    });
    expect(first.composerControls?.revision).toBe(1);
    const second = await updateSessionComposerControls(store, a.id, 1, {
      provider: 'codex',
      model: 'sol',
      accountId: 'account-b',
      reasoningLevel: 'low',
      speedTier: null,
      contextWindow: 64000,
      modelParameters: { seed: 44 },
    });
    expect(second.composerControls?.revision).toBe(2);
    await expect(
      updateSessionComposerControls(store, a.id, 1, {
        provider: 'codex',
        model: 'stale',
        accountId: 'account-a',
      }),
    ).rejects.toThrow('changed');
    await expect(
      updateSessionComposerControls(store, a.id, 2, {
        provider: 'codex',
        model: 'malicious',
        permissionMode: 'yolo',
      } as never),
    ).rejects.toThrow('Unknown');
    expect((await new SessionStore().get(a.id))?.composerControls).toEqual(second.composerControls);
    expect((await store.get(a.id))?.agentOverrides?.permissionMode).toBe('ask');
    expect((await store.get(b.id))?.composerControls).toBeUndefined();
  });

  test('fork snapshots all composer params and subsequent edits are independent', async () => {
    await initDb();
    const store = new SessionStore();
    const source = await store.create('local-user', 'Parent');
    const parent = await updateSessionComposerControls(store, source.id, 0, {
      provider: 'codex',
      model: 'astra',
      accountId: 'acct-a',
      reasoningLevel: 'max',
      speedTier: 'priority',
      contextWindow: 128000,
      modelParameters: { seed: 42 },
    });
    await store.update(source.id, { agentOverrides: { permissionMode: 'ask' } });
    await new MessageStore().add(source.id, {
      id: 'composer-fork-pivot',
      sessionId: source.id,
      role: 'user',
      content: 'Parent context',
      createdAt: Date.now(),
    });
    const child = forkSessionAtMessage({
      sourceSessionId: source.id,
      messageId: 'composer-fork-pivot',
    }).session;
    expect(child.composerControls).toEqual(parent.composerControls);
    expect(child.agentOverrides?.permissionMode).toBe('ask');
    await updateSessionComposerControls(store, child.id, 1, {
      provider: 'codex',
      model: 'sol',
      accountId: 'acct-b',
    });
    expect((await store.get(source.id))?.composerControls).toEqual(parent.composerControls);
    expect((await store.get(child.id))?.composerControls?.accountId).toBe('acct-b');
  });
});
