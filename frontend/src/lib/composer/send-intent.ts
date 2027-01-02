import type { SendAction } from '@koryphaios/shared';

export type BusySendAction = Exclude<SendAction, 'send'>;
export type ChatSendAction = SendAction;

export interface ChatSendIntent {
  action: ChatSendAction;
  expectedRunId?: string;
}

/** Capture the chat and agent before admission awaits. */
export interface ComposerSendIntent extends ChatSendIntent {
  sessionId: string | null;
  agentId?: string;
  /** Deferred consent can acknowledge the draft that opened it. */
  onAccepted?: () => void;
}

export const BUSY_SEND_ACTIONS = [
  {
    value: 'steer',
    label: 'Steer',
    description: 'Guide the current turn when live steering is available. Otherwise, queue this message next.',
  },
  { value: 'queue', label: 'Queue', description: 'Wait for the full turn to finish.' },
  {
    value: 'interrupt',
    label: 'Interrupt',
    description: 'Stop the current turn and run this message.',
  },
] as const;

export function isBusySendAction(value: string): value is BusySendAction {
  return value === 'steer' || value === 'queue' || value === 'interrupt';
}
