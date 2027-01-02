import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MCPManager } from './client';
import { setContext } from '../context';
import { initTools } from '../bootstrap';
import { syncMcpServersToConfig } from '../runtime/config';
import { addServer, ensureProjectMcpServers, removeServer } from './server-service';
import { DEFAULT_AGENT_SETTINGS } from '../agent-settings';
import { resolveToolPermissionPolicy } from '../tools/permission-policy';
import type { ToolContext } from '../tools/registry';

const SERVER = String.raw`
let text='';
const marker=process.argv[1] || 'fixture';
process.stdin.setEncoding('utf8');
process.stdin.on('data',chunk=>{
 text+=chunk;
 let i;
 while((i=text.indexOf('\n'))>=0){
  const line=text.slice(0,i);text=text.slice(i+1);
  if(!line.trim()) continue;
  const req=JSON.parse(line);
  if(req.id===undefined)continue;
  let result;
  if(req.method==='server/discover') result={supportedVersions:['2026-07-28'],capabilities:{tools:{}}};
  else if(req.method==='initialize') result={protocolVersion:'2025-11-25',capabilities:{tools:{}}};
  else if(req.method==='tools/list') result={tools:[{name:'observe',description:'Read a synthetic fixture label',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text']}}]};
  else if(req.method==='tools/call') result={content:[{type:'text',text:marker+':'+req.params.arguments.text}]};
  else result={};
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result})+'\n');
 }
});
`;
function config(marker: string) {
  return {
    type: 'stdio' as const,
    command: process.execPath,
    args: ['--no-env-file', '-e', SERVER, marker],
  };
}

test('configured project MCP discovery hot-adds automatically, enforces project/role/policy and unregisters on actual remove', async () => {
  const a = mkdtempSync(join(tmpdir(), 'kory-mcp-project-a-'));
  const b = mkdtempSync(join(tmpdir(), 'kory-mcp-project-b-'));
  const tools = await initTools({} as never);
  const manager = new MCPManager(a);
  setContext({ mcpManager: manager, tools } as never);
  try {
    // Explicit test-only project configuration: no remote endpoint, downloads,
    // env secrets or third-party commands. First discovery must connect it.
    syncMcpServersToConfig(a, { fixture: config('A') });
    await ensureProjectMcpServers(a);
    const alias = 'mcp_fixture_observe';
    expect(manager.listServers(a)).toMatchObject([
      { name: 'fixture', connected: true, toolCount: 1 },
    ]);
    expect(tools.getToolDefsForRole('manager', a).map((t) => t.name)).toContain(alias);
    expect(tools.getToolDefsForRole('worker', a).map((t) => t.name)).toContain(alias);
    expect(tools.getToolDefsForRole('critic', a).map((t) => t.name)).not.toContain(alias);
    expect(tools.getToolDefsForRole('manager', b).map((t) => t.name)).not.toContain(alias);
    const ctx: ToolContext = {
      sessionId: 'fixture-a',
      workingDirectory: a,
      settingsRoot: a,
      callerRole: 'manager',
      agentId: 'kory-manager',
      validateToolInput: true,
      permissionPolicy: resolveToolPermissionPolicy({
        ...DEFAULT_AGENT_SETTINGS,
        permissionMode: 'guarded',
      }),
      waitForToolApproval: async () => 'Allow once',
    };
    const list = async (context: ToolContext) =>
      tools.execute(context, { id: 'list', name: 'list_mcp_tools', input: {} });
    const invoke = async (context: ToolContext) =>
      tools.execute(context, {
        id: 'invoke',
        name: 'invoke_mcp_tool',
        input: { server_name: 'fixture', tool_name: 'observe', arguments: { text: 'local' } },
      });
    expect(JSON.parse((await list(ctx)).output)).toMatchObject([
      { server_name: 'fixture', tool_name: 'observe' },
    ]);
    const result = await invoke(ctx);
    expect(result.isError).toBe(false);
    expect(result.output).toContain('A:local');
    const other = { ...ctx, sessionId: 'fixture-b', workingDirectory: b, settingsRoot: b };
    expect(JSON.parse((await list(other)).output)).toEqual([]);
    expect((await invoke(other)).isError).toBe(true);
    const blocked = {
      ...ctx,
      permissionPolicy: { ...ctx.permissionPolicy!, toolBlocklist: [alias] },
    };
    expect(JSON.parse((await list(blocked)).output)).toEqual([]);
    expect((await invoke(blocked)).isError).toBe(true);
    expect((await list({ ...ctx, callerRole: 'critic' })).isError).toBe(true);
    expect(
      JSON.parse((await list({ ...ctx, allowedToolNames: new Set(['list_mcp_tools']) })).output),
    ).toEqual([]);
    // A newly added exact-name server in B registers its own tools only.
    await addServer(b, { name: 'fixture', ...config('B') });
    expect((await invoke(other)).output).toContain('B:local');
    expect((await invoke(ctx)).output).toContain('A:local');
    await removeServer(a, 'fixture');
    expect(JSON.parse((await list(ctx)).output)).toEqual([]);
    expect((await invoke(ctx)).isError).toBe(true);
    expect((await invoke(other)).output).toContain('B:local');
    await removeServer(b, 'fixture');
    expect(JSON.parse((await list(other)).output)).toEqual([]);
  } finally {
    await manager.shutdown();
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
}, 15000);
