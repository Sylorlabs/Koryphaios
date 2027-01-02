/**
 * Tool results as the Codebuff engine records them, shared by the Freebuff CLI
 * log and the Codebuff SDK: `[{ type: 'json', value }]`, with no error flag. A
 * failure is only visible in the value.
 */
import { KORY_TOOL_ERROR_MARKER } from './freebuff-bridge-timeouts';

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readValue(value: unknown): { output: string; isError: boolean } {
  if (typeof value === 'string') {
    // Freebuff drops MCP's isError, so Kory's bridge marks the text instead.
    return value.startsWith(KORY_TOOL_ERROR_MARKER)
      ? { output: value.slice(KORY_TOOL_ERROR_MARKER.length), isError: true }
      : { output: value, isError: false };
  }
  const result = record(value);
  if (!result) return { output: JSON.stringify(value) ?? '', isError: false };
  const errorMessage = typeof result.errorMessage === 'string' ? result.errorMessage : '';
  const exitCode = typeof result.exitCode === 'number' ? result.exitCode : undefined;
  const isError = !!errorMessage || (exitCode !== undefined && exitCode !== 0);
  const streams = [result.stdout, result.stderr].filter(
    (stream): stream is string => typeof stream === 'string' && stream.length > 0,
  );
  if (exitCode !== undefined)
    return { output: [`Exit code: ${exitCode}`, ...streams].join('\n'), isError };
  if (errorMessage) return { output: [errorMessage, ...streams].join('\n'), isError };
  return { output: JSON.stringify(result, null, 2), isError };
}

export function codebuffToolResult(content: unknown): { output: string; isError: boolean } {
  if (!Array.isArray(content)) return readValue(content ?? '');
  const parts = content.map((part) => {
    const item = record(part);
    if (item?.type === 'json') return readValue(item.value);
    if (item?.type === 'media') return { output: '[media]', isError: false };
    return readValue(part);
  });
  return {
    output: parts.map((part) => part.output).join('\n'),
    isError: parts.some((part) => part.isError),
  };
}
