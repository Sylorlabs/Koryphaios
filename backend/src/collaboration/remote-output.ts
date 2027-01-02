import type { ProviderEvent } from '../providers/types';

/** Credentials are used locally by adapters, never part of the remote contract. */
export function configuredSecretValues(configs: Record<string, unknown>): string[] {
  const values = new Set<string>();
  function visit(value: unknown, secret = false) {
    if (typeof value === 'string' && secret && value.length >= 4) {
      values.add(value);
      values.add(encodeURIComponent(value));
      values.add(JSON.stringify(value).slice(1, -1));
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value))
        visit(child, secret || /key|token|secret|password|authorization|cookie|headers/i.test(key));
    }
  }
  for (const config of Object.values(configs)) visit(config);
  return [...values].sort((a, b) => b.length - a.length);
}

const CREDENTIAL_PATTERNS = [
  /\bBearer\s+[^\s"'<>]+/gi,
  /\b(?:sk|xai|rk|gsk|ghp|gho|github_pat)[-_][A-Za-z0-9_-]{8,}/g,
  /\bAIza[A-Za-z0-9_-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]+ )?PRIVATE KEY-----/g,
];
const ASSIGNED_SECRET =
  /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret)["'\s]*[:=]["'\s]*)[^\s,"'<>]+/gi;
const CREDENTIAL_WORDS = [
  'bearer',
  'AIza',
  'eyJ',
  ...['sk', 'xai', 'rk', 'gsk', 'ghp', 'gho', 'github_pat'].flatMap((word) => [
    `${word}-`,
    `${word}_`,
  ]),
];
const ASSIGNMENT_WORDS = [
  'password',
  ...['api:key', 'access:token', 'refresh:token', 'client:secret'].flatMap((word) =>
    ['', '-', '_'].map((separator) => word.replace(':', separator)),
  ),
];

function redact(text: string, secrets: readonly string[]): string {
  for (const secret of secrets) text = text.split(secret).join('[redacted]');
  for (const pattern of CREDENTIAL_PATTERNS) {
    text = text.replace(pattern, '[redacted]');
  }
  return text.replace(ASSIGNED_SECRET, '$1[redacted]');
}

