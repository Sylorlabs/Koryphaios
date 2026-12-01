// Migration entry types — shared by the grouped migration modules and the
// runner in `db/migrations.ts`. Kept in a leaf module so the grouped entry
// files never import the runner (which would create a runtime cycle).

export interface Migration {
  /** Unique version number (e.g., 20240101_001) */
  version: string;
  /** Human-readable description */
  description: string;
  /** SQL to apply the migration */
  up: string;
  /** SQL to rollback the migration (optional) */
  down?: string;
}

export interface MigrationRecord {
  version: string;
  description: string;
  appliedAt: number;
  checksum: string;
}
