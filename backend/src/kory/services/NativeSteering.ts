import type { SteeringDelivery } from '@koryphaios/shared';
import type { ProviderSteeringHandle } from '../../providers/types';
import { captureLinkedTurnGrant } from '../../devices/turn-provider-scope';
import { canonicalSessionTurnInputHash } from '../../runs/session-run-store';
import type { AdmittedTaskInput } from '../manager';
import { laneRun } from '../../runtime/lanes';
import { agentSteeringStore } from '../../stores/agent-steering-store';
import type { SessionRuntime } from './SessionRuntime';

type SteeringOptions = Pick<
  AdmittedTaskInput,
  | 'preferredModel'
  | 'accountId'
  | 'reasoningLevel'
  | 'speedTier'
  | 'fastMode'
  | 'contextWindow'
  | 'interactionMode'
  | 'modelParameters'
  | 'fusion'
  | 'attachments'
  | 'imageInputMode'
>;

export interface SteeringTarget {
  options?: SteeringOptions;
  runId: string;
  responseId?: string;
  linkedGrantId?: string;
  provider: string;
  model: string;
  signal?: AbortSignal;
  handle?: ProviderSteeringHandle;
  record: (id: string, text: string) => void;
}

/**
 * Native steering carries text only. An explicit change in route, consent or
 * execution options needs a fresh turn. An omitted field inherits this turn.
 */
export function canSteer(
  target: SteeringTarget | undefined,
  requested: SteeringOptions,
  linkedGrantId?: string,
) {
  if (!target || target.linkedGrantId !== linkedGrantId || requested.attachments?.length)
    return false;
  const model = requested.preferredModel;
  if (
    model &&
    model !== 'auto' &&
    model !== target.model &&
    model !== target.provider + ':' + target.model
  )
    return false;
  const active = target.options ?? {};
  for (const key of [
    'accountId',
    'reasoningLevel',
    'speedTier',
    'contextWindow',
    'interactionMode',
  ] as const) {
    if (requested[key] !== undefined && requested[key] !== active[key]) return false;
  }
  if (requested.fastMode !== undefined && !!requested.fastMode !== !!active.fastMode) return false;
  if ((requested.imageInputMode ?? 'reject') !== (active.imageInputMode ?? 'reject')) return false;
  for (const key of ['modelParameters', 'fusion'] as const) {
    if (
      requested[key] !== undefined &&
      canonicalSessionTurnInputHash(requested[key]) !==
        canonicalSessionTurnInputHash(active[key] ?? null)
    )
      return false;
  }
  return true;
}

/** Install a temporary channel for exactly one provider invocation. A late
 * teardown from a prior stream must never revoke a successor's channel. */
export function bindSteering(
  runtime: SessionRuntime,
  agentId: string,
  sessionId: string,
  target: SteeringTarget,
) {
  target.linkedGrantId = captureLinkedTurnGrant(sessionId);
  return (handle: ProviderSteeringHandle | null) => {
    if (!handle) {
      if (runtime.steeringTargets.get(agentId) === target) runtime.steeringTargets.delete(agentId);
    } else if (!target.signal?.aborted) {
      target.handle = handle;
      runtime.steeringTargets.set(agentId, target);
    }
  };
}

export async function deliverSteer(
  runtime: SessionRuntime,
  agentId: string,
  command: { id: string; content: string; sessionId: string },
  target: SteeringTarget | undefined,
  expectedRunId: string | undefined,
  publish: () => Promise<void>,
  onConfirmed?: () => Promise<void>,
): Promise<SteeringDelivery> {
  const { id, content } = command;
  let confirmed = false;
  const confirm = () => {
    if (confirmed || !target || !agentSteeringStore.delivery(id, 'delivered', target.responseId))
      return;
    confirmed = true;
    if (onConfirmed) laneRun('steering.memory', onConfirmed);
    if (runtime.steeringTargets.get(agentId) === target) target.record(id, content);
    laneRun('steering.confirmation', publish);
  };
  let result: SteeringDelivery;
  if (!target?.handle) result = 'unsupported';
  else if (
    target.signal?.aborted ||
    runtime.steeringTargets.get(agentId) !== target ||
    !expectedRunId ||
    expectedRunId !== target.runId
  )
    result = 'late';
  else if (!agentSteeringStore.beginNative(id)) {
    // Pause may have won after admission. No request has left the process.
    return agentSteeringStore.releaseClaim(command.sessionId, agentId, id) ? 'late' : 'uncertain';
  } else {
    try {
      result = await target.handle.steer({
        id,
        text: content,
        onAccepted: () => agentSteeringStore.accepted(id),
        onDelivered: confirm,
      });
    } catch {
      // A lost transport response says nothing about execution.
      result = 'uncertain';
    }
  }
  if (result === 'delivered') confirm();
  if (confirmed) return 'delivered';
  if (result !== 'delivered') agentSteeringStore.delivery(id, result);
  return result;
}
