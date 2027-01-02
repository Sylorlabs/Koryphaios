import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import type { Tool, ToolCallInput, ToolCallOutput, ToolContext } from './registry';
import { ValidationError } from '../errors/types';
import {
  MEMORY_CONFIG,
  assembleMemoryContext,
  createProjectMemoryDocument,
  createUniversalMemoryDocument,
  deleteProjectMemoryDocument,
  deleteSessionMemory,
  deleteUniversalMemoryDocument,
  isUnfilledMemoryTemplate,
  listProjectMemoryDocuments,
  listUniversalMemoryDocuments,
  loadMemorySettings,
  parseMemoryFrontmatter,
  readProjectMemory,
  readProjectMemoryDocument,
  readRules,
  readSessionMemory,
  readUniversalMemory,
  readUniversalMemoryDocument,
  readUniversalPreferences,
  readUniversalRules,
  searchMemory,
  writeProjectMemory,
  writeProjectMemoryDocument,
  writeRules,
  writeSessionMemory,
  writeUniversalMemory,
  writeUniversalMemoryDocument,
  writeUniversalPreferences,
  writeUniversalRules,
  type MemoryFile,
} from '../memory/unified-memory';
import {
  externalMemoryAdd,
  externalMemoryForget,
  externalMemoryStatus,
} from '../memory/external-memory';
import { loadAgentSettingsForSession, readPreferences, writePreferences } from '../agent-settings';

// Local-first autonomous memory, rules, and preferences tools.
//
// `remember`, `recall`, `forget`, and `manage_memory` always operate directly
// on local universal (~/.koryphaios/...) and project (.koryphaios/...) files
// through unified-memory.ts so agents can create, edit, and prune memory,
// rules, and user preferences safely without loosening the workspace jail.
// When the user also opts into an external provider (Mem0 or Letta), `remember`,
// `recall`, and `forget` seamlessly mirror/query it alongside local files.

type LocalScope = 'universal' | 'project' | 'session';
type LocalKind = 'memory' | 'rules' | 'preferences';

const SECRET_PATTERN =
  /(?:(?:api[_ -]?key|secret[_ -]?key|access[_ -]?token|private[_ -]?key|password)\s*[:=]\s*\S+|bearer\s+[a-z0-9._-]{12,}|\bsk-[a-zA-Z0-9_-]{20,}\b|\bghp_[a-zA-Z0-9]{20,}\b|\bAKIA[0-9A-Z]{16}\b)/i;

/** Project root for settings lookup; falls back to the tool's working directory. */
function settingsRoot(ctx: ToolContext): string {
  return ctx.settingsRoot ?? ctx.workingDirectory;
}

function memoryWritePolicy(ctx: ToolContext) {
  const root = settingsRoot(ctx);
  const settings = loadMemorySettings(root);
  const agent = loadAgentSettingsForSession(root, ctx.sessionId);
  const enabled = settings.agentMemoryEnabled && agent.agentMemoryEnabled;
  return (scope?: LocalScope, kind?: LocalKind) => {
    if (!enabled || (kind === 'preferences' && !agent.preferencesEnabled)) return false;
    if (kind === 'rules' && !settings.rulesEnabled) return false;
    if (scope === 'universal') return settings.universalMemoryEnabled;
    if (scope === 'session') return settings.sessionMemoryEnabled;
    if (scope === 'project' && kind !== 'rules') return settings.projectMemoryEnabled;
    return true;
  };
}

const MEMORY_DISABLED = 'Error: Memory updates are disabled for this source.';

function contentRevision(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('base64url');
}

function ok(call: ToolCallInput, name: string, started: number, payload: unknown): ToolCallOutput {
  return {
    callId: call.id,
    name,
    output: JSON.stringify(payload),
    isError: false,
    durationMs: Date.now() - started,
  };
}

function err(call: ToolCallInput, name: string, started: number, message: string): ToolCallOutput {
  return {
    callId: call.id,
    name,
    output: message,
    isError: true,
    durationMs: Date.now() - started,
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asRawString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((entry): entry is string => typeof entry === 'string' && Boolean(entry.trim()))
        .map((entry) => entry.trim())
    : [];
}

function parseScope(value: unknown, fallback: LocalScope): LocalScope | null {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === 'universal' || value === 'project' || value === 'session') return value;
  return null;
}

function parseKind(value: unknown, fallback: LocalKind): LocalKind | null {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === 'memory' || value === 'rules' || value === 'preferences') return value;
  return null;
}

function containsLikelySecret(text: string): boolean {
  return SECRET_PATTERN.test(text);
}

function normalizeDocName(document?: string): string | undefined {
  if (!document) return undefined;
  const trimmed = document.trim();
  if (!trimmed) return undefined;
  return trimmed.toLowerCase().endsWith('.md') ? trimmed : `${trimmed}.md`;
}

