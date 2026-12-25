// Grok Build subscription provider — runs xAI's official `grok` CLI harness.
//
// Mirrors the Claude Code pattern (claude-code.ts): the Grok Build CLI owns its own auth
// (SuperGrok / X Premium+ subscription via `grok login`, or an xAI key in the environment),
// so this provider never holds the credential — it shells out to the locally installed,
// logged-in `grok` CLI in headless print mode and translates its output into Koryphaios
// ProviderEvents. Koryphaios remains the single owner of its own tool loop.
//
// Headless interface (docs.x.ai/build/cli/headless-scripting):
//   grok -p "<prompt>" -m <model> --output-format json --no-alt-screen --always-approve
//   → final JSON object: { "text", "stopReason", "sessionId", "requestId" }
// We use `--output-format json` (documented, stable) rather than the undocumented
// streaming-json event schema; `parseGrokOutput` is tolerant of json / NDJSON / plain so
// the harness keeps working if a future CLI version changes the surface.

import { idleTurnTimeout } from '../runtime/user-wait';
import type { ProviderConfig, ModelDef } from '@koryphaios/shared';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import {
  buildSoftJail,
  inferenceSandboxPolicy,
  wrapCommand,
} from '../collaboration/sandbox-runner';
import {
  type Provider,
  type ProviderContentBlock,
  type ProviderEvent,
  type ProviderMessage,
  type StreamRequest,
} from './types';
import { detectGrokCLILogin } from './auth-utils';
import { whichBinary } from './cli-detection';
import { providerLog } from '../logger';
import { isModelListCacheFresh } from './model-list-cache';
import { getCliBridge, getKoryphaiosGrokHome } from './cli-bridges';
import { mcpConfigCandidates } from './cli-config-paths';
import { createKoryBridgeGrantLease } from './bridge-grant';
import {
  assertPrivateValuesAbsentFromArgv,
  createPrivateCliTextArtifact,
  spawnWithPrivateArtifactCleanup,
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
import { buildProviderCliEnv } from './cli-environment';
import { resolveCliAccountById } from './cli-accounts';
import {
  recordedToolIdentity,
  recordedToolInput,
  recordedToolName,
  recordedToolOutput,
} from './recorded-tool';
import { terminateChildProcess } from './terminate-child';
import { isUnix } from '../runtime/platform';
import { discardTree } from '../runtime/discard-tree';

const GROK_STREAM_TIMEOUT_MS = 300_000;
function grokIdleMs(): number {
  const raw = Number(process.env.KORY_TEST_GROK_IDLE_MS ?? '');
  return Number.isFinite(raw) && raw > 0 ? raw : GROK_STREAM_TIMEOUT_MS;
}

/** Bound for the `grok models` catalog probe. Without it a CLI that hangs
 *  before printing anything wedges `refreshModelsInBackground` forever:
 *  `modelsFetchInProgress` never clears and every later status read returns
 *  the stale catalog with no signal. Matches the other CLI catalog probes. */
export const GROK_MODELS_PROBE_TIMEOUT_MS = 15_000;

let cachedModels: ModelDef[] | null = null;
let cachedModelsAt = 0;
let modelsFetchInProgress = false;
let modelRefreshPromise: Promise<void> | null = null;

export function grokCapabilityBoundary(profile: StreamRequest['capabilityProfile']) {
  const researchOnly = profile === 'research-only';
  return {
    researchOnly,
    wireKoryMcp: !researchOnly,
    exposeWorkspace: !researchOnly,
    allowNativeWeb: researchOnly,
  } as const;
}

export class GrokBuildProvider implements Provider {
  readonly imageInputTransport = 'none' as const;
  readonly name = 'grok' as const;

  constructor(readonly config: ProviderConfig) {}

  isAvailable(): boolean {
    if (this.config.disabled) return false;
    // Either the user explicitly connected (opt-in marker stored as authToken) or the
    // Grok Build CLI is logged in on this machine. The CLI itself owns the real credential.
    const available = !!this.config.authToken || detectGrokCLILogin();
    if (available && !isModelListCacheFresh(cachedModelsAt)) {
      refreshModelsInBackground();
    }
    return available;
  }

  listModels(): ModelDef[] {
    if (cachedModels && cachedModels.length > 0 && isModelListCacheFresh(cachedModelsAt)) {
      return cachedModels;
    }
    refreshModelsInBackground();
    // The CLI maintains this cache itself from its authenticated model API.
    // Read it synchronously so context limits do not wait behind the slower
    // `grok models` process or reasoning-level probe.
    const cliCachedModels = modelsFromGrokCliCache(readGrokCliModelsCache());
    return cachedModels && cachedModels.length > 0
      ? cachedModels
      : cliCachedModels && cliCachedModels.length > 0
        ? cliCachedModels
        : [];
  }

  /**
   * Refresh the model catalog before provider status is returned. Grok's model
   * names, context limits, and reasoning support belong to the installed CLI;
   * returning before this promise settles is what made the picker intermittently
   * lose its reasoning controls.
   */
  refreshModels(forceRefresh = false): Promise<void> {
    if (forceRefresh) {
      cachedModels = null;
      cachedModelsAt = 0;
    }
    return refreshModelsInBackground();
  }

  private resolveCliModel(modelId: string): string {
    const model = this.listModels().find((m) => m.id === modelId || m.apiModelId === modelId);
    if (model?.apiModelId) return model.apiModelId;
    if (/^grok[-/]/i.test(modelId)) return modelId; // accept a full/bare grok id passed through
    return modelId;
  }

  async *streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    const bin = whichBinary('grok');
    if (!bin) {
      yield {
        type: 'error',
        error:
          'Grok Build CLI not found on PATH. Install it and run "grok login" (see docs.x.ai/build), then reconnect.',
      };
      return;
    }

    const prompt = buildPrompt(request.systemPrompt, request.messages);
    if (!prompt.trim()) {
      yield { type: 'error', error: 'Grok Build: empty prompt' };
      return;
    }

    const capabilityBoundary = grokCapabilityBoundary(request.capabilityProfile);
    const researchOnly = capabilityBoundary.researchOnly;
    const cliModel = this.resolveCliModel(request.model);
    const grokSessionId = randomUUID();

    // ── Wire kory MCP server + rules into the isolated grok home ───────────
    // Grok reads MCP servers from its config and .grokrules as always-on
    // rules. Writing these before each turn ensures the CLI discovers the
    // kory__ tool catalog and Kory's session rules on startup.
    const grokBridge = getCliBridge('grok');
    const bridgeGrantLease =
      !researchOnly && request.sessionId
        ? createKoryBridgeGrantLease(request.sessionId, request.harnessRole ?? 'manager')
        : undefined;
    const bridgeCtx = {
      provider: 'grok' as const,
      role: request.harnessRole ?? 'manager',
      sandbox: request.sandbox,
      workingDirectory: request.workingDirectory?.trim() || process.cwd(),
      sessionId: request.sessionId,
      systemPrompt: request.systemPrompt ?? '',
      tools: request.tools ?? [],
      bridgeGrantLease,
    };
    const grokHome = researchOnly
      ? join(getKoryphaiosGrokHome(), 'research-only')
      : getKoryphaiosGrokHome();
    const bridgeGrantDirectory =
      !researchOnly && bridgeCtx.sessionId
        ? bridgeGrantLease!.grant(['mcp:catalog', 'mcp:execute']).directory
        : null;
    ensureManagedCliDirectory(grokHome);
    if (!researchOnly)
      try {
        // MCP: write the kory server config so the CLI gets kory__ tools.
        const mcpConfigs = grokBridge?.buildMcpConfig(bridgeCtx);
        if (mcpConfigs && mcpConfigs.length > 0) {
          // The grok CLI is not installed on the authoring host, so whether it
          // resolves mcp.json against GROK_HOME itself or against a ~/.grok
          // directory inside it is unmeasured. Write every candidate so a turn
          // can never silently end up with no kory__* tools.
          for (const mcpConfigPath of mcpConfigCandidates(grokHome, '.grok')) {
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
        // Rules: write .grokrules with the Kory session rules.
        const ruleFiles = grokBridge?.buildRules(bridgeCtx);
        if (ruleFiles) {
          for (const rule of ruleFiles) {
            writeManagedCliFile(rule.path, rule.content);
          }
        }
      } catch (wiringErr) {
        providerLog.warn(
          { err: wiringErr, provider: 'grok' },
          'Failed to wire kory MCP/rules for Grok',
        );
      }

    const researchRoot = researchOnly ? mkdtempSync(join(tmpdir(), 'kory-web-research-')) : null;
    const effectiveCwd = researchRoot ?? (request.workingDirectory?.trim() || tmpdir());
    const promptArtifact = createPrivateCliTextArtifact('grok-prompt', prompt);
    const args = [
      '--prompt-file',
      promptArtifact.path,
      '--model',
      cliModel,
      // streaming-json streams live 'thought' (reasoning) + 'text' tokens as
      // they arrive; plain 'json' only returned one blob at exit, dropping
      // reasoning entirely. Web search + built-in tools stay ENABLED (the CLI
      // runs them internally and folds results/citations into the text).
      '--output-format',
      'streaming-json',
      '--no-alt-screen',
      // Headless: never block on an interactive tool-approval prompt.
      '--permission-mode',
      'plan',
      // Delegation is Koryphaios's job (manager → workers → critic) — never let
      // the CLI spawn its own native subagents outside our orchestration/UI.
      '--no-subagents',
      ...(researchOnly
        ? ['--tools', 'web_search,web_fetch', '--max-turns', '4', '--no-memory']
        : []),
      // Run in the session's project directory when one is set so the CLI sees
      // the real workspace; fall back to a neutral temp dir otherwise.
      '--cwd',
      effectiveCwd,
      // Deterministic session id → we know EXACTLY which session dir holds the
      // tool telemetry to tail (updates.jsonl), instead of guessing by mtime.
      '--session-id',
      grokSessionId,
      // ISOLATION: grok coordinates invocations through a shared "leader"
      // process (default ~/.grok/leader.sock). Without our own socket,
      // Koryphaios's grok attaches to the SAME leader as the user's
      // interactive `grok` in a terminal — cross-contaminating session lists
      // and state. A dedicated Koryphaios leader socket keeps the two worlds
      // completely separate; Koryphaios must never touch the user's sessions.
      '--leader-socket',
      join(tmpdir(), 'koryphaios-grok-leader.sock'),
    ];

    // Web search + web fetch are ON by default (the model runs them internally
    // and folds citations into its answer). Honor localWebSearch:
    // - researchOnly: isolated native research boundary -> never disable native search.
    // - critic: never allow native web search.
    // - 'on': prefer Koryphaios local search -> disable Grok's internal web search so
    //   searches route through kory__web_search.
    // - 'fallback' / 'off': provider-native search stays prioritized.
    if (request.harnessRole === 'critic' && !researchOnly) args.push('--disable-web-search');
    if (!researchOnly) {
      try {
        const cwd = request.workingDirectory?.trim();
        if (cwd) {
          const { loadAgentSettingsForSession } =
            require('../agent-settings') as typeof import('../agent-settings');
          if (
            loadAgentSettingsForSession(cwd, request.sessionId).localWebSearch === 'on' &&
            !args.includes('--disable-web-search')
          ) {
            args.push('--disable-web-search');
          }
        }
      } catch (err: unknown) {
        /* settings unavailable — keep web search on */
        providerLog.debug(
          { err: err instanceof Error ? err.message : String(err) },
          'grok-build: agent settings unavailable, keeping web search on',
        );
      }
    }

    // Only pass --reasoning-effort when the CLI's own metadata says this model
    // supports it (canReason is derived from ~/.grok/models_cache.json).
    if (request.reasoningLevel) {
      const def = this.listModels().find(
        (m) => m.id === request.model || m.apiModelId === request.model,
      );
      const level = request.reasoningLevel.toLowerCase().trim();
      const allowed = def?.reasoningLevels ?? [];
      if (def?.canReason && allowed.includes(level)) {
        args.push('--reasoning-effort', level);
      }
    }

    const cwd = effectiveCwd;
    const selectedGrokAccount = resolveCliAccountById(
      'grok',
      request.accountId ?? this.config.activeAccountId,
    );
    const effectiveGrokHome =
      selectedGrokAccount && selectedGrokAccount.source === 'cli-managed'
        ? selectedGrokAccount.profileDir
        : grokHome;
    const baseEnv = buildProviderCliEnv('grok', {
      GROK_HOME: effectiveGrokHome,
      HOME: effectiveGrokHome,
      USERPROFILE: effectiveGrokHome,
    });
    // As with Antigravity: the soft jail replaces HOME, so link the dot-dir
    // the CLI actually resolves (`$HOME/.grok`) to the staged home holding the
    // kory MCP config and the credential links. Additive with GROK_HOME.
    const jail = request.sandbox
      ? buildSoftJail(baseEnv, [join(grokHome, '.grok')], {}, request.sessionId)
      : null;
    const wrapped = request.sandbox
      ? wrapCommand(bin, args, {
          cwd,
          homeDir: jail?.env.HOME,
          configDirs: [
            grokHome,
            promptArtifact.directory,
            ...(bridgeGrantDirectory ? [bridgeGrantDirectory] : []),
          ],
          // The CLI child is the inference transport — it must reach the
          // model endpoint. See inferenceSandboxPolicy.
          policy: inferenceSandboxPolicy(request.sandbox),
        })
      : { command: bin, args };
    assertPrivateValuesAbsentFromArgv(wrapped.args, [prompt, request.systemPrompt]);
    // Point the CLI at the isolated home so it discovers the kory MCP server
    // and .grokrules we just wrote.
    const grokEnv = { ...(jail?.env ?? baseEnv) };
    const child = spawnWithPrivateArtifactCleanup(
      () =>
        spawn(wrapped.command, wrapped.args, {
          cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: grokEnv,
          // POSIX process-group leader so terminateChildProcess's
          // negative-pid signal reaches grok's MCP/tool subprocesses too.
          // No detached mode on Windows.
          detached: isUnix(),
        }),
      [promptArtifact],
      () => bridgeGrantLease?.cleanup(),
    );
    bridgeGrantLease?.bindToChild(child);

    const onAbort = () => {
      // SIGTERM → grace → SIGKILL, process-group first; fire-and-forget so the
      // abort path never waits on a SIGTERM-resistant CLI.
      void terminateChildProcess(child, { label: 'grok' });
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });
    child.once('close', () => {
      jail?.cleanup();
      if (researchRoot) discardTree(researchRoot);
    });

    // The tool tailer is declared below; a tool it has seen start and not finish
    // is silent without being hung.
    let openGrokTool: () => boolean = () => false;
    const timeout = idleTurnTimeout(
      request.sessionId,
      grokIdleMs(),
      () => {
        providerLog.warn({ provider: 'grok' }, 'Grok Build harness timed out — killing CLI');
        onAbort();
      },
      { deferWhile: () => openGrokTool() },
    );

    // Live NDJSON stream: each line is one event. Push parsed ProviderEvents
    // into a queue the generator drains, so tokens reach the UI as they land.
    const queue: ProviderEvent[] = [];
    let resolveWaiter: (() => void) | null = null;
    const wake = () => {
      resolveWaiter?.();
      resolveWaiter = null;
    };
    let stderr = '';
    let lineBuf = '';
    let sawContent = false;
    let sawThinking = false;
    let stopReason: string | undefined;
    let errorMsg: string | undefined;

    const handleEvent = (ev: Record<string, unknown>) => {
      timeout.reset();
      if (ev.error || ev.is_error) {
        errorMsg = extractError(ev);
        return;
      }
      const type = ev.type as string | undefined;
      // grok streaming-json: {type:'thought'|'text', data:'...'} then {type:'end', stopReason}.
      if (type === 'thought') {
        const t = typeof ev.data === 'string' ? ev.data : '';
        if (t) {
          sawThinking = true;
          queue.push({ type: 'thinking_delta', thinking: t });
        }
      } else if (type === 'text') {
        const t = typeof ev.data === 'string' ? ev.data : '';
        if (t) {
          sawContent = true;
          queue.push({ type: 'content_delta', content: t });
        }
      } else if (type === 'end' || type === 'result') {
        stopReason = (ev.stopReason ?? ev.stop_reason) as string | undefined;
      } else {
        // Non-streaming shapes (single json blob, or a final object): fold text
        // + reasoning in so nothing is lost across CLI versions.
        const thought = pickText({ text: ev.thought ?? ev.reasoning });
        if (thought) {
          sawThinking = true;
          queue.push({ type: 'thinking_delta', thinking: thought });
        }
        const text = pickText(ev);
        if (text) {
          sawContent = true;
          queue.push({ type: 'content_delta', content: text });
        }
        const s = (ev.stopReason ?? ev.stop_reason) as string | undefined;
        if (s) stopReason = s;
      }
    };

    child.stdout.on('data', (c: Buffer) => {
      lineBuf += c.toString();
      let nl: number;
      while ((nl = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line || line[0] !== '{') continue;
        try {
          handleEvent(JSON.parse(line) as Record<string, unknown>);
        } catch {
          /* banner/progress */
          providerLog.debug(
            safeProviderDiagnostic('grok', 'stdout', line),
            'grok-build: skipping non-JSON stdout line (banner/progress)',
          );
        }
      }
      // A newline-free flood must not grow the retained remainder without
      // bound — drop it; skipped bytes only degrade unparsed lines.
      if (lineBuf.length > 1024 * 1024) lineBuf = '';
      wake();
    });
    child.stderr.on('data', (c: Buffer) => {
      stderr = appendPrivateDiagnostic(stderr, c);
    });

    let exitCode = 0;
    let done = false;
    child.once('error', () => {
      exitCode = -1;
      done = true;
      wake();
    });
    child.once('exit', (code) => {
      exitCode = code ?? 0;
      done = true;
      wake();
    });

    // The grok CLI runs tools INTERNALLY and doesn't emit them on stdout — but
    // it records every tool call (name, file path, diff, status) to its
    // session's updates.jsonl. Tail that to surface file reads/writes/edits and
    // other tool runs as real events, the same way the app shows every action.
    const tailer = newGrokToolTailer(effectiveCwd, grokSessionId);
    openGrokTool = () => [...tailer.calls.values()].some((call) => !call.emitted);
    // Tool activity lives in the tailed file, not on stdout, so it must keep the
    // deadline alive itself.
    const drainTools = (): ProviderEvent[] => {
      const events = drainGrokToolTailer(tailer);
      if (events.length > 0) timeout.reset();
      return events;
    };

    // Drain the queue live until the process exits and the buffer is empty.
    while (true) {
      while (queue.length) {
        if (request.signal?.aborted) break;
        yield queue.shift()!;
      }
      for (const ev of drainTools()) yield ev;
      if (done) break;
      await new Promise<void>((r) => {
        resolveWaiter = r;
        setTimeout(r, 100);
      });
    }

    // Flush any trailing partial line.
    const tail = lineBuf.trim();
    if (tail && tail[0] === '{') {
      try {
        handleEvent(JSON.parse(tail) as Record<string, unknown>);
      } catch {
        /* ignore */
        providerLog.debug(
          safeProviderDiagnostic('grok', 'stdout', tail),
          'grok-build: skipping non-JSON trailing line',
        );
      }
    }
    while (queue.length) yield queue.shift()!;
    // Final tool telemetry lands just after exit — give it a moment.
    await new Promise((r) => setTimeout(r, 250));
    for (const ev of drainGrokToolTailer(tailer)) yield ev;

    timeout.clear();
    request.signal?.removeEventListener('abort', onAbort);
    if (request.signal?.aborted) return;

    if (exitCode === -1) {
      yield { type: 'error', error: 'Grok Build: failed to launch the grok CLI process.' };
      return;
    }
    if (errorMsg || (!sawContent && !sawThinking && exitCode !== 0)) {
      const diagnostic = safeProviderDiagnostic(
        'grok',
        errorMsg ? 'stdout' : 'stderr',
        errorMsg || stderr,
        {
          exitCode,
        },
      );
      providerLog.warn(diagnostic, 'Grok Build CLI reported a request failure');
      yield {
        type: 'error',
        error: safeProviderFailureMessage('grok', diagnostic, {
          authenticationAction: 'Run "grok login", then reconnect.',
        }),
      };
      return;
    }

    yield {
      type: 'complete',
      finishReason: stopReason === 'tool_use' ? 'tool_use' : 'end_turn',
    };
  }
}

function refreshModelsInBackground(): Promise<void> {
  if (modelsFetchInProgress) return modelRefreshPromise ?? Promise.resolve();
  const bin = whichBinary('grok');
  if (!bin) return Promise.resolve();

  modelsFetchInProgress = true;
  modelRefreshPromise = Promise.all([fetchGrokModels(bin), probeGrokReasoningLevels(bin)])
    .then(([models, reasoningLevels]) => {
      if (models.length === 0) {
        // Negative cache. `listModels()` kicks a background refresh whenever the
        // catalog is not fresh, so leaving the timestamp untouched on an empty
        // result re-spawned `grok models` plus the reasoning probe on every
        // provider-status render. Serve the previous catalog for one TTL instead.
        cachedModelsAt = Date.now();
        providerLog.warn(
          { provider: 'grok' },
          'grok models returned no models; keeping the previous catalog',
        );
      }
      if (models.length > 0) {
        // The CLI's own per-model metadata cache (~/.grok/models_cache.json)
        // is authoritative: real context_window and, critically, whether the
        // model ACTUALLY accepts --reasoning-effort. The flag exists globally
        // in the CLI parser even for models that don't support it, so the
        // Cache-provided effort levels are preferred; the CLI probe is only a
        // fallback for older cache formats that expose the boolean alone.
        const cliMeta = readGrokCliModelsCache();
        const refreshedModels: ModelDef[] = models.map((m) => {
          const key = m.apiModelId ?? m.id;
          const meta = cliMeta?.get(key);
          if (!meta) return m;
          return {
            ...m,
            ...(meta.name
              ? { name: m.name.includes('(default)') ? `${meta.name} (default)` : meta.name }
              : {}),
            ...(meta.contextWindow && meta.contextWindow > 0
              ? { contextWindow: meta.contextWindow, contextVerified: true }
              : {}),
            ...(meta.maxOutputTokens && meta.maxOutputTokens > 0
              ? { maxOutputTokens: meta.maxOutputTokens }
              : {}),
            canReason: meta.supportsReasoningEffort,
            reasoningLevels:
              meta.supportsReasoningEffort &&
              (meta.reasoningLevels?.length || reasoningLevels?.length)
                ? meta.reasoningLevels?.length
                  ? meta.reasoningLevels
                  : (reasoningLevels ?? undefined)
                : undefined,
          };
        });
        cachedModels = refreshedModels;
        cachedModelsAt = Date.now();
        providerLog.debug(
          {
            provider: 'grok',
            models: refreshedModels.map((m) => m.apiModelId ?? m.id),
            reasoningLevels,
            cliMetaFound: !!cliMeta,
          },
          'Grok Build model list refreshed',
        );
      }
    })
    .catch((err) => {
      // Same negative cache as an empty result: a failing probe must not be
      // retried on every status read.
      cachedModelsAt = Date.now();
      providerLog.warn(
        safeProviderDiagnostic('grok', 'stdout', err),
        'Grok Build model list refresh failed',
      );
    })
    .finally(() => {
      modelsFetchInProgress = false;
      modelRefreshPromise = null;
    });
  return modelRefreshPromise;
}

interface GrokCliModelMeta {
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsReasoningEffort: boolean;
  reasoningLevels?: string[];
  hidden: boolean;
}

/** Parse the grok CLI's own model metadata cache (~/.grok/models_cache.json). */
function readGrokCliModelsCache(): Map<string, GrokCliModelMeta> | null {
  try {
    const path = `${homedir()}/.grok/models_cache.json`;
    return parseGrokCliModelsCache(readFileSync(path, 'utf8'));
  } catch (err: unknown) {
    providerLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'grok-build: failed to read CLI models cache',
    );
    return null;
  }
}

