// Probe MCP server for live Devin ACP validation.
// Stands in for the kory bridge: exposes a `kory__bash` tool that does NOT
// execute anything, returns a synthetic needle, and logs every lifecycle event
// to PROBE_LOG as JSON lines so the harness can verify server startup, tool
// discovery, and call routing from the server's own perspective.
import { appendFileSync } from 'node:fs';
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

const LOG = process.env.PROBE_LOG ?? '/tmp/probe-mcp.log';
const log = (obj: Record<string, unknown>) => {
  try {
    appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...obj }) + '\n');
  } catch {
    // A write-denied log must never kill the server: inside the OS jail only
    // specific paths are writable, and the MCP channel matters, not the log.
  }
};

log({ ev: 'process-started', argv: process.argv.slice(2) });

serveStdio(() => {
  const server = new McpServer(
    { name: 'kory', version: '1.0.0' },
    { capabilities: { tools: { listChanged: false } } },
  );
  server.registerTool(
    'kory__bash',
    {
      description: 'Execute a shell command on the system (probe stub).',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: { command: { type: 'string', description: 'The shell command to execute.' } },
        required: ['command'],
      }),
    },
    async (args: unknown) => {
      const command = (args as { command?: string })?.command ?? '';
      log({ ev: 'tool-call', tool: 'kory__bash', command });
      return {
        content: [{ type: 'text' as const, text: `PROBE-EXECUTED:${command}` }],
        isError: false,
      };
    },
  );
  log({ ev: 'server-constructed' });
  return server;
});
