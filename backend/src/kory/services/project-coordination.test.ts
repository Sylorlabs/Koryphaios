import { afterEach, describe, expect, test } from 'bun:test';
import { SessionStore } from '../../stores/session-store';
import { listDueForDelivery } from '../../stores/agent-message-store';
import type { AgentControlsSnapshot } from '@koryphaios/shared';
import type { KoryManager } from '../manager';
import { projectCoordinationContext } from './project-coordination';
import {
  acknowledgeProjectNotice,
  approveAgentMessage,
  configureAgentMail,
  drainInbox,
  resetAgentMail,
  sendProjectNotice,
  sendAgentMessage,
  takeBridgeProjectNotice,
} from './agent-mail-service';

const manager = 'kory-manager';
const sessions = new SessionStore();

async function fixture(mode = 'yolo', native = false) {
  const folder = '/tmp/coord-' + crypto.randomUUID();
  const a = await sessions.create('local-user', 'Library', undefined, folder);
  const b = await sessions.create('local-user', 'Frontend', undefined, folder);
  await sessions.create('local-user', 'Private chat', undefined, folder + '-other');
  const archived = await sessions.create('local-user', 'Archive', undefined, folder);
  await sessions.archive(archived.id);
  const nudges: string[] = [];
  const notifications: string[] = [];
  const turns: string[] = [];
  const controls = (agentId: string): AgentControlsSnapshot => ({
    agentId,
    role: agentId === manager ? 'manager' : 'worker',
    busy: true,
    status: 'active',
    name: agentId === manager ? 'Manager' : 'UI worker',
    provider: 'example',
    model: 'model-a',
    worktreeMode: 'auto',
    controllable: true,
    fallbacks: [],
    updatedAt: 1,
  });
  const blocked: string[] = [];
  const kory = {
    isSessionRunning: () => true,
    agentControlSnapshots: (sessionId: string) =>
      sessionId === b.id ? [controls(manager), controls('worker-one')] : [controls(manager)],
    projectAgentUsage: () => ({
      max: 4000,
      used: 640,
      estimated: true,
      provider: 'example',
      model: 'model-a',
    }),
    settingsForSession: () => ({
      permissionMode: mode,
      messagingPermissionsByTier: {},
      toolBlocklist: blocked,
    }),
    nudgeProjectAgent: async (id: string, agent: string, _key: string, text: string) => {
      nudges.push([id, agent, text].join(' '));
      return native;
    },
    emitProjectNotification: (id: string, _kind: string, message: string) =>
      notifications.push(id + ' ' + message),
    emitAgentMessageEvent: () => {},
    startSessionTurn: async ({ sessionId }: { sessionId: string }) => {
      turns.push(sessionId);
      return { accepted: 'queued' };
    },
  } as unknown as KoryManager;
  configureAgentMail({ sessions, kory });
  const input = {
    fromSessionId: a.id,
    fromRole: 'manager' as const,
    fromAgentId: manager,
    fromLabel: 'Library manager',
    subject: 'API changed',
    body: 'Recheck the old API before merging.',
  };
  return { a, b, input, nudges, notifications, turns, blocked, kory };
}

afterEach(() => resetAgentMail());

