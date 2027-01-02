import type { Database } from 'bun:sqlite';
import { deriveSessionTurnCommandIdentity } from '../runs/session-turn-identity';

/**
 * Before 0068, enqueue appended a real user message, but most of the
 * invocation options lived only in memory. Preserve the exact projection for
 * review. Its position in the lineage was never evidence of admission.
 * Called only inside the migration's synchronous writer transaction.
 */
export function migrateLegacySteering(sqlite: Database): void {
  const pending = sqlite.query<{ rowid: number; id: string; session_id: string }, [number]>(`
    SELECT rowid, id, session_id FROM agent_steering_commands
    WHERE rowid > ? AND agent_id='kory-manager' AND input_hash IS NULL AND payload IS NULL
      AND status IN ('queued','dispatching','running','uncertain')
      AND substr(id,1,length('usrsteer_'||session_id||'_'))='usrsteer_'||session_id||'_'
    ORDER BY rowid LIMIT 128`);
  const hold = sqlite.query(`
    UPDATE agent_steering_commands SET status='uncertain', delivery='uncertain',
      error=?, updated_at=unixepoch() WHERE id=?`);
  const ledger = sqlite.query<{ status: string }, [string, string]>(`
    SELECT status FROM session_turn_commands WHERE session_id=? AND source='user' AND source_command_id=?`);
  const bind = sqlite.query<{ message_id: string }, [string, string, string, string]>(`
    INSERT INTO agent_queue_projections(message_id,command_id)
    SELECT id, ? FROM messages WHERE session_id=? AND id=? AND role='user'
      AND NOT EXISTS (SELECT 1 FROM messages AS r WHERE r.session_id=messages.session_id AND r.id=?)
    RETURNING message_id`);
  let after = 0;
  while (true) {
    const page = pending.all(after);
    if (!page.length) break;
    for (const row of page) {
      after = row.rowid;
      const { id, session_id: sessionId } = row;
      const sourceCommandId = id.slice(`usrsteer_${sessionId}_`.length);
      // An existing receipt, including a failed run, owns its own history.
      // The normal startup reconciliation will settle its queue row.
      if (ledger.get(sessionId, sourceCommandId)) continue;
      let identity;
      try {
        identity = deriveSessionTurnCommandIdentity({ sessionId, source: 'user', sourceCommandId });
      } catch {
        hold.run('legacy_input_incomplete', id);
        continue;
      }
      const { userMessageId, responseMessageId } = identity;
      if (!bind.get(id, sessionId, userMessageId, responseMessageId)) {
        hold.run('legacy_input_incomplete', id);
        continue;
      }
      // Splice out only this parked input, across ALL child branches. Keep
      // its row (including attachments) addressable by the original ID.
      sqlite
        .query(
          `UPDATE messages SET parent_message_id=(
          SELECT parent_message_id FROM messages WHERE id=?1
        ) WHERE session_id=?2 AND parent_message_id=?1`,
        )
        .run(userMessageId, sessionId);
      sqlite
        .query(
          `UPDATE sessions SET
        active_message_id=CASE WHEN active_message_id=?1 THEN
          (SELECT parent_message_id FROM messages WHERE id=?1) ELSE active_message_id END,
        message_count=max(0, coalesce(message_count,0)-1),
        provider_conversation_revision=coalesce(provider_conversation_revision,0)+1
        WHERE id=?2`,
        )
        .run(userMessageId, sessionId);
      sqlite.query('UPDATE messages SET parent_message_id=NULL WHERE id=?').run(userMessageId);
      hold.run('Review this older message before retrying. Some settings were not saved.', id);
    }
  }
}

/** Reattach only after exact-byte validation and durable admission of this
 * command. A stale retry, dismissal or an unrelated turn cannot expose it. */
export function admitLegacyProjection(
  sqlite: Database,
  sessionId: string,
  messageId: string,
): void {
  sqlite.transaction(() => {
    const binding = sqlite
      .query(
        `
      DELETE FROM agent_queue_projections WHERE message_id=?1 AND EXISTS (
        SELECT 1 FROM agent_steering_commands q
        JOIN session_turn_commands c ON c.session_id=q.session_id AND c.source='user'
          AND q.id='usrsteer_'||c.session_id||'_'||c.source_command_id
        WHERE q.id=agent_queue_projections.command_id AND q.status='dispatching'
          AND c.status='active' AND c.session_id=?2 AND c.user_message_id=?1
      ) RETURNING message_id`,
      )
      .get(messageId, sessionId);
    if (!binding) return;
    sqlite
      .query(
        `UPDATE messages SET
      parent_message_id=(SELECT active_message_id FROM sessions WHERE id=?1),
      context_revision=(SELECT coalesce(conversation_revision,0) FROM sessions WHERE id=?1),
      created_at=unixepoch()
      WHERE session_id=?1 AND id=?2`,
      )
      .run(sessionId, messageId);
    sqlite
      .query(
        `UPDATE sessions SET active_message_id=?, updated_at=unixepoch(),
      message_count=coalesce(message_count,0)+1 WHERE id=?`,
      )
      .run(messageId, sessionId);
  })();
}
