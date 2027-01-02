import type {
  SkillInvocationCatalogEntry,
  SkillPreviewAssessment,
} from './skill-invocations.svelte';

// Inert presentation-only proposal. The authoritative current server route and
// actual invocation admission are unchanged. This file must not be wired until
// an independent canonical domain and genuine per-row observation age exist.
export interface InvocationScope {
  readonly owner: string;
  readonly project: string;
  readonly generation: number;
}
export interface InvocationWitness {
  readonly scope: InvocationScope;
  readonly inventoryDigest: string;
  readonly evidenceDigest: string;
}
export interface InvocationIdentity {
  readonly name: string;
  readonly source: 'personal' | 'project';
  readonly state: 'active' | 'missing';
  readonly revisionHash: string | null;
  readonly version: string | null;
  readonly domain: 'official-preview' | 'local-non-preview';
}

type CatalogMetadata = Readonly<Omit<SkillInvocationCatalogEntry, 'activation' | 'preview'>> & {
  readonly activation: readonly string[];
};
type Preview = Readonly<Omit<SkillPreviewAssessment, 'reasons'>> & {
  readonly reasons: readonly string[];
};

export interface InvocationIndexRow {
  readonly identity: InvocationIdentity;
  readonly metadata: CatalogMetadata;
}
export interface InvocationIndex {
  readonly kind: 'catalog-only';
  readonly witness: InvocationWitness;
  readonly officialNames: readonly string[];
  readonly rows: readonly InvocationIndexRow[];
}
export interface InvocationSnapshotRecord {
  readonly identity: InvocationIdentity;
  readonly preview?: Preview;
  readonly observedAtMs?: number;
  readonly validUntilMs?: number;
}
export interface InvocationSnapshot {
  readonly kind: 'complete-observation';
  readonly witness: InvocationWitness;
  // Origin server serialization time, not the time an old cache is relabeled.
  readonly assembledAtMs: number;
  readonly records: readonly InvocationSnapshotRecord[];
}
type Readiness =
  | { readonly kind: 'checking' | 'missing-active' | 'local-valid' }
  | {
      readonly kind: 'verified-preview' | 'historical-preview';
      readonly preview: Preview;
      readonly observedAtMs: number;
      readonly validUntilMs: number;
    };

export interface InvocationViewRow extends InvocationIndexRow {
  readonly witness: InvocationWitness;
  readonly readiness: Readiness;
}
export interface InvocationView {
  readonly witness: InvocationWitness;
  // Response coverage, NOT a count, aggregate health score or freshness claim.
  readonly coverage: 'catalog-only' | 'complete-observation';
  readonly rows: readonly InvocationViewRow[];
}

type Token = object;
type ClockSample = { readonly wallMs: number; readonly monotonicMs: number };
type ObjectRecord = Record<string, unknown>;
type DecodedIndex = { witness: InvocationWitness; rows: readonly InvocationIndexRow[] };
type DecodedSnapshot = { assembledAtMs: number; records: readonly InvocationSnapshotRecord[] };
type ObservationBudget = { requestStartMs: number; remainingMs: number };
type Cutoff = { requestStartMs: number; remainingMs: number; wallMs: number };
type ScopeState = {
  token: Token;
  scope: InvocationScope;
  expectedNames: ReadonlySet<string>;
  indexAttempted: boolean;
  request: { ticket: Token; sent: ClockSample } | null;
  requestStarted: boolean;
  view: InvocationView | null;
  budgets: Map<string, ObservationBudget>;
  cutoff: Cutoff | null;
  members: ReadonlySet<InvocationViewRow>;
};

