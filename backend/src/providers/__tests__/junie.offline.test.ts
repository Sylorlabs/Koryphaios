import { test } from 'bun:test';
import { isMac } from '../../runtime/platform';
import { junieOfflineCases } from '../../../scripts/provider-evidence/junie';
import { runOfflineAcpFixture } from './acp-offline-runner.fixture';

const binary = process.env.KORY_TEST_JUNIE_OFFLINE_BINARY;
const skip = !isMac() || !binary || process.env.KORY_TEST_JUNIE_OFFLINE !== '1';
for (const { role, version, title } of junieOfflineCases)
  test.skipIf(skip)(title, () => runOfflineAcpFixture('junie', role, version, binary!), 82000);
