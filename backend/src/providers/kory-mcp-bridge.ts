#!/usr/bin/env node
// Koryphaios control-plane MCP bridge server.
//
// A stdio MCP server that exposes ALL Koryphaios tools as `kory__<tool>` MCP
// tools. When a native CLI (devin, claude, codex, cursor, antigravity,
// grok, opencode) is configured to use this server, the CLI calls `kory__read_file`,
// `kory__edit_file`, `kory__bash`, `kory__create_note`, `kory__delegate_to_worker`,
// etc. instead of its own native tools. Every call is proxied to the Koryphaios
// backend HTTP API (`POST /api/v1/mcp-bridge/execute`), which runs it through
// Kory's ToolRegistry → permission check → sandbox policy → execution.
//
// Koryphaios stays the single owner of tool execution, permissions, and
// orchestration. The CLI becomes a pluggable harness that only does LLM
// inference + emits tool calls.
//
// Usage:
//   node kory-mcp-bridge.js --session-id <sid> [--role manager|worker|critic]
//                           [--working-dir <dir>] [--backend-url <url>]
//
// The CLI spawns this as a subprocess (stdio MCP). Session ID correlates tool
// calls back to the Kory session that owns the turn.

import { writeFileSync, writeSync } from 'node:fs';
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import {
  proposeNoteRelationshipSchema,
  reviewNoteRelationshipSchema,
} from '../tools/note-relationship-schema';
import { validatedToolImages, type ToolImage } from '../tools/tool-images';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { laneWrap } from '../runtime/lanes';
import { roleIncludesTool } from '../tools/tool-roles';
import {
  connectProviderInput,
  desktopUiInput,
  inputSchema as desktopInputSchema,
} from '../desktop-customization';
import { SETTINGS_DESCRIPTION, SETTINGS_INPUT_SCHEMA } from '../tools/manage-settings-schema';
import { ASK_USER_DESCRIPTION, ASK_USER_INPUT_SCHEMA } from '../tools/ask-user-schema';
import { MCP_DISCOVERY_SCHEMA, MCP_INVOCATION_SCHEMA } from '../tools/external-mcp-schemas';
import { CAPABILITY_DESCRIPTION, CAPABILITY_INPUT_SCHEMA } from '../tools/capability-awareness-schema';
import { readBridgeGrantScopeFromFile, signedBridgeHeadersFromFile } from './bridge-grant';
import {
  BRIDGE_CATALOG_TIMEOUT_MS,
  BRIDGE_EXECUTE_TIMEOUT_MS,
  KORY_TOOL_ERROR_MARKER,
} from './freebuff-bridge-timeouts';

export { BRIDGE_CATALOG_TIMEOUT_MS, BRIDGE_EXECUTE_TIMEOUT_MS };

const bridgeProcessAbort = new AbortController();

function relayHeaders(): Record<string, string> {
  const token = process.env.KORY_BRIDGE_RELAY_TOKEN;
  return token ? { 'x-kory-bridge-relay': token } : {};
}

// ─── CLI arg parsing ───────────────────────────────────────────────────────

export function parseArgs(argv: string[]): {
  backendUrl: string;
  backendId: string;
  authFile: string;
} {
  const args: Record<string, string> = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : '';
      args[key] = val;
    }
  }
  return {
    backendUrl:
      args['backend-url'] ||
      args.backendUrl ||
      process.env.KORY_BACKEND_URL ||
      'http://127.0.0.1:3001',
    backendId: args['backend-id'] || args.backendId || process.env.KORY_BACKEND_ID || 'local',
    authFile: args['auth-file'] || args.authFile || process.env.KORY_BRIDGE_AUTH_FILE || '',
  };
}

import { NOTE_WORKSPACE_TOOL_DEFINITIONS } from '@koryphaios/shared';

// ─── Kory tool catalog ────────────────────────────────────────────────────
// The name/role capability index for Koryphaios tools exposed to CLI harnesses.
// Every entry must map to backend/src/tools/. Runtime ListTools descriptions and
// schemas come from the authenticated /api/v1/mcp-bridge/catalog ToolRegistry
// endpoint, while /execute dispatches through that same registry.

export interface KoryToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  role: 'manager' | 'worker' | 'critic' | 'any';
}

