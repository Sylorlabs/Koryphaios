import type { Tool, ToolCallInput, ToolCallOutput, ToolContext } from './registry';
import { connectProviderInput, inputSchema } from '../desktop-customization';
import {
  customProviderId,
  probeCustomProvider,
  normalizeCustomProviderBaseUrl,
} from '../providers/custom';
import { getInstalledContext } from '../runtime/context-access';
import { syncProviderConfigsToConfig } from '../runtime/config';
import { PROJECT_ROOT } from '../runtime/paths';
import { decideToolPermission } from './permission-policy';
import { redactSecretsInText } from '../security';
import { serverLog } from '../logger';

export class ConnectCustomProviderTool implements Tool {
  readonly name = 'connect_custom_provider';
  readonly role = 'manager' as const;
  readonly description =
    'Connect a keyless custom endpoint after catalog discovery (default), or use action=setup to prefill Providers for the user to enter credentials and verify locally. Never supply secrets.';
  readonly inputSchema = inputSchema(connectProviderInput);

  constructor(
    private readonly probe = probeCustomProvider,
    private readonly persist = syncProviderConfigsToConfig,
  ) {}

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const started = performance.now();
    const done = (output: string, isError = true) => ({
      callId: call.id,
      name: this.name,
      output,
      isError,
      durationMs: performance.now() - started,
    });
    const parsed = connectProviderInput.safeParse(call.input);
    if (!parsed.success)
      return done(
        'Provide a label, baseUrl and optional kind and action. Enter credentials in Providers.',
      );
    const { label, kind } = parsed.data;
    let baseUrl: string;
    try {
      const url = new URL(parsed.data.baseUrl);
      if (url.search || url.hash || url.username || url.password) throw new Error();
      baseUrl = normalizeCustomProviderBaseUrl(url.href);
      const publicFields = label + '\n' + decodeURIComponent(baseUrl);
      if (redactSecretsInText(publicFields) !== publicFields) throw new Error();
    } catch {
      return done('Supply an HTTP(S) endpoint without credentials, query parameters or fragments.');
    }

    const { providers, wsManager } = getInstalledContext();
    const id = customProviderId(label);
    const duplicate = () => Object.hasOwn(providers.getConfigs(), id);
    if (duplicate()) return done('That provider already exists. Choose a different name.');
    ctx.signal?.throwIfAborted();
    if (parsed.data.action === 'setup') {
      if (!ctx.sessionId) return done('Open a chat to request provider setup.');
      wsManager.broadcastEphemeralToSession(ctx.sessionId, {
        type: 'session.provider_setup',
        payload: { label, baseUrl, ...(kind && { kind }) },
        timestamp: Date.now(),
      });
      return done(
        JSON.stringify({
          id,
          status: 'awaiting_user',
          connected: false,
          next: 'Review the endpoint and enter credentials directly in Settings → Providers & models → Add a custom provider. Check the catalog there to finish. Nothing has been saved.',
        }),
        false,
      );
    }
    const discovery = await this.probe({ kind, baseUrl });
    if (!discovery.success || !discovery.models.length)
      return done(
        'Catalog verification failed. Nothing was saved. Use action=setup for local credential entry in Providers.',
      );
    // A user may revoke permission or add this provider while discovery is in flight.
    ctx.signal?.throwIfAborted();
    const permission = decideToolPermission(ctx.permissionPolicy, this.name);
    if (
      permission.action === 'deny' ||
      (permission.action === 'ask' && !ctx.approvedToolCallIds?.has(call.id))
    )
      return done('Provider permissions changed. Please retry.');
    if (duplicate()) return done('That provider already exists. Choose a different name.');
    const result = providers.registerCustomProvider({
      id,
      label,
      kind: discovery.detectedKind ?? kind ?? 'openai',
      adapter: discovery.detectedAdapter,
      baseUrl: discovery.normalizedBaseUrl ?? baseUrl,
      models: discovery.models,
      catalogDetected: true,
    });
    if (!result.success) return done('Could not register this provider.');
    if (!this.persist(PROJECT_ROOT, { [id]: providers.getConfigs()[id] })) {
      providers.removeCustomProvider(id);
      return done('Could not save the new provider.');
    }
    try {
      wsManager.broadcast({
        type: 'provider.status',
        payload: { providers: providers.getStatus() },
        timestamp: Date.now(),
      });
    } catch {
      serverLog.debug('Provider status broadcast unavailable');
    }
    return done(JSON.stringify({ id, modelsDiscovered: discovery.models.length }), false);
  }
}
