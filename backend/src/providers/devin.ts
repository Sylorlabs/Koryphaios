// Devin CLI provider — runs Cognition's official `devin` CLI harness.
//
// Like the other subscription CLIs (claude-code, cursor): no API key needed in
// Koryphaios — the locally logged-in `devin` binary authenticates itself.
// Headless `-p` writes CLI output to stdout; authoritative agent messages,
// per-step reasoning, tool calls with output, and exact token usage come from
// the `--export` ATIF JSON. Stdout remains a fallback for legacy exports.
//
// The Devin ACP model selector reports the exact options offered to a session.
// The broader `devin models list` result supplies optional metadata. There
// is no separate reasoning-effort flag — the tier is part of the model name
// (e.g. swe-2-medium / swe-2-high, claude-opus-5-5-max) — so per-effort slugs
// are collapsed into one base model whose `reasoningLevels`/`reasoningVariants`
// drive the native Koryphaios reasoning picker; resolveCliModel maps the pick
// back to the slug passed to --model.

import { randomUUID } from 'node:crypto';
import { idleTurnTimeout } from '../runtime/user-wait';
import type { ModelDef, ProviderConfig } from '@koryphaios/shared';
import { spawn } from 'node:child_process';
import { readFileSync, existsSync, mkdtempSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { whichBinary } from './cli-detection';
import { providerLog } from '../logger';
import { applyModelsDevMetadata, refreshModelsDevCache } from './models-dev';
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
import {
  DEVIN_HARNESS_NOTE,
  DevinCliBridge,
  getKoryphaiosDevinHome,
  stageDevinCredential,
} from './devin-bridge';
import { DevinLiveTail } from './devin-live-tail';
import { createKoryBridgeGrantLease } from './bridge-grant';
import { koryBridgeUnavailableError } from './kory-cli-mcp-config';
import {
  collapseDevinReasoningTiers,
  matchDevinModel,
  resolveDevinVariant,
  splitDevinModelSlug,
} from './devin-capabilities';
import { parseFusionSlug, resolveFusionSlug } from '@koryphaios/shared';
import type { FusionSelection } from '@koryphaios/shared';
import {
  getDevinAccountSnapshot,
  devinQuotaGroupsFrom,
  type DevinQuotaGroup,
} from './devin-account';
import {
  assertPrivateValuesAbsentFromArgv,
  createPrivateCliTextArtifact,
  spawnWithPrivateArtifactCleanup,
  type PrivateCliArtifact,
} from './private-cli-transport';
import {
  appendPrivateDiagnostic,
  safeProviderDiagnostic,
  safeProviderFailureMessage,
} from './provider-diagnostics';
import { ensureManagedCliDirectory, writeManagedCliFile } from './managed-cli-storage';
import { createCliAttachmentScope } from './cli-attachments';
import { buildProviderCliEnv } from './cli-environment';
import { terminateChildProcess } from './terminate-child';
import { isUnix } from '../runtime/platform';
import { discardTree } from '../runtime/discard-tree';
import { buildDevinAcpPromptBlocks, runDevinAcpTurn, type DevinAcpTurnOutcome } from './devin-acp';
import {
  devinLoginEnv,
  probeDevinModelOptions,
  resolveDevinLogin,
  type DevinLogin,
  type DevinModelOptions,
} from './devin-model-options';
import { laneRun } from '../runtime/lanes';
import { getCatalogRefreshScheduler } from './catalog-refresh';
import { resolveSpeedVariant } from './speed-tiers';

const DEVIN_STREAM_TIMEOUT_MS = 300_000;
const DEVIN_MODEL_OPTIONS_TTL_MS = 5 * 60_000;
const DEVIN_MODEL_OPTIONS_ERROR =
  'Devin did not report selectable models for this login. Refresh models, check the selected Devin CLI account, or update the CLI.';

type DevinModelSnapshot = {
  revision: string;
  models: ModelDef[];
  offered: DevinModelOptions['models'];
  checkedAt: number;
  inFlight?: Promise<ModelDef[]>;
};
function devinIdleMs(): number {
  const raw = Number(process.env.KORY_TEST_DEVIN_IDLE_MS ?? '');
  return Number.isFinite(raw) && raw > 0 ? raw : DEVIN_STREAM_TIMEOUT_MS;
}

// Poll cadence for newly written Devin transcript entries.
const EXPORT_POLL_MS = 100;

/**
 * The silence deadline for a Devin turn. `devin -p` prints nothing until it
 * exits, so a clock fed only by stdout measured elapsed time and killed healthy
 * turns at five minutes. Its transcript is the real sign of life, and an open
 * tool call (a long build) is work in progress.
 */
export function watchDevinTurn(
  sessionId: string | undefined,
  idleMs: number,
  tail: Pick<DevinLiveTail, 'drain' | 'hasOpenToolCall'> | null,
  onStall: () => void,
) {
  const clock = idleTurnTimeout(sessionId, idleMs, onStall, {
    deferWhile: () => tail?.hasOpenToolCall === true,
    // An open tool call already proves work in progress, so the absolute
    // ceiling only bounds the no-tool case (a free-form stdout drip with no
    // transcript activity). 4x the idle window is generous for that path.
    ceilingMs: idleMs * 4,
    ceilingDeferWhile: () => tail?.hasOpenToolCall === true,
  });
  return {
    reset: () => clock.reset(),
    clear: () => clock.clear(),
    /** New transcript events; any of them restarts the deadline. */
    drain(): ProviderEvent[] {
      const events = tail?.drain() ?? [];
      if (events.length > 0) clock.reset();
      return events;
    },
  };
}

export function sanitizeDevinOutput(value: string): string {
  return (
    value
      .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|[@-_])/g, '')
      .replace(/[^\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]/g, '')
      // Onboarding banner lines. Current CLI builds prefix each line with ✓
      // (✓ Logged in as …, ✓ You're all set. …), which the old line patterns
      // missed, leaking the banner into stdout fallbacks and error details.
      // The logged-in sentence matches non-greedily to the first period
      // followed by whitespace so an email domain dot does not end it early.
      .replace(
        /^(?:✓\s*)?(?:Welcome to Devin CLI!|Logged in as .+?\.(?=\s|$)|Organization: .+|You're all set\. Run devin to get started\.)[ \t]*\r?\n?/gm,
        '',
      )
      // The same banner segments concatenated onto one line (stderr captured
      // without newlines between segments) survive the line pass, so strip
      // the exact onboarding phrases wherever they appear.
      .replace(
        /(?:✓\s*)?(?:Welcome to Devin CLI!|Logged in as .*?\.(?=\s|$)|Organization: \S+|You're all set\. Run devin to get started\.)[ \t]*/g,
        '',
      )
  );
}

/**
 * Devin's print mode ends a turn with "The model ended its turn without a
 * response. Send a message to continue." when the model produced no final
 * message. That is a request for another message, not a transport blip: the
 * registry's same-model retry re-sends the identical prompt, which is not a
 * continuation, so this adapter supplies the continuation inside the turn.
 */
export function isDevinEmptyTurnEnding(text: string): boolean {
  return /ended its turn without (?:a )?(?:response|any response)/i.test(text);
}

/** One continuation per turn. The marker rides in the user message so a
 *  recursive attempt (and any later replay) can tell it was already sent. */
const DEVIN_CONTINUATION_MESSAGE =
  '[Koryphaios] Continue the task from where you left off. If the work is complete, reply with a brief summary of what you did.';

function isDevinContinuation(messages: ProviderMessage[]): boolean {
  return messages.some((message) => {
    if (message.role !== 'user') return false;
    if (typeof message.content === 'string') {
      return message.content.includes(DEVIN_CONTINUATION_MESSAGE);
    }
    return message.content.some(
      (block) => block.type === 'text' && (block.text ?? '').includes(DEVIN_CONTINUATION_MESSAGE),
    );
  });
}

export function selectDevinResponseEvents(
  stdout: string,
  exportEvents: ProviderEvent[],
): ProviderEvent[] {
  if (exportEvents.some((event) => event.type === 'content_delta' && event.content?.trim())) {
    return exportEvents;
  }
  return [
    ...(stdout.trim() ? [{ type: 'content_delta' as const, content: stdout }] : []),
    ...exportEvents.filter((event) => event.type !== 'content_delta'),
  ];
}

export function buildDevinProcessEnv(
  baseEnv: NodeJS.ProcessEnv,
  jailEnv: NodeJS.ProcessEnv | undefined,
  devinHome: string | null,
): NodeJS.ProcessEnv {
  return {
    ...(jailEnv ?? baseEnv),
    COGNITION_API_KEY: baseEnv.COGNITION_API_KEY,
    DEVIN_API_KEY: baseEnv.DEVIN_API_KEY,
    ...(devinHome
      ? {
          DEVIN_CONFIG_DIR: devinHome,
          XDG_CONFIG_HOME: devinHome,
          XDG_DATA_HOME: join(devinHome, '.local', 'share'),
          XDG_CACHE_HOME: join(devinHome, '.cache'),
          XDG_STATE_HOME: join(devinHome, '.local', 'state'),
          HOME: devinHome,
          USERPROFILE: devinHome,
        }
      : {}),
    NO_COLOR: '1',
    TERM: 'dumb',
  };
}

type DevinContentRenderer = (content: ProviderMessage['content']) => string;

function buildPrompt(
  systemPrompt: string | undefined,
  messages: ProviderMessage[],
  renderContent: DevinContentRenderer,
): string {
  const lines: string[] = [];
  const sys = systemPrompt?.trim();
  lines.push(sys ? `${sys}\n\n${DEVIN_HARNESS_NOTE}` : DEVIN_HARNESS_NOTE, '');
  for (const m of messages) {
    const content = renderContent(m.content);
    if (!content.trim()) continue;
    if (m.role === 'user') lines.push(`User: ${content}`);
    else if (m.role === 'assistant') lines.push(`Assistant: ${content}`);
    else if (m.role === 'tool') lines.push(`Tool result: ${content.slice(0, 8_000)}`);
    lines.push('');
  }
  return lines.join('\n').trim();
}

/** Build the prompt body from user/assistant/tool messages ONLY — used when
 *  --agent-config carries the system prompt via system_instructions, so the
 *  DEVIN_HARNESS_NOTE is not duplicated into the body. */
function buildPromptBodyOnly(
  messages: ProviderMessage[],
  renderContent: DevinContentRenderer,
): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    const content = renderContent(m.content);
    if (!content.trim()) continue;
    if (m.role === 'user') lines.push(`User: ${content}`);
    else if (m.role === 'assistant') lines.push(`Assistant: ${content}`);
    else if (m.role === 'tool') lines.push(`Tool result: ${content.slice(0, 8_000)}`);
    lines.push('');
  }
  return lines.join('\n').trim();
}