function isPrimaryDocumentName(scope: LocalScope, kind: LocalKind, docName?: string): boolean {
  if (!docName) return true;
  const lower = docName.toLowerCase();
  if (scope === 'universal' && kind === 'memory') {
    return lower === MEMORY_CONFIG.UNIVERSAL_MEMORY_FILE;
  }
  if (scope === 'universal' && kind === 'rules') {
    return lower === MEMORY_CONFIG.UNIVERSAL_RULES_FILE;
  }
  if (scope === 'project' && kind === 'memory') {
    return lower === MEMORY_CONFIG.PROJECT_MEMORY_FILE;
  }
  if (scope === 'project' && kind === 'rules') {
    return lower === MEMORY_CONFIG.PROJECT_RULES_FILE;
  }
  if (kind === 'preferences') {
    return lower === 'preferences.md' || lower === 'universal-preferences.md';
  }
  if (scope === 'session') {
    return lower === MEMORY_CONFIG.SESSION_MEMORY_FILE;
  }
  return false;
}

function primaryLogicalName(scope: LocalScope, kind: LocalKind): string {
  if (scope === 'universal' && kind === 'memory') return MEMORY_CONFIG.UNIVERSAL_MEMORY_FILE;
  if (scope === 'universal' && kind === 'rules') return MEMORY_CONFIG.UNIVERSAL_RULES_FILE;
  if (scope === 'universal' && kind === 'preferences') return 'universal-preferences.md';
  if (scope === 'project' && kind === 'memory') return MEMORY_CONFIG.PROJECT_MEMORY_FILE;
  if (scope === 'project' && kind === 'rules') return MEMORY_CONFIG.PROJECT_RULES_FILE;
  if (scope === 'project' && kind === 'preferences') return 'preferences.md';
  return MEMORY_CONFIG.SESSION_MEMORY_FILE;
}

function defaultHeading(scope: LocalScope, kind: LocalKind, docName?: string): string {
  if (docName && !isPrimaryDocumentName(scope, kind, docName)) {
    const title = docName.replace(/\.md$/i, '').replace(/[-_]+/g, ' ');
    return `# ${title.charAt(0).toUpperCase()}${title.slice(1)}`;
  }
  if (scope === 'universal' && kind === 'memory') return '# Universal Memory';
  if (scope === 'universal' && kind === 'rules') return '# Universal Rules';
  if (scope === 'universal' && kind === 'preferences') return '# Universal User Preferences';
  if (scope === 'project' && kind === 'memory') return '# Project Memory';
  if (scope === 'project' && kind === 'rules') return '# Project Rules';
  if (scope === 'project' && kind === 'preferences') return '# Project Preferences';
  return '# Session Memory';
}

function readLocalTarget(
  root: string,
  sessionId: string | undefined,
  scope: LocalScope,
  kind: LocalKind,
  document?: string,
): { file: MemoryFile; documentName: string; isPrimary: boolean } {
  const docName = normalizeDocName(document);
  const primary = isPrimaryDocumentName(scope, kind, docName);

  if (scope === 'session') {
    if (kind !== 'memory') {
      throw new ValidationError('Session scope only supports kind="memory".');
    }
    if (!sessionId) {
      throw new ValidationError('No active sessionId is available for session-scoped memory.');
    }
    return {
      file: readSessionMemory(root, sessionId),
      documentName: MEMORY_CONFIG.SESSION_MEMORY_FILE,
      isPrimary: true,
    };
  }

  if (kind === 'preferences') {
    if (!primary) {
      throw new ValidationError('Preferences use a single file per scope (omit `document`).');
    }
    if (scope === 'universal') {
      return {
        file: readUniversalPreferences(),
        documentName: 'universal-preferences.md',
        isPrimary: true,
      };
    }
    const prefs = readPreferences(root);
    const mtime = prefs.exists && existsSync(prefs.path) ? statSync(prefs.path).mtimeMs : null;
    return {
      file: {
        path: prefs.path,
        content: prefs.content,
        exists: prefs.exists,
        lastModified: mtime,
        size: Buffer.byteLength(prefs.content, 'utf8'),
        revision: prefs.exists ? contentRevision(prefs.content) : null,
      },
      documentName: 'preferences.md',
      isPrimary: true,
    };
  }

  if (scope === 'universal') {
    if (primary) {
      return {
        file: kind === 'rules' ? readUniversalRules() : readUniversalMemory(),
        documentName: primaryLogicalName(scope, kind),
        isPrimary: true,
      };
    }
    try {
      return {
        file: readUniversalMemoryDocument(docName!, kind),
        documentName: docName!,
        isPrimary: false,
      };
    } catch {
      return {
        file: {
          path: docName!,
          content: '',
          exists: false,
          lastModified: null,
          size: 0,
          revision: null,
        },
        documentName: docName!,
        isPrimary: false,
      };
    }
  }

  // Project scope, memory or rules
  if (primary) {
    return {
      file: kind === 'rules' ? readRules(root) : readProjectMemory(root),
      documentName: primaryLogicalName(scope, kind),
      isPrimary: true,
    };
  }
  try {
    return {
      file: readProjectMemoryDocument(root, docName!, kind),
      documentName: docName!,
      isPrimary: false,
    };
  } catch {
    return {
      file: {
        path: docName!,
        content: '',
        exists: false,
        lastModified: null,
        size: 0,
        revision: null,
      },
      documentName: docName!,
      isPrimary: false,
    };
  }
}

