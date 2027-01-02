import { normalizeBillingDisplay, type BillingDisplayPreferences } from '@koryphaios/shared';
import { apiFetch } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';

const STORAGE_KEY = 'koryphaios-billing-preferences-v1';

function readLocal() {
  try {
    const value = typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEY);
    if (value) return normalizeBillingDisplay(JSON.parse(value));
  } catch {
    // The server copy can still hydrate a webview without local storage.
  }
}

function createBillingDisplay() {
  const local = readLocal();
  let current = $state(normalizeBillingDisplay(local));
  let writes = Promise.resolve();
  let pending = 0;

  function apply(value: BillingDisplayPreferences) {
    const next = normalizeBillingDisplay(value);
    if (JSON.stringify(next) === JSON.stringify(current)) return;
    const sidebarChanged =
      next.showSubscriptionApiEquivalent !== current.showSubscriptionApiEquivalent ||
      next.excludedProviders.join(',') !== current.excludedProviders.join(',');
    current = next;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Local storage is only a cache of the authenticated device settings.
    }
    if (sidebarChanged && typeof window !== 'undefined')
      window.dispatchEvent(new CustomEvent('kory:billing-preferences-changed'));
  }

  function save(patch: Partial<BillingDisplayPreferences>, migrateOnly = false) {
    if (!migrateOnly) apply({ ...current, ...patch });
    pending++;
    // Serialize rapid switches. A delayed echo must not undo a newer local edit.
    writes = writes.then(async () => {
      try {
        const response = await apiFetch(apiUrl('/api/desktop-ui/billing'), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(migrateOnly ? { ...patch, migrateOnly } : patch),
        });
        if (!response.ok) return;
        const result = await response.json();
        if (result.ok && result.data && pending === 1) apply(result.data);
      } catch {
        // The cache remains usable offline.
      } finally {
        pending--;
      }
    });
    return writes;
  }

  return {
    get current() {
      return current;
    },
    save,
    applyRemote(value: BillingDisplayPreferences | undefined) {
      if (value && !pending) apply(value);
    },
    migrate() {
      if (local && !pending) return save(local, true);
    },
  };
}

export const billingDisplay = createBillingDisplay();
