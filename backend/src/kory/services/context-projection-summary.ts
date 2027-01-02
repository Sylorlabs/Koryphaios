import type {ProjectableContextMessage} from '../../cache/context-window-projection';

function stringifyProjectableContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (!block || typeof block !== 'object') return String(block ?? '');
        const item = block as Record<string, unknown>;
        if (item.type === 'text' && typeof item.text === 'string') return item.text;
        if (item.type === 'tool_use') {
          const name = typeof item.toolName === 'string' ? item.toolName : 'tool';
          return `[Tool call: ${name}]`;
        }
        if (item.type === 'tool_result') {
          const name = typeof item.toolName === 'string' ? ` (${item.toolName})` : '';
          const body =
            typeof item.toolOutput === 'string'
              ? item.toolOutput
              : typeof item.text === 'string'
                ? item.text
                : '';
          return `[Tool result${name}]${body ? ` ${body}` : ''}`;
        }
        if (item.type === 'image') return '[Earlier attached image omitted]';
        return '';
      })
      .filter(Boolean)
      .join(' ');
  }
  try {
    return JSON.stringify(content) ?? '';
  } catch {
    return String(content ?? '');
  }
}

/**
 * Deterministic, loss-averse structured handoff used when projecting oversized
 * history into a Freebuff PTY target without spinning up Freebuff PTY sessions
 * just to summarize history (or when an auxiliary API summarizer fails).
 */
export function buildDeterministicProjectionSummary(
  messages: readonly ProjectableContextMessage[],
  priorMemory: string,
  budgetChars: number,
  lane: 'chat' | 'worker' = 'chat',
): string {
  const safeBudget = Math.max(1_200, budgetChars);
  const header =
    '# Model-Switch Context Checkpoint\n\n' +
    (lane==='worker'?
     'Earlier worker messages were condensed locally. Use this as historical evidence. The full thread is unchanged.':
     'Earlier conversation was condensed deterministically without invoking a Freebuff PTY summarizer. ' +
     'The canonical transcript remains intact in session history.');
  const memorySection = priorMemory.trim()
    ? `\n\n## Durable Session Memory\n${priorMemory.trim().slice(0, Math.floor(safeBudget * 0.25))}`
    : '';
  const bodyHeader = '\n\n## Earlier Conversation (Condensed)\n';
  const footer =
    '\n\n## Confidence and Risk\nDeterministic local handoff from canonical history; verify exact file contents before making edits.';
  const availableForEntries = Math.max(
    400,
    safeBudget - header.length - memorySection.length - bodyHeader.length - footer.length,
  );

  const perMessageCap = 420;
  const entries: string[] = [];
  let used = 0;
  // Walk newest-to-oldest so the most relevant recent context prior to the
  // exact tail is preserved verbatim within the budget.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    const role = message.role.toUpperCase();
    const raw = stringifyProjectableContent(message.content).replace(/\s+/g, ' ').trim();
    if (!raw) continue;
    const clipped =
      raw.length > perMessageCap ? `${raw.slice(0, perMessageCap - 1)}…` : raw;
    const line = `- **${role}**: ${clipped}`;
    const cost = line.length + (entries.length > 0 ? 1 : 0);
    if (used + cost > availableForEntries) break;
    entries.unshift(line);
    used += cost;
  }

  const omitted = messages.length - entries.length;
  const omittedNote =
    omitted > 0
      ? `- (${omitted} older message${omitted === 1 ? '' : 's'} omitted from this condensed view)\n`
      : '';
  const body = entries.length > 0 ? `${omittedNote}${entries.join('\n')}` : '- No earlier text messages recorded.';
  return `${header}${memorySection}${bodyHeader}${body}${footer}`;
}
