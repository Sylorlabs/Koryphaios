import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  getKoryBridgeGrant,
  revokeKoryBridgeGrantsForSession,
  signedBridgeHeadersFromFile,
  verifySignedBridgeRequest,
  withBridgeWorkspace,
} from '../bridge-grant';

afterEach(() => revokeKoryBridgeGrantsForSession('scope-test'));

test('concurrent CLI turns bind workspace grants to their own async execution, not caller cwd', async () => {
  async function* turn() {
    await Promise.resolve();
    yield getKoryBridgeGrant('scope-test', 'worker', ['mcp:execute']);
  }
  const left = {
    sessionId: 'scope-test',
    role: 'worker',
    agentId: 'worker-A',
    provider: 'devin',
    model: 'model-a',
    accountId: 'profile-a',
  };
  const right = {
    ...left,
    agentId: 'worker-B',
    provider: 'claude',
    model: 'model-b',
    accountId: 'profile-b',
  };
  const a = withBridgeWorkspace('/chat-a/worker', turn(), left);
  const b = withBridgeWorkspace('/chat-b/worker', turn(), right);
  const [one, two] = await Promise.all([a.next(), b.next()]);
  const endpoint = '/api/v1/mcp-bridge/execute';
  const body = { sessionId: 'scope-test', role: 'worker', workingDirectory: '/untrusted-override' };
  const verify = (path: string) =>
    verifySignedBridgeRequest(
      new Headers(signedBridgeHeadersFromFile(path, 'mcp', 'POST', endpoint, body)),
      'mcp',
      'POST',
      endpoint,
      body,
    );
  expect(verify(one.value!.path)?.workspaceRoot).toBe('/chat-a/worker');
  expect(verify(two.value!.path)?.workspaceRoot).toBe('/chat-b/worker');
  expect(verify(one.value!.path)?.turn).toEqual(left);
  expect(verify(two.value!.path)?.turn).toEqual(right);
  for (const grant of [one, two]) {
    expect(readFileSync(grant.value!.path, 'utf8')).not.toMatch(
      /worker-A|worker-B|model-a|model-b|profile-a|profile-b/,
    );
  }
  for (const wrong of [
    { ...left, sessionId: 'another-chat' },
    { ...right, role: 'manager' },
  ]) {
    for await (const grant of withBridgeWorkspace('/chat-c', turn(), wrong)) {
      expect(verify(grant.path)?.turn).toBeUndefined();
    }
  }
  await a.return(undefined as never);
  await b.return(undefined as never);
});
