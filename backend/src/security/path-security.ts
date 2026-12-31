// Path traversal protection and safe path resolution
// Prevents directory traversal attacks via .. sequences, URL encoding, etc.

import { resolve, normalize, relative, isAbsolute, join, dirname, basename } from 'node:path';
import { realpathSync, lstatSync } from 'node:fs';
import { serverLog } from '../logger';
import { canonicalizeExistingAncestor, isCanonicallyContainedBy } from '../runtime/platform';

export interface PathValidationResult {
  allowed: boolean;
  resolvedPath?: string;
  reason?: string;
}

/** Canonicalize existing ancestors too, so a new file below a symlink cannot
 * escape its grant. Dangling links, permission errors and link loops fail closed. */
export function canonicalPathForAccess(path: string): string {
  let cursor = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      lstatSync(cursor);
      return resolve(realpathSync(cursor), ...missing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // An existing dangling symlink is not a missing path component.
      try {
        lstatSync(cursor);
        throw new Error('Cannot resolve symbolic link');
      } catch (linkError) {
        if ((linkError as NodeJS.ErrnoException).code !== 'ENOENT') throw linkError;
      }
      const parent = dirname(cursor);
      if (parent === cursor) throw error;
      missing.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Validate that a path is within allowed directories
 * Prevents path traversal attacks including:
 * - ../ sequences
 * - URL encoding: %2e%2e, %252e%252e
 * - Double slashes: //etc/passwd
 * - Null bytes (though Node/Bun should handle these)
 * - Symbolic link traversal
 *
 * @param requestedPath The path to validate (can be relative or absolute)
 * @param allowedRoots Array of allowed root directories
 * @param options Validation options
 */
export function validatePathAccess(
  requestedPath: string,
  allowedRoots: string[],
  options: {
    followSymlinks?: boolean;
    allowAbsolute?: boolean;
  } = {},
): PathValidationResult {
  const { followSymlinks = false, allowAbsolute = false } = options;

  // Check for null bytes (path truncation attempt)
  // Also check URL-encoded null bytes
  if (requestedPath.includes('\0') || requestedPath.toLowerCase().includes('%00')) {
    return { allowed: false, reason: 'Path contains null bytes' };
  }

  // URL decode the path to catch encoded traversal attempts
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(requestedPath);
  } catch (err: unknown) {
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'Invalid URL encoding in path',
    );
    return { allowed: false, reason: 'Invalid URL encoding in path' };
  }

  // Double-decode to catch double-encoding: %252e -> %2e -> .
  let doubleDecodedPath: string;
  try {
    doubleDecodedPath = decodeURIComponent(decodedPath);
  } catch (err: unknown) {
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'Double URL decode failed, using single-decoded path',
    );
    doubleDecodedPath = decodedPath;
  }

  // Use the most decoded version for validation
  const pathToValidate = doubleDecodedPath !== decodedPath ? doubleDecodedPath : decodedPath;

  // Check for traversal patterns in the original and decoded paths
  const traversalPatterns = [
    /\.\.\//, // ../
    /\.\.\\/, // ..\ (Windows)
    /\/\.\.\//, // /../
    /\\\.\.\\/, // \..\ (Windows)
    /^\.\./, // Starts with ..
    /\/\.\.\s*$/, // Ends with /..
    /\.\.\s*$/, // Ends with ..
  ];

  for (const pattern of traversalPatterns) {
    if (pattern.test(pathToValidate) || pattern.test(requestedPath)) {
      return { allowed: false, reason: 'Path traversal sequence detected' };
    }
  }

  // Normalize the path to resolve . and .. sequences safely
  // We use normalize first to clean up the path
  const normalizedPath = normalize(pathToValidate);

  // After normalization, check again for traversal (catches tricky cases).
  // Check both Unix (/) and Windows (\) separators.
  if (
    normalizedPath.startsWith('..') ||
    normalizedPath.includes('/../') ||
    normalizedPath.includes('\\..\\')
  ) {
    return { allowed: false, reason: 'Path resolves outside allowed directory' };
  }

  // Check for home directory expansion attempts
  if (normalizedPath.startsWith('~/') || normalizedPath === '~') {
    return { allowed: false, reason: 'Home directory expansion not allowed' };
  }

  // Resolve to absolute path
  // If path is relative, we need a base directory
  // For now, assume we validate against each allowed root
  for (const root of allowedRoots) {
    const resolvedPath = resolve(root, normalizedPath);

    // Ensure resolved path is within the root. Canonical containment: the
    // root and the resolved path can carry different spellings of the same
    // directory (Windows 8.3 tmpdirs, macOS /var) and a literal relative()
    // would read that spelling difference as an escape.
    if (!isCanonicallyContainedBy(root, resolvedPath)) {
      continue; // Try next root
    }

    // Check existing ancestors even when the requested file does not exist.
    if (followSymlinks) {
      try {
        const canonicalRoot = canonicalizeExistingAncestor(root);
        // The candidate is resolved against the literal root spelling, so an 8.3-vs-long spelling difference on the root prefix must not read as an escape: canonicalize the candidate through its existing ancestors the same way.
        // Filesystem callers use literal names, not URL-decoded names. Check
        // both so an encoded-looking symlink cannot hide behind a safe alias.
        for (const candidate of [resolvedPath, resolve(root, requestedPath)]) {
          const realCandidate = canonicalizeExistingAncestor(canonicalPathForAccess(candidate));
          if (
            !isCanonicallyContainedBy(canonicalRoot, realCandidate) &&
            realCandidate !== canonicalRoot
          ) {
            return { allowed: false, reason: 'Symbolic link traversal detected' };
          }
        }
      } catch (err: unknown) {
        // If we can't resolve the symlink, deny access
        serverLog.debug(
          { err: err instanceof Error ? err.message : String(err) },
          'Cannot verify symlink safety, denying access',
        );
        return { allowed: false, reason: 'Cannot verify symlink safety' };
      }
    }

    // Path is within this root
    return { allowed: true, resolvedPath };
  }

  // Path not within any allowed root
  return {
    allowed: false,
    reason: allowAbsolute
      ? 'Absolute path not in allowed directories'
      : 'Path resolves outside allowed directory',
  };
}