export interface DevinCliArgsOptions {
  promptPath: string;
  exportPath: string;
  researchOnly: boolean;
  supportsPermissionMode: boolean;
  agentConfigPath?: string | null;
  modelSlug?: string;
}

/** Headless argv for one Devin turn.
 *
 * `--sandbox` is deliberately never passed. It does two hostile things: it
 * switches the CLI to Autonomous mode, which is metered against a SEPARATE
 * weekly allowance, and it silently overrides `--permission-mode` (the CLI
 * prints "--sandbox always uses the autonomous permission mode; ignoring\n * --permission-mode dangerous"). Once an account's autonomous allowance is
 * spent, every turn died with "Your weekly usage quota has been exhausted"
 * even though the same turn ran fine without the flag. Containment does not
 * depend on it: native tools are denied by the managed permission rules
 * (Deny > Ask > Allow) and the child still runs inside Kory's own OS jail when
 * the turn is sandboxed. */
export function devinCliArgs(options: DevinCliArgsOptions): string[] {
  const args: string[] = [
    '-p',
    '--prompt-file',
    options.promptPath,
    // Non-interactive: auto-approve so a headless run never blocks. With
    // --agent-config the permission scopes govern; the mode is the coarse
    // fallback. Managed turns run 'dangerous': Kory is the permission
    // authority (config.json deny rules still apply in dangerous mode —
    // Deny > Ask > Allow — so native tools stay denied and mcp__kory__*
    // stays allowed), and any headless prompt would stall the turn since
    // nothing can answer it. Research uses the ordinary auto mode; strict
    // agent-config removes every non-web tool from visibility and denies
    // filesystem/exec. Devin has no "plan" permission-mode value.
    '--permission-mode',
    options.supportsPermissionMode ? (options.researchOnly ? 'auto' : 'dangerous') : 'auto',
    '--respect-workspace-trust',
    'false',
    '--export',
    options.exportPath,
  ];
  if (options.agentConfigPath) args.push('--agent-config', options.agentConfigPath);
  if (options.modelSlug) args.push('--model', options.modelSlug);
  return args;
}

