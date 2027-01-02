import { invalidateCustomImageDeclarations } from '../../providers/custom-image-declarations';
import { unavailableProviderReason } from '../../providers/provider-taxonomy';
import { eq } from 'drizzle-orm';
import { providerCapabilityRoutes } from './provider-capabilities';
import { Elysia, t } from 'elysia';
import { getContext } from '../../context';
import { PROJECT_ROOT } from '../../runtime/paths';
import { syncProviderConfigsToConfig, removeProviderFromConfig } from '../../runtime/config';
import { removeProviderSecrets } from '../../security/secret-store';
import { customProviderId, probeCustomProvider } from '../../providers/custom';
import {
  CUSTOM_PROVIDER_ICON_MAX_BYTES,
  deleteCustomProviderIcon,
  readCustomProviderIcon,
  storeCustomProviderIcon,
} from '../../providers/custom-provider-icons';
import type { ProviderName } from '@koryphaios/shared';
import { serverLog } from '../../logger';
import { wsManager } from '../../ws/ws-manager';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';
import { ValidationError, InternalError } from '../../errors/types';
import { db, userCredentials } from '../../db';
import { createUserCredentialsService } from '../../services';
import { pollCopilotDeviceAuth } from '../../providers/copilot';
import {
  isBrowserAuthProvider,
  startBrowserAuth,
  completeBrowserAuth,
  type BrowserAuthProvider,
} from '../../providers/browser-auth';
import { detectAgentClis } from '../../providers/cli-detection';
import { scanAwsCredentialSources } from '../../providers/aws-credential-scan';
import { cliResearchBoundary } from '../../providers/cli-research';
import { promptCacheDiagnostics } from '../../providers/cache-fabric';
import { promptCacheMaintenance } from '../../providers/cache-maintenance';
import { crossAgentEvidenceCache } from '../../cache/evidence-cache';
import { getPromptCacheUsageSummary } from '../../credit-accountant';
import { disconnectChatgptDirect } from '../../providers/chatgpt-direct-auth';
import { getCatalogRefreshScheduler } from '../../providers/catalog-refresh';
import {
  discoverCliAccounts,
  getDiscoveredCliAccount,
  resolveCliAccountById,
} from '../../providers/cli-accounts';
import {
  cancelCliAccountLogin,
  createManagedCliAccount,
  deleteManagedCliAccount,
  getCliAccountLoginStatus,
  getManagedCliAccount,
  setCliAccountLabelOverride,
  startManagedCliAccountLogin,
  submitCliAccountLoginInput,
} from '../../providers/managed-cli-accounts';
import {
  getStoredAccountBundle,
  invalidateProviderAccountsCache,
  listProviderAccounts,
  LOCAL_USER_ID,
  readStoredAccountMetadata,
  saveProviderAccountCredentials,
  supportsManagedCliAccounts,
} from '../../providers/provider-accounts';
import { discoverFreebuffAccounts } from '../../providers/auth-utils';
import { getFreebuffAccountSnapshot } from '../../providers/freebuff-account';
import { FreebuffProvider, freebuffActiveTurnForAccount } from '../../providers/freebuff-cli';
import {
  clearKimiCodeAuthState,
  createKimiCodeAuthMarker,
  createKimiCodeCliMarker,
  isKimiCodeAuthMarker,
  pollKimiCodeDeviceAuth,
  saveKimiCodeAuthState,
} from '../../providers/kimicode-auth';

const credentialsService = createUserCredentialsService();

const providerConfigBody = t.Object({
  apiKey: t.Optional(t.String()),
  authToken: t.Optional(t.String()),
  baseUrl: t.Optional(t.String()),
  deployment: t.Optional(t.String()),
  awsRegion: t.Optional(t.String()),
  awsSessionToken: t.Optional(t.String()),
  selectedModels: t.Optional(t.Array(t.String())),
  hideModelSelector: t.Optional(t.Boolean()),
  /** Effective context budget for CLI providers that report selectable tiers.
   *  A positive integer from the provider's own catalog; 0 clears the choice
   *  and restores the maximum tier. */
  contextWindow: t.Optional(t.Number()),
  /**
   * Explicit intent from "Run safe check" / an explicit connect: re-probe the
   * stored credentials even though no credential field changed, and close the
   * catalog-vs-inference gap with one real minimal generation.
   *
   * Kept out of the credential set on purpose — it selects verification
   * strictness, not connection material, so it must not count as a
   * connection change and must never be persisted into koryphaios.json.
   */
  fullCheck: t.Optional(t.Boolean()),
});

/** Split the verification intent out of the persisted credential payload. */
function splitFullCheck(body: unknown): {
  credentials: Record<string, unknown>;
  fullCheck: boolean;
  preferenceOnly: boolean;
} {
  const record = (body ?? {}) as Record<string, unknown>;
  const { fullCheck, ...credentials } = record;
  const preferenceKeys = new Set(['selectedModels', 'hideModelSelector', 'contextWindow']);
  const preferenceOnly =
    Object.keys(credentials).length > 0 &&
    Object.keys(credentials).every((key) => preferenceKeys.has(key));
  return { credentials, fullCheck: fullCheck === true, preferenceOnly };
}

function syncProviderConfigsSafely(providers: ReturnType<typeof getContext>['providers']): boolean {
  if (process.env.NODE_ENV === 'test') return true;
  return syncProviderConfigsToConfig(PROJECT_ROOT, providers.getConfigs());
}

function persistRejectedConnection(
  providers: ReturnType<typeof getContext>['providers'],
  name: string,
  result: { error?: string; credentialsRetained?: boolean },
): { ok: false; error?: string } {
  if (result.credentialsRetained) {
    const config = providers.getConfigs()[name];
    // Persist only the submitted provider, never the rest of the runtime map.
    const saved =
      config &&
      config.name === name &&
      (process.env.NODE_ENV === 'test' ||
        syncProviderConfigsToConfig(PROJECT_ROOT, { [name]: config }));
    if (!saved)
      return {
        ok: false,
        error: 'Verification failed and the credential could not be saved. Retry saving it.',
      };
  }
  return { ok: false, error: result.error };
}

