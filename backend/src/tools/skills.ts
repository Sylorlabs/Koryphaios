import { previewBlockReason } from '../kory/skill-preview';
import { listSkills, type SkillSource } from '../kory/skills';
import type { Tool, ToolCallInput, ToolCallOutput, ToolContext } from './registry';

const MAX_DETAIL_CHARS = 24_000;

/** Whether a tool result still in these messages carries this skill text. A
 *  pruned, summarized, or dropped result no longer matches, so it can be sent
 *  again. */
export function toolResultsContain(
  messages: readonly { role: string; content: unknown }[],
  detail: string,
): boolean {
  if (!detail) return false;
  return messages.some((message) => {
    if (message.role !== 'tool' || typeof message.content !== 'string') return false;
    try {
      const output = (JSON.parse(message.content) as { output?: unknown }).output;
      return typeof output === 'string' && output.includes(detail);
    } catch {
      return false;
    }
  });
}

const loadsInFlight = new WeakMap<object, Map<string, unknown>>();

/** The "is it already there?" pair for one agent's context. `owner` is any
 *  object that lives as long as that context does. A load also counts until the
 *  next assistant message, which covers a second call made before the first
 *  result is appended, and a CLI whose messages the host never sees. */
export function skillContextControls(input: {
  owner: object;
  messages?: () => readonly { role: string; content: unknown }[];
  fullInPrompt?: (skill: string) => boolean;
}): Required<Pick<ToolContext, 'isSkillInContext' | 'onSkillDetailLoaded'>> {
  const mark = (): unknown =>
    input.messages?.().findLast((message) => message.role === 'assistant') ?? input.owner;
  return {
    isSkillInContext: (skill, detail) =>
      input.fullInPrompt?.(skill) === true ||
      toolResultsContain(input.messages?.() ?? [], detail) ||
      loadsInFlight.get(input.owner)?.get(detail) === mark(),
    onSkillDetailLoaded: (_skill, detail) => {
      const loads = loadsInFlight.get(input.owner) ?? new Map<string, unknown>();
      loadsInFlight.set(input.owner, loads.set(detail, mark()));
    },
  };
}

/** Read-only progressive disclosure for a skill already installed locally. */
export class LoadSkillDetailTool implements Tool {
  readonly name = 'load_skill_detail';
  readonly role = 'any' as const;
  readonly description =
    'Load the full instructions for an active local Koryphaios skill when the compact system-prompt representation omitted detail needed for the current task. If the skill is already in your context, this returns a short reminder instead of re-pasting it; use remind_of_skill for that case. This is read-only and never grants tools, scripts, network access, or broader authority.';
  readonly inputSchema = {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Exact active skill name from the prompt manifest.' },
      source: {
        type: 'string',
        enum: ['personal', 'project'],
        description: 'Required only when both personal and project copies exist.',
      },
      reload: {
        type: 'boolean',
        description: 'Set only if you were told it is already loaded but can no longer see it.',
      },
    },
    required: ['name'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const name = typeof call.input.name === 'string' ? call.input.name.trim() : '';
    const source =
      call.input.source === 'personal' || call.input.source === 'project'
        ? (call.input.source as SkillSource)
        : undefined;
    const candidates = listSkills(ctx.workingDirectory).filter(
      (skill) =>
        skill.state === 'active' && skill.name === name && (!source || skill.source === source),
    );
    if (!name || candidates.length === 0) {
      return this.result(call, `No active local skill named ${name || '(empty)'}.`, true);
    }
    if (candidates.length > 1) {
      return this.result(
        call,
        `Skill ${name} has personal and project copies. Retry with source set explicitly.`,
        true,
      );
    }
    const skill = candidates[0];
    const previewDenied = previewBlockReason(ctx.settingsRoot ?? ctx.workingDirectory, skill);
    if (previewDenied) return this.result(call, `V0.5 Preview blocked: ${previewDenied}`, true);
    // SkillRevision carries both `instructions` (the rendered full-text
    // guidance) and `content` (the raw SKILL.md source). Prefer the rendered
    // instructions; fall back to raw content if instructions are empty.
    const full = skill.instructions?.trim() || skill.content || '';
    const content = full.slice(0, MAX_DETAIL_CHARS);
    if (call.input.reload !== true && ctx.isSkillInContext?.(skill.name, content)) {
      return this.result(call, skillReminderText(skill), false);
    }
    // The full text now lives in this agent's context as a tool result. The
    // host records it so the skill feeder feeds this skill as a reminder
    // pointer instead of re-stuffing the same guidance on later turns. The
    // tracking is cleared when compaction, pruning, or a context shrink
    // removes the result from the live context.
    try {
      ctx.onSkillDetailLoaded?.(skill.name, content);
    } catch {
      // Tracking is an optimization, never a delivery failure.
    }
    return this.result(
      call,
      `# ${skill.name} (${skill.source})\nRevision: ${skill.hash}\n${content}${content.length < full.length ? '\n\n[Full detail truncated at the read-only tool limit.]' : ''}`,
      false,
    );
  }

