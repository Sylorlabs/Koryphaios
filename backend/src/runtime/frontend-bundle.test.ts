import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  evaluateFrontendBundleCompatibility,
  INCOMPATIBLE_FRONTEND_MESSAGE,
  incompatibleFrontendHtml,
  readFrontendBundleManifest,
} from './frontend-bundle';

const dirs: string[] = [];
function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kory-frontend-bundle-'));
  dirs.push(dir);
  return dir;
}
function manifest(dir: string, bundleHash: string): void {
  writeFileSync(
    join(dir, 'kory-bundle.json'),
    JSON.stringify({
      schemaVersion: 1,
      kind: 'koryphaios-frontend-bundle',
      version: '0.5.0',
      bundleHash,
    }),
  );
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('frontend bundle compatibility', () => {
  test('allows an unpinned development pair', () => {
    const dir = fixture();
    expect(evaluateFrontendBundleCompatibility(dir, null)).toEqual({
      compatible: true,
      mode: 'unpinned',
    });
    manifest(dir, 'dev');
    expect(evaluateFrontendBundleCompatibility(dir, 'dev')).toEqual({
      compatible: true,
      mode: 'unpinned',
    });
  });

  test('accepts only the exact pinned pair', () => {
    const dir = fixture();
    manifest(dir, 'abc123');
    expect(evaluateFrontendBundleCompatibility(dir, 'abc123')).toEqual({
      compatible: true,
      mode: 'matched',
    });
  });

  test('fails closed when a pinned backend has no frontend manifest', () => {
    const result = evaluateFrontendBundleCompatibility(fixture(), 'abc123');
    expect(result.compatible).toBe(false);
    if (!result.compatible) expect(result.reason).toBe('missing-manifest');
  });

  test('fails closed when either side is unpinned or hashes differ', () => {
    const dir = fixture();
    manifest(dir, 'abc123');
    for (const backendHash of [null, 'dev', 'def456']) {
      const result = evaluateFrontendBundleCompatibility(dir, backendHash);
      expect(result.compatible).toBe(false);
    }
    writeFileSync(
      join(dir, 'kory-bundle.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'koryphaios-frontend-bundle',
        version: '0.5.0',
        bundleHash: 'dev',
      }),
    );
    const result = evaluateFrontendBundleCompatibility(dir, 'abc123');
    expect(result.compatible).toBe(false);
    if (!result.compatible) expect(result.reason).toBe('unpinned-frontend');
  });

  test('a malformed manifest is a broken payload, never a dev fallback', () => {
    const dir = fixture();
    writeFileSync(join(dir, 'kory-bundle.json'), '{not json');
    expect(readFrontendBundleManifest(dir).status).toBe('invalid');
    const result = evaluateFrontendBundleCompatibility(dir, null);
    expect(result.compatible).toBe(false);
    if (!result.compatible) expect(result.reason).toBe('invalid-manifest');
  });

  test('the fail-closed page carries the exact user-facing contract', () => {
    const html = incompatibleFrontendHtml();
    expect(html).toContain('Koryphaios needs its backend');
    expect(html).toContain(INCOMPATIBLE_FRONTEND_MESSAGE);
    expect(html).toContain('Frontend and backend are incompatible. Restart Koryphaios.');
    expect(html).not.toContain('<script');
  });
});
