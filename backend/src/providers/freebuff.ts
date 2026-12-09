// Legacy Freebuff SDK adapter and shared Codebuff SDK tool-translation helpers.
// The provider registry does NOT instantiate the FreebuffProvider in this file:
// freebuff-cli.ts is the active Freebuff route because the free tier rejects
// direct SDK use. codebuff.ts reuses the permission-gated SDK helper functions
// below with a real Codebuff API key.
//
// Backend contract: Koryphaios talks to Codebuff's cloud backend exclusively
// through `CodebuffClient` from `@codebuff/sdk` (pinned at v0.10.7 in
// backend/package.json). That backend contract is NOT publicly documented
// — the SDK is the only public surface, and its internal endpoints (session
// claim, agent templates, run completion, fingerprint handshake) are subject
// to change across SDK versions. Anything Koryphaios knows about the wire
// protocol (event ordering, retry behavior, request shapes) was inferred by
// running the SDK itself; treat it as "whatever the current SDK does".
//
// Authentication: reads the authToken + fingerprintId from
// ~/.config/manicode/credentials.json (written by `freebuff login`). The
// authToken doubles as the SDK's apiKey; the fingerprintId is required by
// CodebuffClient. Koryphaios never collects or stores a Freebuff token
// directly — the local `freebuff login` is the supported way to obtain
// credentials.
//
// Tool ownership — FULL KORY INTEGRATION via overrideTools:
// Every native SDK tool that touches the filesystem or runs commands is
// overridden to route through Koryphaios's ToolRegistry + permission system.
// This gives Freebuff the same gating, sandboxing, provenance, and approval
// flow as the subprocess CLI providers (claude, grok, codex, etc.) — just
// via the SDK's overrideTools hook instead of MCP+hooks.
//
//   write_file      → kory__write_file
//   str_replace     → kory__edit_file
//   apply_patch     → kory__edit_file (per-hunk) / kory__delete_file
//   run_terminal    → kory__bash
//   list_directory  → kory__ls
//   glob            → kory__glob
//   code_search     → kory__grep
//   read_files      → kory__read_file
//
// Web tools (web_search, read_url) are NOT overridden — they run server-side
// on Codebuff's backend and have no local side effects, so they stay native
// (same policy as the other CLI providers, which keep their native web
// search/fetch).
//
// Model discovery: dynamic, no hardcoding. Freebuff models are served through
// OpenRouter, so we query https://openrouter.ai/api/v1/models at startup and
// filter to the model prefixes Codebuff's backend allows. Context windows,
// pricing, vision, and reasoning support all come from the live API response.
// The settings.json `freebuffModel` field (if present) is used as the default
// model id.
//
// Fetch wrapper: the previous implementation patched `globalThis.fetch` to
// inject a metadata header on outbound SDK requests. The published
// `@codebuff/sdk` does not consume that header — it is a transient shim
// reserved for a metadata-injection feature that does not exist in the SDK
// yet. Do not rely on it for behavior; do not extend it without re-validating
// against the current SDK source.
//
// Stability:
//   - `@codebuff/sdk` upgrades can silently change backend endpoints, the
//     session-claim contract, and the supported model list. After any
//     upgrade, re-run the provider-fail-closed test, the SDK smoke test,
//     and re-validate `FREEBUFF_MODEL_MENU` against the CLI's live picker.
//   - The Codebuff backend itself may rotate session-claim URLs, fingerprint
//     handshake headers, or event types. When `streamResponse` surfaces
//     `FREEBUFF_UNAVAILABLE_ERROR`, treat that as a signal that the SDK
//     integration has drifted and needs re-validation, not a user error.
//   - Model names, pricing, and vision support are all sourced live from
//     OpenRouter at startup; cache TTL is the cache's, not ours.

import type { ProviderConfig, ModelDef } from '@koryphaios/shared';
import {
  CodebuffClient,
  getCustomToolDefinition,
  type PrintModeEvent,
  type RunState,
  type CustomToolDefinition,
  type AgentDefinition,
} from '@codebuff/sdk';
import { z } from 'zod';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { providerLog } from '../logger';
import { isModelListCacheFresh, enrichFromRemoteMetadata } from './model-list-cache';
import { createGenericModel } from './models';
import type {
  Provider,
  ProviderEvent,
  StreamRequest,
  ProviderMessage,
  ProviderContentBlock,
} from './types';
import {
  readFreebuffCredentials,
  readFreebuffCredentialsFrom,
  readFreebuffAuthToken,
  discoverFreebuffAccounts,
  type FreebuffAccount,
} from './auth-utils';
import { freebuffConfigDir } from './auth-utils';
import { getCliBridge, FREEBUFF_HARNESS_NOTE } from './cli-bridges';
import { getContext } from '../context';
import {
  resolveSubAgentPermissionPolicy,
  resolveToolPermissionPolicy,
} from '../tools/permission-policy';
import { waitForToolApproval } from '../tools/approval-queue';
import { loadAgentSettingsForSession } from '../agent-settings';
import { wsBroker } from '../pubsub';
import type { WSMessage } from '@koryphaios/shared';
import type { ToolContext } from '../tools/registry';
import { codebuffToolResult } from './codebuff-tool-result';

// ─── Model discovery ────────────────────────────────────────────────────────
// Freebuff is a CLI provider: the source of truth for "what models can I
// select?" is the freebuff CLI's own model picker, not OpenRouter's catalog
// or the @codebuff/sdk's ALLOWED_MODEL_PREFIXES (that constant only gates
// custom/published agent template validation — unrelated to freebuff's own
// product menu).
//
// The exact 7-model menu below was extracted directly from the freebuff CLI
// binary itself (decompiled `xq` model list array and the `base2-free-*`
// agent template registry it maps to), and cross-checked against the live
// CLI's on-screen picker. Each entry maps 1:1 to a fixed backend agent
// template (e.g. "openai/gpt-5.6-luna" → "base2-free-luna"), and only
// "base2-free-luna" carries hardcoded reasoning options
// (reasoningOptions: { enabled: true, effort: "high" }) — none of the other
// six templates set any reasoning config, and the CLI itself exposes no
// reasoning-effort or "fast mode" toggle for any model.
//
// We still enrich each entry with live context-window/pricing/vision
// metadata from OpenRouter (best-effort, non-authoritative for *availability*
// — only used to fill in display details for models we already know exist).
const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';

interface FreebuffMenuEntry {
  /** Wire model ID as used by the Codebuff backend / OpenRouter. */
  modelId: string;
  /** Display name exactly as shown in the freebuff CLI's model picker. */
  displayName: string;
  /** Tagline exactly as shown in the freebuff CLI's model picker. */
  tagline: string;
  /** Backend agent template this model maps to (informational). */
  agentTemplateId: string;
  /** Whether reasoning is hardcoded on for this model (only Luna, currently). */
  reasoningHardcoded: boolean;
}

// The definitive freebuff model menu — ground truth from the CLI itself.
const FREEBUFF_MODEL_MENU: FreebuffMenuEntry[] = [
  {
    modelId: 'deepseek/deepseek-v4-pro',
    displayName: 'DeepSeek V4 Pro',
    tagline: 'Deep reasoning',
    agentTemplateId: 'base2-free-deepseek',
    reasoningHardcoded: false,
  },
  {
    modelId: 'minimax/minimax-m3',
    displayName: 'MiniMax M3',
    tagline: 'Fastest',
    agentTemplateId: 'base2-free-minimax-m3',
    reasoningHardcoded: false,
  },
  {
    modelId: 'openai/gpt-5.6-luna',
    displayName: 'GPT-5.6 Luna',
    tagline: 'Thinks hard & Fast',
    agentTemplateId: 'base2-free-luna',
    reasoningHardcoded: true,
  },
  {
    modelId: 'z-ai/glm-5.2',
    displayName: 'GLM 5.2',
    tagline: 'Top open-source model (unlock by referring friends)',
    agentTemplateId: 'base2-free-glm',
    reasoningHardcoded: false,
  },
  {
    modelId: 'deepseek/deepseek-v4-flash',
    displayName: 'DeepSeek V4 Flash 07/31',
    tagline: 'Smartest & Fastest',
    agentTemplateId: 'base2-free-deepseek-flash',
    reasoningHardcoded: false,
  },
  {
    modelId: 'mimo/mimo-v2.5',
    displayName: 'MiMo 2.5',
    tagline: 'Balanced',
    agentTemplateId: 'base2-free-mimo',
    reasoningHardcoded: false,
  },
  {
    modelId: 'anthropic/claude-fable-5',
    displayName: 'Claude Fable 5',
    tagline: "Anthropic's most intelligent model",
    agentTemplateId: 'base2-free-fable',
    reasoningHardcoded: false,
  },
];