/** argv for the direct ACP transport. `in-process` is required rather than a
 *  performance preference: a daemon-backed agent would execute outside the
 *  per-turn OS jail Kory is about to report. */
export function devinAcpCliArgs(options: { researchOnly: boolean; modelSlug?: string }): string[] {
  const args = ['acp', '--process-model', 'in-process'];
  if (!options.researchOnly && options.modelSlug) args.push('--model', options.modelSlug);
  return args;
}

export class DevinProvider implements Provider {
  /** Print mode cannot accept pixels, so image input is staged as a private
   * file and read back through the Kory bridge. Direct ACP may still promote
   * valid blocks to native image content when the connected agent advertises
   * that capability; this property records the guaranteed baseline transport. */
  readonly imageInputTransport = 'file' as const;
  readonly name = 'devin' as const;
  nativeResearchCapability = () => 'isolated-cli' as const;

  constructor(readonly config: ProviderConfig) {}

  private readonly catalogs = new Map<string, DevinModelSnapshot>();

  isAvailable(): boolean {
    return (
      !this.config.disabled &&
      !!whichBinary('devin') &&
      !!resolveDevinLogin(this.config.activeAccountId)
    );
  }

  listModels(): ModelDef[] {
    const source = this.modelSource();
    if (!source) return [];
    const entry = this.modelSnapshot(source);
    if (entry && Date.now() - entry.checkedAt < DEVIN_MODEL_OPTIONS_TTL_MS) return entry.models;
    if (!entry?.inFlight) {
      laneRun('devin-model-options', async () => {
        await this.readModels(source, false);
        this.publishSelector(source);
      });
    }
    return [];
  }

  isModelCatalogAuthoritative(): boolean {
    return true;
  }

  isModelDiscoveryInFlight(): boolean {
    const source = this.modelSource();
    return !!source && !!this.modelSnapshot(source)?.inFlight;
  }

  getModelDiscoveryError(): string | undefined {
    return this.listModels().length || this.isModelDiscoveryInFlight()
      ? undefined
      : DEVIN_MODEL_OPTIONS_ERROR;
  }

  async refreshModels(force = false): Promise<void> {
    const source = this.modelSource();
    if (source) await this.readModels(source, force);
  }

  private modelSource(
    accountId = this.config.activeAccountId,
  ): { key: string; binary: string; login: DevinLogin } | undefined {
    if (this.config.disabled) return undefined;
    const binary = whichBinary('devin');
    const login = resolveDevinLogin(accountId);
    if (!binary || !login) return undefined;
    try {
      const stat = statSync(binary);
      return {
        key: login.accountId ?? 'default',
        binary,
        login: { ...login, revision: `${binary}:${stat.mtimeMs}:${login.revision}` },
      };
    } catch {
      return undefined;
    }
  }

  private modelSnapshot(
    source: NonNullable<ReturnType<DevinProvider['modelSource']>>,
  ): DevinModelSnapshot | undefined {
    const entry = this.catalogs.get(source.key);
    return entry?.revision === source.login.revision ? entry : undefined;
  }

  private readModels(
    source: NonNullable<ReturnType<DevinProvider['modelSource']>>,
    force: boolean,
  ): Promise<ModelDef[]> {
    let entry = this.modelSnapshot(source);
    if (!entry) {
      entry = { revision: source.login.revision, models: [], offered: [], checkedAt: 0 };
      this.catalogs.set(source.key, entry);
    }
    if (entry.inFlight) return entry.inFlight;
    if (!force && Date.now() - entry.checkedAt < DEVIN_MODEL_OPTIONS_TTL_MS)
      return Promise.resolve(entry.models);
    const target = entry;
    target.inFlight = probeDevinModelOptions(source.binary, source.login)
      .then((selection) => {
        target.offered = selection?.models ?? [];
        if (target.offered.length) refreshModelsDevCache();
        target.models = this.selectableModels(source, target.offered);
        return target.models;
      })
      .catch(() => {
        target.offered = [];
        target.models = [];
        return [];
      })
      .finally(() => {
        target.checkedAt = Date.now();
        target.inFlight = undefined;
      });
    return target.inFlight;
  }

  private publishSelector(source: NonNullable<ReturnType<DevinProvider['modelSource']>>) {
    const selected = this.modelSource();
    if (selected?.key === source.key && selected.login.revision === source.login.revision)
      getCatalogRefreshScheduler()?.publishObservedCatalog(this);
  }

  // A selector observed during a real turn supersedes the five-minute discovery
  // cache. Use the array identity to discard a late result after another turn,
  // profile change or refresh replaced that snapshot.
  private observeSelector(
    source: NonNullable<ReturnType<DevinProvider['modelSource']>>,
    baseline: ModelDef[],
    offered: DevinModelOptions['models'],
  ): void {
    const target = this.modelSnapshot(source);
    if (!target || target.inFlight || target.models !== baseline) return;
    const previous = new Map(target.offered.map((option) => [option.id, option]));
    if (
      previous.size === offered.length &&
      offered.every((option) => previous.get(option.id)?.name === option.name)
    )
      return;
    const next = offered.map((option) => ({ ...previous.get(option.id), ...option }));
    const models = this.selectableModels(source, next);
    target.offered = next;
    target.models = models;
    target.checkedAt = Date.now();
    laneRun('devin-selector-update', async () => this.publishSelector(source));
  }

