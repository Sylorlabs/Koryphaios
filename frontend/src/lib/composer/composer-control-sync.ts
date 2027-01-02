import type { FusionSelection } from '@koryphaios/shared';

/** Structural frontend contract for the durable, recipient-owned selection.
 * Never contains credentials or approval/tool-policy settings. */
export interface ComposerControlSelection {
  provider: string;
  model: string;
  accountId?: string;
  reasoningLevel?: string;
  fastMode?: boolean;
  speedTier?: string | null;
  modelParameters?: Record<string, number | string>;
  fusion?: FusionSelection;
  contextWindow?: number;
}

export type RevisionedComposerSelection = ComposerControlSelection & { revision: number };
export type ControlSyncStatus = 'idle' | 'saving' | 'conflict' | 'failed';

export interface ControlSyncState {
  confirmed?: RevisionedComposerSelection;
  status: ControlSyncStatus;
  error?: string;
  /** Latest explicit user edit waiting for its CAS acknowledgement. */
  pending?: ComposerControlSelection;
}

export interface ComposerControlTransport {
  write(
    id: string,
    revision: number,
    selection: ComposerControlSelection,
  ): Promise<RevisionedComposerSelection>;
  reload(id: string): Promise<RevisionedComposerSelection | undefined>;
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
function stable(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stable);
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, stable(item)]),
  );
}
export function selectionEquals(
  a?: ComposerControlSelection,
  b?: ComposerControlSelection,
): boolean {
  if (!a || !b) return !a && !b;
  const { revision: _a, ...left } = a as RevisionedComposerSelection;
  const { revision: _b, ...right } = b as RevisionedComposerSelection;
  return JSON.stringify(stable(left)) === JSON.stringify(stable(right));
}

type Row = {
  state: ControlSyncState;
  generation: number;
  running?: Promise<void>;
  inFlight?: { expected: number; selection: ComposerControlSelection };
  desired?: ComposerControlSelection;
  listeners: Set<(state: ControlSyncState) => void>;
};

/** One CAS queue per chat, shared by mounted composer instances. A server
 * update that does not match our outstanding write wins over all stale edits.
 * Restore and tab navigation never perform writes by themselves. */
export function createComposerControlSync(transport: ComposerControlTransport) {
  const rows = new Map<string, Row>();
  function rowFor(id: string): Row {
    let row = rows.get(id);
    if (!row) {
      row = { state: { status: 'idle' }, generation: 0, listeners: new Set() };
      rows.set(id, row);
    }
    return row;
  }
  function emit(row: Row, patch: Partial<ControlSyncState>) {
    row.state = { ...row.state, ...patch };
    for (const listener of row.listeners) listener(row.state);
  }
  function observe(id: string, confirmed?: RevisionedComposerSelection) {
    if (!id || !confirmed) return;
    const row = rowFor(id);
    if (confirmed.revision <= (row.state.confirmed?.revision ?? 0)) return;
    const echo =
      row.inFlight &&
      confirmed.revision === row.inFlight.expected + 1 &&
      selectionEquals(confirmed, row.inFlight.selection);
    if ((row.inFlight || row.desired) && !echo) {
      row.generation++;
      row.desired = undefined;
      emit(row, {
        confirmed: copy(confirmed),
        pending: undefined,
        status: 'conflict',
        error:
          'This chat’s controls changed elsewhere. Review the current selection before sending.',
      });
      return;
    }
    emit(row, {
      confirmed: copy(confirmed),
      ...(echo ? {} : { error: undefined, status: 'idle' }),
    });
  }
  function schedule(id: string, row: Row) {
    if (row.running) return;
    row.running = Promise.resolve()
      .then(async () => {
        while (row.desired) {
          const desired = row.desired;
          row.desired = undefined;
          if (selectionEquals(row.state.confirmed, desired)) {
            emit(row, { pending: undefined, status: 'idle', error: undefined });
            continue;
          }
          const generation = row.generation;
          const expected = row.state.confirmed?.revision ?? 0;
          row.inFlight = { expected, selection: desired };
          try {
            const confirmed = await transport.write(id, expected, copy(desired));
            if (generation !== row.generation) continue;
            if (confirmed.revision !== expected + 1 || !selectionEquals(confirmed, desired)) {
              throw new Error('Composer controls were not acknowledged as requested.');
            }
            emit(row, {
              confirmed: copy(confirmed),
              pending: row.desired,
              status: row.desired ? 'saving' : 'idle',
              error: undefined,
            });
          } catch (err) {
            if (generation !== row.generation) continue;
            row.generation++;
            row.desired = undefined;
            let server: RevisionedComposerSelection | undefined;
            try {
              server = await transport.reload(id);
            } catch {
              /* keep last confirmed value */
            }
            if (server && server.revision > (row.state.confirmed?.revision ?? 0)) {
              emit(row, {
                confirmed: copy(server),
                pending: undefined,
                status: 'conflict',
                error:
                  'This chat’s controls changed elsewhere. Review the current selection before sending.',
              });
            } else {
              emit(row, {
                pending: undefined,
                status: 'failed',
                error: err instanceof Error ? err.message : 'Could not persist chat controls.',
              });
            }
          } finally {
            row.inFlight = undefined;
          }
        }
      })
      .finally(() => {
        row.running = undefined;
        if (row.desired) schedule(id, row);
      });
  }
  function edit(id: string, selection: ComposerControlSelection, observedRevision?: number): void {
    if (!id || !selection.provider || !selection.model) return;
    const row = rowFor(id);
    if (
      observedRevision !== undefined &&
      observedRevision !== (row.state.confirmed?.revision ?? 0)
    ) {
      emit(row, {
        status: 'conflict',
        error:
          'This chat’s controls changed before your edit could be saved. Review the current selection.',
      });
      return;
    }
    row.desired = copy(selection);
    emit(row, { pending: row.desired, status: 'saving', error: undefined });
    schedule(id, row);
  }
  /** One-time migration of a legacy explicit selection. Not used on tab
   * switches once the server has established a revision. */
  function seed(id: string, selection: ComposerControlSelection): boolean {
    const row = rowFor(id);
    if (
      !id ||
      !selection.provider ||
      !selection.model ||
      row.state.confirmed ||
      row.running ||
      row.desired ||
      row.state.status !== 'idle'
    )
      return false;
    edit(id, selection);
    return true;
  }
  async function ensure(id: string, selection: ComposerControlSelection): Promise<boolean> {
    const row = rowFor(id);
    while (row.running) await row.running;
    return row.state.status === 'idle' && selectionEquals(row.state.confirmed, selection);
  }
  return {
    observe,
    edit,
    seed,
    ensure,
    read: (id: string) => rowFor(id).state,
    forget(id: string) {
      const row = rows.get(id);
      if (!row) return;
      row.generation++;
      row.desired = undefined;
      row.listeners.clear();
      rows.delete(id);
    },
    subscribe(id: string, listener: (state: ControlSyncState) => void) {
      const row = rowFor(id);
      row.listeners.add(listener);
      listener(row.state);
      return () => row.listeners.delete(listener);
    },
  };
}