let cachedModels: ModelDef[] | null = null;
let cachedModelsAt = 0;
let modelsFetchInProgress = false;
let modelDiscoveryError: string | undefined;

// ─── Default model from settings.json ───────────────────────────────────────

function readFreebuffDefaultModel(): string | null {
  try {
    const path = join(freebuffConfigDir(), 'settings.json');
    const data = JSON.parse(readFileSync(path, 'utf-8')) as {
      freebuffModel?: string;
    };
    return data?.freebuffModel?.trim() || null;
  } catch {
    return null;
  }
}

// ─── Multi-account model ID encoding ─────────────────────────────────────────
// When multiple Freebuff accounts are discovered, model IDs are prefixed with
// the account so the user can pick which account to use:
//   freebuff-account:<base64profiledir>:<openrouter-model-id>
// When only one account exists, we use the bare OpenRouter model ID.

const FREEBUFF_ACCOUNT_PREFIX = 'freebuff-account:';

function buildAccountModelId(account: FreebuffAccount, modelId: string): string {
  return `${FREEBUFF_ACCOUNT_PREFIX}${Buffer.from(account.profileDir).toString('base64url')}:${modelId}`;
}

function parseAccountModelId(model: string | undefined): {
  accountId: string | null;
  model: string | undefined;
} {
  if (!model) return { accountId: null, model: undefined };
  if (!model.startsWith(FREEBUFF_ACCOUNT_PREFIX)) {
    return { accountId: null, model };
  }
  const rest = model.slice(FREEBUFF_ACCOUNT_PREFIX.length);
  const colonIdx = rest.indexOf(':');
  if (colonIdx === -1) return { accountId: null, model };
  const profileDirB64 = rest.slice(0, colonIdx);
  const rawModel = rest.slice(colonIdx + 1);
  const accountId = `cli:freebuff:${profileDirB64}`;
  return { accountId, model: rawModel || undefined };
}

// ─── Reasoning level → SDK effort mapping ────────────────────────────────────
// The SDK's AgentDefinition.reasoningOptions accepts effort levels:
// "high" | "medium" | "low" | "minimal" | "none".
// Koryphaios uses: "high" | "medium" | "low" | "none" (default: no reasoning).
// Tiers the map has never seen still pass through verbatim so new provider
// levels keep working instead of being silently dropped; the backend
// validates what it actually supports.

const REASONING_EFFORT_MAP: Record<string, 'high' | 'medium' | 'low' | 'minimal' | 'none'> = {
  high: 'high',
  medium: 'medium',
  low: 'low',
  none: 'none',
  off: 'none',
  minimal: 'minimal',
};

// ─── Custom AgentDefinition builder ──────────────────────────────────────────
// The SDK's `base` agent has no reasoningOptions. To enable reasoning, we
// build a custom AgentDefinition that mirrors the base agent but adds
// reasoningOptions and the requested model. This is also used when a
// specific model is requested (even without reasoning) to ensure the
// model is passed correctly via the agent definition rather than params.

function buildAgentDefinition(
  modelId: string | undefined,
  reasoningLevel: string | undefined,
): AgentDefinition | null {
  // Only build a custom agent if we have reasoning or a model to set.
  // Otherwise, use the default 'base' agent (which lets the backend pick
  // the template based on costMode).
  if (!reasoningLevel && !modelId) return null;

  const rawLevel = reasoningLevel ? reasoningLevel.toLowerCase().trim() : undefined;
  const effort = rawLevel ? (REASONING_EFFORT_MAP[rawLevel] ?? rawLevel) : undefined;
  // Fall back to the freebuff settings.json default model, then to
  // gpt-5.6-luna (the freebuff default), then to claude-sonnet-4.5.
  const resolvedModel = modelId ?? readFreebuffDefaultModel() ?? 'openai/gpt-5.6-luna';

  const def: AgentDefinition = {
    id: 'kory-freebuff-agent',
    displayName: 'Koryphaios Freebuff Agent',
    model: resolvedModel as AgentDefinition['model'],
    // Include all the tools the base agent has, so we don't lose any
    // capabilities by switching to a custom agent.
    toolNames: [
      'write_file',
      'str_replace',
      'apply_patch',
      'read_files',
      'list_directory',
      'glob',
      'code_search',
      'run_terminal_command',
      'web_search',
      'read_subtree',
      'ask_user',
      'set_messages',
      'set_output',
      'end_turn',
      'task_completed',
      'think_deeply',
      'write_todos',
      'spawn_agent_inline',
      'spawn_agents',
      'suggest_followups',
      'skill',
      'find_files',
      'lookup_agent_info',
      'read_docs',
      'create_plan',
      'add_subgoal',
      'update_subgoal',
      'add_message',
      // Custom tools (bridged from Kory) — the SDK filters both exposure and
      // invocation by this list, so it must match buildCustomToolDefinitions.
      ...KORY_CUSTOM_TOOL_NAMES,
    ],
    mcpServers: {},
    systemPrompt: '',
    instructionsPrompt: '',
  };

  if (effort && effort !== 'none') {
    def.reasoningOptions = {
      enabled: true,
      effort: effort as 'high' | 'medium' | 'low' | 'minimal' | 'none',
    };
  } else if (reasoningLevel === 'none' || reasoningLevel === 'off') {
    // SDK requires effort even when disabled — use 'none' to signal no reasoning.
    def.reasoningOptions = { enabled: false, exclude: true, effort: 'none' };
  }

  return def;
}

// ─── Provider ───────────────────────────────────────────────────────────────

/**
 * Emitted from `streamResponse` when the provider cannot talk to the Codebuff
 * backend at all — either because credentials are missing/invalid, the
 * `@codebuff/sdk` package cannot be loaded into the runtime, or the session
 * claim/fingerprint handshake was rejected. This is the contract the HEAD
 * stub used to short-circuit the adapter; we keep its name and message
 * shape so consumer-side assertions stay stable.
 *
 * Note: the "no CLI login material on disk" path uses a more user-friendly
 * message (`"Freebuff CLI not logged in. Run \"freebuff login\" …"`); only
 * catastrophic / contract-level failures surface this constant.
 */
export const FREEBUFF_UNAVAILABLE_ERROR =
  'Freebuff is unavailable in this build. The @codebuff/sdk package failed to load, the Codebuff session claim was rejected, or the local credentials are missing required fields. Run "freebuff login" to refresh credentials; if the problem persists, re-validate the @codebuff/sdk version pinned in backend/package.json.';

export class FreebuffProvider implements Provider {
  readonly imageInputTransport = 'none' as const;
  readonly name = 'freebuff' as const;

  constructor(readonly config: ProviderConfig) {}

