import { describe, expect, test } from 'bun:test';
import {
  buildQoderModel,
  flushPendingQoderTools,
  parseQoderModelList,
  parseQoderStreamLine,
  type PendingQoderTool,
  type QoderStreamRecord,
} from '../qoder-cli';
import type { ProviderEvent } from '../types';

function types(events: readonly ProviderEvent[]): string[] {
  return events.map((event) => event.type);
}

describe('parseQoderStreamLine', () => {
  test('maps an assistant text block to one content delta', () => {
    const events = parseQoderStreamLine({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'hello' }] },
    });
    expect(events).toEqual([{ type: 'content_delta', content: 'hello' }]);
  });

  test('records real reasoning deltas when the CLI reports a thinking block', () => {
    const events = parseQoderStreamLine({
      type: 'assistant',
      message: { content: [{ type: 'thinking', text: 'considering options' }] },
    });
    expect(events).toEqual([{ type: 'thinking_delta', thinking: 'considering options' }]);
  });

  test('ends reasoning before a tool call and merges input with tool_result output', () => {
    const pending = new Map<string, PendingQoderTool>();
    const startEvents = parseQoderStreamLine(
      {
        type: 'tool_call',
        name: 'read_file',
        input: { path: 'src/index.ts' },
        tool_call_id: 'q-1',
      },
      pending,
    );
    expect(types(startEvents)).toEqual(['thinking_stop']);
    expect(pending.size).toBe(1);

    const endEvents = parseQoderStreamLine(
      {
        type: 'tool_result',
        name: 'read_file',
        output: 'export const x = 1;',
        tool_call_id: 'q-1',
      },
      pending,
    );
    expect(types(endEvents)).toEqual(['tool_executed']);
    expect(pending.size).toBe(0);
    const tool = endEvents[0];
    if (tool?.type !== 'tool_executed') throw new Error('expected a tool_executed event');
    expect(tool.toolName.length).toBeGreaterThan(0);
    expect(tool.toolInput).toContain('src/index.ts');
    expect(tool.toolOutput).toBe('export const x = 1;');
    expect(tool.isError).toBe(false);
  });

  test('flushes unclosed tool_call on result so it is not lost', () => {
    const pending = new Map<string, PendingQoderTool>();
    parseQoderStreamLine(
      { type: 'tool_call', name: 'bash', input: { command: 'pwd' }, tool_call_id: 'q-2' },
      pending,
    );
    const resultEvents = parseQoderStreamLine(
      { type: 'result', usage: { input_tokens: 10, output_tokens: 5 } },
      pending,
    );
    expect(types(resultEvents)).toEqual(['tool_executed', 'usage_update', 'complete']);
    expect(pending.size).toBe(0);
    expect(flushPendingQoderTools(pending)).toEqual([]);
  });

  test('records a tool result with its output and error flag', () => {
    const events = parseQoderStreamLine({
      type: 'tool_result',
      name: 'bash',
      output: 'boom',
      is_error: true,
    });
    const tool = events.find((event) => event.type === 'tool_executed');
    if (tool?.type !== 'tool_executed') throw new Error('expected a tool_executed event');
    expect(tool.toolOutput).toContain('boom');
    expect(tool.isError).toBe(true);
  });

  test('maps a result record to usage plus completion', () => {
    const events = parseQoderStreamLine({
      type: 'result',
      usage: { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 20 },
    });
    expect(types(events)).toEqual(['usage_update', 'complete']);
    const usage = events[0];
    if (usage?.type !== 'usage_update') throw new Error('expected a usage_update event');
    expect(usage.tokensIn).toBe(120);
    expect(usage.tokensOut).toBe(45);
    expect(usage.tokensCacheRead).toBe(20);
    expect(usage.estimated).toBe(true);
  });

  test('surfaces a failed result as a single error, not a completion', () => {
    const events = parseQoderStreamLine({
      type: 'result',
      subtype: 'error',
      is_error: true,
      result: 'model rejected the request',
    });
    expect(types(events)).toEqual(['error']);
  });

  test('skips unknown and malformed records without throwing', () => {
    const unknown: QoderStreamRecord = { type: 'session_meta' };
    expect(parseQoderStreamLine(unknown)).toEqual([]);
    expect(parseQoderStreamLine({})).toEqual([]);
  });
});

describe('parseQoderModelList', () => {
  test('parses a JSON model array', () => {
    const models = parseQoderModelList('["claude-sonnet-4-5","gpt-5"]');
    expect(models.map((model) => model.apiModelId)).toEqual(['claude-sonnet-4-5', 'gpt-5']);
    expect(models[0]?.provider).toBe('qoder');
    expect(models[0]?.id).toBe('qoder-claude-sonnet-4-5');
  });

  test('parses a human table and dedupes ids', () => {
    const models = parseQoderModelList('claude-sonnet-4-5 - Claude Sonnet 4.5\nclaude-sonnet-4-5');
    expect(models).toHaveLength(1);
    expect(models[0]?.name).toBe('Claude Sonnet 4.5');
  });

  test('reports an empty catalog instead of inventing models', () => {
    expect(parseQoderModelList('')).toEqual([]);
    expect(parseQoderModelList('No models available for this account')).toEqual([]);
  });

  test('never invents context limits', () => {
    const model = buildQoderModel('gpt-5');
    expect(model.contextWindow).toBe(0);
    expect(model.maxOutputTokens).toBe(0);
  });
});

describe('QoderCliProvider forced refresh cooldown', () => {
  test('surfaces a skipped forced refresh inside the cooldown instead of no-oping silently', async () => {
    const { QoderCliProvider } = await import('../qoder-cli');
    const provider = new QoderCliProvider({ name: 'qoder' } as never);
    (provider as unknown as { modelsRefreshStartedAt: number }).modelsRefreshStartedAt = Date.now();
    provider.refreshModels(true);
    expect(provider.getModelDiscoveryError()).toContain('refreshed moments ago');
    expect(provider.isModelDiscoveryInFlight()).toBe(false);
  });
});