/** Parse the authenticated cache written by the Grok CLI itself. */
export function parseGrokCliModelsCache(raw: string): Map<string, GrokCliModelMeta> | null {
  try {
    const parsed = JSON.parse(raw) as {
      models?: Record<string, { info?: Record<string, unknown> }>;
    };
    if (!parsed.models) return null;
    const out = new Map<string, GrokCliModelMeta>();
    for (const [id, entry] of Object.entries(parsed.models)) {
      const info = entry?.info ?? {};
      const reasoningLevels = Array.isArray(info.reasoning_efforts)
        ? info.reasoning_efforts
            .map((effort) => {
              if (typeof effort === 'string') return effort;
              if (!effort || typeof effort !== 'object') return null;
              const value = (effort as { value?: unknown }).value;
              const idValue = (effort as { id?: unknown }).id;
              return typeof value === 'string'
                ? value
                : typeof idValue === 'string'
                  ? idValue
                  : null;
            })
            .filter((level): level is string => !!level?.trim())
        : [];
      out.set(id, {
        name: typeof info.name === 'string' ? info.name : undefined,
        contextWindow:
          typeof info.context_window === 'number' && info.context_window >= 1024
            ? info.context_window
            : undefined,
        maxOutputTokens:
          typeof info.max_completion_tokens === 'number' && info.max_completion_tokens > 0
            ? info.max_completion_tokens
            : undefined,
        supportsReasoningEffort:
          info.supports_reasoning_effort === true || reasoningLevels.length > 0,
        ...(reasoningLevels.length > 0 ? { reasoningLevels } : {}),
        hidden: info.hidden === true,
      });
    }
    return out;
  } catch (err: unknown) {
    providerLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'grok-build: failed to parse CLI models cache JSON',
    );
    return null;
  }
}

