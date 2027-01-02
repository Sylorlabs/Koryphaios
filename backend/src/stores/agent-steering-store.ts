import type { AgentSteeringCommand, AgentSteeringStatus } from '@koryphaios/shared';
import { and, asc, desc, eq, inArray, sql, getTableColumns } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { hostSteerBatchId } from '../kory/agent-thread';
import { recoverSteering } from './steering-recovery';
import { ConflictError } from '../errors/types';
import { db, getDb, agentSteeringCommands } from '../db';

type Row = Omit<typeof agentSteeringCommands.$inferSelect, 'payload' | 'inputHash'>;
// Never load attachment bytes on the queue listing or WebSocket path.
const {
  payload: _payload,
  inputHash: _hash,
  ...publicColumns
} = getTableColumns(agentSteeringCommands);

function mapRow(row: Row): AgentSteeringCommand {
  return {
    id: row.id,
    sessionId: row.sessionId,
    agentId: row.agentId,
    content: row.content,
    ...(row.model ? { model: row.model } : {}),
    ...(row.reasoningLevel ? { reasoningLevel: row.reasoningLevel } : {}),
    status: row.status as AgentSteeringStatus,
    position: row.position,
    ...(row.priority ? { priority: true } : {}),
    ...(row.delivery ? { delivery: row.delivery as AgentSteeringCommand['delivery'] } : {}),
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
    ...(row.startedAt ? { startedAt: row.startedAt.getTime() } : {}),
    ...(row.finishedAt ? { finishedAt: row.finishedAt.getTime() } : {}),
    ...(row.error ? { error: row.error } : {}),
  };
}

const editable = ['queued'] as const;

export class AgentSteeringStore {
  state(sessionId: string, agentId: string) {
    const state = getDb()
      .query<{ paused: number; revision: number }, [string, string]>(
        'SELECT paused, revision FROM agent_queue_state WHERE session_id=? AND agent_id=?',
      )
      .get(sessionId, agentId);
    return { paused: !!state?.paused, revision: state?.revision ?? 0 };
  }

  checkRevision(sessionId: string, agentId: string, expected?: number) {
    if (expected !== undefined && this.state(sessionId, agentId).revision !== expected)
      throw new ConflictError('Queue changed. Refresh before trying again.');
  }

  setPaused(sessionId: string, agentId: string, paused: boolean, expected?: number) {
    this.checkRevision(sessionId, agentId, expected);
    getDb().transaction(() => {
      if (paused)
        getDb()
          .query(
            `UPDATE agent_steering_commands SET bypass_pause=0
      WHERE session_id=? AND agent_id=? AND bypass_pause=1 AND status IN ('queued','dispatching')`,
          )
          .run(sessionId, agentId);
      getDb()
        .query(
          `INSERT INTO agent_queue_state(session_id,agent_id,paused,revision)
      VALUES(?,?,?,1) ON CONFLICT(session_id,agent_id) DO UPDATE SET
      paused=excluded.paused, revision=revision+1 WHERE paused<>excluded.paused`,
        )
        .run(sessionId, agentId, Number(paused));
    })();
  }

  clear(sessionId: string, agentId: string, expected?: number) {
    this.checkRevision(sessionId, agentId, expected);
    return getDb()
      .query<{ id: string }, [string, string]>(
        `UPDATE agent_steering_commands SET
      status='cancelled',payload=NULL,finished_at=unixepoch(),updated_at=unixepoch()
      WHERE session_id=? AND agent_id=? AND status='queued' AND instr(id,'hoststeer_'||session_id||'_')<>1 RETURNING id`,
      )
      .all(sessionId, agentId);
  }

  payload(id: string) {
    return getDb()
      .query<{ payload: string | null }, [string]>(
        'SELECT payload FROM agent_steering_commands WHERE id=?',
      )
      .get(id)?.payload;
  }

