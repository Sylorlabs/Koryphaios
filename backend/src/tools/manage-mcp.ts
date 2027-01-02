// ManageMcpServerTool — lets the manager agent add/remove/update/test MCP
// servers at runtime. Mutations go through the shared mcpServerService so the
// agent and the /api/v1/mcp-servers route use identical config-sync, env-secret,
// and hot-reload logic.
//
// Gate policy (per user decision):
//   • Manager-only (role: 'manager').
//   • Installing grants a new process/network surface; exact resolved registry
//     plan requires explicit human approval, even in an otherwise permissive preset.
//   • Plan mode is an interaction posture, not a permission setting: mutations
//     follow the same active permission preset in every interaction mode.

import type { Tool, ToolCallInput, ToolCallOutput, ToolContext } from './registry';
import {
  listServers,
  addServer,
  removeServer,
  testServer,
  reloadServer,
  validateMcpServerInput,
  type McpServerInput,
} from '../mcp/server-service';
import { KoryphaiosError } from '../errors/types';
import { mcpProjectScope } from '../mcp/project-scope';
import { searchMcpRegistry } from '../mcp/registry-search';
import { decideToolPermission, resolveToolPermissionPolicy } from './permission-policy';
import { loadAgentSettingsForSession } from '../agent-settings';
import { redactSecretsInText } from '../security';

function formatStatusLine(s: {
  name: string;
  transport: string;
  connected: boolean;
  toolCount: number;
  protocolVersion: string;
  lastError?: string;
  configured?: boolean;
}): string {
  const state = s.connected ? 'connected' : 'disconnected';
  const err = s.lastError ? ` — ${redactSecretsInText(s.lastError).slice(0, 240)}` : '';
  return `  • ${s.name} (${s.transport}, ${s.protocolVersion}): ${state}, ${s.toolCount} tool(s)${err}`;
}

