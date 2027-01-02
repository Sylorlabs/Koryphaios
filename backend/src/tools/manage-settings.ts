import { chatPreferences, CHAT_PREFERENCES } from '../services/chat-preferences';
import {
  DEVICE_SCOPES,
  SETTINGS_DESCRIPTION,
  SETTINGS_INPUT_SCHEMA,
  type DeviceScope,
} from './manage-settings-schema';
import {
  DEFAULT_AGENT_SETTINGS,
  SETTING_ENUMS,
  SETTINGS_NUMERIC_RANGES,
  type AgentSettings,
  loadAgentSettings,
  loadAgentSettingsForSession,
  mergeAgentSettings,
  saveAgentSettings,
} from '../agent-settings';
import { z } from 'zod/v4';
import { MIN_SKILL_CONTEXT_BUDGET } from '../kory/skills';
import { TOOL_CONTEXT_MODES } from '../tool-context-policy';
import {
  broadcastPreferenceChange,
  describeDevicePreferences,
  devicePreferences,
} from './device-preferences';
import type { Tool, ToolCallInput, ToolCallOutput, ToolContext } from './registry';

// No mutation of grants, confinement or routing authority, even in YOLO.
const EDITABLE = new Set<string>([
  'criticMode',
  'ruleEnforcementLevel',
  'agentExecutionMode',
  'workerCompletionNotification',
  'workerCompletionCount',
  'preferencesEnabled',
  'resumeInterruptedRuns',
  'criticGateEnabled',
  'gateStrictness',
  'intentInterview',
  'goalPlanningDepth',
  'automaticGoalDriving',
  // Legacy designDiscovery/planApproval/modelQualification fields remain
  // persisted, but do not expose them as executable controls until runtime
  // behavior is actually implemented.
  'criticEnforcesPreferences',
  'maxCriticIterations',
  'localWebSearch',
  'multiSourceResearch',
  'contextPruningEnabled',
  'promptCacheColdPrewarmEnabled',
  'promptCacheKeepaliveMode',
  'contextKeepRecentTurns',
  'contextPruneMinChars',
  'contextSelfAwareness',
  'toolContextPolicies',
  'autoCompactEnabled',
  'autoCompactThreshold',
  'reasoningExpandedByDefault',
  'skillContextBudget',
] satisfies (keyof AgentSettings)[]);

function projectOptions() {
  return Object.fromEntries(
    [...EDITABLE].map((name) => {
      const key = name as keyof AgentSettings;
      const range = SETTINGS_NUMERIC_RANGES[key];
      if (range) return [key, { type: 'integer', ...range }];
      if (key === 'toolContextPolicies') return [key, { toolName: TOOL_CONTEXT_MODES }];
      if (key === 'skillContextBudget')
        return [key, { type: 'integer or null', min: MIN_SKILL_CONTEXT_BUDGET, max: 1000000 }];
      return [key, SETTING_ENUMS[key] ?? typeof DEFAULT_AGENT_SETTINGS[key]];
    }),
  );
}

function projectRoot(ctx: ToolContext): string {
  return ctx.settingsRoot ?? ctx.workingDirectory ?? '.';
}

export class ManageSettingsTool implements Tool {
  readonly name = 'manage_settings';
  readonly role = 'manager' as const;
  readonly description = SETTINGS_DESCRIPTION;
  readonly inputSchema = SETTINGS_INPUT_SCHEMA;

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
      const action = call.input.action;

      const scope = call.input.scope;
      if (
        scope !== undefined &&
        scope !== 'project' &&
        scope !== 'chat' &&
        !DEVICE_SCOPES.includes(scope as DeviceScope)
      )
        return done('Unknown scope. Use describe to list available settings.', true);
      if (action === 'describe') {
        const options = Object.fromEntries(
          DEVICE_SCOPES.filter((id) => !scope || id === scope).map((id) => [
            id,
            describeDevicePreferences(id),
          ]),
        );
        return done(
          JSON.stringify({
            project: !scope || scope === 'project' ? projectOptions() : undefined,
            chat: !scope || scope === 'chat' ? CHAT_PREFERENCES : undefined,
            ...options,
          }),
        );
      }

      if (scope && scope !== 'project' && (action === 'get' || action === 'update')) {
        const patch = action === 'update' ? call.input.patch : undefined;
        if (
          action === 'update' &&
          (!patch ||
            typeof patch !== 'object' ||
            Array.isArray(patch) ||
            !Object.keys(patch).length)
        )
          return done('Supply a nonempty patch for update.', true);
        ctx.signal?.throwIfAborted();
        if (scope === 'chat' && Object.hasOwn(call.input, 'sessionId'))
          return done('Chat settings always refer to this chat. Omit sessionId.', true);
        const values =
          scope === 'chat'
            ? await chatPreferences(ctx.sessionId, patch, ctx.signal)
            : await devicePreferences(scope as DeviceScope, patch);
        const keys = call.input.keys;
        const settings =
          action === 'get' && Array.isArray(keys)
            ? Object.fromEntries(Object.entries(values).filter(([key]) => keys.includes(key)))
            : values;
        return done(JSON.stringify({ scope, settings }));
      }

      if (action === 'get') {
        const current = loadAgentSettingsForSession(root, ctx.sessionId);
        const keys = Array.isArray(call.input.keys)
          ? (call.input.keys as string[])
          : Object.keys(current);
        const picked: Record<string, unknown> = {};
        for (const k of keys) {
          if (typeof k !== 'string' || !Object.hasOwn(DEFAULT_AGENT_SETTINGS, k)) continue;
          // Keep free-form notes, shell patterns and nested grant records private.
          if (!EDITABLE.has(k) && typeof current[k as keyof AgentSettings] === 'object') continue;
          picked[k] = current[k as keyof typeof current];
        }
        return done(`Current agent settings:\n${JSON.stringify(picked, null, 2)}`);
      }

      if (action === 'update') {
        const patch = call.input.patch;
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
          return done('Error: action "update" requires a patch object.', true);
        }
        const sensitive = Object.keys(patch).filter(
          (k) => k in DEFAULT_AGENT_SETTINGS && !EDITABLE.has(k),
        );
        if (sensitive.length > 0) {
          return done(
            `Refusing to change ${sensitive.join(', ')} from a tool call. Those security-posture settings must be changed explicitly in Settings → Agent behavior. Use get to inspect the active settings.`,
            true,
          );
        }
        // Never write session overrides (especially YOLO) into project defaults.
        const current = loadAgentSettings(root);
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
        broadcastPreferenceChange('project');
        // Summarize keys only: values can be long user content (e.g.
        // managerNotes) that should not be echoed into chat history.
        return done(`Settings updated: ${applied.join(', ')}.`);
      }

      return done(
        `Error: unknown action "${String(action)}". Use "describe", "get" or "update".`,
        true,
      );
    } catch (err) {
      if (err instanceof z.ZodError)
        return done(
          'Invalid settings. ' +
            err.issues
              .map((i) => i.path.join('.') + ' ' + i.message)
              .join(', ')
              .slice(0, 500),
          true,
        );
      return done(
        err instanceof Error && !('code' in err)
          ? err.message.slice(0, 500)
          : 'Could not update settings.',
        true,
      );
    }
  }
}
