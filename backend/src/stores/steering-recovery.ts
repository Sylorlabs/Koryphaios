import type { Database } from 'bun:sqlite';
import { hostSteerBatchId } from '../kory/agent-thread';
import { BACKEND_RESTART_INTERRUPTED_REASON } from '../runs/session-run-store';

interface InterruptedClaim {
  rowid: number;
  id: string;
  session_id: string;
  agent_id: string;
  status: string;
  native_pending: number;
  accepted_at: number | null;
  delivery: string | null;
  bypass_pause: number;
  payload_bytes: number;
}

/** Startup runs this after SessionRun recovery and before constructing the
 * manager. Every page commits independently and is safe to visit again if
 * another crash interrupts recovery. Never load queued media into JS here. */
export async function recoverSteering(sqlite: Database): Promise<number> {
  const pending = sqlite.query<InterruptedClaim, [number]>(`
    SELECT rowid, id, session_id, agent_id, status, native_pending, accepted_at, delivery, bypass_pause,
      CASE WHEN input_hash IS NOT NULL THEN coalesce(length(CAST(payload AS BLOB)),0)
        ELSE 0 END AS payload_bytes
    FROM agent_steering_commands
    WHERE rowid>? AND (status IN ('queued','dispatching','running')
      OR (agent_id<>'kory-manager' AND status='uncertain' AND error IS NOT 'worker_thread_unavailable'))
    ORDER BY rowid LIMIT 64`);
  const valid = sqlite.query(`
    SELECT 1 FROM agent_steering_commands WHERE id=? AND
      CASE WHEN json_valid(payload) THEN json_type(payload)='object'
        AND json_extract(payload,'$.sessionId')=session_id
        AND json_extract(payload,'$.source')='user'
        AND json_type(payload,'$.sourceCommandId')='text'
        AND length(json_extract(payload,'$.sourceCommandId')) BETWEEN 1 AND 512
        AND id='usrsteer_'||session_id||'_'||json_extract(payload,'$.sourceCommandId')
        ELSE 0 END`);
  const ledger = sqlite.query<
    { status: string; terminal_reason: string | null },
    [string, string, string]
  >(`
    SELECT status,terminal_reason FROM session_turn_commands
    WHERE session_id=? AND source=? AND source_command_id=?`);
  const hold =
    sqlite.query(`UPDATE agent_steering_commands SET status='uncertain',delivery='uncertain',
    bypass_pause=0,error=?,updated_at=unixepoch() WHERE id=?`);
  const settle = sqlite.query(`UPDATE agent_steering_commands SET status=?,finished_at=unixepoch(),
    updated_at=unixepoch(),payload=NULL,error=? WHERE id=?`);
  const release = sqlite.query(`UPDATE agent_steering_commands SET status='queued',started_at=NULL,
    bypass_pause=0, updated_at=unixepoch() WHERE id=?`);

  let after = 0;
  let changed = 0;
  const page = sqlite.transaction(() => {
    const rows = pending.all(after);
    // Bound JSON validation work for queues with large images too.
    let bytes = 0;
    for (const row of rows) {
      if (bytes >= 8 * 1024 * 1024) return true;
      bytes += row.payload_bytes;
      const { id, session_id: sessionId } = row;
      after = row.rowid;
      // Worker threads and their permissions live in SessionRuntime. Even if
      // the same id is reused later, that worker is a different owner.
      if (row.agent_id !== 'kory-manager') {
        hold.run('worker_thread_unavailable', id);
        changed++;
        continue;
      }
      const batch = hostSteerBatchId(sessionId, id);
      const prefix = `usrsteer_${sessionId}_`;
      const sourceId = batch ?? (id.startsWith(prefix) ? id.slice(prefix.length) : undefined);
      const command =
        sourceId && ledger.get(sessionId, batch === undefined ? 'user' : 'internal', sourceId);
      if (command) {
        if (
          command.status === 'active' ||
          command.terminal_reason === BACKEND_RESTART_INTERRUPTED_REASON
        ) {
          // The ledger can precede the user projection. Preserve the payload
          // and require human review instead of losing an unprojected input.
          hold.run('interrupted_run', id);
        } else {
          const status = command.status === 'waiting' ? 'completed' : command.status;
          settle.run(status, status === 'completed' ? null : command.terminal_reason, id);
        }
      } else if (batch !== undefined) {
        // Only the host's in-memory batch can authorize an internal turn.
        // Its rendered envelope must never become a new user prompt.
        settle.run('cancelled', 'worker_batch_unavailable', id);
      } else if (row.delivery === 'delivered') {
        settle.run('completed', null, id);
      } else if (row.native_pending || row.accepted_at !== null || row.delivery === 'uncertain') {
        hold.run(
          row.accepted_at === null
            ? 'Backend restarted during delivery. Check the result before retrying.'
            : 'The provider accepted the correction but delivery could not be confirmed.',
          id,
        );
      } else if (!row.payload_bytes || !valid.get(id)) {
        hold.run('legacy_input_incomplete', id);
      } else if (row.status === 'running') {
        hold.run('interrupted_run', id);
      } else if (row.status === 'dispatching' || row.bypass_pause) {
        // A non-native claim precedes ledger admission. The permission to
        // bypass a pause was for a direct send in the previous process only.
        release.run(id);
      } else {
        continue;
      }
      changed++;
    }
    return rows.length === 64;
  });
  while (page()) await Bun.sleep(0);

  // Restart continuations use a separate ledger and command id. Suppress
  // them before the first drain so they cannot silently repeat an admitted
  // queued turn or undo Stop. Unrelated direct-turn preferences still apply.
  sqlite
    .query(
      `UPDATE session_run_resumes AS r
    SET state='skipped', reason='queue_requires_review', updated_at=?
    WHERE state='pending' AND (
      EXISTS(SELECT 1 FROM agent_queue_state s
        WHERE s.session_id=r.session_id AND s.agent_id='kory-manager' AND s.paused=1)
      OR EXISTS(SELECT 1 FROM agent_steering_commands q
        WHERE q.session_id=r.session_id AND q.agent_id='kory-manager' AND q.status='uncertain')
      OR EXISTS(SELECT 1 FROM session_turn_commands c
        JOIN agent_steering_commands q ON q.session_id=c.session_id
          AND q.id=CASE c.source WHEN 'user' THEN 'usrsteer_' WHEN 'internal' THEN 'hoststeer_' END
            || c.session_id || '_' || c.source_command_id
        WHERE c.session_id=r.session_id AND c.run_id=r.source_run_id)
      OR EXISTS(SELECT 1 FROM session_turn_commands c
        JOIN agent_steering_commands q ON q.session_id=c.session_id AND q.response_id=c.response_message_id
        WHERE c.session_id=r.session_id AND c.run_id=r.source_run_id AND q.delivery='delivered')
    )`,
    )
    .run(Date.now());
  return changed;
}
