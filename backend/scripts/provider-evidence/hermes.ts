import { roles } from './report';

export const hermesOfflineCases = roles.map((role) => ({
  role,
  pattern: `^Hermes ${role} streams, prioritizes queued turns and cancels against a local gateway$`,
  scenarios: ['generation', 'tools', 'priority-queue', 'cancel in flight'],
  version: '0.23.3',
}));
