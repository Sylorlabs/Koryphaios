// Compare groups for the transcript's "Compare results" card.
//
// The backend groups attempts by `delegate_to_worker` `compare.groupId`, but no
// agent event carries that id to the frontend (agent.spawned has no group
// field, and the `critic_review` card does not name the group it ranked). The
// grouping is therefore built from what is frontend-visible:
//
//   - the manager's own `delegate_to_worker` tool calls: `input.compare.groupId`,
//     `input.model`, and the result header the host writes for a waited attempt,
//     `[compare <group> · attempt <n> · <routed model>]`;
//   - for wait:false attempts, the "Started background worker <id> in compare
//     group <group>" result, joined by agent id to the host continuation or a
//     `wait_for_agents` result (`Worker <id> (<status>, <model>).`);
//   - `request_critic_review` with `compareGroupId`, which attributes the next
//     `critic_review` card to that group.
//
// This only groups rows for display. It never reorders, merges or hides a
// transcript row: the card renders after the row that finished the group.

import type { FeedEntryLocal } from '$lib/types';
import { normalizeToolName } from './tool-presentation';

export type CompareAttemptStatus = 'running' | 'background' | 'completed' | 'failed' | 'cancelled';

export interface CompareAttemptView {
  callId: string;
  attempt: number | null;
  agentId?: string;
  requestedModel?: string;
  routedModel?: string;
  status: CompareAttemptStatus;
  durationMs: number | null;
  summary: string;
}

export interface CompareCriticView {
  status: 'running' | 'completed' | 'failed';
  outcome?: string;
  ranking: string;
}

export interface CompareGroupView {
  groupId: string;
  task?: string;
  attempts: CompareAttemptView[];
  critic?: CompareCriticView;
  /** Every attempt is terminal. */
  finished: boolean;
  /** Top-level feed row after which the card renders. */
  anchorId: string;
}

const GROUP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const HEADER_RE = /^\[compare ([^\]]+?) · attempt (\d+) · ([^\]]+)\]\n?/;
const BACKGROUND_RE = /^Started background worker (\S+?) in compare group (\S+?)\./;
const WORKER_LINE_RE = /Worker (\S+) \((completed|failed|cancelled)(?:, ([^)\n]+))?\)\.\n/g;
const SUMMARY_CHARS = 320;
const RANKING_CHARS = 1200;
const TERMINAL = new Set<CompareAttemptStatus>(['completed', 'failed', 'cancelled']);

interface ToolMeta {
  toolCall?: { id?: string; name?: string; input?: Record<string, unknown> };
  toolResult?: {
    callId?: string;
    name?: string;
    output?: unknown;
    isError?: boolean;
    durationMs?: number;
    criticOutcome?: string;
  };
}

function toolMeta(entry: FeedEntryLocal): ToolMeta {
  return (entry.metadata ?? {}) as ToolMeta;
}

function toolName(entry: FeedEntryLocal): string {
  const meta = toolMeta(entry);
  return normalizeToolName(meta.toolCall?.name ?? meta.toolResult?.name ?? '');
}

function outputText(entry: FeedEntryLocal): string {
  const output = toolMeta(entry).toolResult?.output;
  return typeof output === 'string' ? output : '';
}

function hasResult(entry: FeedEntryLocal): boolean {
  return entry.type === 'tool_result' || toolMeta(entry).toolResult !== undefined;
}

export function normalizeGroupId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return GROUP_ID_RE.test(trimmed) ? trimmed : undefined;
}