function modelsFromGrokCliCache(cliMeta: Map<string, GrokCliModelMeta> | null): ModelDef[] {
  if (!cliMeta) return [];
  const models: ModelDef[] = [];
  for (const [id, meta] of cliMeta) {
    if (meta.hidden) continue;
    const model = modelDefFromGrokCliId(id);
    models.push({
      ...model,
      ...(meta.name ? { name: meta.name } : {}),
      ...(meta.contextWindow ? { contextWindow: meta.contextWindow, contextVerified: true } : {}),
      ...(meta.maxOutputTokens ? { maxOutputTokens: meta.maxOutputTokens } : {}),
      canReason: meta.supportsReasoningEffort,
      reasoningLevels: meta.reasoningLevels?.length ? meta.reasoningLevels : undefined,
    });
  }
  return models;
}

// The grok CLI does not document its effort values anywhere machine-readable,
// but it enumerates them in the invalid-value error, e.g.:
//   error: invalid value 'x' for '--reasoning-effort <EFFORT>': invalid reasoning
//   effort: "x" (expected one of: none, minimal, low, medium, high, xhigh)
// Probe with a bogus value (clap rejects it before any network call) and parse.
let cachedReasoningLevels: string[] | null = null;

async function probeGrokReasoningLevels(bin: string): Promise<string[] | null> {
  if (cachedReasoningLevels) return cachedReasoningLevels;
  return new Promise((resolve) => {
    let settled = false;
    const done = (levels: string[] | null) => {
      if (settled) return;
      settled = true;
      if (levels?.length) cachedReasoningLevels = levels;
      resolve(levels);
    };

    const child = spawn(bin, ['--reasoning-effort', '__koryphaios_probe__', '-p', ''], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: buildProviderCliEnv('grok', {
        GROK_HOME: getKoryphaiosGrokHome(),
        HOME: getKoryphaiosGrokHome(),
        USERPROFILE: getKoryphaiosGrokHome(),
      }),
    });
    let err = '';
    // Cap the retained buffer — a flooding CLI must not grow it for the whole
    // probe window. The clap error line is a few hundred bytes.
    child.stderr.on('data', (c: Buffer) => {
      if (err.length < 64 * 1024) err += c.toString();
    });
    child.once('error', () => done(null));
    child.once('exit', () => {
      const m = err.match(/expected one of:\s*([a-z0-9_\-,\s]+)\)/i);
      done(
        m
          ? m[1]
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : null,
      );
    });
    setTimeout(() => {
      // Escalating termination: a probe child that ignores SIGTERM must not
      // linger as an unreaped process.
      void terminateChildProcess(child, { label: 'grok' });
      done(null);
    }, 8_000);
  });
}

