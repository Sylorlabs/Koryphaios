import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import {
  buildHermesModel,
  flushPendingHermesTools,
  parseHermesModelList,
  parseHermesStreamLine,
  type HermesStreamRecord,
  type PendingHermesTool,
} from '../hermes-cli';
import type { ProviderEvent } from '../types';

function types(events: readonly ProviderEvent[]): string[] {
  return events.map((event) => event.type);
}

describe('parseHermesStreamLine', () => {
  test('maps a text event to one content delta', () => {
    const events = parseHermesStreamLine({ type: 'text', text: 'partial answer' });
    expect(events).toEqual([{ type: 'content_delta', content: 'partial answer' }]);
  });

  test('holds tool_use until tool_result arrives and merges input with output', () => {
    const pending = new Map<string, PendingHermesTool>();
    const startEvents = parseHermesStreamLine(
      {
        type: 'tool_use',
        name: 'read_file',
        input: { path: 'README.md' },
        tool_call_id: 'call-a',
      },
      pending,
    );
    expect(types(startEvents)).toEqual(['thinking_stop']);
    expect(pending.size).toBe(1);

    const endEvents = parseHermesStreamLine(
      {
        type: 'tool_result',
        name: 'read_file',
        output: 'file contents',
        duration_ms: 42,
        is_error: false,
        tool_call_id: 'call-a',
      },
      pending,
    );
    expect(types(endEvents)).toEqual(['tool_executed']);
    expect(pending.size).toBe(0);
    const tool = endEvents[0];
    if (tool?.type !== 'tool_executed') throw new Error('expected a tool_executed event');
    expect(tool.toolInput).toContain('README.md');
    expect(tool.toolOutput).toBe('file contents');
    expect(tool.toolCallId).toBe('call-a');
  });

  test('flushes unclosed tool_use on result so it is not lost', () => {
    const pending = new Map<string, PendingHermesTool>();
    parseHermesStreamLine(
      { type: 'tool_use', name: 'bash', input: { command: 'ls' }, tool_call_id: 'call-b' },
      pending,
    );
    const resultEvents = parseHermesStreamLine(
      { type: 'result', exit_code: 0, tokens: { input: 10, output: 5 } },
      pending,
    );
    expect(types(resultEvents)).toEqual(['tool_executed', 'usage_update', 'complete']);
    expect(pending.size).toBe(0);
    expect(flushPendingHermesTools(pending)).toEqual([]);
  });

  test('records a standalone tool_result with output, duration and error flag', () => {
    const events = parseHermesStreamLine({
      type: 'tool_result',
      name: 'bash',
      output: 'exit 1',
      duration_ms: 42,
      is_error: true,
      tool_call_id: 'call-a',
    });
    expect(types(events)).toEqual(['tool_executed']);
    const tool = events[0];
    if (tool?.type !== 'tool_executed') throw new Error('expected a tool_executed event');
    expect(tool.toolOutput).toContain('exit 1');
    expect(tool.isError).toBe(true);
  });

  test('maps a result envelope to usage plus completion', () => {
    const events = parseHermesStreamLine({
      type: 'result',
      session_id: 's-1',
      exit_code: 0,
      text: 'done',
      tokens: { input: 300, output: 75, total: 375, cache_read: 50, cache_write: 10 },
    });
    expect(types(events)).toEqual(['usage_update', 'complete']);
    const usage = events[0];
    if (usage?.type !== 'usage_update') throw new Error('expected a usage_update event');
    expect(usage.tokensIn).toBe(300);
    expect(usage.tokensOut).toBe(75);
    expect(usage.tokensCacheRead).toBe(50);
    expect(usage.tokensCacheWrite).toBe(10);
    expect(usage.estimated).toBe(true);
  });

  test('surfaces a failed result as an error instead of a completion', () => {
    const events = parseHermesStreamLine({
      type: 'result',
      exit_code: 1,
      error: 'provider refused the turn',
      tokens: { input: 10, output: 0 },
    });
    expect(types(events)).toEqual(['usage_update', 'error']);
  });

  test('skips init records, unknown records and malformed payloads without throwing', () => {
    expect(parseHermesStreamLine({ type: 'system', subtype: 'init', model: 'x' })).toEqual([]);
    expect(parseHermesStreamLine({ type: 'mystery' })).toEqual([]);
    expect(parseHermesStreamLine({})).toEqual([]);
  });

  test('never fabricates reasoning: the protocol has no thinking event', () => {
    const records: HermesStreamRecord[] = [
      { type: 'text', text: 'thinking out loud in the answer' },
      { type: 'tool_use', name: 'bash', input: {} },
      { type: 'tool_result', name: 'bash', output: 'ok' },
      { type: 'result', exit_code: 0, tokens: { input: 1, output: 1 } },
    ];
    const emitted = records.flatMap((record) => parseHermesStreamLine(record));
    expect(emitted.some((event) => event.type === 'thinking_delta')).toBe(false);
  });
});

