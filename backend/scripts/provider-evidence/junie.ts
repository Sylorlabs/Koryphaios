import { roles } from './report';

export const junieOfflineCases = roles.map((role) => {
  const title = `Junie ${role} reads through MCP, prioritizes queued turns and cancels against local LiteLLM`;
  return {
    role,
    title,
    pattern: `^${title}$`,
    scenarios: ['generation', 'tools', 'priority-queue', 'cancel in flight'],
    version: '26.10.12',
  };
});
