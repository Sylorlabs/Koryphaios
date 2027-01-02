// Fork points for transcript rows. A persisted row forks at its own message id.
// A failed turn's error row has none, so it forks at the last persisted message
// shown before it (the failed turn's own user message, when that was stored).
// This is a lookup over the rows already displayed, never a re-ordering of them.

interface AnchorRow {
  id: string;
  type: string;
  metadata?: Record<string, unknown> | null;
}

function ownMessageId(row: AnchorRow): string | undefined {
  const id = row.metadata?.messageId;
  return typeof id === 'string' && id ? id : undefined;
}

/** Error row id → the message id "Fork from here" should use for it. */
export function forkAnchorsForFailedRows(rows: readonly AnchorRow[]): Map<string, string> {
  const anchors = new Map<string, string>();
  let lastMessageId: string | undefined;
  for (const row of rows) {
    const own = ownMessageId(row);
    if (own) {
      lastMessageId = own;
      continue;
    }
    if (row.type === 'error' && lastMessageId) anchors.set(row.id, lastMessageId);
  }
  return anchors;
}

/** The displayed row that shows `messageId` (its own id or one of its variants). */
export function rowIdForMessage(rows: readonly AnchorRow[], messageId: string): string | undefined {
  for (const row of rows) {
    if (ownMessageId(row) === messageId) return row.id;
    const variants = row.metadata?.responseVariants;
    if (Array.isArray(variants) && variants.some((variant) => variant?.id === messageId)) {
      return row.id;
    }
  }
  return undefined;
}
