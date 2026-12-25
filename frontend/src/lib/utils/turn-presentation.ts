import type { FeedEntryLocal } from '$lib/types';

export interface WorkedSummaryRow {
  id: string;
  kind: 'worked_summary';
  turnKey: string;
  durationMs?: number;
  timeUnknown?: boolean;
  stepCount: number;
  summaryText: string;
  detailText: string;
  expanded: boolean;
  timestamp: number;
  hiddenRowIds: string[];
}

export interface ResponseCheckpoint {
  id: string;
  turnKey: string;
  rowId: string;
  index: number;
  preview: string;
  promptPreview?: string;
  timestamp: number;
  timeUnknown?: boolean;
  workedDurationMs?: number;
  workedLabel?: string;
}

export type DisplayFeedItem =
  | { id: string; kind: 'entry'; entry: FeedEntryLocal; originalIndex: number }
  | WorkedSummaryRow;

export interface TurnDisplayModel {
  items: DisplayFeedItem[];
  checkpoints: ResponseCheckpoint[];
  /** Maps a collapsed work row's id to its owning WorkedSummaryRow id. */
  hiddenRowToSummaryId: Map<string, string>;
  /** Maps a collapsed work row's id to its owning turnKey (for auto-expand on focus). */
  hiddenRowToTurnKey: Map<string, string>;
}

const WORK_ENTRY_TYPES = new Set<FeedEntryLocal['type']>([
  'thinking',
  'tool_call',
  'tool_result',
  'tool_group',
  'agent_group',
  'thought',
  'routing',
  'skill',
]);

const ACTIVITY_AFTER_TEXT_TYPES = new Set<FeedEntryLocal['type']>([
  'thinking',
  'tool_call',
  'tool_result',
  'tool_group',
  'agent_group',
]);

/**
 * Tool names that only load passive guidance into context. `type: 'skill'`
 * rows (auto-loaded skills from `kory.skill`) and explicit `skill` /
 * `load_skill_detail` tool calls are context injection, not work the agent
 * performed, so they never justify a "Worked for …" bar on their own.
 * Names are normalised the same way `tool-presentation.ts` does it
 * (namespace prefixes stripped, snake_case) — kept local so this module
 * stays free of store imports.
 */
const SKILL_LOAD_TOOL_NAMES = new Set(['skill', 'load_skill', 'load_skill_detail']);

function normalizeTurnToolName(name: string): string {
  const bare =
    name
      .trim()
      .replace(/^freebuff_sandbox__/, '')
      .replace(/^mcp__.+?__/, '')
      .replace(/^.*kory__/, '')
      .split(/[./]/)
      .pop() ?? '';
  return bare
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase();
}

function asInputRecord(value: unknown): Record<string, unknown> | undefined {
  let parsed: unknown = value;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return undefined;
    }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
}

function collectDispatcherDestinations(record: Record<string, unknown>, out: string[]): void {
  for (const key of ['tool_name', 'toolName', 'ToolName', 'tool']) {
    const value = record[key];
    if (typeof value === 'string' && value) out.push(value);
  }
  // MCP dispatchers nest the real destination inside arguments/args.
  for (const key of ['arguments', 'args', 'Arguments']) {
    const nested = asInputRecord(record[key]);
    if (nested) collectDispatcherDestinations(nested, out);
  }
}

function isSkillLoadToolEntry(entry: FeedEntryLocal): boolean {
  if (entry.type === 'skill') return true;
  const meta = entry.metadata;
  const call = meta?.toolCall as { name?: unknown; input?: unknown } | undefined;
  const result = meta?.toolResult as { name?: unknown } | undefined;
  const candidates: string[] = [];
  if (typeof call?.name === 'string' && call.name) candidates.push(call.name);
  if (typeof result?.name === 'string' && result.name) candidates.push(result.name);
  for (const input of [call?.input, meta?.toolInputPreview]) {
    const record = asInputRecord(input);
    if (record) collectDispatcherDestinations(record, candidates);
  }
  return candidates.some((name) => SKILL_LOAD_TOOL_NAMES.has(normalizeTurnToolName(name)));
}

/** A step counts as real work only if an actual tool (or sub-agent) ran. */
function entryHasRealWork(entry: FeedEntryLocal): boolean {
  switch (entry.type) {
    case 'tool_call':
    case 'tool_result':
      return !isSkillLoadToolEntry(entry);
    case 'tool_group':
      // A group with no recorded children is an opaque tool step: real.
      return entry.entries && entry.entries.length > 0
        ? entry.entries.some(entryHasRealWork)
        : true;
    case 'agent_group':
      return true;
    default:
      // thinking / thought / routing / skill rows are passive context or
      // reasoning, never work on their own.
      return false;
  }
}

