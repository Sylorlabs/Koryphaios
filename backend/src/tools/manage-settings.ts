// ManageSettingsTool — lets the manager agent read and change this project's
// agent-behavior settings when the user asks (e.g. "turn off the critic",
// "always allow subagent messaging", "use local web search only").
//
// Scope is deliberately narrow: the validated AgentSettings object that
// mergeAgentSettings() already type/enum/range-checks. Appearance theme/font,
// voice models, and provider credentials are NOT covered here — those live in
// other stores with their own UIs; tell the user to change those in Settings
// rather than guessing at them. Mutations still flow through the normal
// permission pipeline (preset-gated like any other tool).

import {
  loadAgentSettingsForSession,
  mergeAgentSettings,
  saveAgentSettings,
} from '../agent-settings';
import type { Tool, ToolCallInput, ToolCallOutput, ToolContext } from './registry';

/** Settings an agent must never flip on its own say-so, even if asked casually
 *  in passing — these change the security posture for future turns. They need
 *  an explicit user instruction in this chat (the pipeline's approval still
 *  applies on top). Key names must match AgentSettings exactly: `sandbox`
 *  (not `sandboxMode`) is the real nested object, deep-merged by
 *  mergeAgentSettings, so patching `sandbox.mode` would otherwise sail past
 *  a `sandboxMode` blocklist entry. */
const SENSITIVE_KEYS = new Set([
  'permissionMode',
  'sandbox',
  'computerUse',
  'autonomyLimitsEnabled',
  'messagingPermissionsByTier',
  'toolPermissionsByTier',
]);

function projectRoot(ctx: ToolContext): string {
  return ctx.settingsRoot ?? ctx.workingDirectory ?? '.';
}

export class ManageSettingsTool implements Tool {
  readonly name = 'manage_settings';
  readonly role = 'manager' as const;
  readonly description =
    'Read or change this project\'s agent-behavior settings when the user asks you to (e.g. critic mode, goal planning depth, automatic goal driving, local web search mode, subagent messaging permissions, tool allowlists). Use action "get" to read current values, "update" with a patch object to change specific keys. Unknown/invalid keys are ignored by validation. Appearance, fonts, voice models, and provider credentials are not covered — direct the user to Settings for those. Only change settings the user actually requested; mention what you changed.';
  readonly inputSchema = {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['get', 'update'],
        description: 'Read current settings or apply a patch',
      },
      patch: {
        type: 'object',
        description: 'Setting keys to change (update only), e.g. { "criticMode": "off" }',
      },
      keys: {
        type: 'array',
        items: { type: 'string' },
        description: 'Specific keys to return (get only); omit for all',
      },
    },
    required: ['action'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const start = performance.now();
    const done = (output: string, isError = false): ToolCallOutput => ({
      callId: call.id,
      name: this.name,
      output,
      isError,
      durationMs: performance.now() - start,
    });
    try {
      const root = projectRoot(ctx);
      const current = loadAgentSettingsForSession(root, ctx.sessionId);
      const action = call.input.action;

      if (action === 'get') {
        const keys = Array.isArray(call.input.keys)
          ? (call.input.keys as string[])
          : Object.keys(current);
        const picked: Record<string, unknown> = {};
        for (const k of keys) {
          if (k in current) picked[k] = (current as unknown as Record<string, unknown>)[k];
        }
        return done(`Current agent settings:\n${JSON.stringify(picked, null, 2)}`);
      }

      if (action === 'update') {
        const patch = call.input.patch;
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
          return done('Error: action "update" requires a patch object.', true);
        }
        const sensitive = Object.keys(patch).filter((k) => SENSITIVE_KEYS.has(k));
        if (sensitive.length > 0) {
          return done(
            `Refusing to change ${sensitive.join(', ')} from a tool call. Those security-posture settings must be changed explicitly in Settings → Agent behavior. Everything else can be patched here.`,
            true,
          );
        }
        const merged = mergeAgentSettings(current, patch);
        const applied = Object.keys(patch).filter(
          (k) =>
            JSON.stringify((merged as unknown as Record<string, unknown>)[k]) !==
            JSON.stringify((current as unknown as Record<string, unknown>)[k]),
        );
        if (applied.length === 0) {
          return done(
            'No settings changed — the patch keys were unknown, invalid, or already had those values. Use action "get" to see valid keys.',
          );
        }
        saveAgentSettings(root, merged);
        // Summarize keys only: values can be long user content (e.g.
        // managerNotes) that should not be echoed into chat history.
        return done(`Settings updated: ${applied.join(', ')}.`);
      }

      return done(`Error: unknown action "${String(action)}". Use "get" or "update".`, true);
    } catch (err) {
      return done(`Error: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  }
}