export async function fetchGrokModels(
  bin: string,
  timeoutMs: number = GROK_MODELS_PROBE_TIMEOUT_MS,
  spawnChild: typeof spawn = spawn,
): Promise<ModelDef[]> {
  return new Promise((resolve, reject) => {
    const child = spawnChild(bin, ['models'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: buildProviderCliEnv('grok', {
        GROK_HOME: getKoryphaiosGrokHome(),
        HOME: getKoryphaiosGrokHome(),
        USERPROFILE: getKoryphaiosGrokHome(),
      }),
      detached: isUnix(),
    });
    let out = '';
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      // Escalating termination plus settle: a SIGTERM-resistant `grok models`
      // must not leave the refresh promise pending forever.
      void terminateChildProcess(child, { label: 'grok' });
      done(() => reject(new Error('grok models probe timed out')));
    }, timeoutMs);
    timer.unref?.();
    // Cap the retained buffer — a flooding CLI must not grow it indefinitely.
    // The `grok models` listing is a few KB.
    child.stdout.on('data', (c: Buffer) => {
      if (out.length < 64 * 1024) out += c.toString();
    });
    child.once('error', (err) => done(() => reject(err)));
    child.once('exit', (code) => {
      done(() => {
        if (code !== 0) {
          reject(new Error(`grok models exited with status ${code ?? 'unknown'}`));
          return;
        }
        const parsed = parseGrokModelsOutput(out);
        if (parsed.modelIds.length === 0) {
          resolve([]);
          return;
        }
        resolve(
          parsed.modelIds.map((modelId) =>
            modelDefFromGrokCliId(modelId, modelId === parsed.defaultModelId),
          ),
        );
      });
    });
  });
}