export const KORY_TOOLS: KoryToolDef[] = [
  {
    name: 'kory__manage_review_agents',
    role: 'critic',
    description: 'Manage specialists owned by this Critic review.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'message', 'cancel'] },
        agentId: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['action'],
    },
  },
  ...NOTE_WORKSPACE_TOOL_DEFINITIONS.map((tool): KoryToolDef => ({
    name: `kory__${tool.name}`,
    description: tool.description,
    inputSchema: { type: 'object' },
    role: tool.category === 'read' ? 'any' : 'worker',
  })),
  // Runtime schemas/descriptions are fetched from the authoritative registry.
  ...[
    'status',
    'list_apps',
    'list_elements',
    'observe',
    'click',
    'double_click',
    'move',
    'drag',
    'type',
    'key',
    'scroll',
    'wait',
    'focus',
    'place_window',
    'sequence',
  ].map((action) => {
    const targeted = !['status', 'list_apps'].includes(action);
    const properties: Record<string, unknown> = targeted
      ? {
          appId: { type: 'string', minLength: 1, maxLength: 1024 },
          windowId: { type: 'string', minLength: 1, maxLength: 256 },
        }
      : {};
    const required = targeted ? ['appId', 'windowId'] : [];
    const extras: Record<string, Record<string, unknown>> = {
      click: {
        x: { type: 'integer', minimum: 0, maximum: 100000 },
        y: { type: 'integer', minimum: 0, maximum: 100000 },
      },
      type: { text: { type: 'string', minLength: 1, maxLength: 10000 } },
      double_click: {
        x: { type: 'integer', minimum: 0, maximum: 100000 },
        y: { type: 'integer', minimum: 0, maximum: 100000 },
      },
      move: {
        x: { type: 'integer', minimum: 0, maximum: 100000 },
        y: { type: 'integer', minimum: 0, maximum: 100000 },
      },
      drag: { path: { type: 'array', minItems: 2, maxItems: 100 } },
      key: { key: { type: 'string', minLength: 1, maxLength: 80 } },
      scroll: { delta: { type: 'integer', minimum: -100, maximum: 100 } },
      wait: { ms: { type: 'integer', minimum: 0, maximum: 10000 } },
      place_window: { hidden: { type: 'boolean' } },
      sequence: {
        steps: { type: 'array', minItems: 1, maxItems: 64 },
        observationId: { type: 'string', minLength: 1, maxLength: 128 },
        background: { type: 'boolean' },
      },
    };
    Object.assign(properties, extras[action] ?? {});
    required.push(...Object.keys(extras[action] ?? {}));
    return {
      name: `kory__computer_${action}`,
      description: `Permissioned computer ${action}; native support varies. Separate tier, role and app grants required; explicit role settings decide whether it asks or runs.`,
      inputSchema: { type: 'object', properties, required, additionalProperties: false },
      // Role authorization is enforced by the dedicated computer policy and
      // editable role matrix, not a static tool-role filter.
      role: 'any' as const,
    };
  }),
  // ── Filesystem tools ──
  {
    name: 'kory__read_file',
    description: 'Read a file from the working directory.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        startLine: { type: 'number' },
        endLine: { type: 'number' },
        start_line: { type: 'number' },
        end_line: { type: 'number' },
      },
      required: ['path'],
    },
    role: 'any',
  },
  {
    name: 'kory__write_file',
    description: 'Write content to a file (create or overwrite).',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
    role: 'worker',
  },
  {
    name: 'kory__edit_file',
    description: 'Edit a file by replacing old_str with new_str.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        old_str: { type: 'string' },
        new_str: { type: 'string' },
        old_string: { type: 'string' },
        new_string: { type: 'string' },
      },
      required: ['path'],
    },
    role: 'worker',
  },
  {
    name: 'kory__batch_edit',
    description: 'Apply multiple edits to a single file.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: { old_string: { type: 'string' }, new_string: { type: 'string' } },
          },
        },
      },
      required: ['path', 'edits'],
    },
    role: 'worker',
  },
  {
    name: 'kory__delete_file',
    description: 'Delete a file.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    role: 'worker',
  },
  {
    name: 'kory__move_file',
    description: 'Move or rename a file.',
    inputSchema: {
      type: 'object',
      properties: { from: { type: 'string' }, to: { type: 'string' } },
      required: ['from', 'to'],
    },
    role: 'worker',
  },
  {
    name: 'kory__diff',
    description: 'Show the diff between two files.',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'string' } },
      required: ['a', 'b'],
    },
    role: 'worker',
  },
  {
    name: 'kory__patch',
    description: 'Apply a unified diff patch.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, patch: { type: 'string' } },
      required: ['path', 'patch'],
    },
    role: 'worker',
  },

  // ── Search tools ──
  {
    name: 'kory__grep',
    description: 'Search file contents with ripgrep.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string' },
        glob: { type: 'string' },
      },
      required: ['pattern'],
    },
    role: 'any',
  },
  {
    name: 'kory__glob',
    description: 'Find files by glob pattern.',
    inputSchema: {
      type: 'object',
      properties: { pattern: { type: 'string' }, path: { type: 'string' } },
      required: ['pattern'],
    },
    role: 'any',
  },
  {
    name: 'kory__ls',
    description: 'List directory contents.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    role: 'any',
  },

  // ── Shell ──
  {
    name: 'kory__bash',
    description: 'Execute a shell command (sandboxed by Kory policy).',
    inputSchema: {
      type: 'object',
      properties: { command: { type: 'string' }, timeout: { type: 'number' } },
      required: ['command'],
    },
    role: 'worker',
  },
  {
    name: 'kory__shell_manage',
    description: 'Manage background shell sessions.',
    inputSchema: {
      type: 'object',
      properties: { action: { type: 'string' }, shell_id: { type: 'string' } },
      required: ['action'],
    },
    role: 'manager',
  },

  // ── Web ──
  {
    name: 'kory__web_search',
    description: 'Search the web.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    role: 'worker',
  },
  {
    name: 'kory__web_fetch',
    description: 'Fetch a URL and return its content.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    role: 'worker',
  },

  // ── Notes (Koryphaios knowledge network) ──
  {
    name: 'kory__record_work_note',
    description: 'Record an evidence-backed work result with Koryphaios-owned run provenance.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        summary: { type: 'string' },
        status: {
          type: 'string',
          enum: ['completed', 'partial', 'blocked', 'decision'],
        },
        objective: { type: 'string' },
        decisions: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
        changedFiles: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
        commands: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
        tests: {
          anyOf: [
            {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  outcome: { type: 'string', enum: ['pass', 'fail', 'not-run'] },
                  evidence: { type: 'string' },
                },
                required: ['name', 'outcome'],
              },
            },
            { type: 'array', items: { type: 'string' } },
            { type: 'string' },
          ],
        },
        evidence: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
        risks: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
        followUps: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
        relatedNotes: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
        includeInContext: { type: 'boolean' },
      },
      required: ['title', 'summary', 'status'],
    },
    role: 'worker',
  },
  {
    name: 'kory__create_note',
    description: 'Create a new note in the Koryphaios knowledge graph.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        content: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['title', 'content'],
    },
    role: 'worker',
  },
  {
    name: 'kory__read_note',
    description: 'Read a note by title or ID, including its current revision.',
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string' }, id: { type: 'string' } },
      required: [],
    },
    role: 'any',
  },
  {
    name: 'kory__get_note_properties',
    description:
      'Read bounded typed YAML properties from one project note; malformed frontmatter fails closed.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        noteId: { type: 'string', minLength: 1, maxLength: 512 },
      },
      required: ['noteId'],
    },
    role: 'any',
  },
  {
    name: 'kory__query_note_base',
    description:
      'Query an existing saved project Base by ID or unique name with bounded deterministic pagination. Exactly one of baseId or baseName is required (enforced server-side).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        baseId: { type: 'string', minLength: 1, maxLength: 512 },
        baseName: { type: 'string', minLength: 1, maxLength: 120 },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        offset: { type: 'integer', minimum: 0, maximum: 100000 },
      },
    },
    role: 'any',
  },
  {
    name: 'kory__set_note_property',
    description: 'Set one typed YAML property with a mandatory authoritative note revision.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        noteId: { type: 'string', minLength: 1, maxLength: 512 },
        expectedRevision: { type: 'integer', minimum: 1 },
        key: { type: 'string', minLength: 1, maxLength: 80 },
        type: {
          type: 'string',
          enum: ['text', 'number', 'checkbox', 'date', 'datetime', 'list', 'tags'],
        },
        value: {
          oneOf: [
            { type: 'string', maxLength: 2048 },
            { type: 'number' },
            { type: 'boolean' },
            {
              type: 'array',
              maxItems: 100,
              items: { type: 'string', maxLength: 2048 },
            },
          ],
        },
      },
      required: ['noteId', 'expectedRevision', 'key', 'type', 'value'],
    },
    role: 'worker',
  },
  {
    name: 'kory__update_note',
    description: 'Update an existing note at an authoritative expected revision.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        content: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        expectedRevision: { type: 'integer', minimum: 1 },
      },
      required: ['id', 'expectedRevision'],
    },
    role: 'worker',
  },
  {
    name: 'kory__delete_note',
    description: 'Move a note to recoverable trash.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    role: 'worker',
  },
  {
    name: 'kory__link_notes',
    description: 'Create a wikilink between two notes.',
    inputSchema: {
      type: 'object',
      properties: { from: { type: 'string' }, to: { type: 'string' }, type: { type: 'string' } },
      required: ['from', 'to'],
    },
    role: 'worker',
  },
  {
    name: 'kory__unlink_notes',
    description: 'Remove a wikilink between notes.',
    inputSchema: {
      type: 'object',
      properties: { from: { type: 'string' }, to: { type: 'string' } },
      required: ['from', 'to'],
    },
    role: 'worker',
  },
  {
    name: 'kory__propose_note_relationship',
    description:
      'Propose one revision-bound typed evidence relationship; never accepts it as fact.',
    inputSchema: proposeNoteRelationshipSchema,
    role: 'worker',
  },
  {
    name: 'kory__review_note_relationship',
    description:
      'Accept or reject a proposed relationship. Always requires separate human approval.',
    inputSchema: reviewNoteRelationshipSchema,
    role: 'worker',
  },
  {
    name: 'kory__retrieve_note_context',
    description:
      'Retrieve bounded relevant project-note excerpts with lexical/semantic seeds and explainable graph paths. Read-only; never creates relationships.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 2000 },
        seedIds: {
          type: 'array',
          maxItems: 8,
          items: { type: 'string', minLength: 1, maxLength: 2048 },
        },
        limit: { type: 'integer', minimum: 1, maximum: 12 },
        maxHops: { type: 'integer', minimum: 0, maximum: 2 },
        maxChars: { type: 'integer', minimum: 256, maximum: 16000 },
        excerptChars: { type: 'integer', minimum: 128, maximum: 2000 },
        semantic: { type: 'boolean' },
      },
      required: ['query'],
    },
    role: 'any',
  },
  {
    name: 'kory__recall_notes',
    description: 'Recall notes relevant to a query from the knowledge graph.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'number' } },
      required: ['query'],
    },
    role: 'any',
  },
  {
    name: 'kory__search_notes',
    description: 'Full-text search across all notes.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'number' } },
      required: ['query'],
    },
    role: 'any',
  },
  {
    name: 'kory__list_notes',
    description: 'List notes, optionally filtered by tag.',
    inputSchema: {
      type: 'object',
      properties: { tag: { type: 'string' }, limit: { type: 'number' } },
    },
    role: 'any',
  },
  {
    name: 'kory__get_note_backlinks',
    description: 'Get notes that link to a given note.',
    inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
    role: 'any',
  },
  {
    name: 'kory__get_note_graph_summary',
    description: 'Get a summary of the note graph structure.',
    inputSchema: { type: 'object', properties: {} },
    role: 'any',
  },
  {
    name: 'kory__render_note',
    description: 'Render a note to HTML.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    role: 'any',
  },

  // ── Context management ──
  {
    name: 'kory__fetch_context',
    description:
      'Recall past activity from this session. With no arguments, lists recent actions with archive ids and timestamps. Pass an id to retrieve its bounded, redacted durable preview, or a query to search previews.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        query: { type: 'string' },
      },
    },
    role: 'any',
  },
  {
    name: 'kory__prune_context',
    description:
      'Prune old tool output context. Managers use archive ids; workers and Critics can prune their own context with keepRecent.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' } },
        keepRecent: { type: 'number', minimum: 4, maximum: 100 },
      },
    },
    role: 'any',
  },
  {
    name: 'kory__manage_context',
    description:
      "Report, hide, summarize, restore, re-policy or compact this agent's own tool-output context. Hiding and summarizing change only what the agent reads; the transcript keeps the full output.",
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['report', 'hide', 'summarize', 'restore', 'set_policy', 'compact'],
        },
        ids: { type: 'array', items: { type: 'string' } },
        tool: { type: 'string' },
        mode: { type: 'string', enum: ['full', 'summary', 'hidden'] },
        summary: { type: 'string' },
        summaries: {
          type: 'array',
          items: {
            type: 'object',
            properties: { id: { type: 'string' }, summary: { type: 'string' } },
            required: ['id', 'summary'],
          },
        },
        reason: { type: 'string' },
      },
      required: ['action'],
    },
    role: 'any',
  },

  {
    name: 'kory__schedule_monitor',
    description:
      'Create, list, or cancel a durable recurring monitor in this chat. A monitor wakes this session with a fresh turn on the chosen cadence (default every 5 minutes).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'cancel'] },
        prompt: { type: 'string', maxLength: 8000 },
        intervalMinutes: { type: 'number', exclusiveMinimum: 0 },
        monitorId: { type: 'string' },
      },
      required: ['action'],
    },
    role: 'manager',
  },

  // ── Checkpoints ──
  {
    name: 'kory__ghost_commit',
    description: 'Create a private Time Travel checkpoint of the current working state.',
    inputSchema: {
      type: 'object',
      properties: { label: { type: 'string' } },
      required: ['label'],
    },
    role: 'worker',
  },

  // ── Interaction ──
  {
    name: 'kory__request_critic_review',
    description:
      'Invoke an independent Critic on your answer; it runs when your turn ends. In Critic Auto mode this call is the only way a review happens. Pass model to pick an enabled Critic model, or compareGroupId to have it rank a compare group.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: { type: 'string', minLength: 1, maxLength: 500 },
        compareGroupId: { type: 'string', minLength: 1, maxLength: 64 },
        model: { type: 'string', minLength: 1, maxLength: 200 },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    role: 'manager',
  },
  {
    name: 'kory__rename_session',
    description: 'Rename the current chat with a concise, descriptive title as its topic evolves.',
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
    },
    role: 'manager',
  },
  {
    name: 'kory__set_chat_mode',
    description:
      'Switch this chat between plan and act, or between auto, single and multi agent mode, when the task calls for it. You cannot undo a mode the user chose or change permissions.',
    inputSchema: {
      type: 'object',
      properties: {
        interactionMode: { type: 'string', enum: ['act', 'plan'] },
        agentMode: { type: 'string', enum: ['auto', 'single', 'multi'] },
      },
    },
    role: 'manager',
  },
  {
    name: 'kory__fork_chat',
    description:
      'Fork a chat into a new chat from a finished point of its history (default: the latest finished message). The original chat is not changed. Returns the new chat id.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        messageId: { type: 'string' },
        title: { type: 'string' },
      },
    },
    role: 'manager',
  },
  {
    name: 'kory__ask_user',
    description: ASK_USER_DESCRIPTION,
    inputSchema: ASK_USER_INPUT_SCHEMA,
    role: 'manager',
  },
  {
    name: 'kory__suggest_next_step',
    description:
      'Offer the user their next decision as buttons under your reply, without waiting. Call it just before your final answer whenever the work leaves a choice to the user (apply a fix, pick an approach, continue, commit). A click sends that label back as their next message, unless the option carries an autoReply: then your text is recorded immediately with no new turn, so write it as a complete answer. Use autoReply for acknowledgements and dismissals ("Not now", "Sounds good") where waiting on a turn adds nothing. Put your recommendation first. Use kory__ask_user instead only when you cannot continue without the answer.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', maxLength: 140 },
        options: {
          type: 'array',
          items: {
            oneOf: [
              { type: 'string', maxLength: 40 },
              {
                type: 'object',
                properties: {
                  label: { type: 'string', maxLength: 40 },
                  autoReply: {
                    type: 'string',
                    maxLength: 280,
                    description:
                      'What is recorded when the user clicks, with no model call. Omit for a normal button that starts a turn.',
                  },
                },
                required: ['label'],
              },
            ],
          },
          minItems: 1,
          maxItems: 3,
          description:
            "1-3 short button labels in the user's voice, recommended first. Add autoReply for buttons that should answer instantly.",
        },
      },
      required: ['question', 'options'],
    },
    role: 'manager',
  },
  {
    name: 'kory__ask_manager',
    description: 'Ask the manager agent a question (for worker agents).',
    inputSchema: {
      type: 'object',
      properties: { question: { type: 'string' } },
      required: ['question'],
    },
    role: 'worker',
  },
  {
    name: 'kory__delegate_to_worker',
    description:
      'Delegate a task to a Koryphaios worker agent. Use this instead of native subagents. Set worktree false for read-only research and true for work that edits files; omit it to follow the chat setting. model accepts any connected provider:model. Manager calls default to wait:false and return an agentId at once. Set wait:true to join inside this call. Omit completionNotification for project defaults or set per_agent, count with completionCount, or all_done. A shared completionGroupId scopes reminders. compare.groupId groups attempts under different models for ranking.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string' },
        domain: { type: 'string' },
        model: { type: 'string' },
        worktree: { type: 'boolean' },
        wait: { type: 'boolean' },
        reasoningLevel: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'] },
        completionNotification: { type: 'string', enum: ['per_agent', 'count', 'all_done'] },
        completionCount: { type: 'integer', minimum: 1, maximum: 50 },
        completionGroupId: { type: 'string', minLength: 1, maxLength: 64 },
        compare: {
          type: 'object',
          properties: { groupId: { type: 'string', minLength: 1, maxLength: 64 } },
          required: ['groupId'],
        },
      },
      required: ['task'],
    },
    role: 'any',
  },
  {
    name: 'kory__wait_for_agents',
    description:
      'Join worker agents started with kory__delegate_to_worker wait:false. Select agentIds, a completion group by groupId or all outstanding workers. Wait for count results (default all), or set wait:false to schedule reminders immediately.',
    inputSchema: {
      type: 'object',
      properties: {
        agentIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50 },
        groupId: { type: 'string', minLength: 1, maxLength: 64 },
        count: { type: 'integer', minimum: 1, maximum: 50 },
        wait: { type: 'boolean' },
        timeoutSec: { type: 'number', minimum: 1, maximum: 1800 },
      },
    },
    role: 'manager',
  },
  {
    name: 'kory__manage_agents',
    description:
      'List and control workers spawned in this chat: message, cancel, change controls, or prune context.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'message', 'cancel', 'set_controls', 'prune_context'],
        },
        agentId: { type: 'string' },
        message: { type: 'string' },
        model: { type: 'string' },
        reasoningLevel: { type: 'string' },
        keepRecent: { type: 'number', minimum: 2, maximum: 100 },
      },
      required: ['action'],
    },
    role: 'manager',
  },
  {
    name: 'kory__send_agent_message',
    description:
      'Send an asynchronous message to another agent. You may message the manager or a named sub-agent of any other chat (by project name or exact chat id via toSessionId — use kory__list_sessions to find chat ids) and any agent in your own chat. Messages to other chats may need user approval depending on the permission mode; messaging within your own chat is always allowed. Use request_manager_relay to ask your manager to forward a request.',
    inputSchema: {
      type: 'object',
      properties: {
        toSessionId: { type: 'string' },
        toProject: { type: 'string' },
        toAgent: { type: 'string' },
        subject: { type: 'string' },
        body: { type: 'string' },
        replyToMessageId: { type: 'string' },
      },
      required: ['body'],
    },
    role: 'any',
  },
  {
    name: 'kory__request_manager_relay',
    description:
      'Ask your own manager to forward or adapt a request to another chat. You may also use kory__send_agent_message directly when your sender chat messaging policy allows it.',
    inputSchema: {
      type: 'object',
      properties: {
        toProject: { type: 'string' },
        subject: { type: 'string' },
        body: { type: 'string' },
      },
      required: ['toProject', 'body'],
    },
    role: 'worker',
  },
  {
    name: 'kory__list_agent_messages',
    description: 'Read inter-agent messages and replies for the current session and agent.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    role: 'any',
  },
  {
    name: 'kory__list_sessions',
    description:
      'List open chats (id, title, folder, isolated copy, runtime state, message count, last update). Use a chat id with kory__send_agent_message (toSessionId), kory__read_session (finished transcript) or kory__read_session_events (live work).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        scope: { type: 'string', enum: ['all', 'this_folder'] },
        limit: { type: 'number' },
      },
    },
    role: 'any',
  },
  {
    name: 'kory__read_terminal',
    description:
      "Read recent output from one of this chat's integrated terminals (by terminalId). Read-only; the user approves each read unless they have allowed it.",
    inputSchema: {
      type: 'object',
      properties: {
        terminalId: { type: 'string' },
        lines: { type: 'number' },
      },
      required: ['terminalId'],
    },
    role: 'any',
  },
  {
    name: 'kory__read_session_events',
    description:
      "Follow a chat's work as it streams: reasoning and text deltas, tool calls and results, file edits, worker spawns and status, and turn completion, each with a sequence number. Omit afterSequence for a tail of recent work, then pass the returned nextAfter and epoch back in to continue. waitSec holds the call until new work arrives, so one call can watch a running agent instead of polling.",
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        afterSequence: { type: 'number' },
        epoch: { type: 'number' },
        limit: { type: 'number' },
        waitSec: { type: 'number' },
        include: { type: 'string', enum: ['work', 'all'] },
      },
    },
    role: 'any',
  },
  {
    name: 'kory__read_session',
    description:
      "Read a chat's finished transcript by id, including archived chats. Returns the newest page of the active conversation; page older messages with the 'before' cursor. For work that is still running, use kory__read_session_events.",
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        limit: { type: 'number' },
        before: { type: 'string' },
        includeTools: { type: 'boolean' },
      },
      required: ['sessionId'],
    },
    role: 'any',
  },
  {
    name: 'kory__isolate_chat',
    description:
      "Move this chat out of its project folder into an independent Git copy starting from the folder's last commit, when sibling chats could collide with your edits. The turn ends right after; the host continues the task in the copy. Never isolate for read-only work or when the task needs uncommitted folder changes.",
    inputSchema: {
      type: 'object',
      properties: { reason: { type: 'string' } },
      required: ['reason'],
    },
    role: 'manager',
  },
  {
    name: 'kory__merge_chat_back',
    description:
      'Merge the work this chat did in its own copy back into the project folder, delete the temporary copy, and run there again. Only for chats isolated via kory__isolate_chat. Always call when done so temporary copies do not consume disk space. Requires user approval outside YOLO mode; conflicts abort, keep the chat isolated, and preserve the copy for recovery.',
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string' } },
    },
    role: 'manager',
  },

  {
    name: 'kory__create_chat',
    description:
      'Create a new chat in this project, optionally starting it with a first message (start: true). The new chat is marked as created by you. Requires user approval outside YOLO mode.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        workingDirectory: { type: 'string' },
        model: { type: 'string' },
        initialMessage: { type: 'string' },
        start: { type: 'boolean' },
      },
    },
    role: 'manager',
  },
  {
    name: 'kory__send_to_chat',
    description:
      'Send a message to another chat in this project. An idle chat starts a turn; a busy one defaults to native steer when supported, otherwise queues. Choose queue to leave the active turn alone. Delivered as coming from your agent, not the user. Requires user approval outside YOLO mode. Use kory__wait_for_chat for the reply.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        message: { type: 'string' },
        delivery: { type: 'string', enum: ['steer', 'queue'] },
      },
      required: ['sessionId', 'message'],
    },
    role: 'manager',
  },
  {
    name: 'kory__wait_for_chat',
    description:
      'Wait for a run in another chat in this project to settle, up to timeoutSec (default 300, max 1800). Returns the final state and the last assistant reply. To watch that chat while it still runs, use kory__read_session_events with waitSec instead.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        timeoutSec: { type: 'number', minimum: 1, maximum: 1800 },
      },
      required: ['sessionId'],
    },
    role: 'any',
  },
  {
    name: 'kory__interrupt_chat',
    description:
      "Stop a run in another chat in this project, the same way the user's Stop does. Requires user approval outside YOLO mode. Give a reason; it appears in that chat's transcript.",
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' }, reason: { type: 'string' } },
      required: ['sessionId', 'reason'],
    },
    role: 'manager',
  },
  {
    name: 'kory__search_chats',
    description:
      'Search the chats in this project by title or message text (case-insensitive). Returns chat ids, states and snippets. Read-only.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'number' } },
      required: ['query'],
    },
    role: 'any',
  },
  {
    name: 'kory__archive_chat',
    description:
      'Archive another idle chat in this project. Its history is kept and it can be restored. Requires user approval outside YOLO mode.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: ['sessionId'],
    },
    role: 'manager',
  },

  {
    name: 'kory__list_linked_devices',
    description:
      'List user-authorized linked desktops available to the session manager, with names, OS, and connectivity.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    role: 'manager',
  },
  {
    name: 'kory__control_linked_device',
    description:
      'Route work to a user-authorized desktop through its Kory manager. Use workspace/session IDs discovered on that device, never local paths. Cannot approve remote prompts or change device grants.',
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string' },
        operation: {
          type: 'string',
          enum: [
            'workspaces',
            'folders',
            'sessions',
            'snapshot',
            'create_chat',
            'prompt',
            'cancel',
          ],
        },
        input: {
          type: 'object',
          properties: {
            workspaceId: { type: 'string' },
            sessionId: { type: 'string' },
            title: { type: 'string' },
            content: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
      required: ['deviceId', 'operation'],
      additionalProperties: false,
    },
    role: 'manager',
  },
  {
    name: 'kory__transfer_session',
    description:
      'Move this session onto a linked computer (to_device) so the work continues there, or bring a chat running there back here (to_this_machine). The receiving chat is seeded with the transcript; files do not move with it. Requires approval outside Guarded and YOLO.',
    inputSchema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['to_device', 'to_this_machine'] },
        deviceId: { type: 'string' },
        workspaceId: { type: 'string' },
        sessionId: { type: 'string' },
        instruction: { type: 'string' },
        title: { type: 'string' },
      },
      required: ['direction', 'deviceId'],
      additionalProperties: false,
    },
    role: 'manager',
  },
  // ── Goals ──
  {
    name: 'kory__create_goal',
    description:
      'Create a durable Goal Mode goal only when the user explicitly asks to create, track, or turn work into a goal.',
    inputSchema: {
      type: 'object',
      properties: {
        objective: { type: 'string' },
        scope: { type: 'string', enum: ['workspace', 'project', 'session'] },
        planningDepth: { type: 'string', enum: ['minimal', 'adaptive', 'structured'] },
      },
      required: ['objective'],
    },
    role: 'manager',
  },
  {
    name: 'kory__update_goal',
    description: 'Update a goal (status, checklist evidence, verification).',
    inputSchema: {
      type: 'object',
      properties: {
        goalId: { type: 'string' },
        status: { type: 'string' },
        checklistItemId: { type: 'string' },
        evidence: { type: 'string' },
      },
      required: ['goalId'],
    },
    role: 'manager',
  },

  // ── Checklists ──
  {
    name: 'kory__create_checklist',
    description: 'Create a checklist to track multi-step work.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        items: { type: 'array', items: { type: 'string' } },
        scope: { type: 'string', enum: ['workspace', 'project', 'session'] },
      },
      required: ['title'],
    },
    role: 'any',
  },
  {
    name: 'kory__list_checklists',
    description: 'List checklists visible in this chat with their progress.',
    inputSchema: {
      type: 'object',
      properties: { includeArchived: { type: 'boolean' } },
    },
    role: 'any',
  },
  {
    name: 'kory__read_checklist',
    description: 'Read one checklist and its items.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    role: 'any',
  },
  {
    name: 'kory__add_checklist_item',
    description: 'Append one or more items to a checklist.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        items: { type: 'array', items: { type: 'string' } },
      },
      required: ['id', 'items'],
    },
    role: 'any',
  },
  {
    name: 'kory__check_checklist_item',
    description: 'Mark a checklist item done, skipped, or pending again.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        itemId: { type: 'string' },
        status: { type: 'string', enum: ['pending', 'done', 'skipped'] },
      },
      required: ['id', 'itemId'],
    },
    role: 'any',
  },
  {
    name: 'kory__update_checklist',
    description: "Replace a checklist's title or its whole item plan.",
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        items: { type: 'array', items: { type: 'object' } },
        archive: { type: 'boolean' },
      },
      required: ['id'],
    },
    role: 'any',
  },
  {
    name: 'kory__delete_checklist',
    description: 'Permanently delete a checklist and its items.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    role: 'any',
  },
  {
    name: 'kory__edit_goal_checklist',
    description:
      'Reshape a Goal Mode plan: add, rename, reorder, or delete checks. Cannot complete a check.',
    inputSchema: {
      type: 'object',
      properties: {
        goalId: { type: 'string' },
        items: { type: 'array', items: { type: 'object' } },
      },
      required: ['goalId', 'items'],
    },
    role: 'any',
  },

  // ── Workflows ──
  {
    name: 'kory__list_workflows',
    description: 'List registered host-owned workflows before selecting one to start.',
    inputSchema: { type: 'object', properties: {} },
    role: 'manager',
  },
  {
    name: 'kory__start_workflow',
    description:
      'Start a registered host-owned task workflow when the user explicitly asks or safe automatic selection is clearly relevant. Call list_workflows first when the exact ID or name is unknown. Workflows cannot grant tools, create Goals, or change permissions.',
    inputSchema: {
      type: 'object',
      properties: {
        workflowId: { type: 'string' },
        workflow: { type: 'string' },
        name: { type: 'string' },
        task: { type: 'string' },
        goalId: { type: 'string' },
      },
      required: ['task'],
    },
    role: 'manager',
  },
  {
    name: 'kory__create_workflow_draft',
    description:
      'Inside an active Goal item, create an inactive declarative workflow draft for explicit human review and activation.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        stages: {
          type: 'array',
          items: {
            type: 'object',
            properties: { label: { type: 'string' }, description: { type: 'string' } },
            required: ['label', 'description'],
          },
        },
      },
      required: ['name', 'description', 'stages'],
    },
    role: 'manager',
  },
  {
    name: 'kory__update_workflow',
    description:
      'Record stage evidence or a genuine blocker for a workflow run. The host advances stages; this does not complete a Goal.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        evidence: { type: 'string' },
        status: { type: 'string', enum: ['evidence', 'blocked'] },
      },
      required: ['runId', 'evidence', 'status'],
    },
    role: 'manager',
  },

  // ── Resource capacity ──
  {
    name: 'kory__get_resource_budget',
    description:
      'Check dated provider memory, API balances and subscription quota windows before optional paid probes. Missing data is unknown, never zero; no subscription dollar balance is inferred.',
    inputSchema: { type: 'object', properties: {} },
    role: 'any',
  },
  {
    name: 'kory__get_model_pricing',
    description:
      'Read per-model price facts before choosing a route: input, output and cache prices per 1M tokens, context window, and the price source (catalog, models.dev, provider-reported, openrouter-equivalent, or unknown). Pass models as provider:model ids, or a provider to list its catalog. Unknown prices are null, never zero.',
    inputSchema: {
      type: 'object',
      properties: {
        models: { type: 'array', items: { type: 'string' } },
        provider: { type: 'string' },
      },
    },
    role: 'any',
  },
  {
    name: 'kory__get_usage_summary',
    description:
      'Read dated provider/account memory and spend so far: USD where prices are known (tokens always), per provider and model, enforced spend caps and current windows, and subscription or balance states with freshness. scope: session (default), project, today or month; sessionId picks the chat. Unknown values are null, never zero.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['session', 'project', 'today', 'month'] },
        sessionId: { type: 'string' },
      },
    },
    role: 'any',
  },

  // ── Skills ──
  {
    name: 'kory__load_skill_detail',
    description:
      'Load the full instructions for an active local Koryphaios skill when the compact system-prompt representation omitted detail needed for the current task.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        source: { type: 'string', enum: ['personal', 'project'] },
        reload: {
          type: 'boolean',
          description: 'Set only if you were told it is already loaded but can no longer see it.',
        },
      },
      required: ['name'],
    },
    role: 'any',
  },
  {
    name: 'kory__remind_of_skill',
    description:
      'Re-point at a skill whose full instructions are already in your context. Returns a short reminder only - it never re-pastes the skill body. Use load_skill_detail to load a skill you do not yet hold.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Exact active skill name already loaded in this context.',
        },
        source: {
          type: 'string',
          enum: ['personal', 'project'],
          description: 'Required only when both personal and project copies exist.',
        },
      },
      required: ['name'],
    },
    role: 'any',
  },
  {
    name: 'kory__manage_skill_feeding',
    description:
      "Control which skills the host feeds into the chat's system prompt: report the fed/blocked/in-context state, block skills so the feeder stops injecting them, or unblock. Conversation control-plane only; never touches the workspace.",
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['report', 'block', 'unblock'] },
        skills: {
          anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }],
        },
        reason: { type: 'string' },
      },
      required: ['action'],
    },
    role: 'any',
  },

  // ── MCP diagnostics ──
  {
    name: 'kory__detect-errors',
    description: 'Detect MCP server errors from logs or runtime state.',
    inputSchema: { type: 'object', properties: { serverName: { type: 'string' } }, required: [] },
    role: 'worker',
  },
  {
    name: 'kory__analyze-error',
    description: 'Analyze an MCP error and return a structured diagnosis.',
    inputSchema: {
      type: 'object',
      properties: { error: { type: 'string' }, serverName: { type: 'string' } },
      required: ['error'],
    },
    role: 'worker',
  },
  {
    name: 'kory__suggest-fixes',
    description: 'Suggest fixes for a detected MCP error.',
    inputSchema: {
      type: 'object',
      properties: { error: { type: 'string' }, diagnosis: { type: 'string' } },
      required: ['error'],
    },
    role: 'worker',
  },

  // ── Git ──
  {
    name: 'kory__git_inspect',
    description: 'Inspect the current chat Git state, commit details, or GitHub PRs.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        ref: { type: 'string' },
        number: { type: 'integer' },
      },
      required: ['action'],
    },
    role: 'manager',
  },
  {
    name: 'kory__git_switch',
    description:
      'Switch only the current chat checkout to a branch, commit, or PR, with dirty-work and concurrency guards.',
    inputSchema: {
      type: 'object',
      properties: {
        expectedHead: { type: 'string' },
        expectedBranch: { type: ['string', 'null'] },
        target: { type: 'object' },
      },
      required: ['expectedHead', 'expectedBranch', 'target'],
    },
    role: 'manager',
  },
  {
    name: 'kory__commit_and_create_pr',
    description: 'Commit changes and create a pull request.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
      },
      required: ['message'],
    },
    role: 'worker',
  },

  // ── Image ──
  {
    name: 'kory__view_image',
    description: 'View an image file.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    role: 'worker',
  },

  {
    name: 'kory__list_media_models',
    description:
      'Discover connected catalog-supported image/video output models and account IDs before generating; no provider generation request is made.',
    inputSchema: {
      type: 'object',
      properties: { modality: { type: 'string', enum: ['image', 'video'] } },
      additionalProperties: false,
    },
    role: 'manager',
  },
  {
    name: 'kory__generate_image',
    description:
      'Generate a requested still image using the exact provider, model and accountId returned by kory__list_media_models. Confirm selection and possible cost with the user. The result is attached to this chat.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', minLength: 1 },
        provider: { type: 'string', minLength: 1 },
        model: { type: 'string', minLength: 1 },
        accountId: { type: 'string' },
      },
      required: ['prompt', 'provider', 'model'],
      additionalProperties: false,
    },
    role: 'manager',
  },

  // ── Video ──
  {
    name: 'kory__generate_video',
    description:
      'Generate a short video clip from a text description through a connected video provider ' +
      '(Luma, Kling AI, Prodia, Replicate). Generation is asynchronous and usually takes 30s to ' +
      'several minutes and is billed per clip, so confirm the provider and model with the user ' +
      'first unless they already specified one. The clip is saved to the video gallery and shown ' +
      'to the user; the agent cannot view video frames.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'What the video shows, including motion and camera.',
        },
        provider: {
          type: 'string',
          description: 'Exact provider id from kory__list_media_models.',
        },
        model: { type: 'string', description: 'Exact model id from kory__list_media_models.' },
        accountId: {
          type: 'string',
          description: 'Exact active catalog account ID when supplied.',
        },
        duration: { type: 'string', description: 'Clip length such as "5s" or "10s".' },
        aspectRatio: { type: 'string', description: 'Frame shape such as "16:9" or "9:16".' },
        negativePrompt: { type: 'string', description: 'What to avoid in the clip.' },
        resolution: { type: 'string' },
        sound: { type: 'boolean' },
        seed: { type: 'integer' },
      },
      required: ['prompt', 'provider', 'model'],
    },
    role: 'manager',
  },

  // ── External long-term memory ──
  {
    name: 'kory__remember',
    description:
      'Store a durable fact in external long-term memory (Mem0 or Letta). Only for information ' +
      'that stays true across sessions — preferences, decisions, recurring constraints. Never ' +
      'store secrets or credentials. Does nothing unless external memory is enabled in Settings.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'One self-contained fact.' } },
      required: ['text'],
    },
    role: 'any',
  },
  {
    name: 'kory__recall',
    description:
      'Search external long-term memory (Mem0 or Letta) for facts relevant to a query, recovering ' +
      'knowledge from earlier sessions or other machines.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What you are trying to remember.' },
        limit: { type: 'number', description: 'Maximum memories to return.' },
      },
      required: ['query'],
    },
    role: 'any',
  },
  {
    name: 'kory__forget',
    description:
      'Remove outdated, contradicted, or unwanted entries from local universal or project memory, rules, ' +
      'or preferences, delete a custom memory/rules document, or delete external memory records by id.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        scope: { type: 'string', enum: ['all', 'universal', 'project', 'session'] },
        kind: { type: 'string', enum: ['all', 'memory', 'rules', 'preferences'] },
        document: { type: 'string' },
        deleteDocument: { type: 'boolean' },
        ids: { type: 'array', items: { type: 'string' } },
      },
    },
    role: 'any',
  },

  {
    name: 'kory__describe_capabilities',
    description: CAPABILITY_DESCRIPTION,
    inputSchema: CAPABILITY_INPUT_SCHEMA,
    role: 'any',
  },
  // ── MCP server management ──
  {
    name: 'kory__list_mcp_tools',
    description: 'Discover this project’s custom MCP tools and exact input schemas.',
    inputSchema: MCP_DISCOVERY_SCHEMA,
    role: 'worker',
  },
  {
    name: 'kory__invoke_mcp_tool',
    description: 'Invoke a discovered custom MCP tool, including tools added mid-turn.',
    inputSchema: MCP_INVOCATION_SCHEMA,
    role: 'worker',
  },
  {
    name: 'kory__manage_desktop_ui',
    description: 'Inspect, preview, apply, undo or reset desktop presentation settings.',
    role: 'manager',
    inputSchema: desktopInputSchema(desktopUiInput),
  },
  {
    name: 'kory__connect_custom_provider',
    description:
      'Connect a keyless custom provider or use action=setup to prefill Settings for local credential entry. Never supply secrets.',
    role: 'manager',
    inputSchema: desktopInputSchema(connectProviderInput),
  },
  {
    name: 'kory__manage_mcp_server',
    description:
      'Manage user-pluggable MCP servers: list, add, update, remove, test-connect, or reload. ' +
      'Search the official registry by query; adding the exact registryId and registryVersion requires explicit human review. ' +
      'Use MCP Settings for credentials and manual transport changes.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'search', 'add', 'update', 'remove', 'test', 'reload'],
          description: 'What to do with the MCP server',
        },
        query: { type: 'string', maxLength: 200 },
        name: { type: 'string', maxLength: 64 },
        type: { type: 'string', enum: ['stdio', 'sse'] },
        command: { type: 'string' },
        args: { type: 'array', items: { type: 'string' } },
        url: { type: 'string' },
        registryId: { type: 'string', minLength: 1, maxLength: 200 },
        registryVersion: { type: 'string', minLength: 1, maxLength: 100 },
      },
      required: ['action'],
    },
    role: 'manager',
  },
  {
    name: 'kory__manage_memory',
    description:
      'Full management of local universal and project memory, rules, preferences, and session ' +
      'memory documents (list, read, write, edit, delete). Works safely across ' +
      '~/.koryphaios/ universal files and .koryphaios/ project files without needing ' +
      'workspace-jail exceptions. Use proactively to organize topic files, update rules, ' +
      'refine user preferences, or clean up stale entries.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'write', 'edit', 'delete'] },
        scope: { type: 'string', enum: ['universal', 'project', 'session'] },
        kind: { type: 'string', enum: ['memory', 'rules', 'preferences'] },
        document: { type: 'string' },
        content: { type: 'string' },
        old_str: { type: 'string' },
        new_str: { type: 'string' },
        expectedRevision: { type: ['string', 'null'] },
      },
      required: ['action'],
    },
    role: 'any',
  },
  {
    name: 'kory__manage_settings',
    description: SETTINGS_DESCRIPTION,
    inputSchema: SETTINGS_INPUT_SCHEMA,
    role: 'manager',
  },
];

