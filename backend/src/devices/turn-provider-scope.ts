import {
  currentProviderExecutionScope,
  withoutProviderExecutionScope,
  withProviderExecutionScope,
  type ProviderExecutionScope,
} from '../providers/execution-scope';

export class DeviceTurnGrantUnavailableError extends Error {
  constructor() {
    super('The linked provider grant expired. Reconnect the device and retry this message.');
    this.name = 'DeviceTurnGrantUnavailableError';
  }
}

const grants = new Map<string, ProviderExecutionScope>();
const scopeIds = new WeakMap<ProviderExecutionScope, string>();

/** A queued command persists the grant's identity only. Credentials live in memory. */
export function registerLinkedTurnGrant(scope: ProviderExecutionScope): {
  id: string;
  release: () => void;
} {
  const id = crypto.randomUUID();
  grants.set(id, scope);
  scopeIds.set(scope, id);
  return {
    id,
    release() {
      grants.delete(id);
      if (scopeIds.get(scope) === id) scopeIds.delete(scope);
    },
  };
}

export function captureLinkedTurnGrant(sessionId: string): string | undefined {
  const scope = currentProviderExecutionScope();
  return scope?.sessionId === sessionId ? scopeIds.get(scope) : undefined;
}

export function withLinkedTurnGrant<T>(
  sessionId: string,
  grantId: string | undefined,
  operation: () => T,
): T {
  // End-of-run drains can inherit the provider context of the preceding turn.
  if (!grantId) return withoutProviderExecutionScope(operation);
  const scope = grants.get(grantId);
  if (scope?.sessionId !== sessionId) throw new DeviceTurnGrantUnavailableError();
  try {
    scope.assertActive();
  } catch {
    throw new DeviceTurnGrantUnavailableError();
  }
  return withProviderExecutionScope(scope, operation);
}
