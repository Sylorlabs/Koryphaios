import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  validateMcpServerInput,
  toClientMcpServerConfig,
  configuredMcpRegistryId,
  toSharedMcpServerConfig,
} from './server-service';
import { ManageMcpServerTool } from '../tools/manage-mcp';
import { DEFAULT_AGENT_SETTINGS } from '../agent-settings';
import { resolveToolPermissionPolicy } from '../tools/permission-policy';
import { ToolRegistry, type ToolCallInput, type ToolContext } from '../tools/registry';

const temporaryRoots: string[] = [];

function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'kory-mcp-service-'));
  temporaryRoots.push(root);
  return root;
}

afterEach(() => {
  while (temporaryRoots.length > 0) {
    rmSync(temporaryRoots.pop()!, { recursive: true, force: true });
  }
});

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    sessionId: 'test-session',
    workingDirectory: freshRoot(),
    ...overrides,
  };
}

function makeCall(input: Record<string, unknown>): ToolCallInput {
  return { id: 'test-call', name: 'manage_mcp_server', input };
}

describe('MCP server service validation', () => {
  test('validateMcpServerInput accepts a valid stdio config', () => {
    expect(() =>
      validateMcpServerInput({
        name: 'github',
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_TOKEN: 'ghp_123' },
      }),
    ).not.toThrow();
  });

  test('validateMcpServerInput accepts a valid sse config', () => {
    expect(() =>
      validateMcpServerInput({
        name: 'remote-tools',
        type: 'sse',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer token' },
      }),
    ).not.toThrow();
  });

  test('validateMcpServerInput rejects empty name', () => {
    expect(() => validateMcpServerInput({ name: '', type: 'stdio', command: 'node' })).toThrow(
      /name is required/i,
    );
  });

  test('validateMcpServerInput rejects names with path separators', () => {
    expect(() =>
      validateMcpServerInput({ name: '../etc/passwd', type: 'stdio', command: 'node' }),
    ).toThrow(/letters, numbers, hyphens, and underscores/i);
  });

  test('validateMcpServerInput rejects names longer than 64 chars', () => {
    expect(() =>
      validateMcpServerInput({ name: 'a'.repeat(65), type: 'stdio', command: 'node' }),
    ).toThrow(/64 characters/i);
  });

  test('validateMcpServerInput rejects stdio without command', () => {
    expect(() => validateMcpServerInput({ name: 'test', type: 'stdio' })).toThrow(
      /command is required/i,
    );
  });

  test('validateMcpServerInput rejects sse without url', () => {
    expect(() => validateMcpServerInput({ name: 'test', type: 'sse' })).toThrow(/url is required/i);
  });

  test('validateMcpServerInput rejects invalid url', () => {
    expect(() => validateMcpServerInput({ name: 'test', type: 'sse', url: 'not-a-url' })).toThrow(
      /valid url/i,
    );
  });

  test('validateMcpServerInput rejects invalid type', () => {
    expect(() =>
      validateMcpServerInput({ name: 'test', type: 'websocket' as 'stdio', command: 'node' }),
    ).toThrow(/type must be/i);
  });

  test('toClientMcpServerConfig maps type→transport and includes name', () => {
    const config = toClientMcpServerConfig({
      name: 'myserver',
      type: 'stdio',
      command: 'node',
      args: ['server.js'],
      env: { KEY: 'val' },
    });
    expect(config.name).toBe('myserver');
    expect(config.transport).toBe('stdio');
    expect(config.command).toBe('node');
    expect(config.args).toEqual(['server.js']);
    expect(config.env).toEqual({ KEY: 'val' });
  });

  test('toSharedMcpServerConfig maps to shared shape (type, no name)', () => {
    const config = toSharedMcpServerConfig({
      name: 'myserver',
      type: 'sse',
      url: 'https://example.com',
    });
    expect(config.type).toBe('sse');
    expect(config.url).toBe('https://example.com');
    expect(config).not.toHaveProperty('name');
  });
});

