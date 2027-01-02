import { describe, expect, test } from 'vitest';
import {
  createInvocationReadinessController,
  type InvocationIdentity,
  type InvocationIndex,
  type InvocationIndexRow,
  type InvocationSnapshot,
  type InvocationSnapshotRecord,
  type InvocationWitness,
} from './skill-invocation-readiness-view';
import type { SkillPreviewAssessment } from './skill-invocations.svelte';

const scope = { owner: 'synthetic-owner', project: 'synthetic-project', generation: 1 };
const witness: InvocationWitness = {
  scope,
  inventoryDigest: 'a'.repeat(64),
  evidenceDigest: 'b'.repeat(64),
};

function catalogRow(
  name: string,
  domain: InvocationIdentity['domain'],
  source: InvocationIdentity['source'],
  revisionHash: string | null,
): InvocationIndexRow {
  const identity: InvocationIdentity = {
    name,
    domain,
    source,
    state: revisionHash ? 'active' : 'missing',
    revisionHash,
    version: revisionHash ? '0.5' : null,
  };
  return {
    identity,
    metadata: {
      name,
      description: 'Synthetic catalog metadata',
      source,
      invocationMode: 'user-invoked',
      activation: [],
      bundled: false,
      collision: false,
      ...(identity.version ? { version: identity.version } : {}),
    },
  };
}

const official = catalogRow('edited-official', 'official-preview', 'project', 'c'.repeat(64));
const unmeasured = catalogRow('other-official', 'official-preview', 'personal', 'd'.repeat(64));
const local = catalogRow('local-documentation', 'local-non-preview', 'personal', 'e'.repeat(64));
const missing = catalogRow('missing-official', 'official-preview', 'personal', null);
const index: InvocationIndex = {
  kind: 'catalog-only',
  witness,
  officialNames: [official.identity.name, unmeasured.identity.name, missing.identity.name],
  rows: [official, unmeasured, local, missing],
};

function assessment(
  status: SkillPreviewAssessment['status'],
  qualification: SkillPreviewAssessment['qualification'],
  automaticAllowed: boolean,
): SkillPreviewAssessment {
  return {
    status,
    qualification,
    automaticAllowed,
    evaluationScenarios: 2,
    unavailableScenarios: automaticAllowed ? 0 : 2,
    reasons: ['Synthetic observation'],
  };
}

function observed(
  row: InvocationIndexRow,
  preview?: SkillPreviewAssessment,
): InvocationSnapshotRecord {
  return {
    identity: row.identity,
    ...(preview ? { preview, observedAtMs: 1000, validUntilMs: 2000 } : {}),
  };
}

const missingFallback: SkillPreviewAssessment = {
  status: 'blocked',
  qualification: 'unmeasured',
  automaticAllowed: false,
  evaluationScenarios: 0,
  unavailableScenarios: 0,
  reasons: ['No valid active revision is available.'],
};

const snapshot: InvocationSnapshot = {
  kind: 'complete-observation',
  witness,
  assembledAtMs: 1200,
  records: [
    observed(official, assessment('qualified', 'ready', true)),
    observed(unmeasured, assessment('unmeasured', 'unmeasured', true)),
    observed(local),
    observed(missing, missingFallback),
  ],
};

// In real integration this must come from the independently verified canonical
// package catalog, not index.officialNames. Synthetic names are authored here.
const expectedDomain = ['edited-official', 'other-official', 'missing-official'];
function setup() {
  let clock: unknown = { wallMs: 1200, monotonicMs: 100 };
  const controller = createInvocationReadinessController(() => clock);
  const token = controller.activate(scope, expectedDomain)!;
  return {
    controller,
    token,
    clock(value: unknown) {
      clock = value;
    },
  };
}
function pending() {
  const f = setup();
  expect(f.token).not.toBeNull();
  expect(f.controller.publishIndex(f.token, index)).toBe(true);
  return f;
}
function complete(payload: unknown = snapshot) {
  const f = pending();
  const ticket = f.controller.startObservation(f.token)!;
  expect(ticket).not.toBeNull();
  f.clock({ wallMs: 1500, monotonicMs: 400 });
  expect(f.controller.finishObservation(f.token, ticket, payload)).toBe(true);
  return f;
}

