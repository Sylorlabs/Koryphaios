import { roles } from './report';

export const claudeOfflineCases = roles.map((role) => ({
  role,
  pattern: `^Claude ${role} streams, prioritizes queued turns and cancels against a local model$`,
  scenarios: ['generation', 'tools', 'priority-queue', 'cancel in flight'],
  version: '2.1.337',
}));
