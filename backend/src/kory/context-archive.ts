// Context archive — a private, bounded activity index for a session. It exists
// so context-window space can be reclaimed while retaining enough redacted
// evidence to identify earlier tool calls and outputs. Raw tool output is never
// durable here; fetch_context returns only the persisted preview.
//
// Storage: `.koryphaios/sessions/<id>/context-archive.jsonl` — one JSON row per
// event, plus `prune`/`unprune` marker rows so visibility survives restarts.

import { createHash } from 'node:crypto';
import { constants as fsConstants, existsSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isRunRevisionRef, type ContextBreakdown, type RunRevisionRef } from '@koryphaios/shared';
import { serverLog } from '../logger';
import { redactSecretsInText } from '../security';
import type { ToolImage } from '../tools/tool-images';

const ARCHIVE_PREVIEW_MAX_BYTES = 8 * 1024;
const ARCHIVE_DURABLE_MAX_BYTES = 4 * 1024 * 1024;
const ARCHIVE_DURABLE_MAX_ENTRIES = 1_000;
const SAFE_SESSION_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,511}$/;
const TOOL_IMAGE_ID = /^\d{13}-[0-9a-f-]{36}-\d{2}$/;
const TOOL_IMAGE_MIME = /^image\/(?:png|jpeg|gif|webp|bmp|svg\+xml)$/;
const TOOL_IMAGE_MAX_BYTES = 10_500_000;

export interface ToolContextImageRef {
  id: string;
  toolName: string;
  mimeType: string;
  archiveId?: string;
  /** Optional integrity witness for new recorded images. Legacy rows remain private. */
  contentSha256?: string;
}

export const CONTEXT_ARCHIVE_LIMITS = {
  previewBytes: ARCHIVE_PREVIEW_MAX_BYTES,
  durableBytes: ARCHIVE_DURABLE_MAX_BYTES,
  durableEntries: ARCHIVE_DURABLE_MAX_ENTRIES,
} as const;

export type ArchiveKind = 'tool_call' | 'tool_result' | 'file_edit' | 'terminal';

export interface ArchiveEntry {
  id: string;
  sessionId: string;
  ts: number;
  kind: ArchiveKind;
  /** Short human/model-readable label, e.g. `read_file src/foo.ts`. */
  label: string;
  /** Bounded, redacted JSON input kept separately from the short display label. */
  toolInput?: string;
  /** Bounded, redacted preview. This is never the exact original output. */
  content: string;
  originalByteCount: number;
  contentSha256: string;
  truncated: boolean;
  redacted: boolean;
  /** Whether the archived tool execution failed. Legacy/non-tool rows omit this. */
  isError?: boolean;
  /** Exact durable run revision that produced this artifact, when known. */
  runRef?: RunRevisionRef;
  /** Assistant message that owns the activity in the conversation lineage. */
  messageId?: string;
  /** Hidden from the agent's context (stubbed). The preview stays recoverable. */
  prunedForAgent?: boolean;
}

export interface UsageSnapshot {
  used: number;
  max: number;
  contextKnown: boolean;
  /** Exact routing identity that produced this provider-reported snapshot.
   *  Legacy rows omit these fields and therefore cannot be reused after a
   *  model/provider preview until another authoritative report arrives. */
  model?: string;
  provider?: string;
  /** Exact conversation boundary whose provider request produced this usage.
   *  Legacy rows omit these fields and fail closed when usage is restored. */
  activeMessageId?: string | null;
  contextRevision?: number;
  cachedInputTokens?: number;
  /** True when `used` is approximate (provider-flagged cumulative total or
   *  clamped to the trusted window). Reloaded meters display it as-is but
   *  never treat it as an exact trigger-grade occupancy. */
  estimated?: boolean;
  breakdown?: ContextBreakdown;
  ts: number;
}

export function usageSnapshotMatchesBoundary(
  usage: UsageSnapshot | undefined,
  boundary: { messageId: string | null; contextRevision: number } | undefined,
): usage is UsageSnapshot {
  return (
    usage !== undefined &&
    boundary !== undefined &&
    usage.activeMessageId !== undefined &&
    typeof usage.contextRevision === 'number' &&
    usage.activeMessageId === boundary.messageId &&
    usage.contextRevision === boundary.contextRevision
  );
}

export interface ArchiveRetention {
  droppedEntries: number;
  retainedEntries: number;
  maxEntries: number;
  maxBytes: number;
  compactedAt: number;
}

