import { toAgentFallbackSteps } from '../kory/fallback-chain-input';
import type { Tool, ToolContext, ToolCallInput, ToolCallOutput } from './registry';
import { ASK_USER_DESCRIPTION, ASK_USER_INPUT_SCHEMA } from './ask-user-schema';
import { serverLog } from '../logger';
import { normalizeSkillAssignment } from '../kory/skill-assignment';
import { normalizeCompareGroupId } from '../kory/async-children';
import {
  type KoryAskUserPayload,
  NEXT_STEP_MAX_LABEL_LENGTH,
  NEXT_STEP_MAX_OPTIONS,
  NEXT_STEP_MAX_QUESTION_LENGTH,
  NEXT_STEP_TOOL,
  parseNextStep,
} from '@koryphaios/shared';

/**
 * Tool for the Manager to ask the user a question with predefined options.
 * Blocks execution until the user responds.
 */
export class RequestCriticReviewTool implements Tool {
  readonly name = 'request_critic_review';
  readonly role = 'manager' as const;
  readonly description =
    'Invoke an independent Critic on the answer you are about to give. In Critic Auto mode this call is the only way a review happens: Koryphaios never starts one itself, so call it when your claims, correctness or risk would benefit from separate verification, and skip it for readiness checks, acknowledgements and routine low-risk replies. The review runs when your turn ends. Optionally pass model, one of the enabled Critic models named in your instructions. In Always mode a review runs anyway, and in Off mode none does. To rank the attempts of a multi-model comparison, pass the compareGroupId you gave those delegate_to_worker calls as compare.groupId.';
  readonly inputSchema = {
    type: 'object',
    properties: {
      reason: {
        type: 'string',
        minLength: 1,
        maxLength: 500,
        description: 'Specific reason an independent review is valuable for this response.',
      },
      compareGroupId: {
        type: 'string',
        minLength: 1,
        maxLength: 64,
        description:
          'Optional compare group (compare.groupId of delegate_to_worker) whose attempts the Critic should rank.',
      },
      model: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'Optional enabled Critic model (provider:model) to run the review.',
      },
    },
    required: ['reason'],
    additionalProperties: false,
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const reason = typeof call.input.reason === 'string' ? call.input.reason.trim() : '';
    if (!reason || reason.length > 500) {
      return {
        callId: call.id,
        name: this.name,
        output: 'Provide a concrete review reason of 1-500 characters.',
        isError: true,
        durationMs: 0,
      };
    }
    let compareGroupId: string | undefined;
    if (call.input.compareGroupId !== undefined) {
      compareGroupId = normalizeCompareGroupId(call.input.compareGroupId);
      if (!compareGroupId) {
        return {
          callId: call.id,
          name: this.name,
          output: 'compareGroupId must be a 1-64 character token such as "auth-models".',
          isError: true,
          durationMs: 0,
        };
      }
    }
    if (!ctx.requestCriticReview) {
      return {
        callId: call.id,
        name: this.name,
        output: 'Manager review selection is unavailable in this context.',
        isError: true,
        durationMs: 0,
      };
    }
    const model = typeof call.input.model === 'string' ? call.input.model.trim() : '';
    const refusal = ctx.requestCriticReview(reason, compareGroupId, model || undefined);
    if (refusal) {
      return { callId: call.id, name: this.name, output: refusal, isError: true, durationMs: 0 };
    }
    return {
      callId: call.id,
      name: this.name,
      output: compareGroupId
        ? `Critic requested with compare group ${compareGroupId}. It reviews your answer and ranks that group's attempts when your turn ends.`
        : 'Critic requested. It reviews your answer when your turn ends.',
      isError: false,
      durationMs: 0,
    };
  }
}

export type AskUserPrompt = Pick<KoryAskUserPayload, 'question' | 'options' | 'optionPreviews'>;

const ASK_USER_OTHER_OPTION = /^\s*(other|something else)\b/i;
const ASK_USER_MAX_OPTIONS = 8;
const ASK_USER_STOP_ANSWERS = new Set(['__cancelled__', '__timeout__']);