  private selectableModels(
    source: NonNullable<ReturnType<DevinProvider['modelSource']>>,
    offered: DevinModelOptions['models'],
  ): ModelDef[] {
    if (!offered.length) return [];
    const base: ModelDef[] = offered.map((m) => ({
      id: m.id,
      name: m.name,
      provider: 'devin' as const,
      apiModelId: m.id,
      ...(source.login.accountId ? { accountId: source.login.accountId } : {}),
      // The CLI bridges an image through Kory tools when ACP has no native
      // image support. The selector does not advertise modalities.
      vision: true,
      supportsAttachments: true,
      contextWindow: m.contextWindow ?? 0,
      contextVerified: typeof m.contextWindow === 'number' && m.contextWindow >= 1024,
      maxOutputTokens: m.maxOutputTokens ?? 0,
    }));
    const enriched = applyModelsDevMetadata('devin', base, [
      'anthropic',
      'openai',
      'google',
      'xai',
      'zai',
      'moonshot',
      'mistral',
      'deepseek',
    ]);
    // Devin encodes effort in the model slug (`claude-opus-5-5-high`,
    // `gpt-6-sol-low-priority`, `glm-5-2-none-1m`). Collapse every per-effort
    // family into one base model exposing the real tiers as `reasoningLevels`
    // + `reasoningVariants` — the same native Koryphaios mapping providers
    // with a reasoning parameter get, resolved back to a concrete slug at
    // spawn time via resolveCliModel. Models with no effort siblings keep
    // their verbatim id; generic models.dev `reasoningLevels` on them are
    // dropped — a single-tier slug cannot take an effort.
    return collapseDevinReasoningTiers(enriched).map((m) =>
      m.reasoningVariants ? m : { ...m, reasoningLevels: undefined },
    );
  }

  private quotaGroupsCache: DevinQuotaGroup[] | null = null;

  /** Synchronous quota-groups read for GET /api/providers/devin/quota — the
   *  route contract is sync, so this kicks an account refresh in the
   *  background and serves last-known groups (same pattern as the Antigravity
   *  provider's module cache). */
  getQuotaGroups(): DevinQuotaGroup[] | null {
    void getDevinAccountSnapshot()
      .then((snapshot) => {
        this.quotaGroupsCache = devinQuotaGroupsFrom(snapshot);
      })
      .catch(() => {});
    return this.quotaGroupsCache;
  }

  private resolveCliModel(
    models: ModelDef[],
    modelId: string | undefined,
    effort?: string,
    speedTier?: string,
    fusion?: FusionSelection,
  ): { slug: string } | { error: string } | undefined {
    if (!modelId) return undefined;
    const match = matchDevinModel(models, modelId);
    if (!match) {
      return {
        error:
          'The selected model is unavailable for this Devin login. Refresh models and select an offered option.',
      };
    }
    if (match.model.fusion) {
      // Fusion is one model with two composer-edited slots; the exact slug
      // comes from the catalog's pairing matrix, never the generic
      // effort/speed fold. A legacy `fusion-…` alias restores its own cell.
      const catalog = match.model.fusion;
      const legacySel = modelId.startsWith('fusion-') ? parseFusionSlug(modelId) : undefined;
      const sel = fusion ?? legacySel ?? catalog.defaultSelection;
      const slug = resolveFusionSlug(catalog, sel);
      if (!slug) {
        return {
          error: "This Fusion pairing isn't offered by Devin. Pick another Fusion 2 model.",
        };
      }
      return { slug };
    }
    const defaultSlug = match.model.apiModelId ?? match.model.id;
    const selectedEffort = effort?.trim().toLowerCase() || match.legacyEffort;
    const concreteEffort =
      selectedEffort && selectedEffort !== 'auto' && selectedEffort !== 'adaptive';
    const desired = resolveDevinVariant(match.model, selectedEffort);
    if (concreteEffort && !desired && splitDevinModelSlug(defaultSlug).effort !== selectedEffort) {
      return {
        error:
          'The selected Devin model no longer offers this reasoning level. Refresh models and select an offered level.',
      };
    }
    const tier = speedTier ?? match.legacySpeedTier;
    const slug = desired ?? defaultSlug;
    const accelerated = tier
      ? resolveSpeedVariant(match.model, tier, splitDevinModelSlug(slug).effort ?? undefined)
      : undefined;
    if (tier && !accelerated) {
      return {
        error:
          'The selected Devin model no longer offers this speed and reasoning combination. Refresh models and select an offered tier.',
      };
    }
    return { slug: accelerated ?? slug };
  }

  async *streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    const researchOnly = request.capabilityProfile === 'research-only';
    const bin = whichBinary('devin');
    if (!bin) {
      yield { type: 'error', error: 'Devin CLI (devin) not found on PATH.' };
      return;
    }
    const accountId = request.accountId ?? this.config.activeAccountId;
    const source = this.modelSource(accountId);
    if (!source) {
      yield {
        type: 'error',
        error: accountId
          ? 'The selected Devin CLI login could not be found. Reconnect that account and refresh its models.'
          : 'Devin CLI is not logged in. Run "devin auth login" or set COGNITION_API_KEY.',
      };
      return;
    }

    // Probe the CLI for its extensibility levers (Phase 0). Awaiting here means
    // the first turn pays the probe cost; subsequent turns use the cache.
    const bridge = new DevinCliBridge();
    const caps = await bridge.ensureCapabilities();
    if (researchOnly && !caps.supportsAgentConfig) {
      yield {
        type: 'error',
        error:
          'Devin native research is unavailable: this CLI does not expose strict tool visibility.',
      };
      return;
    }
    const baseline = request.model ? await this.readModels(source, false) : [];
    const cliModel = request.model
      ? this.resolveCliModel(
          baseline,
          request.model,
          request.reasoningLevel,
          request.speedTier ?? (request.fastMode ? 'fast' : undefined),
          request.fusion,
        )
      : undefined;
    if (cliModel && 'error' in cliModel) {
      yield { type: 'error', error: cliModel.error };
      return;
    }
    if (
      cliModel &&
      (researchOnly ||
        !caps.supportsAcpInProcess ||
        caps.supportsAgentConfig ||
        !request.sessionId?.trim())
    ) {
      yield {
        type: 'error',
        error:
          'Koryphaios could not verify the selected model through Devin’s in-process session. Update the CLI and retry.',
      };
      return;
    }