  verify(id: string, sessionId: string, agentId: string, hash: string) {
    const row = getDb()
      .query<{ session_id: string; agent_id: string; input_hash: string | null }, [string]>(
        'SELECT session_id, agent_id, input_hash FROM agent_steering_commands WHERE id=?',
      )
      .get(id);
    if (
      row &&
      (row.session_id !== sessionId ||
        row.agent_id !== agentId ||
        (row.input_hash !== null && row.input_hash !== hash))
    )
      throw new ConflictError('This message ID already belongs to a different input.');
  }

  snapshot(sessionId: string, agentId: string) {
    return {
      ...this.state(sessionId, agentId),
      commands: this.rows(sessionId, agentId).filter(
        ({ id }) => hostSteerBatchId(sessionId, id) === undefined,
      ),
    };
  }

  /** A paused worker with a draft still owns its context. Eviction would
   * leave the durable command on a queue nobody can subsequently resume. */
  hasWorkerWork(sessionId: string, agentId?: string): boolean {
    const extra = agentId === undefined ? "agent_id <> 'kory-manager'" : 'agent_id = ?';
    return !!getDb()
      .query(
        `SELECT 1 FROM agent_steering_commands
      WHERE session_id = ? AND ${extra}
        AND status IN ('queued','dispatching','running','uncertain')
        AND coalesce(error, '') <> 'worker_thread_unavailable' LIMIT 1`,
      )
      .get(sessionId, ...(agentId === undefined ? [] : [agentId]));
  }

  unavailableWorkerIds(sessionId: string): string[] {
    return getDb()
      .query<{ agent_id: string }, [string]>(
        `
      SELECT DISTINCT agent_id FROM agent_steering_commands
      WHERE session_id=? AND agent_id<>'kory-manager'
      AND status='uncertain' AND error='worker_thread_unavailable'
      AND instr(id, 'hoststeer_' || session_id || '_')<>1
      ORDER BY agent_id
    `,
      )
      .all(sessionId)
      .map((row) => row.agent_id);
  }

  async list(sessionId: string, agentId: string) {
    return this.rows(sessionId, agentId);
  }

  private rows(sessionId: string, agentId: string): AgentSteeringCommand[] {
    const rows = db
      .select(publicColumns)
      .from(agentSteeringCommands)
      .where(
        and(
          eq(agentSteeringCommands.sessionId, sessionId),
          eq(agentSteeringCommands.agentId, agentId),
          inArray(agentSteeringCommands.status, ['queued', 'dispatching', 'running', 'uncertain']),
        ),
      )
      .orderBy(
        desc(agentSteeringCommands.priority),
        asc(agentSteeringCommands.position),
        asc(agentSteeringCommands.createdAt),
      )
      .all();
    return rows.map(mapRow);
  }

  async enqueue(input: {
    sessionId: string;
    agentId: string;
    content: string;
    model?: string;
    reasoningLevel?: string;
    /** Producer-owned id (e.g. a manager steer keyed by sourceCommandId).
     *  A duplicate insert violates the primary key, making enqueue idempotent. */
    id?: string;
    /** Immediate steers start in 'dispatching' so they never flash in the queued list. */
    inputHash?: string;
    payload?: string;
    priority?: boolean;
    bypassPause?: boolean;
    delivery?: AgentSteeringCommand['delivery'];
    initialStatus?: 'queued' | 'dispatching';
  }): Promise<AgentSteeringCommand> {
    const now = new Date();
    const id = input.id ?? nanoid(16);
    const status = input.initialStatus ?? 'queued';
    const [row] = await db
      .insert(agentSteeringCommands)
      .values({
        id,
        sessionId: input.sessionId,
        agentId: input.agentId,
        content: input.content,
        priority: input.priority,
        bypassPause: input.bypassPause,
        delivery: input.delivery,
        inputHash: input.inputHash,
        payload: input.payload,
        model: input.model,
        reasoningLevel: input.reasoningLevel,
        status,
        position: sql<number>`coalesce((select max(position) + 1 from agent_steering_commands where session_id = ${input.sessionId} and agent_id = ${input.agentId} and status in ('queued', 'dispatching', 'running')), 0)`,
        createdAt: now,
        updatedAt: now,
        ...(status === 'dispatching' ? { startedAt: now } : {}),
      })
      .returning(publicColumns);
    if (!row) throw new Error('Could not queue steering command');
    return mapRow(row);
  }