function hasRealToolWork(entries: readonly FeedEntryLocal[]): boolean {
  return entries.some(entryHasRealWork);
}

function countRealToolSteps(entry: FeedEntryLocal): number {
  switch (entry.type) {
    case 'tool_call':
    case 'tool_result':
      return isSkillLoadToolEntry(entry) ? 0 : 1;
    case 'tool_group':
      return entry.entries && entry.entries.length > 0
        ? entry.entries.reduce((sum, child) => sum + countRealToolSteps(child), 0)
        : 1;
    default:
      return 0;
  }
}

/**
 * Format a positive millisecond duration for the "Worked for ..." summary label.
 * Returns undefined when the duration is missing, non-finite, or non-positive.
 */
export function formatWorkedDuration(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined;
  if (ms < 1000) return '<1s';
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const remSeconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return remSeconds > 0 ? `${totalMinutes}m ${remSeconds}s` : `${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

/**
 * Produce a clean single-line text snippet for checkpoint hover previews.
 */
export function extractCheckpointPreview(text: string | undefined, maxChars = 112): string {
  if (!text) return '';
  const cleaned = text
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '[image]')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  const slice = cleaned.slice(0, maxChars - 1);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace > maxChars * 0.55 ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}…`;
}

interface TurnMeta {
  turnKey?: string;
  turnCompleted: boolean;
  turnCompletedAt?: number;
}

function readTurnMeta(entry: FeedEntryLocal): TurnMeta {
  const meta = entry.metadata;
  const directTurnId = typeof meta?.turnMessageId === 'string' && meta.turnMessageId
    ? meta.turnMessageId
    : undefined;
  const directCompleted = meta?.turnCompleted === true;
  const directCompletedAt =
    typeof meta?.turnCompletedAt === 'number' && Number.isFinite(meta.turnCompletedAt)
      ? meta.turnCompletedAt
      : undefined;

  if (directTurnId) {
    return {
      turnKey: directTurnId,
      turnCompleted: directCompleted,
      turnCompletedAt: directCompletedAt,
    };
  }

  // Grouped ephemeral tools carry turn metadata on their child entries.
  if (entry.type === 'tool_group' && entry.entries && entry.entries.length > 0) {
    for (const child of entry.entries) {
      const childMeta = readTurnMeta(child);
      if (childMeta.turnKey) return childMeta;
    }
  }

  // Legacy persisted assistant messages (no parts) carry messageId + turnCompleted.
  if (entry.type === 'content' && directCompleted) {
    const legacyId =
      typeof meta?.messageId === 'string' && meta.messageId ? meta.messageId : entry.id;
    return {
      turnKey: legacyId,
      turnCompleted: true,
      turnCompletedAt: directCompletedAt,
    };
  }

  return { turnCompleted: false };
}

function hasVisibleFinalResponseBody(entry: FeedEntryLocal): boolean {
  if (entry.type !== 'content') return false;
  if (entry.metadata?.isSubAgent === true) return false;
  if (typeof entry.text === 'string' && entry.text.trim().length > 0) return true;
  const attachments = entry.metadata?.attachments;
  return Array.isArray(attachments) && attachments.length > 0;
}

function earliestTimestamp(entry: FeedEntryLocal): number | undefined {
  let min: number | undefined;
  const consider = (value: unknown) => {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      min = min === undefined ? value : Math.min(min, value);
    }
  };
  if (entry.timeUnknown !== true) {
    consider(entry.thinkingStartedAt);
    consider(entry.timestamp);
  }
  if (entry.entries) {
    for (const child of entry.entries) {
      consider(earliestTimestamp(child));
    }
  }
  return min;
}

function latestTimestamp(entry: FeedEntryLocal): number | undefined {
  let max: number | undefined;
  const consider = (value: unknown) => {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      max = max === undefined ? value : Math.max(max, value);
    }
  };
  if (entry.timeUnknown !== true) {
    consider(entry.timestamp);
    if (
      typeof entry.timestamp === 'number' &&
      typeof entry.durationMs === 'number' &&
      entry.durationMs > 0
    ) {
      consider(entry.timestamp + entry.durationMs);
    }
  }
  if (entry.entries) {
    for (const child of entry.entries) {
      consider(latestTimestamp(child));
    }
  }
  return max;
}