function modelDefFromGrokCliId(cliId: string, isDefault = false): ModelDef {
  return {
    id: cliId,
    name: cliId + (isDefault ? ' (default)' : ''),
    provider: 'grok',
    apiModelId: cliId,
    contextWindow: 0,
    maxOutputTokens: 0,
    supportsAttachments: false,
    supportsStreaming: true,
  };
}

/**
 * Parse `grok models` stdout. Example:
 *   Default model: grok-composer-2.5-fast
 *   Available models:
 *     - grok-build
 *     * grok-composer-2.5-fast (default)
 */
export function parseGrokModelsOutput(raw: string): {
  defaultModelId?: string;
  modelIds: string[];
} {
  const lines = (raw ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  let defaultModelId: string | undefined;
  const modelIds: string[] = [];
  let inList = false;

  for (const line of lines) {
    const defaultMatch = line.match(/^Default model:\s*(.+)$/i);
    if (defaultMatch?.[1]) {
      defaultModelId = defaultMatch[1].trim();
      continue;
    }

    if (/^Available models:/i.test(line)) {
      inList = true;
      continue;
    }

    if (!inList) continue;

    const bulletMatch = line.match(/^[*-]\s+([^\s(]+)(?:\s+\(default\))?$/i);
    if (bulletMatch?.[1]) {
      const modelId = bulletMatch[1].trim();
      if (!modelIds.includes(modelId)) modelIds.push(modelId);
      if (/\(default\)/i.test(line)) defaultModelId = modelId;
    }
  }

  if (defaultModelId && !modelIds.includes(defaultModelId)) {
    modelIds.unshift(defaultModelId);
  }

  return { defaultModelId, modelIds };
}

// ── Output parsing (pure + exported for tests) ───────────────────────────────

function pickText(obj: Record<string, unknown>): string | null {
  for (const key of ['text', 'result', 'content', 'response', 'output', 'message']) {
    const v = obj[key];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return null;
}

function pickDelta(ev: Record<string, unknown>): string {
  for (const key of ['delta', 'text', 'content', 'chunk']) {
    const v = ev[key];
    if (typeof v === 'string') return v;
  }
  return '';
}

function extractError(obj: Record<string, unknown>): string {
  const e = obj.error ?? obj.message;
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object' && typeof (e as Record<string, unknown>).message === 'string') {
    return (e as Record<string, unknown>).message as string;
  }
  return 'Grok Build request failed';
}

/**
 * Parse the grok CLI's headless output. Tolerant of all three documented `--output-format`
 * modes (and any future drift):
 *   - `json`           → one final object `{ text, stopReason, sessionId, requestId }`
 *   - `streaming-json` → newline-delimited events (text accumulated)
 *   - `plain`          → raw text
 */
export function parseGrokOutput(raw: string): {
  text: string;
  stopReason?: string;
  error?: string;
} {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return { text: '', error: 'Grok Build returned no output' };

  // 1) Single JSON object (--output-format json).
  try {
    const obj = JSON.parse(trimmed);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const o = obj as Record<string, unknown>;
      if (o.error || o.is_error) return { text: '', error: extractError(o) };
      const text = pickText(o);
      if (text != null) {
        const stop = (o.stopReason ?? o.stop_reason) as string | undefined;
        return { text, stopReason: stop };
      }
    }
  } catch (err: unknown) {
    /* not a single JSON object — fall through */
    providerLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'grok-build: output is not a single JSON object, trying NDJSON',
    );
  }

  // 2) NDJSON (--output-format streaming-json): accumulate text across events.
  const lines = trimmed
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.some((l) => l.startsWith('{'))) {
    let acc = '';
    let stop: string | undefined;
    let err: string | undefined;
    for (const line of lines) {
      try {
        const ev = JSON.parse(line) as Record<string, unknown>;
        if (ev.error || ev.is_error) {
          err = extractError(ev);
          continue;
        }
        acc += pickDelta(ev);
        const s = (ev.stopReason ?? ev.stop_reason) as string | undefined;
        if (s) stop = s;
      } catch (err: unknown) {
        /* skip non-JSON lines (banners, progress) */
        providerLog.debug(
          { err: err instanceof Error ? err.message : String(err) },
          'grok-build: skipping non-JSON NDJSON line',
        );
      }
    }
    if (acc) return { text: acc, stopReason: stop };
    if (err) return { text: '', error: err };
  }

  // 3) Plain text.
  return { text: trimmed };
}

