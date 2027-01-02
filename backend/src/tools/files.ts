// File tools — read, write, edit, list, grep, glob.
// Ported from OpenCode's tools/file.go, view.go, write.go, edit.go, grep.go, glob.go, ls.go.

import {
  existsSync,
  statSync,
  readdirSync,
  mkdirSync,
  unlinkSync,
  renameSync,
  copyFileSync,
  readFileSync,
} from 'node:fs';
import type { Dirent } from 'node:fs';
import { join, relative, dirname, basename, resolve, isAbsolute, sep } from 'node:path';
import type { Tool, ToolContext, ToolCallInput, ToolCallOutput } from './registry';
import { mutateFileConfined } from '../security/confined-file-mutation';
import { serverLog } from '../logger';
import { crossAgentEvidenceCache } from '../cache/evidence-cache';
import { gitBlobMatchesContent, tryResolveGitBlobEvidenceIdentity } from '../cache/git-evidence';
import { validateFileToolPath } from './external-paths';

/** All mandatory-root writes (including parent creation) happen in the child,
 * never in the backend between path validation and the eventual write. */
async function writeFileContent(
  ctx: ToolContext,
  path: string,
  content: string,
  createParents = false,
): Promise<void> {
  if (ctx.requiredWorkspaceRoot) {
    await mutateFileConfined(
      ctx.requiredWorkspaceRoot,
      { operation: 'write', path, content, createParents },
      ctx.signal,
    );
  } else {
    await Bun.write(path, content);
  }
}

/**
 * Stream file content to the UI in chunks with a capped "typing" animation (Cursor-style live
 * preview). Emits at most MAX_FRAMES WS events per file; large files use bigger chunks and
 * skip per-chunk delay. For edits, the original text is sent once on the first delta.
 */
async function streamFileToUI(
  emit: NonNullable<ToolContext['emitFileEdit']>,
  path: string,
  content: string,
  operation: 'create' | 'edit',
  oldStr?: string,
): Promise<void> {
  const MAX_FRAMES = 40;
  const TARGET_CHUNK = 768;
  const chunkSize = Math.max(TARGET_CHUNK, Math.ceil(content.length / MAX_FRAMES));
  const totalFrames = Math.max(1, Math.ceil(content.length / chunkSize));
  const delayMs = content.length > 8_000 ? 0 : Math.min(14, Math.floor(2500 / totalFrames));
  let sent = 0;
  let first = true;
  while (sent < content.length) {
    const piece = content.slice(sent, sent + chunkSize);
    sent += piece.length;
    emit({
      path,
      delta: piece,
      totalLength: sent,
      operation,
      ...(first && operation === 'edit' && oldStr !== undefined ? { oldStr } : {}),
    });
    first = false;
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  }
}

// ─── Read File ──────────────────────────────────────────────────────────────

export class ReadFileTool implements Tool {
  readonly name = 'read_file';
  readonly description = `Read the contents of a file. Returns the file content with line numbers. Use this to examine source code, configuration files, or any text file.`;