  private result(call: ToolCallInput, output: string, isError: boolean): ToolCallOutput {
    return { callId: call.id, name: this.name, output, isError, durationMs: 0 };
  }
}

/** Short pointer back at a skill whose full text is already in context. Shared
 * by `load_skill_detail` (already-loaded short-circuit) and `remind_of_skill`
 * so both surfaces return the same reminder and never re-paste the body. */
export function skillReminderText(skill: { name: string; source: string; hash: string }): string {
  return [
    `Reminder: ${skill.name} (${skill.source}) is already in your context in full.`,
    `Revision: ${skill.hash}. Follow the copy loaded earlier in this conversation; it has not been removed.`,
    `If you can no longer see it, call load_skill_detail with reload=true.`,
  ].join('\n');
}

/**
 * Cheap re-point at a skill already in the live context. Returns a short
 * reminder (name, revision, where it was loaded) with NO body re-paste, so an
 * agent that wants to re-anchor on a skill it already holds does not burn a
 * second full invocation. If the skill is not in context, this says so and
 * points at `load_skill_detail` instead of loading it silently.
 */
export class RemindOfSkillTool implements Tool {
  readonly name = 'remind_of_skill';
  readonly role = 'any' as const;
  readonly description =
    'Re-point at a skill whose full instructions are already in your context. Returns a short reminder only - it never re-pastes the skill body. Use load_skill_detail to load a skill you do not yet hold.';
  readonly inputSchema = {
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
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const name = typeof call.input.name === 'string' ? call.input.name.trim() : '';
    const source =
      call.input.source === 'personal' || call.input.source === 'project'
        ? (call.input.source as SkillSource)
        : undefined;
    const candidates = listSkills(ctx.workingDirectory).filter(
      (skill) =>
        skill.state === 'active' && skill.name === name && (!source || skill.source === source),
    );
    if (!name || candidates.length === 0) {
      return this.result(call, `No active local skill named ${name || '(empty)'}.`, true);
    }
    if (candidates.length > 1) {
      return this.result(
        call,
        `Skill ${name} has personal and project copies. Retry with source set explicitly.`,
        true,
      );
    }
    const skill = candidates[0];
    const previewDenied = previewBlockReason(ctx.settingsRoot ?? ctx.workingDirectory, skill);
    if (previewDenied) return this.result(call, `V0.5 Preview blocked: ${previewDenied}`, true);
    const full = skill.instructions?.trim() || skill.content || '';
    const content = full.slice(0, MAX_DETAIL_CHARS);
    if (ctx.isSkillInContext?.(skill.name, content) !== true) {
      return this.result(
        call,
        `${skill.name} is not in your context yet, so there is nothing to remind you of. Call load_skill_detail with name "${skill.name}" to load it first.`,
        true,
      );
    }
    return this.result(call, skillReminderText(skill), false);
  }

  private result(call: ToolCallInput, output: string, isError: boolean): ToolCallOutput {
    return { callId: call.id, name: this.name, output, isError, durationMs: 0 };
  }
}

/**
 * Agent control over the skill feeder. The feeder recompiles skill guidance
 * into the system prompt every turn; this tool lets the agent see what is
 * being fed and refuse a skill it already ate or does not want ("no more
 * feeding of this skill"). Blocks are per chat: they last until the agent
 * unblocks them or the chat is deleted/erased. A block only stops the
 * automatic feeder; it never edits or disables the skill itself.
 */
export class ManageSkillFeedingTool implements Tool {
  readonly name = 'manage_skill_feeding';
  readonly role = 'any' as const;
  readonly description =
    'Control which skills the host feeds into your system prompt. Actions: report (list fed, ' +
    'blocked, and already-in-context skills), block (stop feeding one or more skills — they ' +
    'disappear from future turns unless a selected skill strictly requires one, which then ' +
    'stays a minimal stub), unblock (resume feeding). Use this when a skill keeps reappearing ' +
    'that you have already absorbed or that hurts the current task. Blocks are per chat: they ' +
    'last until you unblock the skill or the chat is deleted or erased.';
  readonly inputSchema = {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['report', 'block', 'unblock'],
        description: 'What to do',
      },
      skills: {
        anyOf: [
          { type: 'array', items: { type: 'string' } },
          { type: 'string', description: 'One skill name, or a JSON array of names as a string' },
        ],
        description: 'Exact skill names (from the prompt manifest) for block/unblock',
      },
      reason: { type: 'string', description: 'Optional why, recorded in the report' },
    },
    required: ['action'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const fail = (output: string): ToolCallOutput => ({
      callId: call.id,
      name: this.name,
      output,
      isError: true,
      durationMs: 0,
    });
    if (!ctx.manageSkillFeeding) {
      return fail(
        'Skill feeding control is not available for this agent. Workers and Critics receive the skills their manager assigned.',
      );
    }
    try {
      return {
        callId: call.id,
        name: this.name,
        output: await ctx.manageSkillFeeding(call.input),
        isError: false,
        durationMs: 0,
      };
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  }
}
