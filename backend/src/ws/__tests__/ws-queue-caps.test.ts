import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { ServerWebSocket } from 'bun';
import { OrderedEventLog, setOrderedEventLogForTests } from '../ordered-event-log';
import { WSManager, type WSClientData } from '../ws-manager';

function createLog(): { sqlite: Database; log: OrderedEventLog } {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE session_event_cursors (
      session_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL DEFAULT 1,
      next_sequence INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL
    );
    CREATE TABLE ordered_session_events (
      event_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, epoch INTEGER NOT NULL,
      sequence INTEGER NOT NULL, timestamp INTEGER NOT NULL, type TEXT NOT NULL,
      agent_id TEXT, parent_sequence INTEGER, payload TEXT NOT NULL,
      dispatched INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
      UNIQUE(session_id, epoch, sequence), UNIQUE(session_id, event_id)
    );
    CREATE TABLE session_event_causes (
      session_id TEXT NOT NULL, epoch INTEGER NOT NULL, cause_key TEXT NOT NULL,
      sequence INTEGER NOT NULL, PRIMARY KEY(session_id, epoch, cause_key)
    );
  `);
  return { sqlite, log: new OrderedEventLog(sqlite) };
}

const managers: WSManager[] = [];
const databases: Database[] = [];
afterEach(() => {
  for (const manager of managers.splice(0)) manager.shutdown();
  setOrderedEventLogForTests(null);
  for (const database of databases.splice(0)) database.close();
});

function setup() {
  const { sqlite, log } = createLog();
  databases.push(sqlite);
  setOrderedEventLogForTests(log);
  const manager = new WSManager();
  managers.push(manager);
  return { manager };
}

// Matches ws-manager.ts: BACKPRESSURE_THRESHOLD (64KiB) and
// DELTA_BACKPRESSURE_THRESHOLD (4MiB).
const BACKPRESSURE_THRESHOLD = 64 * 1024;
const DELTA_HIGH = 4 * 1024 * 1024;
// Matches MAX_PENDING_TERMINAL_EVENTS_PER_CLIENT / MAX_DELIVERY_QUEUED_EVENTS_PER_CLIENT.
const TERMINAL_CAP = 500;
const DELIVERY_CAP = 1000;

function socket(id: string, sent: string[], buffered: { value: number }) {
  return {
    data: { id },
    readyState: 1,
    send: (value: string) => sent.push(value),
    close: () => {},
    getBufferedAmount: () => buffered.value,
  } as unknown as ServerWebSocket<WSClientData>;
}

function closingSocket(
  id: string,
  sent: string[],
  buffered: { value: number },
  closes: Array<{ code?: number; reason?: string }>,
) {
  return {
    data: { id },
    readyState: 1,
    send: (value: string) => sent.push(value),
    close: (code?: number, reason?: string) => {
      closes.push({ code, reason });
    },
    getBufferedAmount: () => buffered.value,
  } as unknown as ServerWebSocket<WSClientData>;
}

describe('per-client queue caps', () => {
  test('a client that exceeds the terminal backlog cap is closed and removed; other clients are unaffected', () => {
    const { manager } = setup();

    const stuckSent: string[] = [];
    const closes: Array<{ code?: number; reason?: string }> = [];
    const stuck = closingSocket('stuck', stuckSent, { value: BACKPRESSURE_THRESHOLD + 1 }, closes);
    const healthySent: string[] = [];
    const healthy = socket('healthy', healthySent, { value: 0 });
    manager.add(stuck);
    manager.add(healthy);
    const stuckClient = (manager as any).clients.get('stuck');

    const events = TERMINAL_CAP + 1;
    for (let i = 0; i < events; i++) {
      manager.broadcast({
        type: 'stream.complete',
        timestamp: i,
        sessionId: 'session-1',
        payload: { agentId: 'kory-manager' },
      });
    }

    // The over-cap client is closed with a reconnect-inviting code and removed
    // through the same path as any other close.
    expect(closes).toEqual([{ code: 1013, reason: 'Client backlog exceeded cap' }]);
    expect((manager as any).clients.has('stuck')).toBe(false);
    expect(manager.clientCount).toBe(1);
    // Its queues are dropped with it — nothing keeps growing after removal.
    expect(stuckClient.pendingTerminalEvents).toHaveLength(0);
    expect(stuckClient.deliveryQueue).toHaveLength(0);
    expect(stuckClient.subscribedSessions.size).toBe(0);

    // The healthy client received every event, in order.
    expect(healthySent).toHaveLength(events);
    const delivered = healthySent.map((v) => JSON.parse(v));
    expect(delivered.every((m) => m.type === 'stream.complete')).toBe(true);
    expect(delivered.map((m) => m.sequence)).toEqual(
      Array.from({ length: events }, (_, i) => i + 1),
    );

    // Broadcasts after the drop still work for remaining clients.
    manager.broadcast({
      type: 'stream.complete',
      timestamp: events,
      sessionId: 'session-1',
      payload: { agentId: 'kory-manager' },
    });
    expect(healthySent).toHaveLength(events + 1);
    expect(stuckSent).toHaveLength(0);
  });

  test('a client that exceeds the delivery-queue cap is dropped while a peer keeps receiving', () => {
    const { manager } = setup();

    const stuckSent: string[] = [];
    const closes: Array<{ code?: number; reason?: string }> = [];
    const stuck = closingSocket('stuck', stuckSent, { value: DELTA_HIGH + 1 }, closes);
    const healthySent: string[] = [];
    manager.add(stuck);
    manager.add(socket('healthy', healthySent, { value: 0 }));

    const events = DELIVERY_CAP + 1;
    for (let i = 0; i < events; i++) {
      manager.broadcast({
        type: 'stream.delta',
        timestamp: i,
        sessionId: 'session-1',
        payload: { agentId: 'kory', messageId: 'turn-1', content: 'x' },
      });
    }

    // Deltas merged into one run: the cap counts underlying messages, not entries.
    expect(closes).toEqual([{ code: 1013, reason: 'Client backlog exceeded cap' }]);
    expect((manager as any).clients.has('stuck')).toBe(false);
    expect(healthySent).toHaveLength(events);
  });

  test('backlog-cap enforcement never throws on a broken socket and still removes the client', () => {
    const { manager } = setup();

    const broken = {
      data: { id: 'broken' },
      readyState: 1,
      send: () => {
        throw new Error('send exploded');
      },
      close: () => {
        throw new Error('close exploded');
      },
      getBufferedAmount: () => BACKPRESSURE_THRESHOLD + 1,
    } as unknown as ServerWebSocket<WSClientData>;
    const healthySent: string[] = [];
    manager.add(broken);
    manager.add(socket('healthy', healthySent, { value: 0 }));

    // The broadcast loop must survive a socket that throws on close.
    expect(() => {
      for (let i = 0; i < TERMINAL_CAP + 1; i++) {
        manager.broadcast({
          type: 'stream.complete',
          timestamp: i,
          sessionId: 'session-1',
          payload: { agentId: 'kory-manager' },
        });
      }
    }).not.toThrow();

    // close() threw, but the client is still removed — a socket that throws on
    // close cannot be delivered to anyway.
    expect((manager as any).clients.has('broken')).toBe(false);
    expect(healthySent).toHaveLength(TERMINAL_CAP + 1);
  });

  test('a socket whose getBufferedAmount throws does not break the broadcast loop', () => {
    const { manager } = setup();

    const weirdSent: string[] = [];
    const weird = {
      data: { id: 'weird' },
      readyState: 1,
      send: (value: string) => weirdSent.push(value),
      close: () => {},
      getBufferedAmount: () => {
        throw new Error('buffered amount unavailable');
      },
    } as unknown as ServerWebSocket<WSClientData>;
    const healthySent: string[] = [];
    manager.add(weird);
    manager.add(socket('healthy', healthySent, { value: 0 }));

    expect(() =>
      manager.broadcast({
        type: 'agent.status',
        timestamp: 1,
        sessionId: 'session-1',
        payload: { agentId: 'worker-1', status: 'thinking' },
      }),
    ).not.toThrow();

    // Treated as "no measured backlog": the message goes out normally to both.
    expect(weirdSent).toHaveLength(1);
    expect(healthySent).toHaveLength(1);
  });

  test('a dropped client is no longer replayed or resubscribed', () => {
    const { manager } = setup();

    const closes: Array<{ code?: number; reason?: string }> = [];
    manager.add(closingSocket('stuck', [], { value: BACKPRESSURE_THRESHOLD + 1 }, closes));

    for (let i = 0; i < TERMINAL_CAP + 1; i++) {
      manager.broadcast({
        type: 'stream.complete',
        timestamp: i,
        sessionId: 'session-1',
        payload: { agentId: 'kory-manager' },
      });
    }
    expect((manager as any).clients.has('stuck')).toBe(false);

    // Resubscribe is a no-op for a removed client — the next real connection
    // gets a fresh id and replays from its cursor instead.
    manager.subscribeClientToSession('stuck', 'session-1');
    expect((manager as any).clients.has('stuck')).toBe(false);
    expect(closes).toHaveLength(1);
  });
});