describe('parseHermesModelList', () => {
  test('parses a JSON catalog', () => {
    const models = parseHermesModelList('{"models":[{"id":"anthropic/claude-sonnet-4"}]}');
    expect(models.map((model) => model.apiModelId)).toEqual(['anthropic/claude-sonnet-4']);
    expect(models[0]?.provider).toBe('hermes');
    expect(models[0]?.id).toBe('hermes-anthropic/claude-sonnet-4');
  });

  test('parses a human listing and dedupes', () => {
    const models = parseHermesModelList('* openai/gpt-5 - GPT-5\nopenai/gpt-5');
    expect(models).toHaveLength(1);
    expect(models[0]?.name).toBe('GPT-5');
  });

  test('reports an empty catalog instead of inventing models', () => {
    expect(parseHermesModelList('')).toEqual([]);
    expect(parseHermesModelList('usage: hermes models')).toEqual([]);
  });

  test('never invents context limits', () => {
    const model = buildHermesModel('openai/gpt-5');
    expect(model.contextWindow).toBe(0);
    expect(model.maxOutputTokens).toBe(0);
  });
});

describe('detectHermesCliLogin via auth.json', () => {
  // These tests exercise the relogin_required path using a real temp directory.
  const { mkdtempSync, writeFileSync, mkdirSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');

  let origHome: string | undefined;
  let tmpHome: string;

  beforeEach(() => {
    origHome = process.env.HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'hermes-test-'));
    mkdirSync(join(tmpHome, '.hermes'), { recursive: true });
    // config.yaml must exist for the base detection to pass.
    writeFileSync(join(tmpHome, '.hermes', 'config.yaml'), 'version: 1\n');
    process.env.HOME = tmpHome;
    delete process.env.HERMES_API_KEY;
  });

  afterEach(() => {
    process.env.HOME = origHome!;
  });

  test('returns true when auth.json has no last_auth_error', () => {
    const { detectHermesCliLogin } = require('../auth-utils');
    const authData = {
      version: 1,
      active_provider: 'nous',
      providers: { nous: { client_id: 'x', token_type: 'Bearer' } },
    };
    writeFileSync(join(tmpHome, '.hermes', 'auth.json'), JSON.stringify(authData));
    expect(detectHermesCliLogin()).toBe(true);
  });

  test('returns false when active provider has relogin_required:true', () => {
    const { detectHermesCliLogin } = require('../auth-utils');
    const authData = {
      version: 1,
      active_provider: 'nous',
      providers: {
        nous: {
          client_id: 'x',
          last_auth_error: { relogin_required: true, code: 'invalid_grant' },
        },
      },
    };
    writeFileSync(join(tmpHome, '.hermes', 'auth.json'), JSON.stringify(authData));
    expect(detectHermesCliLogin()).toBe(false);
  });

  test('returns true when a different provider has relogin_required but active is clean', () => {
    const { detectHermesCliLogin } = require('../auth-utils');
    const authData = {
      version: 1,
      active_provider: 'nous',
      providers: {
        nous: { client_id: 'x', token_type: 'Bearer' },
        other: { last_auth_error: { relogin_required: true } },
      },
    };
    writeFileSync(join(tmpHome, '.hermes', 'auth.json'), JSON.stringify(authData));
    expect(detectHermesCliLogin()).toBe(true);
  });

  test('returns true when auth.json is malformed (fall-through safety)', () => {
    const { detectHermesCliLogin } = require('../auth-utils');
    writeFileSync(join(tmpHome, '.hermes', 'auth.json'), 'not valid json {{');
    expect(detectHermesCliLogin()).toBe(true);
  });
});

describe('HermesCliProvider forced refresh cooldown', () => {
  test('surfaces a skipped forced refresh inside the cooldown instead of no-oping silently', async () => {
    const { HermesCliProvider } = await import('../hermes-cli');
    const provider = new HermesCliProvider({ name: 'hermes' } as never);
    (provider as unknown as { modelsRefreshStartedAt: number }).modelsRefreshStartedAt = Date.now();
    provider.refreshModels(true);
    expect(provider.getModelDiscoveryError()).toContain('refreshed moments ago');
    expect(provider.isModelDiscoveryInFlight()).toBe(false);
  });
});
