import { describe, expect, it } from 'vitest';
import {
  IMAGE_INPUT_FALLBACK_STORAGE_KEY,
  IMAGE_INPUT_TRUST_STORAGE_KEY,
  forgetTrustedImageModel,
  hasTrustedImageModel,
  imageCapabilityIsUnproven,
  modelHasVerifiedImageInput,
  needsImageInputChoice,
  readRememberedImageInputMode,
  rememberImageInputMode,
  rememberTrustedImageModel,
} from './image-input-fallback';

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, value),
  };
}

describe('image input fallback preference', () => {
  it('requires verified adapter transport rather than a vision-family hint', () => {
    expect(modelHasVerifiedImageInput({ vision: true, supportsAttachments: false })).toBe(false);
    expect(modelHasVerifiedImageInput({ supportsAttachments: true })).toBe(true);
    expect(modelHasVerifiedImageInput(undefined)).toBe(false);
    expect(needsImageInputChoice(1, { supportsAttachments: false }, false)).toBe(true);
    expect(needsImageInputChoice(1, { supportsAttachments: false }, true)).toBe(false);
    expect(needsImageInputChoice(1, { supportsAttachments: true }, false)).toBe(false);
    expect(needsImageInputChoice(0, undefined, false)).toBe(false);
  });

  it('treats an unlisted model as unknown until the provider catalog is proven', () => {
    // Fresh reload: no status at all, then a catalog still in flight.
    expect(imageCapabilityIsUnproven(undefined, undefined)).toBe(true);
    expect(
      imageCapabilityIsUnproven(undefined, { models: [], modelCatalogAuthoritative: false }),
    ).toBe(true);
    expect(imageCapabilityIsUnproven(undefined, { models: [] })).toBe(true);
    // A catalog that loaded and simply does not contain this model is a verdict.
    expect(imageCapabilityIsUnproven(undefined, { models: ['other'] })).toBe(false);
    expect(
      imageCapabilityIsUnproven(undefined, { models: [], modelCatalogAuthoritative: true }),
    ).toBe(false);
    // Known metadata always decides for itself.
    expect(imageCapabilityIsUnproven({ supportsAttachments: false }, { models: [] })).toBe(false);
  });

  it('persists only the versioned explicit omit choice and fails closed otherwise', () => {
    const storage = memoryStorage();
    expect(readRememberedImageInputMode(storage)).toBe('reject');
    rememberImageInputMode(storage, 'omit');
    expect(readRememberedImageInputMode(storage)).toBe('omit');
    expect(storage.getItem(IMAGE_INPUT_FALLBACK_STORAGE_KEY)).toContain('"version":1');
    rememberImageInputMode(storage, 'reject');
    expect(readRememberedImageInputMode(storage)).toBe('reject');
    storage.setItem(IMAGE_INPUT_FALLBACK_STORAGE_KEY, '{broken');
    expect(readRememberedImageInputMode(storage)).toBe('reject');
  });

  it('stores image capability overrides per exact provider/model selection', () => {
    const storage = memoryStorage();
    expect(hasTrustedImageModel(storage, 'antigravity:gemini-3-1-pro')).toBe(false);
    rememberTrustedImageModel(storage, 'antigravity:gemini-3-1-pro');
    expect(hasTrustedImageModel(storage, 'antigravity:gemini-3-1-pro')).toBe(true);
    expect(hasTrustedImageModel(storage, 'antigravity:claude-sonnet')).toBe(false);
    expect(storage.getItem(IMAGE_INPUT_TRUST_STORAGE_KEY)).toContain('gemini-3-1-pro');
    forgetTrustedImageModel(storage, 'antigravity:gemini-3-1-pro');
    expect(hasTrustedImageModel(storage, 'antigravity:gemini-3-1-pro')).toBe(false);
  });
});