/**
 * Sanitize a path component (filename) to prevent traversal
 * Useful for user-provided filenames
 */
export function sanitizePathComponent(filename: string): string {
  // Remove null bytes
  let sanitized = filename.replace(/\0/g, '');

  // Remove path separators
  sanitized = sanitized.replace(/[/\\]/g, '');

  // Remove traversal sequences
  sanitized = sanitized.replace(/\.\./g, '');

  // Remove leading dots (hidden files)
  sanitized = sanitized.replace(/^\.+/, '');

  // Trim whitespace
  sanitized = sanitized.trim();

  // Prevent empty filenames
  if (!sanitized) {
    sanitized = 'unnamed';
  }

  return sanitized;
}

/**
 * Validate API path parameters for session IDs and other IDs
 * Prevents injection in URL paths
 */
export function validatePathParameter(
  param: string,
  options: {
    maxLength?: number;
    allowedChars?: RegExp;
  } = {},
): { valid: boolean; reason?: string } {
  const { maxLength = 256, allowedChars = /^[a-zA-Z0-9_-]+$/ } = options;

  if (!param || typeof param !== 'string') {
    return { valid: false, reason: 'Parameter is required' };
  }

  if (param.length > maxLength) {
    return { valid: false, reason: `Parameter exceeds maximum length of ${maxLength}` };
  }

  if (!allowedChars.test(param)) {
    return { valid: false, reason: 'Parameter contains invalid characters' };
  }

  // Check for encoded traversal attempts
  const decoded = decodeURIComponent(param);
  if (decoded.includes('..') || decoded.includes('/') || decoded.includes('\\')) {
    return { valid: false, reason: 'Parameter contains path traversal sequence' };
  }

  return { valid: true };
}

/**
 * Middleware-compatible path validation for server.ts
 * Returns a Response if validation fails, null if successful
 */
export function validateApiPath(
  pathname: string,
  options: {
    allowedPrefixes?: string[];
    requireSessionId?: boolean;
  } = {},
): Response | null {
  const { allowedPrefixes = ['/api/'], requireSessionId = false } = options;

  // Check that path starts with allowed prefix
  const hasAllowedPrefix = allowedPrefixes.some((prefix) => pathname.startsWith(prefix));
  if (!hasAllowedPrefix) {
    return new Response('Invalid path prefix', { status: 400 });
  }

  // URL decode to catch encoded attacks
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch (err: unknown) {
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'Invalid URL encoding in API path',
    );
    return new Response('Invalid URL encoding', { status: 400 });
  }

  // Double decode
  let doubleDecoded: string;
  try {
    doubleDecoded = decodeURIComponent(decoded);
  } catch (err: unknown) {
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'Double URL decode failed in API path, using single-decoded path',
    );
    doubleDecoded = decoded;
  }

  // Check for traversal in all versions of the path
  const pathsToCheck = [pathname, decoded, doubleDecoded];

  for (const path of pathsToCheck) {
    // Check for null bytes (both raw and encoded)
    if (path.includes('\0') || path.toLowerCase().includes('%00')) {
      return new Response('Invalid characters in path', { status: 400 });
    }

    // Check for traversal patterns and home expansion
    if (path.includes('..') || path.startsWith('~/') || path.startsWith('~')) {
      return new Response('Path traversal detected', { status: 403 });
    }

    // Check for double slashes that might bypass checks
    if (path.includes('//')) {
      return new Response('Invalid path format', { status: 400 });
    }
  }

  // If session ID is required, validate it
  if (requireSessionId) {
    const sessionIdMatch = decoded.match(/\/api\/sessions\/([^\/]+)/);
    if (sessionIdMatch) {
      const sessionId = sessionIdMatch[1];
      const validation = validatePathParameter(sessionId);
      if (!validation.valid) {
        return new Response(`Invalid session ID: ${validation.reason}`, { status: 400 });
      }
    }
  }

  return null;
}

/**
 * Safe path join that prevents traversal
 * Always resolves within the base directory
 */
export function safePathJoin(
  baseDir: string,
  ...pathSegments: string[]
): { safe: boolean; fullPath?: string; reason?: string } {
  // Normalize base directory
  const normalizedBase = normalize(resolve(baseDir));

  // Join and normalize the full path
  const joinedPath = join(normalizedBase, ...pathSegments);
  const normalizedPath = normalize(joinedPath);

  // Ensure the resolved path is within base directory
  const relativePath = relative(normalizedBase, normalizedPath);

  if (relativePath.startsWith('..') || isAbsolute(relativePath)) {
    return { safe: false, reason: 'Path escapes base directory' };
  }

  // Additional check: verify no traversal in segments
  for (const segment of pathSegments) {
    if (segment.includes('..') || segment.includes('/') || segment.includes('\\')) {
      return { safe: false, reason: 'Path segment contains traversal' };
    }
  }

  return { safe: true, fullPath: normalizedPath };
}