  /** Only the caller that wins the conditional write owns this handoff. */
  async claimById(id: string, promote = false): Promise<AgentSteeringCommand | null> {
    const now = new Date();
    const row = db
      .update(agentSteeringCommands)
      .set({
        status: 'dispatching',
        updatedAt: now,
        startedAt: now,
        ...(promote ? { priority: true, bypassPause: true } : {}),
      })
      .where(
        and(
          eq(agentSteeringCommands.id, id),
          eq(agentSteeringCommands.status, 'queued'),
          sql`instr(id,'hoststeer_'||session_id||'_')<>1`,
        ),
      )
      .returning(publicColumns)
      .get();
    return row ? mapRow(row) : null;
  }

  /** Continue an already-owned interrupt. Never adopt a native RPC or another target's row. */
  handoff(sessionId: string, agentId: string, id: string): AgentSteeringCommand | null {
    const row = db
      .select(publicColumns)
      .from(agentSteeringCommands)
      .where(
        and(
          eq(agentSteeringCommands.sessionId, sessionId),
          eq(agentSteeringCommands.agentId, agentId),
          eq(agentSteeringCommands.id, id),
          eq(agentSteeringCommands.status, 'dispatching'),
          eq(agentSteeringCommands.nativePending, false),
        ),
      )
      .get();
    return row && hostSteerBatchId(sessionId, id) === undefined ? mapRow(row) : null;
  }

  /** A failed handoff may release only its own still-unsubmitted claim. */
  releaseClaim(sessionId: string, agentId: string, id: string) {
    return (
      getDb()
        .query(
          `UPDATE agent_steering_commands SET status='queued',started_at=NULL,updated_at=unixepoch()
      WHERE session_id=? AND agent_id=? AND id=? AND status='dispatching' AND native_pending=0`,
        )
        .run(sessionId, agentId, id).changes > 0
    );
  }

  async claimNext(sessionId: string, agentId: string): Promise<AgentSteeringCommand | null> {
    // One SQLite statement selects and claims. A pending handoff or pause wins
    // over every automatic drain, including drains from a previous process.
    const row = getDb()
      .query<{ id: string }, [string, string]>(
        `
      UPDATE agent_steering_commands SET status='dispatching',started_at=unixepoch(),updated_at=unixepoch()
      WHERE id=(SELECT q.id FROM agent_steering_commands q
        WHERE q.session_id=? AND q.agent_id=? AND q.status='queued'
        AND (q.bypass_pause=1 OR NOT EXISTS(SELECT 1 FROM agent_queue_state s WHERE s.session_id=q.session_id AND s.agent_id=q.agent_id AND s.paused=1))
        AND NOT EXISTS(SELECT 1 FROM agent_steering_commands d WHERE d.session_id=q.session_id AND d.agent_id=q.agent_id AND d.status='dispatching')
        ORDER BY q.priority DESC, q.position, q.rowid LIMIT 1)
      RETURNING id`,
      )
      .get(sessionId, agentId);
    return row ? this.getById(row.id) : null;
  }

  /** Admission also consults the queue while no provider owns the session.
   * This closes the gap between releasing a run and its deferred drain. */
  hasPendingDispatch(sessionId: string, agentId: string) {
    return !!getDb()
      .query(
        `SELECT 1 FROM agent_steering_commands q
      LEFT JOIN agent_queue_state s USING(session_id,agent_id)
      WHERE q.session_id=? AND q.agent_id=? AND q.status IN ('queued','dispatching')
      AND (q.bypass_pause=1 OR coalesce(s.paused,0)=0) LIMIT 1`,
      )
      .get(sessionId, agentId);
  }

