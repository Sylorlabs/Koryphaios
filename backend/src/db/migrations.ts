// Database Migrations — runner, ledger and postcondition machinery.
//
// The migration *entries* live in `db/migration-history/` (grouped modules
// concatenated by `migration-history/index.ts` into the frozen, explicit
// MIGRATIONS sequence). This file owns everything else: the `_migrations`
// ledger table, checksum enforcement, interrupted-migration repair,
// postcondition attestation and rollback.

import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { serverLog } from '../logger';
import { reportStartupPhase } from '../runtime/startup-status';
import { createDatabaseBackup } from './backup';
import type { Migration, MigrationRecord } from './migration-history/types';
import { MIGRATIONS } from './migration-history';
import { migrateLegacySteering } from './legacy-steering';

export type { Migration, MigrationRecord } from './migration-history/types';
export { MIGRATIONS } from './migration-history';

// ─── Migration Runner ────────────────────────────────────────────────────────

interface SqliteTableColumn {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

interface SqliteIndex {
  name: string;
  unique: number;
}

interface SqliteIndexColumn {
  seqno: number;
  name: string;
}

interface SqliteForeignKey {
  table: string;
  from: string;
  to: string;
  on_delete: string;
}

const STRONG_CHECKSUM_PREFIX = 'sha256:';

export class MigrationRunner {
  private db: Database;
  private dbPath?: string;
  private migrationsTable = '_migrations';

  constructor(db: Database, dbPath?: string) {
    this.db = db;
    this.dbPath = dbPath;
    const busyTimeout = this.db
      .query<{ timeout: number }, []>('PRAGMA busy_timeout')
      .get()?.timeout;
    if ((busyTimeout ?? 0) < 5_000) this.db.exec('PRAGMA busy_timeout = 5000;');
    this.ensureMigrationsTable();
  }