function sumKnownDurationMs(entries: readonly FeedEntryLocal[]): number {
  let total = 0;
  for (const entry of entries) {
    if (entry.durationUnknown === true || entry.timeUnknown === true) continue;
    if (entry.entries && entry.entries.length > 0) {
      total += sumKnownDurationMs(entry.entries);
      continue;
    }
    if (typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs) && entry.durationMs > 0) {
      total += entry.durationMs;
      continue;
    }
    const toolResult = entry.metadata?.toolResult as { durationMs?: unknown; timeUnknown?: unknown } | undefined;
    if (
      toolResult &&
      toolResult.timeUnknown !== true &&
      typeof toolResult.durationMs === 'number' &&
      Number.isFinite(toolResult.durationMs) &&
      toolResult.durationMs > 0
    ) {
      total += toolResult.durationMs;
    }
  }
  return total;
}

function computeWorkedDurationMs(
  workEntries: readonly FeedEntryLocal[],
  finalEntry: FeedEntryLocal,
  turnCompletedAt?: number,
): { durationMs?: number; timeUnknown: boolean } {
  const allTimeUnknown =
    finalEntry.timeUnknown === true && workEntries.every((entry) => entry.timeUnknown === true);
  if (allTimeUnknown) {
    return { durationMs: undefined, timeUnknown: true };
  }

  let startAt: number | undefined;
  let endAt: number | undefined;
  for (const entry of workEntries) {
    const earliest = earliestTimestamp(entry);
    if (earliest !== undefined) startAt = startAt === undefined ? earliest : Math.min(startAt, earliest);
    const latest = latestTimestamp(entry);
    if (latest !== undefined) endAt = endAt === undefined ? latest : Math.max(endAt, latest);
  }

  if (turnCompletedAt !== undefined && Number.isFinite(turnCompletedAt) && turnCompletedAt > 0) {
    endAt = endAt === undefined ? turnCompletedAt : Math.max(endAt, turnCompletedAt);
  } else if (finalEntry.timeUnknown !== true && finalEntry.timestamp > 0) {
    endAt = endAt === undefined ? finalEntry.timestamp : Math.max(endAt, finalEntry.timestamp);
  }

  if (startAt !== undefined && endAt !== undefined && endAt > startAt) {
    return { durationMs: endAt - startAt, timeUnknown: false };
  }

  const summed = sumKnownDurationMs(workEntries);
  if (summed > 0) {
    return { durationMs: summed, timeUnknown: false };
  }

  return { durationMs: undefined, timeUnknown: finalEntry.timeUnknown === true };
}

function summarizeWorkBreakdown(workEntries: readonly FeedEntryLocal[]): {
  stepCount: number;
  detailText: string;
} {
  let thoughts = 0;
  let tools = 0;
  let agents = 0;
  let updates = 0;

  for (const entry of workEntries) {
    switch (entry.type) {
      case 'thinking':
        thoughts++;
        break;
      case 'tool_call':
      case 'tool_result':
        tools += countRealToolSteps(entry);
        break;
      case 'tool_group':
        tools += countRealToolSteps(entry);
        break;
      case 'agent_group':
        agents++;
        break;
      case 'content':
        updates++;
        break;
      default:
        break;
    }
  }

  const parts: string[] = [];
  if (thoughts > 0) parts.push(`${thoughts} ${thoughts === 1 ? 'thought' : 'thoughts'}`);
  if (tools > 0) parts.push(`${tools} ${tools === 1 ? 'tool' : 'tools'}`);
  if (agents > 0) parts.push(`${agents} ${agents === 1 ? 'agent' : 'agents'}`);
  if (updates > 0) parts.push(`${updates} ${updates === 1 ? 'update' : 'updates'}`);

  const stepCount = thoughts + tools + agents + updates || workEntries.length;
  const detailText =
    parts.length > 0 ? parts.join(' · ') : `${stepCount} ${stepCount === 1 ? 'step' : 'steps'}`;
  return { stepCount, detailText };
}

interface IndexedEntry {
  entry: FeedEntryLocal;
  originalIndex: number;
  meta: TurnMeta;
}

/**
 * Transform the grouped feed into display items with:
 * 1. Completed turns' intermediate work collapsed behind a "Worked for <duration>" row
 *    above their final response (expandable per turn via `expandedWorkedIds`).
 * 2. Checkpoints pointing strictly to completed final responses (never mid-turn
 *    commentary before tool calls and never in-flight streaming turns).
 */
