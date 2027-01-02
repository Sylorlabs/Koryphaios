// Provider abstraction layer — modeled after OpenCode's baseProvider pattern.
// Each provider implements a uniform streaming interface regardless of underlying API.

import type {
  ModelDef,
  ModelParameterKey,
  FusionSelection,
  ModelParameterValues,
  ProviderConfig,
  ProviderContextWindowControl,
  ProviderName,
} from '@koryphaios/shared';

// Export model catalog and helpers from the new modular structure
export * from './models';

// ─── Prompt-cache topology ──────────────────────────────────────────────────

export type PromptCacheLaneKind =
  'manager' | 'worker' | 'critic' | 'compaction' | 'research' | 'memory' | 'default';

// ─── Provider Events (streaming protocol) ───────────────────────────────────

export type ProviderEventType =
  | 'content_delta'
  | 'thinking_delta'
  /** The provider reported its reasoning block ended. Display-only, and the
   *  only accurate end time for CLI harnesses: they surface a tool call only
   *  after running it, which otherwise inflates the reasoning duration. */
  | 'thinking_stop'
  | 'tool_use_start'
  | 'tool_use_delta'
  | 'tool_use_stop'
  | 'usage_update'
  /** The provider is still alive but temporarily queued for capacity. */
  | 'waiting'
  /** A transient attempt failed and the registry is backing off before retrying it. */
  | 'retry_scheduled'
  /** Discard the failed attempt's trailing reasoning/text before the retry
   *  streams. Completed tool activity from before the failure is kept. */
  | 'attempt_reset'
  // Emitted by AGENTIC providers (CLI harnesses like claude-code) that execute their own
  // tools internally. Unlike tool_use_*, these are already-done actions to DISPLAY, not to
  // execute — the manager surfaces them (live file preview / tool feed) without re-running.
  | 'file_edit'
  | 'tool_executed'
  | 'complete'
  | 'error'
  | 'cli_commands';

/** Opaque tool continuation data lives only for the current provider exchange.
 * Symbol keys survive internal object spread and are omitted from JSON used for
 * logs, tool inputs, persisted transcripts and remote clients. */
export const toolContinuation = Symbol('providerToolContinuation');
interface ToolContinuation {
  provider: string;
  model: string;
  sessionId?: string;
  accountId?: string;
  wireId?: string;
  thoughtSignature?: string;
}