  canDispatch(id: string) {
    return !!getDb()
      .query(
        `SELECT 1 FROM agent_steering_commands q LEFT JOIN agent_queue_state s USING(session_id,agent_id)
      WHERE q.id=? AND q.status='dispatching' AND (q.bypass_pause=1 OR coalesce(s.paused,0)=0)`,
      )
      .get(id);
  }

  beginNative(id: string) {
    return (
      getDb()
        .query(
          `UPDATE agent_steering_commands SET native_pending=1
      WHERE id=? AND status='dispatching' AND native_pending=0 AND
      (bypass_pause=1 OR NOT EXISTS(SELECT 1 FROM agent_queue_state s
        WHERE s.session_id=agent_steering_commands.session_id AND s.agent_id=agent_steering_commands.agent_id AND s.paused=1))`,
        )
        .run(id).changes > 0
    );
  }

  accepted(id: string) {
    getDb()
      .query(
        "UPDATE agent_steering_commands SET accepted_at=unixepoch() WHERE id=? AND status='dispatching'",
      )
      .run(id);
  }

  // Provider input is tracked separately from display parts. Only the active
  // lineage's responses select corrections for a later request.
  corrections(sessionId: string, responseIds: string[]) {
    const result = new Map<string, string[]>();
    for (let i = 0; i < responseIds.length; i += 200) {
      const ids = responseIds.slice(i, i + 200);
      const rows = getDb()
        .query<{ response_id: string; content: string }, string[]>(
          `
        SELECT response_id,content FROM agent_steering_commands WHERE session_id=? AND
        response_id IN (${ids.map(() => '?').join(',')}) AND delivery='delivered' ORDER BY rowid`,
        )
        .all(sessionId, ...ids);
      for (const row of rows) {
        const values = result.get(row.response_id) ?? [];
        values.push(row.content);
        result.set(row.response_id, values);
      }
    }
    return result;
  }

  /** A non-native steer can yield only after a complete provider/tool boundary,
   * and never against a successor run. Explicit Queue and uncertain delivery
   * remain untouched. The durable row is still the sole admission source. */
  pendingBoundarySteer(
    sessionId: string,
    agentId: string,
    runId: string,
  ): 'agent' | 'user' | undefined {
    const row = getDb()
      .query<{ id: string }, [string, string, string]>(
        `
      SELECT c.id FROM agent_steering_commands c
      WHERE c.session_id=? AND c.agent_id=? AND c.status='queued'
        AND c.priority=1 AND c.delivery='unsupported' AND c.native_pending=0
        AND (instr(c.id,'agentsteer_'||c.session_id||'_')=1 OR instr(c.id,'usrsteer_'||c.session_id||'_')=1)
        AND CASE WHEN json_valid(c.payload) THEN json_extract(c.payload,'$.expectedRunId') END=?
        AND NOT EXISTS (SELECT 1 FROM agent_queue_state s
          WHERE s.session_id=c.session_id AND s.agent_id=c.agent_id AND s.paused=1)
      ORDER BY c.position,c.created_at LIMIT 1
    `,
      )
      .get(sessionId, agentId, runId);
    return row ? (row.id.startsWith('agentsteer_') ? 'agent' : 'user') : undefined;
  }

  /** Only a correlated user item may resolve an ambiguous delivery automatically. */
  delivery(
    id: string,
    delivery: NonNullable<AgentSteeringCommand['delivery']>,
    responseId?: string,
  ) {
    const status =
      delivery === 'delivered' ? 'completed' : delivery === 'uncertain' ? 'uncertain' : 'queued';
    return (
      getDb()
        .query(
          `UPDATE agent_steering_commands SET delivery=?1,status=?2,priority=1,response_id=?4,
      updated_at=unixepoch(), finished_at=CASE WHEN ?2='completed' THEN unixepoch() END,
      payload=CASE WHEN ?2='completed' THEN NULL ELSE payload END
      ,native_pending=CASE WHEN ?1='uncertain' THEN native_pending ELSE 0 END,
      error=NULL
      WHERE id=?3 AND ((status='dispatching' AND (native_pending=1 OR ?1<>'delivered')) OR (status='uncertain' AND native_pending=1 AND ?1='delivered'))`,
        )
        .run(delivery, status, id, responseId ?? null).changes > 0
    );
  }

