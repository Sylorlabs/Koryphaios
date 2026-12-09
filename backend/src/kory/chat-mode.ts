/**
 * Which chat modes an agent may change on its own.
 *
 * An agent may tighten a choice (enter Plan) or fill one the user left open
 * (agent mode on Auto), and may undo its own change. It may not undo a choice
 * the user made. The permission preset is deliberately not here: an agent must
 * never be able to widen its own authority.
 */

export type ChatInteractionMode = 'act' | 'plan';
export type ChatAgentMode = 'auto' | 'single' | 'multi';

export interface ChatModeState {
  interactionMode: ChatInteractionMode;
  agentMode: ChatAgentMode;
}

/** What the agent itself changed in this chat, so it can change it back. */
export interface AgentModeChoices {
  plan?: boolean;
  agentMode?: boolean;
}

export interface ChatModeRequest {
  interactionMode?: unknown;
  agentMode?: unknown;
}

export function planChatModeChange(
  current: ChatModeState,
  request: ChatModeRequest,
  choices: AgentModeChoices,
): { change: Partial<ChatModeState>; choices: AgentModeChoices } {
  const { interactionMode, agentMode } = request;
  if (interactionMode === undefined && agentMode === undefined) {
    throw new Error('Provide interactionMode, agentMode, or both.');
  }
  const change: Partial<ChatModeState> = {};
  const next: AgentModeChoices = { ...choices };
  if (interactionMode !== undefined) {
    if (interactionMode !== 'act' && interactionMode !== 'plan') {
      throw new Error('interactionMode must be "act" or "plan".');
    }
    if (interactionMode !== current.interactionMode) {
      if (interactionMode === 'act' && !choices.plan) {
        throw new Error(
          'The user put this chat in Plan mode. Ask them to switch it (suggest_next_step or ask_user).',
        );
      }
      change.interactionMode = interactionMode;
      next.plan = interactionMode === 'plan';
    }
  }
  if (agentMode !== undefined) {
    if (agentMode !== 'auto' && agentMode !== 'single' && agentMode !== 'multi') {
      throw new Error('agentMode must be "auto", "single" or "multi".');
    }
    if (agentMode !== current.agentMode) {
      if (current.agentMode !== 'auto' && !choices.agentMode) {
        throw new Error(
          `The user set this chat to ${current.agentMode}-agent mode. Ask them to change it.`,
        );
      }
      change.agentMode = agentMode;
      next.agentMode = agentMode !== 'auto';
    }
  }
  return { change, choices: next };
}