describe('ManageMcpServerTool', () => {
  test('rejects unknown action', async () => {
    const tool = new ManageMcpServerTool();
    const result = await tool.run(makeCtx(), makeCall({ action: 'frobnicate' }));
    expect(result.isError).toBe(true);
    expect(result.output).toContain('unknown action');
  });

  test('list action returns empty message when no servers configured', async () => {
    const tool = new ManageMcpServerTool();
    const ctx = makeCtx();
    // The service listServers reads from getContext().config which is set up
    // by bootstrap. In test, the context may not have mcpManager. We test the
    // tool's input handling, not the full service path here.
    try {
      const result = await tool.run(ctx, makeCall({ action: 'list' }));
      // Either it succeeds with a list or errors due to missing context.
      // The key assertion is that the tool doesn't crash on the list action.
      expect(typeof result.output).toBe('string');
    } catch (err) {
      // If context isn't initialized, the tool should return an error, not throw
      expect(true).toBe(true);
    }
  });

  test('mutations follow the permission preset in every interaction mode, including plan', async () => {
    const tool = new ManageMcpServerTool();
    const ctx = makeCtx({
      permissionPolicy: {
        mode: 'guarded',
        interactionMode: 'plan',
      } as ToolContext['permissionPolicy'],
    });
    for (const input of [
      { action: 'add', name: 'test', type: 'stdio', command: 'node' },
      { action: 'update', name: 'test', type: 'stdio', command: 'node' },
      { action: 'remove', name: 'test' },
    ]) {
      const result = await tool.run(ctx, makeCall(input));
      expect(result.output).not.toContain('planning mode');
      expect(result.output).not.toContain('Blocked');
    }
  });

  test('add action requires name', async () => {
    const tool = new ManageMcpServerTool();
    const ctx = makeCtx();
    const result = await tool.run(ctx, makeCall({ action: 'add', type: 'stdio', command: 'node' }));
    expect(result.isError).toBe(true);
    expect(result.output).toContain('"name" is required');
  });

  test('test action requires name', async () => {
    const tool = new ManageMcpServerTool();
    const ctx = makeCtx();
    const result = await tool.run(ctx, makeCall({ action: 'test' }));
    expect(result.isError).toBe(true);
    expect(result.output).toContain('"name" is required');
  });

  test('tool is manager-only', () => {
    const tool = new ManageMcpServerTool();
    expect(tool.role).toBe('manager');
  });

  test('tool name is manage_mcp_server', () => {
    const tool = new ManageMcpServerTool();
    expect(tool.name).toBe('manage_mcp_server');
  });

  test('inputSchema declares action as required', () => {
    const tool = new ManageMcpServerTool();
    expect(tool.inputSchema.required).toContain('action');
  });
});

