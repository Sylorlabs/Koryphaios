import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import type { ProviderName } from '@koryphaios/shared';
import type { Provider, ProviderEvent, ProviderRegistry, StreamRequest } from '../../providers';
import {
  buildDeterministicProjectionSummary,
  CompactionService,
  type CompactionHost,
} from '../services/CompactionService';
import type { ManagerRunHandle, ManagerRunLifecycle } from '../services/ManagerRunLifecycle';
import { SessionRuntimeRegistry } from '../services/SessionRuntime';
import type { InternalMessage } from '../services/TurnRuntime.types';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeCheckpointJson(brief: string): string {
  return JSON.stringify({
    projectBrief: brief,
    decisions: ['Keep cross-provider context intact.'],
    filesAndCodeState: ['backend/src/providers/freebuff-cli.ts updated.'],
    completedWork: ['Phase 1 applied.'],
    activeWork: ['Phase 2 verification.'],
    openIssues: ['None.'],
    nextActions: ['Continue user task.'],
    criticalContext: ['Canonical history untouched.'],
    confidenceAndRisk: 'High confidence.',
    durableMemory: '# Session Memory\n\nProjected cleanly.',
  });
}

function makeOversizedHistory(): InternalMessage[] {
  const messages: InternalMessage[] = [];
  for (let i = 0; i < 40; i += 1) {
    messages.push({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Turn ${i}: ${'detail '.repeat(400)}`,
    });
  }
  return messages;
}

function makeService(options: {
  workingDir: string;
  targetWindow: number;
  statuses: Array<{ name: ProviderName; adapterAvailable: boolean; models: string[] }>;
  resolved: Record<string, Provider>;
}): CompactionService {
  const providers = {
    getStatus: () => options.statuses,
    resolveProvider: (modelId: string, name?: ProviderName) =>
      name ? options.resolved[name] : undefined,
  } as unknown as ProviderRegistry;

  const host: CompactionHost = {
    tryBeginSessionRun: () => true,
    endSessionRun: () => {},
    sessionStore: () => undefined,
    messageStore: () => undefined,
    getActiveSession: async () => undefined,
    updateWorkflowState: async () => undefined,
    resolveSessionWorkingDirectory: async () => options.workingDir,
    resolveEffectiveSessionContextWindow: () => ({
      contextWindow: options.targetWindow,
      contextKnown: true,
    }),
    recordPostCompactionUsage: async () => true,
    emitWSMessage: () => {},
    emitError: () => {},
    isSessionErased: () => false,
  };

  return new CompactionService({
    providers,
    runtimes: new SessionRuntimeRegistry(),
    runLifecycle: {} as ManagerRunLifecycle,
    runContext: new AsyncLocalStorage<ManagerRunHandle>(),
    host,
  });
}

describe('Freebuff projection compaction decoupling (Phase 2)', () => {
  it('keeps a recent answer and exact result locator when a tool result alone exceeds the smaller window', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kory-projected-tool-result-'));
    tempDirs.push(dir);
    const provider = { name: 'freebuff', config: {} } as Provider;
    const service = makeService({
      workingDir: dir,
      targetWindow: 24_000,
      statuses: [],
      resolved: {},
    });
    const toolOutput = 'large exact tool output\n'.repeat(5_000);
    const answer = 'The latest tool found a matching report.';
    const locator = 'messageId=last-turn callId=read-report';
    const messages: InternalMessage[] = [
      ...makeOversizedHistory(),
      { role: 'user', content: 'Read the latest report.' },
      {
        role: 'assistant',
        content: `${answer}\n${toolOutput}`,
        toolContextFallback: `${answer}\n${locator}`,
      },
      { role: 'user', content: 'Continue.' },
    ];
    const projected = await service.projectMessagesForTargetWindow({
      sessionId: `oversized-tool-${crypto.randomUUID()}`,
      modelId: 'freebuff-test',
      provider,
      messages,
      abort: new AbortController(),
    });
    expect(projected[0]?.content).toContain('[KORY_CONTEXT_PROJECTION');
    expect(projected.at(-2)?.content).toBe(`${answer}\n${locator}`);
    expect(projected.at(-1)?.content).toBe('Continue.');
    expect(messages.at(-2)?.content).toContain(toolOutput);
  });
  it('builds a bounded deterministic summary preserving newest messages and tool/image markers', () => {
    const summary = buildDeterministicProjectionSummary(
      [
        { role: 'user', content: 'VERY_OLD_MESSAGE '.repeat(60) },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking config.' },
            { type: 'tool_use', toolName: 'read_file' },
            { type: 'tool_result', toolName: 'read_file', toolOutput: 'port=3000' },
            { type: 'image', imageData: 'abc', imageMimeType: 'image/png' },
          ],
        },
        { role: 'user', content: 'RECENT_TASK_REQUIREMENT keep this line' },
      ],
      '# Memory\nKeep strict typing.',
      1_400,
    );
    expect(summary).toContain('# Model-Switch Context Checkpoint');
    expect(summary).toContain('## Durable Session Memory');
    expect(summary).toContain('Keep strict typing.');
    expect(summary).toContain('RECENT_TASK_REQUIREMENT keep this line');
    expect(summary).toContain('[Tool call: read_file]');
    expect(summary).toContain('[Tool result (read_file)] port=3000');
    expect(summary).toContain('[Earlier attached image omitted]');
    expect(summary).toContain('omitted');
  });

  it('uses deterministic handoff for Freebuff when no non-CLI summarizer is available', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kory-freebuff-proj-det-'));
    tempDirs.push(dir);
    let freebuffCalls = 0;
    const freebuffProvider = {
      name: 'freebuff',
      config: {},
      isAvailable: () => true,
      listModels: () => [],
      async *streamResponse(_req: StreamRequest): AsyncGenerator<ProviderEvent> {
        freebuffCalls += 1;
        throw new Error('Freebuff PTY should never be called for projection summarization');
      },
    } as unknown as Provider;

    const service = makeService({
      workingDir: dir,
      targetWindow: 24_000,
      statuses: [
        { name: 'freebuff', adapterAvailable: true, models: ['freebuff/cli-default'] },
        { name: 'codex', adapterAvailable: true, models: ['gpt-5'] }, // CLI harness — must be skipped
      ],
      resolved: { freebuff: freebuffProvider },
    });

    const projected = await service.projectMessagesForTargetWindow({
      sessionId: `proj-det-${crypto.randomUUID()}`,
      modelId: 'freebuff/cli-default',
      provider: freebuffProvider,
      messages: makeOversizedHistory(),
      abort: new AbortController(),
    });

    expect(freebuffCalls).toBe(0);
    expect(projected.length).toBeGreaterThan(1);
    expect(String(projected[0]?.content)).toContain('[KORY_CONTEXT_PROJECTION');
    expect(String(projected[0]?.content)).toContain('condensed deterministically');
  });

  it('keeps Freebuff history local even with a connected API provider', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kory-freebuff-proj-api-'));
    tempDirs.push(dir);
    let freebuffCalls = 0;
    let apiCalls = 0;

    const freebuffProvider = {
      name: 'freebuff',
      config: {},
      isAvailable: () => true,
      listModels: () => [],
      async *streamResponse(_req: StreamRequest): AsyncGenerator<ProviderEvent> {
        freebuffCalls += 1;
        throw new Error('Freebuff PTY should not summarize');
      },
    } as unknown as Provider;

    const apiProvider = {
      name: 'openai',
      config: {},
      isAvailable: () => true,
      listModels: () => [],
      async *streamResponse(_req: StreamRequest): AsyncGenerator<ProviderEvent> {
        apiCalls += 1;
        yield {
          type: 'content_delta',
          content: makeCheckpointJson('Summarized via non-CLI OpenAI provider.'),
        };
        yield { type: 'usage_update', tokensIn: 1_000, tokensOut: 200 };
      },
    } as unknown as Provider;

    const service = makeService({
      workingDir: dir,
      targetWindow: 24_000,
      statuses: [
        { name: 'freebuff', adapterAvailable: true, models: ['freebuff/cli-default'] },
        { name: 'openai', adapterAvailable: true, models: ['gpt-4o-mini'] },
      ],
      resolved: { freebuff: freebuffProvider, openai: apiProvider },
    });

    const projected = await service.projectMessagesForTargetWindow({
      sessionId: `proj-api-${crypto.randomUUID()}`,
      modelId: 'freebuff/cli-default',
      provider: freebuffProvider,
      messages: makeOversizedHistory(),
      abort: new AbortController(),
    });

    expect(freebuffCalls).toBe(0);
    expect(apiCalls).toBe(0);
    expect(String(projected[0]?.content)).toContain('condensed deterministically');
  });

  it('propagates the selected API summarizer failure without switching to a different provider', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kory-freebuff-proj-fb-'));
    tempDirs.push(dir);
    let freebuffCalls = 0;

    const freebuffProvider = {
      name: 'freebuff',
      config: {},
      isAvailable: () => true,
      listModels: () => [],
      async *streamResponse(_req: StreamRequest): AsyncGenerator<ProviderEvent> {
        freebuffCalls += 1;
        throw new Error('Freebuff PTY should not summarize');
      },
    } as unknown as Provider;

    const failingApiProvider = {
      name: 'openai',
      config: {},
      isAvailable: () => true,
      listModels: () => [],
      async *streamResponse(_req: StreamRequest): AsyncGenerator<ProviderEvent> {
        yield { type: 'error', error: 'HTTP 429 rate limit' };
      },
    } as unknown as Provider;

    const service = makeService({
      workingDir: dir,
      targetWindow: 24_000,
      statuses: [
        { name: 'freebuff', adapterAvailable: true, models: ['freebuff/cli-default'] },
        { name: 'openai', adapterAvailable: true, models: ['gpt-4o-mini'] },
      ],
      resolved: { freebuff: freebuffProvider, openai: failingApiProvider },
    });

    await expect(
      service.projectMessagesForTargetWindow({
        sessionId: `proj-fb-${crypto.randomUUID()}`,
        modelId: 'gpt-4o-mini',
        provider: failingApiProvider,
        messages: makeOversizedHistory(),
        abort: new AbortController(),
      }),
    ).rejects.toThrow('HTTP 429 rate limit');
    expect(freebuffCalls).toBe(0);
  });
});