function normalizeAskUserOptions(raw: unknown): Omit<AskUserPrompt, 'question'> {
  const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const options: string[] = [];
  const optionPreviews: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const option =
      typeof item === 'string'
        ? item.trim()
        : askUserQuestionText(item, ['label', 'value', 'title', 'text', 'option']);
    if (!option || ASK_USER_OTHER_OPTION.test(option)) continue;
    const dedupeKey = option.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    options.push(option);
    optionPreviews.push(askUserQuestionText(item, ['previewHtml']) ?? '');
    if (options.length >= ASK_USER_MAX_OPTIONS) break;
  }
  return optionPreviews.some(Boolean) ? { options, optionPreviews } : { options };
}

function askUserQuestionText(entry: unknown, keys: string[]): string | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const record = entry as Record<string, unknown>;
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

/**
 * Normalize the agent-supplied ask_user input into concrete prompts. Accepts
 * the plain `{ question, options }` shape and the Claude Code AskUserQuestion
 * `{ questions: [{ question, header?, options: [{ label, description }] }] }`
 * shape so a CLI-native call still lands on the durable question UI.
 */
export function normalizeAskUserInput(input: unknown): AskUserPrompt[] {
  const record =
    typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  if (Array.isArray(record.questions)) {
    const prompts: AskUserPrompt[] = [];
    for (const entry of record.questions) {
      const question = askUserQuestionText(entry, ['question', 'prompt', 'text']);
      if (!question) continue;
      prompts.push({
        question,
        ...normalizeAskUserOptions((entry as Record<string, unknown>).options),
      });
    }
    return prompts;
  }
  const question = askUserQuestionText(record, ['question']);
  if (!question) return [];
  return [{ question, ...normalizeAskUserOptions(record.options) }];
}

/**
 * Runs the normalized ask_user flow: sequential questions, always answerable
 * with a custom response or a keep-chatting defer. Shared by the first-party
 * AskUserTool, the manager intercept, and the CLI MCP-bridge path (whose
 * waitForUserInput defaults both UI affordances off for binary approvals).
 */