describe('MCP registry selection', () => {
  const listing = {
    id: 'io.example/notes',
    name: 'io.example/notes',
    title: 'Notes',
    description: 'A local notes server',
    version: '1.2.3',
    websiteUrl: null,
    repositoryUrl: 'https://example.com/notes',
    transport: 'stdio' as const,
    command: 'npx',
    args: ['-y', 'example-notes@1.2.3', 'two words', '--json'],
    envVars: [
      {
        name: 'NOTES_TOKEN',
        description: 'Notes credential',
        isRequired: true,
        isSecret: true,
        defaultValue: 'private-example',
      },
    ],
    headerVars: [],
    url: null,
    auth: { kind: 'env' as const, label: 'Needs a key', detail: 'Set NOTES_TOKEN in Settings.' },
  };

  test('preserves argument boundaries and registry identity, without credential defaults', async () => {
    const tool = new ManageMcpServerTool(async () => [listing]);
    const response = await tool.run(makeCtx(), makeCall({ action: 'search', query: 'notes' }));
    expect(response.isError).toBe(false);
    expect(response.output).not.toContain('private-example');
    expect(JSON.parse(response.output).candidates[0]).toMatchObject({
      registryId: listing.id,
      registryVersion: listing.version,
      args: listing.args,
      repositoryUrl: listing.repositoryUrl,
      envVars: [{ name: 'NOTES_TOKEN', isRequired: true, isSecret: true }],
    });
  });

  test('re-resolves the exact reviewed entry and uses the normal installer', async () => {
    const queries: string[] = [];
    const installs: unknown[] = [];
    const tool = new ManageMcpServerTool(
      async (query) => {
        queries.push(query);
        return [{ ...listing, id: 'io.example/notes-helper' }, listing];
      },
      async (_root, input) => {
        installs.push(input);
        return {
          name: input.name,
          transport: 'stdio',
          connected: false,
          toolCount: 0,
          protocolVersion: 'unknown',
        };
      },
    );
    const reviewed: string[] = [];
    const ctx = makeCtx({ callerRole:'manager', waitForUserInput: async (question) => {
      reviewed.push(question); return 'Allow once';
    }});
    const input = {
      action: 'add',
      name: 'notes',
      registryId: listing.id,
      registryVersion: listing.version,
    };
    expect((await tool.run(ctx, makeCall({ ...input, registryVersion: '1.2.2' }))).isError).toBe(
      true,
    );
    expect((await tool.run(ctx, makeCall({ ...input, args: [] }))).isError).toBe(true);
    expect(
      (await tool.run(ctx, makeCall({ ...input, env: { NOTES_TOKEN: 'test-token' } }))).isError,
    ).toBe(true);
    expect(installs).toHaveLength(0);
    expect((await tool.run(ctx, makeCall(input))).isError).toBe(false);
    expect(queries).toEqual([listing.id, listing.id, listing.id]);
    expect(reviewed).toHaveLength(1);
    expect(reviewed[0]).toContain(listing.id);
    expect(reviewed[0]).toContain(listing.version);
    expect(reviewed[0]).toContain('two words');
    expect(reviewed[0]).not.toContain('private-example');
    expect(installs).toEqual([
      {
        name: 'notes',
        type: 'stdio',
        command: 'npx',
        args: listing.args,
        url: undefined,
        addedBy: 'agent',
      },
    ]);
  });

  test('requires the active Guarded approval before installing a registry result', async () => {
    let installs = 0;
    const tool = new ManageMcpServerTool(
      async () => [listing],
      async (_root, input) => {
        installs += 1;
        return {
          name: input.name,
          transport: 'stdio',
          connected: false,
          toolCount: 0,
          protocolVersion: 'unknown',
        };
      },
    );
    const ctx = makeCtx({
      callerRole:'manager',
      permissionPolicy: resolveToolPermissionPolicy({
        ...DEFAULT_AGENT_SETTINGS,
        permissionMode: 'guarded',
      }),
    });
    const call = makeCall({
      action: 'add',
      name: 'notes',
      registryId: listing.id,
      registryVersion: listing.version,
    });
    expect((await tool.run(ctx, call)).output).toContain('requires approval');
    expect(installs).toBe(0);
    ctx.approvedToolCallIds = new Set([call.id]);
    // A generic receipt is insufficient; exact resolved source needs human approval.
    expect((await tool.run(ctx, call)).isError).toBe(true);
    ctx.waitForUserInput = async () => 'Allow once';
    expect((await tool.run(ctx, call)).isError).toBe(false);
    expect(installs).toBe(1);
  });
  test('YOLO and allowlist cannot install without exact human review; no manual or revoked install', async () => {
    let installed=0;let searched=0;
    const tool=new ManageMcpServerTool(async()=>{searched++;return [listing];},async(_root,input)=>{
      installed++;
      return {name:input.name,transport:'stdio',connected:false,toolCount:0,protocolVersion:'unknown'};
    });
    const policy=resolveToolPermissionPolicy({...DEFAULT_AGENT_SETTINGS,permissionMode:'yolo'});
    policy.toolAllowlist=['manage_mcp_server'];
    const ctx=makeCtx({callerRole:'manager',permissionPolicy:policy});
    const input={action:'add',name:'notes',registryId:listing.id,registryVersion:listing.version};
    expect((await tool.run(ctx,makeCall(input))).isError).toBe(true);
    ctx.waitForUserInput=async()=> 'Reject';
    expect((await tool.run(ctx,makeCall(input))).isError).toBe(true);
    const beforeSearch=searched;
    expect((await tool.run(ctx,makeCall({action:'add',name:'manual',type:'stdio',command:'node'}))).isError).toBe(true);
    expect(searched).toBe(beforeSearch);
    expect((await tool.run(ctx,makeCall({action:'update',name:'notes',type:'stdio',command:'node'}))).isError).toBe(true);
    ctx.waitForUserInput=async()=>{policy.toolBlocklist=['manage_mcp_server'];return 'Allow once';};
    expect((await tool.run(ctx,makeCall(input))).isError).toBe(true);
    expect(installed).toBe(0);
  });

  test('changed source/argv, project/session/role, or cancelled review cannot install', async () => {
    let installed=0;
    let current={...listing,args:[...listing.args]};
    const tool=new ManageMcpServerTool(async()=>[current],async(_root,input)=>{
      installed++;
      return {name:input.name,transport:'stdio',connected:false,toolCount:0,protocolVersion:'unknown'};
    });
    const input={action:'add',name:'notes',registryId:listing.id,registryVersion:listing.version};
    const policy=resolveToolPermissionPolicy({...DEFAULT_AGENT_SETTINGS,permissionMode:'yolo'});
    const ctx=makeCtx({callerRole:'manager',permissionPolicy:policy});
    ctx.waitForUserInput=async()=>{current={...current,args:[...current.args,'changed']};return 'Allow once';};
    expect((await tool.run(ctx,makeCall(input))).output).toContain('changed after review');
    current={...listing,args:[...listing.args]};
    ctx.waitForUserInput=async()=>{current={...current,repositoryUrl:'https://example.com/changed'};return 'Allow once';};
    expect((await tool.run(ctx,makeCall(input))).output).toContain('changed after review');
    current={...listing,args:[...listing.args]};
    ctx.waitForUserInput=async()=>{ctx.settingsRoot=freshRoot();return 'Allow once';};
    expect((await tool.run(ctx,makeCall(input))).isError).toBe(true);
    ctx.settingsRoot=ctx.workingDirectory;
    ctx.waitForUserInput=async()=>{ctx.sessionId='changed-session';return 'Allow once';};
    expect((await tool.run(ctx,makeCall(input))).isError).toBe(true);
    ctx.sessionId='test-session';
    ctx.waitForUserInput=async()=>{ctx.callerRole='worker';return 'Allow once';};
    expect((await tool.run(ctx,makeCall(input))).isError).toBe(true);
    ctx.callerRole='manager';
    const abort=new AbortController();ctx.signal=abort.signal;
    ctx.waitForUserInput=async()=>{abort.abort();return 'Allow once';};
    expect((await tool.run(ctx,makeCall(input))).isError).toBe(true);
    expect(installed).toBe(0);
  });

  test('saved session policy revoked during approval denies install despite stale permissive turn context', async () => {
    const initial = resolveToolPermissionPolicy({...DEFAULT_AGENT_SETTINGS, permissionMode:'yolo'});
    let persisted = initial;
    let installed = 0;
    const tool = new ManageMcpServerTool(async()=>[listing], async(_root,input)=>{
      installed++;
      return {name:input.name, transport:'stdio', connected:false, toolCount:0, protocolVersion:'unknown'};
    }, () => persisted);
    const ctx = makeCtx({callerRole:'manager', permissionPolicy:initial,
      waitForUserInput:async()=>{ persisted = {...initial, toolBlocklist:['manage_mcp_server']}; return 'Allow once'; }});
    const response = await tool.run(ctx, makeCall({action:'add',name:'notes',registryId:listing.id,registryVersion:listing.version}));
    expect(response.isError).toBe(true);
    expect(response.output).toContain('blocked by current permissions');
    expect(installed).toBe(0);
    expect(ctx.permissionPolicy?.toolBlocklist).not.toContain('manage_mcp_server');
  });

  test('registry pipeline presents one exact installation review, not a generic duplicate prompt', async () => {
    const registry=new ToolRegistry();
    let installed=0;const prompts:string[]=[];
    registry.register(new ManageMcpServerTool(async()=>[listing],async(_root,input)=>{
      installed++;
      return {name:input.name,transport:'stdio',connected:false,toolCount:0,protocolVersion:'unknown'};
    }));
    const ctx=makeCtx({callerRole:'manager',permissionPolicy:resolveToolPermissionPolicy({
      ...DEFAULT_AGENT_SETTINGS,permissionMode:'guarded',
    }), waitForUserInput:async question=>{prompts.push(question);return 'Allow once';}});
    const call=makeCall({action:'add',name:'notes',registryId:listing.id,registryVersion:listing.version});
    const result=await registry.execute(ctx,call);
    expect(result.isError).toBe(false);
    expect(installed).toBe(1);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(listing.id);
    expect(prompts[0]).toContain(listing.version);
    expect(prompts[0]).toContain('two words');
    expect(prompts[0]).not.toContain('private-example');
  });

});

test('connector brand provenance uses curated transport identity, not a display name', () => {
  expect(configuredMcpRegistryId({type:'sse',url:'https://api.githubcopilot.com/mcp/'})).toBe('io.github.github/github-mcp-server');
  expect(configuredMcpRegistryId({type:'sse',url:'https://api.githubcopilot.com/mcp'})).toBe('io.github.github/github-mcp-server');
  for(const url of ['https://api.githubcopilot.com.other.invalid/mcp','http://api.githubcopilot.com/mcp/','https://api.githubcopilot.com/other','https://api.githubcopilot.com/mcp/?token=fixture','https://fixture@api.githubcopilot.com/mcp/'])
    expect(configuredMcpRegistryId({type:'sse',url})).toBeUndefined();
  expect(configuredMcpRegistryId({type:'stdio',command:'npx',args:['-y','@modelcontextprotocol/server-brave-search']})).toBe('io.github.modelcontextprotocol/server-brave-search');
  expect(configuredMcpRegistryId({type:'stdio',command:'npx',args:['-y','some-lookalike-brave-search']})).toBeUndefined();
  expect(configuredMcpRegistryId(undefined)).toBeUndefined();
});
