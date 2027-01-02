/**
 * Remote provider host — the HOST side of "share my models".
 *
 * When hosting, Koryphaios can advertise a catalog of its providers over the
 * relay and answer `inference-request` RPCs by running the model locally and
 * streaming the ProviderEvents back to the requesting client. The client runs
 * its OWN agent loop and filesystem; only the inference happens here.
 *
 * This is deliberately separate from the shared-session collaboration path
 * (`guest-prompt` → `processTask`): here the client keeps its own workspace.
 */

import { mkdir, writeFile, rm, mkdtemp } from 'node:fs/promises';
import { dirname, join, isAbsolute, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { serverLog } from '../logger';
import { getContext } from '../context';
import { ValidationError } from '../errors/types';
import { CLI_HARNESS_PROVIDERS, MANAGED_CLI_PROVIDERS } from '../providers/provider-taxonomy';
import type { ProviderStatusEntry } from '../providers/provider-registry-types';
import type { ProviderName } from '@koryphaios/shared';
import { configuredSecretValues, protectRemoteEvents } from './remote-output';
import { parseRemoteInferenceInput } from './inference-input';
import { classifyProviderShare, DEFAULT_SANDBOX_POLICY, tightenSandbox } from '@koryphaios/shared';
import type {
  SharedProviderCatalog,
  SharedProviderEntry,
  RemoteInferenceRequestPayload,
  ProjectSync,
  SandboxPolicy,
} from '@koryphaios/shared';
import type { RelayClient } from './relay-client';
import type {
  StreamRequest,
  ProviderMessage,
  ProviderToolDef,
  ProviderEvent,
} from '../providers/types';

const log = serverLog.child({ module: 'remote-provider-host' });

// CLI-harness providers run their tools on the machine the CLI lives on, so
// they cannot be served as pure inference to a remote client's filesystem.
// They are advertised as `agentic: true` (offered in host-side "remote agentic"
// mode) so the UI can present them honestly.
const AGENTIC_PROVIDERS = new Set([
  'claude',
  'codex',
  'codex-auth',
  'grok',
  'antigravity',
  'cursor',
  'devin',
  'freebuff',
  'codebuff',
  'opencode',
  'qoder',
  'hermes',
]);

export function isAgenticProvider(name: string): boolean {
  return (
    AGENTIC_PROVIDERS.has(name) ||
    name.startsWith('acp:') ||
    CLI_HARNESS_PROVIDERS.has(name as ProviderName) ||
    MANAGED_CLI_PROVIDERS.has(name as ProviderName)
  );
}

// ─── Shared-provider selection (which providers the host offers) ──────────────

let sharedProviderNames = new Set<string>();
let sharedModelIds = new Map<string, Set<string>>();
let sharedAccountIds = new Map<string, string>();
let selectionRevision = 0;
let revokedShareAccounts = new Set<string>();
const activeRequestAuthorities = new Map<string, { provider: string; accountId: string }>();

/** A configured adapter or a catalog name alone is not evidence of connected
 * account access. The account ID must be the one the actual registry executes. */
export function connectedShareRows(): Array<ProviderStatusEntry & { activeAccountId: string }> {
  const registry = getContext().providers;
  const configs = registry.getConfigs();
  return registry
    .getStatus()
    .filter(
      (p): p is ProviderStatusEntry & { activeAccountId: string } =>
        p.enabled &&
        p.adapterAvailable &&
        p.connectionState === 'verified' &&
        !p.circuitOpen &&
        typeof p.activeAccountId === 'string' &&
        p.activeAccountId.length > 0 &&
        configs[p.name]?.activeAccountId === p.activeAccountId &&
        !configs[p.name]?.disabled &&
        p.models.length > 0 &&
        !p.name.startsWith('remote-'),
    );
}

export function setSharedProviders(
  names: string[],
  modelSelections: Record<string, string[]> = {},
  accountSelections: Record<string, string> = {},
): void {
  const rows = names.length ? connectedShareRows() : [];
  const nextModels = new Map<string, Set<string>>();
  const nextAccounts = new Map<string, string>();
  for (const name of new Set(names)) {
    const row = rows.find((p) => p.name === name);
    const account = accountSelections[name];
    if (!row || !account || row.activeAccountId !== account)
      throw new ValidationError(
        'Select the currently connected account before sharing a provider.',
      );
    const enabled = new Set(row.models);
    const requested = modelSelections[name] ?? row.models;
    const selected = new Set(requested);
    if (!selected.size || [...selected].some((id) => !enabled.has(id)))
      throw new ValidationError(
        'Only currently enabled models from the selected account may be shared.',
      );
    nextModels.set(name, selected);
    nextAccounts.set(name, account);
  }
  // An explicit selection is a new grant; a running request may not outlive its grant.
  for (const controller of activeRequests.values()) controller.abort();
  sharedProviderNames = new Set(names);
  revokedShareAccounts = new Set();
  sharedModelIds = nextModels;
  sharedAccountIds = nextAccounts;
  selectionRevision++;
  refreshSharedCatalogs();
}

export function getSharedProviders(): string[] {
  return [...sharedProviderNames];
}

export function getSharedModels(): Record<string, string[]> {
  return Object.fromEntries(
    [...sharedModelIds].map(([provider, models]) => [provider, [...models]]),
  );
}

/** Returned only to the authenticated local host settings, never relay guests. */
export function getSharedAccounts(): Record<string, string> {
  // A connection loss or account switch never resurrects an old grant.
  const rows = sharedProviderNames.size ? connectedShareRows() : [];
  invalidateUnavailableShares(rows);
  return Object.fromEntries(
    [...sharedAccountIds].filter(([name]) => !revokedShareAccounts.has(name)),
  );
}

function invalidateUnavailableShares(rows: ReturnType<typeof connectedShareRows>): void {
  for (const name of sharedProviderNames) {
    if (
      !rows.some((row) => row.name === name && row.activeAccountId === sharedAccountIds.get(name))
    ) {
      revokedShareAccounts.add(name);
      for (const [key, authority] of activeRequestAuthorities)
        if (authority.provider === name) activeRequests.get(key)?.abort();
    }
  }
}

// The host's base sandbox policy for remote CLI turns (a joining guest's tier
// can only tighten it). Defaults to "Balanced".
let hostSandboxPolicy: SandboxPolicy = DEFAULT_SANDBOX_POLICY;

export function setSandboxPolicy(policy: SandboxPolicy): void {
  hostSandboxPolicy = policy;
}

export function getSandboxPolicy(): SandboxPolicy {
  return hostSandboxPolicy;
}

// ─── Catalog ─────────────────────────────────────────────────────────────────

export function buildSharedCatalog(hostName: string, inferenceOnly = false): SharedProviderCatalog {
  const status = connectedShareRows();
  invalidateUnavailableShares(status);
  const providers: SharedProviderEntry[] = [];

  for (const p of status) {
    if (!sharedProviderNames.has(p.name) || revokedShareAccounts.has(p.name)) continue;
    if (sharedAccountIds.get(p.name) !== p.activeAccountId) continue;
    if (inferenceOnly && (isAgenticProvider(p.name) || p.name.startsWith('remote-'))) continue;
    const enabledIds = new Set(p.models);
    const selectedModelIds = sharedModelIds.get(p.name);
    const models = p.allAvailableModels
      .filter((m) => enabledIds.has(m.id))
      .filter((m) => !selectedModelIds || selectedModelIds.has(m.id))
      .map((m) => ({
        id: m.id,
        name: m.name,
        contextWindow: m.contextWindow,
        maxOutputTokens: m.maxOutputTokens,
        canReason: m.canReason,
        reasoningLevels: m.reasoningLevels,
      }));
    if (models.length === 0) continue;
    providers.push({
      provider: p.name,
      label: p.label ?? p.name,
      models,
      agentic: isAgenticProvider(p.name),
      risk: classifyProviderShare(p.name).risk,
    });
  }

  return { hostName, providers };
}

const activeHosts = new Map<RelayClient, string>();

export function refreshSharedCatalogs(): void {
  for (const [relay, name] of activeHosts) {
    if (relay.isConnected)
      relay.broadcast({
        type: 'provider-catalog',
        catalog: buildSharedCatalog(
          relay.policy?.hostName || name,
          relay.policy?.defaultTierId === 'models',
        ),
      });
  }
}

// ─── Inference request handling ──────────────────────────────────────────────

const activeRequests = new Map<string, AbortController>();
const requestWindows = new Map<string, { started: number; count: number }>();

// One temp sandbox per (guest, provider) so a guest's project persists across
// turns (deltas apply on top). Cleared on session end / disconnect.
const sandboxes = new Map<string, string>();

function sandboxKey(guestId: string, provider: string): string {
  return `${guestId}:${provider}`;
}

/** Materialize / update a guest's project in a host temp sandbox. Returns the
 *  sandbox root. Applies a full snapshot or a delta (+ deletions). */
async function applyProjectSync(
  guestId: string,
  provider: string,
  sync: ProjectSync,
): Promise<string> {
  const key = sandboxKey(guestId, provider);
  let root = sandboxes.get(key);
  if (!root) {
    root = await mkdtemp(join(tmpdir(), 'koryphaios-remote-'));
    sandboxes.set(key, root);
    log.info({ guestId, provider, root }, 'Created remote CLI sandbox');
  }
  for (const del of sync.deletes) {
    if (isAbsolute(del) || del.includes('..')) continue;
    await rm(join(root, del), { force: true }).catch((err: unknown) => {
      // Best-effort cleanup of stale files — the sync continues regardless.
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err), path: del },
        'Remote sandbox file delete failed (best-effort cleanup)',
      );
    });
  }
  for (const file of sync.files) {
    if (isAbsolute(file.path) || file.path.includes('..')) continue;
    const dest = join(root, file.path);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, file.content, 'utf-8');
  }
  return root;
}

