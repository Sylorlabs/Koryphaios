export const windowProfileKey = 'koryphaios-window-profiles';
export interface WindowProfile {
  name: string;
  size: 'fit' | 'actual';
  fps: '5' | '15' | '30';
}

export const oneTime: WindowProfile = { name: '', size: 'fit', fps: '15' };

export function readWindowProfiles(): WindowProfile[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(windowProfileKey) ?? '[]');
    if (!Array.isArray(data)) return [];
    const profiles: WindowProfile[] = [];
    for (const entry of data) {
      if (
        !entry ||
        typeof entry.name !== 'string' ||
        !entry.name.trim() ||
        entry.name.length > 64 ||
        !['fit', 'actual'].includes(entry.size) ||
        !['5', '15', '30'].includes(entry.fps) ||
        profiles.some((item) => item.name === entry.name)
      )
        continue;
      profiles.push({ name: entry.name, size: entry.size, fps: entry.fps });
    }
    return profiles;
  } catch {
    return [];
  }
}
