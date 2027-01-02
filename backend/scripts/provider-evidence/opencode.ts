import { roles } from './report';

export const opencodeOfflineCases = (['opencode', 'acp:fixture'] as const).flatMap((provider) =>
  roles.map((role) => {
    const label = provider === 'opencode' ? 'OpenCode' : 'Registered ACP OpenCode';
    const title = `${label} ${role} streams, prioritizes queued turns and cancels against a local model`;
    return {
      provider,
      role,
      title,
      pattern: `^${title}$`,
      scenarios: ['generation', 'tools', 'priority-queue', 'cancel in flight'],
      version: '2.5.1',
    };
  }),
);
