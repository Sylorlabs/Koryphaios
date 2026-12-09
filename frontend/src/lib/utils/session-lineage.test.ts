import { describe, expect, it } from 'vitest';
import {
  buildLineageRows,
  lineageKind,
  lineageParentId,
  MAX_LINEAGE_DEPTH,
} from './session-lineage';

type S = {
  id: string;
  workingDirectory?: string;
  forkedFromSessionId?: string;
  createdByAgent?: { sessionId: string; agentId: string };
};

const P = '/projects/one';

function chat(id: string, extra: Partial<S> = {}): S {
  return { id, workingDirectory: P, ...extra };
}

function shape(rows: ReturnType<typeof buildLineageRows<S>>) {
  return rows.map((row) => `${'-'.repeat(row.depth)}${row.session.id}`);
}

describe('session lineage', () => {
  it('names the kind and parent of forks and agent-created chats', () => {
    expect(lineageKind(chat('a'))).toBeNull();
    expect(lineageKind(chat('f', { forkedFromSessionId: 'a' }))).toBe('fork');
    expect(lineageKind(chat('g', { createdByAgent: { sessionId: 'a', agentId: 'kory' } }))).toBe(
      'agent',
    );
    expect(
      lineageParentId(chat('g', { createdByAgent: { sessionId: 'a', agentId: 'kory' } })),
    ).toBe('a');
  });

  it('nests forks and agent-created chats under their source, keeping sibling order', () => {
    const rows = buildLineageRows([
      chat('fork-2', { forkedFromSessionId: 'root' }),
      chat('other'),
      chat('root'),
      chat('agent-made', { createdByAgent: { sessionId: 'root', agentId: 'kory' } }),
      chat('fork-of-fork', { forkedFromSessionId: 'fork-2' }),
    ]);
    expect(shape(rows)).toEqual(['other', 'root', '-fork-2', '--fork-of-fork', '-agent-made']);
    expect(rows.find((row) => row.session.id === 'root')?.childCount).toBe(2);
    expect(rows.find((row) => row.session.id === 'agent-made')?.kind).toBe('agent');
  });

  it('never nests across projects', () => {
    const rows = buildLineageRows([
      chat('root'),
      { id: 'elsewhere', workingDirectory: '/projects/two', forkedFromSessionId: 'root' },
    ]);
    expect(shape(rows)).toEqual(['root', 'elsewhere']);
    // A fork whose source is in another list stays a root, but is still marked a fork.
    expect(rows[1]?.kind).toBe('fork');
  });

  it('hides the subtree of a collapsed chat and reports it collapsed', () => {
    const rows = buildLineageRows(
      [
        chat('root'),
        chat('f1', { forkedFromSessionId: 'root' }),
        chat('f2', { forkedFromSessionId: 'f1' }),
      ],
      new Set(['root']),
    );
    expect(shape(rows)).toEqual(['root']);
    expect(rows[0]).toMatchObject({ collapsed: true, childCount: 1 });
  });

  it('breaks a cycle so every chat appears once', () => {
    const rows = buildLineageRows([
      chat('a', { forkedFromSessionId: 'b' }),
      chat('b', { forkedFromSessionId: 'a' }),
      chat('self', { forkedFromSessionId: 'self' }),
    ]);
    expect(rows.map((row) => row.session.id).sort()).toEqual(['a', 'b', 'self']);
  });

  it('caps the drawn depth', () => {
    const list = [chat('c0')];
    for (let i = 1; i <= MAX_LINEAGE_DEPTH + 2; i += 1) {
      list.push(chat(`c${i}`, { forkedFromSessionId: `c${i - 1}` }));
    }
    const rows = buildLineageRows(list);
    expect(Math.max(...rows.map((row) => row.depth))).toBe(MAX_LINEAGE_DEPTH);
    expect(rows).toHaveLength(list.length);
  });
});