export interface ProviderEvent {
  [toolContinuation]?: ToolContinuation;
  type: ProviderEventType;
  /** API research adapter's structured service-provided source URLs. Unlike
   * prose URL matching, this must only be emitted from actual native search
   * result/citation metadata for this completed research-only attempt. */
  nativeResearchSources?: readonly string[];
  content?: string;
  thinking?: string;
  /** Reasoning-token count or estimate, as reported by the adapter. */
  thinkingTokens?: number;
  /** An explicit reasoning-phase start can arrive before any visible text. */
  started?: true;
  /** A currently open provider snapshot can be active with no usable clock. */
  active?: true;
  /** Display provenance when the provider identifies a trace or a summary. */
  reasoningKind?: 'trace' | 'summary';
  /** The provider only reported reasoning at its end, so elapsed time cannot be
   *  measured. Consumers must show that instead of a computed duration. */
  timeUnknown?: boolean;
  /** Provider-measured duration for reasoning or tool execution, independent of stream arrival. */
  durationMs?: number;
  /** With `timeUnknown` on `thinking_stop`: how long the whole provider step
   *  took (reasoning, answer and tools). Never shown as thinking time. */
  stepMs?: number;
  toolCallId?: string;
  toolName?: string;
  toolInput?: string;
  /** Actual USD charge returned by the provider, including an explicit zero. */
  reportedCostUsd?: number;
  tokensIn?: number;
  tokensOut?: number;
  /** True when tokensIn is cumulative across the turn's internal provider
   *  requests (agentic CLI harnesses such as Codex) rather than the final
   *  live context occupancy. Consumers must clamp it to the trusted window,
   *  surface it as estimated, and never trigger auto-compact on it. */
  estimated?: boolean;
  /** Input tokens processed across every provider request in one agentic turn.
   * This may differ from `tokensIn`, which is the final context occupancy used
   * by Kory's context meter. Billing prefers this field when present. */
  billingTokensIn?: number;
  /** Output tokens processed across every provider request in one agentic turn. */
  billingTokensOut?: number;
  /** Per-request usage retained for threshold-sensitive provider pricing.
   * Billing records these samples instead of the aggregate fields when set. */
  billingUsageSamples?: Array<{
    tokensIn: number;
    tokensOut: number;
    tokensCacheRead?: number;
    tokensCacheWrite?: number;
  }>;
  /** Limits of the provider evidence behind this usage sample. */
  usagePrecision?: 'provider-reported' | 'input-context-only';
  /** Human-readable provider wait reason, such as a CLI seat queue. */
  waitingReason?: string;
  /** 1-based retry being scheduled after a transient failure. */
  retryAttempt?: number;
  /** Maximum number of retries after the first attempt. */
  retryMax?: number;
  /** Delay before the scheduled retry starts. */
  retryDelayMs?: number;
  /** Sanitized, bounded provider reason for the retry. */
  retryReason?: string;
  // Cached prompt tokens NOT already counted in tokensIn (Anthropic-style
  // usage, where input_tokens excludes cache reads/writes). Consumers add
  // tokensIn + tokensCache to get real context occupancy. Providers whose
  // prompt count already includes cached tokens (OpenAI-style) must omit this.
  tokensCache?: number;
  /** Cached input included inside tokensIn (OpenAI/Codex-style usage).
   *  Informational only: never add this to context occupancy again. */
  tokensCacheRead?: number;
  /** Input tokens written into a provider prompt cache. Depending on the
   * provider these may be included in tokensIn (OpenAI/Google) or excluded
   * from it (Anthropic). Informational and billing metadata only. */
  tokensCacheWrite?: number;
  /** The harness expected this request to reuse an already-warm cache route. */
  cacheExpectedWarm?: boolean;
  /** Provider telemetry proved an expected-warm request performed a fresh
   * cache write with zero cache reads. */
  cacheUnexpectedMiss?: boolean;
  /** Cache lane that produced the provider outcome, for user-facing diagnostics. */
  cacheLaneKind?: PromptCacheLaneKind;
  /** Account selected by Koryphaios for this provider-emitted usage event. */
  accountId?: string;
  finishReason?: 'end_turn' | 'tool_use' | 'max_tokens' | 'stop';
  error?: string;
  /** False vetoes an outer retry, including messages mentioning timeouts.
   *  Omit to let the host classify the text. True identifies a transient failure:
   *  a typed upstream `api_error`, a stream that died mid-flight, an empty
   *  response body, or an expired poll deadline. The registry retries the same
   *  model on this signal instead of inferring retryability from `error` text,
   *  so redacted/bounded display strings can never suppress a retry. Never set
   *  true for configuration, credential, or request-rejection failures — those
   *  must stay fail-closed. */
  errorTransient?: boolean;
  /** A signed tool was dispatched even if its CLI never reported the result. */
  toolDispatched?: boolean;
  // file_edit (agentic providers): a file the agent just created/edited.
  filePath?: string;
  fileContent?: string;
  fileOldContent?: string;
  fileOperation?: 'create' | 'edit';
  // tool_executed (agentic providers): a non-file tool the agent already ran.
  toolOutput?: string;
  isError?: boolean;
  /** Commands discovered from a native CLI session initialization event. */
  cliCommands?: CliCommand[];
}

export interface CliCommand {
  name: string;
  description?: string;
  category?: 'builtin' | 'skill' | 'plugin' | 'custom';
}

// ─── Tool definition for provider calls ─────────────────────────────────────

