// Cursor CLI provider — runs the official `cursor-agent` harness.
//
// Like claude-code: no API key needed, the locally logged-in CLI authenticates
// itself (Cursor subscription). Headless `-p --output-format stream-json
// --stream-partial-output` gives real streaming: thinking deltas WITH full
// text, tool_call started/completed with args + results, assistant text
// deltas, and a final result line with exact usage (input/output/cache).

import { consumeCliJsonTurn } from './cli-json-turn';
import {
  CliModelSelector,
  queryCliModelList,
  shouldStartCliModelRefresh,
} from './cli-model-selector';
import { getCatalogRefreshScheduler } from './catalog-refresh';
import { resolveCursorLogin, stageCursorHome, type CursorLogin } from './cursor-home';
import type { ModelDef, ProviderConfig } from '@koryphaios/shared';
import { spawn } from 'node:child_process';
import { statSync, mkdtempSync } from 'node:fs';
import { whichBinary } from './cli-detection';
import { providerLog } from '../logger';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSoftJail,
  inferenceSandboxPolicy,
  wrapCommand,
} from '../collaboration/sandbox-runner';
import {
  type Provider,
  type ProviderEvent,
  type ProviderMessage,
  type StreamRequest,
} from './types';
import { getCliBridge } from './cli-bridges';
import { koryBridgeUnavailableError, serializeKoryMcpServers } from './kory-cli-mcp-config';
import { mcpConfigCandidates } from './cli-config-paths';
import { createKoryBridgeGrantLease } from './bridge-grant';
import {
  assertPrivateValuesAbsentFromArgv,
  spawnWithPrivateArtifactCleanup,
} from './private-cli-transport';
import { safeProviderDiagnostic, safeProviderFailureMessage } from './provider-diagnostics';
import { writeManagedCliFile } from './managed-cli-storage';
import { isUnix } from '../runtime/platform';
import { applyModelsDevMetadata, refreshModelsDevCache } from './models-dev';
import {
  recordedToolIdentity,
  recordedToolInput,
  recordedToolName,
  recordedToolOutput,
} from './recorded-tool';
import { discardTree } from '../runtime/discard-tree';

const CURSOR_STREAM_TIMEOUT_MS = 300_000;
function cursorIdleMs(): number {
  const raw = Number(process.env.KORY_TEST_CURSOR_IDLE_MS ?? '');
  return Number.isFinite(raw) && raw > 0 ? raw : CURSOR_STREAM_TIMEOUT_MS;
}

const MODELS_LIST_PATTERNS: Array<RegExp> = [
  /\*?\s*([a-z0-9._\/+\+=-]+)\s+[-–—]\s+(.+?)(?:\s+\((?:current|active|default)\))?\s*$/i,
  /\s*[\u2022\-\*]?\s*([a-z0-9._\/+\+=-]+)\s*(?:\(?(?:current|active|default)\)?)\s*$/i,
  /^([a-z0-9._\/+\+=-]+)$/i,
];
export const shouldStartCursorModelRefresh = shouldStartCliModelRefresh;

