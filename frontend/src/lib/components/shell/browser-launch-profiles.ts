import { browserAddress } from './workspace-browser';

export interface BrowserLaunchProfile {
  id: string;
  name: string;
  url: string;
}

export const launchKey = () => 'koryphaios-browser-start-pages';

// Never seed a profile from a webview URL. The profile form supplies a fresh,
// explicit address. Recheck stored values before displaying them too.
export function startPage(input: string): string | null {
  const value = input.trim();
  if (!/^https?:\/\/[^/]/i.test(value) || /[?#;]|%(?:3f|23|3b)/i.test(value)) return null;
  const url = browserAddress(value);
  return url && url.origin !== location.origin ? url.href : null;
}

export function readLaunchProfiles(): BrowserLaunchProfile[] {
  try {
    const stored = JSON.parse(localStorage.getItem(launchKey()) ?? '[]');
    if (!Array.isArray(stored)) return [];
    const valid: BrowserLaunchProfile[] = [];
    for (const row of stored) {
      if (
        !row ||
        typeof row.id !== 'string' ||
        !row.id ||
        row.id === 'automatic' ||
        typeof row.name !== 'string' ||
        !row.name.trim() ||
        typeof row.url !== 'string'
      )
        continue;
      const url = startPage(row.url);
      if (url && !valid.some((item) => item.id === row.id))
        valid.push({ id: row.id, name: row.name.trim(), url });
    }
    return valid;
  } catch {
    return [];
  }
}
