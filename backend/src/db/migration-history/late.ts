// Migration entries — the late numeric series (0040–0059, 0061–0063)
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

export const LATE_MIGRATIONS: Migration[] = [
  {
    version: '0040',
    description: 'Move process-supervisor schema under core migration ownership',
    up: `
      CREATE TABLE IF NOT EXISTS supervised_processes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        command TEXT NOT NULL,
        command_replayable INTEGER NOT NULL DEFAULT 0,
        cwd TEXT NOT NULL,
        pid INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'starting',
        exit_code INTEGER,
        signal TEXT,
        restart_count INTEGER DEFAULT 0,
        last_restart_at INTEGER,
        max_restarts INTEGER DEFAULT 3,
        restart_policy TEXT DEFAULT 'on-failure',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        ended_at INTEGER,
        provenance TEXT NOT NULL DEFAULT 'legacy-unknown',
        supervision TEXT NOT NULL DEFAULT 'legacy-unknown',
        is_background INTEGER NOT NULL DEFAULT 0,
        terminal_reason TEXT,
        terminal_error TEXT,
        stdout_snapshot TEXT,
        stderr_snapshot TEXT,
        metadata TEXT
      );

      CREATE TABLE IF NOT EXISTS process_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        process_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        event_data TEXT,
        timestamp INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS process_health_checks (
        process_id TEXT PRIMARY KEY,
        last_heartbeat INTEGER,
        check_count INTEGER DEFAULT 0,
        failure_count INTEGER DEFAULT 0,
        consecutive_failures INTEGER DEFAULT 0,
        is_healthy INTEGER DEFAULT 1,
        last_error TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_supervised_processes_session
        ON supervised_processes(session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_supervised_processes_status
        ON supervised_processes(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_process_events_process
        ON process_events(process_id, timestamp DESC);
    `,
    // Process evidence and continuation parents are user-visible recovery
    // state. A rollback may remove accelerators but must never drop the rows.
    down: `
      DROP INDEX IF EXISTS idx_process_events_process;
      DROP INDEX IF EXISTS idx_supervised_processes_status;
      DROP INDEX IF EXISTS idx_supervised_processes_session;
    `,
  },
  {
    version: '0041',
    description: 'Add durable commit witnesses for crash-safe Notes vault restore',
    up: `
      CREATE TABLE IF NOT EXISTS note_vault_restore_commits (
        archive_sha256 TEXT NOT NULL,
        project_root TEXT NOT NULL,
        manifest_sha256 TEXT NOT NULL,
        plan_token TEXT NOT NULL,
        committed_at INTEGER NOT NULL,
        PRIMARY KEY(archive_sha256, project_root),
        CHECK (length(archive_sha256) = 64),
        CHECK (length(manifest_sha256) = 64),
        CHECK (length(plan_token) = 64)
      );
      CREATE INDEX IF NOT EXISTS idx_note_vault_restore_commits_project
        ON note_vault_restore_commits(project_root, committed_at DESC);
    `,
    // Commit witnesses are recovery evidence. A rollback may remove the
    // accelerator but must not erase proof of a completed vault restore.
    down: `
      DROP INDEX IF EXISTS idx_note_vault_restore_commits_project;
    `,
  },
  {
    version: '0042',
    description: 'Persist feed visibility tombstones and explicit client error evidence',
    up: `
      CREATE TABLE IF NOT EXISTS session_feed_entries (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        CHECK (kind IN ('client_error')),
        CHECK (length(text) BETWEEN 1 AND 16384)
      );
      CREATE INDEX IF NOT EXISTS idx_session_feed_entries_session
        ON session_feed_entries(session_id, timestamp);

      CREATE TABLE IF NOT EXISTS session_feed_tombstones (
        session_id TEXT NOT NULL,
        target_key TEXT NOT NULL,
        visibility TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(session_id, target_key),
        FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        CHECK (visibility IN ('hidden', 'deleted')),
        CHECK (length(target_key) BETWEEN 1 AND 512)
      );
      CREATE INDEX IF NOT EXISTS idx_session_feed_tombstones_session
        ON session_feed_tombstones(session_id, updated_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_session_feed_tombstones_session;
      DROP TABLE IF EXISTS session_feed_tombstones;
      DROP INDEX IF EXISTS idx_session_feed_entries_session;
      DROP TABLE IF EXISTS session_feed_entries;
    `,
  },
  {
    version: '0043',
    description: 'Add the authoritative session-turn command ledger',
    up: `
      CREATE TABLE IF NOT EXISTS session_turn_commands (
        command_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        source TEXT NOT NULL,
        source_command_id TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        user_message_id TEXT NOT NULL,
        response_message_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        status TEXT NOT NULL,
        terminal_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER,
        FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        CHECK (source IN ('goal', 'collaboration', 'internal')),
        CHECK (status IN ('active', 'completed', 'failed', 'cancelled', 'waiting')),
        CHECK (length(command_key) = 40 AND command_key NOT GLOB '*[^0-9a-f]*'),
        CHECK (length(source_command_id) BETWEEN 1 AND 512),
        CHECK (length(input_hash) = 64 AND input_hash NOT GLOB '*[^0-9a-f]*'),
        CHECK (user_message_id = 'command-user-' || command_key),
        CHECK (response_message_id = 'command-response-' || command_key),
        CHECK (length(run_id) BETWEEN 1 AND 128),
        CHECK (created_at >= 0 AND updated_at >= created_at),
        CHECK (finished_at IS NULL OR finished_at >= created_at),
        CHECK (
          (status IN ('active', 'waiting') AND terminal_reason IS NULL AND finished_at IS NULL)
          OR
          (status IN ('completed', 'failed', 'cancelled')
            AND terminal_reason IS NOT NULL
            AND length(trim(terminal_reason)) BETWEEN 1 AND 2048
            AND finished_at IS NOT NULL)
        )
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_session_turn_commands_source
        ON session_turn_commands(session_id, source, source_command_id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_session_turn_commands_user_message
        ON session_turn_commands(user_message_id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_session_turn_commands_response_message
        ON session_turn_commands(response_message_id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_session_turn_commands_run
        ON session_turn_commands(run_id);
      CREATE INDEX IF NOT EXISTS idx_session_turn_commands_session_status
        ON session_turn_commands(session_id, status, updated_at);
    `,
    // Command receipts are provider-side-effect recovery evidence. Rolling
    // back an accelerator must never erase whether a command already ran.
    down: `
      DROP INDEX IF EXISTS idx_session_turn_commands_session_status;
    `,
  },
  {
    version: '0044',
    description: 'Add the inter-agent message mailbox (AgentMail)',
    up: `
      CREATE TABLE IF NOT EXISTS agent_messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        from_session_id TEXT NOT NULL,
        from_agent_id TEXT NOT NULL,
        from_role TEXT NOT NULL CHECK (from_role IN ('manager', 'worker')),
        from_label TEXT NOT NULL,
        to_session_id TEXT NOT NULL,
        to_agent_id TEXT,
        to_role TEXT NOT NULL CHECK (to_role IN ('manager', 'worker')),
        to_label TEXT NOT NULL,
        cross_project INTEGER NOT NULL DEFAULT 0,
        is_relay_request INTEGER NOT NULL DEFAULT 0,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        reply_to_message_id TEXT,
        status TEXT NOT NULL CHECK (status IN (
          'queued', 'pending_approval', 'delivered', 'answered', 'declined', 'failed'
        )),
        status_reason TEXT,
        reply TEXT,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER,
        answered_at INTEGER,
        CHECK (created_at >= 0),
        CHECK (delivered_at IS NULL OR delivered_at >= created_at),
        CHECK (answered_at IS NULL OR answered_at >= created_at)
      );
      CREATE INDEX IF NOT EXISTS idx_agent_messages_to_session_status
        ON agent_messages(to_session_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_agent_messages_from_session
        ON agent_messages(from_session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_agent_messages_thread
        ON agent_messages(thread_id, created_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_agent_messages_thread;
      DROP INDEX IF EXISTS idx_agent_messages_from_session;
      DROP INDEX IF EXISTS idx_agent_messages_to_session_status;
      DROP TABLE IF EXISTS agent_messages;
    `,
  },
  {
    version: '0045',
    description: 'Add app-wide checklists shared by humans and agents',
    up: `
      CREATE TABLE IF NOT EXISTS checklists (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 1000),
        scope TEXT NOT NULL DEFAULT 'workspace' CHECK (scope IN ('workspace', 'project', 'session')),
        project_path TEXT,
        session_id TEXT,
        items TEXT NOT NULL DEFAULT '[]',
        activity TEXT NOT NULL DEFAULT '[]',
        archived_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK (scope != 'project' OR project_path IS NOT NULL),
        CHECK (scope != 'session' OR session_id IS NOT NULL),
        CHECK (created_at >= 0 AND updated_at >= created_at)
      );
      CREATE INDEX IF NOT EXISTS idx_checklists_scope_archived
        ON checklists(scope, archived_at, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_checklists_session
        ON checklists(session_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_checklists_project
        ON checklists(project_path, updated_at DESC);
    `,
    down: `
      DROP INDEX IF EXISTS idx_checklists_project;
      DROP INDEX IF EXISTS idx_checklists_session;
      DROP INDEX IF EXISTS idx_checklists_scope_archived;
      DROP TABLE IF EXISTS checklists;
    `,
  },
  {
    version: '0046',
    description: 'Separate durable note associations from document-derived links',
    up: `
      CREATE TABLE IF NOT EXISTS note_relationships (
        from_note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        to_note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        project_root TEXT NOT NULL,
        provenance TEXT NOT NULL DEFAULT 'user' CHECK (provenance IN ('user', 'agent', 'import')),
        evidence TEXT NOT NULL DEFAULT '' CHECK (length(evidence) <= 2000),
        source_revision INTEGER NOT NULL CHECK (source_revision >= 1),
        target_revision INTEGER NOT NULL CHECK (target_revision >= 1),
        weight REAL NOT NULL DEFAULT 1 CHECK (weight > 0 AND weight <= 1),
        revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (from_note_id, to_note_id),
        CHECK (from_note_id <> to_note_id)
      );
      CREATE INDEX IF NOT EXISTS idx_note_relationships_project_from
        ON note_relationships(project_root, from_note_id);
      CREATE INDEX IF NOT EXISTS idx_note_relationships_project_to
        ON note_relationships(project_root, to_note_id);
      CREATE INDEX IF NOT EXISTS idx_note_relationships_to ON note_relationships(to_note_id);
    `,
    // Existing note_links cannot reliably distinguish manual edges from parsed
    // links. Leave them untouched rather than falsely promoting references.
    down: `DROP TABLE IF EXISTS note_relationships;`,
  },
  {
    version: '0047',
    description: 'Typed evidence relationship lifecycle and durable audit snapshots',
    up: `
      ALTER TABLE note_relationships ADD COLUMN type TEXT NOT NULL DEFAULT 'related_to'
        CHECK (type IN ('related_to','supports','contradicts','depends_on','supersedes'));
      ALTER TABLE note_relationships ADD COLUMN status TEXT NOT NULL DEFAULT 'accepted'
        CHECK (status IN ('proposed','accepted','rejected'));
      ALTER TABLE note_relationships ADD COLUMN actor_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(actor_json));
      CREATE INDEX idx_note_relationships_status ON note_relationships(project_root,status,updated_at);
      CREATE TABLE note_relationship_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_note_id TEXT NOT NULL, to_note_id TEXT NOT NULL, project_root TEXT NOT NULL,
        revision INTEGER NOT NULL, action TEXT NOT NULL, snapshot_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_note_relationship_history_pair ON note_relationship_history(project_root,from_note_id,to_note_id,id);
      ${['INSERT', 'UPDATE', 'DELETE']
        .map((action) => {
          const row = action === 'DELETE' ? 'OLD' : 'NEW';
          return `CREATE TRIGGER note_relationship_audit_${action.toLowerCase()} AFTER ${action} ON note_relationships BEGIN
          INSERT INTO note_relationship_history(from_note_id,to_note_id,project_root,revision,action,snapshot_json,created_at)
          VALUES (${row}.from_note_id,${row}.to_note_id,${row}.project_root,${row}.revision,'${action.toLowerCase()}',
            json_object('type',${row}.type,'status',${row}.status,'evidence',${row}.evidence,'weight',${row}.weight,
              'provenance',${row}.provenance,'actor',json(${row}.actor_json),'sourceRevision',${row}.source_revision,
              'targetRevision',${row}.target_revision,'createdAt',${row}.created_at,'updatedAt',${row}.updated_at),
            CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)); END;`;
        })
        .join('\n')}
      INSERT INTO note_relationship_history(from_note_id,to_note_id,project_root,revision,action,snapshot_json,created_at)
        SELECT from_note_id,to_note_id,project_root,revision,'legacy',json_object('type',type,'status',status,
          'evidence',evidence,'weight',weight,'provenance',provenance,'actor',json(actor_json),
          'sourceRevision',source_revision,'targetRevision',target_revision,'createdAt',created_at,'updatedAt',updated_at),updated_at
        FROM note_relationships;
    `,
    down: `DROP TRIGGER IF EXISTS note_relationship_audit_insert;
      DROP TRIGGER IF EXISTS note_relationship_audit_update;
      DROP TRIGGER IF EXISTS note_relationship_audit_delete;
      DROP TABLE IF EXISTS note_relationship_history;
      DROP INDEX IF EXISTS idx_note_relationships_status;
      ALTER TABLE note_relationships DROP COLUMN actor_json;
      ALTER TABLE note_relationships DROP COLUMN status;
      ALTER TABLE note_relationships DROP COLUMN type;`,
  },
  {
    version: '0048',
    description: 'Persistent opt-in revision-aware note semantic index',
    up: `
      CREATE TABLE IF NOT EXISTS note_semantic_index_state (
        project_root TEXT PRIMARY KEY, provider_identity TEXT NOT NULL,
        cursor TEXT NOT NULL DEFAULT '', opted_in_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS note_semantic_vectors (
        project_root TEXT NOT NULL, note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        provider_identity TEXT NOT NULL, revision INTEGER NOT NULL, content_hash TEXT NOT NULL,
        vector_json TEXT NOT NULL, indexed_at INTEGER NOT NULL,
        PRIMARY KEY(project_root,note_id)
      );
      CREATE INDEX IF NOT EXISTS idx_note_semantic_vectors_provider ON note_semantic_vectors(project_root,provider_identity);
    `,
    down: `DROP TABLE IF EXISTS note_semantic_vectors; DROP TABLE IF EXISTS note_semantic_index_state;`,
  },
  {
    version: '0049',
    description: 'Video generation history and wider API usage kinds',
    up: `
      -- Video generations are recorded exactly like images so spend, retention,
      -- and the gallery behave identically across media modalities.
      CREATE TABLE IF NOT EXISTS video_history (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        prompt TEXT NOT NULL,
        duration TEXT,
        aspect_ratio TEXT,
        resolution TEXT,
        mode TEXT NOT NULL CHECK (mode IN ('generate', 'edit')),
        file TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_video_history_ts ON video_history (ts DESC);

      -- The api_usage CHECK lists predate video and embedding usage. SQLite
      -- cannot alter a CHECK constraint, so rebuild the table and copy every
      -- recorded row across unchanged. Session/run attribution lives inside the
      -- detail JSON envelope, so there are no extra columns to carry over.
      CREATE TABLE IF NOT EXISTS api_usage_widened (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('image', 'video', 'tts', 'stt', 'embedding')),
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        estimated_cost_usd REAL,
        unit_measure TEXT CHECK (unit_measure IN ('images', 'videos', 'characters', 'minutes', 'tokens')),
        unit_amount REAL,
        detail TEXT
      );
      INSERT OR IGNORE INTO api_usage_widened
        SELECT id, ts, kind, provider, model, estimated_cost_usd,
               unit_measure, unit_amount, detail
        FROM api_usage;
      DROP TABLE api_usage;
      ALTER TABLE api_usage_widened RENAME TO api_usage;
      CREATE INDEX IF NOT EXISTS idx_api_usage_ts ON api_usage (ts DESC);
      CREATE INDEX IF NOT EXISTS idx_api_usage_kind_ts ON api_usage (kind, ts DESC);
    `,
    // Rebuilding the usage table back to the narrow kind list would reject the
    // video and embedding rows that now exist, so the down step preserves them.
    down: `
      DROP INDEX IF EXISTS idx_api_usage_kind_ts;
      DROP INDEX IF EXISTS idx_api_usage_ts;
      DROP TABLE IF EXISTS api_usage;
      CREATE TABLE api_usage (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('image', 'video', 'tts', 'stt', 'embedding')),
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        estimated_cost_usd REAL,
        unit_measure TEXT CHECK (unit_measure IN ('images', 'videos', 'characters', 'minutes', 'tokens')),
        unit_amount REAL,
        detail TEXT
      );
      INSERT OR IGNORE INTO api_usage
        SELECT id, ts, kind, provider, model, estimated_cost_usd,
               unit_measure, unit_amount, detail
        FROM api_usage_widened;
      DROP TABLE api_usage_widened;
      CREATE INDEX IF NOT EXISTS idx_api_usage_ts ON api_usage (ts DESC);
      CREATE INDEX IF NOT EXISTS idx_api_usage_kind_ts ON api_usage (kind, ts DESC);
      DROP INDEX IF EXISTS idx_video_history_ts;
      DROP TABLE IF EXISTS video_history;
    `,
  },
  {
    version: '0050',
    description: 'Add optional presentation icons to notes',
    up: `ALTER TABLE notes ADD COLUMN icon TEXT;`,
    down: ``,
  },
  {
    version: '0051',
    description: 'Add mutable per-agent steering queues',
    up: `
      CREATE TABLE IF NOT EXISTS agent_steering_commands (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        content TEXT NOT NULL,
        model TEXT,
        reasoning_level TEXT,
        status TEXT NOT NULL,
        position INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_agent_steering_queue
        ON agent_steering_commands(session_id, agent_id, status, position);
      CREATE INDEX IF NOT EXISTS idx_agent_steering_recent
        ON agent_steering_commands(session_id, agent_id, updated_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_agent_steering_recent;
      DROP INDEX IF EXISTS idx_agent_steering_queue;
      DROP TABLE IF EXISTS agent_steering_commands;
    `,
  },
  {
    version: '0052',
    description: 'Allow steering queue recovery for non-durable worker fixtures',
    up: `
      ALTER TABLE agent_steering_commands RENAME TO agent_steering_commands_old;
      CREATE TABLE agent_steering_commands (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        content TEXT NOT NULL,
        model TEXT,
        reasoning_level TEXT,
        status TEXT NOT NULL,
        position INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        error TEXT
      );
      INSERT INTO agent_steering_commands SELECT * FROM agent_steering_commands_old;
      DROP TABLE agent_steering_commands_old;
      CREATE INDEX IF NOT EXISTS idx_agent_steering_queue
        ON agent_steering_commands(session_id, agent_id, status, position);
      CREATE INDEX IF NOT EXISTS idx_agent_steering_recent
        ON agent_steering_commands(session_id, agent_id, updated_at);
    `,
    down: ``,
  },
  {
    version: '0053',
    description: 'Add durable project identities and icon metadata',
    up: `
      CREATE TABLE IF NOT EXISTS project_identities (
        id TEXT PRIMARY KEY,
        identity_key TEXT NOT NULL UNIQUE,
        root_path TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        icon TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_project_identities_updated
        ON project_identities(updated_at DESC);
    `,
    down: `
      DROP INDEX IF EXISTS idx_project_identities_updated;
      DROP TABLE IF EXISTS project_identities;
    `,
  },
  {
    version: '0054',
    description: 'Add neutral project roots and repository identities',
    up: `
      CREATE TABLE IF NOT EXISTS source_control_repositories (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        canonical_path TEXT NOT NULL UNIQUE,
        identity_key TEXT NOT NULL UNIQUE,
        remote TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS project_roots (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        canonical_path TEXT NOT NULL,
        label TEXT NOT NULL,
        access TEXT NOT NULL,
        source_control_kind TEXT NOT NULL,
        repository_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(project_id, canonical_path),
        FOREIGN KEY(repository_id) REFERENCES source_control_repositories(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_project_roots_project ON project_roots(project_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_project_roots_repository ON project_roots(repository_id);
    `,
    down: `
      DROP INDEX IF EXISTS idx_project_roots_repository;
      DROP INDEX IF EXISTS idx_project_roots_project;
      DROP TABLE IF EXISTS project_roots;
      DROP TABLE IF EXISTS source_control_repositories;
    `,
  },
  {
    version: '0055',
    description: 'Persist remote protocol operation receipts',
    up: `
      CREATE TABLE IF NOT EXISTS remote_operations (
        command_id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL,
        target TEXT NOT NULL,
        state TEXT NOT NULL,
        cursor INTEGER NOT NULL,
        payload_hash TEXT NOT NULL,
        issued_at INTEGER NOT NULL,
        accepted_at INTEGER,
        completed_at INTEGER,
        error TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_remote_operations_operation
        ON remote_operations(operation_id, cursor);
      CREATE INDEX IF NOT EXISTS idx_remote_operations_state
        ON remote_operations(state, updated_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_remote_operations_state;
      DROP INDEX IF EXISTS idx_remote_operations_operation;
      DROP TABLE IF EXISTS remote_operations;
    `,
  },
  {
    version: '0056',
    description: 'Accept user-sourced turns in the session-turn command ledger',
    // SQLite cannot alter a CHECK constraint, so the ledger is rebuilt with the
    // widened source list and every existing command row is copied unchanged.
    up: `
      DROP TABLE IF EXISTS session_turn_commands_widened;
      CREATE TABLE session_turn_commands_widened (
        command_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        source TEXT NOT NULL,
        source_command_id TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        user_message_id TEXT NOT NULL,
        response_message_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        status TEXT NOT NULL,
        terminal_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER,
        FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        CHECK (source IN ('goal', 'collaboration', 'internal', 'user')),
        CHECK (status IN ('active', 'completed', 'failed', 'cancelled', 'waiting')),
        CHECK (length(command_key) = 40 AND command_key NOT GLOB '*[^0-9a-f]*'),
        CHECK (length(source_command_id) BETWEEN 1 AND 512),
        CHECK (length(input_hash) = 64 AND input_hash NOT GLOB '*[^0-9a-f]*'),
        CHECK (user_message_id = 'command-user-' || command_key),
        CHECK (response_message_id = 'command-response-' || command_key),
        CHECK (length(run_id) BETWEEN 1 AND 128),
        CHECK (created_at >= 0 AND updated_at >= created_at),
        CHECK (finished_at IS NULL OR finished_at >= created_at),
        CHECK (
          (status IN ('active', 'waiting') AND terminal_reason IS NULL AND finished_at IS NULL)
          OR
          (status IN ('completed', 'failed', 'cancelled')
            AND terminal_reason IS NOT NULL
            AND length(trim(terminal_reason)) BETWEEN 1 AND 2048
            AND finished_at IS NOT NULL)
        )
      );
      INSERT INTO session_turn_commands_widened (
        command_key, session_id, source, source_command_id, input_hash,
        user_message_id, response_message_id, run_id, status, terminal_reason,
        created_at, updated_at, finished_at
      )
        SELECT command_key, session_id, source, source_command_id, input_hash,
               user_message_id, response_message_id, run_id, status, terminal_reason,
               created_at, updated_at, finished_at
        FROM session_turn_commands;
      DROP TABLE session_turn_commands;
      ALTER TABLE session_turn_commands_widened RENAME TO session_turn_commands;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_session_turn_commands_source
        ON session_turn_commands(session_id, source, source_command_id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_session_turn_commands_user_message
        ON session_turn_commands(user_message_id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_session_turn_commands_response_message
        ON session_turn_commands(response_message_id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_session_turn_commands_run
        ON session_turn_commands(run_id);
      CREATE INDEX IF NOT EXISTS idx_session_turn_commands_session_status
        ON session_turn_commands(session_id, status, updated_at);
    `,
  },
  {
    version: '0057',
    description: 'Record per-session ordered-event prune marks',
    up: `
      CREATE TABLE IF NOT EXISTS ordered_session_prune_marks (
        session_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL,
        sequence INTEGER NOT NULL,
        pruned_at INTEGER NOT NULL
      );
    `,
    down: `
      DROP TABLE IF EXISTS ordered_session_prune_marks;
    `,
  },

  // ─── Version 0058: Notes FTS trigger removal ───────────────────────────────
  // notes_fts.note_id is UNINDEXED, so the 0014 ad/au triggers deleted the old
  // FTS row with a full content-table scan on every notes write — including
  // trash, pin, and sync updates that never touch searchable text. This
  // migration only removes them and creates the rowid map shell: 0059 rebuilds
  // notes_fts as a contentless index immediately afterwards, and the resumable
  // compaction populates the map and the index from TypeScript, so spending
  // seconds backfilling rows 0059 deletes would be pure waste.
  {
    version: '0058',
    description:
      'Drop the unindexed 0014 notes_fts triggers and create the rowid map shell (0059 rebuilds the index; compaction populates the map)',
    up: `
      -- The 0014 ai/ad/au triggers maintain notes_fts by note_id, which is
      -- UNINDEXED, so every notes UPDATE/DELETE full-scans the FTS content
      -- table synchronously. They are dropped here and never recreated: 0059
      -- replaces notes_fts with a contentless index maintained from
      -- TypeScript through this map, and the resumable compaction backfills
      -- the map and the index.
      DROP TRIGGER IF EXISTS notes_fts_ai;
      DROP TRIGGER IF EXISTS notes_fts_ad;
      DROP TRIGGER IF EXISTS notes_fts_au;

      CREATE TABLE IF NOT EXISTS notes_fts_rowids (
        fts_rowid INTEGER PRIMARY KEY,
        note_id TEXT NOT NULL UNIQUE
      );
    `,
    down: `
      DROP TRIGGER IF EXISTS notes_fts_au;
      DROP TRIGGER IF EXISTS notes_fts_ad;
      DROP TRIGGER IF EXISTS notes_fts_ai;
      DROP TABLE IF EXISTS notes_fts_rowids;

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
  },

  // ─── Version 0059: File-backed notes — contentless FTS + revision blobs ────
  // Project documents are files; the DB must stop duplicating them. Three
  // structural changes land together, with the data backfill left to the
  // resumable TypeScript compaction pass (it needs filesystem access):
  //   - notes gains derived content columns (hash/bytes/aliases/has_refs) so
  //     no SQL ever has to read, LIKE-filter, or substring notes.content for a
  //     project document.
  //   - notes_fts is rebuilt contentless (tokens + rowids only) and indexing
  //     moves to TypeScript helpers — the 0058 triggers are dropped for good.
  //     notes_fts_rowids remains as the note_id ↔ fts_rowid map.
  //   - note_revisions moves to deduplicated compressed blobs; the old table
  //     is renamed note_revisions_legacy until compaction drains it.
  {
    version: '0059',
    description:
      'File-backed notes: contentless FTS, derived content columns, and revision blobs (down restores the schema only, not deleted data)',
    up: `
      -- Derived metadata so SQL never reads notes.content for project docs.
      ALTER TABLE notes ADD COLUMN content_hash TEXT;
      ALTER TABLE notes ADD COLUMN content_bytes INTEGER;
      ALTER TABLE notes ADD COLUMN aliases TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE notes ADD COLUMN has_refs INTEGER NOT NULL DEFAULT 0;

      -- Contentless index: tokens and rowids only, keyed through the 0058 map.
      DROP TRIGGER IF EXISTS notes_fts_ai;
      DROP TRIGGER IF EXISTS notes_fts_ad;
      DROP TRIGGER IF EXISTS notes_fts_au;
      DROP TABLE IF EXISTS notes_fts;
      CREATE VIRTUAL TABLE notes_fts USING fts5(
        title, content, tags,
        content = '',
        contentless_delete = 1,
        detail = column,
        tokenize = 'porter unicode61'
      );

      -- Compressed, hash-deduplicated revision bodies.
      CREATE TABLE IF NOT EXISTS note_revision_blobs (
        id INTEGER PRIMARY KEY,
        hash TEXT NOT NULL UNIQUE,
        codec TEXT NOT NULL,
        raw_bytes INTEGER NOT NULL,
        data BLOB NOT NULL
      );

      ALTER TABLE note_revisions RENAME TO note_revisions_legacy;
      DROP INDEX IF EXISTS idx_note_revisions_project_note;
      CREATE TABLE note_revisions (
        note_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        project_root TEXT NOT NULL,
        operation TEXT NOT NULL,
        title TEXT NOT NULL,
        content_blob_id INTEGER NOT NULL REFERENCES note_revision_blobs(id),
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
      CREATE INDEX idx_note_revisions_project_note
        ON note_revisions(project_root, note_id, revision DESC);

      -- Resumable background-compaction progress (key → JSON state).
      CREATE TABLE IF NOT EXISTS notes_compaction_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `,
    // Restore the schema only: bodies dropped by compaction (project-document
    // content, drained legacy revisions) live in their source files and are
    // intentionally not recreated.
    down: `
      DROP TABLE IF EXISTS notes_compaction_state;
      DROP TABLE IF EXISTS note_revisions;
      DROP TABLE IF EXISTS note_revision_blobs;
      ALTER TABLE note_revisions_legacy RENAME TO note_revisions;
      CREATE INDEX IF NOT EXISTS idx_note_revisions_project_note
        ON note_revisions(project_root, note_id, revision DESC);

      DROP TABLE IF EXISTS notes_fts;
      CREATE VIRTUAL TABLE notes_fts USING fts5(
        note_id UNINDEXED, title, content, tags,
        tokenize = 'porter unicode61'
      );
      CREATE TRIGGER notes_fts_ai AFTER INSERT ON notes BEGIN
        DELETE FROM notes_fts
          WHERE rowid = (SELECT fts_rowid FROM notes_fts_rowids WHERE note_id = new.id);
        DELETE FROM notes_fts_rowids WHERE note_id = new.id;
        INSERT INTO notes_fts_rowids(note_id) VALUES (new.id);
        INSERT INTO notes_fts(rowid, note_id, title, content, tags)
          VALUES (
            (SELECT fts_rowid FROM notes_fts_rowids WHERE note_id = new.id),
            new.id, new.title, new.content, new.tags
          );
      END;
      CREATE TRIGGER notes_fts_ad AFTER DELETE ON notes BEGIN
        DELETE FROM notes_fts
          WHERE rowid = (SELECT fts_rowid FROM notes_fts_rowids WHERE note_id = old.id);
        DELETE FROM notes_fts_rowids WHERE note_id = old.id;
      END;
      CREATE TRIGGER notes_fts_au AFTER UPDATE OF id, title, content, tags ON notes
      WHEN old.id IS NOT new.id
        OR old.title IS NOT new.title
        OR old.content IS NOT new.content
        OR old.tags IS NOT new.tags
      BEGIN
        DELETE FROM notes_fts
          WHERE rowid = (SELECT fts_rowid FROM notes_fts_rowids WHERE note_id = old.id);
        DELETE FROM notes_fts_rowids WHERE note_id = old.id;
        INSERT INTO notes_fts_rowids(note_id) VALUES (new.id);
        INSERT INTO notes_fts(rowid, note_id, title, content, tags)
          VALUES (
            (SELECT fts_rowid FROM notes_fts_rowids WHERE note_id = new.id),
            new.id, new.title, new.content, new.tags
          );
      END;

      ALTER TABLE notes DROP COLUMN has_refs;
      ALTER TABLE notes DROP COLUMN aliases;
      ALTER TABLE notes DROP COLUMN content_bytes;
      ALTER TABLE notes DROP COLUMN content_hash;
    `,
  },
  {
    version: '0061',
    description: 'Persist inline review comments on a chat diff',
    up: `
      CREATE TABLE IF NOT EXISTS session_review_comments (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        line INTEGER NOT NULL CHECK (line >= 1),
        side TEXT NOT NULL CHECK (side IN ('old', 'new')),
        staged INTEGER NOT NULL CHECK (staged IN (0, 1)),
        body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 8000),
        hunk_header TEXT,
        status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
        sent_batch_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_session_review_comments_session
        ON session_review_comments(session_id, status, created_at);
    `,
    down: `
      DROP INDEX IF EXISTS idx_session_review_comments_session;
      DROP TABLE IF EXISTS session_review_comments;
    `,
  },
  {
    version: '0062',
    description:
      'Durable run resumption: interrupted-run continuation ledger and per-session pending usage-limit resumes',
    up: `
      -- One row per interrupted run that was considered for automatic
      -- continuation. source_run_id is the primary key, so a run is resumed at
      -- most once across any number of restarts.
      CREATE TABLE IF NOT EXISTS session_run_resumes (
        source_run_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'admitted', 'skipped')),
        command_key TEXT,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_session_run_resumes_state
        ON session_run_resumes(state);

      -- At most one pending usage-limit resume per session. The row is the
      -- durable record a restart re-arms; clearing it is the user's "Cancel".
      CREATE TABLE IF NOT EXISTS session_pending_resumes (
        session_id TEXT PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        reason TEXT NOT NULL CHECK (reason IN ('usage_limit')),
        provider TEXT,
        model TEXT,
        resume_at INTEGER NOT NULL,
        attempt INTEGER NOT NULL CHECK (attempt >= 0),
        state TEXT NOT NULL CHECK (state IN ('scheduled', 'resuming')),
        message TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `,
    down: `
      DROP TABLE IF EXISTS session_pending_resumes;
      DROP INDEX IF EXISTS idx_session_run_resumes_state;
      DROP TABLE IF EXISTS session_run_resumes;
    `,
  },
  {
    version: '0063',
    description: 'Pending usage-limit resumes remember the stopped run whose output they continue',
    up: `
      ALTER TABLE session_pending_resumes ADD COLUMN source_run_id TEXT;
    `,
    down: `
      ALTER TABLE session_pending_resumes DROP COLUMN source_run_id;
    `,
  },
  {
    version: '0064',
    description: 'Turn commands remember the chosen model so automatic resumes keep it',
    up: `
      ALTER TABLE session_turn_commands ADD COLUMN preferred_model TEXT;
    `,
    down: `
      ALTER TABLE session_turn_commands DROP COLUMN preferred_model;
    `,
  },
  {
    version: '0065',
    description: 'Closing a project persists it out of the workspace listing',
    up: `
      ALTER TABLE workspace_navigation ADD COLUMN hidden_projects TEXT;
      ALTER TABLE workspace_navigation ADD COLUMN opened_projects TEXT;
    `,
    down: `
      ALTER TABLE workspace_navigation DROP COLUMN opened_projects;
      ALTER TABLE workspace_navigation DROP COLUMN hidden_projects;
    `,
  },
  {
    version: '0066',
    description: 'Vault notes record their file-backed body path under notes/',
    up: `
      ALTER TABLE notes ADD COLUMN source_path TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_notes_source_path ON notes(source_path);
    `,
    down: `
      DROP INDEX IF EXISTS idx_notes_source_path;
      ALTER TABLE notes DROP COLUMN source_path;
    `,
  },
  {
    version: '0067',
    description: 'Vault source paths are unique per project, not globally',
    up: `
      DROP INDEX IF EXISTS idx_notes_source_path;
      CREATE INDEX IF NOT EXISTS idx_notes_source_path_project
        ON notes(project_root, source_path);
    `,
    down: `
      DROP INDEX IF EXISTS idx_notes_source_path_project;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_notes_source_path ON notes(source_path);
    `,
  },
  {
    version: '0068',
    description: 'Durable agent queue controls and delivery evidence',
    up: `
      ALTER TABLE agent_steering_commands ADD COLUMN bypass_pause INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE agent_steering_commands ADD COLUMN native_pending INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE agent_steering_commands ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE agent_steering_commands ADD COLUMN delivery TEXT;
      ALTER TABLE agent_steering_commands ADD COLUMN input_hash TEXT;
      ALTER TABLE agent_steering_commands ADD COLUMN payload TEXT;
      ALTER TABLE agent_steering_commands ADD COLUMN response_id TEXT;
      ALTER TABLE agent_steering_commands ADD COLUMN accepted_at INTEGER;
      CREATE INDEX idx_steering_response ON agent_steering_commands(session_id,response_id)
        WHERE response_id IS NOT NULL;
      CREATE TABLE agent_queue_state (
        session_id TEXT NOT NULL, agent_id TEXT NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (session_id, agent_id)
      );
      CREATE INDEX idx_steering_order ON agent_steering_commands
        (session_id, agent_id, status, priority DESC, position);
      CREATE TRIGGER steering_insert AFTER INSERT ON agent_steering_commands BEGIN
        INSERT INTO agent_queue_state(session_id,agent_id,revision) VALUES(NEW.session_id,NEW.agent_id,1)
        ON CONFLICT(session_id,agent_id) DO UPDATE SET revision=revision+1;
      END;
      CREATE TRIGGER steering_update AFTER UPDATE ON agent_steering_commands BEGIN
        INSERT INTO agent_queue_state(session_id,agent_id,revision) VALUES(NEW.session_id,NEW.agent_id,1)
        ON CONFLICT(session_id,agent_id) DO UPDATE SET revision=revision+1;
      END;
    `,
    down: `
      DROP TRIGGER steering_update;
      DROP TRIGGER steering_insert;
      DROP INDEX idx_steering_order;
      DROP INDEX idx_steering_response;
      ALTER TABLE agent_steering_commands DROP COLUMN accepted_at;
      ALTER TABLE agent_steering_commands DROP COLUMN response_id;
      DROP TABLE agent_queue_state;
      ALTER TABLE agent_steering_commands DROP COLUMN payload;
      ALTER TABLE agent_steering_commands DROP COLUMN input_hash;
      ALTER TABLE agent_steering_commands DROP COLUMN delivery;
      ALTER TABLE agent_steering_commands DROP COLUMN bypass_pause;
      ALTER TABLE agent_steering_commands DROP COLUMN native_pending;
      ALTER TABLE agent_steering_commands DROP COLUMN priority;
    `,
  },
  {
    version: '0069',
    description: 'Account-scoped provider observations and editable billing notes',
    up: `
      CREATE TABLE provider_memory (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        account_ref TEXT NOT NULL,
        slot TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('api','cli','runtime','user')),
        body TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        expires_at INTEGER,
        UNIQUE (provider, account_ref, slot)
      );
    `,
    down: 'DROP TABLE provider_memory;',
  },
  {
    version: '0070',
    description: 'Separate pending legacy user projections from admitted turns',
    up: `
      CREATE TABLE IF NOT EXISTS agent_queue_projections (
        message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        command_id TEXT NOT NULL UNIQUE REFERENCES agent_steering_commands(id) ON DELETE CASCADE
      );
      CREATE TRIGGER IF NOT EXISTS erase_session_queues AFTER DELETE ON sessions BEGIN
        DELETE FROM agent_steering_commands WHERE session_id = OLD.id;
        DELETE FROM agent_queue_state WHERE session_id = OLD.id;
      END;
    `,
    // A downgrade cannot safely infer admission or restore a prior branch.
    // Keep the projection bindings and queue evidence on disk.
  },
  {
    version: '0071',
    description: 'Retain account, generation options and restrictions for automatic resumes',
    up: 'ALTER TABLE session_turn_commands ADD COLUMN resume_options TEXT;',
    down: 'ALTER TABLE session_turn_commands DROP COLUMN resume_options;',
  },
  {
    version: '0072',
    description: 'Accept agent-sourced turns in the session-turn command ledger',
    // SQLite cannot alter a CHECK constraint, so the ledger is rebuilt with the
    // widened source list and every existing command row is copied unchanged.
    up: `
      DROP TABLE IF EXISTS session_turn_commands_widened;
      CREATE TABLE session_turn_commands_widened (
        command_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        source TEXT NOT NULL,
        source_command_id TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        user_message_id TEXT NOT NULL,
        response_message_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        status TEXT NOT NULL,
        terminal_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER,
        preferred_model TEXT,
        resume_options TEXT,
        FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        CHECK (source IN ('goal', 'collaboration', 'internal', 'user', 'agent')),
        CHECK (status IN ('active', 'completed', 'failed', 'cancelled', 'waiting')),
        CHECK (length(command_key) = 40 AND command_key NOT GLOB '*[^0-9a-f]*'),
        CHECK (length(source_command_id) BETWEEN 1 AND 512),
        CHECK (length(input_hash) = 64 AND input_hash NOT GLOB '*[^0-9a-f]*'),
        CHECK (user_message_id = 'command-user-' || command_key),
        CHECK (response_message_id = 'command-response-' || command_key),
        CHECK (length(run_id) BETWEEN 1 AND 128),
        CHECK (created_at >= 0 AND updated_at >= created_at),
        CHECK (finished_at IS NULL OR finished_at >= created_at),
        CHECK (
          (status IN ('active', 'waiting') AND terminal_reason IS NULL AND finished_at IS NULL)
          OR
          (status IN ('completed', 'failed', 'cancelled')
            AND terminal_reason IS NOT NULL
            AND length(trim(terminal_reason)) BETWEEN 1 AND 2048
            AND finished_at IS NOT NULL)
        )
      );
      INSERT INTO session_turn_commands_widened (
        command_key, session_id, source, source_command_id, input_hash,
        user_message_id, response_message_id, run_id, status, terminal_reason,
        created_at, updated_at, finished_at, preferred_model, resume_options
      )
        SELECT command_key, session_id, source, source_command_id, input_hash,
               user_message_id, response_message_id, run_id, status, terminal_reason,
               created_at, updated_at, finished_at, preferred_model, resume_options
        FROM session_turn_commands;
      DROP TABLE session_turn_commands;
      ALTER TABLE session_turn_commands_widened RENAME TO session_turn_commands;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_session_turn_commands_source
        ON session_turn_commands(session_id, source, source_command_id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_session_turn_commands_user_message
        ON session_turn_commands(user_message_id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_session_turn_commands_response_message
        ON session_turn_commands(response_message_id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_session_turn_commands_run
        ON session_turn_commands(run_id);
      CREATE INDEX IF NOT EXISTS idx_session_turn_commands_session_status
        ON session_turn_commands(session_id, status, updated_at);
    `,
  },
  {
    version: '0073',
    description: 'Bind explicit workspace checklists to their registered workspace root',
    // Existing ownerless workspace rows remain durable but are not visible in
    // an arbitrary workspace. No migration guesses an ownership path.
    up: 'ALTER TABLE checklists ADD COLUMN workspace_path TEXT;',
    down: 'ALTER TABLE checklists DROP COLUMN workspace_path;',
  },
  {
    version: '0074',
    description: 'Bind explicit workspace goals to their registered workspace root',
    // Existing unowned workspace goals are retained but cannot be resumed
    // or shown in a workspace until ownership is explicitly repaired.
    up: 'ALTER TABLE goals ADD COLUMN workspace_path TEXT;',
    down: 'ALTER TABLE goals DROP COLUMN workspace_path;',
  },
];
