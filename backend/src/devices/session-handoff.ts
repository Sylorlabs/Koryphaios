/**
 * A session move hands the *conversation* over, not the process.
 *
 * The receiving computer gets a transcript it can treat as its own history plus
 * one instruction for what to do next. It does not get files, run state, or
 * provider credentials: the workspace is re-inspected on the target, and an
 * artifact only travels back through `collect_work`.
 *
 * The transcript is bounded because it becomes a prompt. Newest turns are kept,
 * older ones are dropped with an explicit count so the receiving agent knows the
 * history is partial rather than silently believing it saw everything.
 */

export const HANDOFF_LIMITS = {
  maxMessages: 40,
  maxChars: 24_000,
  maxInstructionChars: 4_000,
} as const;

export interface HandoffMessage {
  role: string;
  content: string;
}

function speaker(role: string): string {
  if (role === 'user') return 'User';
  if (role === 'assistant') return 'Assistant';
  return role ? `(${role})` : 'Message';
}

function renderMessage(message: HandoffMessage): string {
  return `${speaker(message.role)}: ${message.content.trim()}`;
}

export function buildSessionHandoff(input: {
  title: string;
  fromDeviceName: string;
  /** Oldest first, as a conversation reads. */
  messages: readonly HandoffMessage[];
  instruction?: string;
}): string {
  const present = input.messages.filter((message) => message.content.trim().length > 0);
  const candidates = present.slice(-HANDOFF_LIMITS.maxMessages);
  const kept: string[] = [];
  let chars = 0;
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const rendered = renderMessage(candidates[index]!);
    if (chars + rendered.length > HANDOFF_LIMITS.maxChars) break;
    chars += rendered.length + 1;
    kept.push(rendered);
  }
  kept.reverse();
  // Both bounds count as omissions, so a partial history is always stated.
  const dropped = present.length - kept.length;
  const instruction = (input.instruction ?? '').trim().slice(0, HANDOFF_LIMITS.maxInstructionChars);

  const lines = [
    `# Session handed over from ${input.fromDeviceName}`,
    '',
    `This work started on ${input.fromDeviceName}, in the chat "${input.title}". Everything below is that conversation, oldest first. Treat it as your own history: do not restate it, and do not ask the user to repeat any of it.`,
    '',
    '## Transcript',
  ];
  if (dropped > 0) {
    lines.push(`(${dropped} older message${dropped === 1 ? '' : 's'} omitted)`);
  }
  if (kept.length === 0) lines.push('(no earlier messages)');
  else lines.push(...kept);
  lines.push(
    '',
    '## Continue',
    instruction ||
      'Continue the work from where it stopped. Re-inspect the workspace before acting: file state, not this transcript, is authoritative.',
  );
  return lines.join('\n');
}