  isAvailable(): boolean {
    if (this.config.disabled) {
      providerLog.debug({ provider: 'freebuff' }, 'Freebuff: disabled by provider config');
      return false;
    }
    // Either the user explicitly connected (marker stored as authToken) or
    // the Freebuff CLI is logged in on this machine (single or multi-account).
    // The CLI's credentials file owns the real token; the marker just signals
    // "use the SDK harness".
    const creds = readFreebuffCredentials();
    const accounts = discoverFreebuffAccounts();
    const markerAvailable = !!this.config.authToken;
    const credsAvailable = !!creds || accounts.length > 0;

    if (!markerAvailable && !credsAvailable) {
      providerLog.debug(
        { provider: 'freebuff' },
        'Freebuff: not available — no auth marker and no credentials file at ~/.config/manicode/credentials.json',
      );
      return false;
    }

    // Credentials file present but malformed: must have BOTH authToken and
    // fingerprintId for the SDK to construct a CodebuffClient. A partial
    // credentials object (token without fingerprint, or vice versa) is not
    // safe to use — treat it the same as no credentials.
    if (credsAvailable && !creds && accounts.length === 0) {
      providerLog.debug(
        { provider: 'freebuff' },
        'Freebuff: not available — credentials file present but missing authToken or fingerprintId',
      );
      return false;
    }

    // Verify the SDK can be loaded into the runtime. We do this lazily so
    // that a missing/broken @codebuff/sdk install fails closed (isAvailable
    // returns false) rather than crashing the whole provider module load.
    // The credential check above must succeed first; only then do we probe
    // the SDK so that "no creds" stays the primary unavailability reason.
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const sdk = require('@codebuff/sdk') as { CodebuffClient?: unknown };
      if (!sdk || typeof sdk.CodebuffClient !== 'function') {
        providerLog.debug(
          { provider: 'freebuff' },
          'Freebuff: not available — @codebuff/sdk loaded but did not export CodebuffClient',
        );
        return false;
      }
    } catch (err) {
      providerLog.debug(
        { provider: 'freebuff', err: err instanceof Error ? err.message : String(err) },
        'Freebuff: not available — @codebuff/sdk could not be loaded',
      );
      return false;
    }

    if (!isModelListCacheFresh(cachedModelsAt)) {
      refreshModelsInBackground();
    }
    return true;
  }

  listModels(): ModelDef[] {
    if (cachedModels && cachedModels.length > 0 && isModelListCacheFresh(cachedModelsAt)) {
      return cachedModels;
    }
    refreshModelsInBackground();
    if (cachedModels && cachedModels.length > 0) return cachedModels;
    return FREEBUFF_MODEL_MENU.map((entry) => {
      const base = createGenericModel(entry.modelId, 'freebuff');
      base.apiModelId = entry.modelId;
      base.name = `${entry.displayName} — ${entry.tagline}`;
      base.canReason = entry.reasoningHardcoded;
      return base;
    });
  }

  getModelDiscoveryError(): string | undefined {
    return modelDiscoveryError;
  }

  refreshModels(forceRefresh?: boolean): void {
    if (forceRefresh) {
      cachedModels = null;
      cachedModelsAt = 0;
    }
    refreshModelsInBackground();
  }

  // ─── Stream ──────────────────────────────────────────────────────────────

  async *streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    // Fail-closed preflight: if `isAvailable()` returns false but we DO have
    // credentials on disk, the unavailability must be due to the SDK
    // failing to load or the Codebuff backend contract having drifted. That
    // is a contract-level failure, not a user-facing "please log in", so
    // surface `FREEBUFF_UNAVAILABLE_ERROR` rather than the friendly login
    // hint. If we have no credentials at all, fall through to the regular
    // "not logged in" path below.
    if (!this.isAvailable()) {
      const creds = readFreebuffCredentials();
      const accounts = discoverFreebuffAccounts();
      if (creds || accounts.length > 0) {
        yield { type: 'error', error: FREEBUFF_UNAVAILABLE_ERROR };
        return;
      }
    }

    // Resolve which account to use. If the model ID encodes an account
    // (format: freebuff-account:<base64profiledir>:<model>), extract it.
    // Otherwise, use the default account.
    const { accountId, model: rawModelId } = parseAccountModelId(request.model);
    let creds: { authToken: string; fingerprintId: string } | null = null;

    if (accountId) {
      const accounts = discoverFreebuffAccounts();
      const account = accounts.find((a) => a.id === accountId);
      if (account) {
        creds = { authToken: account.authToken, fingerprintId: account.fingerprintId };
      }
    }
    if (!creds) {
      creds = readFreebuffCredentials();
    }

    if (!creds) {
      yield {
        type: 'error',
        error: 'Freebuff CLI not logged in. Run "freebuff login" to authenticate, then reconnect.',
      };
      return;
    }

    const prompt = buildPrompt(request.systemPrompt, request.messages);
    if (!prompt.trim()) {
      yield { type: 'error', error: 'Freebuff: empty prompt' };
      return;
    }

    // Inject the Kory harness note via the bridge.
    const bridge = getCliBridge('freebuff');
    const bridgeConfig = bridge?.buildAgentConfig({
      provider: 'freebuff',
      role: request.harnessRole ?? 'manager',
      sandbox: request.sandbox,
      workingDirectory: request.workingDirectory?.trim() || process.cwd(),
      sessionId: request.sessionId,
      systemPrompt: request.systemPrompt ?? '',
      tools: request.tools ?? [],
    });

    const systemInstructions = bridgeConfig?.systemInstructions?.length
      ? bridgeConfig.systemInstructions.filter(Boolean).join('\n\n')
      : request.systemPrompt?.trim()
        ? `${request.systemPrompt}\n\n${FREEBUFF_HARNESS_NOTE}`
        : FREEBUFF_HARNESS_NOTE;

    // Prepend the system instructions to the prompt — the SDK's run() takes a
    // single prompt string, so we fold the system context in.
    const fullPrompt = `${systemInstructions}\n\n${prompt}`;

    // Resolve the model: prefer the parsed model (account prefix stripped),
    // fall back to the freebuff settings.json default, then to the 'base'
    // agent (which lets Codebuff's backend pick).
    const modelId = rawModelId || readFreebuffDefaultModel() || undefined;

    const cwd = request.workingDirectory?.trim() || process.cwd();
    const sessionId = request.sessionId ?? `freebuff-${Date.now()}`;
    const harnessRole = request.harnessRole ?? 'manager';
    const interactionMode: 'act' | 'plan' =
      request.interactionMode ?? (harnessRole === 'critic' ? 'plan' : 'act');

    // Build the Kory ToolContext that every overridden tool will dispatch
    // through. This mirrors how the KoryManager builds contexts for its own
    // tool calls — same permission policy, same approval channel, same
    // change recording, same file-edit streaming.
    const toolCtx = await buildKoryToolContext(
      sessionId,
      cwd,
      harnessRole,
      interactionMode,
      request,
    );

    // Build the overrideTools map. Every filesystem/command tool routes
    // through Kory; web tools stay native (server-side, no local effects).
    const overrideTools = buildOverrideTools(toolCtx);

    // Build custom tool definitions that bridge Kory-only tools (notes,
    // memory, delegation, resource budget, ask_user) into the SDK agent.
    // Without these, the Freebuff agent has no access to Kory's knowledge
    // network or worker pipeline.
    const customToolDefinitions = buildCustomToolDefinitions(toolCtx);

    // Buffer events from the SDK callback and yield them as an async stream.
    // The SDK's handleEvent is a synchronous callback, but run() returns a
    // Promise — we bridge by collecting events into a queue and draining.
    const eventQueue: ProviderEvent[] = [];
    let resolveEvent: (() => void) | null = null;
    let runFinished = false;
    let runError: Error | null = null;

    const sdkCalls = new Map<string, { input: string; shownAsFileEdit: boolean }>();
    const handleEvent = (event: PrintModeEvent): void => {
      const translated = translateSdkEvent(event, sdkCalls);
      if (translated) {
        for (const ev of translated) {
          eventQueue.push(ev);
        }
        resolveEvent?.();
      }
    };

    // Start the run in the background. The SDK's constructor type
    // (CodebuffClientOptions) doesn't include fingerprintId, but the
    // runtime constructor merges it via spread and run() requires it.
    // We pass it via run() where RunExecutionOptions includes it.
    const client = new CodebuffClient({
      apiKey: creds.authToken,
      cwd,
      handleEvent,
      overrideTools,
      customToolDefinitions,
    });

    // Build a custom agent definition when reasoning is requested. The SDK's
    // `base` agent has no reasoningOptions; to enable reasoning we must pass
    // a custom AgentDefinition with reasoningOptions set. The model and
    // reasoning effort come from the request.
    const agentDef = buildAgentDefinition(modelId, request.reasoningLevel);

    const runPromise = client
      .run({
        agent: agentDef ?? 'base',
        prompt: fullPrompt,
        // fingerprintId is required at runtime (RunExecutionOptions) but
        // not exposed in the public run() type signature. Cast to inject.
        fingerprintId: creds.fingerprintId,
        // costMode controls which agent template the backend uses. For
        // freebuff (free tier), we use "free" which maps to base2-free-luna
        // (gpt-5.6-luna with high reasoning by default). When we pass a
        // custom AgentDefinition with reasoningOptions, it overrides the
        // template's reasoning settings.
        costMode: 'free',
        // Pass empty projectFiles to skip the SDK's tree-sitter WASM
        // initialization (computeProjectIndex), which hangs/crashes under
        // Bun due to an Emscripten/WebAssembly incompatibility. The SDK
        // only uses tree-sitter for its built-in code_search tool, which
        // we override with kory__grep anyway. Code context is provided by
        // Koryphaios via the system prompt and tool results.
        projectFiles: {},
        // When using a custom agent definition, pass it in agentDefinitions
        // so the SDK can resolve the agent id.
        ...(agentDef ? { agentDefinitions: [agentDef] } : {}),
        ...(modelId && !agentDef ? { params: { model: modelId } } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      } as Parameters<typeof client.run>[0])
      .then((result: RunState) => {
        // If the run produced a lastMessage output, emit it as a final
        // content delta (the SDK may not emit a text event for the very
        // last message in some agent configurations).
        if (result.output?.type === 'lastMessage' && Array.isArray(result.output.value)) {
          const lastText = result.output.value
            .filter(
              (part: unknown): part is { type: string; text?: string } =>
                typeof part === 'object' &&
                part !== null &&
                (part as { type?: string }).type === 'text',
            )
            .map((part: { type: string; text?: string }) => part.text ?? '')
            .join('');
          if (lastText.trim()) {
            eventQueue.push({ type: 'content_delta', content: lastText });
          }
        }
      })
      .catch((err: unknown) => {
        runError = err instanceof Error ? err : new Error(String(err));
        resolveEvent?.();
      })
      .finally(() => {
        runFinished = true;
        resolveEvent?.();
      });

    // Drain the event queue as events arrive.
    while (!runFinished || eventQueue.length > 0) {
      if (eventQueue.length === 0) {
        // Wait for the next event or run completion.
        await new Promise<void>((resolve) => {
          resolveEvent = resolve;
        });
        resolveEvent = null;
        if (runError) break;
        continue;
      }
      yield eventQueue.shift()!;
    }

    await runPromise;

    const finalRunError = runError as Error | null;
    if (finalRunError) {
      yield {
        type: 'error',
        error: `Freebuff SDK run failed: ${finalRunError.message}`,
      };
      return;
    }

    // Defensive: if the SDK produced zero events, emit a minimal delta so
    // the manager doesn't see a completely empty response.
    if (eventQueue.length === 0 && !finalRunError) {
      yield { type: 'content_delta', content: '' };
    }

    yield { type: 'complete', finishReason: 'end_turn' };
  }
}

