import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCreditDb, getUsageSamplesByProvider, initCreditDb, recordUsage } from './db';

const root = mkdtempSync(join(tmpdir(), 'freebuff-attribution-'));
const provider = 'freebuff-attribution-fixture';
afterAll(async () => {
  getCreditDb().run('DELETE FROM credit_usage WHERE provider = ?', [provider]);
  // Windows keeps the SQLite file locked while the connection is open, so
  // an immediate recursive delete fails with EBUSY; retry briefly, then
  // leave the temp dir to the OS sweeper rather than failing the suite.
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      rmSync(root, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
});
test('separates CLI account usage and admits legacy unattributed rows only when requested', () => {
  initCreditDb(root);
  recordUsage('freebuff/cli-default', provider, 100, 0, 0, { accountId: 'account-a' });
  recordUsage('freebuff/cli-default', provider, 200, 0, 0, { accountId: 'account-b' });
  recordUsage('freebuff/cli-default', provider, 50, 0, 0);
  expect(
    getUsageSamplesByProvider(provider, 0, { accountId: 'account-a' }).map((row) => row.tokensIn),
  ).toEqual([100]);
  expect(
    getUsageSamplesByProvider(provider, 0, { accountId: 'account-b' }).map((row) => row.tokensIn),
  ).toEqual([200]);
  expect(
    getUsageSamplesByProvider(provider, 0, {
      accountId: 'account-a',
      includeUnattributed: true,
    }).map((row) => row.tokensIn),
  ).toEqual([100, 50]);
  expect(getUsageSamplesByProvider(provider, 0).map((row) => row.tokensIn)).toEqual([100, 200, 50]);
});