/** Match the authoritative ToolRegistry role filter without loading the backend. */
export function toolsForRole(role: string): KoryToolDef[] {
  const r = role === 'coder' ? 'worker' : role;
  if (r !== 'manager' && r !== 'worker' && r !== 'critic') return [];
  return KORY_TOOLS.filter((tool) =>
    roleIncludesTool(tool.name.replace(/^kory__/, ''), r, tool.role),
  );
}

// ─── Backend proxy ─────────────────────────────────────────────────────────

export type RuntimeKoryToolDef = Omit<KoryToolDef, 'role'>;

class BridgeCatalogAuthorizationError extends Error {
  constructor() {
    super('Kory bridge catalog authorization was rejected');
  }
}

type BridgeGrantScope = ReturnType<typeof readBridgeGrantScopeFromFile>;

export async function fetchAuthoritativeToolCatalog(
  config: ReturnType<typeof parseArgs>,
  scope?: BridgeGrantScope,
): Promise<RuntimeKoryToolDef[]> {
  try {
    const { sessionId, role, grantId } = scope ?? readBridgeGrantScopeFromFile(config.authFile);
    const path = '/api/v1/mcp-bridge/catalog';
    const body = {
      sessionId,
      role,
      target: { kind: 'local' as const, backendId: config.backendId },
    };
    const signedHeaders = signedBridgeHeadersFromFile(config.authFile, 'mcp', 'POST', path, body);
    // A long-lived bridge can see its grant atomically replaced between the
    // scope read and signing. Refresh on the next tick using the new grant.
    if (signedHeaders['x-kory-bridge-grant'] !== grantId) throw new Error('Catalog grant changed');
    const response = await fetch(`${config.backendUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...signedHeaders,
        ...relayHeaders(),
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([
        bridgeProcessAbort.signal,
        AbortSignal.timeout(BRIDGE_CATALOG_TIMEOUT_MS),
      ]),
    });
    if (response.status === 401) throw new BridgeCatalogAuthorizationError();
    if (!response.ok) throw new Error('Catalog request rejected');
    const payload = (await response.json()) as { tools?: unknown };
    if (!payload || !Array.isArray(payload.tools)) throw new Error('Invalid catalog');
    const tools = payload.tools.filter(
      (tool): tool is RuntimeKoryToolDef =>
        !!tool &&
        typeof tool === 'object' &&
        typeof (tool as RuntimeKoryToolDef).name === 'string' &&
        (tool as RuntimeKoryToolDef).name.startsWith('kory__') &&
        typeof (tool as RuntimeKoryToolDef).description === 'string' &&
        !!(tool as RuntimeKoryToolDef).inputSchema &&
        typeof (tool as RuntimeKoryToolDef).inputSchema === 'object',
    );
    // An authenticated empty list is valid. An invalid nonempty list is not
    // evidence that this session has no tools: fail readiness instead.
    if (tools.length !== payload.tools.length) throw new Error('Invalid catalog entries');
    // Duplicate names do not prevent serving the authenticated tool set.
    return tools.filter(
      (tool, index) => tools.findIndex((candidate) => candidate.name === tool.name) === index,
    );
  } catch (error) {
    if (error instanceof BridgeCatalogAuthorizationError) throw error;
    throw new Error('Kory bridge authoritative catalog is unavailable');
  }
}

/** A persistent harness fills its private grant file when a turn starts.
 * Between turns it may be absent or contain the just-revoked grant. */
export function createDeferredBridgeCatalogLoader(config: ReturnType<typeof parseArgs>) {
  let rejectedGrantId: string | undefined;
  let catalogGrantId: string | undefined;
  return async (): Promise<RuntimeKoryToolDef[]> => {
    let scope: BridgeGrantScope;
    try {
      scope = readBridgeGrantScopeFromFile(config.authFile);
    } catch {
      return [];
    }
    if (scope.grantId === rejectedGrantId) return [];
    try {
      const tools = await fetchAuthoritativeToolCatalog(config, scope);
      catalogGrantId = scope.grantId;
      return tools;
    } catch (error) {
      if (error instanceof BridgeCatalogAuthorizationError) {
        rejectedGrantId = scope.grantId;
        return [];
      }
      // A transient failure may keep a catalog only under the grant that
      // loaded it. A rotated grant can belong to a different chat or role.
      if (scope.grantId !== catalogGrantId) return [];
      throw error;
    }
  };
}

interface BridgeToolResult {
  content: string;
  isError: boolean;
  images?: ToolImage[];
  projectNotice?: string;
}

async function proxyToolCall(
  config: ReturnType<typeof parseArgs>,
  toolName: string,
  input: Record<string, unknown>,
): Promise<BridgeToolResult> {
  // Strip the kory__ prefix to get the Kory tool name.
  const koryName = toolName.replace(/^kory__/, '');
  try {
    const { sessionId, role, grantId } = readBridgeGrantScopeFromFile(config.authFile);
    const path = '/api/v1/mcp-bridge/execute';
    const body = {
      sessionId,
      toolName: koryName,
      input,
      role,
      target: { kind: 'local' as const, backendId: config.backendId },
    };
    const signedHeaders = signedBridgeHeadersFromFile(config.authFile, 'mcp', 'POST', path, body);
    if (signedHeaders['x-kory-bridge-grant'] !== grantId) {
      return { content: 'Kory tool authorization changed. Retry the tool call.', isError: true };
    }
    const resp = await fetch(`${config.backendUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...signedHeaders,
        ...relayHeaders(),
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([
        bridgeProcessAbort.signal,
        AbortSignal.timeout(BRIDGE_EXECUTE_TIMEOUT_MS),
      ]),
      // Bun's own five-minute fetch timeout would end a pending question.
      timeout: false,
    } as RequestInit);
    if (!resp.ok) {
      const error = (resp.status < 500 ? await resp.json().catch(() => null) : null) as {
        ok?: unknown;
        error?: unknown;
      } | null;
      return {
        content:
          error?.ok === false && typeof error.error === 'string' && error.error.trim()
            ? error.error.trim().slice(0, 1_000)
            : `Kory backend rejected the tool request (HTTP ${resp.status}).`,
        isError: true,
      };
    }
    const data = (await resp.json()) as {
      output?: unknown;
      isError?: unknown;
      images?: unknown;
      projectNotice?: unknown;
    };
    if (
      typeof data.output !== 'string' ||
      (data.isError !== undefined && typeof data.isError !== 'boolean')
    ) {
      return {
        content: 'Kory backend returned an invalid tool result.',
        isError: true,
      };
    }
    return {
      content: data.output,
      projectNotice: typeof data.projectNotice === 'string' ? data.projectNotice : undefined,
      isError: data.isError ?? false,
      images: data.isError ? [] : validatedToolImages(data.images),
    };
  } catch {
    return {
      content: 'Kory backend or private authorization is unavailable.',
      isError: true,
    };
  }
}

