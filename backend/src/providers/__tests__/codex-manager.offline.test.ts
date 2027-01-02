import { test } from 'bun:test';
import { runOffline, skipOffline } from './codex-offline-fixture';

// KORY_TEST_CODEX_OFFLINE=1 bun test backend/src/providers/__tests__/codex-manager.offline.test.ts
test.skipIf(skipOffline)(
  'Codex HTTP steering survives reload and reaches the next turn exactly once',
  () => runOffline('manager'),
  50_000,
);

test.skipIf(skipOffline)(
  'Codex linked manager steering reaches the active owner run exactly once',
  () => runOffline('linked-manager'),
  50_000,
);