/** Rewrite an agentic file_edit event's path to be relative to the sandbox
 *  root, so the client can re-apply it against its own project. Drops edits
 *  that land outside the sandbox. */
function rebaseFileEdit(event: ProviderEvent, sandboxRoot: string): ProviderEvent | null {
  if (event.type !== 'file_edit' || !event.filePath) return event;
  let rel = event.filePath;
  if (isAbsolute(rel)) {
    const r = relative(sandboxRoot, rel);
    if (r.startsWith('..')) return null; // escaped the sandbox — never send
    rel = r;
  }
  return { ...event, filePath: rel.split(sep).join('/') };
}

async function cleanupSandbox(guestId: string, provider: string): Promise<void> {
  const key = sandboxKey(guestId, provider);
  const root = sandboxes.get(key);
  if (root) {
    sandboxes.delete(key);
    await rm(root, { recursive: true, force: true }).catch((err: unknown) => {
      // Best-effort sandbox teardown — the sandbox is already deregistered.
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err), root },
        'Remote sandbox teardown failed (best-effort)',
      );
    });
  }
}

export function toRemoteStreamRequest(
  payload: RemoteInferenceRequestPayload,
  signal: AbortSignal,
  sandboxRoot?: string,
): StreamRequest {
  return {
    model: payload.model,
    messages: (payload.messages ?? []) as ProviderMessage[],
    systemPrompt: payload.systemPrompt ?? '',
    tools: payload.tools as ProviderToolDef[] | undefined,
    maxTokens: payload.maxTokens,
    temperature: payload.temperature,
    reasoningLevel: payload.reasoningLevel,
    speedTier: payload.speedTier,
    modelParameters: payload.modelParameters,
    fusion: payload.fusion,
    ...(payload.imageInputOverride?.provider === payload.provider &&
      payload.imageInputOverride.model === payload.model && {
        imageInputOverride: { provider: payload.provider, model: payload.model },
      }),
    harnessRole: payload.harnessRole,
    interactionMode: payload.interactionMode,
    promptManifestHash: payload.promptManifestHash,
    taskContractHash: payload.taskContractHash,
    forceFreshConversation: payload.forceFreshConversation,
    signal,
    // Agentic turns run the CLI in the host sandbox; pure inference ignores it.
    workingDirectory: sandboxRoot,
  };
}