// ── Grok tool-call tailer ────────────────────────────────────────────────────
// grok's headless stdout has only thought/text/end — but the session's
// updates.jsonl carries the full ACP tool stream (tool_call + tool_call_update
// with name, rawInput file paths, kind, status). We tail it so every file
// read/write/edit and other tool run shows up in the app, live.

const GROK_SESSIONS_DIR = join(homedir(), '.grok', 'sessions');

// grok encodes the cwd as a single path segment: %2F for '/', %2E for '.', etc.
function encodeGrokCwd(cwd: string): string {
  return encodeURIComponent(cwd).replace(/\./g, '%2E');
}

interface GrokToolTailer {
  updatesPath: string;
  offset: number;
  /** toolCallId → name/input captured from the initial tool_call so a
   *  later completed update can be tied back to it. */
  calls: Map<string, { name?: string; input: Record<string, unknown>; emitted: boolean }>;
}

function newGrokToolTailer(cwd: string, sessionId: string): GrokToolTailer {
  const dir = join(GROK_SESSIONS_DIR, encodeGrokCwd(cwd), sessionId);
  return { updatesPath: join(dir, 'updates.jsonl'), offset: 0, calls: new Map() };
}

const GROK_FILE_WRITE_TOOLS = new Set(['write', 'create_file', 'write_file']);
const GROK_FILE_EDIT_TOOLS = new Set(['edit', 'edit_file', 'apply_patch', 'str_replace']);