/** Find the earliest suffix that could grow into one of the redacted forms. */
function credentialTailStart(text: string, secrets: readonly string[]): number {
  let cut = text.length;
  const open = text.match(
    /\b(?:Bearer(?:\s+[^\s"'<>]*)?|(?:sk|xai|rk|gsk|ghp|gho|github_pat)[-_][A-Za-z0-9_-]*|AIza[A-Za-z0-9_-]*|eyJ[A-Za-z0-9_.-]*)$/i,
  );
  const assignment = text.match(
    /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret)["'\s]*(?:[:=]["'\s]*[^\s,"'<>]*)?$/i,
  );
  const privateKey = text.match(/-----BEGIN [A-Z -]*$/);
  cut = Math.min(cut, open?.index ?? cut, assignment?.index ?? cut, privateKey?.index ?? cut);

  // A complete key header can precede arbitrarily many lines. Keep the
  // earliest open block until the closing marker arrives.
  for (const match of text.matchAll(/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/g)) {
    if (!/-----END (?:[A-Z ]+ )?PRIVATE KEY-----/.test(text.slice(match.index + match[0].length))) {
      cut = Math.min(cut, match.index);
      break;
    }
  }

  // ASCII folding preserves offsets in the original input.
  const lowercase = text.replace(/[A-Z]/g, (char) => char.toLowerCase());
  for (const prefix of CREDENTIAL_WORDS) {
    cut = Math.min(cut, partialPrefixStart(lowercase, prefix.toLowerCase(), true));
  }
  for (const prefix of ASSIGNMENT_WORDS) cut = Math.min(cut, partialPrefixStart(lowercase, prefix));
  for (const secret of secrets) cut = Math.min(cut, partialPrefixStart(text, secret));
  return Math.min(cut, partialPrefixStart(text, '-----BEGIN '));
}

function partialPrefixStart(text: string, prefix: string, wordBoundary = false): number {
  let from = Math.max(0, text.length - prefix.length + 1);
  while (from < text.length) {
    const match = text.indexOf(prefix[0] ?? '', from);
    if (match < 0) break;
    if (
      (!wordBoundary || !/\w/.test(text.charAt(match - 1))) &&
      prefix.startsWith(text.slice(match))
    ) {
      return match;
    }
    from = match + 1;
  }
  return text.length;
}

/** Keep a whole recognized secret when it overlaps a held suffix. Redact the
 * emitted prefix independently so a partial redaction cannot release bytes. */
function keepOverlappingSecrets(text: string, cut: number, secrets: readonly string[]): number {
  let previous: number;
  do {
    previous = cut;
    for (const pattern of [...CREDENTIAL_PATTERNS, ASSIGNED_SECRET]) {
      for (const match of text.matchAll(pattern)) {
        if (match.index >= cut) break;
        if (match.index + match[0].length > cut) cut = match.index;
      }
    }
    for (const secret of secrets) {
      const start = text.indexOf(secret, Math.max(0, cut - secret.length + 1));
      if (start >= 0 && start < cut && start + secret.length > cut) cut = start;
    }
  } while (cut < previous);
  return cut;
}

const PUBLIC_FIELDS = [
  'content',
  'thinking',
  'thinkingTokens',
  'started',
  'active',
  'reasoningKind',
  'timeUnknown',
  'durationMs',
  'stepMs',
  'toolCallId',
  'toolName',
  'toolInput',
  'tokensIn',
  'tokensOut',
  'tokensCache',
  'tokensCacheRead',
  'tokensCacheWrite',
  'estimated',
  'billingTokensIn',
  'billingTokensOut',
  'finishReason',
  'filePath',
  'fileContent',
  'fileOldContent',
  'fileOperation',
  'toolOutput',
  'isError',
  'retryAttempt',
  'retryMax',
  'retryDelayMs',
] as const;
const STREAM_FIELDS = ['content', 'thinking', 'toolInput'] as const;
type StreamTail = { event: ProviderEvent; field: (typeof STREAM_FIELDS)[number]; text: string };

/** Whitelist protocol fields and hold text tails so split credential deltas
 * cannot evade redaction. Account IDs, raw config, headers and CLI auth commands
 * are never forwarded. Adapter error text remains host-local. */
export async function* protectRemoteEvents(
  source: AsyncIterable<ProviderEvent>,
  secrets: readonly string[],
): AsyncGenerator<ProviderEvent> {
  const tails = new Map<string, StreamTail>();
  function flush(predicate?: (tail: StreamTail) => boolean): ProviderEvent[] {
    const events: ProviderEvent[] = [];
    for (const [key, tail] of tails) {
      if (predicate && !predicate(tail)) continue;
      if (tail.text) events.push({ ...tail.event, [tail.field]: redact(tail.text, secrets) });
      tails.delete(key);
    }
    return events;
  }
  for await (const event of source) {
    if (event.type === 'cli_commands') continue;
    if (event.type === 'attempt_reset') {
      tails.clear();
    } else if (event.type === 'complete' || event.type === 'error') {
      for (const pending of flush()) yield pending;
    } else if (event.type === 'tool_use_stop') {
      for (const pending of flush(
        ({ event: tail }) => tail.type === 'tool_use_delta' && tail.toolCallId === event.toolCallId,
      )) {
        yield pending;
      }
    } else if (
      event.type === 'content_delta' ||
      event.type === 'thinking_delta' ||
      event.type === 'thinking_stop' ||
      event.type === 'tool_use_start' ||
      event.type === 'tool_executed' ||
      event.type === 'file_edit'
    ) {
      // Move safe text before the next transcript segment. A potential
      // credential must stay withheld across interleaved events.
      for (const pending of flush(
        (tail) =>
          tail.event.type !== 'tool_use_delta' &&
          tail.event.type !== event.type &&
          credentialTailStart(tail.text, secrets) === tail.text.length,
      ))
        yield pending;
    }
    const out: ProviderEvent = { type: event.type };
    for (const field of PUBLIC_FIELDS) {
      const value = event[field];
      if (value === undefined) continue;
      if (typeof value === 'string')
        (out as unknown as Record<string, unknown>)[field] = redact(value, secrets);
      else if (typeof value === 'number' || typeof value === 'boolean')
        (out as unknown as Record<string, unknown>)[field] = value;
    }
    if (event.type === 'error')
      out.error = 'Remote model failed. The host can check its provider diagnostics.';
    if (['content_delta', 'thinking_delta', 'tool_use_delta'].includes(event.type)) {
      for (const field of STREAM_FIELDS) {
        if (typeof event[field] !== 'string') continue;
        const key = `${event.type}:${event.toolCallId ?? ''}:${field}`;
        const text = (tails.get(key)?.text ?? '') + event[field];
        const keepBoundary = /\w$/.test(text) ? text.length - 1 : text.length;
        const cut = keepOverlappingSecrets(
          text,
          Math.min(keepBoundary, credentialTailStart(text, secrets)),
          secrets,
        );
        if (text.length - cut > 64 * 1024)
          throw new Error('Remote output credential buffer exceeded');
        out[field] = redact(text.slice(0, cut), secrets);
        tails.set(key, {
          event: {
            type: event.type,
            ...(out.toolCallId && { toolCallId: out.toolCallId }),
            ...(out.reasoningKind && { reasoningKind: out.reasoningKind }),
          },
          field,
          text: text.slice(cut),
        });
      }
      if (
        !STREAM_FIELDS.some((field) => out[field]) &&
        !out.started &&
        !out.active &&
        out.thinkingTokens === undefined
      )
        continue;
    }
    yield out;
  }
  for (const pending of flush()) yield pending;
}