  hold(id: string, error: string) {
    getDb()
      .query(
        `UPDATE agent_steering_commands SET delivery='uncertain',status='uncertain',error=?,updated_at=unixepoch()
      WHERE id=? AND status='dispatching'`,
      )
      .run(error, id);
  }

  retry(sessionId: string, agentId: string, id: string, expected?: number, linkedGrantId?: string) {
    this.checkRevision(sessionId, agentId, expected);
    const row = getDb()
      .query<{ payload: string | null }, [string, string, string]>(
        `
      SELECT payload FROM agent_steering_commands WHERE session_id=? AND agent_id=? AND id=? AND status='uncertain'
      AND coalesce(error,'') NOT IN ('worker_thread_unavailable','legacy_input_incomplete','interrupted_run')
      AND instr(id,'hoststeer_'||session_id||'_')<>1`,
      )
      .get(sessionId, agentId, id);
    if (!row)
      throw new ConflictError(
        'This message cannot be retried. Review the conversation before resending.',
      );
    const payload = row.payload;
    const options = payload ? JSON.parse(payload) : undefined;
    if (options?.linkedGrantId && !linkedGrantId)
      throw new ConflictError(
        'Retry this message from the linked device with its provider connected.',
      );
    const result = getDb()
      .query(
        `UPDATE agent_steering_commands SET delivery=NULL,status='queued',priority=1,bypass_pause=1,
      native_pending=0,accepted_at=NULL,error=NULL,payload=?,updated_at=unixepoch()
      WHERE session_id=? AND agent_id=? AND id=? AND status='uncertain'
      AND coalesce(error,'') NOT IN ('worker_thread_unavailable','legacy_input_incomplete','interrupted_run')
      AND instr(id,'hoststeer_'||session_id||'_')<>1`,
      )
      .run(
        options?.linkedGrantId ? JSON.stringify({ ...options, linkedGrantId }) : (payload ?? null),
        sessionId,
        agentId,
        id,
      );
    if (!result.changes)
      throw new ConflictError('This message is no longer awaiting confirmation.');
  }

  dismiss(sessionId: string, agentId: string, id: string, expected?: number) {
    this.checkRevision(sessionId, agentId, expected);
    const result = getDb()
      .query(
        `UPDATE agent_steering_commands SET status='cancelled',
      payload=NULL,native_pending=0,finished_at=unixepoch(),updated_at=unixepoch()
      WHERE session_id=? AND agent_id=? AND id=? AND status='uncertain'
      AND instr(id,'hoststeer_'||session_id||'_')<>1`,
      )
      .run(sessionId, agentId, id);
    if (!result.changes) throw new ConflictError('This message is no longer awaiting review.');
  }

  async updateStatus(
    id: string,
    status: AgentSteeringStatus,
    error?: string,
  ): Promise<AgentSteeringCommand | null> {
    const now = new Date();
    const [row] = await db
      .update(agentSteeringCommands)
      .set({
        status,
        updatedAt: now,
        ...(status === 'completed' || status === 'cancelled' || status === 'failed'
          ? { finishedAt: now, payload: null }
          : {}),
        ...(error !== undefined ? { error } : {}),
      })
      // Native RPCs own their own disposition. A late completion, after
      // dismissal or recovery, cannot resurrect a command or replace its receipt.
      .where(
        and(
          eq(agentSteeringCommands.id, id),
          eq(agentSteeringCommands.nativePending, false),
          inArray(
            agentSteeringCommands.status,
            status === 'running'
              ? ['dispatching']
              : status === 'cancelled'
                ? ['queued', 'dispatching', 'running']
                : ['dispatching', 'running'],
          ),
        ),
      )
      .returning(publicColumns);
    return row ? mapRow(row) : null;
  }

