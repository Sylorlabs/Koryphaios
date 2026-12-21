/**
 * File-backed project documents: identity, body access, and derived content
 * fields.
 *
 * A `project-document:` note's body lives in its source file on disk; the DB
 * keeps only an empty `content` column plus derived metadata (`content_hash`,
 * `content_bytes`, `aliases`, `has_refs`) so no SQL path ever needs the text.
 * Rows whose source is missing keep their last body in `content` so
 * restore-from-trash can recreate the file.
 *
 * DB-native vault notes follow the same rule with a stable nanoid id: their
 * body lives in `<project>/notes/<folder>/<Title>.md` (or .html), recorded
 * in the `source_path` column, while the DB keeps metadata plus derived
 * fields. The vault folder is part of the project the user can browse,
 * search, diff, and commit like any other document.
 *
 * This module is a leaf: it must never import `notes-service` so every notes
 * subsystem (service, context, semantic index, properties, vault, compaction)
 * can share it without an import cycle.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { serverLog } from '../logger';
import { isContainedBy } from '../runtime/platform';
import { resolveProjectIdentity } from '../runtime/request-project';

export const PROJECT_DOCUMENT_PREFIX = 'project-document:';
export const DOCUMENT_EXTENSIONS = new Set(['.md', '.markdown', '.html', '.htm']);

/** Generated/vendor checkout directories that are never document sources. */
export const IGNORED_DOCUMENT_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'target',
  '.svelte-kit',
  '.next',
  'coverage',
  '.cache',
  '.turbo',
  '.vite',
  '.yarn',
  '.pnpm-store',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.gradle',
  'vendor',
  'out',
  // Koryphaios internal directories — contain thousands of plugin/skill .md
  // files that are not user notes and must not be synced into the notes graph.
  // Syncing them caused the backend to crash (Bun VM trap from 3000+ synchronous
  // SQLite writes blocking the event loop).
  '.koryphaios',
  '.claude',
  '.devin',
  '.trees',
  '.agents',
  // Git worktree checkouts mirror every document a second (or nth) time —
  // 179 worktrees produced ~48k pure-duplicate catalog rows.
  '.worktrees',
]);

/** A single path segment that disqualifies a file as a document source: any
 * hidden (dot-prefixed) entry plus the generated/vendor names above. */
export function isIgnoredDocumentPathSegment(segment: string): boolean {
  return segment.startsWith('.') || IGNORED_DOCUMENT_DIRS.has(segment);
}

/** Whether any segment of a relative document path — directories and the
 * basename alike — is hidden or a generated/vendor directory name. */
export function isIgnoredDocumentPath(sourcePath: string): boolean {
  return sourcePath.split(/[\\/]/).some(isIgnoredDocumentPathSegment);
}

export function projectDocumentId(projectRoot: string, sourcePath: string): string {
  return (
    PROJECT_DOCUMENT_PREFIX +
    Buffer.from(JSON.stringify([resolveProjectIdentity(projectRoot), sourcePath])).toString(
      'base64url',
    )
  );
}

// Every project-document row decodes to the same few roots, and resolving each
// one is a realpath syscall: listing a 45,000-note vault made 45,000 of them on
// the event loop. A short lifetime keeps a re-pointed symlink from being trusted.
const ROOT_IDENTITY_TTL_MS = 2_000;
const rootIdentities = new Map<string, { value: string; expiresAt: number }>();

function cachedRootIdentity(projectRoot: string): string {
  const now = Date.now();
  const hit = rootIdentities.get(projectRoot);
  if (hit && hit.expiresAt > now) return hit.value;
  const value = resolveProjectIdentity(projectRoot);
  if (rootIdentities.size >= 256) rootIdentities.clear();
  rootIdentities.set(projectRoot, { value, expiresAt: now + ROOT_IDENTITY_TTL_MS });
  return value;
}

