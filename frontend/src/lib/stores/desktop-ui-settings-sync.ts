import type { DesktopUiSettings } from '@koryphaios/shared';
import { apiFetch } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { billingDisplay } from './billing-display.svelte';
import { desktopCustomization } from './desktop-customization.svelte';
import { onboardingStore } from './onboarding.svelte';
import { theme } from './theme.svelte';
import { shortcutStore } from './shortcuts.svelte';
import { welcomePreferencesStore } from './welcome-preferences.svelte';

export function applyDesktopUiSettings(
  settings: DesktopUiSettings,
  replayWalkthrough = false,
): void {
  billingDisplay.applyRemote(settings.billing);
  desktopCustomization.apply(settings.customization);
  welcomePreferencesStore.applyRemote(settings.welcome);
  shortcutStore.applyRemote(settings.shortcuts);
  onboardingStore.applyRemoteReplay(settings.onboardingReplayRevision, replayWalkthrough);
}

export async function hydrateDesktopUiSettings(reconnect = false): Promise<void> {
  if (reconnect) void theme.refresh();
  try {
    const response = await apiFetch(apiUrl('/api/desktop-ui'));
    if (!response.ok) return;
    const payload = (await response.json()) as { ok?: boolean; data?: DesktopUiSettings };
    if (!payload.ok || !payload.data) return;
    // Reconnect catches changes missed offline without writing first-launch defaults.
    if (reconnect && !payload.data.updatedAt) return;
    if (!payload.data.updatedAt) {
      const welcomeResponse = await apiFetch(apiUrl('/api/desktop-ui/welcome'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(welcomePreferencesStore.preferences),
      });
      if (!welcomeResponse.ok) return;
      await apiFetch(apiUrl('/api/desktop-ui/shortcuts'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(shortcutStore.list),
      });
    } else {
      applyDesktopUiSettings(payload.data);
    }
    // A billing write broadcasts the whole desktop snapshot. Finish first-run
    // welcome and shortcut imports before migrating the legacy local cache.
    if (!reconnect && !payload.data.billing) await billingDisplay.migrate();
  } catch {
    // This sync is best effort; a failed push must not surface as a user error.
  }
}
