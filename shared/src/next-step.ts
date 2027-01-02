// Next-step buttons: an agent ends its turn with one pending decision, and the
// answers show as buttons under its reply. The tool call itself is the record
// (it persists in the turn's transcript parts), so the buttons survive a reload
// without any extra event or storage. Clicking one sends an ordinary user message.

export const NEXT_STEP_TOOL = 'suggest_next_step';
export const NEXT_STEP_MAX_OPTIONS = 3;
export const NEXT_STEP_MAX_QUESTION_LENGTH = 140;
export const NEXT_STEP_MAX_LABEL_LENGTH = 40;
export const NEXT_STEP_MAX_AUTO_REPLY_LENGTH = 280;

/** What a click on one button does.
 *  - `reply` (the default): the label is sent as an ordinary user message and
 *    the agent answers in a new turn.
 *  - `autoReply`: the agent wrote the answer up front, so the click records it
 *    immediately with no model call. Use it for acknowledgements and
 *    dismissals ("Not now") where waiting on a turn adds nothing. */
export type NextStepOptionMode = 'reply' | 'autoReply';

export interface NextStepOption {
  /** The button label, in the user's voice. */
  label: string;
  mode: NextStepOptionMode;
  /** The message recorded on an `autoReply` click. Always present for that
   *  mode, and the label itself otherwise. */
  reply: string;
}

export interface NextStep {
  question: string;
  /** One to three answers, the agent's recommendation first. */
  options: NextStepOption[];
}

/** The label shown on the button for one option. */
export function nextStepOptionLabel(option: NextStepOption): string {
  return option.label;
}

/** The text a click records for one option. */
export function nextStepOptionReply(option: NextStepOption): string {
  return option.reply;
}

/** True when a click resolves without a model call. */
export function isAutoReply(option: NextStepOption): boolean {
  return option.mode === 'autoReply';
}

export type NextStepParse = { ok: true; nextStep: NextStep } | { ok: false; error: string };

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function oneLine(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

export function parseNextStep(input: unknown): NextStepParse {
  const source = record(input);
  const question = oneLine(source?.question);
  if (!question) return { ok: false, error: 'question is required' };
  if (question.length > NEXT_STEP_MAX_QUESTION_LENGTH) {
    return {
      ok: false,
      error: `question must be at most ${NEXT_STEP_MAX_QUESTION_LENGTH} characters`,
    };
  }
  const raw = Array.isArray(source?.options) ? source.options : [];
  const options: NextStepOption[] = [];
  for (const item of raw) {
    // Models used to question tools often send { label } objects.
    const entry = record(item);
    const label = oneLine(typeof item === 'string' ? item : entry?.label);
    if (!label || options.some((known) => known.label.toLowerCase() === label.toLowerCase()))
      continue;
    if (label.length > NEXT_STEP_MAX_LABEL_LENGTH) {
      return {
        ok: false,
        error: `each option must be a button label of at most ${NEXT_STEP_MAX_LABEL_LENGTH} characters`,
      };
    }
    // An auto reply is opt-in and must carry its own text: a click on it starts
    // no turn, so an empty message would leave the agent with nothing to read.
    const autoReply = oneLine(entry?.autoReply ?? entry?.auto_reply);
    if (autoReply.length > NEXT_STEP_MAX_AUTO_REPLY_LENGTH) {
      return {
        ok: false,
        error: `autoReply must be at most ${NEXT_STEP_MAX_AUTO_REPLY_LENGTH} characters`,
      };
    }
    options.push(
      autoReply
        ? { label, mode: 'autoReply', reply: autoReply }
        : { label, mode: 'reply', reply: label },
    );
  }
  if (options.length === 0 || options.length > NEXT_STEP_MAX_OPTIONS) {
    return { ok: false, error: `options needs 1-${NEXT_STEP_MAX_OPTIONS} button labels` };
  }
  return { ok: true, nextStep: { question, options } };
}

function bareToolName(name: string): string {
  return (
    name
      .replace(/^freebuff_sandbox__/, '')
      .replace(/^mcp__.+?__/, '')
      .replace(/^.*kory__/, '')
      .split(/[./]/)
      .pop() ?? ''
  ).toLowerCase();
}

/**
 * Read a recorded tool call as a next step. Accepts the first-party name, the
 * namespaced names CLI providers record, and the MCP dispatcher form
 * (`call_mcp_tool` with the destination in its arguments). Only Kory's own
 * server counts: a third-party tool with the same name draws no buttons.
 */
export function nextStepFromToolCall(name: string, input: unknown): NextStep | null {
  let toolName = name;
  let args = input;
  const server = /^mcp__(.+?)__/.exec(name)?.[1];
  if (server && server.toLowerCase() !== 'kory') return null;
  if (['call_mcp_tool', 'invoke_mcp_tool', 'mcp_call_tool'].includes(bareToolName(name))) {
    const outer = record(input);
    const destinationServer = oneLine(
      outer?.server_name ?? outer?.serverName ?? outer?.ServerName,
    ).toLowerCase();
    if (destinationServer && destinationServer !== 'kory') return null;
    toolName = oneLine(outer?.tool_name ?? outer?.toolName ?? outer?.ToolName);
    args = outer?.arguments ?? outer?.Arguments ?? outer?.args;
  }
  if (bareToolName(toolName) !== NEXT_STEP_TOOL) return null;
  const parsed = parseNextStep(args);
  return parsed.ok ? parsed.nextStep : null;
}

/** The user message a button sends. Quoting the question tells the agent which
 *  decision this answers, even when earlier tool calls are not replayed to it.
 *  An auto reply is recorded verbatim: it was written by the agent as the
 *  answer itself, so prefixing the question would make it read as a new
 *  request instead of the reply the agent already gave. */
export function nextStepReply(step: NextStep, option: NextStepOption | string): string {
  if (typeof option !== 'string' && isAutoReply(option)) return option.reply;
  const label = typeof option === 'string' ? option : option.label;
  return `> ${step.question}\n\n${label}`;
}