  /**
   * Create the migrations tracking table if it doesn't exist
   */
  private ensureMigrationsTable(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS ${this.migrationsTable} (
        version TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        applied_at INTEGER NOT NULL,
        checksum TEXT NOT NULL
      )
    `);
  }

  /**
   * Get all applied migrations
   */
  getAppliedMigrations(): MigrationRecord[] {
    const records = this.db
      .query<MigrationRecord, []>(
        `SELECT version, description, applied_at AS appliedAt, checksum
         FROM ${this.migrationsTable} ORDER BY version`,
      )
      .all();
    for (const record of records) {
      const migration = MIGRATIONS.find((candidate) => candidate.version === record.version);
      if (migration) this.assertStoredChecksum(record, migration);
    }
    return records;
  }

  /**
   * Get pending migrations
   */
  getPendingMigrations(): Migration[] {
    const applied = new Set(this.getAppliedMigrations().map((m) => m.version));
    return MIGRATIONS.filter((m) => !applied.has(m.version));
  }

  /**
   * Calculate checksum for a migration
   */
  private calculateChecksum(migration: Migration): string {
    return `${STRONG_CHECKSUM_PREFIX}${createHash('sha256').update(migration.up).digest('hex')}`;
  }

  /**
   * Older releases stored an unversioned, non-cryptographic checksum. Those
   * rows remain readable; every row written by this runner is strong and is
   * enforced on all later startups.
   */
  private assertStoredChecksum(record: MigrationRecord, migration: Migration): void {
    if (!record.checksum.startsWith(STRONG_CHECKSUM_PREFIX)) return;
    if (record.checksum !== this.calculateChecksum(migration)) {
      throw new Error(
        `Migration ${migration.version} checksum mismatch: the registered migration changed after it was applied`,
      );
    }
  }

  private quoteIdentifier(identifier: string): string {
    if (!/^[a-z0-9_]+$/i.test(identifier)) {
      throw new Error(`Unsafe SQLite identifier: ${identifier}`);
    }
    return `"${identifier}"`;
  }

  private getColumns(table: string): SqliteTableColumn[] {
    return this.db
      .query(`PRAGMA table_info(${this.quoteIdentifier(table)})`)
      .all() as SqliteTableColumn[];
  }

  private getSchemaSql(type: 'table' | 'trigger' | 'index', name: string): string | null {
    const row = this.db
      .query<{ sql: string | null }, [string, string]>(
        'SELECT sql FROM sqlite_master WHERE type = ? AND name = ?',
      )
      .get(type, name);
    return row?.sql ?? null;
  }

  private requireColumns(
    table: string,
    requirements: Record<
      string,
      { type?: string; notNull?: boolean; primaryKey?: boolean; defaultValue?: string }
    >,
  ): void {
    if (!this.getSchemaSql('table', table)) {
      throw new Error(`Migration postcondition failed: table ${table} is missing`);
    }
    const columns = new Map(this.getColumns(table).map((column) => [column.name, column]));
    for (const [name, requirement] of Object.entries(requirements)) {
      const column = columns.get(name);
      if (!column) {
        throw new Error(`Migration postcondition failed: ${table}.${name} is missing`);
      }
      if (requirement.type && column.type.toUpperCase() !== requirement.type.toUpperCase()) {
        throw new Error(
          `Migration postcondition failed: ${table}.${name} must be ${requirement.type}`,
        );
      }
      if (requirement.notNull !== undefined && Boolean(column.notnull) !== requirement.notNull) {
        throw new Error(
          `Migration postcondition failed: ${table}.${name} has the wrong nullability`,
        );
      }
      const primaryKeyMatches = requirement.primaryKey
        ? column.pk === 1 &&
          [...columns.values()].filter((candidate) => candidate.pk > 0).length === 1
        : column.pk === 0;
      if (requirement.primaryKey !== undefined && !primaryKeyMatches) {
        throw new Error(
          `Migration postcondition failed: ${table}.${name} has the wrong primary-key shape`,
        );
      }
      if (requirement.defaultValue !== undefined) {
        const actual = (column.dflt_value ?? '').replace(/[()'"\s]/g, '').toLowerCase();
        const expected = requirement.defaultValue.replace(/[()'"\s]/g, '').toLowerCase();
        if (actual !== expected) {
          throw new Error(`Migration postcondition failed: ${table}.${name} has the wrong default`);
        }
      }
    }
  }

  private hasIndex(table: string, columns: string[], unique?: boolean): boolean {
    const indexes = this.db
      .query(`PRAGMA index_list(${this.quoteIdentifier(table)})`)
      .all() as SqliteIndex[];
    return indexes.some((index) => {
      if (unique !== undefined && Boolean(index.unique) !== unique) return false;
      const actual = (
        this.db
          .query(`PRAGMA index_info(${this.quoteIdentifier(index.name)})`)
          .all() as SqliteIndexColumn[]
      )
        .sort((left, right) => left.seqno - right.seqno)
        .map((column) => column.name);
      return (
        actual.length === columns.length && actual.every((name, offset) => name === columns[offset])
      );
    });
  }

  private requireIndex(table: string, columns: string[], unique?: boolean): void {
    if (!this.hasIndex(table, columns, unique)) {
      const kind = unique ? 'unique index' : 'index';
      throw new Error(
        `Migration postcondition failed: ${table} needs ${kind} (${columns.join(', ')})`,
      );
    }
  }

  private requireCompositePrimaryKey(table: string, columns: string[]): void {
    const actual = this.getColumns(table)
      .filter((column) => column.pk > 0)
      .sort((left, right) => left.pk - right.pk)
      .map((column) => column.name);
    if (
      actual.length !== columns.length ||
      !actual.every((column, offset) => column === columns[offset])
    ) {
      throw new Error(
        `Migration postcondition failed: ${table} needs primary key (${columns.join(', ')})`,
      );
    }
  }

  private requireForeignKey(
    table: string,
    from: string,
    referencedTable: string,
    to: string,
    onDelete: 'CASCADE' | 'RESTRICT',
  ): void {
    const foreignKeys = this.db
      .query(`PRAGMA foreign_key_list(${this.quoteIdentifier(table)})`)
      .all() as SqliteForeignKey[];
    if (
      !foreignKeys.some(
        (foreignKey) =>
          foreignKey.table === referencedTable &&
          foreignKey.from === from &&
          foreignKey.to === to &&
          foreignKey.on_delete.toUpperCase() === onDelete,
      )
    ) {
      throw new Error(
        `Migration postcondition failed: ${table}.${from} must reference ${referencedTable}.${to} ON DELETE ${onDelete}`,
      );
    }
  }

  private requireCascadeForeignKey(table: string, from: string): void {
    const foreignKeys = this.db
      .query(`PRAGMA foreign_key_list(${this.quoteIdentifier(table)})`)
      .all() as SqliteForeignKey[];
    if (
      !foreignKeys.some(
        (foreignKey) =>
          foreignKey.table === 'sessions' &&
          foreignKey.from === from &&
          foreignKey.to === 'id' &&
          foreignKey.on_delete.toUpperCase() === 'CASCADE',
      )
    ) {
      throw new Error(
        `Migration postcondition failed: ${table}.${from} must cascade to sessions.id`,
      );
    }
  }

  private requireCheck(table: string, expression: string): void {
    const sql = this.getSchemaSql('table', table);
    const normalized = (sql ?? '').toLowerCase().replace(/['"`\s]/g, '');
    const expected = expression.toLowerCase().replace(/['"`\s]/g, '');
    if (!normalized.includes(expected)) {
      throw new Error(`Migration postcondition failed: ${table} is missing ${expression}`);
    }
  }

  private validateSessionRunSchema(): void {
    this.requireColumns('session_runs', {
      session_id: { type: 'TEXT', primaryKey: true },
      run_id: { type: 'TEXT', notNull: false },
      revision: { type: 'INTEGER', notNull: true, defaultValue: '0' },
      phase: { type: 'TEXT', notNull: true, defaultValue: 'idle' },
      status: { type: 'TEXT', notNull: true, defaultValue: 'idle' },
      waiting_reason: { type: 'TEXT', notNull: true, defaultValue: '' },
      active_agent_ids: { type: 'TEXT', notNull: true, defaultValue: '[]' },
      started_at: { type: 'INTEGER', notNull: false },
      updated_at: { type: 'INTEGER', notNull: true },
      finished_at: { type: 'INTEGER', notNull: false },
      terminal_reason: { type: 'TEXT', notNull: false },
    });
    this.requireCascadeForeignKey('session_runs', 'session_id');
    this.requireCheck(
      'session_runs',
      "CHECK (status IN ('idle', 'active', 'waiting', 'terminal'))",
    );
    this.requireCheck(
      'session_runs',
      "CHECK (phase IN ('idle', 'analyzing', 'thinking', 'streaming', 'tool_calling', 'waiting_terminal', 'waiting_user', 'compacting', 'done', 'error', 'cancelled'))",
    );

    this.requireColumns('session_run_events', {
      event_id: { type: 'TEXT', primaryKey: true },
      session_id: { type: 'TEXT', notNull: true },
      run_id: { type: 'TEXT', notNull: false },
      revision: { type: 'INTEGER', notNull: true },
      payload: { type: 'TEXT', notNull: true },
      created_at: { type: 'INTEGER', notNull: true },
      published_at: { type: 'INTEGER', notNull: false },
    });
    this.requireCascadeForeignKey('session_run_events', 'session_id');
    this.requireIndex('session_run_events', ['session_id', 'revision'], true);
    this.requireIndex('session_run_events', ['published_at', 'created_at'], false);
  }

  private validateContinuationSchema(): void {
    this.validateSessionRunSchema();
    this.requireColumns('session_runs', {
      continuation_id: { type: 'TEXT', notNull: false },
    });
    this.requireColumns('session_run_events', {
      dead_letter_reason: { type: 'TEXT', notNull: false },
    });
    this.requireColumns('user_inputs', {
      run_id: { type: 'TEXT', notNull: false },
      run_revision: { type: 'INTEGER', notNull: false },
      status: { type: 'TEXT', notNull: false },
    });
    this.requireColumns('session_run_continuations', {
      id: { type: 'TEXT', primaryKey: true },
      session_id: { type: 'TEXT', notNull: true },
      run_id: { type: 'TEXT', notNull: true },
      wait_revision: { type: 'INTEGER', notNull: true },
      kind: { type: 'TEXT', notNull: true },
      state: { type: 'TEXT', notNull: true, defaultValue: 'pending' },
      payload: { type: 'TEXT', notNull: true },
      created_at: { type: 'INTEGER', notNull: true },
      updated_at: { type: 'INTEGER', notNull: true },
    });
    this.requireCascadeForeignKey('session_run_continuations', 'session_id');
    this.requireIndex('session_run_continuations', ['session_id', 'run_id', 'wait_revision'], true);
    this.requireIndex('session_run_continuations', ['state', 'updated_at'], false);
    this.requireCheck(
      'session_run_continuations',
      "CHECK (kind IN ('user_question', 'process_set'))",
    );
    this.requireCheck(
      'session_run_continuations',
      "CHECK (state IN ('pending', 'ready', 'claimed', 'consumed', 'cancelled'))",
    );

    const triggerSql = this.getSchemaSql('trigger', 'trg_sessions_seed_session_run');
    const normalizedTrigger = (triggerSql ?? '').toLowerCase().replace(/['"`\s]/g, '');
    if (
      !normalizedTrigger.includes('afterinsertonsessions') ||
      !normalizedTrigger.includes('insertorignoreintosession_runs')
    ) {
      throw new Error(
        'Migration postcondition failed: session run seed trigger is missing or incompatible',
      );
    }

    const missing = this.db
      .query<{ count: number }, []>(
        `SELECT COUNT(*) AS count
         FROM sessions
         LEFT JOIN session_runs ON session_runs.session_id = sessions.id
         WHERE session_runs.session_id IS NULL`,
      )
      .get()?.count;
    if ((missing ?? 0) !== 0) {
      throw new Error('Migration postcondition failed: not every session has a session run');
    }
  }

  private validateContinuationProcessSchema(): void {
    const table = 'session_run_continuation_processes';
    this.requireColumns(table, {
      continuation_id: { type: 'TEXT', notNull: true },
      process_id: { type: 'TEXT', notNull: true },
    });
    this.requireCompositePrimaryKey(table, ['continuation_id', 'process_id']);
    this.requireIndex(table, ['process_id', 'continuation_id'], false);
    this.requireForeignKey(table, 'continuation_id', 'session_run_continuations', 'id', 'CASCADE');
    this.requireForeignKey(table, 'process_id', 'supervised_processes', 'id', 'RESTRICT');

    const liveContinuations =
      this.db
        .query<{ count: number }, []>(
          `SELECT COUNT(*) AS count
           FROM session_run_continuations
           WHERE kind = 'process_set' AND state IN ('pending', 'ready', 'claimed')`,
        )
        .get()?.count ?? 0;
    const referenceCount =
      this.db
        .query<{ count: number }, []>(
          `SELECT COUNT(*) AS count FROM session_run_continuation_processes`,
        )
        .get()?.count ?? 0;
    const processTablePresent = Boolean(this.getSchemaSql('table', 'supervised_processes'));
    if (!processTablePresent) {
      if (liveContinuations !== 0 || referenceCount !== 0) {
        throw new Error(
          'Migration postcondition failed: live process continuations require supervised_processes',
        );
      }
      return;
    }

    const foreignKeyViolations = this.db
      .query(`PRAGMA foreign_key_check(${this.quoteIdentifier(table)})`)
      .all();
    if (foreignKeyViolations.length !== 0) {
      throw new Error(
        'Migration postcondition failed: continuation process ownership has foreign-key violations',
      );
    }

    const invalidPayloads =
      this.db
        .query<{ count: number }, []>(
          `SELECT COUNT(*) AS count
           FROM session_run_continuations AS continuation
           WHERE continuation.kind = 'process_set'
             AND continuation.state IN ('pending', 'ready', 'claimed')
             AND (
               json_type(
                 CASE WHEN json_valid(continuation.payload)
                   THEN continuation.payload ELSE '{}' END,
                 '$.processIds'
               ) IS NOT 'array'
               OR NOT EXISTS (
                 SELECT 1
                 FROM json_each(
                   CASE WHEN json_valid(continuation.payload)
                     THEN continuation.payload ELSE '{"processIds":[]}' END,
                   '$.processIds'
                 ) AS item
                 WHERE item.type = 'text' AND length(CAST(item.value AS TEXT)) > 0
               )
             )`,
        )
        .get()?.count ?? 0;
    if (invalidPayloads !== 0) {
      throw new Error(
        'Migration postcondition failed: a live process continuation has no valid process set',
      );
    }

    const expectedProjection = `
      SELECT continuation.id AS continuation_id, CAST(item.value AS TEXT) AS process_id
      FROM session_run_continuations AS continuation
      JOIN json_each(
        CASE WHEN json_valid(continuation.payload)
          THEN continuation.payload ELSE '{"processIds":[]}' END,
        '$.processIds'
      ) AS item
      WHERE continuation.kind = 'process_set'
        AND continuation.state IN ('pending', 'ready', 'claimed')
        AND item.type = 'text'
        AND length(CAST(item.value AS TEXT)) > 0
      GROUP BY continuation.id, CAST(item.value AS TEXT)`;
    const missingReferences =
      this.db
        .query<{ count: number }, []>(
          `SELECT COUNT(*) AS count FROM (
             ${expectedProjection}
             EXCEPT
             SELECT continuation_id, process_id
             FROM session_run_continuation_processes
           )`,
        )
        .get()?.count ?? 0;
    const extraReferences =
      this.db
        .query<{ count: number }, []>(
          `SELECT COUNT(*) AS count FROM (
             SELECT reference.continuation_id, reference.process_id
             FROM session_run_continuation_processes AS reference
             JOIN session_run_continuations AS continuation
               ON continuation.id = reference.continuation_id
             WHERE continuation.kind = 'process_set'
               AND continuation.state IN ('pending', 'ready', 'claimed')
             EXCEPT
             ${expectedProjection}
           )`,
        )
        .get()?.count ?? 0;
    const nonLiveReferences =
      this.db
        .query<{ count: number }, []>(
          `SELECT COUNT(*) AS count
           FROM session_run_continuation_processes AS reference
           LEFT JOIN session_run_continuations AS continuation
             ON continuation.id = reference.continuation_id
           WHERE continuation.id IS NULL
              OR continuation.kind <> 'process_set'
              OR continuation.state NOT IN ('pending', 'ready', 'claimed')`,
        )
        .get()?.count ?? 0;
    const crossSessionReferences =
      this.db
        .query<{ count: number }, []>(
          `SELECT COUNT(*) AS count
           FROM session_run_continuation_processes AS reference
           JOIN session_run_continuations AS continuation
             ON continuation.id = reference.continuation_id
           JOIN supervised_processes AS process ON process.id = reference.process_id
           WHERE process.session_id <> continuation.session_id`,
        )
        .get()?.count ?? 0;
    if (
      missingReferences !== 0 ||
      extraReferences !== 0 ||
      nonLiveReferences !== 0 ||
      crossSessionReferences !== 0
    ) {
      throw new Error(
        'Migration postcondition failed: continuation process ownership does not match live waits',
      );
    }
  }

  private validateProcessSupervisorSchema(): void {
    this.requireColumns('supervised_processes', {
      id: { type: 'TEXT', primaryKey: true },
      name: { type: 'TEXT', notNull: true },
      command: { type: 'TEXT', notNull: true },
      command_replayable: { type: 'INTEGER', notNull: true, defaultValue: '0' },
      cwd: { type: 'TEXT', notNull: true },
      pid: { type: 'INTEGER', notNull: true },
      session_id: { type: 'TEXT', notNull: true },
      status: { type: 'TEXT', notNull: true, defaultValue: 'starting' },
      provenance: { type: 'TEXT', notNull: true, defaultValue: 'legacy-unknown' },
      supervision: { type: 'TEXT', notNull: true, defaultValue: 'legacy-unknown' },
      is_background: { type: 'INTEGER', notNull: true, defaultValue: '0' },
      terminal_reason: { type: 'TEXT', notNull: false },
      terminal_error: { type: 'TEXT', notNull: false },
    });
    this.requireIndex('supervised_processes', ['session_id', 'created_at'], false);
    this.requireIndex('supervised_processes', ['status', 'created_at'], false);

    this.requireColumns('process_events', {
      id: { type: 'INTEGER', primaryKey: true },
      process_id: { type: 'TEXT', notNull: true },
      event_type: { type: 'TEXT', notNull: true },
      timestamp: { type: 'INTEGER', notNull: true },
    });
    this.requireIndex('process_events', ['process_id', 'timestamp'], false);

    this.requireColumns('process_health_checks', {
      process_id: { type: 'TEXT', primaryKey: true },
      check_count: { type: 'INTEGER', notNull: false, defaultValue: '0' },
      failure_count: { type: 'INTEGER', notNull: false, defaultValue: '0' },
      consecutive_failures: { type: 'INTEGER', notNull: false, defaultValue: '0' },
      is_healthy: { type: 'INTEGER', notNull: false, defaultValue: '1' },
      updated_at: { type: 'INTEGER', notNull: true },
    });

    // The continuation table was allowed to precede its process parent on a
    // fresh database. Once 0040 is ledgered that split ownership is over.
    this.validateContinuationProcessSchema();
  }

  private validateRestartHandoffSchema(): void {
    this.requireColumns('session_run_handoffs', {
      id: { type: 'TEXT', primaryKey: true },
      session_id: { type: 'TEXT', notNull: true },
      kind: { type: 'TEXT', notNull: true },
      source_run_id: { type: 'TEXT', notNull: true },
      source_run_revision: { type: 'INTEGER', notNull: true },
      question_id: { type: 'TEXT', notNull: true },
      question_payload: { type: 'TEXT', notNull: true },
      answer: { type: 'TEXT', notNull: true },
      state: { type: 'TEXT', notNull: true, defaultValue: 'pending' },
      claim_token: { type: 'TEXT', notNull: false },
      claimed_by: { type: 'TEXT', notNull: false },
      claimed_at: { type: 'INTEGER', notNull: false },
      lease_expires_at: { type: 'INTEGER', notNull: false },
      attempt_count: { type: 'INTEGER', notNull: true, defaultValue: '0' },
      last_error: { type: 'TEXT', notNull: false },
      created_at: { type: 'INTEGER', notNull: true },
      updated_at: { type: 'INTEGER', notNull: true },
      consumed_at: { type: 'INTEGER', notNull: false },
    });
    this.requireCascadeForeignKey('session_run_handoffs', 'session_id');
    this.requireIndex('session_run_handoffs', ['question_id'], true);
    this.requireIndex('session_run_handoffs', ['state', 'lease_expires_at', 'created_at'], false);
    this.requireIndex('session_run_handoffs', ['session_id', 'created_at'], false);
    this.requireCheck('session_run_handoffs', "CHECK (kind IN ('resume_answered_question'))");
    this.requireCheck(
      'session_run_handoffs',
      "CHECK (state IN ('pending', 'claimed', 'consumed'))",
    );
    this.requireCheck('session_run_handoffs', 'CHECK (source_run_revision >= 0)');
    this.requireCheck('session_run_handoffs', 'CHECK (attempt_count >= 0)');
    this.requireCheck(
      'session_run_handoffs',
      `CHECK (
          (state = 'pending' AND claim_token IS NULL AND claimed_by IS NULL
            AND claimed_at IS NULL AND lease_expires_at IS NULL AND consumed_at IS NULL)
          OR
          (state = 'claimed' AND claim_token IS NOT NULL AND claimed_by IS NOT NULL
            AND claimed_at IS NOT NULL AND lease_expires_at IS NOT NULL AND consumed_at IS NULL)
          OR
          (state = 'consumed' AND claim_token IS NULL AND claimed_by IS NULL
            AND claimed_at IS NULL AND lease_expires_at IS NULL AND consumed_at IS NOT NULL)
        )`,
    );
  }

  private validateNotesWorkspaceSchema(): void {
    this.requireColumns('note_draft_principals', {
      id: { type: 'TEXT', primaryKey: true },
      kind: { type: 'TEXT', notNull: true },
      created_at: { type: 'INTEGER', notNull: true },
    });
    this.requireIndex('note_draft_principals', ['kind'], true);
    this.requireCheck('note_draft_principals', "CHECK (kind IN ('local'))");

    this.requireColumns('note_drafts', {
      id: { type: 'TEXT', primaryKey: true },
      principal_id: { type: 'TEXT', notNull: true },
      project_root: { type: 'TEXT', notNull: true },
      note_id: { type: 'TEXT', notNull: true },
      base_revision: { type: 'INTEGER', notNull: true },
      draft_revision: { type: 'INTEGER', notNull: true, defaultValue: '1' },
      base_title: { type: 'TEXT', notNull: true },
      source_path_at_base: { type: 'TEXT', notNull: false },
      title: { type: 'TEXT', notNull: true },
      content: { type: 'TEXT', notNull: true },
      content_bytes: { type: 'INTEGER', notNull: true },
      folder_path: { type: 'TEXT', notNull: true },
      tags: { type: 'TEXT', notNull: true },
      pinned: { type: 'INTEGER', notNull: true },
      include_in_context: { type: 'INTEGER', notNull: true },
      format: { type: 'TEXT', notNull: true },
      payload_hash: { type: 'TEXT', notNull: true },
      created_at: { type: 'INTEGER', notNull: true },
      updated_at: { type: 'INTEGER', notNull: true },
    });
    this.requireForeignKey(
      'note_drafts',
      'principal_id',
      'note_draft_principals',
      'id',
      'RESTRICT',
    );
    this.requireIndex('note_drafts', ['principal_id', 'project_root', 'updated_at'], false);
    this.requireIndex(
      'note_drafts',
      ['principal_id', 'project_root', 'note_id', 'updated_at'],
      false,
    );
    this.requireCheck('note_drafts', 'CHECK (base_revision >= 1)');
    this.requireCheck('note_drafts', 'CHECK (draft_revision >= 1)');
    this.requireCheck('note_drafts', 'CHECK (content_bytes >= 0)');
    this.requireCheck('note_drafts', 'CHECK (pinned IN (0, 1))');
    this.requireCheck('note_drafts', 'CHECK (include_in_context IN (0, 1))');
    this.requireCheck('note_drafts', "CHECK (format IN ('markdown', 'html'))");

    this.requireColumns('note_property_documents', {
      note_id: { type: 'TEXT', primaryKey: true },
      project_root: { type: 'TEXT', notNull: true },
      projected_revision: { type: 'INTEGER', notNull: true },
      frontmatter_hash: { type: 'TEXT', notNull: true },
      status: { type: 'TEXT', notNull: true },
      issues_json: { type: 'TEXT', notNull: true, defaultValue: '[]' },
      updated_at: { type: 'INTEGER', notNull: true },
    });
    this.requireForeignKey('note_property_documents', 'note_id', 'notes', 'id', 'CASCADE');
    this.requireIndex('note_property_documents', ['project_root', 'projected_revision'], false);
    this.requireCheck('note_property_documents', 'CHECK (projected_revision >= 1)');
    this.requireCheck(
      'note_property_documents',
      "CHECK (status IN ('valid', 'invalid', 'unsupported'))",
    );

    this.requireColumns('note_properties', {
      note_id: { type: 'TEXT', notNull: true },
      project_root: { type: 'TEXT', notNull: true },
      key: { type: 'TEXT', notNull: true },
      normalized_key: { type: 'TEXT', notNull: true },
      type: { type: 'TEXT', notNull: true },
      value_json: { type: 'TEXT', notNull: true },
      value_text: { type: 'TEXT', notNull: false },
      value_number: { type: 'REAL', notNull: false },
      value_boolean: { type: 'INTEGER', notNull: false },
      note_revision: { type: 'INTEGER', notNull: true },
    });
    this.requireCompositePrimaryKey('note_properties', ['note_id', 'normalized_key']);
    this.requireForeignKey('note_properties', 'note_id', 'notes', 'id', 'CASCADE');
    this.requireIndex('note_properties', ['project_root', 'normalized_key', 'value_text'], false);
    this.requireIndex('note_properties', ['project_root', 'normalized_key', 'value_number'], false);
    this.requireIndex(
      'note_properties',
      ['project_root', 'normalized_key', 'value_boolean'],
      false,
    );

    this.requireColumns('note_property_items', {
      note_id: { type: 'TEXT', notNull: true },
      normalized_key: { type: 'TEXT', notNull: true },
      ordinal: { type: 'INTEGER', notNull: true },
      project_root: { type: 'TEXT', notNull: true },
      value_text: { type: 'TEXT', notNull: true },
      normalized_text: { type: 'TEXT', notNull: true },
    });
    this.requireCompositePrimaryKey('note_property_items', [
      'note_id',
      'normalized_key',
      'ordinal',
    ]);
    this.requireForeignKey('note_property_items', 'note_id', 'notes', 'id', 'CASCADE');
    this.requireIndex(
      'note_property_items',
      ['project_root', 'normalized_key', 'normalized_text'],
      false,
    );

    this.requireColumns('note_property_schemas', {
      project_root: { type: 'TEXT', notNull: true },
      normalized_key: { type: 'TEXT', notNull: true },
      display_name: { type: 'TEXT', notNull: true },
      kind: { type: 'TEXT', notNull: true },
      revision: { type: 'INTEGER', notNull: true, defaultValue: '1' },
      usage_count: { type: 'INTEGER', notNull: true, defaultValue: '0' },
      invalid_count: { type: 'INTEGER', notNull: true, defaultValue: '0' },
      created_at: { type: 'INTEGER', notNull: true },
      updated_at: { type: 'INTEGER', notNull: true },
    });
    this.requireCompositePrimaryKey('note_property_schemas', ['project_root', 'normalized_key']);

    this.requireColumns('note_bases', {
      id: { type: 'TEXT', primaryKey: true },
      principal_id: { type: 'TEXT', notNull: true },
      project_root: { type: 'TEXT', notNull: true },
      name: { type: 'TEXT', notNull: true },
      definition: { type: 'TEXT', notNull: true },
      revision: { type: 'INTEGER', notNull: true, defaultValue: '1' },
      trashed_at: { type: 'INTEGER', notNull: false },
      created_at: { type: 'INTEGER', notNull: true },
      updated_at: { type: 'INTEGER', notNull: true },
    });
    this.requireForeignKey('note_bases', 'principal_id', 'note_draft_principals', 'id', 'RESTRICT');
    this.requireIndex('note_bases', ['principal_id', 'project_root', 'name'], true);
    this.requireIndex('note_bases', ['principal_id', 'project_root', 'updated_at'], false);

    this.requireColumns('note_base_revisions', {
      base_id: { type: 'TEXT', notNull: true },
      revision: { type: 'INTEGER', notNull: true },
      project_root: { type: 'TEXT', notNull: true },
      operation: { type: 'TEXT', notNull: true },
      name: { type: 'TEXT', notNull: true },
      definition: { type: 'TEXT', notNull: true },
      trashed_at: { type: 'INTEGER', notNull: false },
      base_created_at: { type: 'INTEGER', notNull: true },
      base_updated_at: { type: 'INTEGER', notNull: true },
      created_at: { type: 'INTEGER', notNull: true },
    });
    this.requireCompositePrimaryKey('note_base_revisions', ['base_id', 'revision']);
    this.requireForeignKey('note_base_revisions', 'base_id', 'note_bases', 'id', 'CASCADE');
    this.requireIndex('note_base_revisions', ['project_root', 'base_id', 'revision'], false);

    const principalCount = this.db
      .query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM note_draft_principals WHERE kind = 'local'",
      )
      .get()?.count;
    if (principalCount !== 1) {
      throw new Error(
        'Migration postcondition failed: note_draft_principals needs one stable local owner',
      );
    }
  }

  private validateVaultRestoreCommitSchema(): void {
    this.requireColumns('note_vault_restore_commits', {
      archive_sha256: { type: 'TEXT', notNull: true },
      project_root: { type: 'TEXT', notNull: true },
      manifest_sha256: { type: 'TEXT', notNull: true },
      plan_token: { type: 'TEXT', notNull: true },
      committed_at: { type: 'INTEGER', notNull: true },
    });
    this.requireCompositePrimaryKey('note_vault_restore_commits', [
      'archive_sha256',
      'project_root',
    ]);
    this.requireIndex('note_vault_restore_commits', ['project_root', 'committed_at'], false);
    this.requireCheck('note_vault_restore_commits', 'CHECK (length(archive_sha256) = 64)');
    this.requireCheck('note_vault_restore_commits', 'CHECK (length(manifest_sha256) = 64)');
    this.requireCheck('note_vault_restore_commits', 'CHECK (length(plan_token) = 64)');
  }

  private validateFeedPersistenceSchema(): void {
    this.requireColumns('session_feed_entries', {
      id: { type: 'TEXT', primaryKey: true },
      session_id: { type: 'TEXT', notNull: true },
      kind: { type: 'TEXT', notNull: true },
      text: { type: 'TEXT', notNull: true },
      timestamp: { type: 'INTEGER', notNull: true },
      created_at: { type: 'INTEGER', notNull: true },
      updated_at: { type: 'INTEGER', notNull: true },
    });
    this.requireCascadeForeignKey('session_feed_entries', 'session_id');
    this.requireIndex('session_feed_entries', ['session_id', 'timestamp'], false);
    this.requireCheck('session_feed_entries', "CHECK (kind IN ('client_error'))");
    this.requireCheck('session_feed_entries', 'CHECK (length(text) BETWEEN 1 AND 16384)');

    this.requireColumns('session_feed_tombstones', {
      session_id: { type: 'TEXT', notNull: true },
      target_key: { type: 'TEXT', notNull: true },
      visibility: { type: 'TEXT', notNull: true },
      created_at: { type: 'INTEGER', notNull: true },
      updated_at: { type: 'INTEGER', notNull: true },
    });
    this.requireCompositePrimaryKey('session_feed_tombstones', ['session_id', 'target_key']);
    this.requireCascadeForeignKey('session_feed_tombstones', 'session_id');
    this.requireIndex('session_feed_tombstones', ['session_id', 'updated_at'], false);
    this.requireCheck('session_feed_tombstones', "CHECK (visibility IN ('hidden', 'deleted'))");
    this.requireCheck('session_feed_tombstones', 'CHECK (length(target_key) BETWEEN 1 AND 512)');
  }

  /**
   * `sources` is the source list the CHECK must carry. Attestation re-runs every
   * applied migration's postconditions on each startup, so 0043 cannot pin the
   * list that 0056 later widened; only the latest rebuild checks it.
   */
  private validateSessionTurnCommandSchema(sources?: readonly string[]): void {
    this.requireColumns('session_turn_commands', {
      command_key: { type: 'TEXT', primaryKey: true },
      session_id: { type: 'TEXT', notNull: true },
      source: { type: 'TEXT', notNull: true },
      source_command_id: { type: 'TEXT', notNull: true },
      input_hash: { type: 'TEXT', notNull: true },
      user_message_id: { type: 'TEXT', notNull: true },
      response_message_id: { type: 'TEXT', notNull: true },
      run_id: { type: 'TEXT', notNull: true },
      status: { type: 'TEXT', notNull: true },
      terminal_reason: { type: 'TEXT', notNull: false },
      created_at: { type: 'INTEGER', notNull: true },
      updated_at: { type: 'INTEGER', notNull: true },
      finished_at: { type: 'INTEGER', notNull: false },
    });
    this.requireCascadeForeignKey('session_turn_commands', 'session_id');
    this.requireIndex('session_turn_commands', ['session_id', 'source', 'source_command_id'], true);
    this.requireIndex('session_turn_commands', ['user_message_id'], true);
    this.requireIndex('session_turn_commands', ['response_message_id'], true);
    this.requireIndex('session_turn_commands', ['run_id'], true);
    this.requireIndex('session_turn_commands', ['session_id', 'status', 'updated_at'], false);
    if (sources) {
      this.requireCheck(
        'session_turn_commands',
        `CHECK (source IN (${sources.map((source) => `'${source}'`).join(', ')}))`,
      );
    }
    this.requireCheck(
      'session_turn_commands',
      "CHECK (status IN ('active', 'completed', 'failed', 'cancelled', 'waiting'))",
    );
    this.requireCheck(
      'session_turn_commands',
      "CHECK (length(command_key) = 40 AND command_key NOT GLOB '*[^0-9a-f]*')",
    );
    this.requireCheck(
      'session_turn_commands',
      'CHECK (length(source_command_id) BETWEEN 1 AND 512)',
    );
    this.requireCheck(
      'session_turn_commands',
      "CHECK (length(input_hash) = 64 AND input_hash NOT GLOB '*[^0-9a-f]*')",
    );
    this.requireCheck(
      'session_turn_commands',
      "CHECK (user_message_id = 'command-user-' || command_key)",
    );
    this.requireCheck(
      'session_turn_commands',
      "CHECK (response_message_id = 'command-response-' || command_key)",
    );
    this.requireCheck('session_turn_commands', 'CHECK (length(run_id) BETWEEN 1 AND 128)');
    this.requireCheck(
      'session_turn_commands',
      'CHECK (created_at >= 0 AND updated_at >= created_at)',
    );
    this.requireCheck(
      'session_turn_commands',
      'CHECK (finished_at IS NULL OR finished_at >= created_at)',
    );
    this.requireCheck(
      'session_turn_commands',
      "status IN ('active', 'waiting') AND terminal_reason IS NULL AND finished_at IS NULL",
    );
    this.requireCheck(
      'session_turn_commands',
      "status IN ('completed', 'failed', 'cancelled') AND terminal_reason IS NOT NULL",
    );
    this.requireCheck('session_turn_commands', 'length(trim(terminal_reason)) BETWEEN 1 AND 2048');
    this.requireCheck('session_turn_commands', 'AND finished_at IS NOT NULL');
  }

  private validateSessionArchiveSchema(): void {
    this.requireColumns('sessions', { archived_at: { type: 'INTEGER' } });
    const requirePartialIndex = (name: string, expected: string) => {
      const sql = this.getSchemaSql('index', name);
      const normalized = (sql ?? '').toLowerCase().replace(/["`\s]/g, '');
      if (!normalized.includes(expected.toLowerCase().replace(/["`\s]/g, ''))) {
        throw new Error(`Migration postcondition failed: index ${name} has the wrong shape`);
      }
    };
    requirePartialIndex(
      'idx_sessions_active_updated',
      'ON sessions(updated_at DESC) WHERE archived_at IS NULL',
    );
    requirePartialIndex(
      'idx_sessions_archived_at',
      'ON sessions(archived_at DESC) WHERE archived_at IS NOT NULL',
    );
  }

  private validateSessionForkSchema(): void {
    this.requireColumns('sessions', {
      forked_from_session_id: { type: 'TEXT', notNull: false },
      forked_from_message_id: { type: 'TEXT', notNull: false },
      forked_at: { type: 'INTEGER', notNull: false },
      forked_base_message_id: { type: 'TEXT', notNull: false },
      forked_merged_at: { type: 'INTEGER', notNull: false },
    });
    const sql = this.getSchemaSql('index', 'idx_sessions_forked_from');
    const normalized = (sql ?? '').toLowerCase().replace(/["`\s]/g, '');
    if (!normalized.includes('onsessions(forked_from_session_id)where')) {
      throw new Error(
        'Migration postcondition failed: index idx_sessions_forked_from has the wrong shape',
      );
    }
  }

  private validateNotesDataTrustSchema(): void {
    this.requireColumns('notes', {
      trashed_at: { type: 'INTEGER', notNull: false },
      trash_reason: { type: 'TEXT', notNull: false },
    });
    // 0059 replaced the inline `content` column with a pointer into the
    // deduplicated blob store. Attest whichever schema this database carries.
    const revisionColumns = this.getColumns('note_revisions').map(({ name }) => name);
    const blobBackedHistory = revisionColumns.includes('content_blob_id');
    this.requireColumns('note_revisions', {
      note_id: { type: 'TEXT', notNull: true },
      revision: { type: 'INTEGER', notNull: true },
      project_root: { type: 'TEXT', notNull: true },
      operation: { type: 'TEXT', notNull: true },
      title: { type: 'TEXT', notNull: true },
      ...(blobBackedHistory
        ? { content_blob_id: { type: 'INTEGER', notNull: true } }
        : { content: { type: 'TEXT', notNull: true } }),
      content_bytes: { type: 'INTEGER', notNull: true },
      folder_path: { type: 'TEXT', notNull: true },
      tags: { type: 'TEXT', notNull: true },
      pinned: { type: 'INTEGER', notNull: true },
      include_in_context: { type: 'INTEGER', notNull: true },
      format: { type: 'TEXT', notNull: true },
      source_path: { type: 'TEXT', notNull: false },
      trashed_at: { type: 'INTEGER', notNull: false },
      trash_reason: { type: 'TEXT', notNull: false },
      note_created_at: { type: 'INTEGER', notNull: true },
      note_updated_at: { type: 'INTEGER', notNull: true },
      created_at: { type: 'INTEGER', notNull: true },
    });
    this.requireIndex('notes', ['project_root', 'trashed_at', 'updated_at'], false);
    this.requireIndex('note_revisions', ['note_id', 'revision'], true);
    this.requireIndex('note_revisions', ['project_root', 'note_id', 'revision'], false);
    const revisionForeignKeys = this.db
      .query(`PRAGMA foreign_key_list(${this.quoteIdentifier('note_revisions')})`)
      .all() as SqliteForeignKey[];
    if (
      !revisionForeignKeys.some(
        (foreignKey) =>
          foreignKey.table === 'notes' &&
          foreignKey.from === 'note_id' &&
          foreignKey.to === 'id' &&
          foreignKey.on_delete.toUpperCase() === 'CASCADE',
      )
    ) {
      throw new Error(
        'Migration postcondition failed: note_revisions.note_id must cascade to notes.id',
      );
    }
    // Baseline coverage is only an invariant of the pre-0059 model, where every
    // imported/synced note got a snapshot row. File-backed project documents
    // are deliberately untracked until their first Koryphaios edit.
    if (!blobBackedHistory) {
      const missingBaselines = this.db
        .query<{ count: number }, []>(
          `SELECT COUNT(*) AS count
           FROM notes
           LEFT JOIN note_revisions
             ON note_revisions.note_id = notes.id
            AND note_revisions.revision = notes.revision
           WHERE note_revisions.note_id IS NULL`,
        )
        .get()?.count;
      if ((missingBaselines ?? 0) !== 0) {
        throw new Error('Migration postcondition failed: not every note has a current revision');
      }
    }
  }

  private addColumnIfMissing(table: string, column: string, definition: string): void {
    if (!this.getSchemaSql('table', table)) {
      throw new Error(`Cannot add ${table}.${column}: table ${table} does not exist`);
    }
    if (!this.getColumns(table).some((candidate) => candidate.name === column)) {
      this.db.exec(
        `ALTER TABLE ${this.quoteIdentifier(table)} ADD COLUMN ${this.quoteIdentifier(column)} ${definition};`,
      );
    }
  }

  private applyContinuationMigration(): void {
    this.addColumnIfMissing('session_runs', 'continuation_id', 'TEXT');
    this.addColumnIfMissing('user_inputs', 'run_id', 'TEXT');
    this.addColumnIfMissing('user_inputs', 'run_revision', 'INTEGER');
    this.addColumnIfMissing('user_inputs', 'status', 'TEXT');
    this.addColumnIfMissing('session_run_events', 'dead_letter_reason', 'TEXT');
    this.db.exec(`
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
    `);
  }

  private applyContinuationProcessMigration(): void {
    this.db.exec(`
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
    `);

    // Process tables are initialized by the supervisor after core migrations
    // on a brand-new database. That ordering is safe only when no legacy wait
    // exists to backfill; an upgrade with a live wait must already have its
    // durable process parent available.
    if (!this.getSchemaSql('table', 'supervised_processes')) {
      const liveContinuations =
        this.db
          .query<{ count: number }, []>(
            `SELECT COUNT(*) AS count
             FROM session_run_continuations
             WHERE kind = 'process_set' AND state IN ('pending', 'ready', 'claimed')`,
          )
          .get()?.count ?? 0;
      if (liveContinuations !== 0) {
        throw new Error('Cannot backfill live process continuations without supervised_processes');
      }
      return;
    }

    this.db.exec(`
      DELETE FROM session_run_continuation_processes
      WHERE NOT EXISTS (
        SELECT 1
        FROM session_run_continuations AS continuation
        WHERE continuation.id = session_run_continuation_processes.continuation_id
          AND continuation.kind = 'process_set'
          AND continuation.state IN ('pending', 'ready', 'claimed')
      );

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
    `);
  }

  private applyProcessSupervisorMigration(migration: Migration): void {
    // The supervisor can have created this table before the migration ledger
    // was introduced. CREATE TABLE IF NOT EXISTS does not repair that legacy
    // table, so add the lifecycle contract one column at a time before the
    // migration postcondition is checked. Existing process rows are preserved.
    this.db.exec(this.transactionBody(migration.up));
    this.addColumnIfMissing(
      'supervised_processes',
      'command_replayable',
      'INTEGER NOT NULL DEFAULT 0',
    );
    this.addColumnIfMissing(
      'supervised_processes',
      'provenance',
      "TEXT NOT NULL DEFAULT 'legacy-unknown'",
    );
    this.addColumnIfMissing(
      'supervised_processes',
      'supervision',
      "TEXT NOT NULL DEFAULT 'legacy-unknown'",
    );
    this.addColumnIfMissing('supervised_processes', 'is_background', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumnIfMissing('supervised_processes', 'terminal_reason', 'TEXT');
    this.addColumnIfMissing('supervised_processes', 'terminal_error', 'TEXT');
    this.addColumnIfMissing('supervised_processes', 'stdout_snapshot', 'TEXT');
    this.addColumnIfMissing('supervised_processes', 'stderr_snapshot', 'TEXT');
  }

  private foreignKeyDirectives(sql: string): Array<'ON' | 'OFF'> {
    return Array.from(sql.matchAll(/PRAGMA\s+foreign_keys\s*=\s*(ON|OFF)\s*;/gi)).map(
      (match) => match[1]!.toUpperCase() as 'ON' | 'OFF',
    );
  }

  private transactionBody(sql: string): string {
    // A few early migrations carried their own transaction and foreign-key
    // pragmas. The runner owns both now so schema work and the ledger row are
    // one atomic commit.
    return sql
      .replace(/^\s*BEGIN\s+TRANSACTION\s*;\s*$/gim, '')
      .replace(/^\s*COMMIT\s*;\s*$/gim, '')
      .replace(/^\s*PRAGMA\s+foreign_keys\s*=\s*(?:ON|OFF)\s*;\s*$/gim, '');
  }

  private validateMigrationPostconditions(migration: Migration): void {
    if (migration.version === '0032') this.validateSessionRunSchema();
    if (migration.version === '0033') this.validateContinuationSchema();
    if (migration.version === '0034') this.validateNotesDataTrustSchema();
    if (migration.version === '0036') this.validateSessionArchiveSchema();
    if (migration.version === '0037') this.validateContinuationProcessSchema();
    if (migration.version === '0038') this.validateRestartHandoffSchema();
    if (migration.version === '0039') this.validateNotesWorkspaceSchema();
    if (migration.version === '0040') this.validateProcessSupervisorSchema();
    if (migration.version === '0041') this.validateVaultRestoreCommitSchema();
    if (migration.version === '0042') this.validateFeedPersistenceSchema();
    if (migration.version === '0043') this.validateSessionTurnCommandSchema();
    if (migration.version === '0060') this.validateSessionForkSchema();
    if (migration.version === '0071') {
      this.requireColumns('session_turn_commands', {
        preferred_model: { type: 'TEXT' },
        resume_options: { type: 'TEXT' },
      });
    }
    if (migration.version === '0070') {
      this.requireColumns('agent_queue_projections', {
        message_id: { type: 'TEXT', primaryKey: true },
        command_id: { type: 'TEXT', notNull: true },
      });
      this.requireIndex('agent_queue_projections', ['command_id'], true);
      this.requireForeignKey('agent_queue_projections', 'message_id', 'messages', 'id', 'CASCADE');
      this.requireForeignKey(
        'agent_queue_projections',
        'command_id',
        'agent_steering_commands',
        'id',
        'CASCADE',
      );
      this.requireCompositePrimaryKey('agent_queue_state', ['session_id', 'agent_id']);
      this.requireColumns('agent_queue_state', {
        paused: { type: 'INTEGER', notNull: true, defaultValue: '0' },
        revision: { type: 'INTEGER', notNull: true, defaultValue: '0' },
      });
      this.requireColumns('agent_steering_commands', {
        bypass_pause: { type: 'INTEGER', notNull: true },
        native_pending: { type: 'INTEGER', notNull: true },
        priority: { type: 'INTEGER', notNull: true },
        delivery: { type: 'TEXT' },
        payload: { type: 'TEXT' },
        input_hash: { type: 'TEXT' },
        accepted_at: { type: 'INTEGER' },
        response_id: { type: 'TEXT' },
      });
      this.requireIndex('agent_steering_commands', [
        'session_id',
        'agent_id',
        'status',
        'priority',
        'position',
      ]);
      for (const trigger of ['steering_insert', 'steering_update', 'erase_session_queues']) {
        if (!this.getSchemaSql('trigger', trigger)) {
          throw new Error(`Migration postcondition failed: missing ${trigger} trigger`);
        }
      }
    }
    if (migration.version === '0056') {
      const widened = this.db
        .query(`SELECT 1 FROM ${this.migrationsTable} WHERE version = '0072'`)
        .get();
      this.validateSessionTurnCommandSchema(
        widened ? undefined : ['goal', 'collaboration', 'internal', 'user'],
      );
    }
    if (migration.version === '0072') {
      this.validateSessionTurnCommandSchema(['goal', 'collaboration', 'internal', 'user', 'agent']);
      this.requireColumns('session_turn_commands', {
        preferred_model: { type: 'TEXT' },
        resume_options: { type: 'TEXT' },
      });
    }
  }

  /**
   * A ledger row proves only that a migration committed once. It does not
   * prove that the schema is still intact on a later startup. Re-run every
   * declared postcondition while holding a reserved writer lock so another
   * backend process cannot alter the schema between reading the ledger and
   * completing the attestation.
   */
  private attestAppliedMigrationPostconditions(): void {
    let transactionOpen = false;

    try {
      this.db.exec('BEGIN IMMEDIATE;');
      transactionOpen = true;

      const records = this.db
        .query<MigrationRecord, []>(
          `SELECT version, description, applied_at AS appliedAt, checksum
           FROM ${this.migrationsTable} ORDER BY version`,
        )
        .all();

      for (const record of records) {
        const migration = MIGRATIONS.find((candidate) => candidate.version === record.version);
        if (!migration) continue;
        this.assertStoredChecksum(record, migration);
        this.validateMigrationPostconditions(migration);
      }

      this.db.exec('COMMIT;');
      transactionOpen = false;
    } catch (error) {
      if (transactionOpen || this.db.inTransaction) {
        try {
          this.db.exec('ROLLBACK;');
        } catch {
          // Preserve the attestation failure that explains the damaged schema.
        }
      }
      throw error;
    }
  }

  /**
   * Apply a single migration
   */
  async applyMigration(migration: Migration): Promise<boolean> {
    const checksum = this.calculateChecksum(migration);
    const foreignKeyMode = Boolean(
      this.db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()?.foreign_keys,
    );
    const foreignKeyDirectives = this.foreignKeyDirectives(migration.up);
    let transactionOpen = false;

    serverLog.info(
      { version: migration.version, description: migration.description },
      'Applying migration',
    );

    try {
      if (foreignKeyDirectives[0]) {
        this.db.exec(`PRAGMA foreign_keys = ${foreignKeyDirectives[0]};`);
      }
      this.db.exec('BEGIN IMMEDIATE;');
      transactionOpen = true;

      // getPendingMigrations() is only a hint. Another desktop/backend process
      // may have committed this version while this runner waited for the write
      // lock, so recheck under the lock before touching schema.
      const existing = this.db
        .query<MigrationRecord, [string]>(
          `SELECT version, description, applied_at AS appliedAt, checksum
           FROM ${this.migrationsTable} WHERE version = ?`,
        )
        .get(migration.version);
      if (existing) {
        this.assertStoredChecksum(existing, migration);
        this.validateMigrationPostconditions(migration);
        this.db.exec('COMMIT;');
        transactionOpen = false;
        if (foreignKeyDirectives.at(-1)) {
          this.db.exec(`PRAGMA foreign_keys = ${foreignKeyDirectives.at(-1)};`);
        }
        serverLog.info(
          { version: migration.version },
          'Migration already applied by another runner',
        );
        return false;
      }

      // SQLite has no portable `ADD COLUMN IF NOT EXISTS`. These durability
      // migrations may encounter databases where Drizzle/bootstrap created
      // the column before the migration ledger was introduced, so inspect the
      // real schema and apply only the missing part. This preserves existing
      // data and still records the unchanged migration/checksum.
      if (migration.version === '0022') {
        const columns = this.db.query(`PRAGMA table_info(sessions)`).all() as Array<{
          name: string;
        }>;
        if (!columns.some((column) => column.name === 'conversation_revision')) {
          this.db.exec(migration.up);
        }
      } else if (migration.version === '0023') {
        const columns = this.db.query(`PRAGMA table_info(messages)`).all() as Array<{
          name: string;
        }>;
        if (!columns.some((column) => column.name === 'context_revision')) {
          this.db.exec(
            'ALTER TABLE messages ADD COLUMN context_revision INTEGER NOT NULL DEFAULT 0;',
          );
        }
        this.db.exec(
          migration.up.replace(
            'ALTER TABLE messages ADD COLUMN context_revision INTEGER NOT NULL DEFAULT 0;',
            '',
          ),
        );
      } else if (migration.version === '0025') {
        const table = this.db
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ordered_session_events'",
          )
          .get();
        if (table) {
          const columns = this.db
            .query(`PRAGMA table_info(ordered_session_events)`)
            .all() as Array<{ name: string }>;
          if (!columns.some((column) => column.name === 'parent_sequence')) {
            this.db.exec(migration.up);
          }
        }
      } else if (migration.version === '0026') {
        // Some developer databases are bootstrapped from the current Drizzle
        // schema before their migration ledger is initialized. Add only the
        // missing columns, then run the same lossless backfill either way.
        const sessionColumns = this.db.query(`PRAGMA table_info(sessions)`).all() as Array<{
          name: string;
        }>;
        const messageColumns = this.db.query(`PRAGMA table_info(messages)`).all() as Array<{
          name: string;
        }>;
        const providerRevisionWasMissing = !sessionColumns.some(
          (column) => column.name === 'provider_conversation_revision',
        );
        if (!sessionColumns.some((column) => column.name === 'active_message_id')) {
          this.db.exec('ALTER TABLE sessions ADD COLUMN active_message_id TEXT;');
        }
        if (providerRevisionWasMissing) {
          this.db.exec(
            'ALTER TABLE sessions ADD COLUMN provider_conversation_revision INTEGER DEFAULT 0;',
          );
        }
        if (!messageColumns.some((column) => column.name === 'parent_message_id')) {
          this.db.exec('ALTER TABLE messages ADD COLUMN parent_message_id TEXT;');
        }
        this.db.exec(
          providerRevisionWasMissing
            ? `UPDATE sessions
               SET provider_conversation_revision = COALESCE(conversation_revision, 0);`
            : `UPDATE sessions
               SET provider_conversation_revision = COALESCE(conversation_revision, 0)
               WHERE provider_conversation_revision IS NULL;`,
        );
        this.db.exec(`
          WITH ordered_messages AS (
            SELECT
              id,
              LAG(id) OVER (PARTITION BY session_id ORDER BY created_at ASC, rowid ASC) AS parent_id
            FROM messages
          )
          UPDATE messages
          SET parent_message_id = (
            SELECT parent_id FROM ordered_messages WHERE ordered_messages.id = messages.id
          )
          WHERE messages.session_id IN (
            SELECT id FROM sessions WHERE active_message_id IS NULL
          );

          UPDATE sessions
          SET active_message_id = (
            SELECT id
            FROM messages
            WHERE messages.session_id = sessions.id
            ORDER BY created_at DESC, rowid DESC
            LIMIT 1
          )
          WHERE active_message_id IS NULL
            AND EXISTS (SELECT 1 FROM messages WHERE messages.session_id = sessions.id);

          CREATE INDEX IF NOT EXISTS idx_messages_session_parent
            ON messages(session_id, parent_message_id);
        `);
      } else if (migration.version === '0027') {
        // Current-schema bootstrap databases may already have either column.
        // Finish an interrupted migration one additive step at a time without
        // rewriting or dropping any existing note content.
        const noteColumns = this.db.query(`PRAGMA table_info(notes)`).all() as Array<{
          name: string;
        }>;
        if (!noteColumns.some((column) => column.name === 'project_root')) {
          this.db.exec('ALTER TABLE notes ADD COLUMN project_root TEXT;');
        }
        if (!noteColumns.some((column) => column.name === 'revision')) {
          this.db.exec('ALTER TABLE notes ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;');
        }
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_notes_project_root ON notes(project_root);');
      } else if (migration.version === '0033') {
        this.applyContinuationMigration();
      } else if (migration.version === '0034') {
        // Finish interrupted/current-schema bootstraps additively. The baseline
        // INSERT is idempotent and never overwrites an existing historical state.
        const noteColumns = this.db.query(`PRAGMA table_info(notes)`).all() as Array<{
          name: string;
        }>;
        if (!noteColumns.some((column) => column.name === 'trashed_at')) {
          this.db.exec('ALTER TABLE notes ADD COLUMN trashed_at INTEGER;');
        }
        if (!noteColumns.some((column) => column.name === 'trash_reason')) {
          this.db.exec('ALTER TABLE notes ADD COLUMN trash_reason TEXT;');
        }
        this.db.exec(`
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
          INSERT OR IGNORE INTO note_revisions (
            note_id, revision, project_root, operation, title, content, content_bytes,
            folder_path, tags, pinned, include_in_context, format, source_path,
            trashed_at, trash_reason, note_created_at, note_updated_at, created_at
          )
          SELECT
            id, revision, COALESCE(project_root, ''), 'update', title, content,
            length(CAST(content AS BLOB)), folder_path, tags, pinned,
            include_in_context, format, NULL, trashed_at, trash_reason,
            created_at, updated_at, CAST(strftime('%s', 'now') AS INTEGER) * 1000
          FROM notes;
        `);
      } else if (migration.version === '0036') {
        // Current-schema bootstrap or an interrupted migration may already
        // contain the marker. Add only what is missing and never rewrite an
        // existing archive timestamp.
        const sessionColumns = this.db.query(`PRAGMA table_info(sessions)`).all() as Array<{
          name: string;
        }>;
        if (!sessionColumns.some((column) => column.name === 'archived_at')) {
          this.db.exec('ALTER TABLE sessions ADD COLUMN archived_at INTEGER;');
        }
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS idx_sessions_active_updated
            ON sessions(updated_at DESC) WHERE archived_at IS NULL;
          CREATE INDEX IF NOT EXISTS idx_sessions_archived_at
            ON sessions(archived_at DESC) WHERE archived_at IS NOT NULL;
        `);
      } else if (migration.version === '0037') {
        this.applyContinuationProcessMigration();
      } else if (migration.version === '0040') {
        this.applyProcessSupervisorMigration(migration);
      } else {
        this.db.exec(this.transactionBody(migration.up));
      }

      // A CREATE TABLE IF NOT EXISTS against a malformed pre-existing table is
      // not success. Prove the contract before making it durable in the ledger.
      this.validateMigrationPostconditions(migration);
      if (migration.version === '0070') migrateLegacySteering(this.db);

      this.db.run(
        `INSERT INTO ${this.migrationsTable} (version, description, applied_at, checksum) VALUES (?, ?, ?, ?)`,
        [migration.version, migration.description, Date.now(), checksum],
      );

      this.db.exec('COMMIT;');
      transactionOpen = false;
      if (foreignKeyDirectives.at(-1)) {
        this.db.exec(`PRAGMA foreign_keys = ${foreignKeyDirectives.at(-1)};`);
      }

      serverLog.info({ version: migration.version }, 'Migration applied successfully');
      return true;
    } catch (error) {
      if (transactionOpen || this.db.inTransaction) {
        try {
          this.db.exec('ROLLBACK;');
        } catch {
          // Preserve the original migration failure.
        }
      }
      this.db.exec(`PRAGMA foreign_keys = ${foreignKeyMode ? 'ON' : 'OFF'};`);
      serverLog.error({ version: migration.version, error }, 'Migration failed');
      throw error;
    }
  }

  /**
   * Rollback a single migration
   */
  async rollbackMigration(migration: Migration): Promise<void> {
    if (!migration.down) {
      throw new Error(`Migration ${migration.version} does not support rollback`);
    }

    serverLog.info(
      { version: migration.version, description: migration.description },
      'Rolling back migration',
    );

    try {
      // Execute the rollback SQL
      this.db.exec(migration.down);

      // Remove the migration record
      this.db.run(`DELETE FROM ${this.migrationsTable} WHERE version = ?`, [migration.version]);

      serverLog.info({ version: migration.version }, 'Migration rolled back successfully');
    } catch (error) {
      serverLog.error({ version: migration.version, error }, 'Migration rollback failed');
      throw error;
    }
  }

  /**
   * Run all pending migrations
   */
  async migrate(): Promise<number> {
    this.attestAppliedMigrationPostconditions();
    const pending = this.getPendingMigrations();

    if (pending.length === 0) {
      serverLog.info('No pending migrations');
      return 0;
    }

    serverLog.info({ count: pending.length }, 'Running pending migrations');

    // Snapshot before the first pending migration touches the file. A backup
    // that cannot be written (full disk, permissions) must never block the
    // migration itself.
    if (this.dbPath && this.dbPath !== ':memory:') {
      const backup = createDatabaseBackup(this.dbPath, 'pre-migration');
      if (backup.ok) {
        serverLog.info({ path: backup.path }, 'Pre-migration database backup created');
      } else {
        serverLog.warn({ err: backup.error }, 'Pre-migration database backup failed — continuing');
      }
    }

    let applied = 0;
    for (const migration of pending) {
      // The desktop reads this marker while the port is still unbound — a slow
      // migration must read as progress, not as a dead backend.
      reportStartupPhase(
        'database-migrations',
        `Applying migration ${migration.version}: ${migration.description}`,
      );
      if (await this.applyMigration(migration)) applied += 1;
    }

    return applied;
  }

  /**
   * Rollback the last N migrations
   */
  async rollback(count: number = 1): Promise<number> {
    const applied = this.getAppliedMigrations();
    const toRollback = applied.slice(-count);

    if (toRollback.length === 0) {
      serverLog.info('No migrations to rollback');
      return 0;
    }

    serverLog.info({ count: toRollback.length }, 'Rolling back migrations');

    // Rollback in reverse order
    for (const record of toRollback.reverse()) {
      const migration = MIGRATIONS.find((m) => m.version === record.version);
      if (migration) {
        await this.rollbackMigration(migration);
      }
    }

    return toRollback.length;
  }

  /**
   * Get migration status
   */
  getStatus(): {
    applied: MigrationRecord[];
    pending: Migration[];
    currentVersion: string | null;
  } {
    const applied = this.getAppliedMigrations();
    const pending = this.getPendingMigrations();
    const currentVersion = applied.length > 0 ? applied[applied.length - 1]!.version : null;

    return { applied, pending, currentVersion };
  }
}

// ─── Helper Functions ────────────────────────────────────────────────────────

/**
 * Run migrations on database initialization
 */
export async function runMigrations(db: Database, dbPath?: string): Promise<void> {
  const runner = new MigrationRunner(db, dbPath);
  const count = await runner.migrate();

  if (count > 0) {
    const status = runner.getStatus();
    serverLog.info(
      {
        migrationsApplied: count,
        currentVersion: status.currentVersion,
      },
      'Database migrations complete',
    );
  }
}
