import { describe, expect, test } from 'bun:test';
import { agentSteeringStore } from './agent-steering-store';

describe('AgentSteeringStore', () => {
  test('queues, edits, reorders, claims, and terminalizes steering independently per agent', async () => {
    const sessionId = `steering-${crypto.randomUUID()}`;
    const first = await agentSteeringStore.enqueue({
      sessionId,
      agentId: 'worker-a',
      content: 'first',
    });
    const second = await agentSteeringStore.enqueue({
      sessionId,
      agentId: 'worker-a',
      content: 'second',
    });
    await agentSteeringStore.enqueue({ sessionId, agentId: 'worker-b', content: 'other worker' });

    expect(
      (await agentSteeringStore.list(sessionId, 'worker-a')).map((item) => item.content),
    ).toEqual(['first', 'second']);
    await agentSteeringStore.edit(second.id, 'edited second');
    await agentSteeringStore.reorder(second.id, first.id);
    expect(
      (await agentSteeringStore.list(sessionId, 'worker-a')).map((item) => item.content),
    ).toEqual(['edited second', 'first']);

    const claimed = await agentSteeringStore.claimNext(sessionId, 'worker-a');
    expect(claimed).toMatchObject({ id: second.id, status: 'dispatching' });
    await agentSteeringStore.updateStatus(second.id, 'completed');
    expect((await agentSteeringStore.list(sessionId, 'worker-b'))[0]?.content).toBe('other worker');
    await agentSteeringStore.remove(first.id);
    expect(
      (await agentSteeringStore.list(sessionId, 'worker-a')).find((item) => item.id === first.id),
    ).toBeUndefined();
  });

  test('a delayed dispatch update cannot resurrect a terminal, dismissed or native pending command', async () => {
    const sessionId = 'status-fence-' + crypto.randomUUID();
    const agentId = 'kory-manager';
    const row = await agentSteeringStore.enqueue({
      sessionId,
      agentId,
      content: 'Correction',
      initialStatus: 'dispatching',
    });
    expect(agentSteeringStore.beginNative(row.id)).toBe(true);
    expect(await agentSteeringStore.updateStatus(row.id, 'failed')).toBeNull();
    expect(agentSteeringStore.delivery(row.id, 'uncertain')).toBe(true);
    expect(await agentSteeringStore.updateStatus(row.id, 'running')).toBeNull();
    agentSteeringStore.dismiss(sessionId, agentId, row.id);
    expect(await agentSteeringStore.updateStatus(row.id, 'completed')).toBeNull();
    expect((await agentSteeringStore.getById(row.id))?.status).toBe('cancelled');
    expect(agentSteeringStore.delivery(row.id, 'delivered')).toBe(false);
  });

  test('immediate dispatching steers never queue visibly and block claimNext from jumping ahead', async () => {
    const sessionId = `steering-dispatch-${crypto.randomUUID()}`;
    const queued = await agentSteeringStore.enqueue({
      sessionId,
      agentId: 'kory-manager',
      content: 'earlier queued item',
    });
    const urgent = await agentSteeringStore.enqueue({
      sessionId,
      agentId: 'kory-manager',
      content: 'steer now item',
      initialStatus: 'dispatching',
    });

    expect(urgent.status).toBe('dispatching');
    // Background drain must not claim the earlier queued item ahead of the
    // immediate steer handoff.
    expect(await agentSteeringStore.claimNext(sessionId, 'kory-manager')).toBeNull();
    expect(await agentSteeringStore.claimById(urgent.id)).toBeNull();
    expect(agentSteeringStore.handoff(sessionId, urgent.agentId, urgent.id)).toMatchObject({
      id: urgent.id,
      status: 'dispatching',
    });

    await agentSteeringStore.updateStatus(urgent.id, 'running');
    const next = await agentSteeringStore.claimNext(sessionId, 'kory-manager');
    expect(next).toMatchObject({ id: queued.id, status: 'dispatching' });

    await agentSteeringStore.updateStatus(urgent.id, 'completed');
    await agentSteeringStore.updateStatus(queued.id, 'completed');
  });

  test('discovers only reviewable worker IDs in the requested session', async () => {
    const sessionId = `steering-recovery-${crypto.randomUUID()}`;
    const otherSessionId = `${sessionId}-other`;
    const hold = async (targetSessionId: string, agentId: string, id?: string) => {
      const row = await agentSteeringStore.enqueue({
        sessionId: targetSessionId,
        agentId,
        id,
        content: 'Review this message',
        initialStatus: 'dispatching',
      });
      agentSteeringStore.hold(row.id, 'worker_thread_unavailable');
      return row.id;
    };
    const first = await hold(sessionId, 'worker-a');
    const second = await hold(sessionId, 'worker-a');
    await hold(sessionId, 'kory-manager');
    await hold(sessionId, 'worker-internal', `hoststeer_${sessionId}_internal`);
    await hold(otherSessionId, 'worker-b');
    await agentSteeringStore.enqueue({ sessionId, agentId: 'worker-live', content: 'Queued' });

    expect(agentSteeringStore.unavailableWorkerIds(sessionId)).toEqual(['worker-a']);
    expect(agentSteeringStore.unavailableWorkerIds(otherSessionId)).toEqual(['worker-b']);
    agentSteeringStore.dismiss(sessionId, 'worker-a', first);
    expect(agentSteeringStore.unavailableWorkerIds(sessionId)).toEqual(['worker-a']);
    agentSteeringStore.dismiss(sessionId, 'worker-a', second);
    expect(agentSteeringStore.unavailableWorkerIds(sessionId)).toEqual([]);
  });
});
