// Mod+1..9 chat jumping: pick the project most on screen in the sidebar,
// then the nth most recent chat in it. Pure functions over plain rects and
// ids so the selection logic is unit-testable without a DOM.

export interface RectLike {
  top: number;
  bottom: number;
  height: number;
}

export interface ProjectVisibility {
  projectKey: string;
  rect: RectLike;
  /** Chat ids in sidebar display order (lineage-flattened, most recent first). */
  chatIds: readonly string[];
}

/** Minimum fraction of a project section that must be visible for it to win. */
export const MIN_VISIBLE_FRACTION = 0.25;

export function visibleHeight(rect: RectLike, container: RectLike): number {
  const top = Math.max(rect.top, container.top);
  const bottom = Math.min(rect.bottom, container.bottom);
  return Math.max(0, bottom - top);
}

/**
 * Pick the project whose section has the most visible height inside the
 * sidebar scroll container.
 *
 * A candidate needs at least MIN_VISIBLE_FRACTION of its own height visible,
 * unless it is the only candidate with any visibility at all, so a sliver
 * peeking at an edge does not steal the shortcut. Ties go to the project
 * containing the active chat, then to the first candidate in list order.
 * Returns null when nothing is visible (for example a hidden sidebar).
 */
export function pickMostVisibleProject<T extends ProjectVisibility>(
  candidates: readonly T[],
  container: RectLike,
  activeProjectKey?: string | null,
): T | null {
  const measured = candidates
    .map((candidate) => ({
      candidate,
      visible: visibleHeight(candidate.rect, container),
      fraction:
        candidate.rect.height > 0
          ? visibleHeight(candidate.rect, container) / candidate.rect.height
          : 0,
    }))
    .filter((entry) => entry.visible > 0);
  if (measured.length === 0) return null;

  const eligible = measured.filter((entry) => entry.fraction >= MIN_VISIBLE_FRACTION);
  const pool = eligible.length > 0 ? eligible : measured;
  // Exact ties are resolved toward the active chat's project; otherwise the
  // first candidate in sidebar order wins.
  let best = pool[0];
  for (const entry of pool.slice(1)) {
    if (entry.visible > best.visible) {
      best = entry;
    } else if (
      entry.visible === best.visible &&
      activeProjectKey &&
      entry.candidate.projectKey === activeProjectKey &&
      best.candidate.projectKey !== activeProjectKey
    ) {
      best = entry;
    }
  }
  return best.candidate;
}

/** The digit (1..9) picks the nth chat (1-based). Anything else is a no-op. */
export function chatIdForDigit(
  chatIds: readonly string[],
  digit: number,
  activeChatId?: string | null,
): string | null {
  if (!Number.isInteger(digit) || digit < 1 || digit > 9) return null;
  const target = chatIds[digit - 1];
  if (!target || target === activeChatId) return null;
  return target;
}

export interface JumpTargetEvent {
  key: string;
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  repeat: boolean;
  isComposing: boolean;
}

/**
 * The digit a Mod+digit press denotes, or null when the event is not one.
 * Mod is Ctrl on Windows/Linux and Cmd on macOS, but the caller passes the
 * already-resolved modifier booleans, so this stays platform agnostic:
 * exactly one primary modifier, no Shift or Alt (Shift+digit types symbols
 * on most layouts, and AltGr produces it for some characters).
 */
export function jumpDigitForEvent(e: JumpTargetEvent): number | null {
  if (e.repeat || e.isComposing) return null;
  if (e.shiftKey || e.altKey) return null;
  if (e.ctrlKey === e.metaKey) return null;
  const fromCode = /^Digit([1-9])$/.exec(e.code);
  if (fromCode) return Number(fromCode[1]);
  if (/^[1-9]$/.test(e.key)) return Number(e.key);
  return null;
}

export interface EditableTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
}

/** True when the event target is a text entry surface, where Mod+digit must
 *  not be stolen from the editor (some layouts and IMEs chord on it). */
export function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const t = target as EditableTargetLike;
  if (t.isContentEditable) return true;
  const tag = (t.tagName ?? '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}
