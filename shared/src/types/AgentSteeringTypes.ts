export type AgentSteeringStatus =
  'queued' | 'dispatching' | 'running' | 'completed' | 'cancelled' | 'failed' | 'uncertain';

export type SendAction = 'send' | 'steer' | 'queue' | 'interrupt';
export type SteeringDelivery = 'late' | 'unsupported' | 'uncertain' | 'delivered';

export interface AgentSteeringCommand {
  id: string;
  sessionId: string;
  agentId: string;
  content: string;
  model?: string;
  reasoningLevel?: string;
  status: AgentSteeringStatus;
  position: number;
  priority?: boolean;
  delivery?: SteeringDelivery;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
}
