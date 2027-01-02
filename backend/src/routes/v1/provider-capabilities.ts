import { customImageDeclarationView, replaceCustomImageDeclaration } from '../../providers/custom-image-declarations';
import { getContext } from '../../context';
import { PROJECT_ROOT } from '../../runtime/paths';
import { syncProviderConfigsToConfig } from '../../runtime/config';
import { Elysia, t } from 'elysia';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';
import { providerCapabilityView } from '../../providers/provider-capability-view';

export const providerCapabilityRoutes = new Elysia().get(
  '/model-capabilities',
  async ({ request, set, query }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    return {
      ok: true,
      data: await providerCapabilityView(query.provider, query.accountId),
    };
  },
  {
    query: t.Object({
      provider: t.String({ minLength: 1, maxLength: 160 }),
      accountId: t.Optional(t.String({ maxLength: 256 })),
    }),
  },
)
  .get('/:name/custom-image-models', ({ request, params: { name }, set }) => {
    const session = requireLocalRouteAuth(request, set);
    if (!session) return { ok: false, error: 'Unauthorized' };
    // Full-app settings authority, not individual identity or a limited agent token.
    if (!session.permissions.includes('*')) {
      set.status = 403;
      return { ok: false, error: 'Full-app authorization required' };
    }
    const config = getContext().providers.getConfigs()[name];
    if (!config?.custom) { set.status = 404; return { ok: false, error: 'Custom provider not found.' }; }
    return { ok: true, data: customImageDeclarationView(config) };
  })
  .put('/:name/custom-image-models', ({ request, params: { name }, body, set }) => {
    const session = requireLocalRouteAuth(request, set);
    if (!session) return { ok: false, error: 'Unauthorized' };
    // Full-app settings authority, not individual identity or a limited agent token.
    if (!session.permissions.includes('*')) {
      set.status = 403;
      return { ok: false, error: 'Full-app authorization required' };
    }
    const providers = getContext().providers;
    const config = providers.getConfigs()[name];
    if (!config?.custom) { set.status = 404; return { ok: false, error: 'Custom provider not found.' }; }
    const original = { revision: config.customImageConnectionRevision, declaration: config.customImageDeclaration };
    let catalog;
    try { catalog = providers.get(config.name)?.getModelCapabilityCatalog?.(config); }
    catch { catalog = undefined; }
    const result = replaceCustomImageDeclaration(config, body, catalog);
    if (!result.ok) {
      set.status = result.reason === 'changed' ? 409 : 422;
      return { ok: false, error: result.reason === 'changed'
        ? 'The provider account or connection changed. Reopen image model settings.'
        : result.reason === 'conflict'
          ? 'The current catalog contradicts this image declaration or is stale.'
          : 'Declare exact model IDs only for a supported OpenAI-compatible custom image endpoint.' };
    }
    // Persist only this preference for this provider; no connection rebuild,
    // credential rotation, catalog refresh or runtime verification/generation.
    if (process.env.NODE_ENV !== 'test' && !syncProviderConfigsToConfig(PROJECT_ROOT, { [name]: config })) {
      config.customImageConnectionRevision = original.revision;
      config.customImageDeclaration = original.declaration;
      set.status = 500;
      return { ok:false,error:'Image declarations could not be saved.' };
    }
    return { ok:true, data: customImageDeclarationView(config) };
  }, { body:t.Object({
    expectedRevision:t.Union([t.String({maxLength:80}),t.Null()]),
    accountId:t.Optional(t.String({maxLength:256})),
    models:t.Array(t.String({minLength:1,maxLength:200}),{maxItems:128}),
  }) });
