// Cursor CLI provider — runs the official `cursor-agent` harness.
//
// Like claude-code: no API key needed, the locally logged-in CLI authenticates
// itself (Cursor subscription). Headless `-p --output-format stream-json
// --stream-partial-output` gives real streaming: thinking deltas WITH full
// text, tool_call started/completed with args + results, assistant text
// deltas, and a final result line with exact usage (input/output/cache).

import { idleTurnTimeout } from '../runtime/user-wait';
import type { ModelDef, ProviderConfig } from '@koryphaios/shared';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, mkdtempSync } from 'node:fs';
import { whichBinary } from './cli-detection';
import { detectCursorCLILogin } from './auth-utils';
import { providerLog } from '../logger';
import { homedir, tmpdir } from 'node:os';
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
import { getCliBridge, getKoryphaiosCursorHome } from './cli-bridges';
import { koryBridgeUnavailableError, resolveKoryBridgeScript } from './kory-cli-mcp-config';
import { mcpConfigCandidates } from './cli-config-paths';
import { createKoryBridgeGrantLease } from './bridge-grant';
import {
  assertPrivateValuesAbsentFromArgv,
  spawnWithPrivateArtifactCleanup,
  writePrivatePromptToStdin,
} from './private-cli-transport';
import {
  appendPrivateDiagnostic,
  safeProviderDiagnostic,
  safeProviderFailureMessage,
} from './provider-diagnostics';
import {
  ensureManagedCliDirectory,
  healManagedCliFile,
  writeManagedCliFile,
} from './managed-cli-storage';
import { appendBoundedProviderFrames } from './bounded-provider-stream';
import { buildProviderCliEnv } from './cli-environment';
import { resolveCliAccountById } from './cli-accounts';
import { terminateChildProcess } from './terminate-child';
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

const MODELS_CACHE_TTL_MS = 5 * 60_000;
// Startup and Settings both request a forced catalog refresh. Coalesce those
// requests so UI remounts cannot turn model discovery into a CLI spawn loop.
const MODELS_FORCE_REFRESH_COOLDOWN_MS = 10_000;
const MODELS_LIST_PATTERNS: Array<RegExp> = [
  /\*?\s*([a-z0-9._\/+\+=-]+)\s+[-–—]\s+(.+?)(?:\s+\((?:current|active|default)\))?\s*$/i,
  /\s*[\u2022\-\*]?\s*([a-z0-9._\/+\+=-]+)\s*(?:\(?(?:current|active|default)\)?)\s*$/i,
  /^([a-z0-9._\/+\+=-]+)$/i,
];
const CURSOR_MODEL_COMMANDS: string[][] = [['--list-models'], ['models']];

