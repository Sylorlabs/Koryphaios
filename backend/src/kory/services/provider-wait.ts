import type { ProviderEvent } from '../../providers/types';
import { hasReasoningUpdate } from './stream-reasoning';

function formatRetryDelay(ms: number | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return 'a moment';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}s`;
}

export function retryScheduledMessage(event: ProviderEvent): string {
  const retryMax = typeof event.retryMax === 'number' ? event.retryMax : 0;
  const totalAttempts = retryMax > 0 ? retryMax + 1 : undefined;
  const nextAttempt =
    typeof event.retryAttempt === 'number' && totalAttempts
      ? Math.min(event.retryAttempt + 1, totalAttempts)
      : undefined;
  const progress = nextAttempt && totalAttempts ? ` (attempt ${nextAttempt}/${totalAttempts})` : '';
  const reason = event.retryReason?.trim();
  return `Request failed — retrying in ${formatRetryDelay(event.retryDelayMs)}${progress}.${reason ? ` Reason: ${reason}` : ''}`;
}

type ProviderProgress =
  { status: 'waiting'; detail: string } | { status: 'thinking' | 'streaming' | 'tool_calling' };

/**
 * Waiting heartbeats keep the idle deadline alive. Publish one status per
 * uninterrupted wait. A fresh wait after visible work needs a new notice even
 * when the provider uses exactly the same message. Usage is not visible work.
 */
export class ProviderWait {
  private detail?: string;

  update(event: ProviderEvent): ProviderProgress | undefined {
    if (event.type === 'waiting') {
      const detail = event.waitingReason?.trim() || 'Waiting for provider capacity';
      if (this.detail === detail) return;
      this.detail = detail;
      return { status: 'waiting', detail };
    }
    if (!this.detail) return;

    let status: 'thinking' | 'streaming' | 'tool_calling';
    if (event.type === 'content_delta' && event.content) status = 'streaming';
    else if (
      event.type === 'attempt_reset' ||
      (event.type === 'thinking_delta' && hasReasoningUpdate(event))
    )
      status = 'thinking';
    else if (
      event.type === 'tool_use_start' ||
      event.type === 'tool_executed' ||
      (event.type === 'file_edit' && event.filePath)
    )
      status = 'tool_calling';
    else return;

    this.detail = undefined;
    return { status };
  }
}
