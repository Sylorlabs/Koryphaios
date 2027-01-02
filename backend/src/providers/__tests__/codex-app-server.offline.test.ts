import { test } from 'bun:test';
import { runOffline, skipOffline } from './codex-offline-fixture';

for (const bridgeEnabled of [false, true]) {
  test.skipIf(skipOffline)(
    'real Codex CLI applies a corrected input to the same turn against a local model' +
      (bridgeEnabled ? ' with MCP and an image' : ''),
    () => runOffline(bridgeEnabled ? 'bridge' : 'plain'),
    20_000,
  );
}
