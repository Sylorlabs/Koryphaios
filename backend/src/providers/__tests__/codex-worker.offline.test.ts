import { test } from 'bun:test';
import { runOffline, skipOffline } from './codex-offline-fixture';

test.skipIf(skipOffline)(
  'Codex worker steering survives thread reload and reaches the next turn exactly once',
  () => runOffline('worker'),
  50_000,
);

test.skipIf(skipOffline)(
  'Codex linked worker steering reaches the active owner run exactly once',
  () => runOffline('linked-worker'),
  50_000,
);
