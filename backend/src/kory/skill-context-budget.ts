// Per-turn skill guidance budget helpers — the user's optional skillContextBudget
// setting folded into a `skillSelection` fragment for compilePrompt.
//
// Shared by the manager turn compiler and the CriticService lane; extracted
// from kory/manager.ts so both compile prompts under the same user budget.

import { loadAgentSettingsForSession, type AgentSettings } from '../agent-settings';

/**
 * User-controlled per-turn skill guidance budget. `null` (the default) imposes no
 * limit: the prompt compiler derives the allowance from the authenticated model
 * context window and the capacity the turn actually has left, which already
 * tightens as chat grows. A number caps it explicitly. Returns `undefined` when
 * unset so the compiler applies its window-relative default rather than a fixed
 * internal floor.
 */
export function requestedSkillContextBudget(
  settings: AgentSettings | undefined,
): number | undefined {
  const budget = settings?.skillContextBudget;
  if (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) return undefined;
  return Math.floor(budget);
}

/**
 * `skillSelection` fragment carrying the user's optional per-turn skill budget.
 * When no limit is configured, the compiler still derives the allowance from
 * the model context window, while authored per-skill budget diagnostics stay
 * quiet because those budgets are advisory metadata.
 */
export function skillBudgetSelection(
  projectRoot: string,
  sessionId: string,
): { contextBudget?: number; warnOnAuthoredBudgetOverflow?: boolean } {
  const settings = loadAgentSettingsForSession(projectRoot, sessionId);
  const budget = requestedSkillContextBudget(settings);
  return budget === undefined
    ? { warnOnAuthoredBudgetOverflow: false }
    : { contextBudget: budget, warnOnAuthoredBudgetOverflow: true };
}
