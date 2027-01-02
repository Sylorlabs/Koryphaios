// Ordered migration manifest.
//
// MIGRATIONS is the single authority for what runs, in what order. The
// runner applies entries in array order — NOT in sorted-version order —
// and the ledger records whatever the array sequence says. That order is a
// contract, not an accident:
//
//   * the eight `2024xxxx_xNN` entries precede the numeric series even
//     though they sort after it;
//   * `0021` precedes `0020` (durable goal execution routing landed beside
//     the goal-mode code before the ordered event log);
//   * `0060` precedes `0037` (chat fork lineage landed inside the
//     continuation-schema block);
//   * `0035` is absent (the version was never shipped).
//
// Sorting or renumbering the array would change what a fresh database
// looks like and could interleave differently with partially-migrated
// databases, so the sequence is frozen here and asserted by
// `db/migration-ordering.test.ts`. Append new migrations at the end of the
// `late.ts` group (or start a new group module); never insert mid-array.

import type { Migration } from './types';
import { LEGACY_MIGRATIONS } from './legacy';
import { EARLY_MIGRATIONS } from './early';
import { LATE_MIGRATIONS } from './late';

export const MIGRATIONS: Migration[] = [
  ...LEGACY_MIGRATIONS,
  ...EARLY_MIGRATIONS,
  ...LATE_MIGRATIONS,
];

// Cheap structural guard that runs at module load: a duplicated version is
// always a mistake (the ledger is keyed by version) and is far better caught
// by every process that imports the manifest than by a test run.
const seenVersions = new Set<string>();
for (const migration of MIGRATIONS) {
  if (seenVersions.has(migration.version)) {
    throw new Error(`Duplicate migration version in manifest: ${migration.version}`);
  }
  seenVersions.add(migration.version);
}
