export type SimulatorPlatform = 'ios' | 'android';
export interface SimulatorPaths {
  toolPath?: string;
  deviceSetPath?: string;
}
export interface SimulatorDevice {
  id: string;
  name: string;
  runtime?: string;
  /** Verified AVD name from the native adapter, not the adb model label. */
  avdName?: string;
  state: 'booted' | 'shutdown';
}

export interface SimulatorProfile extends SimulatorPaths {
  id: string;
  name: string;
  deviceId?: string;
  deviceName?: string;
  deviceAvdName?: string;
}
export interface SimulatorPreferences {
  activeId: string;
  profiles: SimulatorProfile[];
}

export const automaticId = 'automatic';
export const simulatorKey = (platform: SimulatorPlatform) => 'koryphaios-simulator-' + platform;

export function defaultPreferences(): SimulatorPreferences {
  return { activeId: automaticId, profiles: [{ id: automaticId, name: 'Automatic' }] };
}

export function profileChoices(prefs: SimulatorPreferences) {
  return prefs.profiles.map((profile) => ({
    value: profile.id,
    label: profile.name,
    description:
      profile.deviceName ||
      (profile.id === automaticId ? 'Use the default installation' : undefined),
  }));
}

export function deviceChoice(item: SimulatorDevice) {
  return {
    value: item.id,
    label: item.name,
    description: [
      item.runtime,
      item.state === 'booted' ? 'Running' : 'Shut down',
      item.id.slice(-12),
    ]
      .filter(Boolean)
      .join(' · '),
  };
}

/** Never treat a reassigned adb serial or unverified display/model name as a
 * durable AVD identity. Duplicate identities are unavailable, not first-match. */
export function matchSimulatorPreference(
  platform: SimulatorPlatform,
  devices: SimulatorDevice[],
  profile: Pick<SimulatorProfile,'deviceId'|'deviceAvdName'>,
): SimulatorDevice | undefined {
  const id=profile.deviceId;
  if (!id) return undefined;
  const matches=platform==='ios'
    ? devices.filter((device)=>device.id===id)
    : (() => {
        const name=profile.deviceAvdName ??
          (id.startsWith('avd:') ? id.slice(4) : undefined);
        return name ? devices.filter((device)=>device.avdName===name) : [];
      })();
  return matches.length===1 ? matches[0] : undefined;
}

export function updateProfile(
  prefs: SimulatorPreferences,
  profile: SimulatorProfile,
): SimulatorPreferences {
  const exists = prefs.profiles.some((item) => item.id === profile.id);
  return {
    activeId: profile.id,
    profiles: exists
      ? prefs.profiles.map((item) => (item.id === profile.id ? profile : item))
      : [...prefs.profiles, profile],
  };
}

export function removeProfile(prefs: SimulatorPreferences, id: string): SimulatorPreferences {
  if (id === automaticId) return prefs;
  return {
    activeId: prefs.activeId === id ? automaticId : prefs.activeId,
    profiles: prefs.profiles.filter((item) => item.id !== id),
  };
}

export function readSimulatorPreferences(platform: SimulatorPlatform): SimulatorPreferences {
  const prefs = defaultPreferences();
  try {
    const raw = JSON.parse(localStorage.getItem(simulatorKey(platform)) ?? 'null');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return prefs;
    const text = (value: unknown) =>
      typeof value === 'string' && value.trim() ? value.trim() : undefined;
    const parse = (row: Record<string, unknown>) => ({
      toolPath: text(row.toolPath),
      deviceSetPath: platform === 'ios' ? text(row.deviceSetPath) : undefined,
      deviceId: text(row.deviceId),
      deviceName: text(row.deviceName),
      deviceAvdName: platform === 'android' ? text(row.deviceAvdName) : undefined,
    });
    if (!Array.isArray(raw.profiles)) {
      // Preserve the old single setup without replacing automatic discovery.
      const previous = parse(raw);
      const custom = previous.toolPath || previous.deviceSetPath;
      if (!custom && !previous.deviceId) return prefs;
      const migrated = updateProfile(prefs, {
        ...(custom ? { id: 'migrated', name: 'My setup' } : prefs.profiles[0]),
        ...previous,
      });
      saveSimulatorPreferences(platform, migrated);
      return migrated;
    }
    for (const row of raw.profiles) {
      if (!row || typeof row !== 'object') continue;
      const id = text(row.id);
      const name = text(row.name);
      if (!id || !name) continue;
      const { deviceId, deviceName, deviceAvdName, ...paths } = parse(row);
      if (id === automaticId) {
        prefs.profiles[0] = { ...prefs.profiles[0], deviceId, deviceName, deviceAvdName };
      } else if (
        !prefs.profiles.some(
          (item) => item.id === id || item.name.toLowerCase() === name.toLowerCase(),
        )
      ) {
        prefs.profiles.push({ id, name, deviceId, deviceName, deviceAvdName, ...paths });
      }
    }
    if (prefs.profiles.some((item) => item.id === raw.activeId)) prefs.activeId = raw.activeId;
  } catch {
    // An inaccessible or malformed setting must not block automatic discovery.
  }
  return prefs;
}

export function saveSimulatorPreferences(platform: SimulatorPlatform, prefs: SimulatorPreferences) {
  try {
    localStorage.setItem(simulatorKey(platform), JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}