    const researchRoot = researchOnly
      ? mkdtempSync(join(tmpdir(), 'kory-web-research-devin-'))
      : null;
    const cwd = researchRoot ?? (request.workingDirectory?.trim() || process.cwd());

    // ── Build the declarative agent config when supported (Phase 1) ──
    // Replaces the DEVIN_HARNESS_NOTE prompt-body hack: the system prompt +
    // harness note + Kory provenance go into system_instructions, and the
    // SandboxPolicy is translated into permission scopes. The user messages
    // become the prompt body (no system note stuffed in).
    let agentConfigPath: string | null = null;
    let agentConfigArtifact: PrivateCliArtifact | null = null;
    // Set up the per-session isolated devin home (rules/skills/hooks/MCP).
    const role = request.harnessRole ?? 'manager';
    let devinHome: string;
    try {
      if (researchRoot) {
        devinHome = join(researchRoot, 'home');
        ensureManagedCliDirectory(devinHome, { root: researchRoot });
        if (source.login.authFile)
          stageDevinCredential(devinHome, source.login.authFile, researchRoot);
      } else {
        devinHome = getKoryphaiosDevinHome(
          request.sessionId,
          role === 'manager' ? undefined : `${role}-${randomUUID()}`,
          source.login.authFile,
        );
      }
    } catch {
      if (researchRoot) discardTree(researchRoot);
      yield {
        type: 'error',
        error:
          'Koryphaios could not prepare the selected Devin CLI login in its private workspace. Reconnect that account and retry.',
      };
      return;
    }
    const bridgeGrantLease =
      !researchOnly && request.sessionId
        ? createKoryBridgeGrantLease(request.sessionId, request.harnessRole ?? 'manager')
        : undefined;
    const bridgeCtx = {
      provider: 'devin' as const,
      role: request.harnessRole ?? 'manager',
      sandbox: request.sandbox,
      workingDirectory: cwd,
      sessionId: request.sessionId,
      managedHome: devinHome ?? undefined,
      systemPrompt: request.systemPrompt,
      tools: request.tools ?? [],
      promptManifestHash: request.promptManifestHash,
      taskContractHash: request.taskContractHash,
      bridgeGrantLease,
    };
    if (caps.supportsAgentConfig) {
      const agentConfig = bridge.buildAgentConfig(bridgeCtx);
      if (agentConfig) {
        if (researchOnly) {
          agentConfig.systemInstructions = [
            'Perform web research only. Use only the visible native web tools. Do not inspect local files, execute commands, modify state, call MCP tools, or delegate. Return concise findings with full source URLs.',
          ];
          agentConfig.allowedTools = ['WebSearch', 'WebFetch', 'Browser'];
          agentConfig.permissions = {
            allow: [],
            deny: ['Read(**)', 'Write(**)', 'Exec(*)'],
            ask: [],
          };
        }
        agentConfigArtifact = createPrivateCliTextArtifact(
          'devin-agent-config',
          bridge.serializeAgentConfig(agentConfig),
          'json',
        );
        agentConfigPath = agentConfigArtifact.path;
      }
    }

    // ── Wire MCP server (kory__ tools) ───────────────────────────────
    // Direct ACP receives this server in session/new; print mode discovers it
    // from the isolated user config instead.
    const mcpConfigs = researchOnly ? null : bridge.buildMcpConfig(bridgeCtx);
    // Fail closed: a session-scoped non-research turn without the kory MCP
    // server would spawn the CLI with every native tool denied and no kory__
    // tools — the silent "talks but cannot act" failure this must never ship.
    if (!researchOnly && bridgeCtx.sessionId && (!mcpConfigs || mcpConfigs.length === 0)) {
      agentConfigArtifact?.cleanup();
      bridgeGrantLease?.cleanup();
      yield { type: 'error', error: koryBridgeUnavailableError('devin') };
      return;
    }
    const useDirectAcp =
      caps.supportsAcpInProcess &&
      // A future --agent-config-capable CLI still uses the validated print
      // transport until an equivalent ACP configuration surface is proven.
      !caps.supportsAgentConfig &&
      !researchOnly &&
      typeof request.sessionId === 'string' &&
      request.sessionId.length > 0 &&
      !!mcpConfigs &&
      mcpConfigs.length > 0;
    // Direct ACP receives the bridge in session/new. Writing the same server
    // into mcp_config.json as well could start two copies of it in one agent.
    // Print mode has no per-session MCP channel, so only that transport needs
    // the config file; if ACP preflight falls back, it is written below before
    // the print child starts.
    if (mcpConfigs && mcpConfigs.length > 0 && devinHome && !useDirectAcp) {
      try {
        bridge.writeMcpConfig(mcpConfigs, devinHome);
      } catch (mcpErr) {
        providerLog.warn({ err: mcpErr }, 'Failed to write kory MCP config for Devin');
        agentConfigArtifact?.cleanup();
        bridgeGrantLease?.cleanup();
        yield {
          type: 'error',
          error:
            'Devin: could not write the kory MCP configuration — refusing to run without tools.',
        };
        return;
      }
    }