/**
 * Reversible projection of the archive onto the active conversation branch.
 * Entries that existed when the boundary was applied are visible only through
 * the target checkpoint timestamp. Entries recorded afterward belong to the
 * new branch and remain visible even though their timestamps are newer.
 */
export interface ArchiveTimelineVisibilityBoundary {
  cutoffTimestamp: number;
  throughCounter: number;
  updatedAt: number;
}

interface SessionState {
  entries: ArchiveEntry[];
  byId: Map<string, ArchiveEntry>;
  counter: number;
  load?: Promise<SessionState>;
  pendingRecord?: Promise<void>;
  lastUsage?: UsageSnapshot;
  retention?: ArchiveRetention;
  timelineVisibility?: ArchiveTimelineVisibilityBoundary;
}

export class ContextArchiveService {
  private sessions = new Map<string, SessionState>();
  private erasingSessions = new Set<string>();

  constructor(private workingDirectory: string) {}

  private assertSessionId(sessionId: string): void {
    if (!SAFE_SESSION_ID.test(sessionId) || sessionId === '.' || sessionId === '..') {
      throw new Error('Context archive refused an unsafe session ID');
    }
  }

  private dir(sessionId: string): string {
    this.assertSessionId(sessionId);
    return join(this.workingDirectory, '.koryphaios', 'sessions', sessionId);
  }

  private file(sessionId: string): string {
    return join(this.dir(sessionId), 'context-archive.jsonl');
  }

  private toolImageDirectory(sessionId: string, messageId: string): string {
    if (!SAFE_SESSION_ID.test(messageId) || messageId === '.' || messageId === '..') {
      throw new Error('Context archive refused an unsafe message ID');
    }
    return join(this.dir(sessionId), 'tool-images', messageId);
  }

  /** Save the exact model-visible image separately from chat display previews. */
  async recordToolImages(
    sessionId: string,
    messageId: string,
    toolName: string,
    images: readonly ToolImage[],
    archiveId?: string,
  ): Promise<void> {
    if (!images.length || this.erasingSessions.has(sessionId)) return;
    const directory = this.toolImageDirectory(sessionId, messageId);
    await this.ensurePrivatePaths(sessionId);
    if (this.erasingSessions.has(sessionId)) return;
    await this.ensurePrivateDirectory(join(this.dir(sessionId), 'tool-images'), false);
    await this.ensurePrivateDirectory(directory, false);
    const batch = `${String(Date.now()).padStart(13, '0')}-${crypto.randomUUID()}`;
    for (const [index, { mimeType, data }] of images.entries()) {
      if (this.erasingSessions.has(sessionId)) return;
      if (!TOOL_IMAGE_MIME.test(mimeType)) continue;
      const bytes = Buffer.from(data, 'base64');
      if (bytes.length > TOOL_IMAGE_MAX_BYTES) continue;
      const id = `${batch}-${String(index).padStart(2, '0')}`;
      const ref: ToolContextImageRef = {
        id,
        toolName,
        mimeType,
        ...(archiveId ? { archiveId } : {}),
        contentSha256: createHash('sha256').update(bytes).digest('hex'),
      };
      const binary = join(directory, `${id}.image`);
      const manifest = join(directory, `${id}.json`);
      try {
        await this.writeToolImageFile(binary, bytes);
        await this.writeToolImageFile(manifest, JSON.stringify(ref));
      } catch (error) {
        await rm(binary, { force: true }).catch(() => undefined);
        await rm(manifest, { force: true }).catch(() => undefined);
        throw error;
      }
    }
  }