// ─── Kory ToolContext builder ───────────────────────────────────────────────
// Mirrors KoryManager's context construction so overridden tools flow through
// the exact same permission/approval/recording pipeline as native Kory tools.

export async function buildKoryToolContext(
  sessionId: string,
  cwd: string,
  role: 'manager' | 'worker' | 'critic',
  interactionMode: 'act' | 'plan',
  request: StreamRequest,
  activeProvider = 'freebuff',
): Promise<ToolContext> {
  const ctx = getContext();
  // Session-scoped: this chat's own approval preset, not the workspace default.
  const settings = loadAgentSettingsForSession(cwd, sessionId);
  // Plan mode is an interaction posture, not a permission setting: workers
  // follow the same sub-agent policy whether the chat is planning or acting.
  const permissionPolicy =
    role === 'worker'
      ? resolveSubAgentPermissionPolicy(settings, settings.subAgentApproval)
      : resolveToolPermissionPolicy(settings, interactionMode);

  // Resolve the active goal/item for this session (if any) so tool calls
  // are attributed correctly in the change log.
  let goalId: string | undefined;
  let goalItemId: string | undefined;
  try {
    const goals = await ctx.goals.list();
    const activeGoal = goals.find(
      (g) =>
        g.execution?.sessionId === sessionId &&
        (g.status === 'queued' || g.status === 'planning' || g.status === 'running'),
    );
    goalId = activeGoal?.id;
    goalItemId = activeGoal?.checklist.find((i) => i.status === 'running')?.id;
  } catch {
    // Goals store may not be initialized in test contexts — non-fatal.
  }

  return {
    sessionId,
    agentId: `${activeProvider}:${role}`,
    agentName: role === 'worker' ? 'Worker agent' : role === 'manager' ? 'Kory' : 'Critic',
    callerRole: role,
    ...(role === 'manager'
      ? {
          renameSession: (title: string) => ctx.kory.renameSession(sessionId, title),
          setChatMode: (request: { interactionMode?: unknown; agentMode?: unknown }) =>
            ctx.kory.setChatMode(sessionId, request),
        }
      : {}),
    activeProvider,
    activeModel: request.model,
    reasoningLevel: request.reasoningLevel,
    goalId,
    goalItemId,
    workingDirectory: cwd,
    allowedPaths: [],
    isSandboxed: role === 'critic' || permissionPolicy.mode !== 'yolo',
    permissionPolicy,
    approvedToolCallIds: new Set(),
    signal: request.signal,
    waitForUserInput: (question: string, options: string[]) =>
      ctx.kory.requestToolApproval(sessionId, question, options),
    ...(role === 'worker' ? { waitForToolApproval } : {}),
    recordChange: (change) => {
      ctx.kory.recordChange?.(sessionId, change);
    },
    emitFileEdit: (e) => {
      wsBroker.publish('custom', {
        type: 'stream.file_delta' as WSMessage['type'],
        payload: { agentId: activeProvider, ...e },
        timestamp: Date.now(),
        sessionId,
      });
    },
    emitFileComplete: (e) => {
      wsBroker.publish('custom', {
        type: 'stream.file_complete' as WSMessage['type'],
        payload: { agentId: activeProvider, ...e },
        timestamp: Date.now(),
        sessionId,
      });
    },
    // Wire delegation so kory__delegate_to_worker (exposed as a custom tool
    // below) can spawn worker agents through the same pipeline as KoryManager.
    delegateToWorker: (task: string, domainHint?: string) =>
      ctx.kory.runWorkerPipeline(sessionId, task, undefined, request.reasoningLevel, domainHint),
  };
}

// ─── overrideTools: route native SDK tools through Kory ─────────────────────
// Each override intercepts the SDK's native tool call and dispatches it
// through Kory's ToolRegistry.execute(), which enforces permission policy,
// approval gating, sandboxing, and change recording — identical to how the
// KoryManager runs its own tool calls.
//
// Web tools (web_search, read_url) are intentionally NOT overridden: they
// run server-side on Codebuff's backend with no local side effects, so they
// stay native (same policy as the other CLI providers keeping native web
// search/fetch).

