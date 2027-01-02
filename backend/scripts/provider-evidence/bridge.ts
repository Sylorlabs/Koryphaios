import { verifySignedBridgeRequest } from '../../src/providers/bridge-grant';
import type { StreamRequest } from '../../src/providers/types';
import { check } from './report';

export const bridgeTool = {
  name: 'read_file',
  description: 'Read sample',
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  },
};

// The adapter owns provisioning and disposing the grant. Only the backend
// tool response is synthetic. Never pass the generated value to the child
// except through a role- and session-verified MCP execute request.
export async function withBridge(
  req: StreamRequest,
  trace: string[],
  run: (answer: string) => Promise<void>,
  kind: 'mcp' | 'plugin' | 'probe' = 'mcp',
) {
  const answer = crypto.randomUUID();
  const prev = process.env.KORY_BACKEND_URL;
  const port = process.env.KORYPHAIOS_PORT;
  let catalogs = 0,
    calls = 0,
    denied = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = (await request.json()) as { toolName?: string; input?: { path?: string } };
      const grant = verifySignedBridgeRequest(request.headers, 'mcp', request.method, path, body);
      if (grant && grant.sessionId === req.sessionId && grant.role === req.harnessRole) {
        if (path === '/api/v1/mcp-bridge/catalog') {
          catalogs++;
          trace.push('catalog');
          return Response.json({ tools: [{ ...bridgeTool, name: 'kory__read_file' }] });
        }
        if (
          path === '/api/v1/mcp-bridge/execute' &&
          body.toolName === 'read_file' &&
          body.input?.path === 'fixture.txt'
        ) {
          calls++;
          trace.push('execute');
          return Response.json({ output: answer, isError: false });
        }
      }
      denied++;
      return new Response(null, { status: 403 });
    },
  });
  try {
    process.env.KORY_BACKEND_URL = server.url.origin;
    process.env.KORYPHAIOS_PORT = String(server.port);
    if (kind !== 'probe') req.tools = [bridgeTool];
    await run(answer);
    check(
      (kind === 'plugin' ? catalogs === 0 : catalogs >= 1) &&
        calls === (kind === 'probe' ? 0 : 1) &&
        !denied,
      'Signed tool request did not match one role and session',
    );
  } finally {
    server.stop(true);
    if (port === undefined) delete process.env.KORYPHAIOS_PORT;
    else process.env.KORYPHAIOS_PORT = port;
    if (prev === undefined) delete process.env.KORY_BACKEND_URL;
    else process.env.KORY_BACKEND_URL = prev;
  }
}
