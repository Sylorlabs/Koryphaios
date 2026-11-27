import type { AgentStatus, Session } from '@koryphaios/shared';

export type StatusSliceKey =
  | 'running'
  | 'failed'
  | 'compacting'
  | 'waiting'
  | 'completed'
  | 'cancelled'
  | 'idle';

export interface StatusSlice {
  key: StatusSliceKey;
  label: string;
  count: number;
  color: string;
}

export interface PieWedge {
  /** Render identity: the status slice key, never the presentation color —
   *  multiple statuses share a color (running and cancelled both use
   *  --color-text-muted), so keying a keyed block by color was the
   *  each_key_duplicate crash. */
  key: StatusSliceKey;
  d: string;
  color: string;
}

const STATUS_SLICE_SPECS: ReadonlyArray<{ key: StatusSliceKey; label: string; color: string }> = [
  { key: 'running', label: 'Running', color: 'var(--color-text-muted)' },
  { key: 'failed', label: 'Failed', color: 'var(--color-error)' },
  { key: 'compacting', label: 'Compacting', color: 'var(--color-warning)' },
  { key: 'waiting', label: 'Waiting', color: 'var(--color-accent)' },
  { key: 'completed', label: 'Completed', color: 'var(--color-success)' },
  { key: 'cancelled', label: 'Cancelled', color: 'var(--color-text-muted)' },
  { key: 'idle', label: 'Idle', color: 'var(--color-surface-3)' },
];

export function statusCategoryForAgentStatus(status: AgentStatus): StatusSliceKey {
  if (status === 'idle') return 'idle';
  if (status === 'error') return 'failed';
  if (status === 'compacting') return 'compacting';
  if (status === 'waiting' || status === 'waiting_user') return 'waiting';
  if (status === 'done') return 'completed';
  return 'running';
}

/** Count sessions into labeled slices in a fixed display order. The
 *  categorize callback owns the per-session lookup (live status, stopped
 *  overrides) so this stays a pure fold. */
export function statusSliceCounts(
  sessions: readonly Session[],
  categorize: (session: Session) => StatusSliceKey | null,
): StatusSlice[] {
  const counts: Record<StatusSliceKey, number> = {
    running: 0,
    failed: 0,
    compacting: 0,
    waiting: 0,
    completed: 0,
    cancelled: 0,
    idle: 0,
  };
  for (const session of sessions) {
    const category = categorize(session);
    if (category) counts[category] += 1;
  }
  return STATUS_SLICE_SPECS.map((spec) => ({ ...spec, count: counts[spec.key] })).filter(
    (slice) => slice.count > 0,
  );
}

export function statusPieWedges(slices: readonly StatusSlice[]): PieWedge[] {
  const total = slices.reduce((sum, slice) => sum + slice.count, 0);
  if (total === 0) return [];
  const cx = 16;
  const cy = 16;
  const r = 16;
  let offset = 0;
  return slices.map((slice) => {
    const start = (offset / total) * Math.PI * 2 - Math.PI / 2;
    offset += slice.count;
    const end = (offset / total) * Math.PI * 2 - Math.PI / 2;
    let d: string;
    if (end - start >= Math.PI * 2 - 1e-6) {
      d = `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${cx} ${cy + r} A ${r} ${r} 0 1 1 ${cx} ${cy - r} Z`;
    } else {
      const x1 = cx + r * Math.cos(start);
      const y1 = cy + r * Math.sin(start);
      const x2 = cx + r * Math.cos(end);
      const y2 = cy + r * Math.sin(end);
      const largeArc = end - start > Math.PI ? 1 : 0;
      d = `M ${cx} ${cy} L ${x1.toFixed(3)} ${y1.toFixed(3)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(3)} ${y2.toFixed(3)} Z`;
    }
    return { key: slice.key, d, color: slice.color };
  });
}

export function statusChartBackground(slices: readonly StatusSlice[]): string {
  if (slices.length === 0) return 'var(--color-surface-3)';
  const total = Math.max(
    1,
    slices.reduce((sum, slice) => sum + slice.count, 0),
  );
  let offset = 0;
  return `conic-gradient(${slices
    .map((slice) => {
      const start = (offset / total) * 360;
      offset += slice.count;
      return `${slice.color} ${start}deg ${(offset / total) * 360}deg`;
    })
    .join(', ')})`;
}
