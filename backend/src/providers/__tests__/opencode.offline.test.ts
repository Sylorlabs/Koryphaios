import { test } from 'bun:test';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isMac } from '../../runtime/platform';
import { opencodeOfflineCases } from '../../../scripts/provider-evidence/opencode';
import { runOfflineAcpFixture } from './acp-offline-runner.fixture';
const skip = !isMac() || process.env.KORY_TEST_OPENCODE_OFFLINE !== '1';
for (const { provider, role, version, title } of opencodeOfflineCases)
  test.skipIf(skip)(
    title,
    () =>
      runOfflineAcpFixture(
        provider,
        role,
        version,
        process.env.KORY_TEST_OPENCODE_OFFLINE_BINARY || join(homedir(), '.opencode/bin/opencode'),
      ),
    82000,
  );