/** Correlate ACP result updates with the original call, preserving full input.
 *  Titles are human-facing; use one as a name only when it is an identifier. */
export function parseGrokToolUpdate(
  update: Record<string, unknown>,
  calls: GrokToolTailer['calls'],
): ProviderEvent[] {
  const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
  if (!id || !['tool_call', 'tool_call_update'].includes(String(update.sessionUpdate))) return [];
  const previous = calls.get(id);
  if (previous?.emitted) return [];
  const title =
    typeof update.title === 'string' && /^[A-Za-z_][\w:./-]*$/.test(update.title)
      ? recordedToolName({ name: update.title })
      : undefined;
  const input = { ...previous?.input, ...recordedToolInput(update.rawInput) };
  const identity = recordedToolIdentity(recordedToolName(update) ?? previous?.name ?? title, input);
  const call = { ...identity, emitted: false };
  calls.set(id, call);
  if (update.status !== 'completed' && update.status !== 'failed') return [];
  call.emitted = true;
  const failed = update.status === 'failed';
  const events: ProviderEvent[] = [];
  const name = (call.name ?? '').toLowerCase();
  const path = call.input.file_path ?? call.input.target_file ?? call.input.path;
  if (
    !failed &&
    typeof path === 'string' &&
    (GROK_FILE_WRITE_TOOLS.has(name) || GROK_FILE_EDIT_TOOLS.has(name))
  ) {
    events.push({
      type: 'file_edit',
      filePath: path,
      fileContent: typeof call.input.content === 'string' ? call.input.content : '',
      fileOperation: GROK_FILE_WRITE_TOOLS.has(name) ? 'create' : 'edit',
    });
  }
  events.push({
    type: 'tool_executed',
    toolCallId: id,
    toolName: call.name,
    toolInput: JSON.stringify(call.input),
    toolOutput: recordedToolOutput(update.rawOutput ?? update.content ?? update.error ?? '').slice(
      0,
      8_000,
    ),
    isError: failed,
  });
  return events;
}