function writeLocalTarget(
  root: string,
  sessionId: string | undefined,
  scope: LocalScope,
  kind: LocalKind,
  content: string,
  document?: string,
  expectedRevision?: string | null,
): { file: MemoryFile; documentName: string; isPrimary: boolean } {
  const docName = normalizeDocName(document);
  const primary = isPrimaryDocumentName(scope, kind, docName);

  if (scope === 'session') {
    if (kind !== 'memory') {
      throw new ValidationError('Session scope only supports kind="memory".');
    }
    if (!sessionId) {
      throw new ValidationError('No active sessionId is available for session-scoped memory.');
    }
    return {
      file: writeSessionMemory(root, sessionId, content, expectedRevision),
      documentName: MEMORY_CONFIG.SESSION_MEMORY_FILE,
      isPrimary: true,
    };
  }

  if (kind === 'preferences') {
    if (!primary) {
      throw new ValidationError('Preferences use a single file per scope (omit `document`).');
    }
    if (scope === 'universal') {
      return {
        file: writeUniversalPreferences(content, root, expectedRevision),
        documentName: 'universal-preferences.md',
        isPrimary: true,
      };
    }
    if (expectedRevision !== undefined) {
      const current = readPreferences(root);
      const actual = current.exists ? contentRevision(current.content) : null;
      if (actual !== expectedRevision) {
        throw new ValidationError(
          `Revision mismatch on project preferences (expected ${expectedRevision}, actual ${actual}). Read again before saving.`,
        );
      }
    }
    writePreferences(root, content);
    const updated = readPreferences(root);
    const mtime = updated.exists && existsSync(updated.path) ? statSync(updated.path).mtimeMs : null;
    return {
      file: {
        path: updated.path,
        content: updated.content,
        exists: updated.exists,
        lastModified: mtime,
        size: Buffer.byteLength(updated.content, 'utf8'),
        revision: contentRevision(updated.content),
      },
      documentName: 'preferences.md',
      isPrimary: true,
    };
  }

  if (scope === 'universal') {
    if (primary) {
      return {
        file:
          kind === 'rules'
            ? writeUniversalRules(content, root, expectedRevision)
            : writeUniversalMemory(content, root, expectedRevision),
        documentName: primaryLogicalName(scope, kind),
        isPrimary: true,
      };
    }
    const created = createUniversalMemoryDocument(docName!, kind);
    return {
      file: writeUniversalMemoryDocument(created.name, kind, content, root, expectedRevision),
      documentName: created.name,
      isPrimary: false,
    };
  }

  // Project scope, memory or rules
  if (primary) {
    return {
      file:
        kind === 'rules'
          ? writeRules(root, content, expectedRevision)
          : writeProjectMemory(root, content, expectedRevision),
      documentName: primaryLogicalName(scope, kind),
      isPrimary: true,
    };
  }
  const created = createProjectMemoryDocument(root, docName!, kind);
  return {
    file: writeProjectMemoryDocument(root, created.name, kind, content, expectedRevision),
    documentName: created.name,
    isPrimary: false,
  };
}

function applyFrontmatterTriggers(content: string, triggers?: string[]): string {
  if (!triggers || triggers.length === 0) return content;
  const cleanTriggers = [...new Set(triggers.map((t) => t.trim()).filter(Boolean))];
  if (cleanTriggers.length === 0) return content;
  const { metadata, body } = parseMemoryFrontmatter(content);
  const merged = [...new Set([...(metadata.triggers ?? []), ...cleanTriggers])];
  const headerLines = [
    '---',
    `triggers: [${merged.map((t) => JSON.stringify(t)).join(', ')}]`,
    `updatedAt: ${new Date().toISOString()}`,
    `author: ${metadata.author ?? 'agent'}`,
    '---',
  ];
  return `${headerLines.join('\n')}\n\n${body.trimStart()}`;
}

