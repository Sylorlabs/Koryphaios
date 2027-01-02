import { createHash } from 'node:crypto';
import type {
  SessionTurnCommandIdentity,
  SessionTurnCommandSourceIdentity,
} from './session-run-store';

export function safeCommandIdentity(value: string, label: string, maxLength: number): string {
  const normalized = value.trim();
  if (
    !normalized ||
    normalized.length > maxLength ||
    normalized !== value ||
    /[\0-\x1f\x7f]/.test(normalized)
  ) {
    throw new Error(`${label} must be a non-empty canonical identifier`);
  }
  return normalized;
}

/** Derive the only legal durable message ids for one producer command. */
export function deriveSessionTurnCommandIdentity(
  input: SessionTurnCommandSourceIdentity,
): SessionTurnCommandIdentity {
  const sessionId = safeCommandIdentity(input.sessionId, 'Session id', 512);
  const sourceCommandId = safeCommandIdentity(
    input.sourceCommandId,
    'Session turn source command id',
    512,
  );
  if (!['goal', 'collaboration', 'internal', 'user', 'agent'].includes(input.source)) {
    throw new Error(`Unsupported session turn command source: ${String(input.source)}`);
  }
  const commandKey = createHash('sha256')
    .update(`${sessionId}\0${input.source}\0${sourceCommandId}`)
    .digest('hex')
    .slice(0, 40);
  return {
    commandKey,
    sessionId,
    source: input.source,
    sourceCommandId,
    userMessageId: `command-user-${commandKey}`,
    responseMessageId: `command-response-${commandKey}`,
  };
}