// ─── Server factory ────────────────────────────────────────────────────────

const bridgeRegistrations = new WeakMap<
  McpServer,
  Map<string, { signature: string; remove(): void }>
>();

/** Reconcile the authenticated catalog using SDK registration handles. The SDK
 * emits tools/list_changed for additions, removals and schema replacements. */
export function updateBridgeToolCatalog(
  server: McpServer,
  tools: RuntimeKoryToolDef[],
  proxy: (toolName: string, input: Record<string, unknown>) => Promise<BridgeToolResult>,
): void {
  const registrations = bridgeRegistrations.get(server)!;
  const names = new Set(tools.map((tool) => tool.name));
  for (const [name, registered] of registrations) {
    if (!names.has(name)) {
      registered.remove();
      registrations.delete(name);
    }
  }
  for (const tool of tools) {
    const signature = JSON.stringify(tool);
    const previous = registrations.get(tool.name);
    if (previous?.signature === signature) continue;
    previous?.remove();
    registrations.delete(tool.name);
    try {
      const registered = server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: fromJsonSchema(tool.inputSchema),
        },
        async (args: unknown) => {
          const result = await proxy(tool.name, (args ?? {}) as Record<string, unknown>);
          return {
            content: [
              {
                type: 'text' as const,
                text:
                  result.isError && process.env.KORY_BRIDGE_MARK_ERRORS === '1'
                    ? `${KORY_TOOL_ERROR_MARKER}${result.content}`
                    : result.content,
              },
              ...(!result.isError ? validatedToolImages(result.images) : []).map((image) => ({
                type: 'image' as const,
                ...image,
              })),
              ...(result.projectNotice
                ? [{ type: 'text' as const, text: result.projectNotice }]
                : []),
            ],
            isError: result.isError,
          };
        },
      );
      registrations.set(tool.name, { signature, remove: () => registered.remove() });
    } catch (error) {
      process.stderr.write(
        `[kory-mcp-bridge] skipped invalid tool schema ${tool.name}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }
}

/**
 * Build a v2 McpServer wired with the bridge's tools via the high-level
 * registerTool API. Each tool's JSON Schema is wrapped with fromJsonSchema()
 * so the SDK validates every call against the schema before the proxy handler
 * runs — the same automatic validation that Zod-based tools get, but for
 * the dynamic JSON Schemas fetched from the backend catalog at runtime.
 *
 * Exported so protocol tests can drive the server through a real Client
 * without spawning a subprocess or providing a bridge grant file.
 */
export function buildServer(
  allowedTools: RuntimeKoryToolDef[],
  proxy: (toolName: string, input: Record<string, unknown>) => Promise<BridgeToolResult>,
  options: { loadCatalog?: () => Promise<RuntimeKoryToolDef[]>; refreshIntervalMs?: number } = {},
): McpServer {
  const server = new McpServer(
    { name: 'kory-control-plane', version: '1.0.0' },
    { capabilities: { tools: { listChanged: true } } },
  );

  bridgeRegistrations.set(server, new Map());
  let closed = false;
  let pending: Promise<void> | undefined;
  const refresh = (): Promise<void> => {
    if (!options.loadCatalog || closed) return Promise.resolve();
    return (pending ??= options
      .loadCatalog()
      .then((tools) => {
        if (!closed) updateBridgeToolCatalog(server, tools, dispatch);
      })
      .catch(() => {
        // Retain only the last authenticated catalog on a transient failure.
        // Every execution still authenticates against the current backend state.
      })
      .finally(() => {
        pending = undefined;
      }));
  };
  const dispatch: typeof proxy = async (name, input) => {
    const result = await proxy(name, input);
    if (name === 'kory__manage_mcp_server') await refresh();
    return result;
  };
  updateBridgeToolCatalog(server, allowedTools, dispatch);
  if (options.loadCatalog) {
    // eslint-disable-next-line no-restricted-globals -- Catalog refresh is lane-wrapped and tied to this MCP server.
    const timer = setInterval(
      laneWrap('mcp-bridge.catalog-refresh', () => refresh()),
      options.refreshIntervalMs ?? 2_000,
    );
    timer.unref?.();
    const previousClose = server.server.onclose;
    server.server.onclose = () => {
      closed = true;
      clearInterval(timer);
      previousClose?.();
    };
  }

  return server;
}

// Compatibility alias for callers/tests that use the descriptive factory
// name. The executable path intentionally calls buildServer directly.
export const createBridgeServer = buildServer;

// ─── Main ──────────────────────────────────────────────────────────────────

export async function runBridge(): Promise<void> {
  const onParentClosed = () => {
    bridgeProcessAbort.abort();
  };
  process.stdin.once('end', onParentClosed);
  process.stdin.once('close', onParentClosed);
  process.once('SIGTERM', onParentClosed);
  process.once('SIGINT', onParentClosed);
  const config = parseArgs(process.argv);
  const deferAuthorization =
    process.env.KORY_BRIDGE_DEFER_AUTH === '1' || process.argv.includes('--defer-auth');
  const loadCatalog = deferAuthorization
    ? createDeferredBridgeCatalogLoader(config)
    : () => fetchAuthoritativeToolCatalog(config);
  let allowedTools: RuntimeKoryToolDef[] = [];
  try {
    allowedTools = await loadCatalog();
  } catch (error) {
    if (!deferAuthorization) throw error;
  }
  if (process.argv.includes('--probe')) {
    writeSync(1, `${JSON.stringify({ ready: true, toolCount: allowedTools.length })}\n`);
    return;
  }
  const readyPath = process.env.KORY_BRIDGE_READY_FILE;
  if (readyPath) {
    writeFileSync(readyPath, JSON.stringify({ ready: true, toolCount: allowedTools.length }), {
      mode: 0o600,
    });
  }

  // serveStdio owns the stdio transport and serves the 2026-07-28 protocol
  // revision by default, with 2025-era fallback for legacy clients.
  // buildServer() returns a McpServer with tools registered via the
  // high-level registerTool API using fromJsonSchema() for automatic
  // input validation of the dynamic backend-provided JSON Schemas.
  serveStdio(() =>
    buildServer(allowedTools, (toolName, input) => proxyToolCall(config, toolName, input), {
      loadCatalog,
    }),
  );
  // stdout is reserved for the MCP channel; do not echo session or endpoint
  // metadata to inherited diagnostics.
}

if (import.meta.main) {
  runBridge().catch(() => {
    process.stderr.write('[kory-mcp-bridge] fatal error\n');
    process.exit(1);
  });
}
