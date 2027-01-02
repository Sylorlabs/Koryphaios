import { describe, it, expect } from 'bun:test';
import { CursorProvider, parseCursorModelList, shouldStartCursorModelRefresh } from '../cursor';
import { createCliSandbox } from '../replay/__tests__/support';
import { createReplaySpawn } from '../replay/replay-process';
import type { ProviderEvent } from '../types';

describe('Cursor stream-json', () => {
  it('publishes text before completion and reconciles snapshots around tools', async () => {
    const sandbox = createCliSandbox(['cursor-agent'], {
      '.cursor/cli-config.json': '{"authInfo":{"fixture":true}}',
    });
    const assistant = (text: string, extra = {}) => ({
      type: 'assistant',
      message: { content: [{ type: 'text', text }] },
      ...extra,
    });
    const lines = [
      assistant('Reading', { timestamp_ms: 1 }),
      assistant('Reading now.', { timestamp_ms: 2, model_call_id: 'before-tool' }),
      assistant('Reading now.', { timestamp_ms: 2, model_call_id: 'before-tool' }),
      { type: 'tool_call', subtype: 'started', call_id: 'read' },
      { type: 'tool_call', subtype: 'completed', call_id: 'read' },
      assistant(' Done', { timestamp_ms: 3 }),
      assistant(' Done.'),
      { type: 'result', result: 'Reading now. Done.' },
    ];
    const spawnChild = createReplaySpawn(
      (_command, argv) =>
        argv.includes('--list-models')
          ? {
              header: {
                provider: 'cursor',
                cliVersion: 'fixture',
                recordedAt: '',
                argv: [...argv],
              },
              frames: [
                { t: 0, stream: 'stdout', data: '["gpt-5"]\n' },
                { t: 0, stream: 'exit', code: 0 },
              ],
            }
          : argv.includes('--stream-partial-output')
            ? {
                header: {
                  provider: 'cursor',
                  cliVersion: 'fixture',
                  recordedAt: '',
                  argv: [...argv],
                },
                frames: [
                  ...lines.map((line, index) => ({
                    t: index === 0 ? 0 : 500,
                    stream: 'stdout' as const,
                    data: `${JSON.stringify(line)}\n`,
                  })),
                  { t: 500, stream: 'exit', code: 0 },
                ],
              }
            : null,
      { realtime: true },
    );
    try {
      const provider = new CursorProvider({ name: 'cursor' }, spawnChild as never);
      const stream = provider.streamResponse({
        messages: [{ role: 'user', content: 'Inspect the fixture' }],
        model: 'gpt-5',
        capabilityProfile: 'research-only',
        workingDirectory: sandbox.workdir,
      });
      const first = await stream.next();
      expect(first.value).toEqual({ type: 'content_delta', content: 'Reading' });
      expect(spawnChild.calls[0]?.args).toContain('--list-models');
      expect(spawnChild.calls[1]?.args).toContain('gpt-5');
      expect(spawnChild.calls[1]?.child.exitCode).toBeNull();
      const remaining: ProviderEvent[] = [];
      for await (const event of stream) {
        if (event.type !== 'thinking_stop') remaining.push(event);
      }
      expect(remaining).toEqual([
        { type: 'content_delta', content: ' now.' },
        { type: 'content_delta', content: ' Done' },
        { type: 'content_delta', content: '.' },
        { type: 'complete', finishReason: 'end_turn' },
      ]);
    } finally {
      sandbox.dispose();
    }
  });
});

describe('Cursor model refresh lifecycle', () => {
  it('coalesces in-flight and duplicate forced refresh requests', () => {
    expect(
      shouldStartCursorModelRefresh({
        forceRefresh: true,
        inFlight: true,
        lastStartedAt: 0,
        now: 20_000,
      }),
    ).toBe(false);
    expect(
      shouldStartCursorModelRefresh({
        forceRefresh: true,
        inFlight: false,
        lastStartedAt: 15_000,
        now: 20_000,
      }),
    ).toBe(false);
    expect(
      shouldStartCursorModelRefresh({
        forceRefresh: true,
        inFlight: false,
        lastStartedAt: 5_000,
        now: 20_000,
      }),
    ).toBe(true);
    expect(
      shouldStartCursorModelRefresh({
        forceRefresh: false,
        inFlight: false,
        lastStartedAt: 19_999,
        now: 20_000,
      }),
    ).toBe(true);
  });
});