const MAX_UI_OBSERVATION_MS = 15_000;
const objectRecord = (value: unknown): ObjectRecord | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  // HTTP JSON is plain data. Refuse accessors/non-enumerable or symbol keys too.
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value'))
      return null;
  }
  return value as ObjectRecord;
};
function shape(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): ObjectRecord | null {
  const record = objectRecord(value);
  if (!record || !required.every((key) => Object.hasOwn(record, key))) return null;
  return Object.keys(record).every((key) => required.includes(key) || optional.includes(key))
    ? record
    : null;
}
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const digest = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const timestamp = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= Number.MAX_SAFE_INTEGER;
function denseValues(value: unknown): readonly unknown[] | null {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
  const length = Object.getOwnPropertyDescriptor(value, 'length');
  if (
    !length ||
    !Object.hasOwn(length, 'value') ||
    !count(length.value) ||
    Reflect.ownKeys(value).length !== length.value + 1
  )
    return null;
  const result: unknown[] = [];
  for (let i = 0; i < length.value; i++) {
    const item = Object.getOwnPropertyDescriptor(value, String(i));
    if (!item?.enumerable || !Object.hasOwn(item, 'value')) return null;
    result.push(item.value);
  }
  return result;
}
function strings(value: unknown): readonly string[] | null {
  const values = denseValues(value);
  if (!values) return null;
  const result: string[] = [];
  for (const item of values) {
    if (typeof item !== 'string') return null;
    result.push(item);
  }
  return Object.freeze(result);
}
function nonemptyNames(value: unknown): ReadonlySet<string> | null {
  const names = strings(value);
  if (!names?.length || !names.every(nonEmpty)) return null;
  const unique = new Set(names);
  return unique.size === names.length ? unique : null;
}
function decodeScope(value: unknown): InvocationScope | null {
  const v = shape(value, ['owner', 'project', 'generation']);
  return v && nonEmpty(v.owner) && nonEmpty(v.project) && count(v.generation) && v.generation > 0
    ? Object.freeze({ owner: v.owner, project: v.project, generation: v.generation })
    : null;
}
function sameScope(a: InvocationScope, b: InvocationScope): boolean {
  return a.owner === b.owner && a.project === b.project && a.generation === b.generation;
}
function decodeWitness(value: unknown): InvocationWitness | null {
  const v = shape(value, ['scope', 'inventoryDigest', 'evidenceDigest']);
  if (!v || !digest(v.inventoryDigest) || !digest(v.evidenceDigest)) return null;
  const scope = decodeScope(v.scope);
  return scope
    ? Object.freeze({ scope, inventoryDigest: v.inventoryDigest, evidenceDigest: v.evidenceDigest })
    : null;
}
function sameWitness(a: InvocationWitness, b: InvocationWitness): boolean {
  return (
    sameScope(a.scope, b.scope) &&
    a.inventoryDigest === b.inventoryDigest &&
    a.evidenceDigest === b.evidenceDigest
  );
}
function decodeIdentity(value: unknown): InvocationIdentity | null {
  const v = shape(value, ['name', 'source', 'state', 'revisionHash', 'version', 'domain']);
  if (
    !v ||
    !nonEmpty(v.name) ||
    (v.source !== 'personal' && v.source !== 'project') ||
    (v.domain !== 'official-preview' && v.domain !== 'local-non-preview')
  )
    return null;
  if (v.state === 'missing') {
    if (
      v.domain !== 'official-preview' ||
      v.source !== 'personal' ||
      v.revisionHash !== null ||
      v.version !== null
    )
      return null;
    return Object.freeze({
      name: v.name,
      source: v.source,
      state: v.state,
      revisionHash: null,
      version: null,
      domain: v.domain,
    });
  }
  if (v.state !== 'active' || !digest(v.revisionHash) || !nonEmpty(v.version)) return null;
  return Object.freeze({
    name: v.name,
    source: v.source,
    state: v.state,
    revisionHash: v.revisionHash,
    version: v.version,
    domain: v.domain,
  });
}
function identityKey(identity: InvocationIdentity): string {
  return JSON.stringify([
    identity.name,
    identity.source,
    identity.state,
    identity.revisionHash,
    identity.version,
    identity.domain,
  ]);
}
function decodeIndexRow(value: unknown): InvocationIndexRow | null {
  const raw = shape(value, ['identity', 'metadata']);
  if (!raw) return null;
  const identity = decodeIdentity(raw.identity);
  const m = shape(
    raw.metadata,
    ['name', 'description', 'source', 'invocationMode', 'activation', 'bundled', 'collision'],
    ['version'],
  );
  if (
    !identity ||
    !m ||
    m.name !== identity.name ||
    typeof m.description !== 'string' ||
    m.source !== identity.source ||
    (m.invocationMode !== 'user-invoked' && m.invocationMode !== 'model-invoked') ||
    typeof m.bundled !== 'boolean' ||
    typeof m.collision !== 'boolean' ||
    (identity.version === null ? Object.hasOwn(m, 'version') : m.version !== identity.version)
  )
    return null;
  const activation = strings(m.activation);
  if (!activation) return null;
  const metadata: CatalogMetadata = Object.freeze({
    name: identity.name,
    description: m.description,
    source: identity.source,
    invocationMode: m.invocationMode,
    activation,
    bundled: m.bundled,
    collision: m.collision,
    ...(identity.version === null ? {} : { version: identity.version }),
  });
  return Object.freeze({ identity, metadata });
}
function decodeIndex(raw: unknown, active: ScopeState): DecodedIndex | null {
  const v = shape(raw, ['kind', 'witness', 'officialNames', 'rows']);
  if (!v || v.kind !== 'catalog-only') return null;
  const rawRows = denseValues(v.rows);
  if (!rawRows) return null;
  const witness = decodeWitness(v.witness);
  const announced = nonemptyNames(v.officialNames);
  // Compare to the independently expected full canonical domain, not to a
  // second list received in the same response. Neither side may omit a name.
  if (
    !witness ||
    !sameScope(witness.scope, active.scope) ||
    !announced ||
    announced.size !== active.expectedNames.size ||
    [...announced].some((name) => !active.expectedNames.has(name))
  )
    return null;
  const rows: InvocationIndexRow[] = [];
  const seen = new Set<string>();
  let official = 0;
  for (const rawRow of rawRows) {
    const row = decodeIndexRow(rawRow);
    if (
      !row ||
      seen.has(row.identity.name) ||
      (row.identity.domain === 'official-preview') !== active.expectedNames.has(row.identity.name)
    )
      return null;
    seen.add(row.identity.name);
    if (row.identity.domain === 'official-preview') official++;
    rows.push(row);
  }
  return official === active.expectedNames.size ? { witness, rows: Object.freeze(rows) } : null;
}
function decodePreview(value: unknown): Preview | null {
  const v = shape(
    value,
    [
      'status',
      'qualification',
      'reasons',
      'automaticAllowed',
      'evaluationScenarios',
      'unavailableScenarios',
    ],
    ['priorRevisionRuns', 'priorRevisionFailures'],
  );
  if (
    !v ||
    (v.status !== 'qualified' &&
      v.status !== 'evaluating' &&
      v.status !== 'blocked' &&
      v.status !== 'unmeasured') ||
    (v.qualification !== 'ready' &&
      v.qualification !== 'insufficient-evidence' &&
      v.qualification !== 'blocked' &&
      v.qualification !== 'unmeasured') ||
    typeof v.automaticAllowed !== 'boolean' ||
    !count(v.evaluationScenarios) ||
    !count(v.unavailableScenarios) ||
    v.unavailableScenarios > v.evaluationScenarios ||
    (v.evaluationScenarios > 0 &&
      v.unavailableScenarios === v.evaluationScenarios &&
      v.status !== 'blocked') ||
    (Object.hasOwn(v, 'priorRevisionRuns') && !count(v.priorRevisionRuns)) ||
    (Object.hasOwn(v, 'priorRevisionFailures') && !count(v.priorRevisionFailures)) ||
    (count(v.priorRevisionRuns) &&
      count(v.priorRevisionFailures) &&
      v.priorRevisionFailures > v.priorRevisionRuns)
  )
    return null;
  if (
    v.status === 'blocked'
      ? v.automaticAllowed
      : !v.automaticAllowed ||
        v.qualification !==
          { qualified: 'ready', evaluating: 'insufficient-evidence', unmeasured: 'unmeasured' }[
            v.status
          ]
  )
    return null;
  const reasons = strings(v.reasons);
  if (!reasons) return null;
  return Object.freeze({
    status: v.status,
    qualification: v.qualification,
    reasons,
    automaticAllowed: v.automaticAllowed,
    evaluationScenarios: v.evaluationScenarios,
    unavailableScenarios: v.unavailableScenarios,
    ...(count(v.priorRevisionRuns) ? { priorRevisionRuns: v.priorRevisionRuns } : {}),
    ...(count(v.priorRevisionFailures) ? { priorRevisionFailures: v.priorRevisionFailures } : {}),
  });
}
function decodeSnapshot(raw: unknown, view: InvocationView): DecodedSnapshot | null {
  const v = shape(raw, ['kind', 'witness', 'assembledAtMs', 'records']);
  if (!v || v.kind !== 'complete-observation' || !count(v.assembledAtMs)) return null;
  const rawRecords = denseValues(v.records);
  if (!rawRecords || rawRecords.length !== view.rows.length) return null;
  const witness = decodeWitness(v.witness);
  if (!witness || !sameWitness(witness, view.witness)) return null;
  const keys = new Set(view.rows.map((row) => identityKey(row.identity)));
  const records: InvocationSnapshotRecord[] = [];
  for (const raw of rawRecords) {
    const rawRecord = shape(raw, ['identity'], ['preview', 'observedAtMs', 'validUntilMs']);
    if (!rawRecord) return null;
    const identity = decodeIdentity(rawRecord.identity);
    if (!identity || !keys.delete(identityKey(identity))) return null;
    if (identity.domain === 'local-non-preview') {
      if (
        Object.hasOwn(rawRecord, 'preview') ||
        Object.hasOwn(rawRecord, 'observedAtMs') ||
        Object.hasOwn(rawRecord, 'validUntilMs')
      )
        return null;
      records.push(Object.freeze({ identity }));
      continue;
    }
    const preview = decodePreview(rawRecord.preview);
    const { observedAtMs, validUntilMs } = rawRecord;
    // Only the exact existing no-valid-active fallback can describe a missing
    // revision. A real active-but-blocked assessment is a different row.
    if (
      !preview ||
      (identity.state === 'missing' &&
        (preview.status !== 'blocked' ||
          preview.qualification !== 'unmeasured' ||
          preview.automaticAllowed ||
          preview.evaluationScenarios !== 0 ||
          preview.unavailableScenarios !== 0 ||
          preview.priorRevisionRuns !== undefined ||
          preview.priorRevisionFailures !== undefined ||
          preview.reasons.length !== 1 ||
          preview.reasons[0] !== 'No valid active revision is available.')) ||
      !count(observedAtMs) ||
      !count(validUntilMs) ||
      observedAtMs > v.assembledAtMs ||
      observedAtMs > validUntilMs ||
      validUntilMs - observedAtMs > MAX_UI_OBSERVATION_MS
    )
      return null;
    records.push(Object.freeze({ identity, preview, observedAtMs, validUntilMs }));
  }
  return keys.size === 0
    ? { assembledAtMs: v.assembledAtMs, records: Object.freeze(records) }
    : null;
}
function rowWith(
  row: InvocationIndexRow,
  witness: InvocationWitness,
  readiness: Readiness,
): InvocationViewRow {
  return Object.freeze({
    identity: row.identity,
    metadata: row.metadata,
    witness,
    readiness: Object.freeze(readiness),
  });
}
function viewWith(
  witness: InvocationWitness,
  coverage: InvocationView['coverage'],
  rows: InvocationViewRow[],
): InvocationView {
  return Object.freeze({ witness, coverage, rows: Object.freeze(rows) });
}
function installView(state: ScopeState, view: InvocationView): void {
  state.view = view;
  state.members = new Set(view.rows);
  let requestStartMs: number | null = null;
  let remainingMs = Number.POSITIVE_INFINITY;
  let wallMs = Number.POSITIVE_INFINITY;
  for (const row of view.rows) {
    if (row.readiness.kind !== 'verified-preview') continue;
    const budget = state.budgets.get(identityKey(row.identity));
    if (!budget) {
      // Defensive immediate sweep, never grant on a missing private budget.
      state.cutoff = { requestStartMs: 0, remainingMs: 0, wallMs: 0 };
      return;
    }
    // All budgets in this one observed view originate from its one request.
    requestStartMs = budget.requestStartMs;
    remainingMs = Math.min(remainingMs, budget.remainingMs);
    wallMs = Math.min(wallMs, row.readiness.validUntilMs);
  }
  state.cutoff = requestStartMs === null ? null : { requestStartMs, remainingMs, wallMs };
}