type OverrideMap = NonNullable<
  NonNullable<ConstructorParameters<typeof CodebuffClient>[0]>['overrideTools']
>;

export function buildOverrideTools(toolCtx: ToolContext, callPrefix = 'freebuff'): OverrideMap {
  const ctx = getContext();

  const dispatch = async (
    koryToolName: string,
    input: Record<string, unknown>,
  ): Promise<string> => {
    const result = await ctx.tools.execute(toolCtx, {
      id: `${callPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: koryToolName,
      input,
    });
    return result.output;
  };

  return {
    // ── File writes ──
    write_file: async (input: { path: string; content: string; instructions?: string }) => {
      const output = await dispatch('write_file', {
        path: input.path,
        content: input.content,
      });
      return [
        { type: 'json' as const, value: { file: input.path, message: output, unifiedDiff: '' } },
      ];
    },

    // ── File edits (str_replace → kory edit_file) ──
    str_replace: async (input: {
      path: string;
      replacements: Array<{ old: string; new: string; allowMultiple?: boolean }>;
    }) => {
      // Kory's edit_file does one old/new pair at a time; batch them.
      let lastOutput = '';
      for (const r of input.replacements) {
        lastOutput = await dispatch('edit_file', {
          path: input.path,
          old_str: r.old,
          new_str: r.new,
        });
      }
      return [
        {
          type: 'json' as const,
          value: { file: input.path, message: lastOutput, unifiedDiff: '' },
        },
      ];
    },

    // ── Apply patch (create/update/delete via unified diff) ──
    apply_patch: async (input: {
      operation:
        | { type: 'create_file'; path: string; diff: string }
        | { type: 'update_file'; path: string; diff: string }
        | { type: 'delete_file'; path: string };
    }) => {
      const op = input.operation;
      if (op.type === 'delete_file') {
        const output = await dispatch('delete_file', { path: op.path });
        return [
          {
            type: 'json' as const,
            value: { message: output, applied: [{ file: op.path, action: 'delete' as const }] },
          },
        ];
      }
      if (op.type === 'create_file') {
        // For create_file, the diff IS the file content.
        const output = await dispatch('write_file', { path: op.path, content: op.diff });
        return [
          {
            type: 'json' as const,
            value: { message: output, applied: [{ file: op.path, action: 'add' as const }] },
          },
        ];
      }
      // update_file: the SDK passes a unified diff. Kory's edit_file/patch
      // tools work with old/new string pairs, not raw diffs. Rather than
      // parse the diff (fragile), instruct the agent to use str_replace —
      // the SDK's other edit tool that IS routed through Kory with explicit
      // old/new strings.
      return [
        {
          type: 'json' as const,
          value: {
            errorMessage:
              'apply_patch update_file is not supported through Kory. Use str_replace with explicit old/new strings instead — str_replace is routed through kory__edit_file with full permission gating.',
          },
        },
      ];
    },

    // ── Terminal commands → kory__bash ──
    run_terminal_command: async (input: {
      command: string;
      process_type?: 'SYNC' | 'BACKGROUND';
      cwd?: string;
      timeout_seconds?: number;
    }) => {
      const output = await dispatch('bash', {
        command: input.command,
        ...(input.cwd ? { workingDirectory: input.cwd } : {}),
        ...(input.timeout_seconds ? { timeout: input.timeout_seconds } : {}),
        ...(input.process_type === 'BACKGROUND' ? { isBackground: true } : {}),
      });
      return [
        {
          type: 'json' as const,
          value: { command: input.command, message: output, stdout: output, exitCode: 0 },
        },
      ];
    },

    // ── Directory listing → kory__ls ──
    list_directory: async (input: { path: string }) => {
      const output = await dispatch('ls', { path: input.path });
      return [
        {
          type: 'json' as const,
          value: { files: [], directories: [], path: input.path, message: output },
        },
      ];
    },

    // ── Glob → kory__glob ──
    glob: async (input: { pattern: string; cwd?: string }) => {
      const output = await dispatch('glob', {
        pattern: input.pattern,
        ...(input.cwd ? { path: input.cwd } : {}),
      });
      // Kory's glob returns a newline-delimited list; split into an array.
      const files = output.split('\n').filter(Boolean);
      return [{ type: 'json' as const, value: { files, count: files.length, message: output } }];
    },

    // ── Code search → kory__grep ──
    code_search: async (input: {
      pattern: string;
      flags?: string;
      cwd?: string;
      maxResults?: number;
    }) => {
      const output = await dispatch('grep', {
        pattern: input.pattern,
        ...(input.cwd ? { path: input.cwd } : {}),
        ...(input.maxResults ? { maxResults: input.maxResults } : {}),
        // Map regex flags to caseSensitive (the only flag Kory's grep
        // supports). 'i' → case-insensitive; everything else is ignored
        // since ripgrep handles it natively via the pattern.
        ...(input.flags?.includes('i') ? { caseSensitive: false } : {}),
      });
      return [{ type: 'json' as const, value: { stdout: output, message: output, exitCode: 0 } }];
    },

    // ── read_files → kory__read_file (one at a time) ──
    read_files: async (input: { filePaths: string[] }) => {
      const results: Record<string, string | null> = {};
      for (const filePath of input.filePaths) {
        try {
          const output = await dispatch('read_file', { path: filePath });
          results[filePath] = output;
        } catch {
          results[filePath] = null;
        }
      }
      return results;
    },

    // web_search and read_url are NOT overridden — they run server-side on
    // Codebuff's backend and have no local side effects. Keeping them native
    // matches the policy for other CLI providers (grok, claude, codex) which
    // also keep their native web search/fetch.
  };
}

// ─── customToolDefinitions: bridge Kory-only tools into the SDK agent ────────
// The SDK's `base` agent only has filesystem/command/web tools. Kory's notes,
// memory, delegation, and resource budget tools are NOT part of the SDK's
// tool set. We bridge them via customToolDefinitions, which lets the agent
// call them as native tools — each call dispatches through Kory's
// ToolRegistry, getting the same permission gating and change recording.

/** Every Kory control-plane tool bridged into SDK agents as a custom tool.
 *  The agent definition's toolNames MUST list these exact names — the SDK
 *  filters both exposed definitions and invocations by template membership,
 *  so a custom tool absent here is silently unavailable to the agent. */
export const KORY_CUSTOM_TOOL_NAMES = [
  'kory_record_work_note',
  'kory_create_note',
  'kory_read_note',
  'kory_update_note',
  'kory_delete_note',
  'kory_search_notes',
  'kory_list_notes',
  'kory_recall_notes',
  'kory_retrieve_note_context',
  'kory_render_note',
  'kory_link_notes',
  'kory_unlink_notes',
  'kory_propose_note_relationship',
  'kory_review_note_relationship',
  'kory_get_note_backlinks',
  'kory_get_note_graph_summary',
  'kory_delegate_to_worker',
  'kory_get_resource_budget',
  'kory_ask_user',
] as const;

export function buildCustomToolDefinitions(toolCtx: ToolContext): CustomToolDefinition[] {
  const ctx = getContext();
  const dispatch = async (
    koryToolName: string,
    input: Record<string, unknown>,
  ): Promise<string> => {
    const result = await ctx.tools.execute(toolCtx, {
      id: `freebuff-custom-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: koryToolName,
      input,
    });
    return result.output;
  };

  const tools: CustomToolDefinition[] = [];

  // ── Notes: evidence-backed work result ──
  // List fields accept a bare string / newline block as well as an array; the
  // tool normalizes both, and rejecting here only costs the model a turn.
  const noteList = z.union([z.array(z.string()), z.string()]).optional();
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_record_work_note',
      inputSchema: z.object({
        title: z.string().describe('Specific result or decision title'),
        summary: z.string().describe('Concise outcome grounded in supplied evidence'),
        status: z.enum(['completed', 'partial', 'blocked', 'decision']),
        objective: z.string().optional(),
        decisions: noteList,
        changedFiles: noteList,
        commands: noteList,
        tests: z
          .union([
            z.array(
              z.object({
                name: z.string(),
                outcome: z.enum(['pass', 'fail', 'not-run']),
                evidence: z.string().optional(),
              }),
            ),
            z.array(z.string()),
            z.string(),
          ])
          .optional(),
        evidence: noteList,
        risks: noteList,
        followUps: noteList,
        relatedNotes: noteList,
        includeInContext: z.boolean().optional(),
      }),
      description:
        'Record a structured work result with Koryphaios-owned session and available provider, model, agent, and goal provenance.',
      endsAgentStep: false,
      execute: async (input) => {
        const output = await dispatch('record_work_note', input);
        return [{ type: 'json', value: { message: output } }];
      },
    }),
  );

  // ── Notes: create ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_create_note',
      inputSchema: z.object({
        title: z.string().describe('Note title (must be unique for wikilink resolution)'),
        content: z
          .string()
          .describe('Markdown content. Use [[Note Title]] to link to other notes.'),
        folderPath: z.string().optional().describe('Folder path like /Research/AI (default: /)'),
        tags: z.array(z.string()).optional().describe('Tags for the note'),
      }),
      description:
        'Create a new note in the Koryphaios knowledge network. Supports [[wikilinks]] in content that automatically create graph edges to other notes.',
      endsAgentStep: false,
      execute: async (input) => {
        const output = await dispatch('create_note', input);
        return [{ type: 'json', value: { message: output } }];
      },
    }),
  );

  // ── Notes: search ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_search_notes',
      inputSchema: z.object({
        query: z.string().describe('Search query'),
      }),
      description:
        'Search notes by keyword across title, content, and tags. Returns matching notes with metadata.',
      endsAgentStep: false,
      execute: async (input) => {
        const output = await dispatch('search_notes', input);
        return [{ type: 'json', value: { results: output } }];
      },
    }),
  );

  // ── Notes: list ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_list_notes',
      inputSchema: z.object({
        folderPath: z.string().optional().describe('Folder path to list (default: /)'),
      }),
      description: 'List notes in the knowledge network, optionally filtered by folder.',
      endsAgentStep: false,
      execute: async (input) => {
        const output = await dispatch('list_notes', input);
        return [{ type: 'json', value: { notes: output } }];
      },
    }),
  );

  // ── Notes: read ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_read_note',
      inputSchema: z.object({
        title: z.string().describe('Note title to read'),
      }),
      description: 'Read a note by title from the knowledge network.',
      endsAgentStep: false,
      execute: async (input) => {
        const output = await dispatch('read_note', input);
        return [{ type: 'json', value: { content: output } }];
      },
    }),
  );

  // ── Delegate to worker ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_delegate_to_worker',
      inputSchema: z.object({
        task: z.string().describe('Clear task description for the worker'),
        domain: z.string().optional().describe('Optional: ui | backend | general | test | review'),
        worktree: z
          .boolean()
          .optional()
          .describe(
            'false for read-only research; true for file edits; omit to follow the chat setting',
          ),
      }),
      description:
        "Delegate a task to a specialist worker (sub-agent). The worker runs through Koryphaios's worker pipeline with its own model pool, dedicated context and permission gating.",
      endsAgentStep: true,
      execute: async (input) => {
        if (!toolCtx.delegateToWorker) {
          return [{ type: 'json', value: { error: 'Delegation not available in this context.' } }];
        }
        const output = await toolCtx.delegateToWorker(
          input.task,
          input.domain,
          undefined,
          undefined,
          undefined,
          input.worktree,
        );
        return [{ type: 'json', value: { result: output } }];
      },
    }),
  );

  // ── Get resource budget ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_get_resource_budget',
      inputSchema: z.object({}),
      description:
        'Read a secret-free snapshot of provider-reported API balances and subscription quota windows for cost/capacity decisions.',
      endsAgentStep: false,
      execute: async () => {
        const output = await dispatch('get_resource_budget', {});
        return [{ type: 'json', value: { budget: output } }];
      },
    }),
  );

  // ── Notes: update content/metadata ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_update_note',
      inputSchema: z.object({
        id: z.string().optional().describe('Note ID (preferred when known)'),
        title: z.string().optional().describe('Note title to look up when no ID'),
        newTitle: z.string().optional().describe('Rename the note to this title'),
        content: z.string().optional().describe('Replacement markdown content'),
        tags: z.array(z.string()).optional(),
        folderPath: z.string().optional(),
        pinned: z.boolean().optional(),
        includeInContext: z
          .boolean()
          .optional()
          .describe('Whether the note is injected into future agent context'),
      }),
      description:
        'Update a note in the Koryphaios knowledge network. Revision-checked: concurrent edits are never silently overwritten.',
      endsAgentStep: false,
      execute: async (input) => {
        const output = await dispatch('update_note', input);
        return [{ type: 'json', value: { message: output } }];
      },
    }),
  );

  // ── Notes: delete (permission-gated by the registry) ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_delete_note',
      inputSchema: z.object({
        id: z.string().optional().describe('Note ID (preferred when known)'),
        title: z.string().optional().describe('Note title when ID is unknown'),
      }),
      description:
        'Move a note to the recoverable trash. Requires the chat to permit note deletion.',
      endsAgentStep: false,
      execute: async (input) => {
        const output = await dispatch('delete_note', input);
        return [{ type: 'json', value: { message: output } }];
      },
    }),
  );

  // ── Notes: recall by exact title/id or keyword ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_recall_notes',
      inputSchema: z.object({
        query: z.string().optional().describe('Search title/content/tags'),
        titles: z.array(z.string()).optional().describe('Exact note titles'),
        ids: z.array(z.string()).optional().describe('Note IDs'),
        limit: z.number().optional().describe('Max notes to return (default 10)'),
      }),
      description:
        'Recall notes by exact title, ID, or keyword. Returns note bodies with metadata for grounded reading.',
      endsAgentStep: false,
      execute: async (input) => {
        const output = await dispatch('recall_notes', input);
        return [{ type: 'json', value: { results: output } }];
      },
    }),
  );

  // ── Notes: bounded associative retrieval — the primary network navigation op ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_retrieve_note_context',
      inputSchema: z.object({
        query: z.string().describe('Task or question to retrieve evidence for'),
        seedIds: z
          .array(z.string())
          .optional()
          .describe('Optional known note IDs to seed graph expansion'),
        limit: z.number().optional().describe('Max notes (1-12, default 6)'),
        maxHops: z.number().optional().describe('Graph expansion depth (0-2, default 1)'),
        maxChars: z.number().optional().describe('Output character budget'),
        excerptChars: z.number().optional().describe('Per-note excerpt size'),
        semantic: z
          .boolean()
          .optional()
          .describe('Enable opt-in semantic seeding when an embedding provider is configured'),
      }),
      description:
        'Retrieve bounded, explainable evidence from the note network: lexical matches plus accepted typed relationships expanded up to 2 hops, with paths and truncation honestly reported. This is the primary way to navigate large note networks.',
      endsAgentStep: false,
      execute: async (input) => {
        const output = await dispatch('retrieve_note_context', input);
        return [{ type: 'json', value: { context: output } }];
      },
    }),
  );

  // ── Notes: rendered excerpt or document ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_render_note',
      inputSchema: z.object({
        id: z.string().optional().describe('Note ID from the catalog (preferred)'),
        title: z.string().optional().describe('Exact title when ID is unavailable'),
        mode: z
          .enum(['excerpt', 'document'])
          .optional()
          .describe('excerpt for context; document for full rendered output'),
        query: z.string().optional().describe('Text to center the excerpt around'),
        heading: z.string().optional().describe('Markdown heading whose section to extract'),
        maxChars: z.number().optional(),
      }),
      description:
        'Render a note as a focused excerpt (centered on a query or heading) or a full document.',
      endsAgentStep: false,
      execute: async (input) => {
        const output = await dispatch('render_note', input);
        return [{ type: 'json', value: { content: output } }];
      },
    }),
  );

  // ── Notes: explicit link creation ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_link_notes',
      inputSchema: z.object({
        fromId: z.string().optional(),
        fromTitle: z.string().optional(),
        toId: z.string().optional(),
        toTitle: z.string().optional(),
        syncContent: z
          .boolean()
          .optional()
          .describe('Append [[wikilink]] to the source note (default true)'),
      }),
      description:
        'Create a durable association between two notes. The link survives body edits and reparsing independently of wikilink text.',
      endsAgentStep: false,
      execute: async (input) => {
        const output = await dispatch('link_notes', input);
        return [{ type: 'json', value: { message: output } }];
      },
    }),
  );

  // ── Notes: remove a link ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_unlink_notes',
      inputSchema: z.object({
        fromId: z.string().optional(),
        fromTitle: z.string().optional(),
        toId: z.string().optional(),
        toTitle: z.string().optional(),
        syncContent: z
          .boolean()
          .optional()
          .describe('Remove the wikilink from the source note (default true)'),
      }),
      description: 'Remove a durable association between two notes.',
      endsAgentStep: false,
      execute: async (input) => {
        const output = await dispatch('unlink_notes', input);
        return [{ type: 'json', value: { message: output } }];
      },
    }),
  );

  // ── Notes: propose a typed evidence relationship ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_propose_note_relationship',
      inputSchema: z.object({
        fromId: z.string().describe('Source note ID'),
        toId: z.string().describe('Target note ID'),
        type: z
          .enum(['related_to', 'depends_on', 'supports', 'contradicts', 'supersedes'])
          .describe('Typed relationship kind'),
        evidence: z
          .string()
          .describe('Grounded evidence for the relationship, citing what both notes say'),
        expectedSourceRevision: z
          .number()
          .describe('Revision of the source note the evidence was read from'),
        expectedTargetRevision: z
          .number()
          .describe('Revision of the target note the evidence was read from'),
        weight: z.number().optional().describe('Retrieval strength 0-1, not calibrated confidence'),
      }),
      description:
        'Propose one typed, revision-bound evidence relationship between notes. Does not accept it as fact — proposals are reviewed before they participate in traversal. Read both endpoints first; never infer support or contradiction from similarity alone.',
      endsAgentStep: false,
      execute: async (input) => {
        const output = await dispatch('propose_note_relationship', input);
        return [{ type: 'json', value: { result: output } }];
      },
    }),
  );

  // ── Notes: review a proposed relationship ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_review_note_relationship',
      inputSchema: z.object({
        fromId: z.string(),
        toId: z.string(),
        status: z.enum(['accepted', 'rejected']),
        expectedRevision: z
          .number()
          .describe('The proposal revision being reviewed; stale evidence cannot be accepted'),
      }),
      description:
        'Accept or reject one proposed relationship at its expected revision. Only accepted relationships participate in retrieval traversal.',
      endsAgentStep: false,
      execute: async (input) => {
        const output = await dispatch('review_note_relationship', input);
        return [{ type: 'json', value: { result: output } }];
      },
    }),
  );

  // ── Notes: backlinks ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_get_note_backlinks',
      inputSchema: z.object({
        title: z.string().optional(),
        id: z.string().optional(),
      }),
      description: 'List notes that link to a given note.',
      endsAgentStep: false,
      execute: async (input) => {
        const output = await dispatch('get_note_backlinks', input);
        return [{ type: 'json', value: { backlinks: output } }];
      },
    }),
  );

  // ── Notes: network graph summary ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_get_note_graph_summary',
      inputSchema: z.object({}),
      description:
        'Summarize the note network: most-connected notes, structure, and coverage. Useful for orienting in a large vault before targeted retrieval.',
      endsAgentStep: false,
      execute: async () => {
        const output = await dispatch('get_note_graph_summary', {});
        return [{ type: 'json', value: { summary: output } }];
      },
    }),
  );

  // ── Ask user (for approval/clarification) ──
  tools.push(
    getCustomToolDefinition({
      toolName: 'kory_ask_user',
      inputSchema: z.object({
        question: z.string().describe('Question to ask the user'),
      }),
      description:
        'Ask the user a question when you need clarification or a decision. Use this sparingly — only when you cannot proceed without user input.',
      endsAgentStep: true,
      execute: async (input) => {
        const output = await dispatch('ask_user', { question: input.question });
        return [{ type: 'json', value: { answer: output } }];
      },
    }),
  );

  return tools;
}

