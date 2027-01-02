/** Keep the tool catalog stable and typed. Only the smallest emergency
 * context uses stubs, with full validation at the execution boundary. */
import { fromJsonSchema } from '@modelcontextprotocol/server';
import { decideToolPermission, type ToolPermissionPolicy } from '@koryphaios/shared';

export interface ExposedToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * Last-resort catalog when the context window cannot fit argument schemas.
 */
export const STUB_INPUT_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  type: 'object',
  additionalProperties: true,
});

/**
 * Hints for tools whose name alone misleads. Everything else derives a param
 * hint from the tool's own `required` list, which keeps hints correct as
 * schemas change. Each entry stays short: it disambiguates, it does not
 * document.
 */
const EXPOSURE_HINTS: Readonly<Record<string, string>> = Object.freeze({
  ask_manager: 'Ask the manager agent, not the human. params: question',
  ask_user:
    'Ask the human and wait. For visual choices use {label, previewHtml}. params: question, options (2-4 strings or visual choices)',
  suggest_next_step:
    'End your turn with buttons for the pending decision (does not wait). params: question, options (1-3 labels or {label, autoReply}, recommended first; autoReply records your text instantly with no new turn)',
  rename_session: 'Rename this chat as its topic evolves. params: title (3-6 descriptive words)',
  fork_chat:
    'Fork a chat into a new one from a finished point (default: latest). Original is unchanged. params: sessionId, messageId, title',
  request_manager_relay: 'Relay a message to the manager on another agent behalf.',
  send_agent_message: 'Send a message to another agent. params: body',
  fetch_context:
    'Bring previous messages and exact tool results back into context one page at a time. params: messageId, callId, offset, field, imageId, id, query',
  prune_context: 'Drop context out of the window to free space. params: ids',
  manage_context:
    'Control what tool output stays in your context, or compact early. params: action, ids, tool, mode',
  manage_skill_feeding:
    'Control which skills the feeder injects each turn: report, block, unblock. params: action, skills, reason',
  read_session_events:
    'Follow a chat live as it works; feed the returned nextAfter back in. params: sessionId, afterSequence, epoch, waitSec',
  read_note: 'Return the text content of a note. params: title, id',
  render_note: 'Render a note into another format. params: id, mode',
  get_note_properties: 'Read one property on a note. params: noteId',
  set_note_property: 'Write one property on a note. params: noteId, key, type, value',
  'analyze-error': 'Explain one already-detected error. params: errorId',
  'detect-errors': 'Scan a source tree for errors. params: source, language, files',
  'suggest-fixes': 'Propose fixes for a detected error. params: errorId',
  delegate_to_worker:
    'Delegate to a local specialist worker. params: task, domain, model, wait, completionNotification, completionCount, completionGroupId, compare',
  wait_for_agents:
    'Join or schedule worker reminders. params: agentIds, groupId, count, wait, timeoutSec',
  manage_agents:
    'List or control spawned workers. params: action, agentId, message, model, reasoningLevel, keepRecent',
  ghost_commit: 'Commit work-in-progress locally. params: label',
  commit_and_create_pr: 'Commit, push, and open a pull request. params: taskDescription',
  git_inspect:
    'Inspect this chat Git state, a commit or GitHub PRs. params: action (state/commit/pull-requests/pull-request), ref?, number?',
  git_switch:
    'Switch this chat only, requiring clean files and no workers. params: expectedHead, expectedBranch, target (kind, ref/number, branch?, expectedHash?)',
  get_resource_budget: 'Report remaining provider credit and rate limits.',
  get_model_pricing: 'Read per-model prices before choosing a route. params: models, provider',
  get_usage_summary: 'Read spend so far, spend caps and quota states. params: scope, sessionId',
  load_skill_detail: 'Load the full instructions for one skill. params: name',
  remind_of_skill: 'Short reminder pointer for a skill already in context. params: name',
  remember:
    'Save a confirmed durable fact, preference or standing rule. Respect memory settings and resolve ambiguity first. params: text, scope (universal/project/session), kind (memory/rules/preferences), document?, section?, triggers?',
  recall:
    'Search local universal/project memory, rules, and preferences (plus optional external memory). params: query, scope?, kind?, limit?',
  forget:
    'Remove outdated local memory/rule/preference entries by text, delete a custom doc, or delete external ids. params: text?, scope?, kind?, document?, deleteDocument?, ids?',
  manage_memory:
    'List, read, write, edit, or delete local universal/project memory, rules, and preferences files. params: action (list/read/write/edit/delete), scope?, kind?, document?, content?, old_str?, new_str?',
  recall_notes: 'Load full bodies for selected notes. params: query, titles, ids',
  retrieve_note_context:
    'Retrieve bounded note excerpts with related graph evidence. params: query',
  search_notes: 'Keyword search across saved notes. params: query',
  delete_note: 'Delete a note. params: id, title',
  get_note_graph_summary: 'Summarize the link graph between notes.',
  get_note_backlinks: 'List notes linking to a note. params: title, id',
  propose_note_relationship:
    'Propose one evidence relationship, not a fact. params: fromId, toId, type, evidence, expectedSourceRevision, expectedTargetRevision, weight?',
  review_note_relationship:
    'Review a proposal with separate human approval. params: fromId, toId, status (accepted/rejected), expectedRevision',
  link_notes: 'Create a link between two notes. params: fromId, toId',
  unlink_notes: 'Remove a link between two notes. params: fromId, toId',
  query_note_base: 'Read rows from a structured note base. params: baseId, baseName',
  ls: 'List directory entries. params: path, depth',
  list_workflows: 'List workflow definitions and their stages.',
  update_goal: 'Record goal evidence or report a blocker. params: status, message',
  create_goal: 'Start a durable autonomous goal. params: objective, scope',
  edit_goal_checklist:
    'Reshape a goal plan: add, rename, reorder, or delete checks. params: goalId, items',
  create_checklist: 'Create a checklist to track multi-step work. params: title',
  list_checklists: 'List checklists visible in this chat',
  read_checklist: 'Read a checklist and its items. params: id',
  add_checklist_item: 'Append items to a checklist. params: id, items',
  check_checklist_item: 'Mark a checklist item done, skipped, or pending. params: id, itemId',
  update_checklist: 'Replace a checklist title or its item plan. params: id, title, items',
  delete_checklist: 'Permanently delete a checklist. params: id',
  start_workflow: 'Run a workflow definition. params: workflowId, task',
  update_workflow: 'Advance a workflow stage with evidence. params: runId, evidence, status',
  create_workflow_draft: 'Draft a new workflow definition. params: name, description, stages',
  record_work_note: 'Log a work session. params: title, summary, status',
  describe_capabilities:
    'Discover admitted Kory capabilities, exact schemas and action approval previews. params: name?, input?',
  manage_desktop_ui:
    'Inspect or customize Kory UI. Preview is a dry run. Patch merges composer/home, replaces lists, null clears a section. Use listVideos to find background IDs. params: action, revision?, patch?, listVideos?',
  connect_custom_provider:
    'Connect a keyless endpoint (default) or use action=setup for local credential entry in Providers. Never include credentials. params: label, baseUrl, kind?, action?',
  manage_settings:
    'Describe, get or update project behavior or device appearance, shortcuts, welcome, billing or spendCaps (USD cents). params: action, scope?, keys?, patch?',
  manage_mcp_server:
    'Search the MCP registry; exact installs need human review. Manual configuration and credentials in MCP Settings. params: action, query?, name?, registryId?, registryVersion?',
  list_mcp_tools: 'Discover custom MCP tools and their full schemas. params: server_name?',
  invoke_mcp_tool:
    'Call a discovered custom MCP tool, including tools added mid-turn. params: server_name, tool_name, arguments',
  shell_manage: 'List, kill, or read a background shell process. params: action, processId',
  batch_edit: 'Apply several file edits in one call. params: files',
  edit_file: 'params: path, old_str, new_str',
});