export interface ProviderToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

// ─── Message format for provider calls ──────────────────────────────────────

/** Minimal tool call shape for assistant messages so APIs accept following "tool" messages. */
export interface ProviderToolCall {
  [toolContinuation]?: ToolContinuation;
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ProviderMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string | ProviderContentBlock[];
  /** Assistant reasoning returned by the provider, verbatim. Never synthesize missing reasoning. */
  reasoningContent?: string;
  /** Required for role "tool": ID of the tool call this result belongs to. */
  tool_call_id?: string;
  /** Required when following messages have role "tool": assistant must include tool_calls. */
  tool_calls?: ProviderToolCall[];
  /** Provider that authored an assistant row. Host-internal routing metadata
   *  for cross-provider handoff decisions; adapters must not serialize it. */
  producerProvider?: string;
}

/** True when the most recent assistant message was authored by a *different*
 *  provider than `selfName`. Resumable native-conversation adapters use this
 *  to force a fresh conversation (full-history replay) after a cross-provider
 *  handoff — the stale native transcript never saw the other provider's reply,
 *  and `buildAntigravityTurnPrompt` would otherwise send only the new user
 *  turn. Missing provenance returns false (keep legacy resume behavior; the
 *  host stamps producerProvider on loaded history and on every append). */
export function lastAssistantFromOtherProvider(
  messages: readonly ProviderMessage[],
  selfName: string,
): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== 'assistant') continue;
    return m.producerProvider !== undefined && m.producerProvider !== selfName;
  }
  return false;
}

/** True when the native transcript needs a fresh history replay. A foreign
 *  reply, recent compaction, unanswered user turn, or destination-specific
 *  projection can make the native transcript stale. */
export function contextMovedSinceNativeTurn(
  messages: readonly ProviderMessage[],
  selfName: string,
): boolean {
  // A projection is derived again against the destination window. Even a
  // native session whose last answer was ours may hold the unprojected prompt.
  if (messages.some(isContextProjectionMessage)) return true;
  let unseenUserMessages = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'assistant') {
      return m.producerProvider !== undefined && m.producerProvider !== selfName;
    }
    if (isContextCheckpointMessage(m)) {
      // A checkpoint authored by this provider with no foreign assistant
      // after it still replaced the transcript the native session holds, so
      // callers must not resume. Its producer is stamped on load (see
      // `producerProvider` on system/user rows); an unstamped checkpoint
      // from another provider's compaction is likewise a move.
      return true;
    }
    // A failed or interrupted switch may have left another user message with
    // no assistant row. Native resume normally sends only the latest input.
    if (m.role === 'user' && ++unseenUserMessages > 1) return true;
  }
  return false;
}

export function isContextProjectionMessage(message: ProviderMessage): boolean {
  return (
    (message.role === 'system' || message.role === 'user') &&
    typeof message.content === 'string' &&
    message.content.startsWith('[KORY_CONTEXT_PROJECTION')
  );
}

export function isContextCheckpointMessage(message: ProviderMessage): boolean {
  if (typeof message.content !== 'string') return false;
  return (
    message.content.startsWith('[KORY_COMPACTION]') ||
    isContextProjectionMessage(message) ||
    message.content.startsWith('Authoritative compacted context:')
  );
}

/** Project internal messages onto the wire shape for one target provider.
 *  - Drops `reasoningContent` from assistant rows produced by a *different*
 *    provider (foreign thinking/signatures must never be replayed — AGENTS.md
 *    Invariant 3: reasoning is provider input). Unknown provenance keeps the
 *    legacy replay so same-provider parity is unchanged.
 *  - Drops orphaned tool results (no preceding assistant tool_call carrying
 *    that id — e.g. after compaction/pruning dropped the call) so strict wire
 *    adapters never see a tool_result with no matching tool_use. */
