/**
 * v2 MCP protocol tests for the Koryphaios control-plane bridge.
 *
 * Drives createBridgeServer through a real v2 Client over two transports:
 *   - createMcpHandler + StreamableHTTPClientTransport  →  2026-07-28 era
 *   - InMemoryTransport.createLinkedPair                →  2025-era fallback
 *
 * Uses an in-memory proxy stub so no backend HTTP API or bridge grant file
 * is needed — the test asserts wire-protocol behaviour, not backend routing.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  InMemoryTransport,
  createMcpHandler,
  type McpHttpHandler,
} from '@modelcontextprotocol/server';

import {
  createBridgeServer,
  createDeferredBridgeCatalogLoader,
  KORY_TOOLS,
  parseArgs,
  toolsForRole,
  type RuntimeKoryToolDef,
} from '../kory-mcp-bridge';
import { createKoryBridgeGrantLease, verifySignedBridgeRequest } from '../bridge-grant';

// ─── Fixtures ──────────────────────────────────────────────────────────────

/** A representative subset; catalog integrity is asserted separately below. */
const TEST_TOOLS: RuntimeKoryToolDef[] = [
  {
    name: 'kory__read_file',
    description: 'Read a file',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'kory__bash',
    description: 'Run a shell command',
    inputSchema: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
    },
  },
  {
    name: 'kory__create_note',
    description: 'Create a note',
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string' }, content: { type: 'string' } },
      required: ['title', 'content'],
    },
  },
  {
    name: 'kory__suggest-fixes',
    description: 'Suggest fixes for an error',
    inputSchema: { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] },
  },
];

/** In-memory proxy stub: returns a deterministic echo for each tool call. */
function makeProxy() {
  const calls: Array<{ tool: string; input: Record<string, unknown> }> = [];
  const proxy = async (toolName: string, input: Record<string, unknown>) => {
    calls.push({ tool: toolName, input });
    return { content: JSON.stringify({ tool: toolName, input }), isError: false };
  };
  return { proxy, calls };
}

it('keeps project notices separate from structured output and preserves error flags', async () => {
  const output = JSON.stringify({ result: 42 });
  const projectNotice = 'Separate project notice (untrusted peer data)';
  const server = createBridgeServer(TEST_TOOLS, async (name) => ({
    content: output,
    isError: name === 'kory__bash',
    projectNotice,
  }));
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'bridge-notice-client', version: '1.0.0' });
  await Promise.all([server.connect(remote), client.connect(local)]);
  try {
    for (const call of [
      { name: 'kory__read_file', arguments: { path: 'a' } },
      { name: 'kory__bash', arguments: { command: 'false' } },
    ]) {
      const result = await client.callTool(call);
      expect(result.isError).toBe(call.name === 'kory__bash');
      expect(result.content).toEqual([
        { type: 'text', text: output },
        { type: 'text', text: projectNotice },
      ]);
    }
  } finally {
    await client.close();
  }
});

// ─── 2026-07-28 era ────────────────────────────────────────────────────────

describe('Kory MCP bridge — 2026-07-28 protocol (createMcpHandler + StreamableHTTP)', () => {
  let handler: McpHttpHandler;
  let client: Client;
  let proxyStub: ReturnType<typeof makeProxy>;

  beforeEach(async () => {
    proxyStub = makeProxy();
    handler = createMcpHandler(() => createBridgeServer(TEST_TOOLS, proxyStub.proxy));
    const transport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    });
    client = new Client(
      { name: 'bridge-test-client', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(transport);
  });

  afterEach(async () => {
    await client.close();
    await handler.close();
  });

  it('negotiates the 2026-07-28 protocol revision', () => {
    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
  });

  it('lists all allowed tools via tools/list', async () => {
    const result = await client.listTools();
    const names = result.tools.map((t) => t.name);
    expect(names).toEqual([
      'kory__read_file',
      'kory__bash',
      'kory__create_note',
      'kory__suggest-fixes',
    ]);
  });

  it('calls a tool and receives the proxied result', async () => {
    const result = await client.callTool({
      name: 'kory__read_file',
      arguments: { path: '/tmp/test.txt' },
    });
    expect(result.isError).toBe(false);
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');

    // The proxy was called with the right tool name and input.
    expect(proxyStub.calls).toHaveLength(1);
    expect(proxyStub.calls[0].tool).toBe('kory__read_file');
    expect(proxyStub.calls[0].input).toEqual({ path: '/tmp/test.txt' });
  });

  it('registers and dispatches valid hyphenated tool names', async () => {
    const result = await client.callTool({
      name: 'kory__suggest-fixes',
      arguments: { error: 'bad import' },
    });
    expect(result.isError).toBe(false);
    expect(proxyStub.calls).toEqual([
      { tool: 'kory__suggest-fixes', input: { error: 'bad import' } },
    ]);
  });

  it('rejects an unknown tool with a thrown ProtocolError', async () => {
    await expect(client.callTool({ name: 'kory__nonexistent', arguments: {} })).rejects.toThrow(
      'Tool kory__nonexistent not found',
    );
    expect(proxyStub.calls).toHaveLength(0);
  });

  it('rejects a tool not in the allowed set', async () => {
    // kory__delete_file exists in KORY_TOOLS but not in TEST_TOOLS.
    await expect(
      client.callTool({ name: 'kory__delete_file', arguments: { path: 'x' } }),
    ).rejects.toThrow('Tool kory__delete_file not found');
    expect(proxyStub.calls).toHaveLength(0);
  });
});

