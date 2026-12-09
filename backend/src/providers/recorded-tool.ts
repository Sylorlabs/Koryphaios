/** Read display-only CLI tool evidence without inventing an executable name. */
export function recordedToolName(record: Record<string, unknown>): string | undefined {
  const fn =
    record.function && typeof record.function === 'object'
      ? (record.function as Record<string, unknown>)
      : {};
  for (const value of [
    record.toolName,
    record.tool_name,
    record.function_name,
    fn.name,
    record.name,
  ]) {
    if (typeof value !== 'string') continue;
    const name = value.trim();
    if (name && !/^(?:tool|generic|unknown|unknown_tool|freebuff_tool)$/i.test(name)) return name;
  }
  return undefined;
}

/** Kory's tool feed expects an object, even when a CLI records JSON as text. */
export function recordedToolInput(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        return parsed as Record<string, unknown>;
    } catch {
      /* Preserve non-JSON input below. */
    }
    return value ? { input: value } : {};
  }
  return value == null ? {} : { input: value };
}

export function recordedToolOutput(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value ?? '') ?? '');
}

/** MCP dispatchers publish their destination in the input, not the step kind. */
export function recordedToolIdentity(name: string | undefined, input: Record<string, unknown>) {
  if (name && /^(?:call_mcp_tool|mcp_call_tool|mcp|mcp_tool_call|DeferExecuteTool)$/i.test(name)) {
    const destination = recordedToolName({ tool_name: input.tool_name, toolName: input.toolName });
    if (destination) {
      // Devin names the server beside the tool; keep the same `mcp__` form its
      // live transcript uses, so the two reports of one call still match.
      const server = typeof input.server_name === 'string' ? input.server_name.trim() : '';
      return {
        name: server ? `mcp__${server}__${destination}` : destination,
        input: recordedToolInput(input.arguments ?? input.args ?? input.params ?? input.input),
      };
    }
  }
  return { name, input };
}

export interface CodeModeToolDisplay {
  name: string;
  input: Record<string, unknown>;
  output?: string;
  isError?: boolean;
}

/** Strings and comments are matched first, so only `tools.x.y(` in code is captured. */
const CODE_MODE_CALL =
  /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\/|\btools((?:\s*(?:\.\s*[A-Za-z_$][\w$]*|\[\s*(?:"[^"\n]*"|'[^'\n]*')\s*\]))+)\s*\(/g;

function codeModeCallNames(code: string): string[] {
  const names = new Set<string>();
  for (const [, path] of code.matchAll(CODE_MODE_CALL)) {
    if (!path) continue;
    const parts = [...path.matchAll(/\.\s*([A-Za-z_$][\w$]*)|\[\s*["']([^"']*)["']\s*\]/g)];
    names.add(parts.map((part) => part[1] ?? part[2]).join('.'));
  }
  return [...names];
}

/**
 * OpenCode routes every MCP call through a code-mode `execute` meta-tool whose
 * input is a JavaScript snippet. Shown as-is the feed reads "execute" for tool
 * discovery, for Kory's own bridge, and for third-party MCP servers alike.
 *
 * Returns the destination tools under their own names (the Kory bridge reports
 * no feed rows of its own, so its calls are included), `[]` when no tool was
 * called (discovery with `search(...)`, pure computation), and `undefined` when
 * this is not a code-mode call and should be shown unchanged.
 */
export function codeModeToolDisplay(
  name: string | undefined,
  rawInput: Record<string, unknown> | undefined,
  rawOutput: unknown,
): CodeModeToolDisplay[] | undefined {
  if (!name || !/^(?:execute|search)$/i.test(name)) return undefined;
  const code = typeof rawInput?.code === 'string' ? rawInput.code : undefined;
  const metadata =
    rawOutput && typeof rawOutput === 'object'
      ? (rawOutput as Record<string, unknown>).metadata
      : undefined;
  const { toolCalls: calls, error } =
    metadata && typeof metadata === 'object'
      ? (metadata as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  const shown: CodeModeToolDisplay[] = [];
  for (const call of Array.isArray(calls) ? calls : []) {
    if (!call || typeof call !== 'object') continue;
    const record = call as Record<string, unknown>;
    const tool = typeof record.tool === 'string' ? record.tool.trim() : '';
    if (!tool) continue;
    shown.push({
      name: tool,
      input: recordedToolInput(record.input ?? record.args ?? record.arguments),
      output: record.output === undefined ? undefined : recordedToolOutput(record.output),
      ...(record.status === 'error' ? { isError: true } : {}),
    });
  }
  if (shown.length > 0 || code === undefined) return shown.length > 0 ? shown : undefined;
  // Only a snippet that invokes a `tools.<server>` function is a real action.
  if (!/\btools\s*[.[]/.test(code)) return [];
  // The script ran cleanly and recorded no call.
  if (Array.isArray(calls) && error !== true) return [];
  // It failed before reaching the tool (parse error, unknown tool): name what it
  // tried to call, as a failure.
  const attempted = codeModeCallNames(code).map((tool) => ({
    name: tool,
    input: { code },
    ...(error === true ? { isError: true } : {}),
  }));
  return attempted.length > 0 ? attempted : undefined;
}