export function projectMessagesForProvider(
  messages: readonly ProviderMessage[],
  targetProvider?: string,
): ProviderMessage[] {
  const knownToolCallIds = new Set<string>();
  for (const m of messages) {
    if (m.role === 'assistant' && m.tool_calls?.length) {
      for (const tc of m.tool_calls) if (tc.id) knownToolCallIds.add(tc.id);
    }
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content)
        if (b.type === 'tool_use' && b.toolCallId) knownToolCallIds.add(b.toolCallId);
    }
  }
  const out: ProviderMessage[] = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      const blockIds = Array.isArray(m.content)
        ? m.content.filter((b) => b.type === 'tool_result').map((b) => b.toolCallId)
        : [];
      const linked =
        (m.tool_call_id != null && knownToolCallIds.has(m.tool_call_id)) ||
        blockIds.some((bid) => bid != null && knownToolCallIds.has(bid));
      if (!linked) continue;
    }
    // Block-form histories (Anthropic-style) can carry orphaned tool_result
    // blocks inside assistant/user content after compaction dropped the
    // matching tool_use — strip those blocks, keep the rest of the message.
    const content = Array.isArray(m.content)
      ? m.content.filter(
          (b) =>
            b.type !== 'tool_result' ||
            (b.toolCallId != null && knownToolCallIds.has(b.toolCallId)),
        )
      : m.content;
    // Several native serializers replace system rows with their harness
    // prompt. The checkpoint belongs to the conversation, so replay it the
    // same way as a stored compaction checkpoint, through the history lane.
    const role = m.role === 'system' && isContextProjectionMessage(m) ? 'user' : m.role;
    const msg: ProviderMessage = { role, content };
    if (m.producerProvider !== undefined) msg.producerProvider = m.producerProvider;
    if (
      m.role === 'assistant' &&
      m.reasoningContent !== undefined &&
      (targetProvider === undefined ||
        m.producerProvider === undefined ||
        m.producerProvider === targetProvider)
    )
      msg.reasoningContent = m.reasoningContent;
    if (m.role === 'tool' && m.tool_call_id != null) msg.tool_call_id = m.tool_call_id;
    if (m.role === 'assistant' && m.tool_calls?.length) {
      msg.tool_calls = m.tool_calls.map((call) => {
        const state = call[toolContinuation];
        return !state || state.provider === targetProvider
          ? call
          : { id: call.id, name: call.name, input: call.input };
      });
    }
    out.push(msg);
  }
  return out;
}

export interface ProviderContentBlock {
  type: 'text' | 'image' | 'audio' | 'video' | 'tool_use' | 'tool_result';
  text?: string;
  toolCallId?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolOutput?: string;
  isError?: boolean;
  imageData?: string;
  imageMimeType?: string;
  mediaData?: string;
  mediaMimeType?: string;
}

// ─── Stream request ─────────────────────────────────────────────────────────

export type ProviderSteeringOutcome = 'delivered' | 'late' | 'unsupported' | 'uncertain';

/** An input channel scoped to one active native turn, never a session-wide command. */
export interface ProviderSteeringHandle {
  steer(input: {
    id: string;
    text: string;
    /** The provider accepted the RPC and has not yet confirmed the input item. */
    onAccepted?: () => void;
    /** Correlated provider input, including evidence arriving after an uncertain result. */
    onDelivered?: () => void;
  }): Promise<ProviderSteeringOutcome>;
}