function providerSecretStoreRoot(): string {
  // Packaged desktop launches set this to the per-user data directory. Read it
  // at request time so route tests can prove disk deletion in an isolated
  // directory without ever touching a developer's real credential store.
  return process.env.KORYPHAIOS_DATA_DIR?.trim() || PROJECT_ROOT;
}

async function listStoredAccounts(provider: string) {
  const { providers } = getContext();
  return listProviderAccounts(provider, providers.getConfigs()[provider]);
}

function broadcastProviderStatusUpdate(): void {
  try {
    const { providers } = getContext();
    // Refresh guest catalogs on explicit account/connection changes; no live relay is contacted unless one is already hosted.
    void import('../../collaboration/remote-provider-host')
      .then(({ refreshSharedCatalogs }) => refreshSharedCatalogs())
      .catch(() => {});
    wsManager?.broadcast({
      type: 'provider.status',
      payload: { providers: providers.getStatus() },
      timestamp: Date.now(),
    });
  } catch {
    /* wsManager may be uninitialized in unit tests */
  }
}

type Providers = ReturnType<typeof getContext>['providers'];
const statusChecks = new WeakMap<Providers, { pending?: Promise<void>; checkedAt: number }>();

/** A status read serves the current projection immediately. Account adoption
 * and verification can involve CLIs, Docker, or remote accounts; publish their
 * results afterward instead of holding the application's startup gate open. */
async function refreshStatus(providers: Providers, force: boolean): Promise<void> {
  const previous = statusChecks.get(providers);
  if (force) {
    await previous?.pending;
    await providers.autoConnectCliProviders(true);
    await providers.refreshModelCatalogs();
    return;
  }
  if (previous?.pending || (previous && Date.now() - previous.checkedAt < 5_000)) return;
  const check = { checkedAt: 0, pending: undefined as Promise<void> | undefined };
  statusChecks.set(providers, check);
  check.pending = (async () => {
    // Yield past the HTTP response before even the local discovery work starts.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await providers.autoConnectCliProviders();
    wsManager?.broadcastEphemeral({
      type: 'provider.status',
      payload: { providers: providers.getStatus() },
      timestamp: Date.now(),
    });
  })()
    .catch((error: unknown) => {
      serverLog.debug({ error }, 'Background provider status verification failed');
    })
    .finally(() => {
      check.checkedAt = Date.now();
      check.pending = undefined;
    });
}