export function projectDocumentIdentity(
  id: string,
): { projectRoot: string; sourcePath: string } | undefined {
  if (!id.startsWith(PROJECT_DOCUMENT_PREFIX)) return undefined;
  try {
    const [projectRoot, path] = JSON.parse(
      Buffer.from(id.slice(PROJECT_DOCUMENT_PREFIX.length), 'base64url').toString('utf8'),
    ) as [string, string];
    if (!path || path.startsWith('/') || path.split(/[\\/]/).includes('..')) return undefined;
    if (!projectRoot) return undefined;
    return { projectRoot: cachedRootIdentity(projectRoot), sourcePath: path };
  } catch (err: unknown) {
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'project document identity decode failed — returning undefined',
    );
    return undefined;
  }
}

/** Folder (directly under the project root) holding the file-backed bodies
 * of DB-native vault notes. Project documents elsewhere in the tree keep
 * their own paths; the sync scanner skips files recorded in `source_path`
 * so a vault file never duplicates as a project document. */
export const VAULT_NOTES_DIR = 'notes';

/** Whether a project-relative path is a vault-note file path. */
export function isVaultNoteSourcePath(sourcePath: string): boolean {
  if (!sourcePath || sourcePath.startsWith('/') || sourcePath.includes('\\')) return false;
  const parts = sourcePath.split('/');
  if (parts[0] !== VAULT_NOTES_DIR || parts.some((part) => !part || part === '..')) return false;
  return DOCUMENT_EXTENSIONS.has(extname(sourcePath).toLowerCase());
}

function sanitizeVaultSegment(segment: string, fallback: string): string {
  const cleaned = segment
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '-')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback;
}

function capFilenameStem(stem: string, maxBytes = 180): string {
  let out = '';
  let bytes = 0;
  for (const ch of stem) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > maxBytes) break;
    out += ch;
    bytes += size;
  }
  return out.trim() || 'Untitled';
}

/** Display filename for a vault note body file. */
export function vaultNoteFileName(title: string, format: string): string {
  const stem = capFilenameStem(sanitizeVaultSegment(title, 'Untitled'));
  return `${stem}${format === 'html' ? '.html' : '.md'}`;
}

/** Project-relative path a vault note's body occupies for a folder/title.
 * Not unique by itself — duplicate titles suffix via
 * `withVaultCollisionSuffix` at allocation time. */
export function vaultNoteSourcePath(folderPath: string, title: string, format: string): string {
  const folders = folderPath
    .split(/[\\/]/)
    .filter((part) => part && part !== '.')
    .map((part) => sanitizeVaultSegment(part, 'Folder'));
  return [VAULT_NOTES_DIR, ...folders, vaultNoteFileName(title, format)].join('/');
}

/** The n-th collision variant of a vault source path, e.g. `Title (2).md`. */
export function withVaultCollisionSuffix(sourcePath: string, n: number): string {
  const extension = extname(sourcePath);
  return `${sourcePath.slice(0, sourcePath.length - extension.length)} (${n})${extension}`;
}

/** Absolute path of a vault note's body file, or undefined when the row has
 * no (valid) vault source path or no resolvable project root. */
export function resolveVaultNotePath(
  row: { sourcePath?: string | null; projectRoot?: string | null },
  projectRoot?: string,
): string | undefined {
  if (!row.sourcePath || !isVaultNoteSourcePath(row.sourcePath)) return undefined;
  const root = projectRoot ?? (row.projectRoot ? cachedRootIdentity(row.projectRoot) : undefined);
  if (!root) return undefined;
  const absolute = resolve(root, row.sourcePath);
  return isContainedBy(root, absolute) ? absolute : undefined;
}

export interface NoteSourceRow {
  id: string;
  content?: string | null;
  sourcePath?: string | null;
  projectRoot?: string | null;
}

/** The one source-file resolution shared by project documents and
 * file-backed vault notes: project-document identity first, then the
 * recorded vault `source_path`. */
export function resolveNoteSourceFile(
  row: NoteSourceRow,
  projectRoot?: string,
): string | undefined {
  return resolveProjectDocument(row.id) ?? resolveVaultNotePath(row, projectRoot);
}

/** Absolute path of a project document's source file, or undefined for
 * DB-native notes and unsafe/escaped identities. */