export interface StreamRequest {
  /** Host-owned route pin. Remote inference cannot fall through to an adapter
   * with different credentials or native tool authority when availability changes. */
  requiredProvider?: string;
  /** Peer turns must not even probe another adapter when this route is unavailable. */
  exactRecipientRoute?: boolean;
  model: string;
  /** Optional provider account ID when multiple accounts exist for the provider. */
  accountId?: string;
  messages: ProviderMessage[];
  systemPrompt: string;
  tools?: ProviderToolDef[];
  /** Turn-level subset of the declared tool universe that may be called.
   * Keeping this separate lets provider tool declarations stay byte-stable
   * for prompt caching while host policy can still change per turn. */
  allowedToolNames?: string[];
  maxTokens?: number;
  temperature?: number;
  /** For reasoning models — never restrict this. Can be "low"|"medium"|"high" or provider-specific like "8192" */
  reasoningLevel?: string;
  /** Request accelerated processing when the selected route actually supports it.
   * Providers must translate this into their own documented service-tier control.
   * Kept for backward compatibility — the API boundary normalizes it to `speedTier`. */
  fastMode?: boolean;
  /** The vendor-confirmed faster serving tier chosen in the composer — an id from
   * the model's `speedTiers` ('fast', 'priority', 'highspeed', 'ultraspeed', …).
   * Providers translate it into their own service-tier field or variant slug. */
  speedTier?: string;
  /** User-tunable request parameter overrides chosen in the composer's Model
   * settings panel — already sanitized against the model's `parameters`
   * before an adapter reads them. Unset keys mean the provider's own
   * default applies. */
  modelParameters?: ModelParameterValues;
  /** Devin Fusion slot selection (lead + sidekick) — only for the `fusion`
   * model; the provider validates it against the catalog's pairing matrix. */
  fusion?: FusionSelection;
  /** Explicit image capability correction, bound to the authorized route so
   * provider fallback never inherits another model's override. */
  imageInputOverride?: { provider: string; model: string };
  /** Signal to abort the stream */
  signal?: AbortSignal;
  /** Publish the active native turn's input channel, and clear it on terminal or teardown. */
  onSteeringReady?: (handle: ProviderSteeringHandle | null) => void;
  /** Project working directory — agentic CLI providers (claude-code) run + edit files here. */
  workingDirectory?: string;
  /** Koryphaios session id — used for provider conversation continuity and tool grants. */
  sessionId?: string;
  /** Persisted generation of any provider-owned native transcript for this session. */
  providerConversationRevision?: number;
  /** Nonlinear history (regenerate/rewind) must not resume or adopt a stale native transcript. */
  forceFreshConversation?: boolean;
  /** Host-imposed sandbox for a REMOTE agentic turn: the CLI runs on the host,
   *  so the host confines it (OS jail + tool gating). Absent for local turns
   *  (full access). See SandboxPolicy. */
  sandbox?: import('@koryphaios/shared').SandboxPolicy;
  /** Qualification-only provider control: refuse all native tools and run the
   * request in the provider's private inference workspace. */
  nativeToolsDisabled?: boolean;
  /** Harness-owned role. Native providers translate this into real CLI tool policy. */
  harnessRole?: 'manager' | 'worker' | 'critic';
  /** Host-only inbox identity for signed tools, independent of the provider session ID. */
  harnessAgentId?: string;
  /** Planning is an interaction mode, independent of the approval preset. */
  interactionMode?: 'act' | 'plan';
  /** Host-owned permission preset. Native CLI harnesses must not silently
   *  execute outside this policy. Non-YOLO turns run native tools read-only
   *  and route mutations through Kory's approval-gated tool bridge. */
  permissionMode?: 'yolo' | 'guarded' | 'edits' | 'ask' | 'custom';
  /** Versioned prompt/task provenance; providers transport but never invent these values. */
  promptManifestHash?: string;
  taskContractHash?: string;
  /** Harness-authored cache topology. Providers validate the prefix hash
   * before using it and silently fall back to implicit caching if stale. */
  promptCache?: PromptCachePlan;
  /** Unattended cache refresh policy selected by the workspace. */
  promptCacheKeepaliveMode?: 'economic' | 'always' | 'off';
  /** Optional explicit cache-lane override for nonstandard subprocesses.
   * Normal manager/worker/critic lanes are inferred from harnessRole. */
  cacheLaneKind?: PromptCacheLaneKind;
  /** Controlled diagnostics/benchmark override for testing whether reasoning
   * variants truly share one provider-native cache domain. Normal product
   * requests leave this unset and use the provider capability registry. */
  cacheReasoningScopeOverride?: 'shared' | 'isolated';
  /** Narrow provider-native research subprocess. It receives no Kory MCP,
   * workspace, or general agent authority and may only return cited text. */
  capabilityProfile?: 'research-only';
}

