// Migration entries — the early numeric series (0009–0039, with the embedded 0060 and the historical 0021/0020 adjacency)
//
// These modules only hold {version, description, up, down} entries. The
// execution order is fixed by `migration-history/index.ts`, which
// concatenates the groups in a deliberately preserved sequence.
//
// IMPORTANT: entry order inside each module IS the execution order. It is
// historically non-numeric in places (the legacy 2024* series precedes the
// numeric series; 0021 precedes 0020; 0060 precedes 0037) because later
// migrations were appended near the code that introduced them rather than
// at the numeric tail. Do not sort this array — existing databases applied
// in this order, and reordering changes fresh-database outcomes.

import type { Migration } from './types';

export const EARLY_MIGRATIONS: Migration[] = [
  {
    version: '0009',
    description: 'Add collaboration_sessions and session_participants tables',
    up: `
      CREATE TABLE IF NOT EXISTS collaboration_sessions (
        id TEXT PRIMARY KEY,
        base_session_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        join_code TEXT NOT NULL UNIQUE,
        tunnel_url TEXT,
        ai_state TEXT,
        context_snapshot TEXT,
        created_at INTEGER NOT NULL,
        ended_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_collab_base_session ON collaboration_sessions(base_session_id);
      CREATE INDEX IF NOT EXISTS idx_collab_join_code ON collaboration_sessions(join_code);
      CREATE INDEX IF NOT EXISTS idx_collab_status ON collaboration_sessions(status);

      CREATE TABLE IF NOT EXISTS session_participants (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'viewer',
        cursor_file TEXT,
        cursor_line INTEGER,
        last_active INTEGER NOT NULL,
        FOREIGN KEY(session_id) REFERENCES collaboration_sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_participants_session ON session_participants(session_id);
    `,
    down: `
      DROP TABLE IF EXISTS session_participants;
      DROP TABLE IF EXISTS collaboration_sessions;
    `,
  },

  // ─── Version 010: Notes network (Obsidian-style graph) ─────────────────────
  {
    version: '0010',
    description: 'Add notes, note_links, and note_attachments tables',
    up: `
      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        folder_path TEXT NOT NULL DEFAULT '/',
        tags TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 0,
        include_in_context INTEGER NOT NULL DEFAULT 0,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS note_links (
        from_note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        to_note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        PRIMARY KEY (from_note_id, to_note_id)
      );

      CREATE TABLE IF NOT EXISTS note_attachments (
        id TEXT PRIMARY KEY,
        note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        storage_path TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_notes_user_id ON notes(user_id);
      CREATE INDEX IF NOT EXISTS idx_notes_folder_path ON notes(folder_path);
      CREATE INDEX IF NOT EXISTS idx_note_links_from ON note_links(from_note_id);
      CREATE INDEX IF NOT EXISTS idx_note_links_to ON note_links(to_note_id);
    `,
    down: `
      DROP INDEX IF EXISTS idx_note_links_to;
      DROP INDEX IF EXISTS idx_note_links_from;
      DROP INDEX IF EXISTS idx_notes_folder_path;
      DROP INDEX IF EXISTS idx_notes_user_id;
      DROP TABLE IF EXISTS note_attachments;
      DROP TABLE IF EXISTS note_links;
      DROP TABLE IF EXISTS notes;
    `,
  },

  // ─── Version 0011: Project-scoped sessions ──────────────────────────────────
  {
    version: '0011',
    description: 'Add working_directory to sessions (project-scoped chats)',
    up: `
      ALTER TABLE sessions ADD COLUMN working_directory TEXT;
      CREATE INDEX IF NOT EXISTS idx_sessions_working_directory ON sessions(working_directory);
    `,
    down: `
      DROP INDEX IF EXISTS idx_sessions_working_directory;
    `,
  },

  // ─── Version 0012: HTML notes ───────────────────────────────────────────────
  {
    version: '0012',
    description: "Add format column to notes ('markdown' | 'html')",
    up: `
      ALTER TABLE notes ADD COLUMN format TEXT NOT NULL DEFAULT 'markdown';
    `,
    down: ``,
  },
  {
    version: '0013',
    description: 'Persist regenerated response variants',
    up: `
      ALTER TABLE messages ADD COLUMN variant_group_id TEXT;
      ALTER TABLE messages ADD COLUMN variant_index INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX IF NOT EXISTS idx_messages_variant_group ON messages(variant_group_id, variant_index);
    `,
    down: `DROP INDEX IF EXISTS idx_messages_variant_group;`,
  },

  // ─── Version 0014: Notes scale — FTS5 search + title index ───────────────────
  // Replaces the O(n) leading-wildcard LIKE search with an indexed, ranked
  // full-text index, kept in sync by triggers. Also indexes note titles so
  // wikilink resolution and rename propagation stop doing table scans.
  {
    version: '0014',
    description: 'Notes FTS5 full-text index + title index',
    up: `
      CREATE INDEX IF NOT EXISTS idx_notes_title ON notes(title);

      CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
        note_id UNINDEXED,
        title,
        content,
        tags,
        tokenize = 'porter unicode61'
      );

      -- Backfill existing rows.
      INSERT INTO notes_fts(note_id, title, content, tags)
        SELECT id, title, content, tags FROM notes;

      -- Keep the index in sync with the notes table.
      CREATE TRIGGER IF NOT EXISTS notes_fts_ai AFTER INSERT ON notes BEGIN
        INSERT INTO notes_fts(note_id, title, content, tags)
          VALUES (new.id, new.title, new.content, new.tags);
      END;
      CREATE TRIGGER IF NOT EXISTS notes_fts_ad AFTER DELETE ON notes BEGIN
        DELETE FROM notes_fts WHERE note_id = old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS notes_fts_au AFTER UPDATE ON notes BEGIN
        DELETE FROM notes_fts WHERE note_id = old.id;
        INSERT INTO notes_fts(note_id, title, content, tags)
          VALUES (new.id, new.title, new.content, new.tags);
      END;
    `,
    down: `
      DROP TRIGGER IF EXISTS notes_fts_au;
      DROP TRIGGER IF EXISTS notes_fts_ad;
      DROP TRIGGER IF EXISTS notes_fts_ai;
      DROP TABLE IF EXISTS notes_fts;
      DROP INDEX IF EXISTS idx_notes_title;
    `,
  },
  {
    version: '0015',
    description: 'Persist the assigned provider for worker tasks',
    up: `
      ALTER TABLE tasks ADD COLUMN assigned_provider TEXT;
    `,
    down: ``,
  },
  {
    version: '0016',
    description: 'Persist Goal Mode goals and verified checklists',
    up: `
      CREATE TABLE IF NOT EXISTS goals (
        id TEXT PRIMARY KEY, user_id TEXT, objective TEXT NOT NULL, scope TEXT NOT NULL,
        project_path TEXT, session_id TEXT, priority INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'queued',
        checklist TEXT NOT NULL DEFAULT '[]', linked_session_ids TEXT NOT NULL DEFAULT '[]',
        activity TEXT NOT NULL DEFAULT '[]', blocker TEXT, active_duration_ms INTEGER NOT NULL DEFAULT 0,
        active_started_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_goals_scope_status ON goals(scope, status, priority DESC, sort_order ASC);
    `,
    down: `DROP INDEX IF EXISTS idx_goals_scope_status; DROP TABLE IF EXISTS goals;`,
  },
  {
    version: '0021',
    description: 'Persist durable Goal Mode execution routing',
    up: `ALTER TABLE goals ADD COLUMN execution TEXT;`,
    down: ``,
  },
  {
    version: '0020',
    description: 'Ordered session event log with per-session cursors and causality tracking',
    up: `
      CREATE TABLE IF NOT EXISTS session_event_cursors (
        session_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL DEFAULT 1,
        next_sequence INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ordered_session_events (
        event_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        sequence INTEGER NOT NULL,
        timestamp INTEGER NOT NULL,
        type TEXT NOT NULL,
        agent_id TEXT,
        parent_sequence INTEGER,
        payload TEXT NOT NULL,
        dispatched INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        UNIQUE(session_id, epoch, sequence)
      );

      CREATE TABLE IF NOT EXISTS session_event_causes (
        session_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        cause_key TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        PRIMARY KEY(session_id, epoch, cause_key)
      );

      CREATE INDEX IF NOT EXISTS idx_ordered_events_session ON ordered_session_events(session_id, epoch, sequence);
      CREATE INDEX IF NOT EXISTS idx_ordered_events_dispatched ON ordered_session_events(dispatched);
    `,
    down: `
      DROP INDEX IF EXISTS idx_ordered_events_dispatched;
      DROP INDEX IF EXISTS idx_ordered_events_session;
      DROP TABLE IF EXISTS session_event_causes;
      DROP TABLE IF EXISTS ordered_session_events;
      DROP TABLE IF EXISTS session_event_cursors;
    `,
  },
  {
    version: '0022',
    description: 'Add conversation_revision counter to sessions for CLI session state',
    up: `ALTER TABLE sessions ADD COLUMN conversation_revision INTEGER DEFAULT 0;`,
    down: ``,
  },
  {
    version: '0023',
    description: 'Persist revisioned session compaction checkpoints',
    up: `
      ALTER TABLE messages ADD COLUMN context_revision INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE IF NOT EXISTS session_compactions (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        source_revision INTEGER NOT NULL,
        target_revision INTEGER NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        automatic INTEGER NOT NULL DEFAULT 0,
        source_message_count INTEGER NOT NULL,
        source_tokens INTEGER NOT NULL DEFAULT 0,
        checkpoint_tokens INTEGER NOT NULL DEFAULT 0,
        summary_hash TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session_revision ON messages(session_id, context_revision, created_at);
      CREATE INDEX IF NOT EXISTS idx_session_compactions_session ON session_compactions(session_id, created_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_session_compactions_session;
      DROP INDEX IF EXISTS idx_messages_session_revision;
      DROP TABLE IF EXISTS session_compactions;
    `,
  },
  {
    version: '0024',
    description: 'Backfill session message_count, tokens, and total_cost from messages',
    up: `
      UPDATE sessions SET
        message_count = (SELECT COUNT(*) FROM messages WHERE messages.session_id = sessions.id),
        tokens_in = COALESCE((SELECT SUM(tokens_in) FROM messages WHERE messages.session_id = sessions.id), 0),
        tokens_out = COALESCE((SELECT SUM(tokens_out) FROM messages WHERE messages.session_id = sessions.id), 0),
        total_cost = COALESCE((SELECT SUM(cost) FROM messages WHERE messages.session_id = sessions.id), 0)
      WHERE EXISTS (SELECT 1 FROM messages WHERE messages.session_id = sessions.id);
    `,
    down: ``,
  },
  {
    version: '0025',
    description: 'Repair ordered event parent sequence on early durability databases',
    up: `ALTER TABLE ordered_session_events ADD COLUMN parent_sequence INTEGER;`,
    down: ``,
  },
  {
    version: '0026',
    description: 'Retain conversation lineage and separate provider transcript revisions',
    up: `
      ALTER TABLE sessions ADD COLUMN active_message_id TEXT;
      ALTER TABLE sessions ADD COLUMN provider_conversation_revision INTEGER DEFAULT 0;
      ALTER TABLE messages ADD COLUMN parent_message_id TEXT;

      UPDATE sessions
      SET provider_conversation_revision = COALESCE(conversation_revision, 0);

      WITH ordered_messages AS (
        SELECT
          id,
          LAG(id) OVER (PARTITION BY session_id ORDER BY created_at ASC, rowid ASC) AS parent_id
        FROM messages
      )
      UPDATE messages
      SET parent_message_id = (
        SELECT parent_id FROM ordered_messages WHERE ordered_messages.id = messages.id
      );

      UPDATE sessions
      SET active_message_id = (
        SELECT id
        FROM messages
        WHERE messages.session_id = sessions.id
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1
      )
      WHERE EXISTS (SELECT 1 FROM messages WHERE messages.session_id = sessions.id);

      CREATE INDEX IF NOT EXISTS idx_messages_session_parent
        ON messages(session_id, parent_message_id);
    `,
    down: `DROP INDEX IF EXISTS idx_messages_session_parent;`,
  },
  {
    version: '0027',
    description: 'Scope notes to projects and add optimistic revisions',
    up: `
      ALTER TABLE notes ADD COLUMN project_root TEXT;
      ALTER TABLE notes ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
      CREATE INDEX IF NOT EXISTS idx_notes_project_root ON notes(project_root);
    `,
    down: `DROP INDEX IF EXISTS idx_notes_project_root;`,
  },
  {
    version: '0028',
    description: 'Persist authoritative desktop workspace navigation',
    up: `
      CREATE TABLE IF NOT EXISTS workspace_navigation (
        id TEXT PRIMARY KEY,
        workspace_root TEXT,
        selected_project TEXT,
        updated_at INTEGER NOT NULL
      );
    `,
    down: `DROP TABLE IF EXISTS workspace_navigation;`,
  },
  {
    version: '0029',
    description: 'Retain unavailable workspace recovery state across restarts',
    up: `
      ALTER TABLE workspace_navigation ADD COLUMN unavailable_workspace TEXT;
      ALTER TABLE workspace_navigation ADD COLUMN unavailable_project TEXT;
    `,
    down: `SELECT 1;`,
  },
  {
    version: '0030',
    description: 'Persist API usage ledger and image history in SQLite',
    up: `
      CREATE TABLE IF NOT EXISTS api_usage (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('image', 'tts', 'stt')),
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        estimated_cost_usd REAL,
        unit_measure TEXT CHECK (unit_measure IN ('images', 'characters', 'minutes')),
        unit_amount REAL,
        detail TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_api_usage_ts ON api_usage (ts DESC);
      CREATE INDEX IF NOT EXISTS idx_api_usage_kind_ts ON api_usage (kind, ts DESC);

      CREATE TABLE IF NOT EXISTS image_history (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        prompt TEXT NOT NULL,
        revised_prompt TEXT,
        effect TEXT,
        size TEXT,
        quality TEXT,
        mode TEXT NOT NULL CHECK (mode IN ('generate', 'edit')),
        file TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_image_history_ts ON image_history (ts DESC);
    `,
    down: `
      DROP INDEX IF EXISTS idx_image_history_ts;
      DROP TABLE IF EXISTS image_history;
      DROP INDEX IF EXISTS idx_api_usage_kind_ts;
      DROP INDEX IF EXISTS idx_api_usage_ts;
      DROP TABLE IF EXISTS api_usage;
    `,
  },
  {
    version: '0031',
    description: 'Store message timestamps with millisecond precision',
    // Drizzle's SQLite timestamp mode historically wrote whole Unix seconds.
    // The integer column stays unchanged; convert only plausible second-based
    // epochs. The bound makes this lossless and safely repeatable if a process
    // crashes after SQL execution but before the migration ledger is updated.
    up: `
      UPDATE messages
      SET created_at = created_at * 1000
      WHERE created_at > 0
        AND created_at < 100000000000;
    `,
    // A down conversion would irreversibly discard the millisecond component.
    // Keep existing timestamps intact rather than claiming a reversible loss.
    down: `SELECT 1;`,
  },
  {
    version: '0032',
    description: 'Add authoritative session runs and transactional lifecycle outbox',
    up: `
      CREATE TABLE IF NOT EXISTS session_runs (
        session_id TEXT PRIMARY KEY,
        run_id TEXT,
        revision INTEGER NOT NULL DEFAULT 0,
        phase TEXT NOT NULL DEFAULT 'idle',
        status TEXT NOT NULL DEFAULT 'idle',
        waiting_reason TEXT NOT NULL DEFAULT '',
        active_agent_ids TEXT NOT NULL DEFAULT '[]',
        started_at INTEGER,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER,
        terminal_reason TEXT,
        FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        CHECK (status IN ('idle', 'active', 'waiting', 'terminal')),
        CHECK (phase IN (
          'idle', 'analyzing', 'thinking', 'streaming', 'tool_calling',
          'waiting_terminal', 'waiting_user', 'compacting',
          'done', 'error', 'cancelled'
        ))
      );

      CREATE TABLE IF NOT EXISTS session_run_events (
        event_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT,
        revision INTEGER NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        published_at INTEGER,
        FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        UNIQUE(session_id, revision)
      );
      CREATE INDEX IF NOT EXISTS idx_session_run_events_pending
        ON session_run_events(published_at, created_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_session_run_events_pending;
      DROP TABLE IF EXISTS session_run_events;
      DROP TABLE IF EXISTS session_runs;
    `,
  },
  {
    version: '0033',
    description: 'Bind resumable waits to durable continuations and seed every session run',
    up: `
      ALTER TABLE session_runs ADD COLUMN continuation_id TEXT;
      ALTER TABLE user_inputs ADD COLUMN run_id TEXT;
      ALTER TABLE user_inputs ADD COLUMN run_revision INTEGER;
      ALTER TABLE user_inputs ADD COLUMN status TEXT;
      ALTER TABLE session_run_events ADD COLUMN dead_letter_reason TEXT;

      CREATE TABLE IF NOT EXISTS session_run_continuations (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        wait_revision INTEGER NOT NULL,
        kind TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        UNIQUE(session_id, run_id, wait_revision),
        CHECK (kind IN ('user_question', 'process_set')),
        CHECK (state IN ('pending', 'ready', 'claimed', 'consumed', 'cancelled'))
      );
      CREATE INDEX IF NOT EXISTS idx_session_run_continuations_state
        ON session_run_continuations(state, updated_at);

      INSERT OR IGNORE INTO session_runs (
        session_id, run_id, revision, phase, status, waiting_reason,
        continuation_id, active_agent_ids, started_at, updated_at,
        finished_at, terminal_reason
      )
      SELECT
        id, NULL, 0, 'idle', 'idle', '', NULL, '[]', NULL,
        CAST(strftime('%s', 'now') AS INTEGER) * 1000, NULL, NULL
      FROM sessions;

      CREATE TRIGGER IF NOT EXISTS trg_sessions_seed_session_run
      AFTER INSERT ON sessions
      BEGIN
        INSERT OR IGNORE INTO session_runs (
          session_id, run_id, revision, phase, status, waiting_reason,
          continuation_id, active_agent_ids, started_at, updated_at,
          finished_at, terminal_reason
        ) VALUES (
          NEW.id, NULL, 0, 'idle', 'idle', '', NULL, '[]', NULL,
          CAST(strftime('%s', 'now') AS INTEGER) * 1000, NULL, NULL
        );
      END;
    `,
    down: `
      DROP TRIGGER IF EXISTS trg_sessions_seed_session_run;
      DROP INDEX IF EXISTS idx_session_run_continuations_state;
      DROP TABLE IF EXISTS session_run_continuations;
      SELECT 1;
    `,
  },
  {
    version: '0034',
    description: 'Add recoverable Notes trash and immutable revision history',
    up: `
      ALTER TABLE notes ADD COLUMN trashed_at INTEGER;
      ALTER TABLE notes ADD COLUMN trash_reason TEXT;

      CREATE TABLE IF NOT EXISTS note_revisions (
        note_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        project_root TEXT NOT NULL,
        operation TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        content_bytes INTEGER NOT NULL,
        folder_path TEXT NOT NULL,
        tags TEXT NOT NULL,
        pinned INTEGER NOT NULL,
        include_in_context INTEGER NOT NULL,
        format TEXT NOT NULL,
        source_path TEXT,
        trashed_at INTEGER,
        trash_reason TEXT,
        note_created_at INTEGER NOT NULL,
        note_updated_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (note_id, revision),
        FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_notes_project_trash
        ON notes(project_root, trashed_at, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_note_revisions_project_note
        ON note_revisions(project_root, note_id, revision DESC);

      -- Give every pre-existing note a recoverable baseline without rewriting
      -- the current row. Project-document source paths are derivable from the
      -- stable note ID and are filled by the service when this legacy NULL is read.
      INSERT OR IGNORE INTO note_revisions (
        note_id, revision, project_root, operation, title, content, content_bytes,
        folder_path, tags, pinned, include_in_context, format, source_path,
        trashed_at, trash_reason, note_created_at, note_updated_at, created_at
      )
      SELECT
        id, revision, COALESCE(project_root, ''), 'update', title, content,
        length(CAST(content AS BLOB)), folder_path, tags, pinned,
        include_in_context, format, NULL, NULL, NULL, created_at, updated_at,
        CAST(strftime('%s', 'now') AS INTEGER) * 1000
      FROM notes;
    `,
    // SQLite cannot drop columns without rebuilding the authoritative notes
    // table, and dropping note_revisions would destroy recovery history. A
    // rollback only removes accelerators; reapplying recreates them and keeps
    // every snapshot intact.
    down: `
      DROP INDEX IF EXISTS idx_note_revisions_project_note;
      DROP INDEX IF EXISTS idx_notes_project_trash;
    `,
  },
  // 0035 was emitted by an earlier pre-release archive iteration. Never reuse
  // a ledgered identifier with different SQL; 0036 repairs that current-schema
  // state idempotently while preserving strong checksum enforcement.
  {
    version: '0036',
    description: 'Add recoverable chat archives with active and archived indexes',
    up: `
      ALTER TABLE sessions ADD COLUMN archived_at INTEGER;
      CREATE INDEX IF NOT EXISTS idx_sessions_active_updated
        ON sessions(updated_at DESC) WHERE archived_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_sessions_archived_at
        ON sessions(archived_at DESC) WHERE archived_at IS NOT NULL;
    `,
    // SQLite cannot drop a column without rebuilding the authoritative session
    // table. Retain the nullable marker on rollback rather than risk chat data.
    down: `
      DROP INDEX IF EXISTS idx_sessions_archived_at;
      DROP INDEX IF EXISTS idx_sessions_active_updated;
    `,
  },
  // ─── Version 0060: Chat fork lineage ──────────────────────────────────────
  // A fork is a new chat whose copied history was taken from a source chat. The
  // lineage is a durable record, so it is stored on the row rather than in the
  // metadata blob: the source id and fork point are queryable, and a source that
  // is later erased leaves the fork's record intact (no foreign key, like parent_id).
  // `forked_base_message_id` is the fork's copy of its fork point; merge-back
  // summarizes only the messages after it. `forked_merged_at` makes the merge a
  // one-time, marked transition.
  {
    version: '0060',
    description: 'Record chat fork lineage, the fork base, and merge-back state on sessions',
    up: `
      ALTER TABLE sessions ADD COLUMN forked_from_session_id TEXT;
      ALTER TABLE sessions ADD COLUMN forked_from_message_id TEXT;
      ALTER TABLE sessions ADD COLUMN forked_at INTEGER;
      ALTER TABLE sessions ADD COLUMN forked_base_message_id TEXT;
      ALTER TABLE sessions ADD COLUMN forked_merged_at INTEGER;
      CREATE INDEX IF NOT EXISTS idx_sessions_forked_from
        ON sessions(forked_from_session_id) WHERE forked_from_session_id IS NOT NULL;
    `,
    // SQLite cannot drop columns without rebuilding the authoritative session
    // table. Lineage is retained on rollback, as with the 0036 archive marker.
    down: `
      DROP INDEX IF EXISTS idx_sessions_forked_from;
    `,
  },
  {
    version: '0037',
    description: 'Normalize durable process ownership for session-run continuations',
    up: `
      CREATE TABLE IF NOT EXISTS session_run_continuation_processes (
        continuation_id TEXT NOT NULL,
        process_id TEXT NOT NULL,
        PRIMARY KEY (continuation_id, process_id),
        FOREIGN KEY(continuation_id)
          REFERENCES session_run_continuations(id) ON DELETE CASCADE,
        FOREIGN KEY(process_id)
          REFERENCES supervised_processes(id) ON DELETE RESTRICT
      );
      CREATE INDEX IF NOT EXISTS idx_session_run_continuation_processes_process
        ON session_run_continuation_processes(process_id, continuation_id);

      INSERT OR IGNORE INTO session_run_continuation_processes (continuation_id, process_id)
      SELECT continuation.id, CAST(process.value AS TEXT)
      FROM session_run_continuations AS continuation
      JOIN json_each(
        CASE WHEN json_valid(continuation.payload)
          THEN continuation.payload ELSE '{"processIds":[]}' END,
        '$.processIds'
      ) AS process
      JOIN supervised_processes AS supervised
        ON supervised.id = CAST(process.value AS TEXT)
       AND supervised.session_id = continuation.session_id
      WHERE continuation.kind = 'process_set'
        AND continuation.state IN ('pending', 'ready', 'claimed')
        AND process.type = 'text'
        AND length(CAST(process.value AS TEXT)) > 0;
    `,
    down: `
      DROP INDEX IF EXISTS idx_session_run_continuation_processes_process;
      DROP TABLE IF EXISTS session_run_continuation_processes;
    `,
  },
  {
    version: '0038',
    description: 'Add leased restart handoffs for answered durable questions',
    up: `
      CREATE TABLE IF NOT EXISTS session_run_handoffs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        source_run_id TEXT NOT NULL,
        source_run_revision INTEGER NOT NULL,
        question_id TEXT NOT NULL,
        question_payload TEXT NOT NULL,
        answer TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        claim_token TEXT,
        claimed_by TEXT,
        claimed_at INTEGER,
        lease_expires_at INTEGER,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        consumed_at INTEGER,
        FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        UNIQUE(question_id),
        CHECK (kind IN ('resume_answered_question')),
        CHECK (state IN ('pending', 'claimed', 'consumed')),
        CHECK (source_run_revision >= 0),
        CHECK (attempt_count >= 0),
        CHECK (
          (state = 'pending' AND claim_token IS NULL AND claimed_by IS NULL
            AND claimed_at IS NULL AND lease_expires_at IS NULL AND consumed_at IS NULL)
          OR
          (state = 'claimed' AND claim_token IS NOT NULL AND claimed_by IS NOT NULL
            AND claimed_at IS NOT NULL AND lease_expires_at IS NOT NULL AND consumed_at IS NULL)
          OR
          (state = 'consumed' AND claim_token IS NULL AND claimed_by IS NULL
            AND claimed_at IS NULL AND lease_expires_at IS NULL AND consumed_at IS NOT NULL)
        )
      );
      CREATE INDEX IF NOT EXISTS idx_session_run_handoffs_claimable
        ON session_run_handoffs(state, lease_expires_at, created_at);
      CREATE INDEX IF NOT EXISTS idx_session_run_handoffs_session
        ON session_run_handoffs(session_id, created_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_session_run_handoffs_session;
      DROP INDEX IF EXISTS idx_session_run_handoffs_claimable;
      DROP TABLE IF EXISTS session_run_handoffs;
    `,
  },
  {
    version: '0039',
    description: 'Add durable Notes drafts, typed property projection, and saved Bases',
    up: `
      CREATE TABLE IF NOT EXISTS note_draft_principals (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        CHECK (kind IN ('local'))
      );

      INSERT OR IGNORE INTO note_draft_principals (id, kind, created_at)
      VALUES (
        'local-' || lower(hex(randomblob(16))),
        'local',
        CAST(strftime('%s', 'now') AS INTEGER) * 1000
      );

      CREATE TABLE IF NOT EXISTS note_drafts (
        id TEXT PRIMARY KEY,
        principal_id TEXT NOT NULL,
        project_root TEXT NOT NULL,
        note_id TEXT NOT NULL,
        base_revision INTEGER NOT NULL,
        draft_revision INTEGER NOT NULL DEFAULT 1,
        base_title TEXT NOT NULL,
        source_path_at_base TEXT,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        content_bytes INTEGER NOT NULL,
        folder_path TEXT NOT NULL,
        tags TEXT NOT NULL,
        pinned INTEGER NOT NULL,
        include_in_context INTEGER NOT NULL,
        format TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY(principal_id) REFERENCES note_draft_principals(id) ON DELETE RESTRICT,
        CHECK (base_revision >= 1),
        CHECK (draft_revision >= 1),
        CHECK (content_bytes >= 0),
        CHECK (pinned IN (0, 1)),
        CHECK (include_in_context IN (0, 1)),
        CHECK (format IN ('markdown', 'html'))
      );
      CREATE INDEX IF NOT EXISTS idx_note_drafts_scope_updated
        ON note_drafts(principal_id, project_root, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_note_drafts_scope_note
        ON note_drafts(principal_id, project_root, note_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS note_property_documents (
        note_id TEXT PRIMARY KEY,
        project_root TEXT NOT NULL,
        projected_revision INTEGER NOT NULL,
        frontmatter_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        issues_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL,
        FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE CASCADE,
        CHECK (projected_revision >= 1),
        CHECK (status IN ('valid', 'invalid', 'unsupported'))
      );
      CREATE INDEX IF NOT EXISTS idx_note_property_documents_scope_revision
        ON note_property_documents(project_root, projected_revision);

      CREATE TABLE IF NOT EXISTS note_properties (
        note_id TEXT NOT NULL,
        project_root TEXT NOT NULL,
        key TEXT NOT NULL,
        normalized_key TEXT NOT NULL,
        type TEXT NOT NULL,
        value_json TEXT NOT NULL,
        value_text TEXT,
        value_number REAL,
        value_boolean INTEGER,
        note_revision INTEGER NOT NULL,
        PRIMARY KEY(note_id, normalized_key),
        FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE CASCADE,
        CHECK (type IN ('text', 'number', 'checkbox', 'date', 'datetime', 'list', 'tags')),
        CHECK (value_boolean IS NULL OR value_boolean IN (0, 1)),
        CHECK (note_revision >= 1)
      );
      CREATE INDEX IF NOT EXISTS idx_note_properties_scope_key_text
        ON note_properties(project_root, normalized_key, value_text);
      CREATE INDEX IF NOT EXISTS idx_note_properties_scope_key_number
        ON note_properties(project_root, normalized_key, value_number);
      CREATE INDEX IF NOT EXISTS idx_note_properties_scope_key_boolean
        ON note_properties(project_root, normalized_key, value_boolean);

      CREATE TABLE IF NOT EXISTS note_property_items (
        note_id TEXT NOT NULL,
        normalized_key TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        project_root TEXT NOT NULL,
        value_text TEXT NOT NULL,
        normalized_text TEXT NOT NULL,
        PRIMARY KEY(note_id, normalized_key, ordinal),
        FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE CASCADE,
        CHECK (ordinal >= 0)
      );
      CREATE INDEX IF NOT EXISTS idx_note_property_items_scope_key_value
        ON note_property_items(project_root, normalized_key, normalized_text);

      CREATE TABLE IF NOT EXISTS note_property_schemas (
        project_root TEXT NOT NULL,
        normalized_key TEXT NOT NULL,
        display_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        usage_count INTEGER NOT NULL DEFAULT 0,
        invalid_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(project_root, normalized_key),
        CHECK (kind IN ('text', 'number', 'checkbox', 'date', 'datetime', 'list', 'tags')),
        CHECK (revision >= 1),
        CHECK (usage_count >= 0),
        CHECK (invalid_count >= 0)
      );

      CREATE TABLE IF NOT EXISTS note_bases (
        id TEXT PRIMARY KEY,
        principal_id TEXT NOT NULL,
        project_root TEXT NOT NULL,
        name TEXT NOT NULL,
        definition TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        trashed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY(principal_id) REFERENCES note_draft_principals(id) ON DELETE RESTRICT,
        CHECK (revision >= 1),
        CHECK (length(definition) <= 65536)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_note_bases_scope_name
        ON note_bases(principal_id, project_root, name COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_note_bases_scope_updated
        ON note_bases(principal_id, project_root, updated_at DESC);

      CREATE TABLE IF NOT EXISTS note_base_revisions (
        base_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        project_root TEXT NOT NULL,
        operation TEXT NOT NULL,
        name TEXT NOT NULL,
        definition TEXT NOT NULL,
        trashed_at INTEGER,
        base_created_at INTEGER NOT NULL,
        base_updated_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(base_id, revision),
        FOREIGN KEY(base_id) REFERENCES note_bases(id) ON DELETE CASCADE,
        CHECK (revision >= 1),
        CHECK (operation IN ('create', 'update', 'trash', 'restore')),
        CHECK (length(definition) <= 65536)
      );
      CREATE INDEX IF NOT EXISTS idx_note_base_revisions_scope
        ON note_base_revisions(project_root, base_id, revision);
    `,
    // These tables contain user recovery data. A rollback removes only the
    // accelerators and deliberately leaves durable drafts/Bases readable for a
    // later re-application instead of destroying them.
    down: `
      DROP INDEX IF EXISTS idx_note_base_revisions_scope;
      DROP INDEX IF EXISTS idx_note_bases_scope_updated;
      DROP INDEX IF EXISTS uq_note_bases_scope_name;
      DROP INDEX IF EXISTS idx_note_property_items_scope_key_value;
      DROP INDEX IF EXISTS idx_note_properties_scope_key_boolean;
      DROP INDEX IF EXISTS idx_note_properties_scope_key_number;
      DROP INDEX IF EXISTS idx_note_properties_scope_key_text;
      DROP INDEX IF EXISTS idx_note_property_documents_scope_revision;
      DROP INDEX IF EXISTS idx_note_drafts_scope_note;
      DROP INDEX IF EXISTS idx_note_drafts_scope_updated;
    `,
  },
];
