import type { ProviderEvent } from '../../providers/types';

export function hasReasoningUpdate(event: ProviderEvent): boolean {
  return Boolean(
    event.thinking || event.started || event.active || reasoningTokenCount(event.thinkingTokens),
  );
}

export function reasoningTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function reasoningDeltaMetadata(event: ProviderEvent, observedAt: number) {
  const thinkingTokens = reasoningTokenCount(event.thinkingTokens);
  return {
    observedAt,
    ...(event.started && { started: true as const }),
    ...(event.active && { active: true as const }),
    ...(event.timeUnknown && { timeUnknown: true as const }),
    ...(event.reasoningKind && { reasoningKind: event.reasoningKind }),
    ...(thinkingTokens !== undefined && { thinkingTokens }),
  };
}

export function reasoningStopMetadata(event: ProviderEvent, observedAt: number) {
  return {
    observedAt,
    ...(event.timeUnknown && { timeUnknown: true as const }),
    ...(event.durationMs !== undefined && { durationMs: event.durationMs }),
    ...(event.stepMs !== undefined && { stepMs: event.stepMs }),
  };
}