export interface PromptCachePlan {
  version: 1;
  /** Exact immutable prefix of systemPrompt, never a second source of truth. */
  stableSystemPrompt: string;
  stablePrefixHash: string;
  /** Opaque workspace namespace. Tabs in one project share it; unrelated
   * workspaces cannot collide even when their stable prompt text is identical. */
  workspaceScopeHash?: string;
  /** Hashes of named stable prompt sections for cache-break attribution. */
  stableComponentHashes?: Record<string, string>;
  /** Opaque, non-identifying routing bucket. Provider adapters may combine it
   * with model, tool-schema, and reasoning hashes. */
  cacheKey: string;
  strategy: 'hierarchical';
  /** Anthropic default. Other providers translate to their native policy. */
  ttl: '5m';
  estimatedStableTokens: number;
}

// ─── Provider lifecycle contract ────────────────────────────────────────────

/**
 * What an adapter can actually do with a turn after it has started. Every flag
 * must be backed by code in that adapter (cite it at the flag). The manager
 * branches on these flags, never on provider names (docs/architecture/provider-lifecycle.md).
 */
export interface LifecycleCapabilities {
  version: 1;
  /** Can stop an in-flight turn and report it as interrupted. */
  interrupt: boolean;
  /** Can continue a prior provider conversation from a stored handle. */
  resume: boolean;
  /** That handle survives a Koryphaios backend restart. */
  resumeAfterRestart: boolean;
  /** Can inject input into a running turn without restarting it. */
  steerInFlight: boolean;
  /** Can drop the last N turns from the provider-side conversation. */
  rollback: boolean;
  /** Can branch a provider conversation natively. */
  fork: boolean;
  /** How reliably the provider reports turn end. */
  terminalStatusQuality: 'strong' | 'weak' | 'none';
}

/** A provider-owned conversation id, scoped to the provider that issued it. */
export interface ProviderResumeHandle {
  provider: string;
  kind: string;
  value: string;
  createdAt: number;
}

export interface ProviderLifecycle {
  capabilities(): LifecycleCapabilities;
  /** Handle for the conversation a just-finished or in-flight turn used, if any. */
  resumeHandle?(sessionId: string): ProviderResumeHandle | null;
}

/**
 * Capabilities for a provider. An adapter without `lifecycle` declares nothing,
 * so the conservative default is returned: no operation is claimed and terminal
 * status is treated as weak.
 */
export function lifecycleCapabilities(
  provider: Pick<Provider, 'lifecycle'>,
): LifecycleCapabilities {
  if (provider.lifecycle) return provider.lifecycle.capabilities();
  return {
    version: 1,
    interrupt: false,
    resume: false,
    resumeAfterRestart: false,
    steerInFlight: false,
    rollback: false,
    fork: false,
    terminalStatusQuality: 'weak',
  };
}

// ─── Provider interface ─────────────────────────────────────────────────────

/** In-process admission only, never serialized or supplied by the caller. The
 * adapter owns exact account/catalog generation identity; the host checks
 * its current authorization again immediately before the adapter sends data. */
export interface ExplicitProviderAccountRoute {
  readonly accountId: string;
  readonly model: Readonly<{ id: string; apiModelId?: string; aliases?: readonly string[] }>;
  isCurrent(): boolean;
  streamResponse(request: StreamRequest, hostAdmitted: () => boolean): AsyncGenerator<ProviderEvent>;
}

