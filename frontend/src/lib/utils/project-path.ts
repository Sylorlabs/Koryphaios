export function projectDisplayName(path: string | null | undefined): string {
  if (!path) return '';
  const parts = path.replace(/[/\\]+$/, '').split(/[/\\]/);
  return parts[parts.length - 1] || path;
}

/** One spelling for comparing two project paths.
 *
 *  Trims whitespace, drops trailing separators and lowercases Windows drive
 *  paths. Symlink aliases are resolved on the backend when a chat stores its
 *  working directory, so every consumer sees the same path. */
export function normalizeProjectPath(path: string | null | undefined): string {
  const trimmed = (path ?? '').trim();
  if (!trimmed) return '';
  const normalized =
    trimmed === '/' || /^[A-Za-z]:[\\/]?$/.test(trimmed) ? trimmed : trimmed.replace(/[/\\]+$/, '');
  return /^[A-Za-z]:/.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** True when both values name the same project folder. Empty paths never match. */
export function sameProjectPath(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  const normalized = normalizeProjectPath(left);
  return normalized !== '' && normalized === normalizeProjectPath(right);
}