// ─── SDK event translation ──────────────────────────────────────────────────

export function translateSdkEvent(
  event: PrintModeEvent,
  /** Inputs of calls awaiting their result: the SDK's result does not repeat them. */
  calls: Map<string, { input: string; shownAsFileEdit: boolean }> = new Map(),
): ProviderEvent[] | null {
  switch (event.type) {
    case 'text':
      return [{ type: 'content_delta', content: event.text }];

    case 'reasoning_delta':
      return [{ type: 'thinking_delta', thinking: event.text }];

    case 'tool_call': {
      // Kory already runs these through overrideTools. `tool_use_start` would
      // ask the turn to run them again and leave a row with no input open, so
      // the call is shown once, with its input, when its result arrives.
      const fileEvent = isFileTool(event.toolName)
        ? fileEditFromToolCall(event.toolName, event.input)
        : null;
      calls.set(event.toolCallId, {
        input: JSON.stringify(event.input ?? {}),
        shownAsFileEdit: !!fileEvent,
      });
      return fileEvent ? [fileEvent] : null;
    }

    case 'tool_result': {
      const call = calls.get(event.toolCallId);
      calls.delete(event.toolCallId);
      const result = codebuffToolResult(event.output);
      if (call?.shownAsFileEdit && !result.isError) return null;
      return [
        {
          type: 'tool_executed',
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          toolInput: call?.input,
          toolOutput: result.output,
          isError: result.isError,
        },
      ];
    }

    case 'finish':
      return [
        {
          type: 'complete',
          finishReason: 'end_turn',
        },
      ];

    case 'error':
      return [{ type: 'error', error: event.message }];

    case 'start':
    case 'download':
    case 'subagent_start':
    case 'subagent_finish':
      // Informational events — not surfaced as ProviderEvents.
      return null;

    default:
      return null;
  }
}