describe('inert invocation-readiness V2 presentation, not admission authority', () => {
  test('official override and missing package stay disabled while pending; genuine local row stays usable', () => {
    const { controller, token } = pending();
    const view = controller.currentView()!;
    expect(view.coverage).toBe('catalog-only');
    expect(view.rows[0]!.metadata.bundled).toBe(false);
    expect(view.rows.map((row) => row.readiness.kind)).toEqual([
      'checking',
      'checking',
      'local-valid',
      'missing-active',
    ]);
    expect(view.rows.map((row) => controller.canChoose(view, row))).toEqual([
      false,
      false,
      true,
      false,
    ]);
    expect(controller.publishIndex(token, index)).toBe(false);
  });
  test('complete exact rows retain all actual statuses; no aggregate summary of another collision basis', () => {
    const { controller } = complete();
    const view = controller.currentView()!;
    expect(view.coverage).toBe('complete-observation');
    expect(view.rows[0]!.readiness).toMatchObject({
      kind: 'verified-preview',
      preview: { status: 'qualified', qualification: 'ready' },
    });
    expect(view.rows[1]!.readiness).toMatchObject({
      kind: 'verified-preview',
      preview: { status: 'unmeasured', qualification: 'unmeasured' },
    });
    expect(view.rows[3]!.readiness).toMatchObject({
      kind: 'verified-preview',
      preview: { status: 'blocked', automaticAllowed: false },
    });
    expect(view.rows.map((row) => controller.canChoose(view, row))).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(Object.keys(view).sort()).toEqual(['coverage', 'rows', 'witness']);
    const blocked = complete({
      ...snapshot,
      records: [
        observed(official, assessment('blocked', 'ready', false)),
        ...snapshot.records.slice(1),
      ],
    });
    const blockedView = blocked.controller.currentView()!;
    expect(blockedView.rows[0]!.readiness).toMatchObject({
      preview: { status: 'blocked', qualification: 'ready' },
    });
    expect(blocked.controller.canChoose(blockedView, blockedView.rows[0]!)).toBe(false);
  });
  test('a response cannot self-certify by jointly deleting names and rows or relabeling an official revision', () => {
    const truncated = {
      ...index,
      officialNames: [official.identity.name, missing.identity.name],
      rows: [official, local, missing],
    };
    const f = setup();
    expect(f.controller.publishIndex(f.token, truncated)).toBe(false);
    expect(f.controller.currentView()).toBeNull();
    expect(f.controller.startObservation(f.token)).toBeNull();
    // A second invalid source with both its own name list and rows changed
    // still disagrees with the independent canonical domain.
    const renamed = catalogRow('made-up-official', 'official-preview', 'personal', 'd'.repeat(64));
    const g = setup();
    expect(
      g.controller.publishIndex(g.token, {
        ...index,
        officialNames: [official.identity.name, renamed.identity.name, missing.identity.name],
        rows: [official, renamed, local, missing],
      }),
    ).toBe(false);
    const removed = setup();
    expect(
      removed.controller.publishIndex(removed.token, { ...index, rows: index.rows.slice(1) }),
    ).toBe(false);
    const duplicate = setup();
    expect(
      duplicate.controller.publishIndex(duplicate.token, {
        ...index,
        rows: [official, official, local, missing],
      }),
    ).toBe(false);
    const h = setup();
    expect(
      h.controller.publishIndex(h.token, {
        ...index,
        rows: [
          { ...official, identity: { ...official.identity, domain: 'local-non-preview' } },
          ...index.rows.slice(1),
        ],
      }),
    ).toBe(false);
    for (const names of [null, [], ['edited-official', 'edited-official'], [''], [1]]) {
      expect(
        createInvocationReadinessController(() => ({ wallMs: 1200, monotonicMs: 100 })).activate(
          scope,
          names,
        ),
      ).toBeNull();
    }
  });
  test('same-scope references cannot counterfeit current view membership or select a retired same-name row', () => {
    const { controller, token, clock } = pending();
    const older = controller.currentView()!;
    const ticket = controller.startObservation(token)!;
    clock({ wallMs: 1500, monotonicMs: 400 });
    expect(controller.finishObservation(token, Object.freeze({}), snapshot)).toBe(false);
    expect(controller.finishObservation(token, ticket, snapshot)).toBe(true);
    const current = controller.currentView()!;
    expect(controller.canChoose(current, current.rows[0]!)).toBe(true);
    expect(controller.canChoose(current, { ...current.rows[0]! })).toBe(false);
    expect(controller.canChoose({ ...current }, current.rows[0]!)).toBe(false);
    expect(controller.canChoose(current, older.rows[0]!)).toBe(false);
    expect(controller.canChoose(older, older.rows[2]!)).toBe(false);
    expect(controller.finishObservation(token, ticket, snapshot)).toBe(false);
    expect(controller.startObservation(token)).toBeNull();
    const nextScope = { ...scope, owner: 'another-synthetic-owner', generation: 2 };
    const next = controller.activate(nextScope, expectedDomain)!;
    expect(controller.currentView()).toBeNull();
    expect(controller.canChoose(current, current.rows[0]!)).toBe(false);
    expect(controller.publishIndex(token, index)).toBe(false);
    const nextWitness = { ...witness, scope: nextScope };
    expect(controller.publishIndex(next, { ...index, witness: nextWitness })).toBe(true);
    const nextTicket = controller.startObservation(next)!;
    expect(controller.finishObservation(token, ticket, snapshot)).toBe(false);
    expect(controller.finishObservation(next, nextTicket, snapshot)).toBe(false);
    expect(controller.currentView()!.coverage).toBe('catalog-only');
    expect(
      controller.canChoose(controller.currentView()!, controller.currentView()!.rows[0]!),
    ).toBe(false);
    // Same generation cannot be silently restarted after a bad response.
    expect(controller.activate(nextScope, expectedDomain)).toBeNull();
    expect(controller.currentView()).toBeNull();
  });
  test('owner/project/generation/evidence and exact selected revision must match, including every row', () => {
    const first = snapshot.records[0]!;
    const recordsVariants = [
      [
        { ...first, identity: { ...first.identity, revisionHash: 'f'.repeat(64) } },
        ...snapshot.records.slice(1),
      ],
      [
        { ...first, identity: { ...first.identity, source: 'personal' } },
        ...snapshot.records.slice(1),
      ],
      [{ ...first, identity: { ...first.identity, version: '0.6' } }, ...snapshot.records.slice(1)],
      [
        { ...first, identity: { ...first.identity, domain: 'local-non-preview' } },
        ...snapshot.records.slice(1),
      ],
      [first, first, ...snapshot.records.slice(2)],
      snapshot.records.slice(1),
      [observed(official), ...snapshot.records.slice(1)],
      [
        ...snapshot.records.slice(0, 2),
        observed(local, assessment('qualified', 'ready', true)),
        snapshot.records[3]!,
      ],
      [...snapshot.records.slice(0, 3), observed(missing, assessment('qualified', 'ready', true))],
      [
        ...snapshot.records.slice(0, 3),
        observed(missing, { ...missingFallback, qualification: 'ready' }),
      ],
      [
        ...snapshot.records.slice(0, 3),
        observed(missing, assessment('blocked', 'unmeasured', false)),
      ],
      [
        ...snapshot.records.slice(0, 3),
        observed(missing, { ...missingFallback, reasons: ['Other blocked reason'] }),
      ],
      [
        ...snapshot.records.slice(0, 3),
        observed(missing, { ...missingFallback, priorRevisionRuns: 0 }),
      ],
    ];
    const witnesses = [
      { ...witness, scope: { ...scope, owner: 'another-synthetic-owner' } },
      { ...witness, scope: { ...scope, project: 'another-synthetic-project' } },
      { ...witness, scope: { ...scope, generation: 2 } },
      { ...witness, inventoryDigest: 'f'.repeat(64) },
      { ...witness, evidenceDigest: 'f'.repeat(64) },
    ];
    const payloads: unknown[] = [
      ...recordsVariants.map((records) => ({ ...snapshot, records })),
      ...witnesses.map((changed) => ({ ...snapshot, witness: changed })),
    ];
    for (const payload of payloads) {
      const { controller, token } = pending();
      const ticket = controller.startObservation(token)!;
      expect(controller.finishObservation(token, ticket, payload)).toBe(false);
      expect(controller.currentView()!.coverage).toBe('catalog-only');
      expect(controller.currentView()!.rows[0]!.readiness.kind).toBe('checking');
    }
  });
  test('unknown malformed payloads reject rather than throwing or copying extra fields', () => {
    const dense = [...index.rows];
    const sparse: Array<InvocationIndexRow | undefined> = [...index.rows];
    delete sparse[1];
    const a = index.rows[0]!;
    const invalidIndex: unknown[] = [
      null,
      false,
      [],
      {},
      { ...index, witness: null },
      { ...index, officialNames: false },
      { ...index, rows: sparse },
      { ...index, rows: [null, ...dense.slice(1)] },
      { ...index, rows: [{ ...a, identity: null }, ...dense.slice(1)] },
      {
        ...index,
        rows: [{ ...a, metadata: { ...a.metadata, invocationMode: 'unknown' } }, ...dense.slice(1)],
      },
      {
        ...index,
        rows: [{ ...a, metadata: { ...a.metadata, bundled: 'false' } }, ...dense.slice(1)],
      },
      {
        ...index,
        rows: [{ ...a, metadata: { ...a.metadata, activation: [1] } }, ...dense.slice(1)],
      },
      { ...index, rows: [{ ...a, metadata: { ...a.metadata, preview: a } }, ...dense.slice(1)] },
      Object.defineProperty({}, 'kind', {
        enumerable: true,
        get() {
          throw new Error('Not JSON data');
        },
      }),
    ];
    for (const input of invalidIndex) {
      const { controller, token } = setup();
      expect(controller.publishIndex(token, input)).toBe(false);
      expect(controller.currentView()).toBeNull();
    }
    const r = snapshot.records[0]!;
    const p = r.preview!;
    const badRecords: Array<InvocationSnapshotRecord | undefined> = [...snapshot.records];
    delete badRecords[1];
    const invalidSnapshot: unknown[] = [
      null,
      {},
      { ...snapshot, records: badRecords },
      { ...snapshot, witness: null },
      { ...snapshot, assembledAtMs: '1200' },
      { ...snapshot, assembledAtMs: 999 },
      { ...snapshot, records: [{ ...r, preview: null }, ...snapshot.records.slice(1)] },
      {
        ...snapshot,
        records: [{ ...r, preview: { ...p, reasons: null } }, ...snapshot.records.slice(1)],
      },
      {
        ...snapshot,
        records: [{ ...r, preview: { ...p, status: 'ready' } }, ...snapshot.records.slice(1)],
      },
      {
        ...snapshot,
        records: [{ ...r, preview: { ...p, priorRevisionRuns: -1 } }, ...snapshot.records.slice(1)],
      },
      {
        ...snapshot,
        records: [
          { ...r, preview: { ...p, priorRevisionRuns: 1, priorRevisionFailures: 2 } },
          ...snapshot.records.slice(1),
        ],
      },
      {
        ...snapshot,
        records: [
          { ...r, preview: { ...p, unavailableScenarios: 2 } },
          ...snapshot.records.slice(1),
        ],
      },
      { ...snapshot, records: [{ ...r, validUntilMs: 16_001 }, ...snapshot.records.slice(1)] },
      { ...snapshot, records: [{ ...r, observedAtMs: '1000' }, ...snapshot.records.slice(1)] },
    ];
    for (const input of invalidSnapshot) {
      const { controller, token } = pending();
      const ticket = controller.startObservation(token)!;
      expect(controller.finishObservation(token, ticket, input)).toBe(false);
      expect(controller.currentView()!.rows[0]!.readiness.kind).toBe('checking');
    }
  });
  test('nested array accessors are refused before a getter can run', () => {
    let getterCalls = 0;
    function accessorArray<T>(first: T): T[] {
      const values = [first];
      Object.defineProperty(values, '0', {
        enumerable: true,
        get() {
          getterCalls++;
          throw new Error('Array accessor is not JSON data');
        },
      });
      return values;
    }
    const a = index.rows[0]!;
    const inputs = [
      { ...index, rows: accessorArray(a) },
      {
        ...index,
        rows: [
          { ...a, metadata: { ...a.metadata, activation: accessorArray('synthetic') } },
          ...index.rows.slice(1),
        ],
      },
      { ...index, officialNames: accessorArray('edited-official') },
    ];
    for (const input of inputs) {
      const f = setup();
      expect(f.controller.publishIndex(f.token, input)).toBe(false);
    }
    const r = snapshot.records[0]!;
    const p = r.preview!;
    const malformedRecords = [...snapshot.records];
    Object.defineProperty(malformedRecords, '0', {
      enumerable: true,
      get() {
        getterCalls++;
        throw new Error('Record accessor is not JSON data');
      },
    });
    for (const input of [
      { ...snapshot, records: malformedRecords },
      {
        ...snapshot,
        records: [
          { ...r, preview: { ...p, reasons: accessorArray('synthetic') } },
          ...snapshot.records.slice(1),
        ],
      },
    ]) {
      const f = pending();
      const ticket = f.controller.startObservation(f.token)!;
      expect(f.controller.finishObservation(f.token, ticket, input)).toBe(false);
      expect(f.controller.currentView()!.rows[0]!.readiness.kind).toBe('checking');
    }
    expect(getterCalls).toBe(0);
  });
  test('published graph is deeply frozen and detached from mutable response and expected domain', () => {
    const mutableScope = { ...scope };
    const mutableWitness = { ...witness, scope: mutableScope };
    const mutableDomain = [...expectedDomain];
    const mutableMeta = { ...official.metadata, activation: ['synthetic'] };
    const mutablePreview = {
      ...assessment('qualified', 'ready', true),
      priorRevisionRuns: 2,
      priorRevisionFailures: 1,
    };
    const f = setup();
    const token = f.controller.activate({ ...mutableScope, generation: 2 }, mutableDomain)!;
    mutableDomain.pop();
    mutableScope.generation = 2;
    const changed = {
      ...index,
      witness: mutableWitness,
      rows: [{ ...official, metadata: mutableMeta }, ...index.rows.slice(1)],
    };
    expect(f.controller.publishIndex(token, changed)).toBe(true);
    const ticket = f.controller.startObservation(token)!;
    f.clock({ wallMs: 1500, monotonicMs: 400 });
    expect(
      f.controller.finishObservation(token, ticket, {
        ...snapshot,
        witness: mutableWitness,
        records: [observed(official, mutablePreview), ...snapshot.records.slice(1)],
      }),
    ).toBe(true);
    const view = f.controller.currentView()!;
    mutableScope.owner = 'changed';
    mutableMeta.activation.push('changed');
    mutablePreview.automaticAllowed = false;
    mutablePreview.reasons.push('changed');
    expect(view.witness.scope.owner).toBe(scope.owner);
    expect(view.rows[0]!.metadata.activation).toEqual(['synthetic']);
    expect(view.rows[0]!.readiness).toMatchObject({
      preview: {
        automaticAllowed: true,
        reasons: ['Synthetic observation'],
        priorRevisionRuns: 2,
        priorRevisionFailures: 1,
      },
    });
    expect(
      [
        view,
        view.witness,
        view.witness.scope,
        view.rows,
        ...view.rows,
        ...view.rows.map((row) => row.identity),
        ...view.rows.map((row) => row.metadata),
        ...view.rows.map((row) => row.metadata.activation),
        ...view.rows.map((row) => row.readiness),
      ].every(Object.isFrozen),
    ).toBe(true);
    const readiness = view.rows[0]!.readiness;
    if (readiness.kind !== 'verified-preview') throw new Error('Expected actual synthetic preview');
    expect(Object.isFrozen(readiness.preview)).toBe(true);
    expect(Object.isFrozen(readiness.preview.reasons)).toBe(true);
    expect(f.controller.canChoose(view, view.rows[0]!)).toBe(true);
  });
  test('expiry is terminal within a generation even after a rollback to inside the original interval', () => {
    const { controller, clock } = complete();
    const first = controller.currentView()!;
    clock({ wallMs: 1999, monotonicMs: 899 });
    expect(controller.canChoose(first, first.rows[0]!)).toBe(true);
    clock({ wallMs: 2000, monotonicMs: 900 });
    expect(controller.canChoose(first, first.rows[0]!)).toBe(false);
    const historical = controller.currentView()!;
    expect(historical).not.toBe(first);
    expect(historical.rows[0]!.readiness.kind).toBe('historical-preview');
    clock({ wallMs: 1500, monotonicMs: 901 });
    expect(controller.canChoose(first, first.rows[0]!)).toBe(false);
    expect(controller.currentView()).toBe(historical);
    expect(controller.canChoose(historical, historical.rows[0]!)).toBe(false);
    expect(controller.canChoose(historical, historical.rows[2]!)).toBe(true);
  });
  test('the earliest row expires without extending or prematurely expiring another row', () => {
    const f = complete({
      ...snapshot,
      records: [{ ...snapshot.records[0]!, validUntilMs: 1600 }, ...snapshot.records.slice(1)],
    });
    const first = f.controller.currentView()!;
    expect(f.controller.canChoose(first, first.rows[0]!)).toBe(true);
    expect(f.controller.canChoose(first, first.rows[1]!)).toBe(true);
    f.clock({ wallMs: 1600, monotonicMs: 500 });
    expect(f.controller.canChoose(first, first.rows[0]!)).toBe(false);
    const second = f.controller.currentView()!;
    expect(second.rows[0]!.readiness.kind).toBe('historical-preview');
    expect(second.rows[1]!.readiness.kind).toBe('verified-preview');
    expect(f.controller.canChoose(first, first.rows[1]!)).toBe(false);
    expect(f.controller.canChoose(second, second.rows[1]!)).toBe(true);
    f.clock({ wallMs: 1700, monotonicMs: 600 });
    expect(f.controller.currentView()).toBe(second);
    expect(f.controller.canChoose(second, second.rows[1]!)).toBe(true);
    f.clock({ wallMs: 1900, monotonicMs: 900 });
    expect(f.controller.canChoose(second, second.rows[1]!)).toBe(false);
    expect(f.controller.currentView()!.rows[1]!.readiness.kind).toBe('historical-preview');
  });
  test('monotonic request budget and forward wall expiry independently prevent reactivation', () => {
    const f = complete();
    const first = f.controller.currentView()!;
    f.clock({ wallMs: 1700, monotonicMs: 900 });
    expect(f.controller.canChoose(first, first.rows[0]!)).toBe(false);
    expect(f.controller.currentView()!.rows[0]!.readiness.kind).toBe('historical-preview');
    const g = complete();
    const second = g.controller.currentView()!;
    g.clock({ wallMs: 2000, monotonicMs: 500 });
    expect(g.controller.canChoose(second, second.rows[0]!)).toBe(false);
    g.clock({ wallMs: 1600, monotonicMs: 501 });
    expect(g.controller.currentView()!.rows[0]!.readiness.kind).toBe('historical-preview');
    const h = complete();
    const third = h.controller.currentView()!;
    h.clock({ wallMs: 1600, monotonicMs: 399 });
    expect(h.controller.canChoose(third, third.rows[0]!)).toBe(false);
    h.clock({ wallMs: 1700, monotonicMs: 450 });
    expect(h.controller.currentView()!.rows[0]!.readiness.kind).toBe('historical-preview');
  });
  test('a fresh response wrapper must not refresh an original cached observation or grant transport time', () => {
    const f = pending();
    const ticket = f.controller.startObservation(f.token)!;
    const cached = { ...snapshot, assembledAtMs: 1990 };
    f.clock({ wallMs: 1500, monotonicMs: 109 });
    expect(f.controller.finishObservation(f.token, ticket, cached)).toBe(true);
    const view = f.controller.currentView()!;
    expect(view.rows[0]!.readiness.kind).toBe('verified-preview');
    f.clock({ wallMs: 1501, monotonicMs: 110 });
    expect(f.controller.canChoose(view, view.rows[0]!)).toBe(false);
    const expired = complete({ ...snapshot, assembledAtMs: 2001 });
    expect(expired.controller.currentView()!.rows[0]!.readiness.kind).toBe('historical-preview');
    const late = pending();
    const lateTicket = late.controller.startObservation(late.token)!;
    late.clock({ wallMs: 1500, monotonicMs: 110 });
    expect(late.controller.finishObservation(late.token, lateTicket, cached)).toBe(true);
    expect(late.controller.currentView()!.rows[0]!.readiness.kind).toBe('historical-preview');
  });
  test('malformed or backwards clock leaves the initial response pending, never current', () => {
    const f = pending();
    const ticket = f.controller.startObservation(f.token)!;
    f.clock({ wallMs: 999, monotonicMs: 101 });
    expect(f.controller.finishObservation(f.token, ticket, snapshot)).toBe(true);
    const view = f.controller.currentView()!;
    expect(view.rows[0]!.readiness.kind).toBe('checking');
    expect(f.controller.canChoose(view, view.rows[0]!)).toBe(false);
    f.clock({ wallMs: 1500, monotonicMs: 102 });
    expect(f.controller.currentView()!.rows[0]!.readiness.kind).toBe('checking');
    for (const malformed of [
      null,
      { wallMs: NaN, monotonicMs: 10 },
      { wallMs: 1200, monotonicMs: -1 },
    ]) {
      const g = pending();
      g.clock(malformed);
      expect(g.controller.startObservation(g.token)).toBeNull();
      expect(g.controller.currentView()!.rows[0]!.readiness.kind).toBe('checking');
    }
  });
  test('clock fault cannot regrant official selection after switching generation; retirement clears references', () => {
    const f = complete();
    f.clock({ wallMs: 1499, monotonicMs: 401 });
    expect(f.controller.currentView()!.rows[0]!.readiness.kind).toBe('historical-preview');
    f.clock({ wallMs: 1500, monotonicMs: 402 });
    const nextScope = { ...scope, generation: 2 };
    const next = f.controller.activate(nextScope, expectedDomain)!;
    expect(
      f.controller.publishIndex(next, { ...index, witness: { ...witness, scope: nextScope } }),
    ).toBe(true);
    expect(f.controller.startObservation(next)).toBeNull();
    const pendingView = f.controller.currentView()!;
    expect(f.controller.canChoose(pendingView, pendingView.rows[0]!)).toBe(false);
    expect(f.controller.canChoose(pendingView, pendingView.rows[2]!)).toBe(true);
    f.controller.retire();
    expect(f.controller.currentView()).toBeNull();
    expect(f.controller.canChoose(pendingView, pendingView.rows[2]!)).toBe(false);
  });
});
