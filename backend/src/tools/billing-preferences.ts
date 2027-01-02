import { normalizeBillingDisplay } from '@koryphaios/shared';
import { z } from 'zod/v4';
import { manageProviderNotes } from '../billing/provider-memory';
import { loadDesktopUiSettings, saveBillingDisplay } from '../desktop-ui-settings';
import { getInstalledContext } from '../runtime/context-access';
import { getEnforcedCaps, setEnforcedCaps } from '../security/spend-caps-enforced';
import { inputSchema } from '../desktop-customization';

const displayPatch = z
  .strictObject({
    providers: z.record(z.string().regex(/^[a-z0-9][a-z0-9_.:-]{0,95}$/), z.boolean()),
    viewMode: z.enum(['cost', 'tokens', 'limits']),
    showSubscriptionApiEquivalent: z.boolean(),
  })
  .partial();

// Match the Safety limits steppers. Amounts in configuration are integer USD
// cents, in contrast to get_usage_summary, which reports USD dollars.
const cents = z.int().min(0).max(1_000_000);
const limitPatch = z
  .strictObject({
    enabled: z.boolean(),
    action: z.enum(['pause', 'warn', 'block', 'continue']),
    sessionHourlyCents: cents,
    sessionDailyCents: cents,
    globalHourlyCents: cents,
    globalDailyCents: cents,
    perRequestCents: cents,
  })
  .partial();

const providerNotePatch = z.strictObject({
  provider: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/),
  accountRef: z.string().regex(/^[a-f0-9]{24}$/),
  id: z.uuid().optional(),
  body: z.string().max(500),
});

export function providerMemoryPreferences(patch?: unknown) {
  // Resolve the current account after approval without probing any provider.
  return manageProviderNotes(
    getInstalledContext().providers.getBillingConfigs(),
    patch === undefined ? undefined : providerNotePatch.parse(patch),
  );
}

export function describeBillingPreferences(scope: 'billing' | 'spendCaps' | 'providerMemory') {
  if (scope === 'providerMemory')
    return {
      patch: inputSchema(providerNotePatch),
      hint: 'Get the active provider and opaque accountRef first. Supply body for a new dated note. Include the current note id to edit it, or that id and an empty body to clear it. No secrets. Use get_usage_summary for measured observations.',
    };
  if (scope === 'spendCaps')
    return {
      patch: inputSchema(limitPatch),
      hint: 'Safety limits apply across chats. Amounts are whole USD cents. Zero removes a limit. Only enabled limits with pause or block prevent spending. Per-request checks require an estimate, currently used for image and video requests. This tool does not resume paused sessions.',
    };
  return {
    patch: inputSchema(displayPatch),
    hint: 'Use get for connected provider IDs. Patch providers by ID, true to include or false to exclude from the Billing dashboard and sidebar. This does not disconnect accounts, reset usage or change enforced limits.',
  };
}

export function billingPreferences(patch?: unknown) {
  // Only verified billing IDs cross the tool boundary. Avoid getStatus, which
  // can trigger discovery, or serializing any aspect of a credential record.
  const connected = Object.keys(getInstalledContext().providers.getBillingConfigs())
    .map((name) => name.toLowerCase())
    .filter((name) => /^[a-z0-9][a-z0-9_.:-]{0,95}$/.test(name))
    .sort();
  let display = normalizeBillingDisplay(loadDesktopUiSettings().billing);
  if (patch !== undefined) {
    const { providers, ...changes } = displayPatch.parse(patch);
    const excluded = new Set(display.excludedProviders);
    for (const [provider, included] of Object.entries(providers ?? {})) {
      if (!connected.includes(provider))
        throw new Error('Choose a connected billing provider from get.');
      if (included) excluded.delete(provider);
      else excluded.add(provider);
    }
    display = saveBillingDisplay({ ...changes, excludedProviders: [...excluded] });
  }
  return {
    providers: Object.fromEntries(
      connected.map((id) => [id, !display.excludedProviders.includes(id)]),
    ),
    viewMode: display.viewMode,
    showSubscriptionApiEquivalent: display.showSubscriptionApiEquivalent,
  };
}

export async function spendCapPreferences(patch?: unknown) {
  const config =
    patch === undefined ? await getEnforcedCaps() : await setEnforcedCaps(limitPatch.parse(patch));
  return {
    enabled: config.enabled,
    action: config.action,
    sessionHourlyCents: config.sessionHourlyCents,
    sessionDailyCents: config.sessionDailyCents,
    globalHourlyCents: config.globalHourlyCents,
    globalDailyCents: config.globalDailyCents,
    perRequestCents: config.perRequestCents,
  };
}