  async listToolImages(sessionId: string, messageId: string): Promise<ToolContextImageRef[]> {
    const directory = await this.findToolImageDirectory(sessionId, messageId);
    if (!directory) return [];
    const files = await readdir(directory, { withFileTypes: true }).catch(() => []);
    const refs: ToolContextImageRef[] = [];
    for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      const ref = await this.readToolImageRef(directory, file.name.slice(0, -5));
      if (ref) refs.push(ref);
    }
    return refs;
  }

  async listToolImageMessageIds(sessionId: string): Promise<string[]> {
    if (this.erasingSessions.has(sessionId)) return [];
    const directory = join(this.dir(sessionId), 'tool-images');
    try {
      if (!(await lstat(directory)).isDirectory()) return [];
      await this.healExistingPathModes(sessionId, false);
      const messages = await readdir(directory, { withFileTypes: true });
      return messages
        .filter((entry) => entry.isDirectory() && SAFE_SESSION_ID.test(entry.name))
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  async readToolImage(
    sessionId: string,
    messageId: string,
    id: string,
  ): Promise<ToolImage | undefined> {
    const directory = await this.findToolImageDirectory(sessionId, messageId);
    if (!directory) return undefined;
    const ref = await this.readToolImageRef(directory, id);
    if (!ref) return undefined;
    const handle = await open(
      join(directory, `${id}.image`),
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
    ).catch(() => undefined);
    if (!handle) return undefined;
    try {
      const stats = await handle.stat();
      if (!stats.isFile() || stats.nlink !== 1 || stats.size > TOOL_IMAGE_MAX_BYTES)
        return undefined;
      const bytes = await handle.readFile();
      if (
        bytes.length !== stats.size ||
        (ref.contentSha256 &&
          createHash('sha256').update(bytes).digest('hex') !== ref.contentSha256)
      )
        return undefined;
      return { mimeType: ref.mimeType, data: bytes.toString('base64') };
    } finally {
      await handle.close();
    }
  }

  /** Human chat preview: no arbitrary pathname or image-id lookup. The visible
   * session archive entry supplies the exact assistant message and matching
   * tool result. Never borrow an image from another tool or chat. */
  async readVisibleToolResultImage(
    sessionId: string,
    archiveId: string,
    index = 0,
  ): Promise<ToolImage | undefined> {
    if (
      !/^cx_\d+$/.test(archiveId) ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= 4 ||
      this.erasingSessions.has(sessionId)
    )
      return undefined;
    const entry = await this.get(sessionId, archiveId);
    if (
      !entry ||
      entry.kind !== 'tool_result' ||
      entry.isError ||
      !entry.messageId ||
      entry.sessionId !== sessionId
    )
      return undefined;
    const refs = (await this.listToolImages(sessionId, entry.messageId)).filter(
      (ref) => ref.archiveId === archiveId && ref.toolName === entry.label.split(' ', 1)[0],
    );
    const ref = refs[index];
    if (!ref || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(ref.mimeType))
      return undefined;
    const image = await this.readToolImage(sessionId, entry.messageId, ref.id);
    if (!image) return undefined;
    const currentRefs = (await this.listToolImages(sessionId, entry.messageId)).filter(
      (candidate) => candidate.archiveId === archiveId && candidate.toolName === ref.toolName,
    );
    const currentRef = currentRefs[index];
    if (
      !currentRef ||
      currentRef.id !== ref.id ||
      currentRef.mimeType !== ref.mimeType ||
      currentRef.contentSha256 !== ref.contentSha256 ||
      !this.isCurrentVisibleToolResultEntry(entry)
    )
      return undefined;
    return image;
  }

  /** Recheck the same in-memory immutable entry after all asynchronous reads.
   * The route calls this immediately after its last durable lineage check. */
  isCurrentVisibleToolResultEntry(entry: ArchiveEntry): boolean {
    if (this.erasingSessions.has(entry.sessionId)) return false;
    const s = this.sessions.get(entry.sessionId);
    return (
      !!s &&
      entry.kind === 'tool_result' &&
      !entry.isError &&
      !!entry.messageId &&
      s.byId.get(entry.id) === entry &&
      this.isTimelineVisible(s, entry)
    );
  }

  private async findToolImageDirectory(
    sessionId: string,
    messageId: string,
  ): Promise<string | undefined> {
    if (this.erasingSessions.has(sessionId)) return undefined;
    const directory = this.toolImageDirectory(sessionId, messageId);
    try {
      const message = await lstat(directory);
      const parent = await lstat(join(this.dir(sessionId), 'tool-images'));
      if (!message.isDirectory() || !parent.isDirectory()) return undefined;
      await this.healExistingPathModes(sessionId, false);
      return directory;
    } catch {
      return undefined;
    }
  }

  private async writeToolImageFile(path: string, content: string | Uint8Array): Promise<void> {
    const handle = await open(
      path,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  private async readToolImageRef(
    directory: string,
    id: string,
  ): Promise<ToolContextImageRef | undefined> {
    if (!TOOL_IMAGE_ID.test(id)) return undefined;
    const handle = await open(
      join(directory, `${id}.json`),
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
    ).catch(() => undefined);
    if (!handle) return undefined;
    try {
      const stats = await handle.stat();
      if (!stats.isFile() || stats.nlink !== 1 || stats.size > 4_096) return undefined;
      const ref = JSON.parse(await handle.readFile('utf8')) as Partial<ToolContextImageRef>;
      if (
        ref.id !== id ||
        typeof ref.toolName !== 'string' ||
        typeof ref.mimeType !== 'string' ||
        !TOOL_IMAGE_MIME.test(ref.mimeType) ||
        (ref.contentSha256 !== undefined &&
          (typeof ref.contentSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ref.contentSha256)))
      )
        return undefined;
      return {
        id,
        toolName: ref.toolName,
        mimeType: ref.mimeType,
        ...(typeof ref.archiveId === 'string' ? { archiveId: ref.archiveId } : {}),
        ...(typeof ref.contentSha256 === 'string' ? { contentSha256: ref.contentSha256 } : {}),
      };
    } catch {
      return undefined;
    } finally {
      await handle.close();
    }
  }

  private state(sessionId: string): SessionState {
    this.assertSessionId(sessionId);
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = { entries: [], byId: new Map(), counter: 0 };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  /** Lazily load a session's archive from disk (restart / reopened session). */
  private async ensureLoaded(sessionId: string): Promise<SessionState> {
    if (this.erasingSessions.has(sessionId)) {
      throw new Error('Context archive access refused because this session is being deleted');
    }
    const s = this.state(sessionId);
    s.load ??= this.readArchive(sessionId, s).catch((error: unknown) => {
      if (this.sessions.get(sessionId) === s) this.sessions.delete(sessionId);
      throw error;
    });
    return s.load;
  }

  private async readArchive(sessionId: string, s: SessionState): Promise<SessionState> {
    const path = this.file(sessionId);
    if (!existsSync(path)) return s;
    await this.healExistingPathModes(sessionId, true);
    const raw = await readFile(path, 'utf8');
    let requiresRewrite = Buffer.byteLength(raw, 'utf8') > ARCHIVE_DURABLE_MAX_BYTES;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as Record<string, unknown>;
        if (row.type === 'prune' || row.type === 'unprune') {
          const target = s.byId.get(row.id as string);
          if (target) target.prunedForAgent = row.type === 'prune';
          requiresRewrite = true;
          continue;
        }
        if (row.type === 'usage') {
          s.lastUsage = row.usage as UsageSnapshot;
          continue;
        }
        if (row.type === 'retention') {
          const retention = row.retention as ArchiveRetention | undefined;
          if (retention && typeof retention.droppedEntries === 'number') {
            s.retention = retention;
          } else {
            requiresRewrite = true;
          }
          continue;
        }
        if (row.type === 'timeline_visibility') {
          const boundary = row.boundary as Record<string, unknown> | undefined;
          if (
            boundary &&
            typeof boundary.cutoffTimestamp === 'number' &&
            Number.isFinite(boundary.cutoffTimestamp) &&
            typeof boundary.throughCounter === 'number' &&
            Number.isSafeInteger(boundary.throughCounter) &&
            boundary.throughCounter >= -1 &&
            typeof boundary.updatedAt === 'number' &&
            Number.isFinite(boundary.updatedAt)
          ) {
            if (s.timelineVisibility) requiresRewrite = true;
            s.timelineVisibility = boundary as unknown as ArchiveTimelineVisibilityBoundary;
          } else {
            requiresRewrite = true;
          }
          continue;
        }
        const entry = this.normalizeEntry(sessionId, row);
        if (!entry) {
          requiresRewrite = true;
          continue;
        }
        if (
          row.sessionId !== sessionId ||
          row.content !== entry.content ||
          row.label !== entry.label ||
          row.toolInput !== entry.toolInput ||
          typeof row.originalByteCount !== 'number' ||
          typeof row.contentSha256 !== 'string' ||
          typeof row.truncated !== 'boolean' ||
          typeof row.redacted !== 'boolean'
        ) {
          requiresRewrite = true;
        }
        if (
          row.runRef !== undefined &&
          (!isRunRevisionRef(row.runRef) || row.runRef.sessionId !== sessionId)
        ) {
          requiresRewrite = true;
        }
        s.entries.push(entry);
        s.byId.set(entry.id, entry);
        const n = Number(entry.id.replace(/^cx_/, ''));
        if (Number.isFinite(n) && n >= s.counter) s.counter = n + 1;
      } catch {
        // Never log parser text: malformed rows may contain the very secret
        // this migration is removing.
        serverLog.debug({ sessionId }, 'Skipping structurally invalid context archive row');
        requiresRewrite = true;
      }
    }
    if (s.entries.length > ARCHIVE_DURABLE_MAX_ENTRIES) requiresRewrite = true;
    if (requiresRewrite) await this.rewriteArchive(sessionId, s, s.entries, 0);
    return s;
  }

  private async append(sessionId: string, row: Record<string, unknown>): Promise<void> {
    if (this.erasingSessions.has(sessionId)) {
      throw new Error('Context archive write refused because this session is being deleted');
    }
    await this.ensurePrivatePaths(sessionId);
    const path = this.file(sessionId);
    const handle = await open(
      path,
      fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.chmod(0o600);
      await handle.writeFile(`${JSON.stringify(row)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /** Record an event; returns its archive id (usable with fetch_context). */
  async record(
    sessionId: string,
    kind: ArchiveKind,
    label: string,
    content: string,
    isError?: boolean,
    toolInput?: string,
    runRef?: RunRevisionRef,
    messageId?: string,
  ): Promise<string> {
    if (this.erasingSessions.has(sessionId)) {
      throw new Error('Context archive write refused because this session is being deleted');
    }
    if (runRef !== undefined) {
      if (!isRunRevisionRef(runRef) || runRef.sessionId !== sessionId) {
        throw new Error('Context archive refused invalid run provenance');
      }
    }
    const s = await this.ensureLoaded(sessionId);
    const persisted = this.preview(content);
    const previousRecord = s.pendingRecord;
    const { promise, resolve } = Promise.withResolvers<void>();
    s.pendingRecord = promise;
    try {
      await previousRecord;
      const id = `cx_${s.counter++}`;
      const entry: ArchiveEntry = {
        id,
        sessionId,
        ts: Date.now(),
        kind,
        label: redactSecretsInText(label.replace(/[\r\n\t]+/g, ' '), 200),
        ...(typeof toolInput === 'string' ? { toolInput: this.preview(toolInput).content } : {}),
        content: persisted.content,
        originalByteCount: persisted.originalByteCount,
        contentSha256: persisted.contentSha256,
        truncated: persisted.truncated,
        redacted: persisted.redacted,
        ...(typeof isError === 'boolean' ? { isError } : {}),
        ...(runRef ? { runRef } : {}),
        ...(messageId ? { messageId } : {}),
      };
      await this.append(sessionId, entry as unknown as Record<string, unknown>);
      s.entries.push(entry);
      s.byId.set(id, entry);
      await this.compactIfNeeded(sessionId, s);
      return id;
    } finally {
      resolve();
    }
  }

  async get(sessionId: string, id: string): Promise<ArchiveEntry | undefined> {
    const s = await this.ensureLoaded(sessionId);
    const entry = s.byId.get(id);
    return entry && this.isTimelineVisible(s, entry) ? entry : undefined;
  }

  /** Case-insensitive substring search across labels and content. */
  async search(sessionId: string, query: string, limit = 5): Promise<ArchiveEntry[]> {
    const s = await this.ensureLoaded(sessionId);
    const q = query.toLowerCase();
    const hits: ArchiveEntry[] = [];
    // Newest first — recent activity is almost always what's being recalled.
    for (let i = s.entries.length - 1; i >= 0 && hits.length < limit; i--) {
      const e = s.entries[i];
      if (!this.isTimelineVisible(s, e)) continue;
      if (e.label.toLowerCase().includes(q) || e.content.toLowerCase().includes(q)) hits.push(e);
    }
    return hits;
  }

  /** Most recent N entries, oldest→newest, for the activity index. In-memory — fast. */
  async listRecent(sessionId: string, limit = 30): Promise<ArchiveEntry[]> {
    const s = await this.ensureLoaded(sessionId);
    return s.entries.filter((entry) => this.isTimelineVisible(s, entry)).slice(-limit);
  }

  /** Move the visible archive projection with a successful conversation rewind.
   * Physical entries remain intact so redo can reveal a later checkpoint. */
  async setTimelineVisibilityBoundary(
    sessionId: string,
    cutoffTimestamp: number,
  ): Promise<ArchiveTimelineVisibilityBoundary> {
    if (!Number.isFinite(cutoffTimestamp) || cutoffTimestamp < 0) {
      throw new Error('Context archive refused an invalid timeline cutoff');
    }
    const s = await this.ensureLoaded(sessionId);
    const boundary: ArchiveTimelineVisibilityBoundary = {
      cutoffTimestamp,
      throughCounter: s.counter - 1,
      updatedAt: Date.now(),
    };
    await this.append(sessionId, { type: 'timeline_visibility', boundary });
    s.timelineVisibility = boundary;
    // The marker itself is already durable. Compaction is maintenance only;
    // do not turn a committed visibility move into an apparent rewind failure.
    try {
      await this.compactIfNeeded(sessionId, s);
    } catch (err) {
      serverLog.warn(
        { err: err instanceof Error ? err.message : String(err), sessionId },
        'Context archive visibility moved but compaction was deferred',
      );
    }
    return boundary;
  }

  async getTimelineVisibilityBoundary(
    sessionId: string,
  ): Promise<ArchiveTimelineVisibilityBoundary | undefined> {
    return (await this.ensureLoaded(sessionId)).timelineVisibility;
  }

  /** Persist the latest context-usage snapshot so a reloaded session's bar
   *  shows real data immediately instead of "awaiting usage data". */
  async recordUsage(sessionId: string, usage: UsageSnapshot): Promise<void> {
    if (this.erasingSessions.has(sessionId)) {
      throw new Error('Context archive write refused because this session is being deleted');
    }
    const s = await this.ensureLoaded(sessionId);
    await this.append(sessionId, { type: 'usage', usage });
    s.lastUsage = usage;
    await this.compactIfNeeded(sessionId, s);
  }

  async getLastUsage(sessionId: string): Promise<UsageSnapshot | undefined> {
    const s = await this.ensureLoaded(sessionId);
    return s.lastUsage;
  }

  async getRetention(sessionId: string): Promise<ArchiveRetention | undefined> {
    const s = await this.ensureLoaded(sessionId);
    return s.retention;
  }

  /** Remove operational context created after a conversation rewind point. */
  async truncateAfter(sessionId: string, timestamp: number): Promise<number> {
    const s = await this.ensureLoaded(sessionId);
    const kept = s.entries.filter((entry) => entry.ts <= timestamp);
    const removed = s.entries.length - kept.length;
    if (removed === 0) return 0;

    if (this.erasingSessions.has(sessionId)) {
      throw new Error('Context archive write refused because this session is being deleted');
    }
    await this.rewriteArchive(sessionId, s, kept, removed);
    return removed;
  }

  async setPrunedForAgent(sessionId: string, id: string, pruned: boolean): Promise<boolean> {
    const s = await this.ensureLoaded(sessionId);
    const entry = s.byId.get(id);
    if (!entry) return false;
    await this.append(sessionId, { type: pruned ? 'prune' : 'unprune', id, ts: Date.now() });
    entry.prunedForAgent = pruned;
    await this.compactIfNeeded(sessionId, s);
    return true;
  }

  async isPrunedForAgent(sessionId: string, id: string): Promise<boolean> {
    const s = await this.ensureLoaded(sessionId);
    return s.byId.get(id)?.prunedForAgent === true;
  }

  /** Prevent stale async work from recreating an archive while deletion runs. */
  beginSessionErasure(sessionId: string): void {
    if (this.erasingSessions.has(sessionId)) {
      throw new Error('Context archive erasure is already active for this session');
    }
    this.erasingSessions.add(sessionId);
  }

  cancelSessionErasure(sessionId: string): void {
    this.erasingSessions.delete(sessionId);
  }

  completeSessionErasure(sessionId: string): void {
    this.sessions.delete(sessionId);
    // Keep the tombstone for this process lifetime. Session IDs are unique;
    // accepting a late write would recreate sensitive state after deletion.
    this.erasingSessions.add(sessionId);
  }

  private async compactIfNeeded(sessionId: string, state: SessionState): Promise<void> {
    const path = this.file(sessionId);
    const size = existsSync(path) ? (await stat(path)).size : 0;
    if (size <= ARCHIVE_DURABLE_MAX_BYTES && state.entries.length <= ARCHIVE_DURABLE_MAX_ENTRIES) {
      return;
    }
    await this.rewriteArchive(sessionId, state, state.entries, 0);
  }

  private async rewriteArchive(
    sessionId: string,
    state: SessionState,
    candidates: readonly ArchiveEntry[],
    additionalDropped: number,
  ): Promise<void> {
    await this.ensurePrivatePaths(sessionId);
    const usageRow = state.lastUsage
      ? `${JSON.stringify({ type: 'usage', usage: state.lastUsage })}\n`
      : '';
    const timelineVisibilityRow = state.timelineVisibility
      ? `${JSON.stringify({ type: 'timeline_visibility', boundary: state.timelineVisibility })}\n`
      : '';
    // Reserve enough room for retention metadata before selecting newest
    // entries. The final size check below handles digit growth deterministically.
    const metadataReserve =
      1_024 +
      Buffer.byteLength(usageRow, 'utf8') +
      Buffer.byteLength(timelineVisibilityRow, 'utf8');
    let selectedBytes = 0;
    const retainedNewestFirst: ArchiveEntry[] = [];
    for (let index = candidates.length - 1; index >= 0; index--) {
      if (retainedNewestFirst.length >= ARCHIVE_DURABLE_MAX_ENTRIES) break;
      const rowBytes = Buffer.byteLength(`${JSON.stringify(candidates[index])}\n`, 'utf8');
      if (selectedBytes + rowBytes + metadataReserve > ARCHIVE_DURABLE_MAX_BYTES) break;
      retainedNewestFirst.push(candidates[index]!);
      selectedBytes += rowBytes;
    }
    const retained = retainedNewestFirst.reverse();
    const priorDropped = state.retention?.droppedEntries ?? 0;
    let retention: ArchiveRetention = {
      droppedEntries: priorDropped + additionalDropped + (candidates.length - retained.length),
      retainedEntries: retained.length,
      maxEntries: ARCHIVE_DURABLE_MAX_ENTRIES,
      maxBytes: ARCHIVE_DURABLE_MAX_BYTES,
      compactedAt: Date.now(),
    };
    const render = () => {
      const rows = [
        JSON.stringify({ type: 'retention', retention }),
        ...retained.map((entry) => JSON.stringify(entry)),
      ];
      if (state.lastUsage) rows.push(JSON.stringify({ type: 'usage', usage: state.lastUsage }));
      if (state.timelineVisibility) {
        rows.push(
          JSON.stringify({ type: 'timeline_visibility', boundary: state.timelineVisibility }),
        );
      }
      return `${rows.join('\n')}\n`;
    };
    let output = render();
    while (Buffer.byteLength(output, 'utf8') > ARCHIVE_DURABLE_MAX_BYTES && retained.length > 0) {
      retained.shift();
      retention = {
        ...retention,
        droppedEntries: retention.droppedEntries + 1,
        retainedEntries: retained.length,
      };
      output = render();
    }

    const target = this.file(sessionId);
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(
        temporary,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
        0o600,
      );
      await handle.writeFile(output, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporary, target);
      await chmod(target, 0o600);
    } finally {
      await handle?.close().catch(() => undefined);
      await rm(temporary, { force: true }).catch(() => undefined);
    }
    state.entries = retained;
    state.byId = new Map(retained.map((entry) => [entry.id, entry]));
    state.retention = retention;
  }

  private isTimelineVisible(state: SessionState, entry: ArchiveEntry): boolean {
    const boundary = state.timelineVisibility;
    if (!boundary || entry.ts <= boundary.cutoffTimestamp) return true;
    const match = /^cx_(\d+)$/.exec(entry.id);
    return !!match && Number(match[1]) > boundary.throughCounter;
  }

  private preview(
    content: string,
  ): Pick<
    ArchiveEntry,
    'content' | 'originalByteCount' | 'contentSha256' | 'truncated' | 'redacted'
  > {
    const originalByteCount = Buffer.byteLength(content, 'utf8');
    const contentSha256 = createHash('sha256').update(content, 'utf8').digest('hex');
    // redactSecretsInText applies every redaction before enforcing its length
    // bound. Giving it one character beyond the source avoids truncation here;
    // the byte-accurate preview bound is applied below.
    const redactedContent = redactSecretsInText(content, content.length + 1);
    const redacted = redactedContent !== content;
    const bytes = Buffer.from(redactedContent, 'utf8');
    if (bytes.byteLength <= ARCHIVE_PREVIEW_MAX_BYTES) {
      return {
        content: redactedContent,
        originalByteCount,
        contentSha256,
        truncated: false,
        redacted,
      };
    }
    const suffix = Buffer.from('…', 'utf8');
    let preview = bytes.subarray(0, ARCHIVE_PREVIEW_MAX_BYTES - suffix.byteLength).toString('utf8');
    if (preview.endsWith('\uFFFD')) preview = preview.slice(0, -1);
    return {
      content: `${preview}…`,
      originalByteCount,
      contentSha256,
      truncated: true,
      redacted,
    };
  }

  private normalizeEntry(
    sessionId: string,
    row: Record<string, unknown>,
  ): ArchiveEntry | undefined {
    if (typeof row.id !== 'string' || typeof row.content !== 'string') return undefined;
    const safe = this.preview(row.content);
    return {
      id: row.id,
      sessionId,
      ts: typeof row.ts === 'number' && Number.isFinite(row.ts) ? row.ts : 0,
      kind:
        row.kind === 'tool_call' ||
        row.kind === 'tool_result' ||
        row.kind === 'file_edit' ||
        row.kind === 'terminal'
          ? row.kind
          : 'tool_result',
      label:
        typeof row.label === 'string'
          ? redactSecretsInText(row.label.replace(/[\r\n\t]+/g, ' '), 200)
          : 'Archived activity',
      content: safe.content,
      ...(typeof row.toolInput === 'string'
        ? { toolInput: this.preview(row.toolInput).content }
        : {}),
      originalByteCount:
        typeof row.originalByteCount === 'number' && Number.isSafeInteger(row.originalByteCount)
          ? row.originalByteCount
          : safe.originalByteCount,
      contentSha256:
        typeof row.contentSha256 === 'string' && /^[a-f0-9]{64}$/.test(row.contentSha256)
          ? row.contentSha256
          : safe.contentSha256,
      truncated: row.truncated === true || safe.truncated,
      redacted: row.redacted === true || safe.redacted,
      ...(typeof row.isError === 'boolean' ? { isError: row.isError } : {}),
      ...(isRunRevisionRef(row.runRef) && row.runRef.sessionId === sessionId
        ? { runRef: row.runRef }
        : {}),
      ...(typeof row.messageId === 'string' && row.messageId ? { messageId: row.messageId } : {}),
      prunedForAgent: row.prunedForAgent === true,
    };
  }

  private async ensurePrivateDirectory(path: string, recursive = true): Promise<void> {
    await mkdir(path, { recursive, mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`Context archive refused unsafe directory: ${path}`);
    }
    await chmod(path, 0o700);
  }

  private async ensurePrivatePaths(sessionId: string): Promise<void> {
    this.assertSessionId(sessionId);
    const koryRoot = join(this.workingDirectory, '.koryphaios');
    const sessionsRoot = join(koryRoot, 'sessions');
    await this.ensurePrivateDirectory(koryRoot);
    await this.ensurePrivateDirectory(sessionsRoot);
    await this.ensurePrivateDirectory(this.dir(sessionId));
    await this.healExistingPathModes(sessionId, false);
  }

  private async healExistingPathModes(sessionId: string, requireFile: boolean): Promise<void> {
    const paths = [
      join(this.workingDirectory, '.koryphaios'),
      join(this.workingDirectory, '.koryphaios', 'sessions'),
      this.dir(sessionId),
    ];
    for (const path of paths) {
      if (!existsSync(path)) {
        if (requireFile) throw new Error(`Context archive parent directory is missing: ${path}`);
        continue;
      }
      const stat = await lstat(path);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`Context archive refused unsafe directory: ${path}`);
      }
      await chmod(path, 0o700);
    }
    const file = this.file(sessionId);
    if (!existsSync(file)) {
      if (requireFile) throw new Error(`Context archive file is missing: ${file}`);
      return;
    }
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Context archive refused unsafe file: ${file}`);
    }
    await chmod(file, 0o600);
  }
}

// Module-level singleton so tools (constructed without DI) can reach the
// archive. Initialized once by the manager at startup.
let instance: ContextArchiveService | null = null;

export function initContextArchive(workingDirectory: string): ContextArchiveService {
  instance = new ContextArchiveService(workingDirectory);
  return instance;
}

export function getContextArchive(): ContextArchiveService | null {
  return instance;
}
