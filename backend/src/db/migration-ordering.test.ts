// Migration manifest ordering guards.
//
// The runner applies MIGRATIONS in array order, and the `_migrations`
// ledger records whatever that order says. The array is deliberately NOT
// numeric (see `migration-history/index.ts`): the 2024* series precedes the
// numeric series, 0021 precedes 0020, 0060 precedes 0037, and 0035 was
// never shipped. These tests freeze that sequence so an accidental sort or
// mid-array insert fails loudly instead of silently changing what a fresh
// database looks like.

import { describe, expect, test } from 'bun:test';
import { MIGRATIONS } from './migrations';

/**
 * The frozen execution sequence. When adding a migration, append its
 * version at the end of the late group AND add it to the end of this list.
 */
const EXPECTED_ORDER: readonly string[] = [
  '20240101_001',
  '20240115_001',
  '20240201_001',
  '20240215_001',
  '20240301_001',
  '20240315_001',
  '20240328_001',
  '20240401_001',
  '0009',
  '0010',
  '0011',
  '0012',
  '0013',
  '0014',
  '0015',
  '0016',
  '0021',
  '0020',
  '0022',
  '0023',
  '0024',
  '0025',
  '0026',
  '0027',
  '0028',
  '0029',
  '0030',
  '0031',
  '0032',
  '0033',
  '0034',
  '0036',
  '0060',
  '0037',
  '0038',
  '0039',
  '0040',
  '0041',
  '0042',
  '0043',
  '0044',
  '0045',
  '0046',
  '0047',
  '0048',
  '0049',
  '0050',
  '0051',
  '0052',
  '0053',
  '0054',
  '0055',
  '0056',
  '0057',
  '0058',
  '0059',
  '0061',
  '0062',
  '0063',
  '0064',
  '0065',
  '0066',
  '0067',
  '0068',
  '0069',
  '0070',
  '0071',
  '0072',
  '0073',
  '0074',
];

describe('migration manifest ordering', () => {
  test('executes in the frozen historical sequence, not numeric order', () => {
    expect(MIGRATIONS.map((migration) => migration.version)).toEqual([...EXPECTED_ORDER]);
  });

  test('has no duplicate versions', () => {
    const versions = MIGRATIONS.map((migration) => migration.version);
    expect(new Set(versions).size).toBe(versions.length);
  });

  test('every entry carries executable up SQL and a description', () => {
    for (const migration of MIGRATIONS) {
      expect(migration.version.trim()).not.toBe('');
      expect(migration.description.trim()).not.toBe('');
      expect(migration.up.trim()).not.toBe('');
    }
  });
});
