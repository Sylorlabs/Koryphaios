import type { FeedEntryLocal } from '$lib/types';
import { estimateHtmlSandboxHeight } from './html-sandbox';

// Row height estimates for the chat transcripts.
//
// Why this exists: a virtualized transcript can only lay out rows it has
// actually rendered. Every row it has not rendered is placed from an estimate,
// so the distance between two messages the reader has scrolled between is an
// estimate too — and when those rows are finally rendered and measured, the
// transcript's true height changes. The size of that change is the glitch a
// reader scrolling through a long chat feels as: the scroll extent jumps, the
// browser re-clamps the scroll offset, and the content lurches.
//
// So the estimate has to be close, not merely cheap. A flat "a content row is
// 120px" is not: a one-line answer really is ~45px and a markdown response with
// a code block and a table is well over 1000px, so a flat estimate is wrong by
// an order of magnitude on both ends and the errors accumulate along the
// whole transcript. Estimating from the row's own content size brings that
// error down to roughly a line of text per row.
//
// The rates below are derived from the transcript's own typography
// (`.markdown-content`: 14px type at 1.7 line-height ≈ 24px per line) and the
// width the feed renders at (~88 characters per line). They are deliberately
// not refined by a factor learned from measurements as they arrive: a factor
// that shifts every unrendered row's estimate mid-scroll moves the transcript's
// true height by far more than the error it removes.

/** `.markdown-content` line box: 14px × 1.7. */
const LINE_HEIGHT = 24;
/** Characters that fit across the feed at its rendered width. */
const CHARS_PER_LINE = 88;
/** Sub-agent and tool transcripts render narrower than the manager feed. */
const NARROW_CHARS_PER_LINE = 68;
/** Tool output and reasoning panels are clamped, so they stop growing. */
const CLAMPED_MAX = 520;
/** A reasoning panel is a header button on its own, and only becomes the text
 *  once it is opened. */
const THINKING_COLLAPSED = 48;
/** Sub-agent activity renders inside `max-h-56`. */
const AGENT_GROUP_MAX = 288;
/** Nothing in a transcript row is taller than this; a clamp beats a wild guess. */
const ROW_MAX = 4000;

/**
 * Vertical margin + optional framed border overhead around one sandboxed HTML
 * iframe (.kory-html-frame) on top of its CSS height (16px default vertical
 * margin, 26px when framed).
 *
 * HTML fenced blocks can contain large `<style>` blocks and markup syntax that
 * contribute zero rendered lines, while auto-fitting to their content up to
 * `AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT`. Strip the fence and add each block's
 * content-based height estimate (sharing the same ceiling as `fitHtmlSandboxes`)
 * instead of counting raw source characters.
 */
const HTML_SANDBOX_CHROME_HEIGHT = 24;

/**
 * Matches a complete ```html / ```kory-html / ```html-sandbox fenced block so
 * its content can be excluded from the prose character count and accounted for
 * with its rendered iframe height.
 */
const HTML_FENCE_RE =
  /^```[ \t]*((?:html|kory-html|html-sandbox)\b[^\n]*)\n([\s\S]*?)^```[ \t]*$/gm;

/**
 * Remove html sandbox fenced blocks from raw markdown text and return both the
 * stripped text and the summed rendered iframe height for all removed blocks.
 */
function stripHtmlBlocks(text: string): { stripped: string; heightPx: number } {
  let heightPx = 0;
  const stripped = text.replace(HTML_FENCE_RE, (_match, info: string, body: string) => {
    const resolved = estimateHtmlSandboxHeight(info, body);
    heightPx += resolved + HTML_SANDBOX_CHROME_HEIGHT;
    return '';
  });
  return { stripped, heightPx };
}

function textLines(length: number, charsPerLine = CHARS_PER_LINE): number {
  return Math.ceil(length / charsPerLine);
}

function clamp(height: number): number {
  return Math.min(Math.max(height, 24), ROW_MAX);
}

/** Total text length of an entry, including the entries folded into a group. */
function contentLength(entry: FeedEntryLocal): number {
  if (typeof entry.text === 'string' && entry.text.length > 0) return entry.text.length;
  if (entry.entries && entry.entries.length > 0) {
    let total = 0;
    for (const child of entry.entries) total += contentLength(child);
    return total;
  }
  return 0;
}