export async function runAskUser(
  callId: string,
  name: string,
  input: unknown,
  wait: (
    question: string,
    options: string[],
    opts: Pick<KoryAskUserPayload, 'allowOther' | 'optionPreviews'> & {
      allowKeepChatting: boolean;
    },
  ) => Promise<string>,
): Promise<ToolCallOutput> {
  const prompts = normalizeAskUserInput(input);
  if (prompts.length === 0) {
    return {
      callId,
      name,
      output:
        'ask_user needs { "question": string, "options"?: (string | { label, previewHtml })[] }. Example: {"question":"Which database should I use?","options":["SQLite (Recommended)","Postgres"]}',
      isError: true,
      durationMs: 0,
    };
  }
  const answered: { question: string; answer: string }[] = [];
  try {
    for (const prompt of prompts) {
      const answer = await wait(prompt.question, prompt.options, {
        allowOther: true,
        allowKeepChatting: true,
        ...(prompt.optionPreviews && { optionPreviews: prompt.optionPreviews }),
      });
      answered.push({ question: prompt.question, answer });
      if (ASK_USER_STOP_ANSWERS.has(answer)) break;
    }
  } catch (err: unknown) {
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'ask_user: error waiting for user input',
    );
    return {
      callId,
      name,
      output: `Error waiting for user input: ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
      durationMs: 0,
    };
  }
  const output =
    answered.length === 1
      ? `User selected: ${answered[0]!.answer}`
      : answered
          .map((entry) => `Q: ${entry.question}\nUser selected: ${entry.answer}`)
          .join('\n\n');
  return { callId, name, output, isError: false, durationMs: 0 };
}

/**
 * Non-blocking counterpart of ask_user: the turn ends normally and the user gets
 * buttons under the reply. Nothing waits, so there is nothing to time out.
 */
export class SuggestNextStepTool implements Tool {
  readonly name = NEXT_STEP_TOOL;
  readonly role = 'manager' as const;
  readonly description =
    'Offer the user their next decision as buttons under your reply, without waiting. Call it just before your final answer whenever the work leaves a choice to the user (apply a fix, pick an approach, continue, commit). A click sends that label back as their next message; they can also ignore the buttons and type. Put your recommendation first. Use ask_user instead only when you cannot continue this turn without the answer.';
  readonly inputSchema = {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        maxLength: NEXT_STEP_MAX_QUESTION_LENGTH,
        description: 'The one pending decision, as a short question that stands on its own',
      },
      options: {
        type: 'array',
        items: { type: 'string', maxLength: NEXT_STEP_MAX_LABEL_LENGTH },
        minItems: 1,
        maxItems: NEXT_STEP_MAX_OPTIONS,
        description:
          '1-3 button labels of a few words each, in the user\'s voice, recommended first. Example: ["Yes, fix it", "Not now"]',
      },
    },
    required: ['question', 'options'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const parsed =
      ctx.callerRole === 'manager'
        ? parseNextStep(call.input)
        : { ok: false as const, error: 'only this chat’s manager can offer next-step buttons' };
    return {
      callId: call.id,
      name: this.name,
      output: parsed.ok
        ? 'The buttons will appear under your reply. Now write your final answer and end the turn. Do not repeat the question or list the options in it.'
        : `Error: ${parsed.error}`,
      isError: !parsed.ok,
      durationMs: 0,
    };
  }
}

export class AskUserTool implements Tool {
  readonly name = 'ask_user';
  readonly role = 'manager' as const;
  readonly description = ASK_USER_DESCRIPTION;
  readonly inputSchema = ASK_USER_INPUT_SCHEMA;

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    if (!ctx.waitForUserInput) {
      return {
        callId: call.id,
        name: this.name,
        output: 'Error: User input system not available in this context.',
        isError: true,
        durationMs: 0,
      };
    }
    return runAskUser(call.id, this.name, call.input, ctx.waitForUserInput);
  }
}

/**
 * Tool for the Manager to delegate a task to a specialist worker (coder agent).
 * Sub-agents run only when the manager explicitly calls this tool—never automatically.
 */
export class DelegateToWorkerTool implements Tool {
  readonly name = 'delegate_to_worker';
  /** Any role: the manager delegates, and a worker may delegate one level further
   *  (see MAX_DELEGATION_DEPTH). The host grant decides who actually can. */
  readonly role = 'any' as const;
  readonly description =
    'Delegate a task to a specialist worker (sub-agent) only when you have explicitly decided that the task needs one. ' +
    "Honor any user instruction about how many sub-agents to spawn or which models they should use. Choose each worker model consciously: omit model to inherit your current provider and model, pass model as provider:model to use any connected, chat-capable model, or pass exactly 'auto' to choose the user's category pool for this domain. The host rejects an unconnected explicit model and lists the closest connected ones. " +
    'Manager calls start in the background by default (wait:false). Use the returned agentId to join early with wait_for_agents, or continue while the host reports results. Use wait:true when the next step needs this result immediately. Omit completionNotification to follow project settings (initially per_agent). Choose count with completionCount for batches, or all_done to report together. Use a shared completionGroupId to scope reminders. ' +
    'compare.groupId runs the same task again under another model: send N calls with the same task, different models, worktree:true and one shared groupId; use completionNotification all_done when their results should come back together, and request_critic_review with that compareGroupId ranks them. Offer a comparison to the user for a large or ambiguous task before starting one. ' +
    'Provide a clear, self-contained task description and the most accurate domain hint.';
  readonly inputSchema = {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'Clear task description for the worker' },
      domain: { type: 'string', description: 'Optional: ui | backend | general | test | review' },
      workerSkills: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Exact installed skill names required for the worker. Missing or conflicting skills block execution.',
      },
      model: {
        type: 'string',
        description:
          'Optional worker model. Omit to inherit your current provider and model. Pass provider:model for any connected, chat-capable model, or exactly "auto" to use the domain pool default. An unconnected explicit model is rejected with the closest connected matches.',
      },
      reasoningLevel: {
        type: 'string',
        enum: ['low', 'medium', 'high', 'xhigh'],
        description: 'Optional reasoning effort for this worker turn.',
      },
      worktree: {
        type: 'boolean',
        description:
          'Whether this worker gets its own Git worktree, which starts from the last commit and cannot see uncommitted work. Use false for read-only research, a single focused edit, or work that depends on uncommitted changes in the chat checkout; true for parallel or risky edits. Required unless the chat Worktree setting is Always or Never, which overrides it. Compare attempts must use true.',
      },
      wait: {
        type: 'boolean',
        description:
          'Default false for managers. Return immediately with an agentId and deliver the result later. Set true to wait for the worker result in this call. Nested workers wait for their children.',
      },
      completionNotification: {
        type: 'string',
        enum: ['per_agent', 'count', 'all_done'],
        description:
          'For wait:false only. Report each finish, every completionCount results, or after all workers in this chat or completionGroupId finish.',
      },
      completionCount: {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        description: 'Batch size for count. Any last partial batch is reported automatically.',
      },
      completionGroupId: {
        type: 'string',
        minLength: 1,
        maxLength: 64,
        description: 'Shared reminder group token, independent of model comparisons.',
      },
      compare: {
        type: 'object',
        description:
          'Group this attempt with other attempts at the same task under different models. request_critic_review can rank the group; use completionNotification all_done when the attempts should be reported together.',
        properties: {
          groupId: {
            type: 'string',
            minLength: 1,
            maxLength: 64,
            description:
              'Short token shared by every attempt in one comparison, e.g. "auth-models".',
          },
        },
        required: ['groupId'],
        additionalProperties: false,
      },
      fallbacks: {
        type: 'array',
        maxItems: 20,
        description:
          'Ordered fallback models tried only when the primary worker fails because its provider is unavailable or rate limited. Each step may set its own reasoning level.',
        items: {
          type: 'object',
          properties: {
            provider: { type: 'string', description: 'Provider name, e.g. anthropic or openai.' },
            model: {
              type: 'string',
              description: 'Fallback model id. A legacy provider:model string is also accepted.',
            },
            reasoningLevel: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'] },
            label: { type: 'string', description: 'Optional display name for this step.' },
          },
          required: ['model'],
          additionalProperties: false,
        },
      },
      criticSkills: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Exact installed skills required for the independent critic, in addition to verification guidance.',
      },
    },
    required: ['task'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const { task, domain, model, reasoningLevel, worktree } = call.input as {
      task: string;
      domain?: string;
      model?: string;
      reasoningLevel?: string;
      worktree?: boolean;
    };
    // Current `{provider, model, reasoningLevel, label}` steps and the legacy
    // `{ model: 'provider:model' }` form both normalize to the chain step type.
    const fallbacks = Array.isArray(call.input.fallbacks)
      ? toAgentFallbackSteps(call.input.fallbacks)
      : undefined;
    if (!task || typeof task !== 'string' || !task.trim()) {
      return {
        callId: call.id,
        name: this.name,
        output: 'Error: task is required.',
        isError: true,
        durationMs: 0,
      };
    }
    // Managers can keep working. Nested delegations are joined by the parent
    // worker, and legacy bindings without a role keep their blocking contract.
    const wantsReminder =
      call.input.completionNotification !== undefined ||
      call.input.completionCount !== undefined ||
      call.input.completionGroupId !== undefined;
    const wait =
      call.input.wait === undefined
        ? ctx.callerRole !== 'manager' && !wantsReminder
        : call.input.wait;
    const { completionCount } = call.input;
    const completionNotification =
      call.input.completionNotification === undefined
        ? completionCount !== undefined
          ? 'count'
          : undefined
        : call.input.completionNotification;
    const completionGroupId = normalizeCompareGroupId(call.input.completionGroupId);
    if (
      typeof wait !== 'boolean' ||
      (completionNotification !== undefined &&
        completionNotification !== 'per_agent' &&
        completionNotification !== 'count' &&
        completionNotification !== 'all_done') ||
      (completionCount !== undefined &&
        (typeof completionCount !== 'number' ||
          !Number.isInteger(completionCount) ||
          completionCount < 1 ||
          completionCount > 50 ||
          completionNotification !== 'count')) ||
      (call.input.completionGroupId !== undefined && !completionGroupId) ||
      (wait && (completionNotification !== undefined || completionGroupId))
    ) {
      return {
        callId: call.id,
        name: this.name,
        output:
          'Error: use wait:false for completionNotification (per_agent, count or all_done). Only count accepts completionCount (integer 1–50). completionGroupId must be a 1–64 character token.',
        isError: true,
        durationMs: 0,
      };
    }
    let compareGroupId: string | undefined;
    if (call.input.compare !== undefined) {
      const compare = call.input.compare as { groupId?: unknown } | null;
      compareGroupId = normalizeCompareGroupId(compare?.groupId);
      if (!compareGroupId) {
        return {
          callId: call.id,
          name: this.name,
          output: 'Error: compare.groupId must be a 1-64 character token such as "auth-models".',
          isError: true,
          durationMs: 0,
        };
      }
      if (worktree === false) {
        return {
          callId: call.id,
          name: this.name,
          output:
            'Error: compare attempts need worktree:true so parallel attempts cannot overwrite each other in one checkout.',
          isError: true,
          durationMs: 0,
        };
      }
    }
    if (!ctx.delegateToWorker) {
      const role = ctx.callerRole ?? 'unknown';
      // Plan mode is a planning posture, not a delegation veto. A manager may
      // delegate investigation while planning; only the host grant controls
      // whether delegation is bound at all.
      const reason =
        role === 'worker'
          ? 'workers at the maximum delegation depth cannot start sub-agents'
          : role !== 'manager'
            ? `caller role is '${role}' (delegation requires the manager or a worker below the depth limit)`
            : 'no host delegation grant is bound to this session';
      return {
        callId: call.id,
        name: this.name,
        output: `Error: Delegation not available in this context (${reason}).`,
        isError: true,
        durationMs: 0,
      };
    }
    try {
      const skills = normalizeSkillAssignment({
        worker: call.input.workerSkills,
        critic: call.input.criticSkills,
      });
      const result = await ctx.delegateToWorker(
        task.trim(),
        domain,
        skills,
        model,
        reasoningLevel,
        typeof worktree === 'boolean' ? worktree : undefined,
        fallbacks,
        {
          wait,
          ...(completionNotification ? { completionNotification } : {}),
          ...(completionCount !== undefined ? { completionCount } : {}),
          ...(completionGroupId ? { completionGroupId } : {}),
          ...(compareGroupId ? { compareGroupId } : {}),
        },
      );
      // A compare attempt carries a group header before the worker's own marker.
      const failed =
        typeof result === 'string' && /^(\[compare [^\]]*\]\n)?WORKER_FAILED/.test(result);
      return {
        callId: call.id,
        name: this.name,
        output: result,
        isError: failed,
        durationMs: 0,
      };
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'delegate_to_worker: delegation failed',
      );
      return {
        callId: call.id,
        name: this.name,
        output: `Delegation failed: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
        durationMs: 0,
      };
    }
  }
}

