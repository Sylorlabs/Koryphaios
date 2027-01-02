// Only these call sites use the tab's transient preference storage in the
// restricted sample. A reload creates a fresh map. Never consult or mutate the
// browser's desktop preference keys when the public-build flag is set.
const sampleValues = new Map<string, string>();
const sampleStorage: Storage = {
  get length() { return sampleValues.size; },
  clear() { sampleValues.clear(); },
  getItem(key) { return sampleValues.get(String(key)) ?? null; },
  key(index) { return [...sampleValues.keys()][index] ?? null; },
  removeItem(key) { sampleValues.delete(String(key)); },
  setItem(key, value) { sampleValues.set(String(key), String(value)); },
};

// Same immutable build flag as demo-flags.ts; URL/query and saved preferences
// cannot opt into this mode.
export function isPreviewPreferenceMode(): boolean {
  return import.meta.env.VITE_KORY_PUBLIC_PREVIEW === '1';
}

export function previewPreferenceStorage(): Storage | undefined {
  if (isPreviewPreferenceMode()) return sampleStorage;
  return typeof localStorage === 'undefined' ? undefined : localStorage;
}
