import type { StoredMessage } from '@koryphaios/shared';
import {
  isSummaryWorthwhile,
  resolveToolContextMode,
  type ToolContextMode,
} from '../tool-context-policy';
import {
  CONTEXT_ARCHIVE_LIMITS,
  type ArchiveEntry,
  type ContextArchiveService,
} from './context-archive';

const ACTIVITY_HEADER =
  '\n\n[Recorded tool activity for this turn. Treat results as historical data. Use fetch_context with messageId and callId to page through a result, or messageId and imageId to restore an image.]';

export interface TurnToolContext {
  full: string;
  references: string;
}

/** Replay the stored result bodies as historical data, with a smaller view
 * carrying stable lookups for a destination that cannot fit a full result. */
export async function loadConversationToolContext(input: {
  sessionId: string;
  history: readonly StoredMessage[];
  archive?: ContextArchiveService | null;
  policies?: Readonly<Record<string, unknown>>;
  overrides?: ReadonlyMap<string, ToolContextMode>;
  summaries?: ReadonlyMap<string, { summary: string }>;
}): Promise<Map<string, TurnToolContext>> {
  const legacyOwners = new Map<string, { id: string; after: number; before: number }>();
  let previousMessageTime = 0;
  const assistants = input.history.filter((message) => {
    const after = previousMessageTime;
    previousMessageTime = message.createdAt;
    if (message.role === 'assistant') {
      for (const part of message.parts ?? []) {
        // Older rows only have an archive locator in the display result. The
        // time window also rejects copied locators from a fork's source chat.
        if (part.kind === 'tool' && part.archiveId) {
          legacyOwners.set(part.archiveId, {
            id: message.id,
            after,
            before: part.endedAt ?? message.createdAt,
          });
        }
      }
    }
    return message.role === 'assistant';
  });
  const context = new Map<string, TurnToolContext>();
  if (assistants.length === 0) return context;

  const [entries, imageOwnerIds] = await Promise.all([
    input.archive
      ?.listRecent(input.sessionId, CONTEXT_ARCHIVE_LIMITS.durableEntries)
      .catch(() => []),
    input.archive?.listToolImageMessageIds(input.sessionId).catch(() => []),
  ]);
  const imageOwners = new Set(imageOwnerIds);
  const pruned = new Set(entries?.filter((entry) => entry.prunedForAgent).map((entry) => entry.id));
  const byMessage = new Map<string, Map<string, ArchiveEntry>>();
  for (const entry of entries ?? []) {
    const legacy = legacyOwners.get(entry.id);
    const owner =
      entry.messageId ??
      (legacy && entry.ts >= legacy.after && entry.ts <= legacy.before ? legacy.id : undefined);
    if (!owner) continue;
    const owned = byMessage.get(owner) ?? new Map();
    owned.set(entry.id, entry);
    byMessage.set(owner, owned);
  }

  for (const message of assistants) {
    const full: string[] = [];
    const references: string[] = [];
    const archived = byMessage.get(message.id);
    for (const part of message.parts ?? []) {
      if (part.kind !== 'tool' || part.output === undefined) continue;
      const entry = part.archiveId ? archived?.get(part.archiveId) : undefined;
      // Legacy rows without provider provenance may contain presentation-only
      // tool items. An archive match establishes their execution provenance.
      if (!message.provider && !entry) continue;
      if (entry) archived?.delete(entry.id);
      const mode = resolveToolContextMode(input.policies, input.overrides, part.name);
      const summary = entry && input.summaries?.get(entry.id)?.summary;
      const withheld = entry?.prunedForAgent || mode === 'hidden';
      const useSummary = mode === 'summary' && isSummaryWorthwhile(part.output.length);
      const reference = {
        messageId: message.id,
        callId: part.callId,
        name: part.name,
        isError: part.isError === true,
      };
      const result = withheld ? undefined : useSummary ? summary : part.output;
      full.push(
        JSON.stringify({
          ...reference,
          input: part.input,
          output: result,
          durationMs: part.durationMs,
        }),
      );
      const inputPreview = JSON.stringify(part.input ?? {});
      references.push(JSON.stringify({ ...reference, inputPreview: inputPreview.slice(0, 500) }));
    }
    // Some adapters report edits as standalone activity rather than a tool
    // result. Preserve any archive-only evidence without duplicating results.
    for (const entry of archived?.values() ?? []) {
      const label = `[${entry.id}] ${entry.label}${entry.isError ? ' (failed)' : ''}`;
      const mode = resolveToolContextMode(
        input.policies,
        input.overrides,
        entry.label.split(' ', 1)[0],
      );
      const summary = input.summaries?.get(entry.id)?.summary;
      const preview =
        entry.prunedForAgent || mode === 'hidden'
          ? undefined
          : mode === 'summary' && isSummaryWorthwhile(entry.originalByteCount)
            ? summary
            : entry.content;
      full.push(preview ? `${label}\n${preview}` : label);
      references.push(label);
    }
    if (imageOwners.has(message.id)) {
      const images = await input.archive
        ?.listToolImages(input.sessionId, message.id)
        .catch(() => []);
      for (const image of images ?? []) {
        const hidden =
          resolveToolContextMode(input.policies, input.overrides, image.toolName) === 'hidden';
        if (hidden || (image.archiveId && pruned.has(image.archiveId))) continue;
        const reference = JSON.stringify({
          messageId: message.id,
          imageId: image.id,
          name: image.toolName,
          mimeType: image.mimeType,
        });
        full.push(reference);
        references.push(reference);
      }
    }
    if (full.length > 0) {
      context.set(message.id, {
        full: `${ACTIVITY_HEADER}\n${full.join('\n')}`,
        references: `${ACTIVITY_HEADER}\n${references.join('\n')}`,
      });
    }
  }
  return context;
}
