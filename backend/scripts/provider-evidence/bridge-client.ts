import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

// Imported only in a simulated agent. Exercise the server configuration
// delivered over the agent's own protocol, including the grant file.
export async function readSample(server: {
  command: string;
  args: string[];
  env: Record<string, string> | { name: string; value: string }[];
}) {
  const env = Array.isArray(server.env)
    ? Object.fromEntries(server.env.map((e) => [e.name, e.value]))
    : server.env;
  if (
    !/^http:\/\/127\.0\.0\.1:\d+$/.test(env.KORY_BACKEND_URL) ||
    server.command !== process.execPath
  )
    throw new Error('Expected disposable local bridge');
  const transport = new StdioClientTransport({
    command: server.command,
    args: ['--no-env-file', ...server.args],
    env: { HOME: process.env.HOME!, PATH: process.env.PATH!, ...env },
    stderr: 'ignore',
  });
  const client = new Client(
    { name: 'fixture', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    if (tools.tools.map((t) => t.name).join() !== 'kory__read_file')
      throw new Error('Unexpected catalog');
    const result = await client.callTool({
      name: 'kory__read_file',
      arguments: { path: 'fixture.txt' },
    });
    if (result.isError || result.content[0]?.type !== 'text') throw new Error('Tool failed');
    return result.content[0].text;
  } finally {
    await client.close();
  }
}
