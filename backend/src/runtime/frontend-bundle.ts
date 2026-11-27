/**
 * Packaged-frontend payload identity.
 *
 * The frontend embeds its compatibility hash in minified JavaScript, but a
 * runtime must not have to execute application code to decide whether that
 * code is allowed to run. Packaged builds therefore also ship a tiny
 * machine-readable manifest. This module is the backend-side validator for
 * that contract: once either side carries a production hash, both sides must
 * carry the same production hash. There is no silent fallback to an unpinned
 * or stale frontend.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { resolveBundleHash } from '../config/compat';

export const FRONTEND_BUNDLE_MANIFEST = 'kory-bundle.json';

export interface FrontendBundleManifest {
  schemaVersion: 1;
  kind: 'koryphaios-frontend-bundle';
  version: string;
  bundleHash: string;
}

export type FrontendManifestReadResult =
  | { status: 'missing' }
  | { status: 'invalid'; detail: string }
  | { status: 'ok'; manifest: FrontendBundleManifest };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readFrontendBundleManifest(frontendDir: string): FrontendManifestReadResult {
  const path = join(frontendDir, FRONTEND_BUNDLE_MANIFEST);
  if (!existsSync(path)) return { status: 'missing' };
  try {
    if (!statSync(path).isFile()) {
      return { status: 'invalid', detail: 'frontend bundle manifest is not a regular file' };
    }
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(parsed)) {
      return { status: 'invalid', detail: 'frontend bundle manifest is not a JSON object' };
    }
    if (parsed.schemaVersion !== 1 || parsed.kind !== 'koryphaios-frontend-bundle') {
      return { status: 'invalid', detail: 'frontend bundle manifest has an unsupported schema' };
    }
    if (typeof parsed.version !== 'string' || parsed.version.trim().length === 0) {
      return { status: 'invalid', detail: 'frontend bundle manifest is missing its version' };
    }
    if (typeof parsed.bundleHash !== 'string' || parsed.bundleHash.trim().length === 0) {
      return { status: 'invalid', detail: 'frontend bundle manifest is missing its bundle hash' };
    }
    return {
      status: 'ok',
      manifest: {
        schemaVersion: 1,
        kind: 'koryphaios-frontend-bundle',
        version: parsed.version.trim(),
        bundleHash: parsed.bundleHash.trim(),
      },
    };
  } catch (error) {
    return {
      status: 'invalid',
      detail: `frontend bundle manifest cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function realHash(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim() !== 'dev';
}

export type FrontendBundleCompatibility =
  | { compatible: true; mode: 'unpinned' | 'matched' }
  | {
      compatible: false;
      reason:
        | 'invalid-manifest'
        | 'missing-manifest'
        | 'unpinned-backend'
        | 'unpinned-frontend'
        | 'hash-mismatch';
      detail: string;
    };

/**
 * Evaluate the strong-coupling rule for a frontend tree.
 *
 * - Both sides unpinned (`dev`/absent): allowed, because development builds
 *   intentionally change independently.
 * - Either side pinned: the other side must also be pinned to the same hash.
 * - A malformed manifest is never a development fallback; it is a broken
 *   payload.
 */
export function evaluateFrontendBundleCompatibility(
  frontendDir: string,
  backendBundleHash: string | null = resolveBundleHash(),
): FrontendBundleCompatibility {
  const backendHash = backendBundleHash?.trim() || null;
  const backendPinned = realHash(backendHash);
  const manifestResult = readFrontendBundleManifest(frontendDir);

  if (manifestResult.status === 'invalid') {
    return {
      compatible: false,
      reason: 'invalid-manifest',
      detail: manifestResult.detail,
    };
  }
  if (manifestResult.status === 'missing') {
    if (backendPinned) {
      return {
        compatible: false,
        reason: 'missing-manifest',
        detail: 'pinned backend is paired with a frontend that has no bundle manifest',
      };
    }
    return { compatible: true, mode: 'unpinned' };
  }

  const frontendHash = manifestResult.manifest.bundleHash;
  const frontendPinned = realHash(frontendHash);
  if (!backendPinned && !frontendPinned) {
    return { compatible: true, mode: 'unpinned' };
  }
  if (!backendPinned) {
    return {
      compatible: false,
      reason: 'unpinned-backend',
      detail: 'production frontend is paired with an unpinned backend',
    };
  }
  if (!frontendPinned) {
    return {
      compatible: false,
      reason: 'unpinned-frontend',
      detail: 'pinned backend is paired with an unpinned frontend',
    };
  }
  if (backendHash !== frontendHash) {
    return {
      compatible: false,
      reason: 'hash-mismatch',
      detail: `backend bundle hash ${backendHash} does not match frontend bundle hash ${frontendHash}`,
    };
  }
  return { compatible: true, mode: 'matched' };
}

export const INCOMPATIBLE_FRONTEND_MESSAGE =
  'Frontend and backend are incompatible. Restart Koryphaios.';

export function incompatibleFrontendHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Koryphaios needs its backend</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #111; color: #eee; font-family: system-ui, sans-serif; }
    main { max-width: 34rem; padding: 2rem; text-align: center; }
    h1 { font-size: 1.35rem; margin: 0 0 0.75rem; }
    p { color: #bbb; line-height: 1.5; }
  </style>
</head>
<body><main><h1>Koryphaios needs its backend</h1><p>${INCOMPATIBLE_FRONTEND_MESSAGE}</p></main></body>
</html>`;
}