async function handleInferenceRequest(
  relay: RelayClient,
  guestId: string,
  tierId: string,
  requestId: string,
  rawPayload: unknown,
): Promise<void> {
  const fail = (error: string) =>
    relay.sendToGuest(guestId, { type: 'inference-error', requestId, error });
  const payload = parseRemoteInferenceInput(rawPayload);
  if (!payload) {
    fail('Invalid model request. Check the messages and generation settings.');
    return;
  }

  const tier = relay.policy?.accessTiers.find((t) => t.id === tierId);
  if (!tier?.permissions.useRemoteProviders) {
    fail('Your access tier does not permit using shared models.');
    return;
  }
  const inferenceOnly = tierId === 'models';
  if (inferenceOnly && (isAgenticProvider(payload.provider) || payload.projectSync)) {
    fail(
      'Model-sharing codes grant inference only. Native agents and host filesystem access are unavailable.',
    );
    return;
  }

  // Only serve providers the host actually chose to share.
  if (!sharedProviderNames.has(payload.provider)) {
    fail(`Provider "${payload.provider}" is not shared by this host.`);
    return;
  }
  const selectedModelIds = sharedModelIds.get(payload.provider);
  if (selectedModelIds && !selectedModelIds.has(payload.model)) {
    fail(`Model "${payload.model}" is not shared by this host.`);
    return;
  }
  const accountId = sharedAccountIds.get(payload.provider);
  const revision = selectionRevision;
  const advertised = buildSharedCatalog('Host', inferenceOnly).providers.find(
    (provider) => provider.provider === payload.provider,
  );
  if (!accountId || !advertised?.models.some((model) => model.id === payload.model)) {
    fail('This model is not currently available from the host.');
    return;
  }
  // The adapter decides whether a project sandbox is required, not the guest.
  const agentic = advertised.agentic;
  if (agentic && !payload.projectSync) {
    fail('This CLI model requires a guest project in an isolated workspace.');
    return;
  }

  // The joining guest's tier — the HOST decides what they can do. The sandbox
  // is just a folder; these permissions are the actual control surface.
  // Host's model allowlist for this tier.
  if (
    !tier.allowedModels.includes('*') &&
    !tier.allowedModels.includes(`${payload.provider}:${payload.model}`)
  ) {
    fail(`The host has not allowed the model "${payload.model}" for your access level.`);
    return;
  }

  // The sandbox for this turn = the host's base policy, tightened by the guest's
  // tier (a tier can only remove capabilities, never add them). File edits go
  // back to the guest (their risk); shell/network run in the host jail.
  const sandbox = tightenSandbox(hostSandboxPolicy, {
    allowShell: tier.id !== 'models' && tier.permissions.fullSystemAccess === true,
    allowEdits: tier.permissions.useTools !== false,
  });

  const controller = new AbortController();
  const requestKey = `${relay.currentSessionId}:${guestId}:${requestId}`;
  const sessionPrefix = `${relay.currentSessionId}:`;
  if ([...activeRequests.keys()].filter((key) => key.startsWith(sessionPrefix)).length >= 2) {
    fail('The host is handling its maximum concurrent model requests. Try again shortly.');
    return;
  }
  const windowKey = String(relay.currentSessionId);
  let window = requestWindows.get(windowKey);
  if (!window || Date.now() - window.started >= 60_000) {
    window = { started: Date.now(), count: 0 };
    requestWindows.set(windowKey, window);
  }
  if (window.count >= 30) {
    fail('The host model-sharing request limit has been reached. Try again in a minute.');
    return;
  }
  if (activeRequests.has(requestKey)) {
    fail('This inference request is already running.');
    return;
  }
  activeRequests.set(requestKey, controller);
  activeRequestAuthorities.set(requestKey, { provider: payload.provider, accountId });
  window.count += 1;
  const timeout = setTimeout(() => controller.abort(), 120_000);
  try {
    // Agentic turn: land the guest's project in a host sandbox first.
    let sandboxRoot: string | undefined;
    if (agentic && payload.projectSync) {
      sandboxRoot = await applyProjectSync(
        `${relay.currentSessionId}:${guestId}`,
        payload.provider,
        payload.projectSync,
      );
    }
    const request = toRemoteStreamRequest(payload, controller.signal, sandboxRoot);
    request.requiredProvider = payload.provider;
    request.accountId = accountId;
    const tierStillAllows = () => {
      const current = relay.policy?.accessTiers.find((t) => t.id === tierId);
      return (
        !!current?.permissions.useRemoteProviders &&
        (current.allowedModels.includes('*') ||
          current.allowedModels.includes(`${payload.provider}:${payload.model}`))
      );
    };
    const stillAuthorized = () =>
      tierStillAllows() &&
      selectionRevision === revision &&
      sharedAccountIds.get(payload.provider) === accountId &&
      !revokedShareAccounts.has(payload.provider) &&
      getContext().providers.isVerifiedActiveShareAccount(
        payload.provider as ProviderName,
        accountId,
        payload.model,
      );
    if (!stillAuthorized()) {
      fail('The shared account is no longer available.');
      return;
    }
    if (inferenceOnly) {
      request.harnessRole = 'critic';
      request.interactionMode = 'plan';
      request.maxTokens = Math.min(
        payload.maxTokens ?? 4096,
        advertised.models.find((model) => model.id === payload.model)?.maxOutputTokens ?? 8192,
      );
    }
    if (agentic) request.sandbox = { ...sandbox, filesystemIsolation: true };
    const stream = getContext().providers.executeWithRetry(request, payload.provider as never);
    const registry = getContext().providers;
    const secrets = configuredSecretValues({
      ...registry.getConfigs(),
      executingProvider: registry.get?.(payload.provider as never)?.config,
    });
    for await (const event of protectRemoteEvents(stream, secrets)) {
      if (controller.signal.aborted) break;
      if (!stillAuthorized()) {
        if (
          !getContext().providers.isVerifiedActiveShareAccount(
            payload.provider as ProviderName,
            accountId,
            payload.model,
          )
        ) {
          revokedShareAccounts.add(payload.provider);
          refreshSharedCatalogs();
        }
        controller.abort();
        break;
      }
      // Rewrite host-sandbox file paths → sandbox-relative for the client.
      const outEvent = sandboxRoot ? rebaseFileEdit(event, sandboxRoot) : event;
      if (!outEvent) continue;
      relay.sendToGuest(guestId, { type: 'inference-event', requestId, event: outEvent });
    }
    if (!stillAuthorized()) {
      if (
        !getContext().providers.isVerifiedActiveShareAccount(
          payload.provider as ProviderName,
          accountId,
          payload.model,
        )
      ) {
        revokedShareAccounts.add(payload.provider);
        refreshSharedCatalogs();
      }
      controller.abort();
    }
    if (controller.signal.aborted)
      fail('The remote model request was cancelled or reached its time limit.');
    else relay.sendToGuest(guestId, { type: 'inference-done', requestId });
  } catch (err) {
    relay.sendToGuest(guestId, {
      type: 'inference-error',
      requestId,
      error: 'Remote inference failed. The host can check its provider diagnostics.',
    });
  } finally {
    clearTimeout(timeout);
    activeRequests.delete(requestKey);
    activeRequestAuthorities.delete(requestKey);
  }
}