function isFileTool(toolName: string): boolean {
  return toolName === 'write_file' || toolName === 'str_replace' || toolName === 'apply_patch';
}

function fileEditFromToolCall(
  toolName: string,
  input: Record<string, unknown>,
): ProviderEvent | null {
  if (toolName === 'write_file') {
    const path = typeof input.path === 'string' ? input.path : undefined;
    const content = typeof input.content === 'string' ? input.content : undefined;
    if (!path) return null;
    return {
      type: 'file_edit',
      filePath: path,
      fileContent: content,
      fileOperation: 'create',
    };
  }
  if (toolName === 'str_replace' || toolName === 'apply_patch') {
    const path =
      typeof input.path === 'string'
        ? input.path
        : typeof input.filePath === 'string'
          ? input.filePath
          : undefined;
    if (!path) return null;
    return {
      type: 'file_edit',
      filePath: path,
      fileOperation: 'edit',
    };
  }
  return null;
}

// ─── Prompt building ────────────────────────────────────────────────────────

export function buildPrompt(systemPrompt: string | undefined, messages: ProviderMessage[]): string {
  const lines: string[] = [];
  const turns = messages.filter((m) => m.role !== 'system');

  // Single user turn → send its text verbatim.
  if (turns.length === 1 && turns[0].role === 'user') {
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
      parts.push('[image attachment omitted — Freebuff SDK harness is text-only]');
  }
  return parts.join('\n');
}

