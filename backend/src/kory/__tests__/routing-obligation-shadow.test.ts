import { describe, expect, test } from 'bun:test';
import { inspectRoutingObligations, type ShadowCandidate } from '../routing-obligation-shadow';

// Neutral synthetic words only. No package catalog, private evaluation prompts,
// skill resolver initialization, providers, or repository files.
const normalize = (text: string): string[] =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .match(/[\p{L}\p{N}+#]+/gu) ?? [];

const invoice: ShadowCandidate = {
  name: 'synthetic-cedar-invoice',
  priorMatched: true,
  roles: ['inspect'],
  proof: { kind: 'example', specificTerms: ['inspect', 'cedar', 'invoice', 'archive'] },
};
const navigation: ShadowCandidate = {
  name: 'synthetic-navigation',
  priorMatched: true,
  roles: ['change'],
  proof: { kind: 'domain', phrases: ['navigation', 'findability'] },
};
const parent: ShadowCandidate = {
  name: 'synthetic-report',
  priorMatched: true,
  roles: ['change', 'compose'],
  proof: { kind: 'phrase', phrases: ['report'] },
};
const child: ShadowCandidate = {
  name: 'synthetic-weekly-chart',
  priorMatched: true,
  roles: ['change'],
  broader: [parent.name],
  proof: { kind: 'phrase', phrases: ['weekly chart'] },
};

describe('inert obligation evidence shadow', () => {
  test('applies the same 60% example threshold inside one active duty', () => {
    const yes = inspectRoutingObligations(
      'Review the cedar invoice archive.',
      [invoice],
      normalize,
    );
    expect(yes.decisions[0]).toMatchObject({
      priorMatched: true,
      status: 'corroborated',
      threshold: 3,
      activeScopeIds: ['s0'],
      witnesses: [{ evidence: ['cedar', 'invoice', 'archive'], meetsThreshold: true }],
    });

    for (const text of [
      'Recolor the cedar banner. Format the invoice total. Rename the archive folder.',
      'Rename the archive folder. Recolor the cedar banner. Format the invoice total.',
    ]) {
      const no = inspectRoutingObligations(text, [invoice], normalize);
      expect(no.scopes.map((scope) => scope.kind)).toEqual(['action', 'action', 'action']);
      expect(no.decisions[0]).toMatchObject({
        priorMatched: true,
        status: 'distributed-only',
        threshold: 3,
        activeScopeIds: [],
      });
      expect(no.decisions[0]!.witnesses.every((witness) => !witness.meetsThreshold)).toBe(true);
    }
  });

  test('distinguishes live domain evidence from a closed subject or an unbound compound', () => {
    expect(
      inspectRoutingObligations(
        'Reorganize the settings navigation for findability.',
        [navigation],
        normalize,
      ).decisions[0]?.status,
    ).toBe('corroborated');
    const closed = inspectRoutingObligations(
      'Rewrite the heading. Navigation remains unchanged.',
      [navigation],
      normalize,
    );
    expect(closed.scopes.map((scope) => scope.kind)).toEqual(['action', 'constraint']);
    expect(closed.decisions[0]).toMatchObject({
      priorMatched: true,
      status: 'held',
      activeScopeIds: [],
      witnesses: [{ scopeId: 's1', kind: 'constraint', meetsThreshold: true }],
    });
    const compound = inspectRoutingObligations(
      'Rewrite the heading while navigation remains unchanged.',
      [navigation],
      normalize,
    );
    expect(compound.scopes[0]?.kind).toBe('held');
    expect(compound.decisions[0]?.status).toBe('held');
  });

  test('retains separate parent/child duties and reports same-duty relation without demoting', () => {
    const shared = inspectRoutingObligations(
      'Create a weekly chart report.',
      [parent, child],
      normalize,
    );
    expect(shared.decisions.map((item) => item.status)).toEqual(['corroborated', 'corroborated']);
    expect(shared.relations[0]).toMatchObject({
      status: 'shared-obligation',
      sharedScopeIds: ['s0'],
      parentOnlyScopeIds: [],
      childOnlyScopeIds: [],
    });
    const independent = inspectRoutingObligations(
      'Create a weekly chart. Write a separate report about the meeting.',
      [parent, child],
      normalize,
    );
    expect(independent.relations[0]).toMatchObject({
      status: 'independent-obligations',
      sharedScopeIds: [],
      parentOnlyScopeIds: ['s1'],
      childOnlyScopeIds: ['s0'],
    });
    expect(independent.decisions.every((item) => item.priorMatched)).toBe(true);
    const mixed = inspectRoutingObligations(
      'Create a weekly chart report; then write a separate report about the meeting.',
      [parent, child],
      normalize,
    );
    expect(mixed.relations[0]).toMatchObject({
      status: 'mixed-obligations',
      sharedScopeIds: ['s0'],
      parentOnlyScopeIds: ['s1'],
      childOnlyScopeIds: [],
    });
  });

  test('records exact relevant-text action and constraint offsets without returning raw text', () => {
    const text = 'Review the cedar invoice archive. Navigation remains unchanged. Write a report.';
    const result = inspectRoutingObligations(text, [invoice, navigation, parent], normalize);
    expect(
      result.scopes.map(({ start, end, kind, role }) => ({
        excerpt: text.slice(start, end),
        kind,
        role,
      })),
    ).toEqual([
      { excerpt: 'Review the cedar invoice archive', kind: 'action', role: 'inspect' },
      { excerpt: 'Navigation remains unchanged', kind: 'constraint', role: undefined },
      { excerpt: 'Write a report.', kind: 'action', role: 'compose' },
    ]);
    expect(result.scopes.every((scope) => !Object.hasOwn(scope, 'text'))).toBe(true);
  });

  test('does not guess role, conflict precedence, or coordinated action binding', () => {
    const wrongRole = inspectRoutingObligations(
      'Rewrite the cedar invoice archive.',
      [invoice],
      normalize,
    );
    expect(wrongRole.decisions[0]?.status).toBe('held');
    const conflict = inspectRoutingObligations(
      'Do not inspect the cedar invoice archive. Inspect the cedar invoice archive now.',
      [invoice],
      normalize,
    );
    expect(conflict.scopes.map((scope) => scope.kind)).toEqual(['constraint', 'action']);
    expect(conflict.decisions[0]?.status).toBe('held');
    const joined = inspectRoutingObligations(
      'Create a weekly chart and write a report.',
      [parent, child],
      normalize,
    );
    expect(joined.scopes.map((scope) => scope.kind)).toEqual(['held']);
    expect(joined.relations[0]?.status).toBe('held');
  });

  test('holds quotation ambiguity before any split or relevant-text rewrite', () => {
    for (const text of [
      'Write a report where a speaker said "all is well but reorganize the navigation".',
      'Write a report where a speaker said “all is well but reorganize the navigation”.',
      "Write a report where a speaker said 'all is well but reorganize the navigation'.",
      'Write a report where a speaker said ‘all is well but reorganize the navigation’.',
      'Write a report where a speaker said `all is well but reorganize the navigation`.',
      'Write a report where a speaker said "all is well. Reorganize the navigation.',
      'Write a report where a speaker said “all is well. Reorganize the navigation.',
      'Reorganize the "navigation" heading.',
      'Write a report where a speaker said «all is well but reorganize the navigation».',
    ]) {
      const result = inspectRoutingObligations(text, [parent, navigation], normalize);
      expect(result.graphHeld).toBe(
        'Quotation boundaries are unresolved by the shadow scope splitter',
      );
      expect(result.scopes).toEqual([]);
      expect(
        result.decisions.map(({ status, priorMatched }) => ({ status, priorMatched })),
      ).toEqual([
        { status: 'held', priorMatched: true },
        { status: 'held', priorMatched: true },
      ]);
      expect(result.decisions.every((decision) => decision.activeScopeIds.length === 0)).toBe(true);
    }

    const protectedAndRejected = inspectRoutingObligations(
      'Write a report with a quoted "navigation" word.',
      [
        { ...parent, name: 'protected-core', protected: true },
        { ...navigation, name: 'prior-denied', priorMatched: false },
      ],
      normalize,
    );
    expect(
      protectedAndRejected.decisions.map(({ status, priorMatched }) => ({ status, priorMatched })),
    ).toEqual([
      { status: 'protected', priorMatched: true },
      { status: 'prior-rejected', priorMatched: false },
    ]);

    // An apostrophe between letters is not the beginning/end of a quotation.
    for (const text of [
      "Review the team's cedar invoice archive. Don't rename the banner.",
      'Review the team’s cedar invoice archive. Don’t rename the banner.',
    ]) {
      const result = inspectRoutingObligations(text, [invoice], normalize);
      expect(result.graphHeld).toBeUndefined();
      expect(result.scopes.map((scope) => scope.kind)).toEqual(['action', 'constraint']);
      expect(result.decisions[0]?.status).toBe('corroborated');
    }
  });

  test('holds partial constraint or unbound-compound intersections below the existing threshold', () => {
    for (const text of [
      'Review cedar invoice archive. Do not inspect the archive.',
      'Do not inspect the archive. Review cedar invoice archive.',
      'Review cedar invoice archive. Do not rename the archive.',
      'Review cedar invoice archive. Write a report while preserving the archive.',
    ]) {
      const result = inspectRoutingObligations(text, [invoice], normalize);
      expect(result.decisions[0]).toMatchObject({
        status: 'held',
        priorMatched: true,
        threshold: 3,
        activeScopeIds: [],
      });
      expect(
        result.decisions[0]!.witnesses.some(
          (witness) => witness.kind === 'action' && witness.meetsThreshold,
        ),
      ).toBe(true);
      expect(
        result.decisions[0]!.witnesses.some(
          (witness) =>
            (witness.kind === 'constraint' || witness.kind === 'held') && !witness.meetsThreshold,
        ),
      ).toBe(true);
    }
    const disjoint = inspectRoutingObligations(
      'Review cedar invoice archive. Do not recolor the banner.',
      [invoice],
      normalize,
    );
    expect(disjoint.decisions[0]?.status).toBe('corroborated');
  });

  test('prior rejection and core/pin protection are never changed by a positive shadow witness', () => {
    const rejected = { ...invoice, name: 'prior-denied', priorMatched: false };
    const pinned = { ...invoice, name: 'protected-core', protected: true };
    const result = inspectRoutingObligations(
      'Inspect cedar invoice archive.',
      [rejected, pinned],
      normalize,
    );
    expect(result.decisions.map(({ status, priorMatched }) => ({ status, priorMatched }))).toEqual([
      { status: 'prior-rejected', priorMatched: false },
      { status: 'protected', priorMatched: true },
    ]);
    expect(result.decisions.every((decision) => decision.activeScopeIds.length === 0)).toBe(true);
  });

  test('inert history is not resurrected, and evidence remains request-local after edits', () => {
    const irrelevant = inspectRoutingObligations(
      'A historical note says "cedar invoice archive". The current task is to summarize a poem.',
      [invoice],
      normalize,
    );
    expect(irrelevant.graphHeld).toBe(
      'Quotation boundaries are unresolved by the shadow scope splitter',
    );
    expect(irrelevant.decisions[0]?.status).toBe('held');
    const plainHistory = inspectRoutingObligations(
      'A historical note mentioned cedar invoice archive. The current task is to summarize a poem.',
      [invoice],
      normalize,
    );
    expect(plainHistory.decisions[0]?.status).toBe('uncorroborated');
    const edited: ShadowCandidate = {
      ...invoice,
      proof: { kind: 'example', specificTerms: ['blue', 'garden', 'plan'] },
    };
    expect(
      inspectRoutingObligations('Review cedar invoice archive.', [edited], normalize).decisions[0]
        ?.status,
    ).toBe('uncorroborated');
    expect(
      inspectRoutingObligations('Review cedar invoice archive.', [invoice], normalize).decisions[0]
        ?.status,
    ).toBe('corroborated');
  });

  test('bounds oversized prompts and duplicate candidates without silently treating them as admitted', () => {
    const oversize = inspectRoutingObligations('x'.repeat(16_385), [invoice], normalize);
    expect(oversize.graphHeld).toBeTruthy();
    expect(oversize.decisions[0]?.status).toBe('held');
    const duplicate = inspectRoutingObligations(
      'Inspect cedar invoice archive.',
      [invoice, invoice],
      normalize,
    );
    expect(duplicate.graphHeld).toBeTruthy();
    expect(duplicate.omittedCandidates).toBe(2);
    expect(duplicate.decisions).toEqual([]);
  });
});