/**
 * Join worker agents started with delegate_to_worker wait:false. Finished
 * results are returned here and are not repeated in a later host message.
 */
export class WaitForAgentsTool implements Tool {
  readonly name = 'wait_for_agents';
  readonly role = 'manager' as const;
  readonly description =
    'Join background workers by agentIds or groupId, or omit both for all outstanding workers. Return once count finish (default all) or on timeout. Set wait:false to schedule those reminders and return immediately instead of joining.';
  readonly inputSchema = {
    type: 'object',
    properties: {
      agentIds: {
        type: 'array',
        minItems: 1,
        maxItems: 50,
        items: { type: 'string' },
        description: 'IDs returned by delegate_to_worker. Cannot be combined with groupId.',
      },
      groupId: { type: 'string', minLength: 1, maxLength: 64, description: 'A completionGroupId.' },
      count: { type: 'integer', minimum: 1, maximum: 50 },
      wait: { type: 'boolean', description: 'Default true. Use false to change reminders only.' },
      timeoutSec: {
        type: 'number',
        minimum: 1,
        maximum: 1800,
        description: 'How long to wait before returning. Default 300.',
      },
    },
    additionalProperties: false,
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    if (!ctx.waitForAgents) {
      return {
        callId: call.id,
        name: this.name,
        output: 'Error: wait_for_agents is not available in this context.',
        isError: true,
        durationMs: 0,
      };
    }
    const rawIds = call.input.agentIds;
    if (rawIds !== undefined && !Array.isArray(rawIds)) {
      return {
        callId: call.id,
        name: this.name,
        output: 'Error: agentIds must be an array of strings.',
        isError: true,
        durationMs: 0,
      };
    }
    const agentIds = Array.isArray(rawIds)
      ? rawIds
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          .map((id) => id.trim())
      : undefined;
    const groupId = normalizeCompareGroupId(call.input.groupId);
    const { count, wait } = call.input;
    const timeoutRaw = call.input.timeoutSec;
    if (
      (agentIds && (!agentIds.length || agentIds.length > 50)) ||
      (call.input.groupId !== undefined && (!groupId || agentIds)) ||
      (count !== undefined &&
        (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 50)) ||
      (wait !== undefined && typeof wait !== 'boolean') ||
      (timeoutRaw !== undefined &&
        (typeof timeoutRaw !== 'number' || !Number.isFinite(timeoutRaw) || wait === false))
    ) {
      return {
        callId: call.id,
        name: this.name,
        output:
          'Error: specify agentIds (1–50 IDs) or groupId (one token), count (integer 1–50) and wait (boolean). Use timeoutSec only for a blocking wait.',
        isError: true,
        durationMs: 0,
      };
    }
    const timeoutSec =
      typeof timeoutRaw === 'number' && Number.isFinite(timeoutRaw)
        ? Math.min(1800, Math.max(1, timeoutRaw))
        : undefined;
    try {
      const output = await ctx.waitForAgents({
        ...(agentIds ? { agentIds } : {}),
        ...(groupId ? { groupId } : {}),
        ...(count !== undefined ? { count } : {}),
        ...(wait === false ? { wait } : {}),
        ...(timeoutSec ? { timeoutSec } : {}),
      });
      return { callId: call.id, name: this.name, output, isError: false, durationMs: 0 };
    } catch (err: unknown) {
      return {
        callId: call.id,
        name: this.name,
        output: `wait_for_agents failed: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
        durationMs: 0,
      };
    }
  }
}

/**
 * Tool for Workers to ask the Manager for help or clarification.
 * This will trigger the Manager to perform reasoning or web search.
 */
export class AskManagerTool implements Tool {
  readonly name = 'ask_manager';
  readonly role = 'worker' as const;
  readonly description =
    'Ask the Manager for help, clarification, or professional advice when you are confused. You can also use this to REQUEST that the Manager asks the User a question if you believe user input is required for a project-level decision.';
  readonly inputSchema = {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        description: 'The specific question or problem you need help with',
      },
    },
    required: ['question'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    // The actual execution of this tool is handled as an intercept in KoryManager's loop
    // to allow the Manager to take over. We return a structured signal.
    if (ctx.requestManagerInput) {
      const output = await ctx.requestManagerInput(String(call.input.question ?? ''));
      return { callId: call.id, name: this.name, output, isError: false, durationMs: 0 };
    }
    return {
      callId: call.id,
      name: this.name,
      output: JSON.stringify({
        type: 'INTERVENTION_REQUEST',
        question: call.input.question,
      }),
      isError: false,
      durationMs: 0,
    };
  }
}