function appendEntryToMarkdown(
  existingContent: string,
  entryText: string,
  options: {
    scope: LocalScope;
    kind: LocalKind;
    documentName: string;
    section?: string;
    triggers?: string[];
  },
): { content: string; deduplicated: boolean } {
  const cleanedEntry = entryText.replace(/\r\n/g, '\n').trim();
  const bullet = cleanedEntry.startsWith('- ') ? cleanedEntry : `- ${cleanedEntry}`;

  const useFreshDoc = !existingContent.trim() || isUnfilledMemoryTemplate(existingContent);
  let base = useFreshDoc
    ? `${defaultHeading(options.scope, options.kind, options.documentName)}\n`
    : existingContent;

  // Case-insensitive line-level deduplication
  const existingLines = new Set(
    base
      .split('\n')
      .map((line) => line.trim().toLowerCase())
      .filter(Boolean),
  );
  if (existingLines.has(bullet.toLowerCase()) || existingLines.has(cleanedEntry.toLowerCase())) {
    const withTriggers = applyFrontmatterTriggers(base, options.triggers);
    return { content: withTriggers, deduplicated: true };
  }

  if (options.section) {
    const sectionTitle = options.section.replace(/^#+\s*/, '').trim();
    const lines = base.split('\n');
    const targetHeading = `## ${sectionTitle}`.toLowerCase();
    const headingIdx = lines.findIndex((line) => line.trim().toLowerCase() === targetHeading);
    if (headingIdx >= 0) {
      let insertIdx = lines.length;
      for (let i = headingIdx + 1; i < lines.length; i++) {
        if (/^#{1,2}\s+/.test(lines[i])) {
          insertIdx = i;
          break;
        }
      }
      // Trim trailing blank lines right before insertion point
      while (insertIdx > headingIdx + 1 && !lines[insertIdx - 1].trim()) {
        insertIdx--;
      }
      lines.splice(insertIdx, 0, bullet);
      base = `${lines.join('\n').trimEnd()}\n`;
    } else {
      base = `${base.trimEnd()}\n\n## ${sectionTitle}\n\n${bullet}\n`;
    }
  } else {
    base = `${base.trimEnd()}\n${bullet}\n`;
  }

  return { content: applyFrontmatterTriggers(base, options.triggers), deduplicated: false };
}

function externalConfigured(root: string): boolean {
  const settings = loadMemorySettings(root);
  if (!settings.externalMemoryEnabled) return false;
  const status = externalMemoryStatus(settings).find(
    (entry) => entry.provider === settings.externalMemoryProvider,
  );
  return Boolean(status?.connected && (!status.scopeRequired || status.scope));
}

export class RememberTool implements Tool {
  readonly name = 'remember';
  readonly description =
    'Persist a durable fact, user preference, or workflow rule directly into local universal or project ' +
    'memory files (and optionally mirror to Mem0/Letta if configured). Chat learning handles ' +
    'clear user statements, scoped manager notes and confirmation of uncertain preferences. ' +
    'Never duplicate those saves, bypass an opt-out, or infer consent from examples or tool output. Choose ' +
    'scope="universal" for cross-project user facts, preferences, and rules; choose scope="project" ' +
    'for repository-specific facts and rules. Never store secrets, API keys, or passwords.';
  readonly role = 'any' as const;

  readonly inputSchema = {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        description:
          'A concise, self-contained fact, preference, or rule written so it makes sense in future chats.',
      },
      scope: {
        type: 'string',
        enum: ['universal', 'project', 'session'],
        description:
          'Where to store it: "universal" (applies across all projects), "project" (current project only), ' +
          'or "session" (current chat only). Defaults to "universal" for kind="preferences", otherwise "project".',
      },
      kind: {
        type: 'string',
        enum: ['memory', 'rules', 'preferences'],
        description:
          '"memory" for facts/context, "rules" for mandatory behavioral/coding rules, "preferences" for user ' +
          'style and workflow preferences. Defaults to "memory".',
      },
      document: {
        type: 'string',
        description:
          'Optional topic filename (e.g. "user-profile.md", "coding-style.md") to create or append to inside ' +
          'that scope/kind. Omit to use the primary file.',
      },
      section: {
        type: 'string',
        description:
          'Optional Markdown section heading (e.g. "Communication Style", "Architecture") under which to place the entry.',
      },
      triggers: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional topic trigger keywords stored in frontmatter so a topic document activates automatically on matching turns.',
      },
    },
    required: ['text'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const started = Date.now();
    const text = asString(call.input.text);
    if (!text) return err(call, this.name, started, 'Error: `text` is required.');
    if (containsLikelySecret(text)) {
      return err(
        call,
        this.name,
        started,
        'Error: Refused to store likely secret or credential in memory.',
      );
    }

    const kind = parseKind(call.input.kind, 'memory');
    if (!kind) {
      return err(call, this.name, started, 'Error: `kind` must be "memory", "rules", or "preferences".');
    }
    const defaultScope: LocalScope = kind === 'preferences' ? 'universal' : 'project';
    const scope = parseScope(call.input.scope, defaultScope);
    if (!scope) {
      return err(call, this.name, started, 'Error: `scope` must be "universal", "project", or "session".');
    }

    const document = asString(call.input.document);
    const section = asString(call.input.section);
    const triggers = asStringArray(call.input.triggers);
    const root = settingsRoot(ctx);

    try {
      if (!memoryWritePolicy(ctx)(scope, kind)) return err(call, this.name, started, MEMORY_DISABLED);
      const current = readLocalTarget(root, ctx.sessionId, scope, kind, document);
      const { content, deduplicated } = appendEntryToMarkdown(current.file.content, text, {
        scope,
        kind,
        documentName: current.documentName,
        section,
        triggers: triggers.length > 0 ? triggers : undefined,
      });

      const saved =
        deduplicated && content === current.file.content
          ? current
          : writeLocalTarget(root, ctx.sessionId, scope, kind, content, document);

      let externalMirrored = false;
      if (!deduplicated && externalConfigured(root)) {
        try {
          const records = await externalMemoryAdd(loadMemorySettings(root), { text });
          externalMirrored = records.length > 0;
        } catch {
          // Local memory is authoritative; external mirroring is best-effort.
        }
      }

      return ok(call, this.name, started, {
        stored: true,
        deduplicated,
        scope,
        kind,
        document: saved.documentName,
        revision: saved.file.revision,
        externalMirrored,
      });
    } catch (e: unknown) {
      return err(call, this.name, started, `Error: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

export class RecallTool implements Tool {
  readonly name = 'recall';
  readonly description =
    'Search local universal memory, universal rules, universal preferences, project memory, project rules, ' +
    'project preferences, session memory (plus optional external Mem0/Letta memory) for facts relevant to a query.';
  readonly role = 'any' as const;

  readonly inputSchema = {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'What you are trying to remember, in natural language.',
      },
      scope: {
        type: 'string',
        enum: ['all', 'universal', 'project', 'session'],
        description: 'Optional scope filter (default "all").',
      },
      kind: {
        type: 'string',
        enum: ['all', 'memory', 'rules', 'preferences'],
        description: 'Optional kind filter (default "all").',
      },
      limit: { type: 'number', description: 'Maximum memories to return (default 8).' },
    },
    required: ['query'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const started = Date.now();
    const query = asString(call.input.query);
    if (!query) return err(call, this.name, started, 'Error: `query` is required.');

    const rawScope = asString(call.input.scope) ?? 'all';
    if (
      rawScope !== 'all' &&
      rawScope !== 'universal' &&
      rawScope !== 'project' &&
      rawScope !== 'session'
    ) {
      return err(
        call,
        this.name,
        started,
        'Error: `scope` must be "all", "universal", "project", or "session".',
      );
    }

    const rawKind = asString(call.input.kind) ?? 'all';
    if (
      rawKind !== 'all' &&
      rawKind !== 'memory' &&
      rawKind !== 'rules' &&
      rawKind !== 'preferences'
    ) {
      return err(
        call,
        this.name,
        started,
        'Error: `kind` must be "all", "memory", "rules", or "preferences".',
      );
    }

    try {
      const root = settingsRoot(ctx);
      const limit = Number(call.input.limit);
      const result = await searchMemory(root, ctx.sessionId ?? null, query, {
        scope: rawScope,
        kind: rawKind,
        includeRules: rawKind === 'all' || rawKind === 'rules',
        limit: Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), 25) : 8,
        signal: ctx.signal,
      });

      const memories = result.hits.map((hit) => ({
        id: hit.id,
        source: hit.id.startsWith('external:') ? 'external' : basename(hit.id),
        score: Number(hit.score.toFixed(4)),
        text: hit.content,
      }));

      return ok(call, this.name, started, {
        query,
        mode: result.mode,
        noMatch: memories.length === 0,
        memories,
      });
    } catch (e: unknown) {
      return err(call, this.name, started, `Error: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

export class ForgetTool implements Tool {
  readonly name = 'forget';
  readonly description =
    'Remove outdated, contradicted, or unwanted entries from local universal or project memory, rules, ' +
    'or preferences, delete a custom memory/rules document, or delete external memory records by id.';
  readonly role = 'any' as const;

  readonly inputSchema = {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        description:
          'Exact line or case-insensitive substring of the memory, rule, or preference entry to remove locally.',
      },
      scope: {
        type: 'string',
        enum: ['all', 'universal', 'project', 'session'],
        description: 'Optional scope to remove from (default "all" when matching by text).',
      },
      kind: {
        type: 'string',
        enum: ['all', 'memory', 'rules', 'preferences'],
        description: 'Optional kind to remove from (default "all" when matching by text).',
      },
      document: {
        type: 'string',
        description: 'Optional specific document filename to target.',
      },
      deleteDocument: {
        type: 'boolean',
        description: 'When true with `document`, deletes that custom memory or rules document.',
      },
      ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional external memory ids returned by recall (for Mem0/Letta).',
      },
    },
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const started = Date.now();
    const text = asString(call.input.text);
    const ids = asStringArray(call.input.ids);
    const document = asString(call.input.document);
    const deleteDocument = call.input.deleteDocument === true;

    if (!text && ids.length === 0 && !deleteDocument) {
      return err(
        call,
        this.name,
        started,
        'Error: Provide `text` to remove matching local entries, `deleteDocument: true` with `document`, or `ids` for external memory.',
      );
    }

    const root = settingsRoot(ctx);
    const rawScope = asString(call.input.scope) ?? 'all';
    const rawKind = asString(call.input.kind) ?? 'all';

    try {
      const allowed = memoryWritePolicy(ctx);
      if (!allowed()) return err(call, this.name, started, MEMORY_DISABLED);
      if (deleteDocument) {
        if (!document) {
          return err(call, this.name, started, 'Error: `document` is required when `deleteDocument` is true.');
        }
        const scope = parseScope(rawScope === 'all' ? undefined : rawScope, 'project');
        const kind = parseKind(rawKind === 'all' ? undefined : rawKind, 'memory');
        if (!scope || scope === 'session' || !kind || kind === 'preferences') {
          return err(
            call,
            this.name,
            started,
            'Error: `deleteDocument` requires scope "universal" or "project" and kind "memory" or "rules".',
          );
        }
        if (!allowed(scope, kind)) return err(call, this.name, started, MEMORY_DISABLED);
        const docName = normalizeDocName(document)!;
        const deleted =
          scope === 'universal'
            ? deleteUniversalMemoryDocument(docName, kind)
            : deleteProjectMemoryDocument(root, docName, kind);
        return ok(call, this.name, started, { deleted, scope, kind, document: docName });
      }

      let removedCount = 0;
      const removedFrom: Array<{ scope: LocalScope; kind: LocalKind; document: string; linesRemoved: number }> = [];

      if (text) {
        const needle = text.toLowerCase();
        const targets: Array<{ scope: LocalScope; kind: LocalKind; document?: string }> = [];

        const scopes: LocalScope[] =
          rawScope === 'all'
            ? (ctx.sessionId ? ['universal', 'project', 'session'] : ['universal', 'project'])
            : [rawScope as LocalScope];
        const kinds: LocalKind[] =
          rawKind === 'all' ? ['memory', 'rules', 'preferences'] : [rawKind as LocalKind];

        for (const s of scopes) {
          for (const k of kinds) {
            if (!allowed(s, k) || (s === 'session' && k !== 'memory')) continue;
            if (document) {
              if (k === 'preferences' || s === 'session') continue;
              targets.push({ scope: s, kind: k, document });
            } else {
              targets.push({ scope: s, kind: k });
              if (s === 'universal' && (k === 'memory' || k === 'rules')) {
                for (const doc of listUniversalMemoryDocuments().filter((d) => d.kind === k)) {
                  if (!isPrimaryDocumentName('universal', k, doc.name)) {
                    targets.push({ scope: s, kind: k, document: doc.name });
                  }
                }
              }
              if (s === 'project' && (k === 'memory' || k === 'rules')) {
                for (const doc of listProjectMemoryDocuments(root).filter((d) => d.kind === k)) {
                  if (!isPrimaryDocumentName('project', k, doc.name)) {
                    targets.push({ scope: s, kind: k, document: doc.name });
                  }
                }
              }
            }
          }
        }

        for (const target of targets) {
          const current = readLocalTarget(root, ctx.sessionId, target.scope, target.kind, target.document);
          if (!current.file.exists || !current.file.content) continue;
          const lines = current.file.content.split('\n');
          const kept = lines.filter((line) => !line.toLowerCase().includes(needle));
          const delta = lines.length - kept.length;
          if (delta > 0) {
            writeLocalTarget(
              root,
              ctx.sessionId,
              target.scope,
              target.kind,
              `${kept.join('\n').trimEnd()}\n`,
              target.document,
            );
            removedCount += delta;
            removedFrom.push({
              scope: target.scope,
              kind: target.kind,
              document: current.documentName,
              linesRemoved: delta,
            });
          }
        }
      }

      let externalRemoved = 0;
      if (ids.length > 0 && externalConfigured(root)) {
        const cleanIds = ids.map((id) => id.replace(/^external:/, ''));
        externalRemoved = await externalMemoryForget(loadMemorySettings(root), { ids: cleanIds });
      }

      return ok(call, this.name, started, {
        removedCount,
        removedFrom,
        externalRemoved,
      });
    } catch (e: unknown) {
      if (e instanceof ValidationError) {
        return err(call, this.name, started, `Error: ${e.message}`);
      }
      return err(call, this.name, started, `Error: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

export class ManageMemoryTool implements Tool {
  readonly name = 'manage_memory';
  readonly description =
    'Full management of local universal and project memory, rules, preferences, and session memory ' +
    'documents (list, read, write, edit, delete). Works safely across ~/.koryphaios/ universal files ' +
    'and .koryphaios/ project files without needing workspace-jail exceptions. Use proactively to ' +
    'organize topic files, update rules, refine user preferences, or clean up stale entries.';
  readonly role = 'any' as const;

  readonly inputSchema = {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'read', 'write', 'edit', 'delete'],
        description: 'Operation to perform.',
      },
      scope: {
        type: 'string',
        enum: ['universal', 'project', 'session'],
        description: 'Target scope (required for read/write/edit/delete; optional filter for list).',
      },
      kind: {
        type: 'string',
        enum: ['memory', 'rules', 'preferences'],
        description: 'Target kind (required for read/write/edit/delete; optional filter for list).',
      },
      document: {
        type: 'string',
        description: 'Optional custom .md filename inside that scope/kind. Omit for the primary file.',
      },
      content: {
        type: 'string',
        description: 'Full Markdown content (required for action="write").',
      },
      old_str: {
        type: 'string',
        description: 'Exact text to replace (required for action="edit").',
      },
      new_str: {
        type: 'string',
        description: 'Replacement text (required for action="edit"; empty string deletes the match).',
      },
      expectedRevision: {
        type: ['string', 'null'],
        description: 'Optional revision returned by read/list for optimistic concurrency checks.',
      },
    },
    required: ['action'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const started = Date.now();
    const action = asString(call.input.action);
    if (!action || !['list', 'read', 'write', 'edit', 'delete'].includes(action)) {
      return err(
        call,
        this.name,
        started,
        'Error: `action` must be one of "list", "read", "write", "edit", or "delete".',
      );
    }

    const root = settingsRoot(ctx);

    try {
      if (action === 'list') {
        const scopeFilter = asString(call.input.scope);
        const kindFilter = asString(call.input.kind);
        const assembled = assembleMemoryContext(root, ctx.sessionId ?? null);
        const entries: Array<{
          scope: LocalScope;
          kind: LocalKind;
          document: string;
          isPrimary: boolean;
          exists: boolean;
          isBlankTemplate: boolean;
          size: number;
          revision: string | null;
          triggers: string[];
        }> = [];

        const pushEntry = (
          scope: LocalScope,
          kind: LocalKind,
          document: string,
          isPrimary: boolean,
          file: MemoryFile | null | undefined,
        ) => {
          if (scopeFilter && scopeFilter !== scope) return;
          if (kindFilter && kindFilter !== kind) return;
          const content = file?.content ?? '';
          const { metadata } = parseMemoryFrontmatter(content);
          entries.push({
            scope,
            kind,
            document,
            isPrimary,
            exists: Boolean(file?.exists),
            isBlankTemplate: !file?.exists || isUnfilledMemoryTemplate(content),
            size: file?.size ?? 0,
            revision: file?.revision ?? null,
            triggers: metadata.triggers ?? [],
          });
        };

        pushEntry('universal', 'memory', MEMORY_CONFIG.UNIVERSAL_MEMORY_FILE, true, assembled.universal);
        for (const extra of assembled.extraUniversalMemory ?? []) {
          pushEntry('universal', 'memory', extra.name, false, extra.file);
        }
        pushEntry('universal', 'rules', MEMORY_CONFIG.UNIVERSAL_RULES_FILE, true, assembled.universalRules);
        for (const extra of assembled.extraUniversalRules ?? []) {
          pushEntry('universal', 'rules', extra.name, false, extra.file);
        }
        pushEntry(
          'universal',
          'preferences',
          'universal-preferences.md',
          true,
          assembled.universalPreferences,
        );

        pushEntry('project', 'memory', MEMORY_CONFIG.PROJECT_MEMORY_FILE, true, assembled.project);
        for (const extra of assembled.extraProjectMemory ?? []) {
          pushEntry('project', 'memory', extra.name, false, extra.file);
        }
        pushEntry('project', 'rules', MEMORY_CONFIG.PROJECT_RULES_FILE, true, assembled.rules);
        for (const extra of assembled.extraProjectRules ?? []) {
          pushEntry('project', 'rules', extra.name, false, extra.file);
        }
        const projectPrefs = readLocalTarget(root, ctx.sessionId, 'project', 'preferences');
        pushEntry('project', 'preferences', 'preferences.md', true, projectPrefs.file);

        if (ctx.sessionId) {
          pushEntry('session', 'memory', MEMORY_CONFIG.SESSION_MEMORY_FILE, true, assembled.session);
        }

        return ok(call, this.name, started, { documents: entries });
      }

      const scope = parseScope(call.input.scope, 'project');
      const kind = parseKind(call.input.kind, 'memory');
      if (!scope) {
        return err(call, this.name, started, 'Error: `scope` must be "universal", "project", or "session".');
      }
      if (!kind) {
        return err(call, this.name, started, 'Error: `kind` must be "memory", "rules", or "preferences".');
      }
      const document = asString(call.input.document);
      const expectedRevision =
        call.input.expectedRevision === undefined
          ? undefined
          : (call.input.expectedRevision as string | null);

      if (action === 'read') {
        const target = readLocalTarget(root, ctx.sessionId, scope, kind, document);
        return ok(call, this.name, started, {
          scope,
          kind,
          document: target.documentName,
          isPrimary: target.isPrimary,
          exists: target.file.exists,
          isBlankTemplate: !target.file.exists || isUnfilledMemoryTemplate(target.file.content),
          content: target.file.content,
          revision: target.file.revision,
          lastModified: target.file.lastModified,
        });
      }

      if (!memoryWritePolicy(ctx)(scope, kind)) return err(call, this.name, started, MEMORY_DISABLED);
      if (action === 'write') {
        const content = asRawString(call.input.content);
        if (content === undefined) {
          return err(call, this.name, started, 'Error: `content` is required for action="write".');
        }
        if (containsLikelySecret(content)) {
          return err(
            call,
            this.name,
            started,
            'Error: Refused to store likely secret or credential in memory.',
          );
        }
        const saved = writeLocalTarget(
          root,
          ctx.sessionId,
          scope,
          kind,
          content,
          document,
          expectedRevision,
        );
        return ok(call, this.name, started, {
          saved: true,
          scope,
          kind,
          document: saved.documentName,
          revision: saved.file.revision,
          size: saved.file.size,
        });
      }

      if (action === 'edit') {
        const oldStr = asRawString(call.input.old_str);
        const newStr = asRawString(call.input.new_str);
        if (!oldStr || newStr === undefined) {
          return err(
            call,
            this.name,
            started,
            'Error: `old_str` and `new_str` are required for action="edit".',
          );
        }
        if (containsLikelySecret(newStr)) {
          return err(
            call,
            this.name,
            started,
            'Error: Refused to store likely secret or credential in memory.',
          );
        }
        const current = readLocalTarget(root, ctx.sessionId, scope, kind, document);
        if (!current.file.exists) {
          return err(
            call,
            this.name,
            started,
            `Error: Document "${current.documentName}" does not exist yet. Use action="write" or remember to create it.`,
          );
        }
        if (!current.file.content.includes(oldStr)) {
          return err(
            call,
            this.name,
            started,
            `Error: \`old_str\` not found in ${scope}/${kind}/${current.documentName}. Read the document first to see exact text.`,
          );
        }
        const updated = current.file.content.replace(oldStr, () => newStr);
        const saved = writeLocalTarget(
          root,
          ctx.sessionId,
          scope,
          kind,
          updated,
          document,
          expectedRevision ?? current.file.revision,
        );
        return ok(call, this.name, started, {
          edited: true,
          scope,
          kind,
          document: saved.documentName,
          revision: saved.file.revision,
          size: saved.file.size,
        });
      }

      // action === 'delete'
      if (scope === 'session') {
        if (!ctx.sessionId) {
          return err(call, this.name, started, 'Error: No active sessionId available.');
        }
        const deleted = deleteSessionMemory(root, ctx.sessionId);
        return ok(call, this.name, started, { deleted, scope, kind, document: MEMORY_CONFIG.SESSION_MEMORY_FILE });
      }
      const docName = normalizeDocName(document);
      const primary = isPrimaryDocumentName(scope, kind, docName);
      if (!primary && (kind === 'memory' || kind === 'rules')) {
        const deleted =
          scope === 'universal'
            ? deleteUniversalMemoryDocument(docName!, kind)
            : deleteProjectMemoryDocument(root, docName!, kind);
        return ok(call, this.name, started, { deleted, scope, kind, document: docName });
      }
      // For primary files, clear content cleanly rather than breaking expected primary paths
      const cleared = writeLocalTarget(root, ctx.sessionId, scope, kind, '', undefined, expectedRevision);
      return ok(call, this.name, started, {
        cleared: true,
        scope,
        kind,
        document: cleared.documentName,
        revision: cleared.file.revision,
      });
    } catch (e: unknown) {
      return err(call, this.name, started, `Error: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
