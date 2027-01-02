import { recordedToolOutput } from '../recorded-tool';
import type { AcpSessionEvent } from './protocol';

type ToolUpdate = Extract<AcpSessionEvent, { type: 'tool_call_update' }>;

/** Preserve the rendered ACP content and any distinct structured result. */
export function acpToolOutput(content: ToolUpdate['content'], rawOutput: unknown): string {
  const rendered = (content ?? [])
    .map((entry) =>
      typeof entry.content?.text === 'string' ? entry.content.text : recordedToolOutput(entry),
    )
    .join('\n');
  const raw = rawOutput === undefined ? '' : recordedToolOutput(rawOutput);
  if (!rendered) return raw;
  if (!raw || raw === rendered) return rendered;
  // OpenCode sends a successful exit status alongside rendered stdout. It
  // carries no additional output. Keep nonzero status and any other fields.
  if (rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)) {
    const entries = Object.entries(rawOutput);
    if (entries.length === 1 && ['exit', 'exitCode'].includes(entries[0][0]) && entries[0][1] === 0)
      return rendered;
  }
  return `${rendered}\n\n[Raw tool result]\n${raw}`;
}