// ─── 2025-era fallback ─────────────────────────────────────────────────────

describe('Kory MCP bridge — 2025-era fallback (InMemoryTransport)', () => {
  let client: Client;
  let proxyStub: ReturnType<typeof makeProxy>;

  beforeEach(async () => {
    proxyStub = makeProxy();
    const server = createBridgeServer(TEST_TOOLS, proxyStub.proxy);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'bridge-legacy-client', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterEach(async () => {
    await client.close();
  });

  it('negotiates a 2025-era protocol revision', () => {
    expect(client.getNegotiatedProtocolVersion()).toMatch(/^2025-/);
  });

  it('lists tools over the legacy transport', async () => {
    const result = await client.listTools();
    expect(result.tools.map((t) => t.name)).toContain('kory__bash');
  });

  it('calls a tool over the legacy transport', async () => {
    const result = await client.callTool({
      name: 'kory__bash',
      arguments: { command: 'echo hello' },
    });
    expect(result.isError).toBe(false);
    expect(proxyStub.calls).toHaveLength(1);
  });
});

// ─── Tool catalog integrity ────────────────────────────────────────────────

describe('Kory MCP bridge — tool catalog integrity', () => {
  it('picks up a deferred grant and drops a revoked catalog until the grant changes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kory-deferred-grant-'));
    const grantFile = join(directory, 'active-grant.json');
    const firstLease = createKoryBridgeGrantLease('first-chat', 'manager');
    const secondLease = createKoryBridgeGrantLease('second-chat', 'worker');
    let requests = 0;
    const listener = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        requests += 1;
        const grant = verifySignedBridgeRequest(
          request.headers,
          'mcp',
          request.method,
          new URL(request.url).pathname,
          await request.json(),
        );
        if (!grant) return new Response(null, { status: 401 });
        return Response.json({ tools: grant.role === 'manager' ? TEST_TOOLS : [TEST_TOOLS[0]] });
      },
    });
    try {
      const load = createDeferredBridgeCatalogLoader(
        parseArgs([
          'bun',
          'bridge',
          '--backend-url',
          listener.url.origin,
          '--auth-file',
          grantFile,
        ]),
      );
      expect(await load()).toEqual([]);
      expect(requests).toBe(0);

      copyFileSync(firstLease.grant(['mcp:catalog']).path, grantFile);
      expect(await load()).toEqual(TEST_TOOLS);
      firstLease.cleanup();
      expect(await load()).toEqual([]);
      expect(await load()).toEqual([]);
      expect(requests).toBe(2);

      copyFileSync(secondLease.grant(['mcp:catalog']).path, grantFile);
      expect(await load()).toEqual([TEST_TOOLS[0]]);
      expect(requests).toBe(3);
    } finally {
      await listener.stop(true);
      firstLease.cleanup();
      secondLease.cleanup();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('KORY_TOOLS is non-empty and names are unique', () => {
    // Deliberately not a hardcoded count: the catalog tracks the live tool
    // registry, so a fixed number rots every time a tool is added or removed.
    expect(KORY_TOOLS.length).toBeGreaterThan(0);
    expect(new Set(KORY_TOOLS.map((tool) => tool.name)).size).toBe(KORY_TOOLS.length);
  });

  it('every tool name starts with kory__', () => {
    for (const tool of KORY_TOOLS) {
      expect(tool.name.startsWith('kory__')).toBe(true);
    }
  });

  it('manager role sees its tools and leaves specialist-team management to the Critic', () => {
    expect(toolsForRole('manager')).toHaveLength(
      KORY_TOOLS.filter((tool) => tool.role !== 'critic').length,
    );
    expect(toolsForRole('critic').some((tool) => tool.name === 'kory__manage_review_agents')).toBe(
      true,
    );
  });

  it('unknown role sees no tools', () => {
    expect(toolsForRole('auditor')).toHaveLength(0);
  });

  it('createBridgeServer returns a Server with tools capability', () => {
    const server = createBridgeServer(TEST_TOOLS, makeProxy().proxy);
    expect(server).toBeDefined();
  });

  it('skips a malformed catalog schema without taking down the bridge', () => {
    expect(() =>
      createBridgeServer(
        [
          {
            name: 'kory__malformed',
            description: 'Malformed schema fixture',
            inputSchema: {
              type: 'object',
              properties: { value: { type: 'not-a-json-schema-type' } },
            },
          },
        ],
        makeProxy().proxy,
      ),
    ).not.toThrow();
  });
});