export function shouldStartCursorModelRefresh(input: {
  forceRefresh: boolean;
  inFlight: boolean;
  lastStartedAt: number;
  now: number;
}): boolean {
  if (input.inFlight) return false;
  return !(
    input.forceRefresh &&
    input.lastStartedAt > 0 &&
    input.now - input.lastStartedAt < MODELS_FORCE_REFRESH_COOLDOWN_MS
  );
}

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
  'native delegation tools. To delegate or parallelize work, use Koryphaios\'s ' +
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
  text?: string;
  is_error?: boolean;
  result?: string;
  message?: { content?: Array<{ type?: string; text?: string }> };
  call_id?: string;
  tool_call?: Record<string, Record<string, unknown>>;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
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
      toolOutput: recordedToolOutput(result ?? '').slice(0, 8_000),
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
  private cachedModels: ModelDef[] | null = null;
  private modelsFetchedAt = 0;
  private modelsRefreshStartedAt = 0;
  private modelsInFlight = false;

  constructor(readonly config: ProviderConfig) {}

  isAvailable(): boolean {
    return !this.config.disabled && !!whichBinary('cursor-agent') && detectCursorCLILogin();
  }

  listModels(): ModelDef[] {
    if (!this.cachedModels || Date.now() - this.modelsFetchedAt > MODELS_CACHE_TTL_MS) {
      this.refreshModels();
    }
    return this.cachedModels ?? [];
  }

  refreshModels(forceRefresh = false): void {
    // A forced refresh must not invalidate the in-flight lock. The provider
    // routes intentionally issue a second startup poll after 700ms, and UI
    // remounts can issue more; previously each one spawned another Cursor CLI.
    if (
      !shouldStartCursorModelRefresh({
        forceRefresh,
        inFlight: this.modelsInFlight,
        lastStartedAt: this.modelsRefreshStartedAt,
        now: Date.now(),
      })
    )
      return;

    if (forceRefresh) {
      this.cachedModels = null;
      this.modelsFetchedAt = 0;
    }

    const runCandidate = (index: number): void => {
      if (index >= CURSOR_MODEL_COMMANDS.length) {
        // Cache a truthful empty result. Without a negative cache every
        // provider-status read immediately spawned both CLI probes again.
        this.cachedModels = [];
        this.modelsFetchedAt = Date.now();
        this.modelsInFlight = false;
        providerLog.debug(
          { provider: 'cursor', candidateCount: CURSOR_MODEL_COMMANDS.length },
          'Cursor model discovery returned no supported catalog',
        );
        return;
      }

      const args = CURSOR_MODEL_COMMANDS[index];
      const child = spawn('cursor-agent', args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildProviderCliEnv('cursor', {
          CURSOR_CONFIG_DIR: getKoryphaiosCursorHome(),
          HOME: getKoryphaiosCursorHome(),
          USERPROFILE: getKoryphaiosCursorHome(),
        }),
      });

      let out = '';
      // Cap the retained buffer — a flooding CLI must not grow it for the
      // whole probe window. The model catalog is a few KB.
      const appendOut = (c: Buffer) => {
        if (out.length < 64 * 1024) out += c.toString();
      };
      child.stdout.on('data', appendOut);
      child.stderr.on('data', appendOut);

      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        const models = parseCursorModelList(out);
        if (models.length > 0) {
          // Cursor's model listing only returns bare ids ("gpt-5",
          // "claude-sonnet-4-5"); it does not report context windows. Stamp
          // real numbers on from the public models.dev catalog — Cursor routes
          // to OpenAI, Anthropic, Google and xAI models, so we look under
          // all four providers. The catalog key list mirrors the antigravity
          // case (multi-vendor under one subscription).
          refreshModelsDevCache();
          this.cachedModels = applyModelsDevMetadata('cursor', models, [
            'openai',
            'anthropic',
            'google',
            'xai',
          ]);
          this.modelsFetchedAt = Date.now();
          this.modelsInFlight = false;
          providerLog.debug(
            { provider: 'cursor', count: models.length, command: args.join(' ') },
            'Cursor model list refreshed',
          );
          return;
        }
        runCandidate(index + 1);
      };

      child.once('error', finish);
      child.once('exit', finish);
      setTimeout(() => {
        // Escalating termination: a probe child that ignores SIGTERM must not
        // linger as an unreaped process.
        void terminateChildProcess(child, { label: 'cursor' });
      }, 20_000).unref?.();
    };

    this.modelsInFlight = true;
    this.modelsRefreshStartedAt = Date.now();
    runCandidate(0);
  }

  private resolveCliModel(modelId: string | undefined): string | undefined {
    if (!modelId) return undefined;
    const def = this.listModels().find((m) => m.id === modelId || m.apiModelId === modelId);
    if (def?.apiModelId) return def.apiModelId;
    return modelId.replace(/^cursor-/, '');
  }

  async *streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    const researchOnly = request.capabilityProfile === 'research-only';
    const bin = whichBinary('cursor-agent');
    if (!bin) {
      yield { type: 'error', error: 'Cursor CLI (cursor-agent) not found on PATH.' };
      return;
    }
    if (!detectCursorCLILogin()) {
      yield {
        type: 'error',
        error: 'Cursor CLI is not logged in — run "cursor-agent login" (no API key needed).',
      };
      return;
    }

    const prompt = buildPrompt(request.systemPrompt, request.messages);
    if (!prompt.trim()) {
      yield { type: 'error', error: 'Cursor: empty prompt' };
      return;
    }

    // ── Wire kory MCP server + rules into the isolated cursor home ─────────
    // Cursor reads MCP servers from its config and .cursorrules as always-on
    // rules. Writing these before each turn ensures the CLI discovers the
    // kory__ tool catalog and Kory's session rules on startup.
    const cursorBridge = getCliBridge('cursor');
    const bridgeGrantLease =
      !researchOnly && request.sessionId
        ? createKoryBridgeGrantLease(request.sessionId, request.harnessRole ?? 'manager')
        : undefined;
    const bridgeCtx = {
      provider: 'cursor' as const,
      role: request.harnessRole ?? 'manager',
      sandbox: request.sandbox,
      workingDirectory: request.workingDirectory?.trim() || process.cwd(),
      sessionId: request.sessionId,
      systemPrompt: request.systemPrompt ?? '',
      tools: request.tools ?? [],
      bridgeGrantLease,
    };
    const cursorHome = researchOnly
      ? join(getKoryphaiosCursorHome(), 'research-only')
      : getKoryphaiosCursorHome();
    const bridgeGrantDirectory =
      !researchOnly && bridgeCtx.sessionId
        ? bridgeGrantLease!.grant(['mcp:catalog', 'mcp:execute']).directory
        : null;
    ensureManagedCliDirectory(cursorHome);
    if (!researchOnly)
      try {
        // MCP: write the kory server config so the CLI gets kory__ tools.
        const mcpConfigs = cursorBridge?.buildMcpConfig(bridgeCtx);
        if (
          bridgeCtx.sessionId &&
          (!mcpConfigs || mcpConfigs.length === 0) &&
          !resolveKoryBridgeScript()
        ) {
          yield { type: 'error', error: koryBridgeUnavailableError('cursor') };
          return;
        }
        if (mcpConfigs && mcpConfigs.length > 0) {
          // cursor-agent is not installed on the authoring host, so whether it
          // resolves mcp.json against CURSOR_CONFIG_DIR itself or against a
          // ~/.cursor directory inside it is unmeasured. Write every candidate
          // so a turn can never silently end up with no kory__* tools.
          for (const mcpConfigPath of mcpConfigCandidates(cursorHome, '.cursor')) {
            if (existsSync(mcpConfigPath)) healManagedCliFile(mcpConfigPath);
            const existing = existsSync(mcpConfigPath)
              ? JSON.parse(readFileSync(mcpConfigPath, 'utf-8'))
              : {};
            existing.mcpServers = existing.mcpServers ?? {};
            for (const srv of mcpConfigs) {
              existing.mcpServers[srv.name] = {
                command: srv.command,
                args: srv.args,
                env: srv.env,
              };
            }
            writeManagedCliFile(mcpConfigPath, JSON.stringify(existing, null, 2));
          }
        }
        // Rules: write .cursorrules with the Kory session rules.
        const ruleFiles = cursorBridge?.buildRules(bridgeCtx);
        if (ruleFiles) {
          for (const rule of ruleFiles) {
            writeManagedCliFile(rule.path, rule.content);
          }
        }
      } catch (wiringErr) {
        providerLog.warn(
          { err: wiringErr, provider: 'cursor' },
          'Failed to wire kory MCP/rules for Cursor',
        );
      }

    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--stream-partial-output',
      '--trust',
      ...(request.harnessRole === 'critic'
        ? ['--mode', 'ask', '--sandbox', 'enabled']
        : ['--mode', 'ask', '--sandbox', 'enabled']),
    ];
    const cliModel = this.resolveCliModel(request.model);
    if (cliModel && cliModel !== 'auto') args.push('--model', cliModel);

    const researchRoot = researchOnly
      ? mkdtempSync(join(tmpdir(), 'kory-web-research-cursor-'))
      : null;
    const cwd = researchRoot ?? (request.workingDirectory?.trim() || process.cwd());
    const selectedCursorAccount = resolveCliAccountById(
      'cursor',
      request.accountId ?? this.config.activeAccountId,
    );
    const effectiveCursorHome =
      selectedCursorAccount && selectedCursorAccount.source === 'cli-managed'
        ? selectedCursorAccount.profileDir
        : cursorHome;
    const baseEnv = buildProviderCliEnv('cursor', {
      CURSOR_CONFIG_DIR: effectiveCursorHome,
      HOME: effectiveCursorHome,
      USERPROFILE: effectiveCursorHome,
    });
    // The soft jail replaces HOME, and cursor-agent resolves its config
    // relative to $HOME. Expose the dot-directory itself so `$HOME/.cursor`
    // resolves to the staged home that holds the kory MCP config. Additive:
    // CURSOR_CONFIG_DIR still points at the staged home either way.
    const jail = request.sandbox
      ? buildSoftJail(baseEnv, [join(cursorHome, '.cursor')], {}, request.sessionId)
      : null;
    const wrapped = request.sandbox
      ? wrapCommand(bin, args, {
          cwd,
          homeDir: jail?.env.HOME,
          configDirs: [cursorHome, ...(bridgeGrantDirectory ? [bridgeGrantDirectory] : [])],
          // The CLI child is the inference transport — it must reach the
          // model endpoint. See inferenceSandboxPolicy.
          policy: inferenceSandboxPolicy(request.sandbox),
        })
      : { command: bin, args };
    assertPrivateValuesAbsentFromArgv(wrapped.args, [prompt, request.systemPrompt]);
    // Point the CLI at the isolated home so it discovers the kory MCP server
    // and .cursorrules we just wrote.
    const cursorEnv = { ...(jail?.env ?? baseEnv) };
    const child = spawnWithPrivateArtifactCleanup(
      () =>
        spawn(wrapped.command, wrapped.args, {
          cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: cursorEnv,
          // POSIX process-group leader so terminateChildProcess's
          // negative-pid signal reaches cursor-agent's MCP/tool subprocesses
          // too. No detached mode on Windows.
          detached: isUnix(),
        }),
      [],
      () => bridgeGrantLease?.cleanup(),
    );
    bridgeGrantLease?.bindToChild(child);
    writePrivatePromptToStdin(child, prompt);

    const onAbort = () => {
      // SIGTERM → grace → SIGKILL, process-group first; fire-and-forget so the
      // abort path never waits on a SIGTERM-resistant CLI.
      void terminateChildProcess(child, { label: 'cursor' });
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });
    child.once('close', () => {
      jail?.cleanup();
      if (researchRoot) discardTree(researchRoot);
    });
    // A tool the CLI started and has not finished is silent without being hung.
    const openToolCalls = new Set<string>();
    let timedOut = false;
    const timeout = idleTurnTimeout(
      request.sessionId,
      cursorIdleMs(),
      () => {
        providerLog.warn({ provider: 'cursor' }, 'Cursor harness timed out — killing CLI');
        timedOut = true;
        onAbort();
      },
      { deferWhile: () => openToolCalls.size > 0 },
    );

    let stderr = '';
    child.stderr.on('data', (c: Buffer) => (stderr = appendPrivateDiagnostic(stderr, c)));

    const decoder = new TextDecoder();
    let buffer = '';
    let sawContent = false;
    let emittedComplete = false;

    try {
      for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
        if (request.signal?.aborted) break;
        const bounded = appendBoundedProviderFrames(
          buffer,
          decoder.decode(chunk, { stream: true }),
        );
        buffer = bounded.remainder;
        for (const raw of bounded.frames) {
          // A complete newline-terminated frame is progress. Partial bytes
          // stay in the remainder and never re-arm the idle clock, so a
          // child drip-feeding newline-less bytes cannot stall forever.
          timeout.reset();
          const line = raw.trim();
          if (!line) continue;
          let row: CursorStreamLine;
          try {
            row = JSON.parse(line) as CursorStreamLine;
          } catch (err: unknown) {
            providerLog.debug(
              safeProviderDiagnostic('cursor', 'stdout', err),
              'Cursor skipping non-JSON stream line',
            );
            continue;
          }
          if (row.type === 'tool_call' && row.call_id) {
            if (row.subtype === 'started') openToolCalls.add(row.call_id);
            else openToolCalls.delete(row.call_id);
          }
          for (const event of this.mapLine(row)) {
            if (event.type === 'content_delta' || event.type === 'thinking_delta')
              sawContent = true;
            if (event.type === 'complete') emittedComplete = true;
            yield event;
          }
        }
      }
    } catch (err) {
      const aborted =
        request.signal?.aborted || (err instanceof Error && err.name === 'AbortError');
      if (!aborted) {
        onAbort();
        const diagnostic = safeProviderDiagnostic('cursor', 'stream', err);
        providerLog.error(diagnostic, 'Cursor harness stream failed');
        yield {
          type: 'error',
          error: safeProviderFailureMessage('cursor', diagnostic),
        };
      }
      timeout.clear();
      request.signal?.removeEventListener('abort', onAbort);
      return;
    }

    // Bound the post-stream exit wait: a child can close stdout yet linger
    // without exiting, and an unbounded await would hang the turn after the
    // last event. The idle clock also fired onTimeout already calls onAbort;
    // race against termination so a SIGTERM-resistant child cannot re-park.
    const exitCode: number = await Promise.race([
      new Promise<number>((resolve) => {
        if (child.exitCode !== null) return resolve(child.exitCode);
        child.once('exit', (code) => resolve(code ?? 0));
      }),
      new Promise<number>((resolve) => {
        const t = setTimeout(() => resolve(-1), 10_000);
        t.unref?.();
      }),
    ]);
    if (exitCode === -1) void terminateChildProcess(child, { label: 'cursor' });
    timeout.clear();
    request.signal?.removeEventListener('abort', onAbort);
    if (timedOut && !request.signal?.aborted) {
      yield { type: 'error', error: 'cursor timed out with no output and was stopped.' };
      return;
    }
    if (request.signal?.aborted) return;

    if (exitCode !== 0 && !sawContent) {
      const diagnostic = safeProviderDiagnostic('cursor', 'stderr', stderr, { exitCode });
      providerLog.warn(diagnostic, 'Cursor CLI exited unsuccessfully');
      yield {
        type: 'error',
        error: safeProviderFailureMessage('cursor', diagnostic, {
          authenticationAction: 'Run "cursor-agent login", then reconnect.',
        }),
      };
      return;
    }
    if (!emittedComplete) yield { type: 'complete', finishReason: 'end_turn' };
  }

  private *mapLine(row: CursorStreamLine): Generator<ProviderEvent> {
    switch (row.type) {
      case 'thinking': {
        // Real reasoning TEXT (unlike Claude Code's redacted stream).
        if (row.subtype === 'delta' && row.text) {
          yield { type: 'thinking_delta', thinking: row.text };
        }
        return;
      }
      case 'assistant': {
        // Delta lines carry timestamp_ms; the CLI also emits one final
        // accumulated duplicate WITHOUT it — skip that to avoid double text.
        if (row.timestamp_ms === undefined) return;
        for (const block of row.message?.content ?? []) {
          if (block.type === 'text' && block.text) {
            yield { type: 'content_delta', content: block.text };
          }
        }
        return;
      }
      case 'tool_call': {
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
        yield { type: 'complete', finishReason: 'end_turn' };
        return;
      }
      default:
        return;
    }
  }
}