    // ── Managed user config (hooks + permissions + subagents) ──────
    // config.json is the only enforcement surface this CLI generation reads:
    // --agent-config does not exist on it. The file carries the signed-grant
    // hooks, the tool-name deny rules, `subagents_enabled: false`, and the
    // cross-tool import kill-switch. Fail-closed like every managed provider:
    // a turn that cannot write its enforcement never spawns ungated.
    const hookConfigs = researchOnly ? null : bridge.buildHooks(bridgeCtx);
    if (!researchOnly) {
      try {
        bridge.writeManagedUserConfig(bridgeCtx, hookConfigs ?? [], devinHome);
      } catch (configErr) {
        providerLog.warn({ err: configErr }, 'Failed to write managed Devin config');
        agentConfigArtifact?.cleanup();
        bridgeGrantLease?.cleanup();
        yield {
          type: 'error',
          error:
            'Devin: could not write the managed CLI configuration — refusing to run unenforced.',
        };
        return;
      }
    }

    // ── Wire rules (AGENTS.md) ───────────────────────────────────────
    const ruleFiles = researchOnly ? null : bridge.buildRules(bridgeCtx);
    if (ruleFiles) {
      for (const rule of ruleFiles) {
        try {
          writeManagedCliFile(rule.path, rule.content);
        } catch (ruleErr) {
          providerLog.warn({ err: ruleErr }, 'Failed to write rules file for Devin');
        }
      }
    }

    // ── Wire skills (.devin/skills/<name>/SKILL.md) ──────────────────
    const skillFiles = researchOnly ? null : bridge.buildSkills(bridgeCtx);
    if (skillFiles) {
      for (const skill of skillFiles) {
        try {
          writeManagedCliFile(skill.path, skill.content);
        } catch (skillErr) {
          providerLog.warn({ err: skillErr }, 'Failed to write skill file for Devin');
        }
      }
    }

    // The prompt body is the user messages only when agent-config carries the
    // system prompt; otherwise fall back to the legacy buildPrompt (system
    // note + messages in the body). Images are materialized to private files
    // and delivered through the kory bridge, not Devin's native file tools:
    // the managed config denies `read`, so a bare `@path` mention is refused by
    // the CLI's own permission engine ("I can't access the image due to a
    // permissions restriction"). The shared renderer emits the
    // kory__view_image instruction, which Kory executes and then attaches the
    // decoded image to the conversation — the path every other CLI harness uses,
    // and it applies to images replayed from earlier turns too.
    const attachmentScope = createCliAttachmentScope(request.sessionId);
    const renderContent: DevinContentRenderer = (content) => attachmentScope.renderContent(content);

    const baseEnv = buildProviderCliEnv('devin', {
      ...devinLoginEnv(source.login),
      DEVIN_CONFIG_DIR: devinHome,
      XDG_CONFIG_HOME: devinHome,
      HOME: devinHome,
      USERPROFILE: devinHome,
    });
    const jail =
      request.sandbox && !researchOnly
        ? buildSoftJail(
            baseEnv,
            [devinHome ?? tmpdir()],
            {
              // The jail replaces HOME and points XDG_DATA_HOME inside it, so
              // `devin auth status` resolved credentials at
              // <jailHome>/.local/share/devin/credentials.toml and reported "Not
              // logged in" on every turn. The configDirs shorthand cannot express
              // this: it links by basename, which would yield <jailHome>/share.
              ...(devinHome ? { '.local/share': join(devinHome, '.local/share') } : {}),
            },
            request.sessionId,
          )
        : null;
    // Per-transport wrapping: each transport's jail carries only the config
    // directories that transport actually reads. Direct ACP never receives the
    // print prompt/export artifact dirs, and print mode only gets them when it
    // genuinely runs (legacy transport or pre-prompt ACP fallback).
    const wrapForTransport = (transportArgs: string[], transportConfigDirs: string[] = []) =>
      request.sandbox && !researchOnly
        ? wrapCommand(bin, transportArgs, {
            cwd,
            homeDir: devinHome ?? undefined,
            configDirs: [
              ...(devinHome ? [devinHome] : []),
              ...(agentConfigArtifact ? [agentConfigArtifact.directory] : []),
              ...transportConfigDirs,
            ],
            readonlyConfigDirs: [
              ...(source.login.authFile ? [source.login.authFile] : []),
              ...(bridgeGrantLease?.grantDirectories() ?? []),
            ],
            // The CLI child is the inference transport — it must reach the
            // model endpoint. See inferenceSandboxPolicy.
            policy: inferenceSandboxPolicy(request.sandbox),
          })
        : { command: bin, args: transportArgs };
    // Point the CLI at the isolated per-session home so our rules/skills/hooks
    // and session transcripts stay separate from the user's interactive runs.
    const env = buildDevinProcessEnv(baseEnv, jail?.env, devinHome);

    if (useDirectAcp && devinHome && mcpConfigs) {
      try {
        bridge.removeMcpConfigServers(
          mcpConfigs.map((server) => server.name),
          devinHome,
        );
      } catch (mcpErr) {
        providerLog.warn({ err: mcpErr }, 'Failed to remove stale file-based kory MCP config');
      }
    }