/** Param names worth naming in a hint. Past this the list stops being a hint. */
const MAX_HINTED_PARAMS = 4;

function deriveParamHint(schema: Record<string, unknown>): string | undefined {
  const required = schema.required;
  if (!Array.isArray(required)) return undefined;
  const names = required.filter((name): name is string => typeof name === 'string');
  if (names.length === 0 || names.length > MAX_HINTED_PARAMS) return undefined;
  return `params: ${names.join(', ')}`;
}

/** The one-line hint advertised for a tool, or undefined when its name suffices. */
export function toolExposureHint(
  name: string,
  schema: Record<string, unknown>,
): string | undefined {
  return EXPOSURE_HINTS[name] ?? deriveParamHint(schema);
}

function byName(a: ExposedToolDefinition, b: ExposedToolDefinition): number {
  return a.name.localeCompare(b.name);
}

// Only strip schema annotations. A property named 'description' or an
// object inside an enum is user data, and must be preserved as written.
function compactSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const compact = (value: unknown): unknown =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? compactSchema(value as Record<string, unknown>)
      : value;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => !['description', 'title', 'examples', '$comment'].includes(key))
      .map(([key, value]) => {
        if (
          ['properties', '$defs', 'definitions', 'patternProperties', 'dependentSchemas'].includes(
            key,
          ) &&
          value &&
          typeof value === 'object'
        )
          return [key, Object.fromEntries(Object.entries(value).map(([k, v]) => [k, compact(v)]))];
        if (
          ['oneOf', 'anyOf', 'allOf', 'prefixItems', 'items'].includes(key) &&
          Array.isArray(value)
        )
          return [key, value.map(compact)];
        if (
          [
            'items',
            'additionalProperties',
            'propertyNames',
            'if',
            'then',
            'else',
            'not',
            'contains',
          ].includes(key)
        )
          return [key, compact(value)];
        return [key, value];
      }),
  );
}

