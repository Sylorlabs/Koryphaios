import { test } from 'bun:test';
import { runOwnedSuiteCleanupLifecycle } from './owned-suite-cleanup-lifecycle-control';

test('owned suite synthetic regular tree and original process-exit database lifecycle', async () => {
  await runOwnedSuiteCleanupLifecycle('process-exit');
});
