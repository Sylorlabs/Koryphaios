import { expect, test } from 'bun:test';
import {
  currentProviderExecutionScope,
  withProviderExecutionScope,
} from '../providers/execution-scope';
import {
  captureLinkedTurnGrant,
  DeviceTurnGrantUnavailableError,
  registerLinkedTurnGrant,
  withLinkedTurnGrant,
} from './turn-provider-scope';

test('a queued turn can only recover the precise live grant for its own chat', async () => {
  let linked = true;
  const scope = {
    sessionId: 'chat-a',
    providers: new Map(),
    assertActive() {
      if (!linked) throw new Error('Link revoked');
    },
  };
  const grant = registerLinkedTurnGrant(scope);
  try {
    const receipt = withProviderExecutionScope(scope, () => captureLinkedTurnGrant('chat-a'));
    expect(receipt).toBe(grant.id);
    expect(
      withProviderExecutionScope(scope, () => captureLinkedTurnGrant('chat-b')),
    ).toBeUndefined();
    expect(() => withLinkedTurnGrant('chat-b', receipt, () => undefined)).toThrow(
      DeviceTurnGrantUnavailableError,
    );
    expect(
      await withLinkedTurnGrant('chat-a', receipt, async () => {
        await Promise.resolve();
        return currentProviderExecutionScope();
      }),
    ).toBe(scope);
    expect(
      withProviderExecutionScope(scope, () =>
        withLinkedTurnGrant('chat-a', undefined, currentProviderExecutionScope),
      ),
    ).toBeUndefined();
    linked = false;
    expect(() => withLinkedTurnGrant('chat-a', receipt, () => undefined)).toThrow(
      DeviceTurnGrantUnavailableError,
    );
  } finally {
    grant.release();
  }
  expect(() => withLinkedTurnGrant('chat-a', grant.id, () => undefined)).toThrow(
    DeviceTurnGrantUnavailableError,
  );
});