describe('parseCursorModelList', () => {
  it('parses JSON list output', () => {
    expect(parseCursorModelList('["gpt-5", {"id":"gpt-5-codex","name":"GPT 5 Codex"}]')).toEqual([
      {
        id: 'cursor-gpt-5',
        name: 'gpt-5',
        provider: 'cursor',
        apiModelId: 'gpt-5',
        contextWindow: 0,
        maxOutputTokens: 0,
        supportsStreaming: true,
        supportsAttachments: false,
      },
      {
        id: 'cursor-gpt-5-codex',
        name: 'GPT 5 Codex',
        provider: 'cursor',
        apiModelId: 'gpt-5-codex',
        contextWindow: 0,
        maxOutputTokens: 0,
        supportsStreaming: true,
        supportsAttachments: false,
      },
    ]);
  });

  it('parses object with models array', () => {
    expect(
      parseCursorModelList(
        JSON.stringify({
          models: [
            { id: 'grok-beta', name: 'Grok' },
            { id: 'cursor-mini', name: 'Cursor Mini' },
          ],
        }),
      ),
    ).toEqual([
      {
        id: 'cursor-grok-beta',
        name: 'Grok',
        provider: 'cursor',
        apiModelId: 'grok-beta',
        contextWindow: 0,
        maxOutputTokens: 0,
        supportsStreaming: true,
        supportsAttachments: false,
      },
      {
        id: 'cursor-cursor-mini',
        name: 'Cursor Mini',
        provider: 'cursor',
        apiModelId: 'cursor-mini',
        contextWindow: 0,
        maxOutputTokens: 0,
        supportsStreaming: true,
        supportsAttachments: false,
      },
    ]);
  });

  it('parses line-based models output', () => {
    const raw = [
      'Available models:',
      '* gpt-5 (current)',
      '- gpt-4o-mini',
      '1) gpt-5-codex - extra info',
      '• cursor-pro',
      '| gpt-5-mini | text reasoning |',
      'default model: gpt-5-default',
      '',
    ].join('\n');

    expect(parseCursorModelList(raw).map((model) => model.apiModelId)).toEqual([
      'gpt-5',
      'gpt-4o-mini',
      'gpt-5-codex',
      'cursor-pro',
      'gpt-5-mini',
      'gpt-5-default',
    ]);
  });

  it('returns empty list for CLI no-model message', () => {
    expect(parseCursorModelList('No models available for this account.')).toEqual([]);
  });
});

describe('CursorProvider negative model cache contract', () => {
  it('records an empty catalog as a fetched result instead of probing on every read', async () => {
    const sandbox = createCliSandbox(['cursor-agent'], {
      '.cursor/cli-config.json': '{"authInfo":{"fixture":true}}',
    });
    const spawn = createReplaySpawn((_command, argv) => ({
      header: { provider: 'cursor', cliVersion: 'fixture', recordedAt: '', argv: [...argv] },
      frames: [
        { t: 0, stream: 'stderr', data: 'premium\n' },
        { t: 0, stream: 'exit', code: 0 },
      ],
    }));
    try {
      const provider = new CursorProvider({ name: 'cursor' }, spawn as never);
      await Promise.all([provider.refreshModels(), provider.refreshModels(true)]);
      expect(provider.isModelDiscoveryInFlight()).toBe(false);
      expect(provider.getModelDiscoveryError()).toContain('no selectable models');
      for (let i = 0; i < 5; i++) expect(provider.listModels()).toEqual([]);
      expect(spawn.calls.map((c) => c.args)).toEqual([['--list-models']]);
      expect(spawn.calls[0]?.stdin()).toBe('');
    } finally {
      sandbox.dispose();
    }
  });
});
