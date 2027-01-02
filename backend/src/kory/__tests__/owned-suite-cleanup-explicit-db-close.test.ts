import { test } from 'bun:test';
import { runOwnedSuiteCleanupLifecycle } from './owned-suite-cleanup-lifecycle-control';

test('owned suite synthetic regular tree and explicit final database closure', async () => {
  await runOwnedSuiteCleanupLifecycle('explicit-db-close');
});
