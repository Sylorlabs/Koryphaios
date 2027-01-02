import type { Session, SessionComposerControls } from '@koryphaios/shared';
import { splitProviderKey } from '../providers/provider-key';

/** Only a durable recipient choice authorizes a new peer turn. Historical
 * transcript models and previous human requests are not current picker intent. */
export function recipientComposerSelection(
  session: Session | undefined,
): SessionComposerControls | undefined {
  if (session?.composerControls) return session.composerControls;
  // Compatibility for explicitly configured older manager controls, including
  // new agent-created chats. Never route a bare model via auto selection.
  const legacy = session?.agentOverrides?.managerControls?.['kory-manager'];
  if (!legacy?.model || legacy.model === 'auto') return undefined;
  const route = legacy.provider
    ? { provider: legacy.provider, model: legacy.model }
    : legacy.model.includes(':')
      ? splitProviderKey(legacy.model)
      : undefined;
  if (!route?.provider || !route.model) return undefined;
  return { revision: 0, ...route, reasoningLevel: legacy.reasoningLevel };
}