    // Fast path: current Devin CLI builds expose standard ACP over stdio. Use
    // it only for managed non-research turns with the kory bridge wired, and
    // only in-process so the OS jail above still contains the agent. If the
    // handshake/session negotiation fails before session/prompt is sent, the
    // untouched print-mode path below remains a safe fallback.
    if (useDirectAcp) {
      const acpWrapped = wrapForTransport(
        devinAcpCliArgs({ researchOnly, modelSlug: cliModel?.slug }),
      );
      assertPrivateValuesAbsentFromArgv(acpWrapped.args, [request.systemPrompt]);
      let outcome: DevinAcpTurnOutcome = 'terminal';
      try {
        outcome = yield* runDevinAcpTurn({
          command: acpWrapped.command,
          args: acpWrapped.args,
          cwd,
          env,
          buildPrompt: (initialize) =>
            buildDevinAcpPromptBlocks({
              messages: request.messages,
              renderContent,
              nativeImages: initialize.agentCapabilities?.promptCapabilities?.image === true,
            }),
          systemPrompt: request.systemPrompt,
          mcpServers: mcpConfigs,
          requestedModel: cliModel?.slug,
          onModelOptions: (options) => this.observeSelector(source, baseline, options),
          korySessionId: request.sessionId,
          signal: request.signal,
          onTurnComplete: () => bridgeGrantLease?.cleanup(),
        });
      } catch (acpErr) {
        const diagnostic = safeProviderDiagnostic(
          'devin',
          'stream',
          acpErr instanceof Error ? acpErr.message : String(acpErr),
        );
        yield { type: 'error', error: safeProviderFailureMessage('devin', diagnostic) };
        outcome = 'terminal';
      }
      if (outcome === 'terminal') {
        attachmentScope.cleanup();
        agentConfigArtifact?.cleanup();
        jail?.cleanup();
        if (researchRoot) discardTree(researchRoot);
        return;
      }
      providerLog.info(
        { provider: 'devin' },
        'Devin ACP preflight did not complete — using print-mode fallback',
      );
      if (mcpConfigs && devinHome) {
        try {
          bridge.writeMcpConfig(mcpConfigs, devinHome);
        } catch (mcpErr) {
          providerLog.warn({ err: mcpErr }, 'Failed to write kory MCP config for Devin fallback');
          agentConfigArtifact?.cleanup();
          attachmentScope.cleanup();
          bridgeGrantLease?.cleanup();
          jail?.cleanup();
          if (researchRoot) discardTree(researchRoot);
          yield {
            type: 'error',
            error:
              'Devin: could not write the kory MCP configuration — refusing to run without tools.',
          };
          return;
        }
      }
    }

    // ── Print-mode preparation (legacy transport or pre-prompt ACP fallback) ──
    // Deferred until here so the direct ACP fast path never pays the print
    // path's prompt serialization or file-fallback image rendering. When a
    // fallback does happen the ACP attempt ended before session/prompt, so no
    // agent work is duplicated by rendering again.
    const prompt = agentConfigPath
      ? buildPromptBodyOnly(request.messages, renderContent)
      : buildPrompt(request.systemPrompt, request.messages, renderContent);
    if (!prompt.trim()) {
      attachmentScope.cleanup();
      agentConfigArtifact?.cleanup();
      bridgeGrantLease?.cleanup();
      jail?.cleanup();
      if (researchRoot) discardTree(researchRoot);
      yield { type: 'error', error: 'Devin: empty prompt' };
      return;
    }

    const promptArtifact = createPrivateCliTextArtifact('devin-prompt', prompt);
    const exportArtifact = createPrivateCliTextArtifact('devin-export', '', 'json');
    const exportPath = exportArtifact.path;
    const args = devinCliArgs({
      promptPath: promptArtifact.path,
      exportPath,
      researchOnly,
      supportsPermissionMode: caps.supportsPermissionMode,
      agentConfigPath,
      modelSlug: cliModel?.slug,
    });
    const wrapped = wrapForTransport(args, [promptArtifact.directory, exportArtifact.directory]);
    assertPrivateValuesAbsentFromArgv(wrapped.args, [prompt, request.systemPrompt]);