// ─── Dynamic model discovery via OpenRouter ─────────────────────────────────

function refreshModelsInBackground(): void {
  if (modelsFetchInProgress) return;
  modelsFetchInProgress = true;
  fetchFreebuffModels()
    .then((models) => {
      if (models.length > 0) {
        cachedModels = models;
        cachedModelsAt = Date.now();
        modelDiscoveryError = undefined;
        providerLog.debug(
          { provider: 'freebuff', models: models.map((m) => m.id) },
          'Freebuff model list refreshed from OpenRouter',
        );
      } else {
        modelDiscoveryError = 'No Freebuff-compatible models found on OpenRouter.';
      }
    })
    .catch((err) => {
      modelDiscoveryError = `Failed to fetch Freebuff models: ${err instanceof Error ? err.message : String(err)}`;
      providerLog.warn({ provider: 'freebuff', err }, 'Freebuff model list refresh failed');
    })
    .finally(() => {
      modelsFetchInProgress = false;
    });
}

interface OpenRouterModelMeta {
  id: string;
  name?: string;
  context_length?: number;
  pricing?: { prompt?: string; completion?: string; input_cache_read?: string };
  architecture?: { input_modalities?: string[] };
  supported_parameters?: string[];
  top_provider?: { context_length?: number; max_completion_tokens?: number };
}

/**
 * Best-effort fetch of OpenRouter's /models catalog, used only to enrich the
 * fixed freebuff menu with live context-window/pricing/vision metadata. Not
 * used to determine *which* models exist — that's FREEBUFF_MODEL_MENU, the
 * CLI's own ground truth. If this fetch fails, we still return the full
 * menu with generic (non-enriched) metadata rather than failing outright.
 */
async function fetchOpenRouterMetadata(): Promise<Map<string, OpenRouterModelMeta>> {
  const resp = await fetch(OPENROUTER_MODELS_URL);
  if (!resp.ok) {
    throw new Error(`OpenRouter /models returned ${resp.status}`);
  }
  const data = (await resp.json()) as { data?: OpenRouterModelMeta[] };
  const byId = new Map<string, OpenRouterModelMeta>();
  for (const m of data?.data ?? []) {
    byId.set(m.id, m);
  }
  return byId;
}

const FREEBUFF_LIVE_PREFIXES = [
  'deepseek/',
  'minimax/',
  'openai/gpt-5',
  'z-ai/',
  'mimo/',
  'anthropic/claude-fable',
];

async function fetchFreebuffModels(): Promise<ModelDef[]> {
  let metaById: Map<string, OpenRouterModelMeta>;
  try {
    metaById = await fetchOpenRouterMetadata();
  } catch (err) {
    providerLog.warn(
      { provider: 'freebuff', err },
      'Freebuff: OpenRouter metadata enrichment failed, falling back to generic model metadata',
    );
    metaById = new Map();
  }

  let models: ModelDef[] = [];
  if (metaById.size > 0) {
    const menuById = new Map(FREEBUFF_MODEL_MENU.map((e) => [e.modelId, e]));
    for (const [id, raw] of metaById) {
      const isLiveFreebuffModel =
        menuById.has(id) || FREEBUFF_LIVE_PREFIXES.some((p) => id.startsWith(p));
      if (!isLiveFreebuffModel) continue;
      const entry = menuById.get(id);
      const base = createGenericModel(id, 'freebuff');
      base.apiModelId = id;
      const enriched = enrichFromRemoteMetadata(raw, base);
      if (entry) {
        enriched.name = `${entry.displayName} — ${entry.tagline}`;
        enriched.canReason = entry.reasoningHardcoded;
        enriched.reasoningLevels = undefined;
      } else {
        enriched.canReason = false;
        enriched.reasoningLevels = undefined;
      }
      // OpenRouter metadata describes the remote model, not the capability of
      // Koryphaios's SDK adapter. The Freebuff SDK wrapper currently has no
      // verified image-content transport, so advertising vision here would
      // make the composer accept screenshots that the adapter then discards.
      enriched.vision = false;
      enriched.supportsAttachments = false;
      if (raw.pricing?.prompt) {
        const promptCost = parseFloat(raw.pricing.prompt);
        if (!isNaN(promptCost) && promptCost > 0) {
          enriched.costPerMInputTokens = promptCost * 1_000_000;
        }
      }
      if (raw.pricing?.completion) {
        const completionCost = parseFloat(raw.pricing.completion);
        if (!isNaN(completionCost) && completionCost > 0) {
          enriched.costPerMOutputTokens = completionCost * 1_000_000;
        }
      }
      if (raw.pricing?.input_cache_read) {
        const cacheCost = parseFloat(raw.pricing.input_cache_read);
        if (!isNaN(cacheCost) && cacheCost >= 0) {
          enriched.costPerMInputCached = cacheCost * 1_000_000;
        }
      }
      const maxOut = raw.top_provider?.max_completion_tokens;
      if (typeof maxOut === 'number' && maxOut > 0) {
        enriched.maxOutputTokens = maxOut;
      }
      if (!enriched.contextWindow || enriched.contextWindow === 0) {
        const ctx = raw.context_length ?? raw.top_provider?.context_length;
        if (typeof ctx === 'number' && ctx > 0) {
          enriched.contextWindow = ctx;
          enriched.contextVerified = true;
        }
      }
      models.push(enriched);
    }
    models.sort((a, b) => a.id.localeCompare(b.id));
  }

  if (models.length === 0) {
    models = FREEBUFF_MODEL_MENU.map((entry) => {
      const base = createGenericModel(entry.modelId, 'freebuff');
      base.apiModelId = entry.modelId;
      const raw = metaById.get(entry.modelId);
      const enriched = raw ? enrichFromRemoteMetadata(raw, base) : base;
      enriched.name = `${entry.displayName} — ${entry.tagline}`;
      enriched.canReason = entry.reasoningHardcoded;
      enriched.reasoningLevels = undefined;
      if (raw) {
        // See the live-catalog branch above: remote modality metadata cannot
        // override the adapter's currently text-only transport contract.
        enriched.vision = false;
        enriched.supportsAttachments = false;
        if (raw.pricing?.prompt) {
          const promptCost = parseFloat(raw.pricing.prompt);
          if (!isNaN(promptCost) && promptCost > 0) {
            enriched.costPerMInputTokens = promptCost * 1_000_000;
          }
        }
        if (raw.pricing?.completion) {
          const completionCost = parseFloat(raw.pricing.completion);
          if (!isNaN(completionCost) && completionCost > 0) {
            enriched.costPerMOutputTokens = completionCost * 1_000_000;
          }
        }
        if (raw.pricing?.input_cache_read) {
          const cacheCost = parseFloat(raw.pricing.input_cache_read);
          if (!isNaN(cacheCost) && cacheCost >= 0) {
            enriched.costPerMInputCached = cacheCost * 1_000_000;
          }
        }
        const maxOut = raw.top_provider?.max_completion_tokens;
        if (typeof maxOut === 'number' && maxOut > 0) {
          enriched.maxOutputTokens = maxOut;
        }
      }
      return enriched;
    });
  }

  // Multi-account: if multiple Freebuff accounts are discovered, duplicate
  // the model list per account with account-prefixed IDs so the user can
  // pick which account to use. With a single account, use bare model IDs.
  const accounts = discoverFreebuffAccounts();
  if (accounts.length > 1) {
    const multiAccountModels: ModelDef[] = [];
    for (const account of accounts) {
      for (const model of models) {
        const accountModel: ModelDef = {
          ...model,
          id: buildAccountModelId(account, model.id),
          name: `${model.name} (${account.label})`,
        };
        multiAccountModels.push(accountModel);
      }
    }
    return multiAccountModels;
  }

  return models;
}