  /** Read one row regardless of status — terminal rows included. */
  async getById(id: string): Promise<AgentSteeringCommand | null> {
    const [row] = await db
      .select(publicColumns)
      .from(agentSteeringCommands)
      .where(eq(agentSteeringCommands.id, id))
      .limit(1);
    return row ? mapRow(row) : null;
  }

  resetInterruptedClaims(): Promise<number> {
    return recoverSteering(getDb());
  }

  /** A paused, archived or erased chat is never a boot-time dispatch target. */
  async listSessionIdsWithActive(): Promise<string[]> {
    return getDb()
      .query<{ session_id: string }, []>(
        `
      SELECT DISTINCT q.session_id FROM agent_steering_commands q
      JOIN sessions chat ON chat.id=q.session_id AND chat.archived_at IS NULL
      LEFT JOIN agent_queue_state state USING(session_id,agent_id)
      WHERE q.agent_id='kory-manager' AND q.status='queued' AND coalesce(state.paused,0)=0
    `,
      )
      .all()
      .map((row) => row.session_id);
  }

  async edit(id: string, content: string, expected?: number): Promise<AgentSteeringCommand> {
    if (!content.trim()) throw new ConflictError('A queued message cannot be empty.');
    this.checkTarget(id, expected);
    const now = new Date();
    const [row] = await db
      .update(agentSteeringCommands)
      .set({ content, updatedAt: now })
      .where(
        and(eq(agentSteeringCommands.id, id), inArray(agentSteeringCommands.status, [...editable])),
      )
      .returning(publicColumns);
    if (!row) throw new Error('Only queued steering can be edited');
    return mapRow(row);
  }

  async remove(id: string, expected?: number): Promise<AgentSteeringCommand> {
    this.checkTarget(id, expected);
    const now = new Date();
    const [row] = await db
      .update(agentSteeringCommands)
      .set({ status: 'cancelled', payload: null, updatedAt: now, finishedAt: now })
      .where(
        and(eq(agentSteeringCommands.id, id), inArray(agentSteeringCommands.status, [...editable])),
      )
      .returning(publicColumns);
    if (!row) throw new Error('Only queued steering can be deleted');
    return mapRow(row);
  }

  private checkTarget(id: string, expected?: number) {
    const target = db
      .select(publicColumns)
      .from(agentSteeringCommands)
      .where(eq(agentSteeringCommands.id, id))
      .get();
    if (target && hostSteerBatchId(target.sessionId, target.id) !== undefined)
      throw new ConflictError('Worker results are managed by the coordinator.');
    if (!target || target.status !== 'queued')
      throw new ConflictError('Only queued messages can be changed.');
    this.checkRevision(target.sessionId, target.agentId, expected);
    return target;
  }

  async reorder(
    id: string,
    beforeId: string | null,
    expected?: number,
  ): Promise<AgentSteeringCommand[]> {
    return getDb().transaction(() => {
      const target = this.checkTarget(id, expected);
      if (target.priority)
        throw new ConflictError('Priority corrections keep their delivery order.');
      const items = this.rows(target.sessionId, target.agentId).filter(
        (item) =>
          item.status === 'queued' &&
          !item.priority &&
          hostSteerBatchId(item.sessionId, item.id) === undefined,
      );
      const positions = items.map((item) => item.position);
      items.splice(
        items.findIndex((item) => item.id === id),
        1,
      );
      const index =
        beforeId === null ? items.length : items.findIndex((item) => item.id === beforeId);
      if (index < 0) throw new ConflictError('Reorder target is no longer queued.');
      items.splice(index, 0, mapRow(target));
      const update = getDb().query(
        "UPDATE agent_steering_commands SET position=?,updated_at=unixepoch() WHERE id=? AND status='queued'",
      );
      for (const [index, item] of items.entries()) {
        const position = positions[index]!;
        if (item.position !== position) update.run(position, item.id);
      }
      return this.rows(target.sessionId, target.agentId);
    })();
  }
}

export const agentSteeringStore = new AgentSteeringStore();
