import { describe, expect, it } from 'vitest';
import type { AgentStatus } from '@koryphaios/shared';
import { runningWorkers } from './running-workers';

const agent = (id: string, status: AgentStatus, role = 'coder') => ({
  status,
  identity: { id, role },
});

describe('runningWorkers', () => {
  it('does not count workers that finished, failed or never started', () => {
    expect(runningWorkers([agent('a', 'done'), agent('b', 'error'), agent('c', 'idle')])).toEqual([]);
  });

  it('counts working and waiting workers but never the manager', () => {
    const live = [agent('a', 'tool_calling'), agent('b', 'waiting_user')];
    expect(
      runningWorkers([...live, agent('kory-manager', 'streaming'), agent('m', 'thinking', 'manager')]),
    ).toEqual(live);
  });
});