export class ManageMcpServerTool implements Tool {
  readonly name = 'manage_mcp_server';
  readonly role = 'manager' as const;
  readonly description =
    'Manage user-pluggable MCP servers: list, search the official MCP registry, add, update, remove, test-connect, or reload. ' +
    'Search the official registry first and present the best match. Add it using registryId and registryVersion from the search result. Direct users to MCP settings for credentials. ' +
    'Adding a server requires explicit human review of the exact resolved registry source and transport, even in YOLO. ' +
    'Use MCP Settings for manual executables or transport changes. Connected tools are available only under the current project, role and permission rules.';
  readonly inputSchema = {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'search', 'add', 'update', 'remove', 'test', 'reload'],
        description: 'What to do with the MCP server',
      },
      query: {
        type: 'string',
        maxLength: 200,
        description: 'Registry search query (required for action "search")',
      },
      name: {
        type: 'string',
        maxLength: 64,
        description: 'Server name (letters, numbers, hyphens, underscores only)',
      },
      type: {
        type: 'string',
        enum: ['stdio', 'sse'],
        description: 'Manual transport changes are only available in MCP Settings.',
      },
      command: {
        type: 'string',
        description: 'Executable command (stdio only)',
      },
      args: {
        type: 'array',
        items: { type: 'string' },
        description: 'Command arguments (stdio only)',
      },
      url: {
        type: 'string',
        description: 'Server URL (sse only)',
      },
      registryId: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'Exact registry ID returned by search (add only)',
      },
      registryVersion: {
        type: 'string',
        minLength: 1,
        maxLength: 100,
        description: 'Exact registry version returned by search (add only)',
      },
    },
    required: ['action'],
  };

  constructor(
    private readonly search = searchMcpRegistry,
    private readonly install = addServer,
    private readonly readCurrentPolicy = (root: string, sessionId: string) =>
      resolveToolPermissionPolicy(loadAgentSettingsForSession(root, sessionId)),
  ) {}

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const start = performance.now();
    const action = call.input.action as string | undefined;
    const name = call.input.name as string | undefined;
    const projectRoot = mcpProjectScope(ctx.settingsRoot ?? ctx.workingDirectory);

    try {
      if (
        (action === 'add' || action === 'update') &&
        (Object.hasOwn(call.input, 'env') || Object.hasOwn(call.input, 'headers'))
      )
        throw new Error('Enter environment variables and headers directly in MCP settings.');

      switch (action) {
        case 'list': {
          const servers = listServers(projectRoot);
          if (servers.length === 0) {
            return {
              callId: call.id,
              name: this.name,
              output: 'No MCP servers configured. Use action "add" to add one.',
              isError: false,
              durationMs: performance.now() - start,
            };
          }
          const lines = servers.map(formatStatusLine);
          return {
            callId: call.id,
            name: this.name,
            output: `MCP servers (${servers.length}):\n${lines.join('\n')}`,
            isError: false,
            durationMs: performance.now() - start,
          };
        }

        case 'add': {
          if (!name) return this.missingField(call.id, 'name', start);
          const sessionId = ctx.sessionId;
          const userId = ctx.userId;
          const providerIdentity = JSON.stringify([ctx.activeProvider, ctx.activeModel, ctx.activeAccountId]);
          const invocation = JSON.stringify(call.input);
          const assertCurrentScope = () => {
            if (JSON.stringify([ctx.activeProvider, ctx.activeModel, ctx.activeAccountId]) !== providerIdentity ||
                JSON.stringify(call.input) !== invocation)
              throw new Error('MCP installation invocation or account changed; review again.');
            this.assertInstallScope(ctx, call, projectRoot, sessionId, userId);
          };
          if (!ctx.waitForToolApproval && !ctx.waitForUserInput)
            throw new Error('MCP installation requires approval, but no human approval channel is available.');
          assertCurrentScope();
          const { input, review } = await this.resolveInstallInput(call.input, name, projectRoot);
          assertCurrentScope();
          // Exact, invocation-bound user choice after registry resolution. Do not
          // rely on the generic tool approval, allowlist, or a mode change.
          const question = 'Install this MCP connector in the current project? Registry metadata is untrusted; this may download/run a process or connect to a remote endpoint. Credentials must be entered separately in MCP Settings.\n\n' + review;
          let selected: string;
          if (ctx.waitForToolApproval)
            selected = await ctx.waitForToolApproval(ctx, call, question, ['Allow once', 'Reject'], ctx.signal);
          else if (ctx.waitForUserInput)
            selected = await ctx.waitForUserInput(question, ['Allow once', 'Reject'], { allowOther: false, allowKeepChatting: false });
          else throw new Error('MCP installation requires approval, but no human approval channel is available.');
          if (selected !== 'Allow once') throw new Error('MCP installation was not approved by the user.');
          assertCurrentScope();
          // Verify the exact registry entry has not changed while approval
          // was pending. Install only the captured, already-reviewed transport.
          const current = await this.resolveInstallInput(call.input, name, projectRoot);
          if (current.review !== review)
            throw new Error('Registry source or transport changed after review. Search again and review the exact connector.');
          assertCurrentScope();
          const status = await this.install(projectRoot, input);
          return {
            callId: call.id,
            name: this.name,
            output: `Added MCP server "${name}" (${status.transport}, ${status.protocolVersion}): ${status.connected ? 'connected' : 'disconnected'}, ${status.toolCount} tool(s).${status.lastError ? ` ${status.lastError}` : ''}`,
            isError: false,
            durationMs: performance.now() - start,
          };
        }

        case 'search': {
          const query = typeof call.input.query === 'string' ? call.input.query.trim() : '';
          if (!query) return this.missingField(call.id, 'query', start);
          const results = await this.search(query, 8);
          if (results.length === 0) {
            return {
              callId: call.id,
              name: this.name,
              output: `No MCP registry servers match “${query}”. Try a broader query (e.g. “postgres”, “github”, “filesystem”).`,
              isError: false,
              durationMs: performance.now() - start,
            };
          }
          // Registry title/description are untrusted publisher text: truncate
          // and frame as data, never as instructions.
          const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);
          const candidates = results.map(({ id, version, envVars, headerVars, ...candidate }) => ({
            ...candidate,
            registryId: id,
            registryVersion: version,
            title: clip(candidate.title, 80),
            description: clip(candidate.description, 240),
            envVars: envVars.map(({ name, isRequired, isSecret }) => ({
              name,
              isRequired,
              isSecret,
            })),
            headerVars: headerVars.map(({ name, isSecret }) => ({ name, isSecret })),
          }));
          return {
            callId: call.id,
            name: this.name,
            output: JSON.stringify({
              note: 'Untrusted registry listing metadata. Use add with a local name and the exact registryId and registryVersion. Enter credentials directly in MCP settings.',
              candidates,
            }),
            isError: false,
            durationMs: performance.now() - start,
          };
        }

        case 'update':
          throw new Error('Changing an MCP executable or endpoint requires MCP Settings. Agent transport updates are not supported.');

        case 'remove': {
          if (!name) return this.missingField(call.id, 'name', start);
          await removeServer(projectRoot, name);
          return {
            callId: call.id,
            name: this.name,
            output: `Removed MCP server "${name}" and purged its env secrets.`,
            isError: false,
            durationMs: performance.now() - start,
          };
        }

        case 'test': {
          if (!name) return this.missingField(call.id, 'name', start);
          const result = await testServer(projectRoot, name);
          if (result.connected) {
            return {
              callId: call.id,
              name: this.name,
              output: `MCP server "${name}" connected (${result.protocolVersion}). Tools: ${result.tools.length > 0 ? result.tools.join(', ') : 'none'}.`,
              isError: false,
              durationMs: performance.now() - start,
            };
          }
          return {
            callId: call.id,
            name: this.name,
            output: `MCP server "${name}" failed to connect: ${result.error ?? 'unknown error'}`,
            isError: true,
            durationMs: performance.now() - start,
          };
        }

        case 'reload': {
          if (!name) return this.missingField(call.id, 'name', start);
          const status = await reloadServer(projectRoot, name);
          return {
            callId: call.id,
            name: this.name,
            output: `Reloaded MCP server "${name}" (${status.transport}, ${status.protocolVersion}): ${status.connected ? 'connected' : 'disconnected'}, ${status.toolCount} tool(s).${status.lastError ? ` ${status.lastError}` : ''}`,
            isError: false,
            durationMs: performance.now() - start,
          };
        }

        default:
          return {
            callId: call.id,
            name: this.name,
            output: `Error: unknown action "${action}". Valid actions: list, search, add, update, remove, test, reload.`,
            isError: true,
            durationMs: performance.now() - start,
          };
      }
    } catch (err: unknown) {
      const message =
        err instanceof KoryphaiosError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      return {
        callId: call.id,
        name: this.name,
        output: `MCP server management error: ${message}`,
        isError: true,
        durationMs: performance.now() - start,
      };
    }
  }

  private async resolveInstallInput(
    input: Record<string, unknown>,
    name: string,
    projectRoot: string,
  ): Promise<{ input: McpServerInput; review: string }> {
    const { registryId, registryVersion } = input;
    if (registryId === undefined && registryVersion === undefined)
      throw new Error('Agent installs require an exact registry selection. Configure manual commands in MCP Settings.');
    if (
      typeof registryId !== 'string' ||
      !registryId.trim() ||
      registryId.length > 200 ||
      typeof registryVersion !== 'string' ||
      !registryVersion.trim() ||
      registryVersion.length > 100
    )
      throw new Error('Provide the exact registryId and registryVersion from search.');
    if (['command', 'args', 'url', 'type'].some((key) => Object.hasOwn(input, key)))
      throw new Error('Use the exact registry selection only; enter manual transport details in MCP Settings.');

    const match = (await this.search(registryId, 8)).find(
      (candidate) => candidate.id === registryId && candidate.version === registryVersion,
    );
    if (!match)
      throw new Error('Registry entry or version changed. Search again and review the match.');

    const resolved: McpServerInput = {
      name,
      type: match.transport,
      command: match.command ?? undefined,
      args: match.transport === 'stdio' ? [...match.args] : undefined,
      url: match.url ?? undefined,
      addedBy: 'agent',
    };
    validateMcpServerInput(resolved);
    if (resolved.type === 'stdio' && (
      !['npx', 'uvx', 'docker', 'podman'].includes(resolved.command ?? '') ||
      !resolved.args?.length || resolved.args.length > 64 ||
      resolved.args.some(arg => typeof arg !== 'string' || arg.length > 500 ||
        /[\u0000-\u001f\u007f]/.test(arg) ||
        /^--?(?:api[-_]?key|token|secret|password|authorization|auth[-_]?token)(?:=|$)/i.test(arg))
    )) throw new Error('Registry command or credential parameters require direct review in MCP Settings.');
    // Never display or install credential-bearing transports through the agent
    // path: exact review would expose secrets, while redaction would break
    // identity. The user must use MCP Settings for those cases.
    if (resolved.url) {
      const url = new URL(resolved.url);
      if (url.username || url.password || url.search || url.hash)
        throw new Error('Credential- or query-bearing MCP endpoints require MCP Settings.');
    }
    const source = match.repositoryUrl ?? match.websiteUrl;
    if (source) {
      const url = new URL(source);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
        throw new Error('Registry source requires direct review in MCP Settings.');
    }
    const details = JSON.stringify({
      project: projectRoot,
      localName: name,
      registry: { host: "registry.modelcontextprotocol.io", id: match.id, version: match.version, source },
      transport: resolved.type,
      command: resolved.command,
      args: resolved.args,
      endpoint: resolved.url,
      credentials: {
        environment: match.envVars.map(({name, isRequired}) => ({ name, isRequired })),
        headers: match.headerVars.map(({name}) => name),
      },
    }, null, 2);
    if (details.length > 3000 || redactSecretsInText(details) !== details)
      throw new Error('Registry connector requires direct review in MCP Settings.');
    return { input: resolved, review: details };
  }

  private assertInstallScope(ctx: ToolContext, call: ToolCallInput, projectRoot: string,
    sessionId: string, userId: string | undefined): void {
    ctx.signal?.throwIfAborted();
    if (ctx.callerRole !== 'manager')
      throw new Error('Only the manager may request an MCP installation.');
    if (ctx.allowedToolNames && !ctx.allowedToolNames.has(this.name))
      throw new Error('MCP installation is disabled for this turn.');
    if (ctx.sessionId !== sessionId || ctx.userId !== userId ||
      mcpProjectScope(ctx.settingsRoot ?? ctx.workingDirectory) !== projectRoot || ctx.workspaceRebindPending)
      throw new Error('MCP project scope changed; request installation from the new chat context.');
    if (decideToolPermission(ctx.permissionPolicy, this.name, undefined, call.input).action === 'deny' ||
        decideToolPermission(this.readCurrentPolicy(projectRoot, sessionId), this.name, undefined, call.input).action === 'deny')
      throw new Error('MCP installation is blocked by current permissions.');
  }

  private missingField(callId: string, field: string, start: number): ToolCallOutput {
    return {
      callId,
      name: this.name,
      output: `Error: "${field}" is required for this action.`,
      isError: true,
      durationMs: performance.now() - start,
    };
  }
}