export const providerRoutes = new Elysia({ prefix: '/api/providers' })
  .use(providerCapabilityRoutes)
  .get('/', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const { providers } = getContext();
    const forceRefreshModels = new URL(request.url).searchParams.get('refreshModels') === '1';
    await refreshStatus(providers, forceRefreshModels);
    return {
      ok: true,
      data: providers.getStatus(),
    };
  })
  .get('/status', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const { providers } = getContext();
    const forceRefreshModels = new URL(request.url).searchParams.get('refreshModels') === '1';
    await refreshStatus(providers, forceRefreshModels);
    return {
      ok: true,
      data: providers.getStatus(),
    };
  })
  .get('/catalog-refresh-status', ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const scheduler = getCatalogRefreshScheduler();
    return {
      ok: true,
      data: scheduler ? scheduler.getStatus() : { running: false, providers: [] },
    };
  })
  .get('/cache-diagnostics', ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    let durableCache;
    try {
      durableCache = getPromptCacheUsageSummary();
    } catch {
      durableCache = {
        requests: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        hitRate: 0,
        savingsUsd: 0,
        averageTtftMs: null,
        averageLatencyMs: null,
        byProvider: [],
      };
    }
    return {
      ok: true,
      data: {
        prompt: promptCacheDiagnostics.getStats(),
        recent: promptCacheDiagnostics.getRecent(25),
        evidence: crossAgentEvidenceCache.getStats(),
        maintenance: promptCacheMaintenance.getStats(),
        durable: durableCache,
      },
    };
  })
  .post(
    '/cache-prewarm',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const { kory } = getContext();
      return {
        ok: true,
        data: await kory.prewarmSessionCache(
          body.sessionId,
          body.model,
          body.reasoningLevel,
          body.interactionMode,
        ),
      };
    },
    {
      body: t.Object({
        sessionId: t.String({ minLength: 1, maxLength: 256 }),
        model: t.String({ minLength: 1, maxLength: 512 }),
        reasoningLevel: t.String({ maxLength: 64 }),
        interactionMode: t.Union([t.Literal('act'), t.Literal('plan')]),
      }),
    },
  )
  .get('/cli-accounts', ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const accounts = discoverCliAccounts();
    const { providers } = getContext();
    const configs = providers.getConfigs();
    const providerCounts = new Map<string, number>();
    for (const account of accounts) {
      providerCounts.set(account.provider, (providerCounts.get(account.provider) ?? 0) + 1);
    }
    return {
      ok: true,
      data: accounts,
      selectionRequired: [...providerCounts.entries()]
        .filter(([provider, count]) => {
          if (count < 2) return false;
          // A saved fallback order is the user's durable CLI-account choice.
          // Ignore stale IDs so a newly discovered set is surfaced once.
          const discoveredIds = new Set(
            accounts
              .filter((account) => account.provider === provider)
              .map((account) => account.id),
          );
          return !(configs[provider]?.fallbackOrder ?? []).some((id) => discoveredIds.has(id));
        })
        .map(([provider]) => provider),
    };
  })
  .get('/available', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const { providers } = getContext();
    return {
      ok: true,
      data: providers.getAvailableProviderTypes(),
    };
  })
  // Agent-CLI auto-detection: which coding CLIs (Claude Code, Codex, Gemini, Grok, Cursor)
  // are installed + logged in on this machine, and which Koryphaios auto-enabled.
  .get('/detect', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    return {
      ok: true,
      data: detectAgentClis().map((cli) => ({
        ...cli,
        nativeResearch: cli.provider
          ? cliResearchBoundary(cli.provider)
          : cliResearchBoundary(cli.id),
      })),
    };
  })
  // AWS credential source scan for Bedrock. Reports WHERE credentials live on
  // the system (env vars, ~/.aws/credentials, ~/.aws/config) — never the secret
  // material itself — so the UI can offer "Connect" or "Ignore".
  .get('/bedrock/credentials/scan', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    return {
      ok: true,
      data: scanAwsCredentialSources(),
    };
  })
  .post('/test-connected', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const { providers } = getContext();
    const connected = providers
      .getStatus()
      .filter(
        (provider) =>
          provider.enabled &&
          provider.credentialDetected &&
          provider.connectionState !== 'unavailable',
      );
    const results = await Promise.all(
      connected.map(async (provider) => ({
        provider: provider.name,
        ...(await providers.testConnection(provider.name)),
      })),
    );
    return {
      ok: results.every((result) => result.ok),
      tested: results.length,
      results,
    };
  })
  // ─── Custom (bring-your-own) providers ──────────────────────────────────
  // Add a bring-your-own endpoint with a base URL, optional API key, optional
  // explicit model list, and optional custom headers. The wire format
  // (OpenAI/Anthropic/Gemini-compatible, or a wire adapter for dialects the
  // SDKs cannot speak) is auto-detected from the endpoint's catalog
  // responses; callers may still pin `kind` or `adapter` explicitly.
  .post(
    '/custom',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const label = body.label?.trim();
      const baseUrl = body.baseUrl?.trim();
      if (!label) {
        throw new ValidationError('A display name is required');
      }
      if (!baseUrl) {
        throw new ValidationError('A base URL is required (e.g. https://api.example.com/v1)');
      }
      const { providers } = getContext();
      const id = customProviderId(label);
      if (providers.getConfigs()[id]?.custom) {
        set.status = 409;
        return {
          ok: false,
          error: `A custom provider named "${label}" already exists. Open its card to update it.`,
        };
      }
      const manualModels = [...new Set(body.models?.map((m) => m.trim()).filter(Boolean) ?? [])];
      const probe = await probeCustomProvider({
        // With no explicit kind the probe auto-detects the wire format.
        kind: body.kind,
        adapter: body.adapter,
        baseUrl,
        apiKey: body.apiKey?.trim() || undefined,
        authToken: body.authToken?.trim() || undefined,
        headers: body.headers,
      });
      const kind = probe.detectedKind ?? body.kind ?? 'openai';
      const adapter = probe.detectedAdapter ?? body.adapter;
      const saveUnverified = body.allowUnverified === true;
      if (!probe.success) {
        if (!saveUnverified || !probe.canSaveUnverified) {
          set.status = 422;
          return {
            ok: false,
            error: probe.error ?? 'Koryphaios could not verify this endpoint.',
            canSaveUnverified: probe.canSaveUnverified,
            requiresManualModels: probe.canSaveUnverified && manualModels.length === 0,
            normalizedBaseUrl: probe.normalizedBaseUrl,
            ...(probe.status !== undefined ? { upstreamStatus: probe.status } : {}),
          };
        }
        if (manualModels.length === 0) {
          set.status = 422;
          return {
            ok: false,
            error: 'Add at least one model ID before saving an endpoint without discovery.',
            canSaveUnverified: true,
            requiresManualModels: true,
            normalizedBaseUrl: probe.normalizedBaseUrl,
          };
        }
      }
      const models = [...new Set([...manualModels, ...(probe.success ? probe.models : [])])];
      // Catalog discovery yields. Another window or a manager may have added this ID.
      if (Object.hasOwn(providers.getConfigs(), id)) {
        set.status = 409;
        return { ok: false, error: 'This provider already exists. Open its card to update it.' };
      }
      const result = providers.registerCustomProvider({
        id,
        label,
        kind,
        adapter,
        baseUrl: probe.normalizedBaseUrl ?? baseUrl,
        apiKey: body.apiKey?.trim() || undefined,
        authToken: body.authToken?.trim() || undefined,
        headers: body.headers,
        models,
        catalogDetected: probe.success,
      });
      if (!result.success) {
        throw new ValidationError(result.error ?? 'Failed to add custom provider');
      }
      syncProviderConfigsSafely(providers);
      serverLog.info(
        { provider: id, kind, adapter, catalogDetected: probe.success },
        'Custom provider added',
      );
      return {
        ok: true,
        data: {
          id,
          label,
          kind,
          adapter,
          catalogDetected: probe.success,
          normalizedBaseUrl: probe.normalizedBaseUrl ?? baseUrl,
          models,
        },
      };
    },
    {
      body: t.Object({
        label: t.String(),
        kind: t.Optional(
          t.Union([t.Literal('openai'), t.Literal('anthropic'), t.Literal('gemini')]),
        ),
        adapter: t.Optional(t.String()),
        baseUrl: t.String(),
        apiKey: t.Optional(t.String()),
        authToken: t.Optional(t.String()),
        models: t.Optional(t.Array(t.String())),
        headers: t.Optional(t.Record(t.String(), t.String())),
        allowUnverified: t.Optional(t.Boolean()),
      }),
    },
  )
  .put('/custom/:id/icon', async ({ request, params: { id }, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const { providers } = getContext();
    const config = providers.getConfigs()[id];
    if (!config?.custom) {
      set.status = 404;
      return { ok: false, error: 'Custom provider not found' };
    }

    let bytes: Uint8Array;
    let contentType: string;
    let shape: unknown;
    if (request.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      let body: { base64?: unknown; shape?: unknown };
      try {
        body = (await request.json()) as { base64?: unknown; shape?: unknown };
      } catch {
        throw new ValidationError('Custom provider icon payload is invalid');
      }
      if (typeof body.base64 !== 'string' || !body.base64.trim()) {
        throw new ValidationError('Choose an icon image to upload');
      }
      if (body.base64.length > Math.ceil((CUSTOM_PROVIDER_ICON_MAX_BYTES * 4) / 3) + 8) {
        throw new ValidationError(
          `Custom provider icon must be between 1 and ${CUSTOM_PROVIDER_ICON_MAX_BYTES} bytes`,
        );
      }
      const decoded = Buffer.from(body.base64, 'base64');
      bytes = new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
      contentType = 'image/png';
      shape = body.shape;
    } else {
      let form: FormData;
      try {
        form = await request.formData();
      } catch {
        throw new ValidationError('Upload a PNG icon using multipart form data');
      }
      const icon = form.get('icon');
      shape = form.get('shape');
      if (!(icon instanceof File)) throw new ValidationError('Choose an icon image to upload');
      if (icon.size < 1 || icon.size > CUSTOM_PROVIDER_ICON_MAX_BYTES) {
        throw new ValidationError(
          `Custom provider icon must be between 1 and ${CUSTOM_PROVIDER_ICON_MAX_BYTES} bytes`,
        );
      }
      bytes = new Uint8Array(await icon.arrayBuffer());
      contentType = icon.type;
    }

    try {
      const previousIcon = config.customIcon;
      const metadata = await storeCustomProviderIcon({
        providerId: id,
        bytes,
        contentType,
        shape,
      });
      const updated = providers.setCustomProviderIcon(id as ProviderName, metadata);
      if (!updated.success) {
        await deleteCustomProviderIcon(id, metadata.assetId);
        throw new ValidationError(updated.error ?? 'Custom provider not found');
      }
      if (!syncProviderConfigsSafely(providers)) {
        providers.setCustomProviderIcon(id as ProviderName, previousIcon);
        await deleteCustomProviderIcon(id, metadata.assetId).catch(() => undefined);
        throw new InternalError('The custom provider icon could not be persisted');
      }
      if (previousIcon && previousIcon.assetId !== metadata.assetId) {
        await deleteCustomProviderIcon(id, previousIcon.assetId).catch((error: unknown) => {
          serverLog.warn(
            { provider: id, error },
            'Replaced custom provider icon but could not clean up the previous asset',
          );
        });
      }
      return { ok: true, data: metadata };
    } catch (error: unknown) {
      if (error instanceof ValidationError) throw error;
      if (error instanceof InternalError) throw error;
      if (error instanceof Error && error.name === 'CustomProviderIconValidationError') {
        throw new ValidationError(error.message);
      }
      throw new InternalError('The custom provider icon could not be stored');
    }
  })
  .get('/custom/:id/icon', async ({ request, params: { id }, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const config = getContext().providers.getConfigs()[id];
    if (!config?.customIcon) {
      return new Response(null, { status: 404 });
    }
    const icon = await readCustomProviderIcon(id, config.customIcon.assetId);
    if (!icon) return new Response(null, { status: 404 });
    if (request.headers.get('if-none-match') === icon.etag) {
      return new Response(null, { status: 304, headers: { ETag: icon.etag } });
    }
    const body = new Uint8Array(icon.bytes.byteLength);
    body.set(icon.bytes);
    return new Response(body.buffer, {
      headers: {
        'Content-Type': icon.contentType,
        'Content-Length': String(icon.bytes.byteLength),
        'Cache-Control': 'private, max-age=31536000, immutable',
        ETag: icon.etag,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  })
  .delete('/custom/:id/icon', async ({ request, params: { id }, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const { providers } = getContext();
    const config = providers.getConfigs()[id];
    if (!config?.custom) {
      set.status = 404;
      return { ok: false, error: 'Custom provider not found' };
    }
    if (config.customIcon) {
      const previousIcon = config.customIcon;
      providers.setCustomProviderIcon(id as ProviderName, undefined);
      if (!syncProviderConfigsSafely(providers)) {
        providers.setCustomProviderIcon(id as ProviderName, previousIcon);
        throw new InternalError('The custom provider icon could not be removed from settings');
      }
      await deleteCustomProviderIcon(id, previousIcon.assetId).catch((error: unknown) => {
        serverLog.warn(
          { provider: id, error },
          'Removed custom provider icon from settings but could not clean up its asset',
        );
      });
    }
    return { ok: true };
  })
  .delete('/custom/:id', async ({ request, params: { id }, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const { providers } = getContext();
    const config = providers.getConfigs()[id];
    if (!config?.custom) {
      set.status = 404;
      return { ok: false, error: 'Custom provider not found' };
    }
    const customIcon = config.customIcon;
    if (customIcon) await deleteCustomProviderIcon(id, customIcon.assetId);
    providers.removeCustomProvider(id as ProviderName);
    removeProviderSecrets(providerSecretStoreRoot(), id);
    if (process.env.NODE_ENV !== 'test') removeProviderFromConfig(PROJECT_ROOT, id);
    return { ok: true };
  })

  /**
   * Per-provider refresh: re-check this provider and reload its model catalog.
   *
   * The UI's per-row Refresh button. Deliberately one provider, so a click costs
   * one probe rather than a fleet-wide refresh, and coalesced per provider so a
   * double-click cannot spawn the same CLI twice. `runtimeCheck` additionally
   * spends a real generation and is opt-in because it costs tokens.
   */
  .post('/:name/refresh', async ({ request, params: { name }, set, body }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const input = body as { runtimeCheck?: boolean; catalogOnly?: boolean;
      expectedAccountId?: string | null; expectedImageRevision?: string | null } | undefined;
    const catalogOnly = input?.catalogOnly === true;
    const validScope = (value: unknown) => value === null || (typeof value === 'string' && value.length <= 256);
    if (catalogOnly && (input?.runtimeCheck === true || !validScope(input?.expectedAccountId) ||
        (input?.expectedImageRevision !== undefined && !validScope(input.expectedImageRevision)))) {
      set.status = 400;
      return { ok: false, error: 'Select the current image provider account before refreshing catalog metadata.' };
    }
    if (!catalogOnly) invalidateProviderAccountsCache(name);
    const { providers } = getContext();
    const result = await providers.refreshProviderAndVerify(name as ProviderName, catalogOnly ? {
      catalogOnly: true, expectedAccountId: input!.expectedAccountId,
      expectedImageRevision: input!.expectedImageRevision,
    } : { runtimeCheck: input?.runtimeCheck === true });
    if (result.status) {
      // Push the fresh status so every open surface (model picker included)
      // sees it without re-fetching.
      try {
        wsManager?.broadcastEphemeral({
          type: 'provider.status',
          payload: { providers: providers.getStatus() },
          timestamp: Date.now(),
        });
      } catch {
        // A push failure must not fail the refresh the user asked for.
      }
    }
    return { ok: true, ...result };
  })
  .get('/:name/account', async ({ request, params: { name }, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    if (name !== 'freebuff') {
      set.status = 404;
      return { ok: false, error: 'Account balance API is only available for Freebuff' };
    }
    const forceRefresh = new URL(request.url).searchParams.get('refresh') === '1';
    const { providers } = getContext();
    const accounts = discoverFreebuffAccounts();
    const data = await Promise.all(
      accounts.map(async (account) => ({
        accountId: account.id,
        label: account.label,
        snapshot: await getFreebuffAccountSnapshot(account.profileDir, forceRefresh),
        turn: freebuffActiveTurnForAccount(account.id),
      })),
    );
    // A repricing must reach the model picker, not just this meter. Rebuild the
    // labels only when the provider's price table actually changed; the account
    // poll is frequent, while reading the CLI is not free.
    const freebuff = providers.get('freebuff');
    if (
      freebuff instanceof FreebuffProvider &&
      freebuff.noteAccountPrices(
        data.map((row) => ({ accountId: row.accountId, prices: row.snapshot.hours?.prices })),
      )
    ) {
      void freebuff
        .refreshModels(true)
        .then(() => {
          try {
            wsManager?.broadcastEphemeral({
              type: 'provider.status',
              payload: { providers: providers.getStatus() },
              timestamp: Date.now(),
            });
          } catch {
            // A push failure must not fail the account read.
          }
        })
        .catch(() => {
          // The next turn or manual refresh retries the catalog read.
        });
    }
    return { ok: true, data };
  })
  .post(
    '/:name/auth/start',
    async ({ request, params: { name }, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      if (!isBrowserAuthProvider(name)) {
        set.status = 404;
        return { ok: false, error: 'Browser auth is not available for this provider' };
      }

      const opts =
        body && typeof body === 'object'
          ? {
              addAccount: (body as { addAccount?: boolean }).addAccount === true,
              label:
                typeof (body as { label?: string }).label === 'string'
                  ? (body as { label?: string }).label
                  : undefined,
              accountId:
                typeof (body as { accountId?: string }).accountId === 'string'
                  ? (body as { accountId?: string }).accountId
                  : undefined,
            }
          : undefined;
      const result = await startBrowserAuth(name, opts);
      if (!result.ok) {
        serverLog.error(
          { provider: name, error: result.error },
          'Browser auth start request failed',
        );
        set.status = 500;
        return { ok: false, error: result.error ?? 'Failed to start auth flow' };
      }

      return result;
    },
    {
      body: t.Optional(
        t.Object({
          addAccount: t.Optional(t.Boolean()),
          label: t.Optional(t.String()),
          accountId: t.Optional(t.String()),
        }),
      ),
    },
  )
  .post(
    '/:name/auth/complete',
    async ({ request, params: { name }, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      if (!isBrowserAuthProvider(name)) {
        set.status = 404;
        return { ok: false, error: 'Browser auth is not available for this provider' };
      }

      const opts =
        body && typeof body === 'object'
          ? {
              addAccount: (body as { addAccount?: boolean }).addAccount === true,
              label:
                typeof (body as { label?: string }).label === 'string'
                  ? (body as { label?: string }).label
                  : undefined,
              accountId:
                typeof (body as { accountId?: string }).accountId === 'string'
                  ? (body as { accountId?: string }).accountId
                  : undefined,
              loginId:
                typeof (body as { loginId?: string }).loginId === 'string'
                  ? (body as { loginId?: string }).loginId
                  : undefined,
            }
          : undefined;
      const result = await completeBrowserAuth(name, opts);
      if (!result.ok) {
        if (result.pending) {
          serverLog.info(
            { provider: name, error: result.error },
            'Browser auth completion is still pending',
          );
          return {
            ok: false,
            pending: true,
            error: result.error ?? 'Sign-in is not complete yet',
          };
        }
        serverLog.error(
          { provider: name, error: result.error },
          'Browser auth completion request failed',
        );
        set.status = 500;
        return { ok: false, error: result.error ?? 'Failed to complete auth flow' };
      }

      invalidateProviderAccountsCache(name);
      broadcastProviderStatusUpdate();
      return result;
    },
    {
      body: t.Optional(
        t.Object({
          addAccount: t.Optional(t.Boolean()),
          label: t.Optional(t.String()),
          accountId: t.Optional(t.String()),
          loginId: t.Optional(t.String()),
        }),
      ),
    },
  )
  .post(
    '/copilot/auth/poll',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };

      const poll = await pollCopilotDeviceAuth(body.deviceCode);
      if (poll.accessToken) {
        const { providers } = getContext();
        const currentConfig = providers.getConfigs()['copilot'];
        let savedAccountId: string | undefined;
        if (body.addAccount) {
          const saved = await saveProviderAccountCredentials({
            provider: 'copilot',
            label: body.label,
            authToken: poll.accessToken,
            source: 'oauth',
            currentConfig,
          });
          savedAccountId = saved.accountId;
        }
        const result = await providers.setCredentials('copilot', { authToken: poll.accessToken });
        if (!result.success) {
          throw new ValidationError(result.error ?? 'Failed to activate Copilot auth');
        }
        if (savedAccountId) {
          const cfg = providers.getConfigs()['copilot'];
          if (cfg) cfg.activeAccountId = savedAccountId;
        }
        syncProviderConfigsSafely(providers);
        invalidateProviderAccountsCache('copilot');
        await listStoredAccounts('copilot');
        broadcastProviderStatusUpdate();
        return {
          ok: true,
          data: {
            status: 'connected',
            provider: 'copilot',
            ...(savedAccountId ? { accountId: savedAccountId } : {}),
          },
        };
      }

      return {
        ok: true,
        data: {
          status: poll.error === 'authorization_pending' ? 'pending' : 'polling',
          provider: 'copilot',
          ...poll,
        },
      };
    },
    {
      body: t.Object({
        deviceCode: t.String(),
        addAccount: t.Optional(t.Boolean()),
        label: t.Optional(t.String()),
      }),
    },
  )
  .put(
    '/:name',
    async ({ request, params: { name }, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const { providers } = getContext();
      const { credentials, fullCheck, preferenceOnly } = splitFullCheck(body);
      const result = await providers.setCredentials(name as ProviderName, credentials, {
        fullCheck,
        preferenceOnly,
      });
      if (result.success) {
        syncProviderConfigsSafely(providers);
        if (preferenceOnly && Array.isArray(credentials.selectedModels)) {
          broadcastProviderStatusUpdate();
        }
        return { ok: true };
      }
      return persistRejectedConnection(providers, name, result);
    },
    { body: providerConfigBody },
  )
  .post(
    '/kimicode/auth/poll',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };

      const targetAccount = body.accountId ? getManagedCliAccount(body.accountId) : null;
      const targetProfileDir = targetAccount?.profileDir ?? body.profileDir;
      const poll = await pollKimiCodeDeviceAuth(body.deviceCode, targetProfileDir);
      if (poll.accessToken && poll.refreshToken) {
        const marker = targetProfileDir
          ? createKimiCodeCliMarker(targetProfileDir)
          : createKimiCodeAuthMarker();
        saveKimiCodeAuthState(
          {
            accessToken: poll.accessToken,
            refreshToken: poll.refreshToken,
            expiresAt: Date.now() + Math.max(1, poll.expiresIn ?? 3600) * 1000,
            scope: poll.scope,
            tokenType: poll.tokenType,
            expiresIn: poll.expiresIn,
          },
          targetProfileDir,
        );

        const { providers } = getContext();
        const result = await providers.setCredentials('kimicode', { authToken: marker });
        if (!result.success) {
          clearKimiCodeAuthState(targetProfileDir);
          throw new ValidationError(result.error ?? 'Failed to activate Kimi Code auth');
        }
        if (targetAccount) {
          const cfg = providers.getConfigs()['kimicode'];
          if (cfg) cfg.activeAccountId = targetAccount.id;
        }
        syncProviderConfigsSafely(providers);
        invalidateProviderAccountsCache('kimicode');
        await listStoredAccounts('kimicode');
        broadcastProviderStatusUpdate();
        return {
          ok: true,
          data: {
            status: 'connected',
            provider: 'kimicode',
            ...(targetAccount ? { accountId: targetAccount.id } : {}),
          },
        };
      }

      return {
        ok: true,
        data: {
          status: poll.error === 'authorization_pending' ? 'pending' : 'polling',
          provider: 'kimicode',
          ...poll,
        },
      };
    },
    {
      body: t.Object({
        deviceCode: t.String(),
        accountId: t.Optional(t.String()),
        profileDir: t.Optional(t.String()),
      }),
    },
  )
  .post(
    '/:name',
    async ({ request, params: { name }, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const { providers } = getContext();
      const result = await providers.setCredentials(name as ProviderName, body);
      if (result.success) {
        syncProviderConfigsSafely(providers);
        return { ok: true };
      }
      return persistRejectedConnection(providers, name, result);
    },
    { body: providerConfigBody },
  )
  .post(
    '/:name/rotate',
    async ({ request, params: { name }, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const { providers } = getContext();
      const result = await providers.setCredentials(name as ProviderName, body);
      if (result.success) {
        syncProviderConfigsSafely(providers);
        return { ok: true };
      }
      return persistRejectedConnection(providers, name, result);
    },
    { body: providerConfigBody },
  )
  .get('/:name/accounts', async ({ request, params: { name }, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const { providers } = getContext();
    const providerConfig = providers.getConfigs()[name];
    return {
      ok: true,
      data: await listStoredAccounts(name),
      activeAccountId: providerConfig?.activeAccountId,
      supportsCliLogin: supportsManagedCliAccounts(name),
      fallbackOrder: providerConfig?.fallbackOrder ?? [],
      fallbackEnabled: providerConfig?.fallbackEnabled ?? false,
    };
  })
  .post(
    '/:name/accounts',
    async ({ request, params: { name }, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      if (name === 'github-models') throw new ValidationError(unavailableProviderReason('github-models')!);

      const values = {
        apiKey: body.apiKey?.trim() || undefined,
        authToken: body.authToken?.trim() || undefined,
        baseUrl: body.baseUrl?.trim() || undefined,
      };

      if (!values.apiKey && !values.authToken && !values.baseUrl) {
        throw new ValidationError('Provide at least one account credential');
      }

      try {
        const { providers } = getContext();
        const currentConfig = providers.getConfigs()[name];
        const saved = await saveProviderAccountCredentials({
          provider: name,
          label: body.label,
          ...values,
          currentConfig,
        });

        if (body.activate) {
          const result = await providers.setCredentials(name as ProviderName, values);
          if (!result.success) {
            throw new ValidationError(result.error ?? 'Failed to activate saved account');
          }
          const updatedCfg = providers.getConfigs()[name];
          if (updatedCfg) {
            if (updatedCfg.activeAccountId !== saved.accountId) invalidateCustomImageDeclarations(updatedCfg);
            updatedCfg.activeAccountId = saved.accountId;
          }
          syncProviderConfigsSafely(providers);
        }

        const account = (await listStoredAccounts(name)).find(
          (entry) => entry.id === saved.accountId,
        );
        broadcastProviderStatusUpdate();
        return {
          ok: true,
          data: {
            account,
            activated: body.activate === true,
          },
        };
      } catch (error: unknown) {
        if (error instanceof ValidationError) throw error;
        throw new InternalError(error instanceof Error ? error.message : 'Failed to save account');
      }
    },
    {
      body: t.Object({
        label: t.Optional(t.String()),
        apiKey: t.Optional(t.String()),
        authToken: t.Optional(t.String()),
        baseUrl: t.Optional(t.String()),
        activate: t.Optional(t.Boolean()),
      }),
    },
  )
  .post(
    '/:name/accounts/cli-login',
    async ({ request, params: { name }, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      if (!supportsManagedCliAccounts(name)) {
        set.status = 400;
        return {
          ok: false,
          error: `${name} does not support isolated CLI account sign-in.`,
        };
      }
      const existing = await listStoredAccounts(name);
      const session = startManagedCliAccountLogin({
        provider: name,
        label: body?.label,
        accountId: body?.accountId,
        existingAccountCount: existing.length,
      });
      invalidateProviderAccountsCache(name);
      await listStoredAccounts(name);
      broadcastProviderStatusUpdate();
      return { ok: true, data: session };
    },
    {
      body: t.Optional(
        t.Object({
          label: t.Optional(t.String()),
          accountId: t.Optional(t.String()),
        }),
      ),
    },
  )
  .get(
    '/:name/accounts/cli-login/:loginId',
    async ({ request, params: { name, loginId }, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const status = getCliAccountLoginStatus(loginId);
      if (!status || status.provider !== name) {
        set.status = 404;
        return { ok: false, error: 'CLI login session not found' };
      }
      if (status.status === 'completed') {
        invalidateProviderAccountsCache(name);
        await listStoredAccounts(name);
        broadcastProviderStatusUpdate();
      }
      return { ok: true, data: status };
    },
  )
  .post(
    '/:name/accounts/cli-login/:loginId/input',
    async ({ request, params: { name, loginId }, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const existing = getCliAccountLoginStatus(loginId);
      if (!existing || existing.provider !== name) {
        set.status = 404;
        return { ok: false, error: 'CLI login session not found' };
      }
      const updated = submitCliAccountLoginInput(loginId, body.input);
      if (!updated) {
        set.status = 409;
        return { ok: false, error: 'CLI login session is no longer accepting input' };
      }
      return { ok: true, data: updated };
    },
    {
      body: t.Object({
        input: t.String(),
      }),
    },
  )
  .delete('/:name/accounts/cli-login/:loginId', async ({ request, params: { loginId }, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const cancelled = await cancelCliAccountLogin(loginId);
    return { ok: true, data: { cancelled } };
  })
  .post(
    '/:name/accounts/cli-attach',
    async ({ request, params: { name }, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const rawProfileDir = body.profileDir?.trim();
      const rawLaunchCommand = body.launchCommand?.trim();
      if (!rawProfileDir && !rawLaunchCommand) {
        set.status = 400;
        return {
          ok: false,
          error: 'Provide a launch command (for example, agy1) or a profile folder path.',
        };
      }
      try {
        const record = createManagedCliAccount({
          provider: name,
          label: body.label,
          profileDir: rawProfileDir,
          launchCommand: rawLaunchCommand,
        });
        invalidateProviderAccountsCache(name);
        const accounts = await listStoredAccounts(name);
        broadcastProviderStatusUpdate();
        return {
          ok: true,
          data: {
            account: accounts.find((entry) => entry.id === record.id) ?? record,
          },
        };
      } catch (err: unknown) {
        set.status = 400;
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Could not attach CLI profile',
        };
      }
    },
    {
      body: t.Object({
        label: t.Optional(t.String()),
        profileDir: t.Optional(t.String()),
        launchCommand: t.Optional(t.String()),
      }),
    },
  )
  .post('/:name/accounts/:accountId/activate', async ({ request, params, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    if (params.name === 'github-models') throw new ValidationError(unavailableProviderReason('github-models')!);

    const { providers } = getContext();
    const cliAccount = resolveCliAccountById(params.name, params.accountId);
    if (cliAccount) {
      if (params.name === 'kimicode') {
        const values = { authToken: createKimiCodeCliMarker(cliAccount.profileDir) };
        const result = await providers.setCredentials(params.name as ProviderName, values);
        if (!result.success) {
          set.status = 400;
          return {
            ok: false,
            error: result.error ?? 'Failed to activate Kimi Code account',
          };
        }
      }
      const cfg = providers.getConfigs()[params.name];
      if (cfg) {
        cfg.activeAccountId = cliAccount.id;
        syncProviderConfigsSafely(providers);
      }
      invalidateProviderAccountsCache(params.name);
      await listStoredAccounts(params.name);
      // Each CLI profile can have different entitlements. Never publish the
      // previous profile's menu as evidence for a new account.
      const adapter = providers.get(params.name as ProviderName);
      try {
        await adapter?.refreshModels?.(true);
      } catch {
        broadcastProviderStatusUpdate();
        set.status = 502;
        return {
          ok: false,
          error:
            'Account activated, but its models could not be verified. Refresh this provider before sending.',
        };
      }
      broadcastProviderStatusUpdate();
      return { ok: true, data: { account: cliAccount, activated: true } };
    }

    const bundle = await getStoredAccountBundle(params.name, params.accountId);
    if (!bundle) {
      set.status = 404;
      return { ok: false, error: 'Saved account not found' };
    }

    const result = await providers.setCredentials(params.name as ProviderName, bundle.values);
    if (!result.success) {
      set.status = 400;
      return { ok: false, error: result.error ?? 'Failed to activate saved account' };
    }

    const cfg = providers.getConfigs()[params.name];
    if (cfg) {
      if (cfg.activeAccountId !== params.accountId) invalidateCustomImageDeclarations(cfg);
      cfg.activeAccountId = params.accountId;
    }
    syncProviderConfigsSafely(providers);
    invalidateProviderAccountsCache(params.name);
    await listStoredAccounts(params.name);
    broadcastProviderStatusUpdate();
    return {
      ok: true,
      data: {
        account: bundle.account,
        activated: true,
      },
    };
  })
  .delete('/:name/accounts/:accountId', async ({ request, params, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    if (getDiscoveredCliAccount(params.accountId)) {
      set.status = 400;
      return {
        ok: false,
        error: 'Detected CLI accounts are managed by their CLI profile directory.',
      };
    }

    if (deleteManagedCliAccount(params.name, params.accountId)) {
      const { providers } = getContext();
      const cfg = providers.getConfigs()[params.name];
      if (cfg?.activeAccountId === params.accountId) {
        invalidateCustomImageDeclarations(cfg);
        delete cfg.activeAccountId;
        syncProviderConfigsSafely(providers);
      }
      invalidateProviderAccountsCache(params.name);
      await listStoredAccounts(params.name);
      broadcastProviderStatusUpdate();
      return { ok: true };
    }

    const credentials = await credentialsService.list(LOCAL_USER_ID, {
      provider: params.name,
      isActive: true,
    });
    const matching = credentials.filter((credential) => {
      const metadata = readStoredAccountMetadata(credential);
      return (metadata.accountId ?? credential.id) === params.accountId;
    });

    if (matching.length === 0) {
      set.status = 404;
      return { ok: false, error: 'Saved account not found' };
    }

    for (const credential of matching) {
      await credentialsService.delete(LOCAL_USER_ID, credential.id);
    }

    const { providers } = getContext();
    const cfg = providers.getConfigs()[params.name];
    if (cfg?.activeAccountId === params.accountId) {
      invalidateCustomImageDeclarations(cfg);
      delete cfg.activeAccountId;
      syncProviderConfigsSafely(providers);
    }
    invalidateProviderAccountsCache(params.name);
    await listStoredAccounts(params.name);
    broadcastProviderStatusUpdate();
    return { ok: true };
  })
  .patch(
    '/:name/accounts/:accountId',
    async ({ request, params, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };

      const label = body.label?.trim();
      if (!label) {
        set.status = 400;
        return { ok: false, error: 'Label is required' };
      }

      const cliAccount = resolveCliAccountById(params.name, params.accountId);
      if (cliAccount) {
        setCliAccountLabelOverride(params.accountId, label);
        invalidateProviderAccountsCache(params.name);
        const account = (await listStoredAccounts(params.name)).find(
          (entry) => entry.id === params.accountId,
        );
        broadcastProviderStatusUpdate();
        return { ok: true, data: { account } };
      }

      const credentials = await credentialsService.list(LOCAL_USER_ID, {
        provider: params.name,
        isActive: true,
      });
      const matching = credentials.filter((credential) => {
        const metadata = readStoredAccountMetadata(credential);
        return (metadata.accountId ?? credential.id) === params.accountId;
      });

      if (matching.length === 0) {
        set.status = 404;
        return { ok: false, error: 'Saved account not found' };
      }

      for (const credential of matching) {
        const metadata = readStoredAccountMetadata(credential);
        await db
          .update(userCredentials)
          .set({
            metadata: JSON.stringify({
              ...metadata,
              accountId: metadata.accountId ?? params.accountId,
              label,
            }),
          })
          .where(eq(userCredentials.id, credential.id));
      }

      invalidateProviderAccountsCache(params.name);
      const account = (await listStoredAccounts(params.name)).find(
        (entry) => entry.id === params.accountId,
      );
      broadcastProviderStatusUpdate();

      return {
        ok: true,
        data: {
          account,
        },
      };
    },
    {
      body: t.Object({
        label: t.String(),
      }),
    },
  )
  .put(
    '/:name/fallback-order',
    async ({ request, params: { name }, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };

      const accounts = await listStoredAccounts(name);
      const validIds = new Set(accounts.map((a) => a.id));
      const invalidIds = body.order.filter((id) => !validIds.has(id));
      if (invalidIds.length > 0) {
        set.status = 400;
        return { ok: false, error: `Unknown account IDs: ${invalidIds.join(', ')}` };
      }

      const { providers } = getContext();
      const configs = providers.getConfigs();
      const config = configs[name];
      if (!config) {
        set.status = 404;
        return { ok: false, error: 'Provider not found' };
      }
      config.fallbackOrder = body.order;
      if (typeof body.enabled === 'boolean') config.fallbackEnabled = body.enabled;
      configs[name] = config;
      syncProviderConfigsToConfig(PROJECT_ROOT, configs);

      return { ok: true };
    },
    {
      body: t.Object({
        order: t.Array(t.String()),
        enabled: t.Optional(t.Boolean()),
      }),
    },
  )
  .get('/:name/quota', async ({ request, params: { name }, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    if (name !== 'antigravity' && name !== 'devin') {
      set.status = 404;
      return { ok: false, error: 'Quota API is only available for CLI providers that expose one' };
    }
    const { providers } = getContext();
    const provider = providers.get(name as ProviderName) as
      | {
          getQuota?: () => Map<string, unknown> | null;
          getQuotaGroups?: () => Array<{
            name: string;
            description: string;
            buckets: Array<{
              id: string;
              name: string;
              window: string;
              remainingFraction: number;
              resetTime: string;
            }>;
          }> | null;
        }
      | undefined;
    const groups = provider?.getQuotaGroups?.();
    if (!groups) {
      return { ok: true, data: { groups: [], available: false } };
    }
    return { ok: true, data: { groups, available: true } };
  })
  .delete('/:name', async ({ request, params: { name }, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const { providers } = getContext();
    const existingConfig = providers.getConfigs()[name];

    // Remove Koryphaios-owned direct credentials even when there is no
    // koryphaios.json or active registry entry. Do this before provider-owned
    // logout cleanup so a failed external logout cannot strand the local copy.
    removeProviderSecrets(providerSecretStoreRoot(), name);
    if (name === 'codex-auth') {
      // Revoke and clear Koryphaios' own ChatGPT plan credentials (best effort).
      try {
        const direct = await disconnectChatgptDirect();
        serverLog.info(
          { provider: 'codex-auth', revoked: direct.revoked },
          'ChatGPT plan connection cleared on disconnect',
        );
      } catch (err: unknown) {
        serverLog.warn(
          { provider: 'codex-auth', error: err instanceof Error ? err.message : String(err) },
          'Could not clear ChatGPT plan connection on disconnect',
        );
      }
    }
    // For Kimi Code, only clear the MANAGED session's credentials (the device
    // flow at KORY_KIMI_HOME). CLI-profile markers just unset the config
    // authToken — the user's `kimi login` credentials stay on disk so the
    // provider can be re-activated without another login.
    if (name === 'kimicode') {
      const authToken = existingConfig?.authToken?.trim();
      if (!authToken || isKimiCodeAuthMarker(authToken)) {
        clearKimiCodeAuthState();
      }
    }
    providers.removeApiKey(name as ProviderName);
    syncProviderConfigsSafely(providers);
    return { ok: true };
  });