function stripAnsi(value: string): string {
  return value.replace(/\x1b\[[0-9;]*m/g, '').trim();
}

function parseCursorModelJsonChunk(value: unknown, models: ModelDef[]): void {
  if (Array.isArray(value)) {
    for (const entry of value as unknown[]) {
      parseCursorModelJsonChunk(entry, models);
    }
    return;
  }

  if (typeof value === 'string') {
    const id = value.trim();
    if (id) models.push(buildModelFromId(id, id));
    return;
  }

  if (!value || typeof value !== 'object') return;
  const raw = value as Record<string, unknown>;

  if (Array.isArray(raw.models)) {
    for (const item of raw.models as unknown[]) {
      if (typeof item === 'string') {
        models.push(buildModelFromId(item, item));
      } else if (item && typeof item === 'object') {
        const nested = item as { id?: unknown; name?: unknown };
        const id = String((nested.id as unknown) || '').trim();
        const name = String((nested.name as unknown) || id).trim();
        if (id) models.push(buildModelFromId(id, name || id));
      }
    }
    return;
  }

  const id = String(
    (raw.id as unknown) || (raw.name as unknown) || (raw.model as unknown) || '',
  ).trim();
  if (!id) return;
  models.push(buildModelFromId(id, String((raw.name as unknown) ?? id)));
}

const HARNESS_SYSTEM_NOTE =
  'You are running inside the Koryphaios orchestrator. Never spawn native subagents or use ' +
  "native delegation tools. To delegate or parallelize work, use Koryphaios's " +
  'kory__delegate_to_worker MCP tool when your role exposes it; otherwise return the need ' +
  'to the manager.';

function buildPrompt(systemPrompt: string | undefined, messages: ProviderMessage[]): string {
  const lines: string[] = [];
  const sys = systemPrompt?.trim();
  // Use the CursorCliBridge's harness note for consistency (Phase 1).
  const cursorBridge = getCliBridge('cursor');
  const bridgeConfig = cursorBridge?.buildAgentConfig({
    provider: 'cursor',
    role: 'manager',
    sandbox: undefined,
    workingDirectory: process.cwd(),
    systemPrompt: systemPrompt ?? '',
    tools: [],
  });
  const harnessNote = bridgeConfig?.systemInstructions?.[1] ?? HARNESS_SYSTEM_NOTE;
  lines.push(sys ? `${sys}\n\n${harnessNote}` : harnessNote, '');
  for (const m of messages) {
    const content =
      typeof m.content === 'string'
        ? m.content
        : m.content
            .map((b) =>
              b.type === 'text' ? b.text : b.type === 'image' ? '[image attachment]' : '',
            )
            .filter(Boolean)
            .join('\n');
    if (!content.trim()) continue;
    if (m.role === 'user') lines.push(`User: ${content}`);
    else if (m.role === 'assistant') lines.push(`Assistant: ${content}`);
    else if (m.role === 'tool') lines.push(`Tool result: ${content.slice(0, 8_000)}`);
    lines.push('');
  }
  return lines.join('\n').trim();
}

interface CursorStreamLine {
  type?: string;
  subtype?: string;
  timestamp_ms?: number;
  model_call_id?: string;
  text?: string;
  is_error?: boolean;
  result?: string;
  model?: string;
  message?: { model?: string; content?: Array<{ type?: string; text?: string }> };
  call_id?: string;
  tool_call?: Record<string, Record<string, unknown>>;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
}

interface CursorStreamText {
  shown: string;
  segmentStart: number;
}

export function parseCursorToolCalls(row: CursorStreamLine): ProviderEvent[] {
  if (!['completed', 'failed'].includes(row.subtype ?? '') || !row.tool_call) return [];
  return Object.entries(row.tool_call).map(([kind, payload]) => {
    const category = kind.replace(/ToolCall$/, '');
    const input = recordedToolInput(payload.args ?? payload.arguments ?? payload.input);
    const tool = recordedToolIdentity(
      recordedToolName(payload) ?? recordedToolName({ name: category }),
      input,
    );
    const result = payload.result;
    const status = result && typeof result === 'object' ? (result as Record<string, unknown>) : {};
    return {
      type: 'tool_executed',
      toolCallId: row.call_id,
      toolName: tool.name,
      toolInput: JSON.stringify(tool.input),
      toolOutput: recordedToolOutput(result ?? ''),
      isError:
        row.subtype === 'failed' ||
        row.is_error === true ||
        status.isError === true ||
        status.is_error === true ||
        status.error != null,
    };
  });
}

export function parseCursorModelList(output: string): ModelDef[] {
  const models: ModelDef[] = [];
  if (/No models available for this account/i.test(output)) return [];
  const lines = output
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim());

  try {
    const jsonValue = JSON.parse(output);
    parseCursorModelJsonChunk(jsonValue, models);
  } catch {
    // Human-readable CLI output is the normal fallback format.
  }

  for (const line of lines) {
    if (!line || line.startsWith('#')) continue;
    const parsed = stripAnsi(line);
    if (!parsed || /no\s+models\s+available/i.test(parsed)) continue;
    if (/^[A-Za-z][A-Za-z0-9 _-]+:\s*$/i.test(parsed)) continue;
    if (/^available\s+models?:?\s*$/i.test(parsed)) continue;

    const jsonLine = parsed.replace(/^.*?(\{[\s\S]*\}|\[[\s\S]*\]).*$/, '$1');
    if (jsonLine !== parsed || /^\s*[\[{]/.test(parsed)) {
      try {
        parseCursorModelJsonChunk(JSON.parse(jsonLine), models);
        if (models.length > 0) continue;
      } catch {
        // Continue through the bounded text formats below.
      }
    }

    if (/^default\s+model:/i.test(parsed)) {
      const match = parsed.match(/^default\s+model:\s*(.+?)\s*$/i);
      if (match?.[1]) {
        models.push(buildModelFromId(match[1], match[1]));
        continue;
      }
    }

    let match: RegExpMatchArray | null = null;
    const table = parsed
      .split('|')
      .map((chunk) => chunk.trim())
      .filter((chunk) => chunk && !/^[-=]+$/.test(chunk));
    const fallbackCandidates = table.length > 1 ? [table[0], parsed] : [parsed];

    for (const candidate of [
      ...fallbackCandidates,
      parsed.replace(/^\s*\d+[.)]\s*/, ''),
      parsed.replace(/^\s*[\u2022\-\*]\s*/, ''),
    ]) {
      if (match) break;
      if (!candidate) continue;
      for (const re of MODELS_LIST_PATTERNS) {
        match = re.exec(candidate);
        if (match) break;
      }
    }

    if (!match) continue;

    const modelId = String(match[1] || '').trim();
    const modelName = String(match[2] || modelId).trim();
    if (modelId) models.push(buildModelFromId(modelId, modelName || modelId));
  }

  if (models.length > 0) return dedupeById(models);

  return [];
}

function buildModelFromId(modelId: string, displayName?: string): ModelDef {
  const trimmed = modelId.trim();
  const humanName = (displayName || trimmed)
    .replace(/\s+\((?:current|active|default)\)\s*$/i, '')
    .trim();
  const fallbackName = humanName || trimmed;

  return {
    id: `cursor-${trimmed}`,
    name: fallbackName,
    provider: 'cursor',
    apiModelId: trimmed,
    // Cursor's model listing does not report limits or a separate reasoning
    // control. Unknown is represented as zero/absent instead of invented data.
    contextWindow: 0,
    maxOutputTokens: 0,
    supportsStreaming: true,
    supportsAttachments: false,
  } as ModelDef;
}

function dedupeById(models: ModelDef[]): ModelDef[] {
  const seen = new Set<string>();
  const out: ModelDef[] = [];
  for (const model of models) {
    const key = model.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(model);
  }
  return out;
}

export class CursorProvider implements Provider {
  readonly imageInputTransport = 'none' as const;
  readonly name = 'cursor' as const;
  private readonly selector = new CliModelSelector<{
    binary: string;
    revision: string;
    login: CursorLogin;
  }>({
    name: 'Cursor',
    source: (accountId) => {
      if (this.config.disabled) return;
      const binary = whichBinary('cursor-agent');
      const login = resolveCursorLogin(accountId ?? this.config.activeAccountId);
      if (!binary || !login) return;
      try {
        const stat = statSync(binary);
        return {
          binary,
          login,
          revision: [binary, stat.dev, stat.ino, stat.size, stat.mtimeMs, login.revision].join(':'),
        };
      } catch {
        return;
      }
    },
    read: async ({ binary, login }, signal) => {
      const stage = stageCursorHome(login);
      try {
        return await queryCliModelList(
          { binary, env: stage.env, args: [] },
          signal,
          this.spawnChild,
        );
      } finally {
        stage.cleanup();
      }
    },
    parse: (output) => {
      const models = parseCursorModelList(output);
      if (!models.length) return [];
      refreshModelsDevCache();
      return applyModelsDevMetadata('cursor', models, ['openai', 'anthropic', 'google', 'xai']);
    },
    changed: () => getCatalogRefreshScheduler()?.publishObservedCatalog(this),
  });

  constructor(
    readonly config: ProviderConfig,
    private readonly spawnChild: typeof spawn = spawn,
  ) {}

  isAvailable(): boolean {
    return (
      !this.config.disabled &&
      !!whichBinary('cursor-agent') &&
      !!resolveCursorLogin(this.config.activeAccountId)
    );
  }

  isModelCatalogAuthoritative(): boolean {
    return true;
  }
  getModelDiscoveryError(): string | undefined {
    return this.selector.warning;
  }
  isModelDiscoveryInFlight(): boolean {
    return this.selector.pending;
  }
  listModels(): ModelDef[] {
    return this.selector.list();
  }
  refreshModels(forceRefresh = false): Promise<void> {
    return this.selector.refresh(forceRefresh);
  }

  async *streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    if (request.signal?.aborted) return;
    const selection = await this.selector.select(request);
    if (request.signal?.aborted) return;
    if ('error' in selection) {
      yield { type: 'error', error: selection.error, errorTransient: false };
      return;
    }
    const { source, modelId: cliModel } = selection;
    const researchOnly = request.capabilityProfile === 'research-only';
    const prompt = buildPrompt(request.systemPrompt, request.messages);
    if (!prompt.trim()) {
      yield { type: 'error', error: 'Cursor: empty prompt' };
      return;
    }
    const bridgeGrantLease =
      !researchOnly && request.sessionId
        ? createKoryBridgeGrantLease(request.sessionId, request.harnessRole ?? 'manager')
        : undefined;
    let stage: ReturnType<typeof stageCursorHome> | undefined;
    let jail: ReturnType<typeof buildSoftJail> | undefined;
    let researchRoot: string | undefined;
    try {
      // Never share a tool configuration or session rules with a second
      // Cursor process. Only the selected login is staged into the home.
      stage = stageCursorHome(source.login);
      const cursorHome = stage.home;
      if (!researchOnly) {
        const bridge = getCliBridge('cursor');
        const ctx = {
          provider: 'cursor' as const,
          role: request.harnessRole ?? 'manager',
          sandbox: request.sandbox,
          workingDirectory: request.workingDirectory?.trim() || process.cwd(),
          sessionId: request.sessionId,
          systemPrompt: request.systemPrompt ?? '',
          tools: request.tools ?? [],
          managedHome: cursorHome,
          bridgeGrantLease,
        };
        const servers = bridge?.buildMcpConfig(ctx) ?? [];
        if (request.sessionId && !servers.length) {
          yield {
            type: 'error',
            error: koryBridgeUnavailableError('cursor'),
            errorTransient: false,
          };
          return;
        }
        if (servers.length) {
          const config = JSON.stringify(serializeKoryMcpServers(servers));
          for (const path of mcpConfigCandidates(cursorHome, '.cursor'))
            writeManagedCliFile(path, config);
        }
        for (const rule of bridge?.buildRules(ctx) ?? [])
          writeManagedCliFile(rule.path, rule.content);
      }
      const args = [
        '-p',
        '--output-format',
        'stream-json',
        '--stream-partial-output',
        '--trust',
        '--mode',
        'ask',
        '--sandbox',
        'enabled',
        '--model',
        cliModel,
      ];
      if (researchOnly) researchRoot = mkdtempSync(join(tmpdir(), 'kory-web-research-cursor-'));
      const cwd = researchRoot ?? (request.workingDirectory?.trim() || process.cwd());
      if (request.sandbox)
        jail = buildSoftJail(stage.env, [join(cursorHome, '.cursor')], {}, request.sessionId);
      const wrapped = request.sandbox
        ? wrapCommand(source.binary, args, {
            cwd,
            homeDir: jail?.env.HOME,
            configDirs: [cursorHome],
            readonlyConfigDirs: bridgeGrantLease?.grantDirectories(),
            policy: inferenceSandboxPolicy(request.sandbox),
          })
        : { command: source.binary, args };
      assertPrivateValuesAbsentFromArgv(wrapped.args, [prompt, request.systemPrompt]);
      const child = spawnWithPrivateArtifactCleanup(
        () =>
          this.spawnChild(wrapped.command, wrapped.args, {
            cwd,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: jail?.env ?? stage!.env,
            detached: isUnix(),
          }),
        [],
      );
      bridgeGrantLease?.bindToChild(child);
      const openToolCalls = new Set<string>();
      const textState: CursorStreamText = { shown: '', segmentStart: 0 };
      yield* consumeCliJsonTurn<CursorStreamLine>({
        provider: 'cursor',
        child,
        request,
        prompt,
        idleMs: cursorIdleMs(),
        toolOpen: () => openToolCalls.size > 0,
        parse: (row) => {
          const served =
            row.type === 'assistant'
              ? (row.message?.model ?? row.model)
              : (row.type === 'system' && row.subtype === 'init') || row.type === 'result'
                ? row.model
                : undefined;
          if (
            cliModel !== 'auto' &&
            typeof served === 'string' &&
            served.trim() &&
            served.trim() !== cliModel
          ) {
            selection.rejected();
            return [
              {
                type: 'error',
                error:
                  'Cursor reported a different model than the one selected. Stopped this turn. Refresh models and check the account before retrying.',
                errorTransient: false,
              },
            ];
          }
          if (row.type === 'tool_call' && row.call_id) {
            if (row.subtype === 'started') openToolCalls.add(row.call_id);
            else openToolCalls.delete(row.call_id);
          }
          return this.mapLine(row, textState);
        },
      });
    } catch (err) {
      if (request.signal?.aborted) return;
      const diagnostic = safeProviderDiagnostic('cursor', 'configuration', err);
      providerLog.warn(diagnostic, 'Cursor turn setup failed');
      yield {
        type: 'error',
        error: safeProviderFailureMessage('cursor', diagnostic),
        errorTransient: false,
      };
    } finally {
      bridgeGrantLease?.cleanup();
      jail?.cleanup();
      stage?.cleanup();
      if (researchRoot) discardTree(researchRoot);
    }
  }

  private *mapLine(row: CursorStreamLine, textState: CursorStreamText): Generator<ProviderEvent> {
    switch (row.type) {
      case 'thinking': {
        // Real reasoning TEXT (unlike Claude Code's redacted stream).
        if (row.subtype === 'delta' && row.text) {
          yield { type: 'thinking_delta', thinking: row.text };
        }
        return;
      }
      case 'assistant': {
        let text = (row.message?.content ?? [])
          .filter((block) => block.type === 'text')
          .map((block) => block.text ?? '')
          .join('');
        // A model_call_id marks a buffered snapshot before tool activity;
        // an absent timestamp marks the snapshot at the end of the turn.
        if (row.model_call_id || row.timestamp_ms === undefined) {
          const prefix = text.startsWith(textState.shown)
            ? textState.shown
            : textState.shown.slice(textState.segmentStart);
          text = text.startsWith(prefix) ? text.slice(prefix.length) : '';
        }
        if (text) {
          textState.shown += text;
          yield { type: 'content_delta', content: text };
        }
        return;
      }
      case 'tool_call': {
        if (row.subtype === 'started') textState.segmentStart = textState.shown.length;
        // The tool line is emitted when the agent starts the call; its result
        // follows later. Reasoning is over now.
        yield { type: 'thinking_stop' };
        yield* parseCursorToolCalls(row);
        return;
      }
      case 'result': {
        if (row.usage) {
          yield {
            type: 'usage_update',
            // inputTokens already INCLUDES cached tokens (cacheReadTokens is a
            // detail breakdown) — emitting tokensCache would double count.
            tokensIn: row.usage.inputTokens ?? 0,
            tokensOut: row.usage.outputTokens ?? 0,
            tokensCacheRead: row.usage.cacheReadTokens,
            tokensCacheWrite: row.usage.cacheWriteTokens,
            // The result line is the agent turn's usage receipt; the stream has
            // no per-request snapshot, and a tool-using turn re-reads its prefix
            // once per internal request. Bill from it, but never present it as
            // exact live occupancy: the meter bounds it as an estimate.
            estimated: true,
            billingTokensIn: row.usage.inputTokens ?? 0,
            billingTokensOut: row.usage.outputTokens ?? 0,
          };
        }
        if (row.is_error) {
          const diagnostic = safeProviderDiagnostic('cursor', 'stdout', row.result);
          providerLog.warn(diagnostic, 'Cursor CLI reported a request failure');
          yield { type: 'error', error: safeProviderFailureMessage('cursor', diagnostic) };
          return;
        }
        if (row.result?.startsWith(textState.shown)) {
          const tail = row.result.slice(textState.shown.length);
          if (tail) yield { type: 'content_delta', content: tail };
        }
        yield { type: 'complete', finishReason: 'end_turn' };
        return;
      }
      default:
        return;
    }
  }
}