/** Preserve input types, required fields, enum and nested shapes, without
 * repeating long descriptions for every member in the prompt cache. */
export function buildExposedToolset(
  tools: readonly ExposedToolDefinition[],
  mode: 'typed' | 'emergency' = 'typed',
): ExposedToolDefinition[] {
  return tools
    .map(({ name, inputSchema }) => {
      const hint = toolExposureHint(name, inputSchema) ?? '';
      if (mode === 'emergency') return { name, description: hint, inputSchema: STUB_INPUT_SCHEMA };
      // The actual fields in the schema always take precedence over static hints.
      const description = hint.replace(/\s*params:.*/i, '').trim();
      return { name, description, inputSchema: compactSchema(inputSchema) };
    })
    .sort(byName);
}

/**
 * Keep the existing emergency catalog. Scoped read-only memory recall is an
 * extra retained tool only if the original turn admits it and policy has not
 * denied it. This is an exposure decision, never an execution grant.
 */
export function filterEmergencyContextTools(
  tools: readonly ExposedToolDefinition[],
  allowedToolNames: ReadonlySet<string>,
  permissionPolicy: ToolPermissionPolicy | undefined,
): ExposedToolDefinition[] {
  const essential = new Set([
    'ask_user',
    'describe_capabilities',
    'suggest_next_step',
    'rename_session',
    'set_chat_mode',
    'read_file',
    'grep',
    'glob',
    'ls',
    'fetch_context',
    'read_session',
    'request_critic_review',
    'prune_context',
    'load_skill_detail',
    // Goal Mode's evidence gate is driven entirely by update_goal. A
    // context-emergency turn that cannot advertise it stalls the driver
    // with evidence_missing, so these stay reachable at every shrink level.
    'create_goal',
    'update_goal',
    'create_workflow_draft',
    'update_workflow',
    'start_workflow',
    'list_workflows',
  ]);
  const recallAvailable =
    allowedToolNames.has('recall') &&
    decideToolPermission(permissionPolicy, 'recall').action !== 'deny';
  return tools.filter(
    (tool) => essential.has(tool.name) || (tool.name === 'recall' && recallAvailable),
  );
}

export type ToolInputValidation =
  { valid: true; value: Record<string, unknown> } | { valid: false; error: string };

/**
 * Rescue pass for the stringified-array habit models have (measured live: a
 * flash model sent `skills: "[\"response-style\"]"` four times in a row and
 * never recovered from a strict array-only schema, even with the full schema
 * echoed back). Where the schema declares an array property and the call
 * carries a string, accept a JSON-encoded array; where the items are strings,
 * also accept a bare string as a one-element list. Everything else is left
 * untouched so real type errors still surface through the normal guidance.
 */