function drainGrokToolTailer(state: GrokToolTailer): ProviderEvent[] {
  const events: ProviderEvent[] = [];
  let text: string;
  try {
    if (!existsSync(state.updatesPath)) return events;
    const size = statSync(state.updatesPath).size;
    if (size <= state.offset) return events;
    text = readFileSync(state.updatesPath, 'utf-8');
  } catch (err: unknown) {
    providerLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'grok-build: tool tailer failed to read updates file',
    );
    return events;
  }
  const fresh = Buffer.from(text, 'utf-8').subarray(state.offset).toString('utf-8');
  const lastNl = fresh.lastIndexOf('\n');
  if (lastNl === -1) return events;
  state.offset += Buffer.byteLength(fresh.slice(0, lastNl + 1), 'utf-8');

  for (const line of fresh.slice(0, lastNl).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    let update: Record<string, unknown>;
    try {
      const row = JSON.parse(trimmed) as { params?: { update?: Record<string, unknown> } };
      update = row.params?.update ?? {};
    } catch (err: unknown) {
      providerLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'grok-build: tool tailer skipping non-JSON line',
      );
      continue;
    }
    events.push(...parseGrokToolUpdate(update, state.calls));
  }
  return events;
}

/** Serialize the conversation into a single prompt for the CLI's print mode. */
// The CLI's native subagents are disabled via --no-subagents; this note keeps the
// model from trying (and tells it delegation happens at the Koryphaios layer).
const HARNESS_SYSTEM_NOTE =
  'You are running inside the Koryphaios orchestrator. Never spawn native subagents or use ' +
  'native delegation tools (native subagents are disabled). To delegate or parallelize work, ' +
  "use Koryphaios's kory__delegate_to_worker MCP tool when your role exposes it; otherwise " +
  'return the need to the manager.';

function buildPrompt(systemPrompt: string | undefined, messages: ProviderMessage[]): string {
  const lines: string[] = [];
  // Use the GrokCliBridge's harness note for consistency (Phase 1).
  const grokBridge = getCliBridge('grok');
  const bridgeConfig = grokBridge?.buildAgentConfig({
    provider: 'grok',
    role: 'manager',
    sandbox: undefined,
    workingDirectory: process.cwd(),
    systemPrompt: systemPrompt ?? '',
    tools: [],
  });
  const harnessNote = bridgeConfig?.systemInstructions?.[1] ?? HARNESS_SYSTEM_NOTE;
  lines.push(systemPrompt?.trim() ? `${systemPrompt.trim()}\n\n${harnessNote}` : harnessNote, '');
  const turns = messages.filter((m) => m.role !== 'system');

  // Single user turn → send its text verbatim after any system prompt.
  if (turns.length === 1 && turns[0].role === 'user' && lines.length === 0) {
    return flattenContent(turns[0].content);
  }

  for (const m of turns) {
    const text = flattenContent(m.content);
    if (!text.trim()) continue;
    const label = m.role === 'assistant' ? 'Assistant' : m.role === 'tool' ? 'Tool result' : 'User';
    lines.push(`${label}: ${text}`);
  }
  return lines.join('\n\n');
}

function flattenContent(content: string | ProviderContentBlock[]): string {
  if (typeof content === 'string') return content;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === 'text' && block.text) parts.push(block.text);
    else if (block.type === 'tool_use')
      parts.push(
        `[tool call: ${block.toolName ?? 'tool'} ${JSON.stringify(block.toolInput ?? {})}]`,
      );
    else if (block.type === 'tool_result') parts.push(`[tool result: ${block.toolOutput ?? ''}]`);
    else if (block.type === 'image')
      parts.push('[image attachment omitted — Grok Build harness is text-only]');
  }
  return parts.join('\n');
}