export function summarize(text: string, limit = SUMMARY_CHARS): string {
  const collapsed = text
    .replace(/^WORKER_FAILED:?\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return collapsed.length > limit ? `${collapsed.slice(0, limit - 1).trimEnd()}…` : collapsed;
}

/** Worker blocks in a host continuation or a wait_for_agents result. */
export function parseWorkerResults(text: string): Array<{
  agentId: string;
  status: 'completed' | 'failed' | 'cancelled';
  model?: string;
  body: string;
}> {
  const matches = [...text.matchAll(WORKER_LINE_RE)];
  return matches.map((match, index) => {
    const start = (match.index ?? 0) + match[0].length;
    const end =
      index + 1 < matches.length ? (matches[index + 1].index ?? text.length) : text.length;
    const body = text
      .slice(start, end)
      .replace(/^Task: .*\n?/, '')
      .replace(/\nCall request_critic_review with compareGroupId[\s\S]*$/, '')
      .replace(/\n+Compare group [\s\S]*$/, '')
      .replace(/\n+Still running \([\s\S]*$/, '');
    return {
      agentId: match[1],
      status: match[2] as 'completed' | 'failed' | 'cancelled',
      ...(match[3] ? { model: match[3].trim() } : {}),
      body,
    };
  });
}

function* walk(
  entries: readonly FeedEntryLocal[],
): Generator<{ entry: FeedEntryLocal; anchorId: string }> {
  for (const top of entries) {
    yield { entry: top, anchorId: top.id };
    for (const child of top.entries ?? []) yield { entry: child, anchorId: top.id };
  }
}

export function collectCompareGroups(entries: readonly FeedEntryLocal[]): CompareGroupView[] {
  const groups = new Map<string, CompareGroupView>();
  const byAgent = new Map<string, { group: CompareGroupView; attempt: CompareAttemptView }>();
  let pendingCriticGroup: string | undefined;
  let activeCritic: { group: CompareGroupView; callId: string } | undefined;

  for (const { entry, anchorId } of walk(entries)) {
    const name = toolName(entry);
    const meta = toolMeta(entry);

    if (name === 'delegate_to_worker') {
      const input = meta.toolCall?.input ?? {};
      const groupId = normalizeGroupId(
        (input.compare as { groupId?: unknown } | undefined)?.groupId,
      );
      if (!groupId) continue;
      const group = groups.get(groupId) ?? {
        groupId,
        attempts: [],
        finished: false,
        anchorId,
        ...(typeof input.task === 'string' ? { task: input.task } : {}),
      };
      groups.set(groupId, group);
      const output = outputText(entry);
      const header = HEADER_RE.exec(output);
      const background = BACKGROUND_RE.exec(output);
      const failed =
        meta.toolResult?.isError === true || /^(\[compare [^\]]*\]\n)?WORKER_FAILED/.test(output);
      const status: CompareAttemptStatus = !hasResult(entry)
        ? 'running'
        : background && !failed
          ? 'background'
          : failed
            ? 'failed'
            : 'completed';
      const duration = meta.toolResult?.durationMs;
      const attempt: CompareAttemptView = {
        callId: meta.toolCall?.id ?? meta.toolResult?.callId ?? entry.id,
        attempt: header ? Number(header[2]) : null,
        ...(typeof input.model === 'string' && input.model.trim()
          ? { requestedModel: input.model.trim() }
          : {}),
        ...(header ? { routedModel: header[3].trim() } : {}),
        ...(background ? { agentId: background[1] } : {}),
        status,
        durationMs:
          status === 'completed' || status === 'failed'
            ? typeof duration === 'number' &&
              Number.isFinite(duration) &&
              duration > 0 &&
              !entry.durationUnknown
              ? duration
              : null
            : null,
        summary:
          status === 'completed' || status === 'failed'
            ? summarize(output.replace(HEADER_RE, ''))
            : '',
      };
      const existing = group.attempts.findIndex((a) => a.callId === attempt.callId);
      if (existing >= 0) group.attempts[existing] = attempt;
      else group.attempts.push(attempt);
      if (attempt.agentId) byAgent.set(attempt.agentId, { group, attempt });
      group.anchorId = anchorId;
      continue;
    }

    if (name === 'request_critic_review') {
      pendingCriticGroup = normalizeGroupId(meta.toolCall?.input?.compareGroupId);
      continue;
    }

    if (name === 'critic_review') {
      const callId = meta.toolCall?.id ?? meta.toolResult?.callId ?? entry.id;
      const group =
        activeCritic?.callId === callId
          ? activeCritic.group
          : pendingCriticGroup
            ? groups.get(pendingCriticGroup)
            : undefined;
      if (!group) continue;
      pendingCriticGroup = undefined;
      activeCritic = { group, callId };
      const output = outputText(entry);
      group.critic = {
        status: !hasResult(entry) ? 'running' : meta.toolResult?.isError ? 'failed' : 'completed',
        ...(meta.toolResult?.criticOutcome ? { outcome: meta.toolResult.criticOutcome } : {}),
        ranking: summarize(output, RANKING_CHARS),
      };
      group.anchorId = anchorId;
      continue;
    }

    // Background attempts finish in a host continuation or a wait_for_agents result.
    const text = name === 'wait_for_agents' ? outputText(entry) : name ? '' : (entry.text ?? '');
    if (!text || !text.includes('Worker ')) continue;
    for (const result of parseWorkerResults(text)) {
      const hit = byAgent.get(result.agentId);
      if (!hit) continue;
      hit.attempt.status = result.status;
      if (result.model) hit.attempt.routedModel = result.model;
      hit.attempt.summary = summarize(result.body);
      hit.group.anchorId = anchorId;
    }
  }

  for (const group of groups.values()) {
    group.finished =
      group.attempts.length > 0 && group.attempts.every((a) => TERMINAL.has(a.status));
    group.attempts.sort(
      (a, b) => (a.attempt ?? Number.MAX_SAFE_INTEGER) - (b.attempt ?? Number.MAX_SAFE_INTEGER),
    );
  }
  return [...groups.values()];
}

/** Finished groups keyed by the feed row they render after. */
export function compareCardsByAnchor(
  entries: readonly FeedEntryLocal[],
): Map<string, CompareGroupView[]> {
  const out = new Map<string, CompareGroupView[]>();
  for (const group of collectCompareGroups(entries)) {
    if (!group.finished) continue;
    const list = out.get(group.anchorId) ?? [];
    list.push(group);
    out.set(group.anchorId, list);
  }
  return out;
}