export function coerceStringifiedArrayInputs(
  schema: Record<string, unknown>,
  input: Record<string, unknown>,
): Record<string, unknown> | null {
  const properties = schema.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return null;
  const coerced: Record<string, unknown> = { ...input };
  let changed = false;
  for (const [key, rawProp] of Object.entries(properties)) {
    if (typeof rawProp !== 'object' || rawProp === null) continue;
    const prop = rawProp as Record<string, unknown>;
    const branches = Array.isArray(prop.anyOf)
      ? (prop.anyOf as unknown[]).filter(
          (branch): branch is Record<string, unknown> =>
            typeof branch === 'object' && branch !== null,
        )
      : [];
    const expectsArray =
      prop.type === 'array' || branches.some((branch) => branch.type === 'array');
    if (!expectsArray || typeof coerced[key] !== 'string') continue;
    const text = (coerced[key] as string).trim();
    if (!text) continue;
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) {
        coerced[key] = parsed;
        changed = true;
        continue;
      }
    } catch {
      // Not JSON — fall through to the bare-string form below.
    }
    const acceptsStringItem = [prop, ...branches].some((branch) => {
      const items = branch.items as Record<string, unknown> | undefined;
      return (
        items?.type === 'string' ||
        (Array.isArray(items?.anyOf) && items.anyOf.some((item) => item?.type === 'string'))
      );
    });
    if (acceptsStringItem) {
      coerced[key] = [text];
      changed = true;
    }
  }
  return changed ? coerced : null;
}

/** Validate a call against a tool's authoritative JSON Schema. */
export async function validateToolInputAgainstSchema(
  schema: Record<string, unknown>,
  input: unknown,
): Promise<ToolInputValidation> {
  const validateOnce = async (candidate: unknown): Promise<ToolInputValidation> => {
    try {
      const wrapped = fromJsonSchema(schema) as unknown as {
        '~standard': {
          validate: (
            value: unknown,
          ) =>
            | { value?: unknown; issues?: Array<{ message?: string }> }
            | Promise<{ value?: unknown; issues?: Array<{ message?: string }> }>;
        };
      };
      const result = await wrapped['~standard'].validate(candidate);
      if (result.issues?.length) {
        return {
          valid: false,
          error:
            result.issues
              .map((issue) => issue.message?.trim())
              .filter((message): message is string => Boolean(message))
              .slice(0, 3)
              .join('; ') || 'Input does not match the tool schema.',
        };
      }
      if (!result.value || typeof result.value !== 'object' || Array.isArray(result.value)) {
        return { valid: false, error: 'Tool input must be an object.' };
      }
      return { valid: true, value: result.value as Record<string, unknown> };
    } catch {
      return { valid: false, error: 'Tool input schema could not be validated.' };
    }
  };
  // Strip the host-only `_call` metadata key before any validation pass. It
  // is injected by the harness as a reasoning annotation and is never part of
  // any tool's real schema, but strict `additionalProperties: false` schemas
  // reject it, causing a one-shot failure on every first attempt.
  const stripped =
    input && typeof input === 'object' && !Array.isArray(input) && '_call' in input
      ? (({ _call: _stripped, ...rest }) => rest)(input as Record<string, unknown>)
      : input;

  const direct = await validateOnce(stripped);
  if (direct.valid) return direct;
  // One rescue pass for stringified array parameters; if the coerced form
  // still fails, report the original error so the guidance stays truthful.
  if (stripped && typeof stripped === 'object' && !Array.isArray(stripped)) {
    const coerced = coerceStringifiedArrayInputs(schema, stripped as Record<string, unknown>);
    if (coerced) {
      const retried = await validateOnce(coerced);
      if (retried.valid) return retried;
    }
  }
  return direct;
}

/**
 * The tool result a stubbed call receives when it does not match the real
 * schema. Carrying the authoritative schema is what lets the model recover
 * without a separate discovery call.
 */
export function toolSchemaGuidance(
  name: string,
  schema: Record<string, unknown>,
  problem: string,
): string {
  const required = Array.isArray(schema.required)
    ? schema.required.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const requiredLine = required.length > 0 ? `\nRequired keys: ${required.join(', ')}` : '';
  return [
    `${name} rejected this call: ${problem}`,
    `Use this exact input schema:${requiredLine}`,
    JSON.stringify(schema, null, 2),
    `Call ${name} again with input matching that schema.`,
  ].join('\n');
}
