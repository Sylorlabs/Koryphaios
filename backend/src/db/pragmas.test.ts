import { beforeAll, describe, expect, test } from 'bun:test';
import { getDb, initDb } from './index';

beforeAll(async () => {
  await initDb();
});

describe('database connection pragmas', () => {
  test('pairs WAL with synchronous = NORMAL and keeps foreign keys on', () => {
    const db = getDb();
    const pragma = (name: string) =>
      Object.values(db.query(`PRAGMA ${name}`).get() as Record<string, unknown>)[0];

    expect(String(pragma('journal_mode')).toLowerCase()).toBe('wal');
    // 1 = NORMAL (FULL is 2, OFF is 0).
    expect(Number(pragma('synchronous'))).toBe(1);
    expect(Number(pragma('foreign_keys'))).toBe(1);
  });
});