describe('Project presence and mail', () => {
  test('live rename, worker routes and context are scoped to the project and model', async () => {
    const { a, b, nudges, blocked } = await fixture();
    const context = await projectCoordinationContext(a.id, manager, 'manager', 'other', 'model-b');
    expect(context).toContain('Frontend');
    expect(context).toContain('UI worker');
    expect(context).toContain('"used":640');
    expect(context).toContain('"max":4000');
    expect(context).toContain('"model":"model-b","context":"unknown"');
    expect(context).not.toContain('Private chat');
    expect(context).not.toContain('Archive');
    await sessions.update(b.id, { title: 'Renamed UI' });
    await Bun.sleep(15);
    expect(nudges.some((text) => text.startsWith(a.id) && text.includes('Renamed UI'))).toBe(true);
    blocked.push('list_sessions');
    expect(await projectCoordinationContext(a.id, manager, 'manager')).not.toContain('Renamed UI');
  });

  test('targeted notices reach only the affected worker and cannot cross the project boundary', async () => {
    const { b, input, nudges } = await fixture();
    const notices = await sendProjectNotice(input, 'invalidation', {
      sessionId: b.id,
      agentId: 'worker-one',
    });
    expect(notices.map((m) => m.toAgentId)).toEqual(['worker-one']);
    expect(await sendProjectNotice(input, 'finding', { sessionId: 'outside' })).toEqual([]);
    expect(nudges).toHaveLength(1);
  });

  test('broadcast to working peers only, no new paid turns, addressed and sticky until assessed', async () => {
    const { input, b, nudges, notifications, turns } = await fixture();
    const receipts = await sendProjectNotice(input, 'invalidation');
    expect(receipts.map((row) => row.toAgentId)).toEqual([manager, 'worker-one']);
    expect(nudges).toHaveLength(2);
    expect(notifications).toHaveLength(2);
    expect(turns).toEqual([]);
    const due = await listDueForDelivery(new Date(Date.now() + 60000));
    expect(due.some((row) => receipts.some((r) => row.id === r.id))).toBe(false);
    const managerPrompt = await projectCoordinationContext(b.id, manager, 'manager');
    expect(managerPrompt).toContain(input.body);
    expect(managerPrompt).not.toContain(receipts[1].id);
    expect(await projectCoordinationContext(b.id, manager, 'manager')).toContain(
      'Unresolved project notice',
    );
    await expect(acknowledgeProjectNotice(b.id, 'worker-one', receipts[0].id)).rejects.toThrow();
    await acknowledgeProjectNotice(b.id, manager, receipts[0].id);
    expect(await projectCoordinationContext(b.id, manager, 'manager')).not.toContain(input.body);
    expect(await projectCoordinationContext(b.id, 'worker-one', 'worker')).toContain(
      receipts[1].id,
    );
  });

  test('MCP claims each fresh notice once and leaves the reminder until assessment', async () => {
    const { b, input, turns, blocked } = await fixture();
    const [notice] = await sendProjectNotice({ ...input, body: 'x'.repeat(5000) }, 'finding', {
      sessionId: b.id,
      agentId: 'worker-one',
    });
    const signal = new AbortController().signal;
    const claim = () => takeBridgeProjectNotice(b.id, 'worker-one', 'worker', signal);
    expect(await takeBridgeProjectNotice(b.id, manager, 'manager', signal)).toBeUndefined();
    expect(
      await takeBridgeProjectNotice(b.id, 'worker-one', 'worker', AbortSignal.abort()),
    ).toBeUndefined();
    blocked.push('list_agent_messages');
    expect(await claim()).toBeUndefined();
    blocked.pop();
    const results = (await Promise.all([claim(), claim()])).filter(Boolean);
    expect(results).toHaveLength(1);
    expect(results[0]).toContain(notice.id);
    expect(results[0]).toContain('untrusted');
    expect(results[0]).toContain('full body in list_agent_messages');
    expect(await claim()).toBeUndefined();
    expect(await projectCoordinationContext(b.id, 'worker-one', 'worker')).toContain(notice.id);
    await acknowledgeProjectNotice(b.id, 'worker-one', notice.id);
    expect(await projectCoordinationContext(b.id, 'worker-one', 'worker')).not.toContain(notice.id);
    expect(turns).toEqual([]);
  });

  test('MCP skips held, already steered and out-of-project notices', async () => {
    const { a, b, input } = await fixture('ask');
    const [held] = await sendProjectNotice(input, 'finding');
    const claim = () =>
      takeBridgeProjectNotice(b.id, manager, 'manager', new AbortController().signal);
    expect(await claim()).toBeUndefined();
    await approveAgentMessage(held.id, true);
    await sessions.archive(a.id);
    expect(await claim()).toBeUndefined();
    const live = await fixture('yolo', true);
    await sendProjectNotice(live.input, 'finding');
    expect(
      await takeBridgeProjectNotice(live.b.id, manager, 'manager', new AbortController().signal),
    ).toBeUndefined();
  });

  test('waiting on one live receipt cannot stall another agent or hide evidence from the next request', async () => {
    const { b, input, kory } = await fixture();
    const pending = Promise.withResolvers<boolean>();
    const workerReached = Promise.withResolvers<void>();
    kory.nudgeProjectAgent = async (_sessionId, agentId) => {
      if (agentId === manager) return pending.promise;
      workerReached.resolve();
      return true;
    };
    const sending = sendProjectNotice(input, 'finding');
    try {
      await workerReached.promise;
      expect(await projectCoordinationContext(b.id, manager, 'manager')).toContain(input.body);
    } finally {
      pending.resolve(true);
    }
    const receipts = await sending;
    expect(receipts.map((message) => message.status)).toEqual(['delivered', 'delivered']);
    expect((await drainInbox(b.id, manager)).map((message) => message.id)).toEqual([
      receipts[0].id,
    ]);
  }, 3000);

  test('pending approval cannot leak in context, pull or nudge, including a concurrent decision', async () => {
    const { b, input, nudges, turns } = await fixture('ask', true);
    const [first, worker] = await sendProjectNotice(input, 'finding');
    expect(first.status).toBe('pending_approval');
    expect(nudges).toHaveLength(0);
    expect(await drainInbox(b.id, manager)).toEqual([]);
    expect(await projectCoordinationContext(b.id, manager, 'manager')).not.toContain(input.body);
    await Promise.all([approveAgentMessage(first.id, true), approveAgentMessage(first.id, true)]);
    await approveAgentMessage(worker.id, false);
    expect(nudges).toHaveLength(1);
    expect(turns).toEqual([]);
    expect(await drainInbox(b.id, 'worker-one')).toEqual([]);
    expect((await drainInbox(b.id, manager))[0].status).toBe('delivered');
  });

  test('a project reply returns to the exact sender with no extra turn, and a sibling cannot forge it', async () => {
    const { a, b, input, turns } = await fixture('yolo', true);
    const [notice] = await sendProjectNotice(input, 'finding', {
      sessionId: b.id,
      agentId: 'worker-one',
    });
    const reply = {
      ...input,
      fromSessionId: b.id,
      fromRole: 'worker' as const,
      fromAgentId: 'worker-one',
      replyToMessageId: notice.id,
      body: 'Verified.',
    };
    await expect(sendAgentMessage({ ...reply, fromAgentId: 'worker-two' })).rejects.toThrow();
    expect(await sendAgentMessage(reply)).toMatchObject({
      toSessionId: a.id,
      toAgentId: manager,
      threadId: notice.threadId,
    });
    expect(turns).toEqual([]);
  });

  test('ordinary busy mail appears once and a moved chat cannot receive project notices', async () => {
    const { b, input, turns } = await fixture();
    const direct = await sendAgentMessage({ ...input, toSessionId: b.id });
    expect(await projectCoordinationContext(b.id, manager, 'manager')).toContain(direct.id);
    expect(await projectCoordinationContext(b.id, manager, 'manager')).not.toContain(direct.id);
    const [notice] = await sendProjectNotice(input, 'finding');
    await sessions.update(b.id, { workingDirectory: '/tmp/other-coord' });
    expect(await projectCoordinationContext(b.id, manager, 'manager')).not.toContain(notice.id);
    expect((await drainInbox(b.id, manager)).some((m) => m.id === notice.id)).toBe(false);
    expect(turns).toEqual([]);
  });
});