function countEntries(entry: FeedEntryLocal): number {
  if (!entry.entries || entry.entries.length === 0) return 1;
  let total = 0;
  for (const child of entry.entries) total += countEntries(child);
  return total;
}

/**
 * Memoized content-row estimates keyed by the entry object.
 *
 * VirtualList's layout calls the estimator for every unmeasured row on every
 * measurement batch, which happens on each frame of a scroll. The content
 * branch strips HTML fences with a global regex, so redoing that for unchanged
 * text is wasted work on the scroll path. A WeakMap lets entries leave the
 * cache when the feed drops them, and the stored `rawText` is compared because
 * streaming mutates an entry's text in place.
 */
const contentEstimateCache = new WeakMap<FeedEntryLocal, { rawText: string; height: number }>();

/**
 * Estimated rendered height of one transcript row, in CSS pixels.
 *
 * Shared by the manager feed and the per-agent threads so both transcripts
 * describe the same rows the same way.
 */
export function estimateFeedHeight(entry: FeedEntryLocal): number {
  switch (entry.type) {
    case 'user_message':
      // A bubble: padding around the text, and fewer characters per line
      // because the bubble carries its own inset.
      return clamp(48 + textLines(contentLength(entry), NARROW_CHARS_PER_LINE) * LINE_HEIGHT);

    case 'content':
    case 'error':
    case 'system': {
      // Prose and code: paragraphs, lists and fenced blocks all wrap, and a
      // code block's lines are set a little tighter than prose.
      //
      // HTML sandbox fenced blocks auto-fit to their rendered content up to
      // `AUTO_FIT_MAX_HTML_SANDBOX_HEIGHT` rather than rendering raw HTML/CSS
      // source as prose. Counting raw source characters (including `<style>`
      // blocks and markup attributes) inflates the row estimate by thousands
      // of pixels and causes VirtualList scroll-compensation jumps. Strip the
      // fences first and sum each block's content-based height estimate instead.
      const rawText = typeof entry.text === 'string' ? entry.text : '';
      const cached = contentEstimateCache.get(entry);
      if (cached && cached.rawText === rawText) return cached.height;
      const { stripped, heightPx: htmlHeightPx } = stripHtmlBlocks(rawText);
      // Use stripped.length directly — when every character was inside an html
      // block, stripped is empty and proseLength is 0, which is correct. Never
      // fall back to contentLength here: that would re-introduce the full raw
      // length (including the html source) and undo the fix.
      const proseLength = stripped.length;
      const height = clamp(32 + textLines(proseLength) * LINE_HEIGHT + htmlHeightPx);
      contentEstimateCache.set(entry, { rawText, height });
      return height;
    }

    case 'thought':
    case 'thinking':
      // Collapsed, a reasoning panel is a single header button — the text is
      // not rendered at all, so its length says nothing about its height.
      // Estimating from the text made a long collapsed thought look like a
      // tall one, which put hundreds of phantom pixels into the transcript's
      // height for every one of them.
      if (entry.isCollapsed) return THINKING_COLLAPSED;
      return Math.min(CLAMPED_MAX, clamp(40 + textLines(contentLength(entry)) * 20));

    case 'tool_call':
      // A card header with the tool's arguments folded away.
      return clamp(64 + textLines(contentLength(entry), NARROW_CHARS_PER_LINE) * 18);

    case 'tool_result':
      // Output is rendered into a clamped, scrollable panel.
      return Math.min(
        CLAMPED_MAX,
        clamp(56 + textLines(contentLength(entry), NARROW_CHARS_PER_LINE) * 18),
      );

    case 'tool_group':
      // One card per folded call, sharing one clamped panel.
      return Math.min(
        CLAMPED_MAX,
        clamp(
          56 +
            countEntries(entry) * 44 +
            textLines(contentLength(entry), NARROW_CHARS_PER_LINE) * 14,
        ),
      );

    case 'agent_group':
      // Sub-agent groups render as a clamped summary inside `max-h-56`, never
      // as a full transcript dump, so they stay short no matter how much
      // they contain.
      return Math.min(
        AGENT_GROUP_MAX,
        clamp(96 + textLines(contentLength(entry), NARROW_CHARS_PER_LINE) * 16),
      );

    case 'compaction':
    case 'routing':
      return clamp(72);

    default:
      return clamp(40 + textLines(contentLength(entry)) * LINE_HEIGHT);
  }
}