export function resolveProjectDocument(id: string): string | undefined {
  const identity = projectDocumentIdentity(id);
  if (!identity) return undefined;
  const absolute = resolve(identity.projectRoot, identity.sourcePath);
  const root = identity.projectRoot;
  if (!isContainedBy(root, absolute)) return undefined;
  return absolute;
}

export interface ParsedFrontmatter {
  aliases: string[];
  tags: string[];
  body: string;
}

/** Parse a leading YAML frontmatter block for `aliases` and `tags` (the two
 *  Obsidian properties that affect linking/search). Supports inline
 *  `[a, b]` lists and block `- a` lists. Content without frontmatter is
 *  returned unchanged with empty aliases/tags. */
export function parseFrontmatter(content: string): ParsedFrontmatter {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content);
  if (!m) return { aliases: [], tags: [], body: content };
  const lines = m[1].split(/\r?\n/);
  const body = content.slice(m[0].length);
  const unquote = (s: string) => s.trim().replace(/^["']|["']$/g, '');

  const readList = (key: string): string[] => {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const head = new RegExp(`^${key}\\s*:(.*)$`, 'i').exec(line);
      if (!head) continue;
      const rest = head[1].trim();
      // inline list: key: [a, b]
      const inline = /^\[(.*)\]$/.exec(rest);
      if (inline) return inline[1].split(',').map(unquote).filter(Boolean);
      // scalar: key: value
      if (rest) return [unquote(rest)];
      // block list: subsequent indented "- item" lines
      const items: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const item = /^\s+-\s+(.+)$/.exec(lines[j]);
        if (!item) break;
        const v = unquote(item[1]);
        if (v) items.push(v);
      }
      return items;
    }
    return [];
  };

  return { aliases: readList('aliases'), tags: readList('tags'), body };
}

export interface NoteContentFields {
  /** sha256 hex of the indexed body — change detection never re-reads the row. */
  contentHash: string;
  contentBytes: number;
  /** JSON array of frontmatter aliases, precomputed so SQL never parses text. */
  aliases: string;
  /** 1 when the body can contain document references ([[, .md, .htm). */
  hasRefs: number;
}

/** The one derivation run at every write/sync/index point. */
export function noteContentFields(text: string): NoteContentFields {
  return {
    contentHash: createHash('sha256').update(text, 'utf8').digest('hex'),
    contentBytes: Buffer.byteLength(text, 'utf8'),
    aliases: JSON.stringify(parseFrontmatter(text).aliases),
    hasRefs: text.includes('[[') || text.includes('.md') || text.includes('.htm') ? 1 : 0,
  };
}

/** The single body accessor. For a file-backed note (project document or
 * vault note) whose source file exists the disk text wins (it is
 * authoritative); anything else returns the stored `content`, which
 * retains the last body for missing-source and not-yet-backfilled notes.
 * Callers passing partial rows must include `sourcePath`/`projectRoot`
 * for vault notes to resolve. */
export function readNoteBody(row: NoteSourceRow): string {
  const source = resolveNoteSourceFile(row);
  if (source && existsSync(source)) {
    try {
      return readFileSync(source, 'utf8');
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err), noteId: row.id },
        'project document body read failed — falling back to stored content',
      );
    }
  }
  return row.content ?? '';
}

/** What the `content` column should hold for a body we already have in hand:
 * nothing when the source file backs it, the body otherwise. Pass the
 * resolved source file explicitly for vault notes (their path is not in
 * the id); project documents resolve from the id as before. */
export function storedNoteContent(
  noteId: string,
  body: string,
  sourceFile?: string | undefined,
): string {
  const source = sourceFile ?? resolveProjectDocument(noteId);
  return source && existsSync(source) ? '' : body;
}

/** Whether `text` is the body the DB last indexed. `content_hash` is the
 * authoritative comparison once set; rows still awaiting the backfill
 * compaction (hash unset) compare against the stored `content`, which was
 * authoritative before file-backed documents were introduced. */
export function noteContentMatches(
  row: { id: string; content: string | null | undefined; contentHash?: string | null },
  text: string,
): boolean {
  if (row.contentHash) {
    return createHash('sha256').update(text, 'utf8').digest('hex') === row.contentHash;
  }
  return (row.content ?? '') === text;
}

export function parseStoredAliases(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}
