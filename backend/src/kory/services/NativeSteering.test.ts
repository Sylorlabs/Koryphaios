import { describe, test, expect } from 'bun:test';
import { agentSteeringStore as store } from '../../stores/agent-steering-store';
import { SessionRuntime } from './SessionRuntime';
import { bindSteering, canSteer, deliverSteer } from './NativeSteering';
import type { ProviderSteeringHandle } from '../../providers/types';

const queue = (agentId = 'kory-manager') => {
  const sessionId = 'delivery-' + crypto.randomUUID();
  const input = {
    sessionId,
    agentId,
    inputHash: 'fingerprint',
    payload: '{"secret":"private input"}',
  };
  const runtime = new SessionRuntime();
  const events: string[] = [];
  const confirmed: string[] = [];
  const open = (steer: ProviderSteeringHandle['steer'], runId = 'active') => {
    const target = {
      runId,
      provider: 'codex',
      model: 'chosen',
      responseId: 'answer-' + runId,
      record: (id: string, content: string) => events.push(id + '=' + content),
    };
    const set = bindSteering(runtime, agentId, sessionId, target);
    set({ steer });
    return { target, set };
  };
  const claim = () => store.claimNext(sessionId, agentId);
  const snapshot = () => store.snapshot(sessionId, agentId);
  const send = async (content: string, runId = 'active') => {
    const command = await store.enqueue({
      ...input,
      content,
      initialStatus: 'dispatching',
      priority: true,
    });
    const delivery = await deliverSteer(
      runtime,
      agentId,
      command,
      runtime.steeringTargets.get(agentId),
      runId || undefined,
      async () => {},
      async () => {
        confirmed.push(content);
      },
    );
    return { command, delivery };
  };
  return { input, open, events, send, claim, snapshot, confirmed };
};

for (const lane of ['kory-manager', 'worker-a']) {
  describe('steering delivery for ' + lane, () => {
    test('only a matching owner can consume a steer, late and unsupported commands stay FIFO before queued tasks', async () => {
      const { input, open, events, send, claim, snapshot } = queue(lane);
      await store.enqueue({ ...input, content: 'normal' });
      const old = open(async () => {
        throw new Error('old target');
      });
      open(async ({ onDelivered }) => {
        onDelivered?.();
        return 'delivered';
      }, 'successor');
      old.set(null);
      expect((await send('late', 'active')).delivery).toBe('late');
      expect((await send('unseen', '')).delivery).toBe('late');
      const { command, delivery } = await send('confirmed', 'successor');
      expect(delivery).toBe('delivered');
      expect(events).toEqual([command.id + '=confirmed']);
      expect(store.payload(command.id)).toBeNull();
      expect(
        store.corrections(input.sessionId, ['answer-successor']).get('answer-successor'),
      ).toEqual(['confirmed']);
      expect(store.corrections('other', ['answer-successor']).size).toBe(0);
      const { set } = open(async () => 'unsupported');
      set(null);
      expect((await send('unsupported')).delivery).toBe('unsupported');
      expect(JSON.stringify(snapshot())).not.toContain('private input');
      for (const content of ['late', 'unseen', 'unsupported', 'normal']) {
        const row = await claim();
        expect(row?.content).toBe(content);
        await store.updateStatus(row!.id, 'completed');
      }
      expect(await claim()).toBeNull();
    });

    test('a delayed input item reconciles ambiguous delivery once and invalidates an old Retry', async () => {
      const { input, open, events, send, snapshot, confirmed } = queue(lane);
      let confirm: (() => void) | undefined;
      open(async ({ onAccepted, onDelivered }) => {
        onAccepted?.();
        confirm = onDelivered;
        throw new Error('transport closed');
      });
      const { command, delivery } = await send('clarification');
      expect(delivery).toBe('uncertain');
      const { revision } = snapshot();
      expect(snapshot().commands[0]?.status).toBe('uncertain');
      expect(confirmed).toEqual([]);
      confirm!();
      confirm!();
      await Promise.resolve();
      expect(confirmed).toEqual(['clarification']);
      expect(events).toEqual([command.id + '=clarification']);
      expect(snapshot().commands).toEqual([]);
      expect(() => store.retry(input.sessionId, lane, command.id, revision)).toThrow();
    });

    test('Stop prevents an automatic claim but permits a new direct send, until another Stop', async () => {
      const { input, claim, snapshot } = queue(lane);
      const saved = await store.enqueue({ ...input, content: 'keep me' });
      store.setPaused(input.sessionId, lane, true);
      expect(await claim()).toBeNull();
      const direct = await store.enqueue({ ...input, content: 'now', bypassPause: true });
      expect((await claim())?.id).toBe(direct.id);
      expect(store.canDispatch(direct.id)).toBe(true);
      store.setPaused(input.sessionId, lane, true);
      expect(store.canDispatch(direct.id)).toBe(false);
      await store.updateStatus(direct.id, 'cancelled');
      expect(snapshot().paused).toBe(true);
      expect(await claim()).toBeNull();
      store.setPaused(input.sessionId, lane, false, snapshot().revision);
      expect((await claim())?.id).toBe(saved.id);
      await store.updateStatus(saved.id, 'completed');
    });

    test('revoked linked work remains held and can only be retried with a renewed grant', async () => {
      const { input, snapshot } = queue(lane);
      const { id } = await store.enqueue({
        ...input,
        content: 'run remotely',
        initialStatus: 'dispatching',
        payload: JSON.stringify({ linkedGrantId: 'old', accountId: 'a', speedTier: 'priority' }),
      });
      store.hold(id, 'Reconnect the device.');
      const revision = snapshot().revision;
      expect(() => store.retry(input.sessionId, lane, id, revision)).toThrow('linked device');
      expect(() => store.retry('other', lane, id, undefined, 'new')).toThrow();
      store.retry(input.sessionId, lane, id, revision, 'new');
      expect(JSON.parse(store.payload(id)!)).toEqual({
        linkedGrantId: 'new',
        accountId: 'a',
        speedTier: 'priority',
      });
      expect(() => store.retry(input.sessionId, lane, id, revision, 'new')).toThrow();
      await store.remove(id);
    });
  });
}