// A single controller instance owns the current renderer view lifecycle. Scope
// changes retire old tokens; the caller must pass actual current scope and
// independently pinned canonical domain, not the response's own officialNames.
export function createInvocationReadinessController(readClock: () => unknown) {
  let active: ScopeState | null = null;
  let lastGeneration = 0;
  let lastClock: ClockSample | null = null;
  let clockFault = false;
  const sample = (): ClockSample | null => {
    if (clockFault) return null;
    try {
      const v = shape(readClock(), ['wallMs', 'monotonicMs']);
      if (
        !v ||
        !count(v.wallMs) ||
        !timestamp(v.monotonicMs) ||
        (lastClock && (v.wallMs < lastClock.wallMs || v.monotonicMs < lastClock.monotonicMs))
      ) {
        clockFault = true;
        return null;
      }
      lastClock = Object.freeze({ wallMs: v.wallMs, monotonicMs: v.monotonicMs });
      return lastClock;
    } catch {
      clockFault = true;
      return null;
    }
  };

  function activate(scopeInput: unknown, independentlyExpectedNames: unknown): Token | null {
    // Clear old scope even when the proposed replacement is malformed.
    active = null;
    try {
      const scope = decodeScope(scopeInput);
      const names = nonemptyNames(independentlyExpectedNames);
      if (!scope || !names || scope.generation <= lastGeneration) return null;
      lastGeneration = scope.generation;
      const token = Object.freeze({});
      active = {
        token,
        scope,
        expectedNames: names,
        indexAttempted: false,
        request: null,
        requestStarted: false,
        view: null,
        budgets: new Map(),
        cutoff: null,
        members: new Set(),
      };
      sample();
      return token;
    } catch {
      return null;
    }
  }

  function publishIndex(token: Token, raw: unknown): boolean {
    if (!active || token !== active.token || active.indexAttempted) return false;
    active.indexAttempted = true;
    try {
      const index = decodeIndex(raw, active);
      if (!index) return false;
      const rows = index.rows.map((row) =>
        rowWith(row, index.witness, {
          kind:
            row.identity.state === 'missing'
              ? 'missing-active'
              : row.identity.domain === 'official-preview'
                ? 'checking'
                : 'local-valid',
        }),
      );
      installView(active, viewWith(index.witness, 'catalog-only', rows));
      return true;
    } catch {
      return false;
    }
  }

  // Call exactly once immediately before sending that generation's request.
  // A ticket is local referential identity, not accepted from HTTP.
  function startObservation(token: Token): Token | null {
    if (!active || token !== active.token || !active.view || active.requestStarted) return null;
    active.requestStarted = true;
    const sent = sample();
    if (!sent) return null;
    const ticket = Object.freeze({});
    active.request = { ticket, sent };
    return ticket;
  }

  function finishObservation(token: Token, ticket: Token, raw: unknown): boolean {
    if (
      !active ||
      token !== active.token ||
      !active.view ||
      !active.request ||
      ticket !== active.request.ticket
    )
      return false;
    const { sent } = active.request;
    active.request = null; // A malformed/duplicate response is not a retry.
    try {
      const snapshot = decodeSnapshot(raw, active.view);
      if (!snapshot) return false;
      const now = sample();
      const records = new Map(
        snapshot.records.map((record) => [identityKey(record.identity), record]),
      );
      const budgets = new Map<string, ObservationBudget>();
      const rows: InvocationViewRow[] = [];
      for (const row of active.view.rows) {
        const record = records.get(identityKey(row.identity))!;
        if (row.identity.domain === 'local-non-preview') {
          rows.push(row);
          continue;
        }
        const { preview, observedAtMs, validUntilMs } = record;
        if (!preview || observedAtMs === undefined || validUntilMs === undefined) return false;
        // Never invent current status when the local clock cannot establish
        // even the reported observation time. No current badge can reappear.
        if (!now || now.wallMs < observedAtMs) {
          rows.push(row);
          continue;
        }
        // The full request duration is subtracted conservatively. This bounds
        // transport delay without pretending the two hosts share an epoch.
        const originalRemaining = Math.max(0, validUntilMs - snapshot.assembledAtMs);
        const current =
          now.monotonicMs - sent.monotonicMs < originalRemaining && now.wallMs < validUntilMs;
        if (current)
          budgets.set(identityKey(row.identity), {
            requestStartMs: sent.monotonicMs,
            remainingMs: originalRemaining,
          });
        rows.push(
          rowWith(row, active.view.witness, {
            kind: current ? 'verified-preview' : 'historical-preview',
            preview,
            observedAtMs,
            validUntilMs,
          }),
        );
      }
      active.budgets = budgets;
      installView(active, viewWith(active.view.witness, 'complete-observation', rows));
      return true;
    } catch {
      return false;
    }
  }

  function currentView(): InvocationView | null {
    const now = sample();
    if (!active?.view) return null;
    const old = active.view;
    const cutoff = active.cutoff;
    // No row traversal for ordinary pointer/keyboard/render checks before
    // the first actual expiration boundary. Clock faults still sweep now.
    if (
      !cutoff ||
      (now &&
        now.monotonicMs - cutoff.requestStartMs < cutoff.remainingMs &&
        now.wallMs < cutoff.wallMs)
    )
      return old;
    let changed = false;
    const rows = old.rows.map((row) => {
      if (row.readiness.kind !== 'verified-preview') return row;
      const budget = active!.budgets.get(identityKey(row.identity));
      if (
        now &&
        budget &&
        now.monotonicMs - budget.requestStartMs < budget.remainingMs &&
        now.wallMs >= row.readiness.observedAtMs &&
        now.wallMs < row.readiness.validUntilMs
      )
        return row;
      changed = true;
      active!.budgets.delete(identityKey(row.identity));
      return rowWith(row, old.witness, { ...row.readiness, kind: 'historical-preview' });
    });
    if (changed) installView(active, viewWith(old.witness, old.coverage, rows));
    return active.view;
  }

  // Both keyboard and pointer must use the exact current view/row reference.
  // Structural equality, a stale same-witness row, and a manufactured row fail.
  function canChoose(view: InvocationView, row: InvocationViewRow): boolean {
    const current = currentView();
    if (
      !current ||
      current !== view ||
      !active?.members.has(row) ||
      row.identity.state !== 'active'
    )
      return false;
    return (
      (row.identity.domain === 'local-non-preview' && row.readiness.kind === 'local-valid') ||
      (row.identity.domain === 'official-preview' &&
        row.readiness.kind === 'verified-preview' &&
        row.readiness.preview.automaticAllowed)
    );
  }

  function retire(): void {
    active = null;
  }

  // No aggregate-health/current-summary helper: authoritative health uses a
  // different collision selection basis. Never derive its count from this view.
  return {
    activate,
    publishIndex,
    startObservation,
    finishObservation,
    currentView,
    canChoose,
    retire,
  };
}