export interface Provider {
  readonly name: ProviderName;
  /** Optional lifecycle contract. Absent means the conservative default (see lifecycleCapabilities). */
  readonly lifecycle?: ProviderLifecycle;
  readonly config: ProviderConfig;
  /**
   * Whether nonlinear regeneration can be served from the supplied messages
   * instead of a provider-owned transcript. Adapters that send the complete
   * message list on every request are fresh by construction. Stateful adapters
   * must clear their cached conversation when forceFreshConversation is set.
   * An explicit false fails regeneration closed rather than using stale context.
   */
  readonly supportsFreshConversation?: boolean;
  /** Adapter transport, independent of the selected model's vision capability.
   * A user can correct model metadata, but cannot add a missing transport. */
  readonly imageInputTransport?: 'native' | 'file' | 'none';
  /** Modalities this adapter can actually deliver as native model input. */
  readonly mediaInputKinds?: readonly ('audio' | 'video')[];
  /** Explicit callable transport contract. An implementation must enforce
   * research-only tool visibility in streamResponse; API transport must
   * additionally return nativeResearchSources from service citation metadata.
   * Absence means ordinary text/function calling, never inferred from name. */
  nativeResearchCapability?: (model?: string) => 'isolated-cli' | 'native-api' | undefined;

  /** Stream a response from the model. Yields events as they arrive. */
  streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent>;

  /** Optional exact account-scoped admission: must not consult the active
   * account catalog or fall back to a different account/model. */
  admitExplicitAccountRoute?: (accountId: string, modelId: string, signal?: AbortSignal) => Promise<ExplicitProviderAccountRoute | undefined>;

  /** Check if this provider is configured and authenticated. */
  isAvailable(): boolean;

  /** Optional async re-check for adapters whose synchronous isAvailable()
   * serves a cached probe result. Turn admission awaits this before refusing
   * a turn so one transient failure cannot lock the provider out;
   * implementations must stay coalesced and rate-limited. */
  refreshAvailability?: () => Promise<boolean>;

  /** Plain-language explanation when an enabled adapter is temporarily offline
   * (e.g. local isolation runtime stopped or still checking). */
  getOfflineReason?: () => string | undefined;

  /** List models available for this provider. */
  listModels(): ModelDef[];

  /** Raw provider capability evidence, separate from the chat model picker. */
  getModelCapabilityCatalog?: (
    expectedConfig: ProviderConfig,
  ) => import('./model-capability-catalog').ModelCapabilityCatalog;

  /** Explicit, scoped image capability metadata only. Must not verify credentials,
   * launch CLI/account probes, refresh external global catalogs, or generate.
   * Present only on reviewed transports, false when no fresh result was obtained. */
  readonly refreshImageCapabilityCatalog?: () => Promise<boolean>;

  /** Optional provider-level model refresh hook for cache reset/refresh control. */
  refreshModels?: (forceRefresh?: boolean) => void | Promise<unknown>;

  /** Why live model discovery is unavailable. Never substitute guessed models. */
  getModelDiscoveryError?: () => string | undefined;

  /** True while a live catalog request is in flight, so a status projection can
   *  avoid reporting "no models" for a catalog that is still loading. */
  isModelDiscoveryInFlight?: () => boolean;

  /** True after a successful provider catalog response, including an empty one. */
  isModelCatalogAuthoritative?: () => boolean;

  /** The request-parameter keys this adapter actually forwards. Absent means
   * none — the composer then hides model settings for every model here. */
  forwardedModelParameters?: () => ReadonlySet<ModelParameterKey>;

  /** Free-form context-window override contract when this adapter accepts a
   *  token budget beyond discrete vendor tiers. Adapters must apply the
   *  saved `config.contextWindow` themselves (for example by forwarding
   *  Codex's `model_context_window`). */
  contextWindowControl?: () => ProviderContextWindowControl | undefined;

  /** Native CLI commands exposed by this provider when available. */
  getCliCommands?: () => CliCommand[];
}

// ─── Provider factory ───────────────────────────────────────────────────────

export type ProviderFactory = (config: ProviderConfig) => Provider;
