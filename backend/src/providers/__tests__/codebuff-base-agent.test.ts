import { afterEach, describe, expect, it } from 'bun:test';
import {
  clearCodebuffBaseAgentCacheForTesting,
  extendStoreAgentWithKoryTools,
  fetchStoreAgentTemplate,
  KORY_CODEBUFF_AGENT_ID,
  parseStoreAgentId,
  resolveKoryCodebuffAgent,
} from '../codebuff-base-agent';
import { KORY_CUSTOM_TOOL_NAMES } from '../codebuff-custom-tool-names';

function storeResponse(template: Record<string, unknown>, version = '0.0.16') {
  return new Response(JSON.stringify({ version, data: template }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

const PINNED_TEMPLATE = {
  model: 'openai/gpt-5.1',
  displayName: 'Base',
  systemPrompt: 'upstream system prompt',
  instructionsPrompt: 'upstream instructions',
  stepPrompt: 'upstream step',
  toolNames: ['read_files', 'write_file', 'run_terminal_command', 'end_turn'],
  spawnableAgents: ['codebuff/file-picker@0.0.1'],
  mcpServers: {},
};

afterEach(() => {
  clearCodebuffBaseAgentCacheForTesting();
});

describe('parseStoreAgentId', () => {
  it('parses pinned and unpinned store ids', () => {
    expect(parseStoreAgentId('codebuff/base@0.0.16')).toEqual({
      publisherId: 'codebuff',
      agentId: 'base',
      version: '0.0.16',
    });
    expect(parseStoreAgentId('codebuff/base')).toEqual({
      publisherId: 'codebuff',
      agentId: 'base',
      version: undefined,
    });
    expect(parseStoreAgentId('not a store id')).toBeNull();
    expect(parseStoreAgentId('')).toBeNull();
  });
});

describe('fetchStoreAgentTemplate', () => {
  it('fetches the pinned template with bearer auth and no redirects', async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
      seen.url = String(url);
      seen.init = init;
      return storeResponse(PINNED_TEMPLATE);
    };
    const result = await fetchStoreAgentTemplate('secret-key', 'codebuff/base@0.0.16', {
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(seen.url).toBe('https://www.codebuff.com/api/v1/agents/codebuff/base/0.0.16');
    expect((seen.init!.headers as Record<string, string>).Authorization).toBe('Bearer secret-key');
    expect(seen.init!.redirect).toBe('error');
    expect(result.version).toBe('0.0.16');
    expect(result.template.systemPrompt).toBe('upstream system prompt');
  });

  it('caches immutable versions so later turns skip the network', async () => {
    let fetches = 0;
    const fetchImpl = async () => {
      fetches++;
      return storeResponse(PINNED_TEMPLATE);
    };
    const first = await fetchStoreAgentTemplate('k', 'codebuff/base@0.0.16', {
      fetchImpl: fetchImpl as typeof fetch,
    });
    const second = await fetchStoreAgentTemplate('k', 'codebuff/base@0.0.16', {
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(fetches).toBe(1);
    expect(second).toBe(first);
  });

  it('never caches failures — a transient store error must not poison later turns', async () => {
    let fetches = 0;
    const failing = async () => {
      fetches++;
      return new Response('upstream broken', { status: 503 });
    };
    await expect(
      fetchStoreAgentTemplate('k', 'codebuff/base@0.0.16', {
        fetchImpl: failing as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/503/);
    const healthy = async () => storeResponse(PINNED_TEMPLATE);
    const recovered = await fetchStoreAgentTemplate('k', 'codebuff/base@0.0.16', {
      fetchImpl: healthy as typeof fetch,
    });
    expect(fetches).toBe(1);
    expect(recovered.version).toBe('0.0.16');
  });

  it('fails closed on malformed payloads instead of composing a broken agent', async () => {
    for (const body of [null, {}, { version: '0.0.16' }, { version: '0.0.16', data: {} }]) {
      const fetchImpl = async () =>
        new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'json' } });
      await expect(
        fetchStoreAgentTemplate('k', `codebuff/base@0.0.${Math.random()}`, {
          fetchImpl: fetchImpl as typeof fetch,
        }),
      ).rejects.toThrow();
    }
  });
});

describe('extendStoreAgentWithKoryTools', () => {
  it('extends rather than replaces: upstream fields survive verbatim', () => {
    const extended = extendStoreAgentWithKoryTools({
      version: '0.0.16',
      template: structuredClone(PINNED_TEMPLATE),
    }) as unknown as {
      id: string;
      version: string;
      systemPrompt: string;
      instructionsPrompt: string;
      stepPrompt: string;
      model: string;
      spawnableAgents: string[];
      toolNames: string[];
    };
    expect(extended.id).toBe(KORY_CODEBUFF_AGENT_ID);
    expect(extended.version).toBe('0.0.16');
    expect(extended.systemPrompt).toBe('upstream system prompt');
    expect(extended.instructionsPrompt).toBe('upstream instructions');
    expect(extended.stepPrompt).toBe('upstream step');
    expect(extended.model).toBe('openai/gpt-5.1');
    expect(extended.spawnableAgents).toEqual(['codebuff/file-picker@0.0.1']);
    for (const upstream of PINNED_TEMPLATE.toolNames) {
      expect(extended.toolNames).toContain(upstream);
    }
    for (const koryTool of KORY_CUSTOM_TOOL_NAMES) {
      expect(extended.toolNames).toContain(koryTool);
    }
  });

  it('never mutates the cached template and never duplicates names', () => {
    const store = { version: '0.0.16', template: structuredClone(PINNED_TEMPLATE) };
    const before = JSON.stringify(store.template);
    const first = extendStoreAgentWithKoryTools(store) as unknown as { toolNames: string[] };
    const second = extendStoreAgentWithKoryTools(store) as unknown as { toolNames: string[] };
    expect(JSON.stringify(store.template)).toBe(before);
    expect(new Set(first.toolNames).size).toBe(first.toolNames.length);
    expect(second.toolNames).toEqual(first.toolNames);
    // A template that already lists a Kory tool (future upstream overlap) is stable.
    const overlap = {
      version: '0.0.16',
      template: { ...structuredClone(PINNED_TEMPLATE), toolNames: ['kory_read_note'] },
    };
    const extended = extendStoreAgentWithKoryTools(overlap) as unknown as { toolNames: string[] };
    expect(extended.toolNames.filter((name) => name === 'kory_read_note')).toHaveLength(1);
  });
});

describe('resolveKoryCodebuffAgent', () => {
  it('composes fetch and extension in one step', async () => {
    const fetchImpl = async () => storeResponse(PINNED_TEMPLATE);
    const agent = (await resolveKoryCodebuffAgent('k', 'codebuff/base@0.0.16', {
      fetchImpl: fetchImpl as typeof fetch,
    })) as unknown as { id: string; toolNames: string[] };
    expect(agent.id).toBe(KORY_CODEBUFF_AGENT_ID);
    expect(agent.toolNames).toContain('kory_retrieve_note_context');
    expect(agent.toolNames).toContain('read_files');
  });
});