    // Live transcript tail: the CLI persists each step to its sessions.db as
    // it runs. Without this, reasoning, text and tool calls only reached the
    // transcript after process exit — a long turn looked dead the whole time.
    // The ATIF export stays authoritative; live events are deduplicated below.
    // Snapshot before spawn so rows written by earlier turns are skipped.
    const liveTail = devinHome && !researchOnly ? new DevinLiveTail(devinHome) : null;
    try {
      liveTail?.snapshot();
      const child = spawnWithPrivateArtifactCleanup(
        () =>
          spawn(wrapped.command, wrapped.args, {
            cwd,
            stdio: ['ignore', 'pipe', 'pipe'],
            env,
            // POSIX process-group leader so terminateChildProcess's
            // negative-pid signal reaches CLI grandchildren too. No detached
            // mode on Windows (and no shell: argv quoting must stay exact).
            detached: isUnix(),
          }),
        [promptArtifact, agentConfigArtifact, ...attachmentScope.artifacts],
        () => bridgeGrantLease?.cleanup(),
      );
      bridgeGrantLease?.bindToChild(child);

      // A SIGTERM-resistant child must not hold the turn open: termination runs
      // in parallel (SIGTERM → grace → SIGKILL via terminateChildProcess) while
      // the poll loop below exits on the flag — the generator ends promptly even
      // if the exit event never arrives.
      let terminationRequested = false;
      const requestTermination = () => {
        if (terminationRequested) return;
        terminationRequested = true;
        void terminateChildProcess(child, { label: 'devin' });
      };
      const onAbort = () => requestTermination();
      request.signal?.addEventListener('abort', onAbort, { once: true });
      // The child may legitimately never emit 'close' (SIGKILL-survivor), so
      // resource cleanup is idempotent and also runs on the early-return path.
      let resourcesCleaned = false;
      const cleanupResources = () => {
        if (resourcesCleaned) return;
        resourcesCleaned = true;
        jail?.cleanup();
        if (researchRoot) discardTree(researchRoot);
      };
      child.once('close', cleanupResources);
      let stalled = false;
      const timeout = watchDevinTurn(request.sessionId, devinIdleMs(), liveTail, () => {
        providerLog.warn({ provider: 'devin' }, 'Devin harness timed out — killing CLI');
        stalled = true;
        onAbort();
      });

      let stderr = '';
      child.stderr.on('data', (c: Buffer) => (stderr = appendPrivateDiagnostic(stderr, c)));

      // Live text from stdout.
      const stdoutQueue: string[] = [];
      child.stdout.on('data', (c: Buffer) => {
        // No re-arm here: this stdout is free-form banner/fallback text with
        // no event structure, so a drip of newline-less bytes would defeat
        // the idle clock forever. The transcript tail (timeout.drain) is the
        // real progress signal, and an absolute ceiling bounds the fallback.
        const t = sanitizeDevinOutput(c.toString());
        if (t) stdoutQueue.push(t);
      });

      const exitPromise = new Promise<number>((resolve) => {
        child.once('error', () => resolve(-1));
        child.once('exit', (code) => resolve(code ?? 0));
      });

      while (true) {
        if (terminationRequested) {
          // Termination proceeds in the background; end the generator now
          // instead of parking on an exit event a resistant child never sends.
          timeout.clear();
          request.signal?.removeEventListener('abort', onAbort);
          // Ending without an error recorded a killed turn as finished, with no
          // answer and no reason. A user's own stop stays silent.
          if (stalled && !request.signal?.aborted) {
            if (liveTail) for (const event of liveTail.drainFinal()) yield event;
            yield {
              type: 'error',
              error: `Devin showed no activity for ${DEVIN_STREAM_TIMEOUT_MS / 60_000} minutes, so Koryphaios stopped it.`,
            };
          }
          cleanupResources();
          exportArtifact.cleanup();
          return;
        }
        const settled = await Promise.race([
          exitPromise.then((code) => ({ done: true as const, code })),
          new Promise<{ done: false }>((r) => setTimeout(() => r({ done: false }), EXPORT_POLL_MS)),
        ]);
        if (settled.done) {
          timeout.clear();
          request.signal?.removeEventListener('abort', onAbort);
          if (request.signal?.aborted) {
            exportArtifact.cleanup();
            return;
          }
          if (settled.code === -1) {
            yield { type: 'error', error: 'Devin: failed to launch the devin CLI process.' };
            exportArtifact.cleanup();
            return;
          }
          const exportEvents = this.readExportEvents(exportPath);
          // Reconcile the final DB writes with the export. An exported result
          // can complete a call that never received output in the live DB.
          if (liveTail) for (const event of liveTail.drainFinal(exportEvents)) yield event;
          const remaining = liveTail ? liveTail.dedupeExportEvents(exportEvents) : exportEvents;
          const hasAgentContent =
            exportEvents.some((event) => event.type === 'content_delta' && event.content?.trim()) ||
            liveTail?.emittedAnyContent === true;
          if (settled.code !== 0 && !hasAgentContent) {
            for (const event of remaining) if (event.type === 'tool_executed') yield event;
            // stderr carries the same onboarding banner as stdout but never
            // passed through sanitizeDevinOutput, so the login chatter (ANSI
            // codes included) ate the bounded upstream detail and hid the real
            // reason behind "✓ Logged in as …". Sanitize before diagnosing.
            const sanitizedStderr = sanitizeDevinOutput(stderr);
            const emptyTurn = isDevinEmptyTurnEnding(sanitizedStderr);
            if (!request.signal?.aborted && emptyTurn) {
              if (!isDevinContinuation(request.messages)) {
                // The CLI is asking for another message, and an identical retry
                // is not one. Ask Devin to continue in the same turn; its tool
                // work is already in the workspace and in the transcript.
                providerLog.info(
                  { provider: 'devin' },
                  'Devin ended the turn without a response — sending one continuation',
                );
                exportArtifact.cleanup();
                yield* this.streamResponse({
                  ...request,
                  messages: [
                    ...request.messages,
                    { role: 'user', content: DEVIN_CONTINUATION_MESSAGE },
                  ],
                });
                return;
              }
              // Two empty turns in a row: repeating the prompt cannot help, and
              // this is not an upstream outage. The user's next message is the
              // continuation the CLI asks for.
              providerLog.warn(
                { provider: 'devin', exitCode: settled.code },
                'Devin ended two turns without a response',
              );
              yield {
                type: 'error',
                error:
                  'Devin ended the turn without a response. Any work it already did is in the transcript — send a message to continue, or retry the turn.',
                errorTransient: false,
              };
              exportArtifact.cleanup();
              return;
            }
            const diagnostic = safeProviderDiagnostic('devin', 'stderr', sanitizedStderr, {
              exitCode: settled.code,
            });
            providerLog.warn(diagnostic, 'Devin CLI exited unsuccessfully');
            yield {
              type: 'error',
              // A retryable failure is suppressed by the registry and reported
              // once its budget is spent, so hand it the provider's own reason
              // instead of a full banner the registry would then wrap again.
              error: diagnostic.transient
                ? `Devin exited unsuccessfully${diagnostic.upstreamDetail ? ` — provider said: "${diagnostic.upstreamDetail}"` : ''}.`
                : safeProviderFailureMessage('devin', diagnostic, {
                    authenticationAction: 'Run "devin auth login", then reconnect.',
                  }),
              errorTransient: diagnostic.transient,
            };
            exportArtifact.cleanup();
            return;
          }
          exportArtifact.cleanup();
          // Live text already shown suppresses the stdout fallback (it would
          // duplicate the same final message); the export's non-dup events
          // (usage, anything the tail missed) still land.
          if (liveTail?.emittedAnyContent) {
            yield* remaining;
          } else {
            yield* selectDevinResponseEvents(stdoutQueue.join(''), remaining);
          }
          yield { type: 'complete', finishReason: 'end_turn' };
          return;
        }
        yield* timeout.drain();
      }
    } finally {
      // The tail owns a readonly SQLite handle even before spawn. User-stop,
      // launch failure and consumer cancellation must release it without
      // publishing an unwanted final drain.
      liveTail?.dispose();
    }
  }

  private readExportEvents(exportPath: string): ProviderEvent[] {
    if (!existsSync(exportPath)) return [];
    // Use the full ATIF-v1.7 parser from the bridge (Phase 2): it extracts
    // reasoning, tool calls, the real resolved model, tool definitions, and
    // final metrics — superset of the legacy DevinExport parsing.
    let raw: string;
    try {
      raw = readFileSync(exportPath, 'utf-8');
    } catch (err: unknown) {
      providerLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'Devin export file not readable',
      );
      return [];
    }
    const bridge = new DevinCliBridge();
    const { trajectory, events } = bridge.parseTrajectory(raw);
    if (trajectory.modelName) {
      providerLog.debug(
        {
          provider: 'devin',
          resolvedModel: trajectory.modelName,
          schema: trajectory.schemaVersion,
        },
        'Devin ATIF trajectory parsed',
      );
    }
    return events;
  }
}

// Re-export for detection modules that only need the home dir.
export const DEVIN_CREDENTIALS = join(homedir(), '.local', 'share', 'devin', 'credentials.toml');