  readonly inputSchema = {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute or relative path to the file.' },
      startLine: { type: 'number', description: 'Start line number (1-indexed). Optional.' },
      endLine: { type: 'number', description: 'End line number (1-indexed, inclusive). Optional.' },
      start_line: { type: 'number', description: 'Alias for startLine (1-indexed). Optional.' },
      end_line: {
        type: 'number',
        description: 'Alias for endLine (1-indexed, inclusive). Optional.',
      },
    },
    required: ['path'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const {
      path: filePath,
      startLine: rawStartLine,
      endLine: rawEndLine,
      start_line,
      end_line,
    } = call.input as {
      path: string;
      startLine?: number;
      endLine?: number;
      start_line?: number;
      end_line?: number;
    };
    const startLine = rawStartLine ?? start_line;
    const endLine = rawEndLine ?? end_line;

    const absPath = isAbsolute(filePath) ? filePath : join(ctx.workingDirectory, filePath);
    const access = validateFileToolPath(ctx, call, absPath);

    if (!access.allowed) {
      return {
        callId: call.id,
        name: this.name,
        output: `Error: Access denied. ${access.reason}`,
        isError: true,
        durationMs: 0,
      };
    }

    if (!existsSync(absPath)) {
      return {
        callId: call.id,
        name: this.name,
        output: `File not found: ${absPath}`,
        isError: true,
        durationMs: 0,
      };
    }

    try {
      const blobIdentity = await tryResolveGitBlobEvidenceIdentity(ctx.workingDirectory, absPath);
      let bytes = blobIdentity
        ? await crossAgentEvidenceCache.getOrLoad(
            {
              scope: blobIdentity.scope,
              operation: 'read_file',
              revision: `${blobIdentity.algorithm}:${blobIdentity.oid}`,
            },
            async () => new Uint8Array(await Bun.file(absPath).arrayBuffer()),
            { validate: (value) => gitBlobMatchesContent(value, blobIdentity) },
          )
        : new Uint8Array(await Bun.file(absPath).arrayBuffer());
      if (blobIdentity) {
        const currentIdentity = await tryResolveGitBlobEvidenceIdentity(
          ctx.workingDirectory,
          absPath,
        );
        if (!currentIdentity || currentIdentity.oid !== blobIdentity.oid)
          bytes = new Uint8Array(await Bun.file(absPath).arrayBuffer());
      }
      const content = Buffer.from(bytes).toString('utf8');
      let lines = content.split('\n');

      if (startLine !== undefined || endLine !== undefined) {
        const start = (startLine ?? 1) - 1;
        const end = endLine ?? lines.length;
        lines = lines.slice(start, end);
        const numbered = lines.map((l, i) => `${start + i + 1}. ${l}`).join('\n');
        return {
          callId: call.id,
          name: this.name,
          output: numbered,
          isError: false,
          durationMs: 0,
        };
      }

      const numbered = lines.map((l, i) => `${i + 1}. ${l}`).join('\n');
      return { callId: call.id, name: this.name, output: numbered, isError: false, durationMs: 0 };
    } catch (err: unknown) {
      return {
        callId: call.id,
        name: this.name,
        output: `Error reading file: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
        durationMs: 0,
      };
    }
  }
}

// ─── Write File ─────────────────────────────────────────────────────────────

export class WriteFileTool implements Tool {
  readonly name = 'write_file';
  readonly description = `Create a new file or overwrite an existing file with the provided content. Creates parent directories if they don't exist.`;

  readonly inputSchema = {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path to the file to write.' },
      content: { type: 'string', description: 'The full content to write to the file.' },
    },
    required: ['path', 'content'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const { path: filePath, content } = call.input as { path: string; content: string };
    const absPath = isAbsolute(filePath) ? filePath : join(ctx.workingDirectory, filePath);
    const access = validateFileToolPath(ctx, call, absPath);

    if (!access.allowed) {
      return {
        callId: call.id,
        name: this.name,
        output: `Error: Access denied. ${access.reason}`,
        isError: true,
        durationMs: 0,
      };
    }

    try {
      ctx.signal?.throwIfAborted();
      if (!ctx.requiredWorkspaceRoot) mkdirSync(dirname(absPath), { recursive: true });

      // Stream content to UI in chunks for Cursor-style live preview.
      if (ctx.emitFileEdit) {
        await streamFileToUI(ctx.emitFileEdit, absPath, content, 'create');
      }

      // The preview must never be followed by a real write after Stop.
      ctx.signal?.throwIfAborted();
      await writeFileContent(ctx, absPath, content, true);
      const lines = content.split('\n').length;

      if (ctx.emitFileComplete) {
        ctx.emitFileComplete({ path: absPath, totalLines: lines, operation: 'create' });
      }

      if (ctx.recordChange) {
        ctx.recordChange({
          path: absPath,
          linesAdded: lines,
          linesDeleted: 0,
          operation: 'create',
        });
      }

      return {
        callId: call.id,
        name: this.name,
        output: `Wrote ${lines} lines to ${absPath}`,
        isError: false,
        durationMs: 0,
      };
    } catch (err: unknown) {
      return {
        callId: call.id,
        name: this.name,
        output: `Error writing file: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
        durationMs: 0,
      };
    }
  }
}

// ─── Edit File (string replacement) ─────────────────────────────────────────

export class EditFileTool implements Tool {
  readonly name = 'edit_file';
  readonly description = `Edit an existing file by replacing a specific string with new content. The old_str must match exactly one location in the file. Include enough context to make the match unique.`;

  readonly inputSchema = {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path to the file to edit.' },
      old_str: { type: 'string', description: 'The exact string to find and replace.' },
      new_str: { type: 'string', description: 'The replacement string.' },
      old_string: { type: 'string', description: 'Alias for old_str.' },
      new_string: { type: 'string', description: 'Alias for new_str.' },
    },
    required: ['path'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const rawInput = call.input as {
      path: string;
      old_str?: string;
      new_str?: string;
      old_string?: string;
      new_string?: string;
    };
    const filePath = rawInput.path;
    const old_str = rawInput.old_str ?? rawInput.old_string;
    const new_str = rawInput.new_str ?? rawInput.new_string;
    if (typeof old_str !== 'string' || typeof new_str !== 'string') {
      return {
        callId: call.id,
        name: this.name,
        output: 'Error: old_str and new_str are required.',
        isError: true,
        durationMs: 0,
      };
    }
    const absPath = isAbsolute(filePath) ? filePath : join(ctx.workingDirectory, filePath);
    const access = validateFileToolPath(ctx, call, absPath);

    if (!access.allowed) {
      return {
        callId: call.id,
        name: this.name,
        output: `Error: Access denied. ${access.reason}`,
        isError: true,
        durationMs: 0,
      };
    }

    if (!existsSync(absPath)) {
      return {
        callId: call.id,
        name: this.name,
        output: `File not found: ${absPath}`,
        isError: true,
        durationMs: 0,
      };
    }

    try {
      const content = await Bun.file(absPath).text();
      const occurrences = content.split(old_str).length - 1;

      if (occurrences === 0) {
        return {
          callId: call.id,
          name: this.name,
          output: `old_str not found in ${absPath}`,
          isError: true,
          durationMs: 0,
        };
      }
      if (occurrences > 1) {
        return {
          callId: call.id,
          name: this.name,
          output: `old_str found ${occurrences} times in ${absPath}. Must be unique. Add more context.`,
          isError: true,
          durationMs: 0,
        };
      }

      // A function replacer keeps `$&`, `$1`, `$'` and friends literal in the
      // replacement; String.replace would otherwise expand them.
      const newContent = content.replace(old_str, () => new_str);

      // Stream the replacement region to UI, carrying the old text so the UI can show a diff.
      if (ctx.emitFileEdit && new_str.length > 0) {
        await streamFileToUI(ctx.emitFileEdit, absPath, new_str, 'edit', old_str);
      }

      ctx.signal?.throwIfAborted();
      await writeFileContent(ctx, absPath, newContent);

      if (ctx.emitFileComplete) {
        ctx.emitFileComplete({
          path: absPath,
          totalLines: newContent.split('\n').length,
          operation: 'edit',
        });
      }

      if (ctx.recordChange) {
        ctx.recordChange({
          path: absPath,
          linesAdded: new_str.split('\n').length,
          linesDeleted: old_str.split('\n').length,
          operation: 'edit',
        });
      }

      return {
        callId: call.id,
        name: this.name,
        output: `Edited ${absPath}: replaced 1 occurrence`,
        isError: false,
        durationMs: 0,
      };
    } catch (err: unknown) {
      return {
        callId: call.id,
        name: this.name,
        output: `Error editing file: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
        durationMs: 0,
      };
    }
  }
}

// ─── Batch edit: atomic multi-site edits with full diff visibility ───────────

export class BatchEditTool implements Tool {
  readonly name = 'batch_edit';
  readonly description =
    'Apply MANY exact string replacements across one or more files in a single atomic operation: ' +
    'every edit is validated first (each old_str must exist, and be unique unless replace_all), and ' +
    'if ANY edit fails to match, NOTHING is written. Prefer this over repeated edit_file calls when ' +
    'making several coordinated changes — it is faster and cannot leave files half-edited. ' +
    'Each touched file still produces a full diff for the user.';

  readonly inputSchema = {
    type: 'object',
    properties: {
      files: {
        type: 'array',
        description: 'Files to edit, each with its ordered list of replacements.',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Path to the file to edit.' },
            edits: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  old_str: { type: 'string', description: 'Exact string to find.' },
                  new_str: { type: 'string', description: 'Replacement string.' },
                  replace_all: {
                    type: 'boolean',
                    description: 'Replace every occurrence (default: must be unique).',
                  },
                },
                required: ['old_str', 'new_str'],
              },
            },
          },
          required: ['path', 'edits'],
        },
      },
    },
    required: ['files'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const files = (call.input.files ?? []) as Array<{
      path: string;
      edits: Array<{ old_str: string; new_str: string; replace_all?: boolean }>;
    }>;
    const fail = (output: string): ToolCallOutput => ({
      callId: call.id,
      name: this.name,
      output,
      isError: true,
      durationMs: 0,
    });
    if (!Array.isArray(files) || files.length === 0) return fail('No files given.');

    // ── Phase 1: validate EVERYTHING before touching anything. ──
    const staged: Array<{
      absPath: string;
      oldContent: string;
      newContent: string;
      replacements: number;
    }> = [];
    const errors: string[] = [];

    for (const f of files) {
      const absPath = isAbsolute(f.path) ? f.path : join(ctx.workingDirectory, f.path);
      const access = validateFileToolPath(ctx, call, absPath);
      if (!access.allowed) {
        errors.push(`${f.path}: access denied (${access.reason})`);
        continue;
      }
      if (!existsSync(absPath)) {
        errors.push(`${f.path}: file not found`);
        continue;
      }
      const oldContent = await Bun.file(absPath).text();
      let working = oldContent;
      let replacements = 0;
      for (const [i, e] of (f.edits ?? []).entries()) {
        const occurrences = working.split(e.old_str).length - 1;
        if (occurrences === 0) {
          errors.push(`${f.path} edit #${i + 1}: old_str not found`);
          continue;
        }
        if (occurrences > 1 && !e.replace_all) {
          errors.push(
            `${f.path} edit #${i + 1}: old_str matches ${occurrences} times — add context or set replace_all`,
          );
          continue;
        }
        working = e.replace_all
          ? working.split(e.old_str).join(e.new_str)
          : working.replace(e.old_str, () => e.new_str);
        replacements += e.replace_all ? occurrences : 1;
      }
      staged.push({ absPath, oldContent, newContent: working, replacements });
    }

    if (errors.length > 0) {
      return fail(
        `Atomic batch aborted — nothing was written. Fix these and retry:\n${errors.join('\n')}`,
      );
    }

    // ── Phase 2: apply + stream a full-file diff per file for the live preview. ──
    const summary: string[] = [];
    for (const st of staged) {
      ctx.signal?.throwIfAborted();
      if (ctx.emitFileEdit) {
        await streamFileToUI(ctx.emitFileEdit, st.absPath, st.newContent, 'edit', st.oldContent);
      }
      ctx.signal?.throwIfAborted();
      try {
        await writeFileContent(ctx, st.absPath, st.newContent);
      } catch (err: unknown) {
        return fail(
          `Error applying batch edit: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      ctx.emitFileComplete?.({
        path: st.absPath,
        totalLines: st.newContent.split('\n').length,
        operation: 'edit',
      });
      ctx.recordChange?.({
        path: st.absPath,
        linesAdded: st.newContent.split('\n').length,
        linesDeleted: st.oldContent.split('\n').length,
        operation: 'edit',
      });
      summary.push(
        `${st.absPath}: ${st.replacements} replacement${st.replacements === 1 ? '' : 's'}`,
      );
    }

    return {
      callId: call.id,
      name: this.name,
      output: `Batch edit applied atomically:\n${summary.join('\n')}`,
      isError: false,
      durationMs: 0,
    };
  }
}

// ─── Grep (ripgrep wrapper with JS fallback) ────────────────────────────────

/**
 * JS-based grep fallback used when ripgrep (`rg`) is not on PATH (e.g. stock
 * Windows or macOS without Homebrew). Walks the search directory recursively,
 * applies a glob filter, and searches file contents with a RegExp.
 */
function jsGrep(
  searchPath: string,
  pattern: string,
  opts: {
    glob?: string;
    contextLines?: number;
    caseSensitive?: boolean;
    maxResults?: number;
  },
): string[] {
  const flags = opts.caseSensitive === false ? 'gi' : 'g';
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, flags);
  } catch (err: unknown) {
    // If the pattern is invalid regex, treat it as a literal string.
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'jsGrep: invalid regex pattern, treating as literal',
    );
    regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
  }

  const globMatcher = opts.glob ? new Bun.Glob(opts.glob) : null;
  const max = opts.maxResults ?? 50;
  const context = opts.contextLines ?? 0;
  const results: string[] = [];

  // Directories to skip (mirrors ripgrep's default ignore behavior).
  const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.trees']);

  function walk(dir: string): void {
    if (results.length >= max) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err), dir },
        'jsGrep: failed to read directory',
      );
      return;
    }
    for (const entry of entries) {
      if (results.length >= max) return;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(full);
      } else if (entry.isFile()) {
        if (globMatcher && !globMatcher.match(entry.name)) continue;
        try {
          const content = readFileSync(full, 'utf8');
          const lines = content.split('\n');
          for (let i = 0; i < lines.length; i++) {
            regex.lastIndex = 0;
            if (regex.test(lines[i])) {
              const relPath = relative(searchPath, full).split(sep).join('/');
              if (context > 0) {
                const start = Math.max(0, i - context);
                const end = Math.min(lines.length - 1, i + context);
                for (let c = start; c <= end; c++) {
                  const prefix = c === i ? '' : '-';
                  results.push(`${relPath}-${c + 1}${prefix} ${lines[c]}`);
                }
              } else {
                results.push(`${relPath}:${i + 1} ${lines[i]}`);
              }
              if (results.length >= max) return;
            }
          }
        } catch (err: unknown) {
          // binary or unreadable file — skip
          serverLog.debug(
            { err: err instanceof Error ? err.message : String(err), file: full },
            'jsGrep: skipping binary or unreadable file',
          );
        }
      }
    }
  }

  // If searchPath is a file, search it directly.
  try {
    const st = statSync(searchPath);
    if (st.isFile()) {
      const content = readFileSync(searchPath, 'utf8');
      const lines = content.split('\n');
      const fileName = basename(searchPath);
      for (let i = 0; i < lines.length; i++) {
        regex.lastIndex = 0;
        if (regex.test(lines[i])) {
          if (context > 0) {
            const start = Math.max(0, i - context);
            const end = Math.min(lines.length - 1, i + context);
            for (let c = start; c <= end; c++) {
              const prefix = c === i ? '' : '-';
              results.push(`${fileName}-${c + 1}${prefix} ${lines[c]}`);
            }
          } else {
            results.push(`${fileName}:${i + 1} ${lines[i]}`);
          }
          if (results.length >= max) return results;
        }
      }
    } else {
      walk(searchPath);
    }
  } catch (err: unknown) {
    // searchPath doesn't exist — return empty
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err), searchPath },
      'jsGrep: searchPath does not exist',
    );
  }

  return results;
}

export class GrepTool implements Tool {
  readonly name = 'grep';
  readonly description = `Search for a pattern in file contents. Uses ripgrep (rg) when available, falls back to a built-in JS search on systems without rg (e.g. stock Windows/macOS). Returns matching file paths and lines.`;

  readonly inputSchema = {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regex pattern to search for.' },
      path: {
        type: 'string',
        description: 'Directory or file to search in. Defaults to working directory.',
      },
      glob: { type: 'string', description: "File glob to filter (e.g., '*.ts', '*.cpp')." },
      contextLines: { type: 'number', description: 'Lines of context around matches.' },
      caseSensitive: { type: 'boolean', description: 'Case-sensitive search. Default: true.' },
      maxResults: { type: 'number', description: 'Maximum number of results. Default: 50.' },
    },
    required: ['pattern'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const { pattern, path, glob, contextLines, caseSensitive, maxResults } = call.input as {
      pattern: string;
      path?: string;
      glob?: string;
      contextLines?: number;
      caseSensitive?: boolean;
      maxResults?: number;
    };

    const searchPath = path ?? ctx.workingDirectory;
    const searchAccess = validateFileToolPath(ctx, call, searchPath);
    if (!searchAccess.allowed) {
      return {
        callId: call.id,
        name: this.name,
        output: `Error: Access denied. ${searchAccess.reason}`,
        isError: true,
        durationMs: 0,
      };
    }
    const args = ['rg', '--no-heading', '--line-number', '--color', 'never'];
    if (caseSensitive === false) args.push('-i');
    if (contextLines) args.push(`-C`, String(contextLines));
    if (glob) args.push(`-g`, glob);
    args.push(`-m`, String(maxResults ?? 50));
    args.push(pattern, searchPath);

    const SUBPROC_TIMEOUT_MS = 30_000;
    try {
      const proc = Bun.spawn(args, { stdout: 'pipe', stderr: 'pipe' });
      const timeoutId = setTimeout(() => {
        try {
          proc.kill();
        } catch (err: unknown) {
          serverLog.debug(
            { err: err instanceof Error ? err.message : String(err) },
            'grep: rg process already exited on timeout kill',
          );
        }
      }, SUBPROC_TIMEOUT_MS);
      try {
        const stdout = await new Response(proc.stdout).text();
        const stderr = await new Response(proc.stderr).text();
        const exitCode = await proc.exited;
        clearTimeout(timeoutId);
        if (exitCode === 1 && !stdout) {
          return {
            callId: call.id,
            name: this.name,
            output: 'No matches found.',
            isError: false,
            durationMs: 0,
          };
        }
        if (exitCode > 1) {
          return {
            callId: call.id,
            name: this.name,
            output: `rg error: ${stderr}`,
            isError: true,
            durationMs: 0,
          };
        }
        return {
          callId: call.id,
          name: this.name,
          output: stdout.trim(),
          isError: false,
          durationMs: 0,
        };
      } finally {
        clearTimeout(timeoutId);
        try {
          proc.kill();
        } catch (err: unknown) {
          serverLog.debug(
            { err: err instanceof Error ? err.message : String(err) },
            'grep: rg process already exited on cleanup kill',
          );
        }
        await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 2000))]);
      }
    } catch (err: unknown) {
      // rg not found (ENOENT) — fall back to JS-based search so the tool works
      // on systems without ripgrep installed (stock Windows, minimal macOS).
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'grep: rg not found, falling back to JS-based search',
      );
      try {
        const results = jsGrep(searchPath, pattern, {
          glob,
          contextLines,
          caseSensitive,
          maxResults,
        });
        if (results.length === 0) {
          return {
            callId: call.id,
            name: this.name,
            output: 'No matches found.',
            isError: false,
            durationMs: 0,
          };
        }
        return {
          callId: call.id,
          name: this.name,
          output: results.join('\n'),
          isError: false,
          durationMs: 0,
        };
      } catch (fallbackErr) {
        return {
          callId: call.id,
          name: this.name,
          output: `Search failed: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`,
          isError: true,
          durationMs: 0,
        };
      }
    }
  }
}

// ─── Glob ───────────────────────────────────────────────────────────────────

export class GlobTool implements Tool {
  readonly name = 'glob';
  readonly description = `Find files matching a glob pattern. Returns file paths relative to the working directory.`;

  readonly inputSchema = {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        description: "Glob pattern (e.g., '**/*.ts', 'src/**/*.svelte').",
      },
      path: { type: 'string', description: 'Base directory. Defaults to working directory.' },
    },
    required: ['pattern'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const {
      pattern,
      path: basePath,
      __displayPath: displayPath,
    } = call.input as {
      pattern: string;
      path?: string;
      __displayPath?: string;
    };
    const cwd = basePath ?? ctx.workingDirectory;
    const baseAccess = validateFileToolPath(ctx, call, cwd);
    if (!baseAccess.allowed) {
      return {
        callId: call.id,
        name: this.name,
        output: `Error: Access denied. ${baseAccess.reason}`,
        isError: true,
        durationMs: 0,
      };
    }

    try {
      const glob = new Bun.Glob(pattern);
      const matches: string[] = [];
      for await (const match of glob.scan({ cwd, onlyFiles: true })) {
        matches.push(
          displayPath ? relative(displayPath, join(cwd, match)).split(sep).join('/') : match,
        );
        if (matches.length >= 500) break;
      }

      if (matches.length === 0) {
        return {
          callId: call.id,
          name: this.name,
          output: 'No files matched.',
          isError: false,
          durationMs: 0,
        };
      }

      return {
        callId: call.id,
        name: this.name,
        output: matches.join('\n') + (matches.length >= 500 ? '\n[truncated at 500 results]' : ''),
        isError: false,
        durationMs: 0,
      };
    } catch (err: unknown) {
      return {
        callId: call.id,
        name: this.name,
        output: `Glob error: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
        durationMs: 0,
      };
    }
  }
}

// ─── Directory Listing ──────────────────────────────────────────────────────

export class LsTool implements Tool {
  readonly name = 'ls';
  readonly description = `List files and directories at a given path. Returns names with type indicators (/ for directories).`;

  readonly inputSchema = {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Directory path to list. Defaults to working directory.',
      },
      depth: {
        type: 'number',
        description: 'Recursion depth. Default: 1 (immediate children only).',
      },
    },
    required: [],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const { path: dirPath, depth } = call.input as { path?: string; depth?: number };
    const absPath = dirPath
      ? isAbsolute(dirPath)
        ? dirPath
        : join(ctx.workingDirectory, dirPath)
      : ctx.workingDirectory;

    // Check directory access (read-only is fine for ls, but still needs scope check)
    const access = validateFileToolPath(ctx, call, absPath);
    if (!access.allowed) {
      return {
        callId: call.id,
        name: this.name,
        output: `Error: Access denied. ${access.reason}`,
        isError: true,
        durationMs: 0,
      };
    }

    if (!existsSync(absPath)) {
      return {
        callId: call.id,
        name: this.name,
        output: `Path not found: ${absPath}`,
        isError: true,
        durationMs: 0,
      };
    }

    try {
      const entries = this.listDir(absPath, depth ?? 1, 0);
      return {
        callId: call.id,
        name: this.name,
        output: entries.join('\n'),
        isError: false,
        durationMs: 0,
      };
    } catch (err: unknown) {
      return {
        callId: call.id,
        name: this.name,
        output: `Error listing: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
        durationMs: 0,
      };
    }
  }

  private listDir(dirPath: string, maxDepth: number, currentDepth: number): string[] {
    if (currentDepth >= maxDepth) return [];

    const entries = readdirSync(dirPath, { withFileTypes: true });
    const result: string[] = [];
    const indent = '  '.repeat(currentDepth);

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.name === 'node_modules' || entry.name === '.git') continue;

      if (entry.isDirectory()) {
        result.push(`${indent}${entry.name}/`);
        result.push(...this.listDir(join(dirPath, entry.name), maxDepth, currentDepth + 1));
      } else {
        result.push(`${indent}${entry.name}`);
      }
    }

    return result;
  }
}

// ─── Delete File ────────────────────────────────────────────────────────────

export class DeleteFileTool implements Tool {
  readonly name = 'delete_file';
  readonly description = `Delete a file or empty directory. Cannot delete non-empty directories for safety.`;

  readonly inputSchema = {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path to the file or empty directory to delete.' },
    },
    required: ['path'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const { path: filePath } = call.input as { path: string };
    const absPath = isAbsolute(filePath) ? filePath : join(ctx.workingDirectory, filePath);
    const access = validateFileToolPath(ctx, call, absPath);

    if (!access.allowed) {
      return {
        callId: call.id,
        name: this.name,
        output: `Error: Access denied. ${access.reason}`,
        isError: true,
        durationMs: 0,
      };
    }

    if (!existsSync(absPath)) {
      return {
        callId: call.id,
        name: this.name,
        output: `Path not found: ${absPath}`,
        isError: true,
        durationMs: 0,
      };
    }

    try {
      const stat = statSync(absPath);
      if (stat.isDirectory()) {
        const entries = readdirSync(absPath);
        if (entries.length > 0) {
          return {
            callId: call.id,
            name: this.name,
            output: `Cannot delete non-empty directory: ${absPath} (${entries.length} entries). Remove contents first.`,
            isError: true,
            durationMs: 0,
          };
        }
        ctx.signal?.throwIfAborted();
        if (ctx.requiredWorkspaceRoot) {
          await mutateFileConfined(
            ctx.requiredWorkspaceRoot,
            { operation: 'rmdir', path: absPath },
            ctx.signal,
          );
        } else {
          const { rmdirSync } = await import('fs');
          rmdirSync(absPath);
        }
        return {
          callId: call.id,
          name: this.name,
          output: `Deleted empty directory: ${absPath}`,
          isError: false,
          durationMs: 0,
        };
      }

      const content = await Bun.file(absPath).text();
      const lines = content.split('\n').length;

      ctx.signal?.throwIfAborted();
      if (ctx.requiredWorkspaceRoot) {
        await mutateFileConfined(
          ctx.requiredWorkspaceRoot,
          { operation: 'delete', path: absPath },
          ctx.signal,
        );
      } else {
        unlinkSync(absPath);
      }

      if (ctx.recordChange) {
        ctx.recordChange({
          path: absPath,
          linesAdded: 0,
          linesDeleted: lines,
          operation: 'delete',
        });
      }

      return {
        callId: call.id,
        name: this.name,
        output: `Deleted file: ${absPath}`,
        isError: false,
        durationMs: 0,
      };
    } catch (err: unknown) {
      return {
        callId: call.id,
        name: this.name,
        output: `Error deleting: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
        durationMs: 0,
      };
    }
  }
}

// ─── Move / Rename File ─────────────────────────────────────────────────────

export class MoveFileTool implements Tool {
  readonly name = 'move_file';
  readonly description = `Move or rename a file or directory. Creates parent directories for the destination if needed.`;

  readonly inputSchema = {
    type: 'object',
    properties: {
      source: { type: 'string', description: 'Source path to move from.' },
      destination: { type: 'string', description: 'Destination path to move to.' },
    },
    required: ['source', 'destination'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const { source, destination } = call.input as { source: string; destination: string };
    const absSrc = isAbsolute(source) ? source : join(ctx.workingDirectory, source);
    const absDest = isAbsolute(destination) ? destination : join(ctx.workingDirectory, destination);

    const accessSrc = validateFileToolPath(ctx, call, absSrc);
    const accessDest = validateFileToolPath(ctx, call, absDest);

    if (!accessSrc.allowed || !accessDest.allowed) {
      return {
        callId: call.id,
        name: this.name,
        output: `Error: Access denied. Source or destination is outside allowed scope.`,
        isError: true,
        durationMs: 0,
      };
    }

    if (!existsSync(absSrc)) {
      return {
        callId: call.id,
        name: this.name,
        output: `Source not found: ${absSrc}`,
        isError: true,
        durationMs: 0,
      };
    }

    if (existsSync(absDest)) {
      return {
        callId: call.id,
        name: this.name,
        output: `Destination already exists: ${absDest}`,
        isError: true,
        durationMs: 0,
      };
    }

    try {
      ctx.signal?.throwIfAborted();
      if (ctx.requiredWorkspaceRoot) {
        await mutateFileConfined(
          ctx.requiredWorkspaceRoot,
          { operation: 'move', source: absSrc, destination: absDest },
          ctx.signal,
        );
      } else {
        mkdirSync(dirname(absDest), { recursive: true });
        renameSync(absSrc, absDest);
      }
      return {
        callId: call.id,
        name: this.name,
        output: `Moved: ${absSrc} → ${absDest}`,
        isError: false,
        durationMs: 0,
      };
    } catch (err: unknown) {
      // renameSync fails across devices — fallback to copy+delete for files
      if (!ctx.requiredWorkspaceRoot && (err as NodeJS.ErrnoException).code === 'EXDEV') {
        try {
          const stat = statSync(absSrc);
          if (stat.isDirectory()) {
            return {
              callId: call.id,
              name: this.name,
              output: `Cannot move directory across filesystems: ${err instanceof Error ? err.message : String(err)}`,
              isError: true,
              durationMs: 0,
            };
          }
          copyFileSync(absSrc, absDest);
          unlinkSync(absSrc);
          return {
            callId: call.id,
            name: this.name,
            output: `Moved (cross-device): ${absSrc} → ${absDest}`,
            isError: false,
            durationMs: 0,
          };
        } catch (copyErr: unknown) {
          return {
            callId: call.id,
            name: this.name,
            output: `Error moving file: ${copyErr instanceof Error ? copyErr.message : String(copyErr)}`,
            isError: true,
            durationMs: 0,
          };
        }
      }
      return {
        callId: call.id,
        name: this.name,
        output: `Error moving: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
        durationMs: 0,
      };
    }
  }
}

// ─── Diff Tool ──────────────────────────────────────────────────────────────

export class DiffTool implements Tool {
  readonly name = 'diff';
  readonly description = `Show a unified diff between two files, or between the current content and provided new content. Useful for reviewing changes before applying them.`;

  readonly inputSchema = {
    type: 'object',
    properties: {
      path_a: {
        type: 'string',
        description: 'Path to the first file (or the file to diff against new content).',
      },
      path_b: {
        type: 'string',
        description: "Path to the second file. If omitted, use 'new_content' instead.",
      },
      new_content: {
        type: 'string',
        description: 'New content to diff against the file at path_a.',
      },
    },
    required: ['path_a'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const { path_a, path_b, new_content } = call.input as {
      path_a: string;
      path_b?: string;
      new_content?: string;
    };

    const absA = isAbsolute(path_a) ? path_a : join(ctx.workingDirectory, path_a);
    // Note: Diff is read-only, but still check scope for security
    const accessA = validateFileToolPath(ctx, call, absA);
    if (!accessA.allowed)
      return {
        callId: call.id,
        name: this.name,
        output: `Access denied: ${accessA.reason}`,
        isError: true,
        durationMs: 0,
      };

    if (!existsSync(absA)) {
      return {
        callId: call.id,
        name: this.name,
        output: `File not found: ${absA}`,
        isError: true,
        durationMs: 0,
      };
    }

    try {
      if (path_b) {
        // Diff two files using system diff
        const absB = isAbsolute(path_b) ? path_b : join(ctx.workingDirectory, path_b);
        const accessB = validateFileToolPath(ctx, call, absB);
        if (!accessB.allowed)
          return {
            callId: call.id,
            name: this.name,
            output: `Access denied: ${accessB.reason}`,
            isError: true,
            durationMs: 0,
          };

        if (!existsSync(absB)) {
          return {
            callId: call.id,
            name: this.name,
            output: `File not found: ${absB}`,
            isError: true,
            durationMs: 0,
          };
        }

        // Try system diff first; fall back to the built-in JS diff generator
        // when `diff` isn't on PATH (stock Windows doesn't ship it).
        try {
          const proc = Bun.spawn(['diff', '-u', '--label', path_a, '--label', path_b, absA, absB], {
            stdout: 'pipe',
            stderr: 'pipe',
          });
          const SUBPROC_TIMEOUT_MS = 15_000;
          const timeoutId = setTimeout(() => {
            try {
              proc.kill();
            } catch (err: unknown) {
              serverLog.debug(
                { err: err instanceof Error ? err.message : String(err) },
                'diff: process already exited on timeout kill',
              );
            }
          }, SUBPROC_TIMEOUT_MS);
          try {
            const stdout = await new Response(proc.stdout).text();
            const exitCode = await proc.exited;
            clearTimeout(timeoutId);
            if (exitCode === 0) {
              return {
                callId: call.id,
                name: this.name,
                output: 'Files are identical.',
                isError: false,
                durationMs: 0,
              };
            }
            return {
              callId: call.id,
              name: this.name,
              output: stdout,
              isError: false,
              durationMs: 0,
            };
          } finally {
            clearTimeout(timeoutId);
            try {
              proc.kill();
            } catch (err: unknown) {
              serverLog.debug(
                { err: err instanceof Error ? err.message : String(err) },
                'diff: process already exited on cleanup kill',
              );
            }
            await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 2000))]);
          }
        } catch (err: unknown) {
          // diff not found (ENOENT) — use the built-in JS unified diff.
          serverLog.debug(
            { err: err instanceof Error ? err.message : String(err) },
            'diff: diff binary not found, using built-in JS unified diff',
          );
          const contentA = await Bun.file(absA).text();
          const contentB = await Bun.file(absB).text();
          const diff = generateUnifiedDiff(path_a, contentA.split('\n'), contentB.split('\n'));
          return {
            callId: call.id,
            name: this.name,
            output: diff ?? 'Files are identical.',
            isError: false,
            durationMs: 0,
          };
        }
      } else if (new_content !== undefined) {
        // Diff file content vs new content using a temp approach
        const oldContent = await Bun.file(absA).text();
        const oldLines = oldContent.split('\n');
        const newLines = new_content.split('\n');

        const diff = generateUnifiedDiff(path_a, oldLines, newLines);
        if (!diff) {
          return {
            callId: call.id,
            name: this.name,
            output: 'No differences.',
            isError: false,
            durationMs: 0,
          };
        }

        return { callId: call.id, name: this.name, output: diff, isError: false, durationMs: 0 };
      } else {
        return {
          callId: call.id,
          name: this.name,
          output: 'Provide either path_b or new_content.',
          isError: true,
          durationMs: 0,
        };
      }
    } catch (err: unknown) {
      return {
        callId: call.id,
        name: this.name,
        output: `Diff error: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
        durationMs: 0,
      };
    }
  }
}

// ─── Patch Tool ─────────────────────────────────────────────────────────────

export class PatchTool implements Tool {
  readonly name = 'patch';
  readonly description = `Apply a multi-edit patch to a file. Each edit specifies old_str to find and new_str to replace it with. All edits are validated before any are applied (atomic). More efficient than multiple edit_file calls.`;

  readonly inputSchema = {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path to the file to patch.' },
      edits: {
        type: 'array',
        description: 'Array of edits to apply.',
        items: {
          type: 'object',
          properties: {
            old_str: { type: 'string', description: 'Exact string to find.' },
            new_str: { type: 'string', description: 'Replacement string.' },
          },
          required: ['old_str', 'new_str'],
        },
      },
    },
    required: ['path', 'edits'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const { path: filePath, edits } = call.input as {
      path: string;
      edits: Array<{ old_str: string; new_str: string }>;
    };

    const absPath = isAbsolute(filePath) ? filePath : join(ctx.workingDirectory, filePath);
    const access = validateFileToolPath(ctx, call, absPath);

    if (!access.allowed) {
      return {
        callId: call.id,
        name: this.name,
        output: `Error: Access denied. ${access.reason}`,
        isError: true,
        durationMs: 0,
      };
    }

    if (!existsSync(absPath)) {
      return {
        callId: call.id,
        name: this.name,
        output: `File not found: ${absPath}`,
        isError: true,
        durationMs: 0,
      };
    }

    if (!edits || edits.length === 0) {
      return {
        callId: call.id,
        name: this.name,
        output: 'No edits provided.',
        isError: true,
        durationMs: 0,
      };
    }

    try {
      let content = await Bun.file(absPath).text();

      // Validate all edits first (atomic check)
      for (let i = 0; i < edits.length; i++) {
        const occurrences = content.split(edits[i].old_str).length - 1;
        if (occurrences === 0) {
          return {
            callId: call.id,
            name: this.name,
            output: `Edit ${i + 1}: old_str not found in ${absPath}`,
            isError: true,
            durationMs: 0,
          };
        }
        if (occurrences > 1) {
          return {
            callId: call.id,
            name: this.name,
            output: `Edit ${i + 1}: old_str found ${occurrences} times. Must be unique.`,
            isError: true,
            durationMs: 0,
          };
        }
      }

      // Apply all edits
      let totalAdded = 0;
      let totalDeleted = 0;
      for (const edit of edits) {
        totalAdded += edit.new_str.split('\n').length;
        totalDeleted += edit.old_str.split('\n').length;
        content = content.replace(edit.old_str, () => edit.new_str);
      }

      ctx.signal?.throwIfAborted();
      await writeFileContent(ctx, absPath, content);

      if (ctx.recordChange) {
        ctx.recordChange({
          path: absPath,
          linesAdded: totalAdded,
          linesDeleted: totalDeleted,
          operation: 'edit',
        });
      }

      return {
        callId: call.id,
        name: this.name,
        output: `Applied ${edits.length} edit(s) to ${absPath}`,
        isError: false,
        durationMs: 0,
      };
    } catch (err: unknown) {
      return {
        callId: call.id,
        name: this.name,
        output: `Patch error: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
        durationMs: 0,
      };
    }
  }
}

// ─── Unified Diff Helper ────────────────────────────────────────────────────

function generateUnifiedDiff(
  fileName: string,
  oldLines: string[],
  newLines: string[],
): string | null {
  // Simple line-by-line diff using LCS-based approach
  const hunks: string[] = [];
  hunks.push(`--- a/${fileName}`);
  hunks.push(`+++ b/${fileName}`);

  let hasChanges = false;
  let i = 0,
    j = 0;

  while (i < oldLines.length || j < newLines.length) {
    if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
      i++;
      j++;
      continue;
    }

    // Found a difference — build a hunk with context
    const contextStart = Math.max(0, i - 3);
    let oldEnd = i;
    let newEnd = j;

    // Scan ahead to find the end of the changed region
    while (oldEnd < oldLines.length || newEnd < newLines.length) {
      if (
        oldEnd < oldLines.length &&
        newEnd < newLines.length &&
        oldLines[oldEnd] === newLines[newEnd]
      ) {
        // Check if we have enough matching lines to end the hunk
        let matchCount = 0;
        while (
          oldEnd + matchCount < oldLines.length &&
          newEnd + matchCount < newLines.length &&
          oldLines[oldEnd + matchCount] === newLines[newEnd + matchCount]
        ) {
          matchCount++;
          if (matchCount >= 6) break;
        }
        if (matchCount >= 6) break;
        oldEnd += matchCount || 1;
        newEnd += matchCount || 1;
      } else if (
        oldEnd < oldLines.length &&
        (newEnd >= newLines.length || oldLines[oldEnd] !== newLines[newEnd])
      ) {
        oldEnd++;
      } else {
        newEnd++;
      }
    }

    const contextEnd = Math.min(
      Math.max(oldEnd, newEnd) + 3,
      Math.max(oldLines.length, newLines.length),
    );
    const oldContextEnd = Math.min(oldEnd + 3, oldLines.length);
    const newContextEnd = Math.min(newEnd + 3, newLines.length);

    hunks.push(
      `@@ -${contextStart + 1},${oldContextEnd - contextStart} +${contextStart + 1},${newContextEnd - contextStart} @@`,
    );

    // Context before
    for (let c = contextStart; c < i; c++) {
      hunks.push(` ${oldLines[c]}`);
    }

    // Changed lines
    for (let c = i; c < oldEnd; c++) {
      hunks.push(`-${oldLines[c]}`);
      hasChanges = true;
    }
    for (let c = j; c < newEnd; c++) {
      hunks.push(`+${newLines[c]}`);
      hasChanges = true;
    }

    // Context after
    for (let c = oldEnd; c < oldContextEnd; c++) {
      hunks.push(` ${oldLines[c]}`);
    }

    i = oldContextEnd;
    j = newContextEnd;
  }

  return hasChanges ? hunks.join('\n') : null;
}
