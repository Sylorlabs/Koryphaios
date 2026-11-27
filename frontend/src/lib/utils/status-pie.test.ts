import { describe, expect, it } from 'vitest';
import type { Session } from '@koryphaios/shared';
import {
  statusCategoryForAgentStatus,
  statusChartBackground,
  statusPieWedges,
  statusSliceCounts,
  type StatusSlice,
} from './status-pie';

const chat = (id: string): Session => ({
  id,
  title: `Chat ${id}`,
  workingDirectory: '/tmp/project',
  createdAt: 1,
  updatedAt: 2,
  messageCount: 0,
  totalTokensIn: 0,
  totalTokensOut: 0,
  totalCost: 0,
});

const slice = (key: StatusSlice['key'], count: number, color: string): StatusSlice => ({
  key,
  label: key,
  count,
  color,
});

describe('statusSliceCounts', () => {
  it('folds sessions into slices in the fixed display order and drops empty slices', () => {
    const slices = statusSliceCounts([chat('a'), chat('b'), chat('c')], (session) =>
      session.id === 'c' ? 'completed' : 'running',
    );
    expect(slices.map((entry) => [entry.key, entry.count])).toEqual([
      ['running', 2],
      ['completed', 1],
    ]);
  });

  it('keeps slices distinct even when they share a color', () => {
    // 'running' and 'cancelled' both render var(--color-text-muted); they are
    // still separate identities and must remain separate slices.
    const slices = statusSliceCounts([chat('a'), chat('b')], (session) =>
      session.id === 'a' ? 'running' : 'cancelled',
    );
    expect(slices).toHaveLength(2);
    expect(slices[0].color).toBe(slices[1].color);
    expect(new Set(slices.map((entry) => entry.key)).size).toBe(2);
  });
});

describe('statusPieWedges', () => {
  it('gives every wedge a unique stable key when statuses share a color', () => {
    // Regression: the sidebar keyed wedges by color, so a project with both a
    // running and a cancelled chat produced two 'var(--color-text-muted)'
    // keys and Svelte threw each_key_duplicate, crashing the whole app.
    const wedges = statusPieWedges([
      slice('running', 1, 'var(--color-text-muted)'),
      slice('cancelled', 1, 'var(--color-text-muted)'),
    ]);
    expect(wedges).toHaveLength(2);
    expect(wedges.map((wedge) => wedge.key)).toEqual(['running', 'cancelled']);
    expect(new Set(wedges.map((wedge) => wedge.key)).size).toBe(wedges.length);
    expect(wedges.every((wedge) => wedge.color === 'var(--color-text-muted)')).toBe(true);
  });

  it('returns no wedges for an empty slice list', () => {
    expect(statusPieWedges([])).toEqual([]);
    expect(statusPieWedges([slice('idle', 0, 'var(--color-surface-3)')])).toEqual([]);
  });

  it('draws a full circle for a single slice covering the whole pie', () => {
    const wedges = statusPieWedges([slice('completed', 4, 'var(--color-success)')]);
    expect(wedges).toHaveLength(1);
    expect(wedges[0].d).not.toContain(' L ');
    expect(wedges[0].d.match(/ A /g)).toHaveLength(2);
  });

  it('splits a multi-slice pie into arc paths', () => {
    const wedges = statusPieWedges([
      slice('failed', 1, 'var(--color-error)'),
      slice('completed', 3, 'var(--color-success)'),
    ]);
    expect(wedges).toHaveLength(2);
    for (const wedge of wedges) expect(wedge.d).toMatch(/^M 16 16 L /);
  });
});

describe('statusCategoryForAgentStatus', () => {
  it('maps agent statuses onto slice categories', () => {
    expect(statusCategoryForAgentStatus('streaming')).toBe('running');
    expect(statusCategoryForAgentStatus('error')).toBe('failed');
    expect(statusCategoryForAgentStatus('compacting')).toBe('compacting');
    expect(statusCategoryForAgentStatus('waiting')).toBe('waiting');
    expect(statusCategoryForAgentStatus('waiting_user')).toBe('waiting');
    expect(statusCategoryForAgentStatus('done')).toBe('completed');
    expect(statusCategoryForAgentStatus('idle')).toBe('idle');
  });
});

describe('statusChartBackground', () => {
  it('builds a conic gradient over the slices', () => {
    const background = statusChartBackground([
      slice('failed', 1, 'var(--color-error)'),
      slice('completed', 1, 'var(--color-success)'),
    ]);
    expect(background).toBe(
      'conic-gradient(var(--color-error) 0deg 180deg, var(--color-success) 180deg 360deg)',
    );
  });

  it('falls back to the empty surface token with no slices', () => {
    expect(statusChartBackground([])).toBe('var(--color-surface-3)');
  });
});