test('startup separates unstarted claims from accepted native delivery and preserves paused queues', async () => {
  const { input, claim, snapshot } = queue();
  const held = await store.enqueue({
    ...input,
    content: 'possibly delivered',
    initialStatus: 'dispatching',
  });
  store.beginNative(held.id);
  store.accepted(held.id);
  const ready = await store.enqueue({
    ...input,
    id: `usrsteer_${input.sessionId}_unstarted`,
    payload: JSON.stringify({
      sessionId: input.sessionId,
      source: 'user',
      sourceCommandId: 'unstarted',
    }),
    content: 'unstarted',
    initialStatus: 'dispatching',
  });
  store.setPaused(input.sessionId, input.agentId, true);
  await store.resetInterruptedClaims();
  expect((await store.getById(held.id))?.status).toBe('uncertain');
  expect((await store.getById(ready.id))?.status).toBe('queued');
  expect(snapshot().paused).toBe(true);
  expect(await claim()).toBeNull();
  store.setPaused(input.sessionId, input.agentId, false);
  expect((await claim())?.id).toBe(ready.id);
  await store.updateStatus(ready.id, 'completed');
  expect(await claim()).toBeNull();
});

test('only text corrections compatible with the current provider invocation can steer', () => {
  const { open } = queue();
  const { target } = open(async () => 'delivered');
  const options = {
    accountId: 'A',
    contextWindow: 4096,
    interactionMode: 'act' as const,
    reasoningLevel: 'high',
    fastMode: true,
    modelParameters: { temperature: 0.7, top_p: 0.6 },
  };
  const active = { ...target, options, linkedGrantId: 'device' };
  expect(canSteer(active, {}, 'device')).toBe(true);
  expect(
    canSteer(
      active,
      {
        ...options,
        preferredModel: 'codex:chosen',
        modelParameters: { top_p: 0.6, temperature: 0.7 },
      },
      'device',
    ),
  ).toBe(true);
  expect(canSteer(active, {}, 'other')).toBe(false);
  for (const change of [
    { accountId: 'B' },
    { interactionMode: 'plan' as const },
    { reasoningLevel: 'medium' },
    { contextWindow: 8192 },
    { fastMode: false },
    { modelParameters: { temperature: 0.8 } },
    { preferredModel: 'other:chosen' },
    { preferredModel: 'codex:other' },
  ]) {
    expect(canSteer(active, change, 'device')).toBe(false);
  }
});