export function buildTurnDisplayModel(
  entries: readonly FeedEntryLocal[],
  expandedWorkedIds: ReadonlySet<string>,
): TurnDisplayModel {
  const items: DisplayFeedItem[] = [];
  const checkpoints: ResponseCheckpoint[] = [];
  const hiddenRowToSummaryId = new Map<string, string>();
  const hiddenRowToTurnKey = new Map<string, string>();

  let lastPromptPreview: string | undefined;

  const processSegment = (segment: IndexedEntry[]) => {
    if (segment.length === 0) return;

    // Collect distinct completed turn keys in order of appearance within this segment.
    const completedTurnOrder: string[] = [];
    const completedTurnSet = new Set<string>();
    const completedTurnLastIdx = new Map<string, number>();
    const completedTurnCompletedAt = new Map<string, number>();

    for (let i = 0; i < segment.length; i++) {
      const { meta } = segment[i];
      if (!meta.turnKey || !meta.turnCompleted) continue;
      if (!completedTurnSet.has(meta.turnKey)) {
        completedTurnSet.add(meta.turnKey);
        completedTurnOrder.push(meta.turnKey);
      }
      completedTurnLastIdx.set(meta.turnKey, i);
      if (meta.turnCompletedAt !== undefined) {
        completedTurnCompletedAt.set(meta.turnKey, meta.turnCompletedAt);
      }
    }

    if (completedTurnOrder.length === 0) {
      for (const item of segment) {
        items.push({
          id: item.entry.id,
          kind: 'entry',
          entry: item.entry,
          originalIndex: item.originalIndex,
        });
      }
      return;
    }

    let cursor = 0;
    for (const turnKey of completedTurnOrder) {
      const lastIdx = completedTurnLastIdx.get(turnKey)!;
      if (lastIdx < cursor) continue;

      // Find the final response row for this completed turn:
      // the last content row belonging to this turn (with a visible body) that has
      // NO subsequent thinking/tool/agent activity inside the turn.
      let finalIdx = -1;
      for (let i = lastIdx; i >= cursor; i--) {
        const candidate = segment[i];
        if (
          candidate.meta.turnKey === turnKey &&
          hasVisibleFinalResponseBody(candidate.entry)
        ) {
          finalIdx = i;
          break;
        }
        // If there is work activity after any earlier text row, earlier text was
        // mid-turn commentary ("saying something out loud"), not a final response.
        if (ACTIVITY_AFTER_TEXT_TYPES.has(candidate.entry.type)) {
          break;
        }
      }

      if (finalIdx < 0) {
        // Turn completed without a trailing final response (e.g. stopped mid-tools).
        for (let i = cursor; i <= lastIdx; i++) {
          const row = segment[i];
          items.push({
            id: row.entry.id,
            kind: 'entry',
            entry: row.entry,
            originalIndex: row.originalIndex,
          });
        }
        cursor = lastIdx + 1;
        continue;
      }

      // Find where this turn's collapsible work starts within [cursor .. finalIdx - 1].
      // Include work rows belonging to this turn OR unattributed turn-scoped work
      // (sub-agents, ephemeral thoughts, routing/skill rows) between cursor and finalIdx.
      let workStartIdx = -1;
      for (let i = cursor; i < finalIdx; i++) {
        const row = segment[i];
        const belongsToOtherTurn =
          row.meta.turnKey !== undefined && row.meta.turnKey !== turnKey;
        if (belongsToOtherTurn) continue;
        if (
          WORK_ENTRY_TYPES.has(row.entry.type) ||
          (row.meta.turnKey === turnKey && row.entry.type === 'content')
        ) {
          workStartIdx = i;
          break;
        }
      }

      // Emit any leading rows before workStartIdx (or before finalIdx if no work).
      const prefixEnd = workStartIdx >= 0 ? workStartIdx : finalIdx;
      for (let i = cursor; i < prefixEnd; i++) {
        const row = segment[i];
        items.push({
          id: row.entry.id,
          kind: 'entry',
          entry: row.entry,
          originalIndex: row.originalIndex,
        });
      }

      const finalRow = segment[finalIdx];
      const turnCompletedAt = completedTurnCompletedAt.get(turnKey);
      let workedDurationMs: number | undefined;
      let workedLabel: string | undefined;

      if (workStartIdx >= 0 && workStartIdx < finalIdx) {
        const workSlice = segment.slice(workStartIdx, finalIdx);
        const workEntries = workSlice.map((item) => item.entry);
        // "Worked for …" means real tool/agent work ran this turn. A turn
        // whose only pre-answer rows are passive (auto-loaded skill rows,
        // skill-load tool calls, routing, or reasoning alone) stays
        // un-collapsed with its rows visible — a bare "yo" answer never
        // gets a worked bar, whatever the wall-clock latency was.
        const showWorkedBar = hasRealToolWork(workEntries);
        const { durationMs, timeUnknown } = showWorkedBar
          ? computeWorkedDurationMs(
              workEntries,
              finalRow.entry,
              turnCompletedAt,
            )
          : { durationMs: undefined, timeUnknown: false };
        const formatted = showWorkedBar ? formatWorkedDuration(durationMs) : undefined;
        const summaryText = formatted ? `Worked for ${formatted}` : 'Worked';
        const { stepCount, detailText } = summarizeWorkBreakdown(workEntries);
        const expanded = expandedWorkedIds.has(turnKey);
        const summaryId = `worked-${turnKey}`;
        const hiddenRowIds = workEntries.map((entry) => entry.id);

        if (showWorkedBar) {
          workedDurationMs = durationMs;
          workedLabel = summaryText;

          items.push({
            id: summaryId,
            kind: 'worked_summary',
            turnKey,
            durationMs,
            timeUnknown,
            stepCount,
            summaryText,
            detailText,
            expanded,
            timestamp: workEntries[0].timestamp,
            hiddenRowIds,
          });

          if (expanded) {
            for (const row of workSlice) {
              items.push({
                id: row.entry.id,
                kind: 'entry',
                entry: row.entry,
                originalIndex: row.originalIndex,
              });
            }
          } else {
            for (const hiddenId of hiddenRowIds) {
              hiddenRowToSummaryId.set(hiddenId, summaryId);
              hiddenRowToTurnKey.set(hiddenId, turnKey);
            }
          }
        } else {
          // No real work: emit the pre-answer rows as ordinary entries so a
          // passive skill row (or a reasoning row) stays visible and the
          // turn reads as a plain conversation turn.
          for (const row of workSlice) {
            items.push({
              id: row.entry.id,
              kind: 'entry',
              entry: row.entry,
              originalIndex: row.originalIndex,
            });
          }
        }
      }

      // Emit the final response row itself.
      items.push({
        id: finalRow.entry.id,
        kind: 'entry',
        entry: finalRow.entry,
        originalIndex: finalRow.originalIndex,
      });

      // Emit any trailing non-work rows (e.g. a system notice) belonging to this turn.
      for (let i = finalIdx + 1; i <= lastIdx; i++) {
        const row = segment[i];
        items.push({
          id: row.entry.id,
          kind: 'entry',
          entry: row.entry,
          originalIndex: row.originalIndex,
        });
      }

      // Register the final response checkpoint.
      checkpoints.push({
        id: `checkpoint-${turnKey}`,
        turnKey,
        rowId: finalRow.entry.id,
        index: checkpoints.length + 1,
        preview: extractCheckpointPreview(finalRow.entry.text) || 'Response',
        promptPreview: lastPromptPreview,
        timestamp: turnCompletedAt ?? finalRow.entry.timestamp,
        timeUnknown: finalRow.entry.timeUnknown === true,
        workedDurationMs,
        workedLabel,
      });

      cursor = lastIdx + 1;
    }

    // Emit any remaining rows after the last completed turn (e.g. an in-flight turn).
    for (let i = cursor; i < segment.length; i++) {
      const row = segment[i];
      items.push({
        id: row.entry.id,
        kind: 'entry',
        entry: row.entry,
        originalIndex: row.originalIndex,
      });
    }
  };

  let currentSegment: IndexedEntry[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.type === 'user_message') {
      processSegment(currentSegment);
      currentSegment = [];
      items.push({
        id: entry.id,
        kind: 'entry',
        entry,
        originalIndex: i,
      });
      const prompt = extractCheckpointPreview(entry.text, 80);
      lastPromptPreview = prompt || undefined;
      continue;
    }
    currentSegment.push({
      entry,
      originalIndex: i,
      meta: readTurnMeta(entry),
    });
  }
  processSegment(currentSegment);

  return {
    items,
    checkpoints,
    hiddenRowToSummaryId,
    hiddenRowToTurnKey,
  };
}
