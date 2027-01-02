import { describe, expect, test } from 'bun:test';
import { configuredSecretValues, protectRemoteEvents } from '../remote-output';
import type { ProviderEvent } from '../../providers/types';

async function collect(events: ProviderEvent[], secrets: string[]) {
  const result: ProviderEvent[] = [];
  async function* source() {
    for (const event of events) yield event;
  }
  for await (const event of protectRemoteEvents(source(), secrets)) result.push(event);
  return result;
}

describe('remote inference credential boundary', () => {
  test('forwards short narration while the provider is still working', async () => {
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => {
      resume = resolve;
    });
    async function* source(): AsyncGenerator<ProviderEvent> {
      yield { type: 'content_delta', content: 'I found the relevant file. ' };
      await waiting;
      yield { type: 'content_delta', content: 'Opening it now.' };
      yield { type: 'complete' };
    }
    const stream = protectRemoteEvents(source(), []);
    try {
      expect(
        await Promise.race([stream.next(), Bun.sleep(250).then(() => 'buffered')]),
      ).toMatchObject({
        done: false,
        value: { type: 'content_delta', content: 'I found the relevant file. ' },
      });
    } finally {
      resume();
      await stream.return(undefined);
    }
  });

  test('forwards timing metadata and keeps safe trailing text before a tool', async () => {
    const result = await collect(
      [
        { type: 'thinking_delta', started: true, reasoningKind: 'summary' },
        { type: 'thinking_stop', durationMs: 1250, stepMs: 2000 },
        { type: 'content_delta', content: 'Checking now' },
        { type: 'tool_use_start', toolCallId: 'one', toolName: 'read_file' },
        { type: 'complete' },
      ],
      [],
    );
    const beforeTool = result.slice(
      0,
      result.findIndex((event) => event.type === 'tool_use_start'),
    );
    expect(beforeTool[0]).toEqual({
      type: 'thinking_delta',
      started: true,
      reasoningKind: 'summary',
    });
    expect(beforeTool[1]).toEqual({ type: 'thinking_stop', durationMs: 1250, stepMs: 2000 });
    expect(beforeTool.map((event) => event.content || '').join('')).toBe('Checking now');
  });

  test('holds long login tokens across output boundaries without emitting a prefix', async () => {
    const token = 'a'.repeat(5000);
    const events: ProviderEvent[] = [];
    const text = `Normal output. Bearer ${token}`;
    for (let offset = 0; offset < text.length; offset += 73)
      events.push({ type: 'content_delta', content: text.slice(offset, offset + 73) });
    events.push({ type: 'complete' });
    const result = await collect(events, []);
    expect(result.map((event) => event.content || '').join('')).toBe('Normal output. [redacted]');
  });
  test('redacts host keys and header values split across streamed deltas', async () => {
    const key = 'host-opaque-api-credential-12345';
    const auth = 'host-opaque-login-credential-54321';
    const secrets = configuredSecretValues({
      openai: { apiKey: key, headers: { 'x-custom-auth': auth } },
    });
    const result = await collect(
      [
        { type: 'content_delta', content: `Reply ${key.slice(0, 14)}` },
        { type: 'usage_update', tokensIn: 42, accountId: 'host-private-account' },
        { type: 'content_delta', content: `${key.slice(14)} and ${auth}` },
        { type: 'complete', finishReason: 'end_turn' },
      ],
      secrets,
    );
    expect(JSON.stringify(result)).not.toContain(key);
    expect(JSON.stringify(result)).not.toContain(auth);
    expect(JSON.stringify(result)).not.toContain('host-private-account');
    expect(
      result
        .filter((event) => event.type === 'content_delta')
        .map((event) => event.content)
        .join(''),
    ).toBe('Reply [redacted] and [redacted]');
  });

  test('drops arbitrary auth/config fields and raw provider errors while retaining useful output', async () => {
    const result = await collect(
      [
        {
          type: 'content_delta',
          content: 'A useful answer.',
          apiKey: 'extra-secret',
          credentials: { token: 'hidden' },
        } as ProviderEvent,
        { type: 'error', error: 'Login failed with password=provider-secret' },
        { type: 'cli_commands', cliCommands: [{ name: 'login', description: 'token=cli-secret' }] },
      ],
      [],
    );
    const encoded = JSON.stringify(result);
    expect(encoded).not.toContain('extra-secret');
    expect(encoded).not.toContain('hidden');
    expect(encoded).not.toContain('provider-secret');
    expect(encoded).not.toContain('cli-secret');
    expect(encoded).toContain('A useful answer.');
    expect(encoded).toContain('host can check');
  });

  test('retains retry progress while withholding host-side failure detail', async () => {
    const result = await collect(
      [
        {
          type: 'retry_scheduled',
          retryAttempt: 1,
          retryMax: 2,
          retryDelayMs: 750,
          retryReason: 'provider host detail',
        },
      ],
      [],
    );
    expect(result).toEqual([
      { type: 'retry_scheduled', retryAttempt: 1, retryMax: 2, retryDelayMs: 750 },
    ]);
  });

  test('discards withheld text from an interrupted attempt on reset', async () => {
    const result = await collect(
      [
        { type: 'content_delta', content: 'Interrupted. Bearer ' },
        { type: 'attempt_reset' },
        { type: 'content_delta', content: 'Reconnected successfully.' },
        { type: 'complete' },
      ],
      [],
    );
    expect(result).toEqual([
      { type: 'content_delta', content: 'Interrupted. ' },
      { type: 'attempt_reset' },
      { type: 'content_delta', content: 'Reconnected successfully.' },
      { type: 'complete' },
    ]);
  });

  test('does not leak recognized login tokens when streamed in small pieces', async () => {
    const text = 'Bearer abcdef1234567890-private-login-token';
    const events: ProviderEvent[] = [...text].map((content) => ({
      type: 'content_delta',
      content,
    }));
    events.push({ type: 'complete' });
    const result = await collect(events, []);
    const content = result.map((event) => event.content || '').join('');
    expect(content).toBe('[redacted]');
  });

  test.each([
    { input: 'İBearer abcdef1234567890', expected: 'İ[redacted]' },
    { input: 'password = "synthetic-pass"', expected: 'password = "[redacted]"' },
    {
      input: 'key sk-fixture1234 and token eyJtest.segment.signature',
      expected: 'key [redacted] and token [redacted]',
    },
    {
      input: '-----BEGIN RSA PRIVATE KEY-----\nsynthetic\n-----END RSA PRIVATE KEY-----',
      expected: '[redacted]',
    },
    { input: 'some phrase opaque-secret-overlap', expected: 'some phrase [redacted]-overlap' },
  ])(
    'protects recognizable credential forms split at every character',
    async ({ input, expected }) => {
      const events: ProviderEvent[] = [...input].map((content) => ({
        type: 'content_delta',
        content,
      }));
      const output = await collect(events, ['opaque-secret', 'overlapping-secret']);
      expect(output.map((event) => event.content || '').join('')).toBe(expected);
    },
  );
});