/** Register the remote-inference handlers on a hosting relay connection.
 *  Returns an unregister function. Call this from hostSession. */
export function startProviderHost(relay: RelayClient, hostName: string): () => void {
  const hostSessionId = relay.currentSessionId;
  activeHosts.set(relay, hostName);

  const unregister = relay.onMessage((msg) => {
    if (msg.type === 'guest-joined' && msg.guestId) {
      const tier = relay.policy?.accessTiers.find((item) => item.id === msg.role);
      if (tier?.permissions.useRemoteProviders)
        relay.sendToGuest(String(msg.guestId), {
          type: 'provider-catalog',
          catalog: buildSharedCatalog(relay.policy?.hostName || hostName, msg.role === 'models'),
        });
      return;
    }
    if (msg.type === 'guest-tier-changed' && msg.guestId) {
      const guestPrefix = `${relay.currentSessionId}:${String(msg.guestId)}:`;
      for (const [key, controller] of activeRequests)
        if (key.startsWith(guestPrefix)) controller.abort();
      const tier = relay.policy?.accessTiers.find((item) => item.id === msg.role);
      if (tier?.permissions.useRemoteProviders)
        relay.sendToGuest(String(msg.guestId), {
          type: 'provider-catalog',
          catalog: buildSharedCatalog(relay.policy?.hostName || hostName, tier.id === 'models'),
        });
      return;
    }
    if (msg.type === 'inference-request') {
      const guestId = String(msg.guestId ?? '');
      const requestId = String(msg.requestId ?? '');
      const tierId = String(msg.tierId ?? '');
      if (!guestId || !requestId || !msg.payload) return;
      void handleInferenceRequest(
        relay,
        guestId,
        tierId,
        requestId,
        msg.payload as RemoteInferenceRequestPayload,
      ).catch((err) => log.warn({ err }, 'inference-request handler failed'));
      return;
    }
    if (msg.type === 'inference-cancel') {
      const requestKey = `${relay.currentSessionId}:${String(msg.guestId ?? '')}:${String(msg.requestId ?? '')}`;
      activeRequests.get(requestKey)?.abort();
      return;
    }
    if (msg.type === 'guest-left' && msg.guestId) {
      const guestPrefix = `${relay.currentSessionId}:${String(msg.guestId)}:`;
      for (const [key, controller] of activeRequests)
        if (key.startsWith(guestPrefix)) controller.abort();
    }
  });

  // Advertise immediately so already-connected clients learn the catalog.
  refreshSharedCatalogs();

  return () => {
    unregister();
    requestWindows.delete(String(hostSessionId));
    for (const [key, controller] of activeRequests) {
      if (key.startsWith(`${hostSessionId}:`)) {
        controller.abort();
        activeRequests.delete(key);
        activeRequestAuthorities.delete(key);
      }
    }
    // Remove every guest's project sandbox from disk.
    for (const [key, root] of sandboxes) {
      if (!key.startsWith(`${hostSessionId}:`)) continue;
      void rm(root, { recursive: true, force: true }).catch((err: unknown) => {
        // Best-effort cleanup during relay disconnect — sandboxes are already deregistered.
        serverLog.debug(
          { err: err instanceof Error ? err.message : String(err), root },
          'Remote sandbox cleanup during disconnect failed (best-effort)',
        );
      });
      sandboxes.delete(key);
    }
    activeHosts.delete(relay);
  };
}
