import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const skillsHome = mkdtempSync(join(tmpdir(), 'kory-route-skills-home-'));
const projectRoot = mkdtempSync(join(tmpdir(), 'kory-route-skills-project-'));
process.env.KORYPHAIOS_SKILLS_HOME = skillsHome;

const { Elysia } = await import('elysia');
const { buildLocalBearerToken } = await import('../../auth/local-route-auth');
const { localAuth } = await import('../../auth/local-auth');
const { listSkills, BUNDLED_SKILL_DEFINITIONS } = await import('../../kory/skills');
const { bundledV1SkillsRoot } = await import('../../kory/skill-packages');
const { withSkillHealthPhaseObservation } =
  await import('../../kory/skill-health-phase-observation');
const { errorHandler } = await import('../../middleware/error-handling');
const { agentSettingsRoutes } = await import('./agent-settings');

const app = new Elysia().onError(errorHandler).use(agentSettingsRoutes);
let authorization = '';

beforeAll(() => {
  authorization = buildLocalBearerToken(localAuth.createSession(['*']));
});

afterAll(() => {
  delete process.env.KORYPHAIOS_SKILLS_HOME;
  rmSync(projectRoot, { recursive: true, force: true });
  rmSync(skillsHome, { recursive: true, force: true });
});

function request(path: string, body: unknown, method = 'POST'): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: {
      authorization,
      'content-type': 'application/json',
      'x-koryphaios-project': projectRoot,
    },
    body: JSON.stringify(body),
  });
}

function getRequest(path: string): Request {
  return new Request(`http://localhost${path}`, {
    headers: {
      authorization,
      'x-koryphaios-project': projectRoot,
    },
  });
}

describe('agent settings skill routes', () => {
  test('V0.5 preview exposes every first-party name with exact current readiness, no inherited evidence', async () => {
    // Read the actual bundled source dates rather than assuming this release's
    // official verification sources remain fresh forever. Compute the expected
    // source deadline independently of the preview implementation.
    const sidecar = JSON.parse(
      readFileSync(join(bundledV1SkillsRoot(), 'verification', 'kory.json'), 'utf8'),
    ) as { name: string; sources: Array<{ verifiedAt: string; staleAfterDays: number }> };
    expect(sidecar.name).toBe('verification');
    expect(sidecar.sources.length).toBeGreaterThan(0);
    const freshnessDeadline = Math.min(
      ...sidecar.sources.map((source) => {
        const verified = Date.parse(`${source.verifiedAt}T00:00:00.000Z`);
        expect(Number.isFinite(verified)).toBe(true);
        expect(Number.isInteger(source.staleAfterDays) && source.staleAfterDays > 0).toBe(true);
        return verified + source.staleAfterDays * 86_400_000;
      }),
    );
    // At the exact UTC deadline the source is still fresh. Only if the
    // request itself crosses that instant may either phase be observed.
    const { requestedAt, res, receivedAt } = await withSkillHealthPhaseObservation(async () => {
      const requestedAt = Date.now();
      const res = await app.handle(getRequest('/api/agent/skills/invocations'));
      const receivedAt = Date.now();
      return { requestedAt, res, receivedAt };
    });
    expect(res.status).toBe(200);
    const payload = (await res.json()) as any;
    expect(payload.release).toMatchObject({
      displayVersion: 'V0.5',
      channel: 'preview',
      expectedPackageCount: 186,
    });
    const names = BUNDLED_SKILL_DEFINITIONS.map((s) => s.name).sort();
    expect(payload.data.map((s: any) => s.name).sort()).toEqual(names);
    expect(payload.data.filter((s: any) => s.preview?.status === 'qualified')).toHaveLength(0);
    expect(payload.data.every((s: any) => s.preview && s.version)).toBe(true);
    const unavailable = payload.data.find((s: any) => s.name === 'game-spatial-interface');
    expect(unavailable.preview).toMatchObject({ status: 'blocked', automaticAllowed: false });
    expect(unavailable.preview.reasons.join(' ')).toContain('VR/AR');
    const verification = payload.data.find((s: any) => s.name === 'verification');
    const expected = [requestedAt, receivedAt].map((now) => ({
      status: now > freshnessDeadline ? 'blocked' : 'unmeasured',
      qualification: 'unmeasured',
      automaticAllowed: now <= freshnessDeadline,
      staleReason: now > freshnessDeadline,
    }));
    expect(expected).toContainEqual({
      status: verification.preview.status,
      qualification: verification.preview.qualification,
      automaticAllowed: verification.preview.automaticAllowed,
      staleReason: verification.preview.reasons.includes(
        'Source provenance is stale; refresh before automatic use.',
      ),
    });
  }, 30_000);
  test('exposes a stewarded health snapshot for the expanded skill library', async () => {
    const response = await app.handle(getRequest('/api/agent/skills/health'));
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      ok: boolean;
      data: {
        summary: { active: number; stewarded: number };
        records: Array<{
          name: string;
          steward: { displayLabel: string; model: string } | null;
        }>;
      };
    };
    expect(payload.ok).toBe(true);
    const bundledNames = BUNDLED_SKILL_DEFINITIONS.map((skill) => skill.name).sort();
    expect(payload.data.summary.active).toBe(bundledNames.length);
    expect(payload.data.summary.stewarded).toBe(bundledNames.length);
    expect(payload.data.records.map((record) => record.name).sort()).toEqual(bundledNames);
    expect(
      payload.data.records.find((record) => record.name === 'dash-free-writing')?.steward,
    ).toMatchObject({ model: 'chatgpt-web/pro' });
    expect(
      payload.data.records.find((record) => record.name === 'planning')?.steward,
    ).toMatchObject({
      displayLabel: 'Skill steward — planning',
      model: 'chatgpt-web/pro',
    });
  });

  test('serves a lightweight project-aware skill invocation catalog', async () => {
    const personalDirectory = join(skillsHome, 'zz-route-manual-skill');
    const projectDirectory = join(projectRoot, '.koryphaios', 'skills', 'zz-route-project-skill');
    const skillContent = (
      name: string,
      invocationMode: 'model-invoked' | 'user-invoked',
      activation: string,
    ) => `---
name: ${name}
description: Exercise ${name} through the invocation route. Use when composer skill discovery is audited.
metadata:
  koryphaios:
    version: 1.0.0
    baseVersion: 1.0.0
    baseHash: ${name}-test
    activation: ["${activation}"]
    invocationMode: ${invocationMode}
    contextBudget: 1000
    sourceScope: local-only
---
# ${name}

Apply the ${name} procedure and report concise completion evidence.
`;
    mkdirSync(personalDirectory, { recursive: true });
    mkdirSync(projectDirectory, { recursive: true });
    writeFileSync(
      join(personalDirectory, 'SKILL.md'),
      skillContent('zz-route-manual-skill', 'user-invoked', 'route manual catalog audit'),
    );
    writeFileSync(
      join(projectDirectory, 'SKILL.md'),
      skillContent('zz-route-project-skill', 'model-invoked', 'route project catalog audit'),
    );

    try {
      const response = await app.handle(getRequest('/api/agent/skills/invocations'));
      expect(response.status).toBe(200);
      const payload = (await response.json()) as {
        ok: boolean;
        data: Array<{
          name: string;
          source: string;
          invocationMode: string;
          activation: string[];
          bundled: boolean;
          collision: boolean;
          content?: string;
          instructions?: string;
        }>;
      };
      expect(payload.ok).toBe(true);
      const byName = new Map(payload.data.map((entry) => [entry.name, entry]));
      expect(byName.get('zz-route-manual-skill')).toMatchObject({
        source: 'personal',
        invocationMode: 'user-invoked',
        activation: ['route manual catalog audit'],
        bundled: false,
        collision: false,
      });
      expect(byName.get('zz-route-project-skill')).toMatchObject({
        source: 'project',
        invocationMode: 'model-invoked',
        activation: ['route project catalog audit'],
      });
      expect(byName.get('plan-mode')).toMatchObject({
        source: 'personal',
        invocationMode: 'user-invoked',
        bundled: true,
      });
      expect(byName.get('zz-route-manual-skill')).not.toHaveProperty('content');
      expect(byName.get('zz-route-manual-skill')).not.toHaveProperty('instructions');
      expect(
        payload.data.findIndex((entry) => entry.name === 'zz-route-manual-skill'),
      ).toBeLessThan(payload.data.findIndex((entry) => entry.name === 'zz-route-project-skill'));
    } finally {
      rmSync(personalDirectory, { recursive: true, force: true });
      rmSync(projectDirectory, { recursive: true, force: true });
    }
  });

  test('accepts protocol-v3 evaluation evidence through the live API', async () => {
    const response = await app.handle(
      request('/api/agent/skills/evaluations', {
        id: 'route-protocol-v3-infrastructure-run',
        skill: 'skill-authoring-evaluation',
        revisionHash: 'a'.repeat(64),
        caseId: 'skill-authoring-full-task-routing-repair',
        provider: 'test-provider',
        model: 'subject-model',
        harnessVersion: 'v3',
        role: 'worker',
        evaluator: 'deterministic',
        passed: false,
        quality: 0,
        verification: 0,
        integrityFailure: false,
        evidence: ['provider-timeout-log'],
        recordedAt: '2026-09-01T21:30:00Z',
        protocolVersion: 3,
        variant: 'without-skill',
        caseCategory: 'full-task',
        comparisonId: 'route-protocol-v3-pair',
        routing: {
          expectedSelection: true,
          selected: false,
          selectedSkills: ['testing-engineering'],
          expectedSkills: ['skill-authoring-evaluation'],
          forbiddenSkills: ['plugin-creator'],
        },
        suiteId: 'skill-authoring-evaluation:v1.0.0:held-out',
        scenarioId: 'skill-authoring-full-task-routing-repair',
        experimentId: 'route-protocol-v3-pair:without-skill',
        infrastructureFailure: {
          kind: 'provider',
          retryable: true,
          evidence: ['provider-timeout-log'],
          detail: 'Synthetic provider timeout used to verify the V3 API contract.',
        },
        artifacts: [
          {
            kind: 'log',
            location: 'artifact://provider-timeout-log',
            sha256: 'b'.repeat(64),
          },
        ],
      }),
    );

    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      ok: boolean;
      data: {
        protocolVersion: number;
        suiteId: string;
        scenarioId: string;
        experimentId: string;
        routing: { selectedSkills: string[]; expectedSkills: string[]; forbiddenSkills: string[] };
        infrastructureFailure: { kind: string };
        artifacts: Array<{ kind: string; location: string }>;
      };
    };
    expect(payload.ok).toBe(true);
    expect(payload.data).toMatchObject({
      protocolVersion: 3,
      suiteId: 'skill-authoring-evaluation:v1.0.0:held-out',
      scenarioId: 'skill-authoring-full-task-routing-repair',
      experimentId: 'route-protocol-v3-pair:without-skill',
      routing: {
        selectedSkills: ['testing-engineering'],
        expectedSkills: ['skill-authoring-evaluation'],
        forbiddenSkills: ['plugin-creator'],
      },
      infrastructureFailure: { kind: 'provider' },
      artifacts: [{ kind: 'log', location: 'artifact://provider-timeout-log' }],
    });
  });

  test('validates legacy and v2 native documents through one compatible endpoint', async () => {
    const legacyResponse = await app.handle(
      request('/api/agent/skills/validate', {
        content: 'not a frontmatter skill',
      }),
    );
    expect(legacyResponse.status).toBe(200);
    const legacyPayload = (await legacyResponse.json()) as {
      ok: boolean;
      data: { valid: boolean };
    };
    expect(legacyPayload).toMatchObject({ ok: true, data: { valid: false } });

    const nativeResponse = await app.handle(
      request('/api/agent/skills/validate', {
        document: {
          kind: 'html',
          extension: 'html',
          renderer: 'html',
          mediaType: 'text/html',
        },
        sourceContent: '<article><p>Inspect evidence and report exact gaps.</p></article>',
        coreInstructions: 'Inspect evidence and report exact gaps.',
      }),
    );
    expect(nativeResponse.status).toBe(200);
    const nativePayload = (await nativeResponse.json()) as {
      ok: boolean;
      data: { valid: boolean; warnings: string[] };
    };
    expect(nativePayload.ok).toBe(true);
    expect(nativePayload.data.valid).toBe(true);
    expect(nativePayload.data.warnings.join(' ')).toContain('scriptless sandbox');
  });

  test('requires compare-and-swap identity for legacy draft saves', async () => {
    const active = listSkills(projectRoot).find(
      (skill) =>
        skill.name === 'implementation' && skill.source === 'personal' && skill.state === 'active',
    )!;
    const path = '/api/agent/skills/implementation/draft';

    const missingHash = await app.handle(
      request(path, { source: 'personal', content: active.content }, 'PUT'),
    );
    expect(missingHash.status).toBe(400);

    const staleHash = await app.handle(
      request(
        path,
        { source: 'personal', content: active.content, expectedHash: '0'.repeat(64) },
        'PUT',
      ),
    );
    expect(staleHash.status).toBe(409);
    expect(await staleHash.json()).toMatchObject({ ok: false, code: 'CONFLICT' });
  });

  test('returns the live budget-preview shape and reports lossless instruction overflow', async () => {
    const response = await app.handle(
      request('/api/agent/skills/resolve', {
        prompt: 'Build an accessible browser analytics interface',
        options: { contextBudget: 16_000 },
      }),
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      ok: boolean;
      data: {
        planningOnly: boolean;
        planningLimit: string;
        selected: Array<{
          representation?: string;
          contextCost?: number;
          fullContextCost?: number;
          omittedDetailChars?: number;
          promptText?: string;
        }>;
        compressedByBudget?: Array<{
          name?: string;
          representation?: string;
          contextCost?: number;
          fullContextCost?: number;
          omittedDetailChars?: number;
        }>;
        totalContextCost: number;
        contextBudget: number;
        contextOverheadCost: number;
        promptText: string;
        rejectedCandidates: Array<{ name: string; reason: string }>;
        rejectedCandidateCount: number;
        rejectedCandidatesTruncated: boolean;
        blocked: boolean;
        hierarchyErrors: string[];
        warnings: string[];
        omittedLazyAncestors: string[];
      };
    };
    expect(payload.ok).toBe(true);
    expect(payload.data.planningOnly).toBe(true);
    expect(payload.data.planningLimit).toContain('Final manager selection is recomputed');
    // Mandatory overflow degrades gracefully: the preview is not blocked, and
    // the overflow is reported as warnings instead of hierarchy errors.
    expect(payload.data.blocked).toBe(false);
    expect(payload.data.hierarchyErrors).toEqual([]);
    expect(payload.data.warnings.join(' ')).toContain('Mandatory skill guidance requires');
    expect(Array.isArray(payload.data.compressedByBudget)).toBe(true);
    expect(payload.data.compressedByBudget!.length).toBeGreaterThan(0);
    for (const item of payload.data.selected) {
      expect(['full', 'compact', 'minimal']).toContain(item.representation!);
      expect(typeof item.contextCost).toBe('number');
      expect(typeof item.fullContextCost).toBe('number');
      expect(typeof item.omittedDetailChars).toBe('number');
      expect(item.contextCost).toBe(item.promptText?.length);
    }
    for (const item of payload.data.compressedByBudget!) {
      expect(typeof item.name).toBe('string');
      expect(['compact', 'minimal']).toContain(item.representation!);
      expect(typeof item.contextCost).toBe('number');
      expect(typeof item.fullContextCost).toBe('number');
      expect(typeof item.omittedDetailChars).toBe('number');
    }
    expect(
      payload.data.selected.reduce((sum, item) => sum + (item.contextCost ?? 0), 0) +
        payload.data.contextOverheadCost,
    ).toBe(payload.data.totalContextCost);
    expect(payload.data.promptText.length).toBe(payload.data.totalContextCost);
    expect(payload.data.promptText).toContain('## Active local skills');
    expect(payload.data.promptText).toContain('Manifest sha256:');
    expect(payload.data.contextBudget).toBe(16_000);
    expect(payload.data.totalContextCost).toBeGreaterThan(16_000);
    expect(payload.data.rejectedCandidateCount).toBeGreaterThan(0);
    expect(payload.data.rejectedCandidates.length).toBeLessThanOrEqual(24);
    expect(
      payload.data.rejectedCandidates.every(
        (candidate) => candidate.name.length <= 64 && candidate.reason.length <= 240,
      ),
    ).toBe(true);
    expect(typeof payload.data.rejectedCandidatesTruncated).toBe('boolean');
    const roomyResponse = await app.handle(
      request('/api/agent/skills/resolve', {
        prompt: 'Build an accessible browser analytics interface',
        options: { contextBudget: 100_000 },
      }),
    );
    expect(roomyResponse.status).toBe(200);
    const roomy = (await roomyResponse.json()) as typeof payload;
    expect(roomy.data.blocked).toBe(false);
    expect(roomy.data.contextBudget).toBe(100_000);
    expect(roomy.data.totalContextCost).toBeLessThanOrEqual(roomy.data.contextBudget);
  });

  test('creates structured broader and facet relations through the live API', async () => {
    const response = await app.handle(
      request('/api/agent/skills', {
        source: 'project',
        name: 'native-release-review',
        description:
          'Review native release evidence and recovery behavior. Use when a desktop milestone needs an independent readiness check.',
        instructions:
          'Inspect the claimed behavior, reproduce critical paths, record unavailable checks, and reject unsupported completion claims.',
        domains: ['release', 'verification'],
        activation: ['native release review'],
        shouldTrigger: ['review this native release', 'verify this desktop milestone'],
        shouldNotTrigger: ['write a slogan', 'rename a local variable'],
        evidence: ['Reproduced native gates'],
        broader: ['verification'],
        facets: ['security-review'],
        requires: ['testing-engineering'],
        conflicts: ['documents-communication'],
        excludes: ['marketing only'],
        targetMedia: ['head-mounted display'],
        depth: 1,
        contextBudget: 2600,
      }),
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      ok: boolean;
      data: {
        state: string;
        content: string;
        metadata: {
          broader: string[];
          facets: string[];
          requires: string[];
          conflicts: string[];
          excludes: string[];
          targetMedia: string[];
          depth: number;
          contextBudget: number;
        };
      };
    };
    expect(payload.ok).toBe(true);
    expect(payload.data.state).toBe('draft');
    expect(payload.data.metadata).toMatchObject({
      broader: ['verification'],
      facets: ['security-review'],
      requires: ['testing-engineering'],
      conflicts: ['documents-communication'],
      excludes: ['marketing only'],
      targetMedia: ['head-mounted display'],
      depth: 1,
      contextBudget: 2600,
    });

    const originalDraft = payload.data.content;
    const duplicate = await app.handle(
      request('/api/agent/skills', {
        source: 'project',
        name: 'native-release-review',
        description:
          'Try to overwrite release evidence. Use when API conflict protection is being verified.',
        instructions:
          'This replacement content must be rejected without changing the existing structured skill draft.',
        domains: ['verification'],
        activation: ['overwrite release review'],
        shouldTrigger: ['overwrite the release review', 'test draft overwrite protection'],
        shouldNotTrigger: ['write a slogan', 'rename a local variable'],
        evidence: ['HTTP conflict and unchanged draft'],
      }),
    );
    expect(duplicate.status).toBe(409);
    const duplicatePayload = (await duplicate.json()) as { ok: boolean; code: string };
    expect(duplicatePayload).toMatchObject({ ok: false, code: 'CONFLICT' });

    const afterConflict = await app.handle(
      new Request('http://localhost/api/agent/skills', {
        headers: {
          authorization,
          'x-koryphaios-project': projectRoot,
        },
      }),
    );
    const afterPayload = (await afterConflict.json()) as {
      data: Array<{ name: string; state: string; content: string }>;
    };
    const afterDraft = afterPayload.data.find(
      (skill) => skill.name === 'native-release-review' && skill.state === 'draft',
    );
    expect(afterDraft?.content).toBe(originalDraft);

    const invalid = await app.handle(
      request('/api/agent/skills', {
        source: 'project',
        name: 'unsafe-relation',
        description:
          'Review unsafe relation handling. Use when structured skill metadata must reject unknown dependencies.',
        instructions:
          'Inspect structured relations, require known stable identifiers, and reject invalid graph changes before persistence.',
        domains: ['verification'],
        activation: ['unsafe relation review'],
        shouldTrigger: ['review this relation graph', 'verify structured skill metadata'],
        shouldNotTrigger: ['write a slogan', 'rename a local variable'],
        evidence: ['Rejected invalid relation'],
        broader: ['missing-skill'],
        targetMedia: ['any'],
        depth: 1,
        contextBudget: 2000,
      }),
    );
    expect(invalid.status).toBe(400);
  });

  test('creates a freeform draft through the skip-template API', async () => {
    const response = await app.handle(
      request('/api/agent/skills/freeform', {
        source: 'project',
        name: 'freeform-review',
        description: 'Follow a user-authored review process.',
        instructions:
          'Read the supplied material, apply my criteria, and return the evidence I requested.',
      }),
    );

    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      ok: boolean;
      data: { state: string; instructions: string; metadata: { activation: string[] } };
    };
    expect(payload.ok).toBe(true);
    expect(payload.data.state).toBe('draft');
    expect(payload.data.instructions).toContain('apply my criteria');
    expect(payload.data.metadata.activation).toEqual([]);
  });

  test('previews and confirms format conversion without mutating the active revision', async () => {
    const listed = await app.handle(
      new Request('http://localhost/api/agent/skills', {
        headers: {
          authorization,
          'x-koryphaios-project': projectRoot,
        },
      }),
    );
    const skills = (await listed.json()) as {
      data: Array<{ name: string; source: string; state: string; hash: string }>;
    };
    const active = skills.data.find(
      (skill) =>
        skill.name === 'implementation' && skill.source === 'personal' && skill.state === 'active',
    )!;
    const body = {
      source: 'personal',
      state: 'active',
      expectedHash: active.hash,
      document: {
        kind: 'html',
        extension: 'html',
        renderer: 'html',
        mediaType: 'text/html',
      },
    };
    const dryRun = await app.handle(
      request('/api/agent/skills/implementation/convert', { ...body, dryRun: true }),
    );
    expect(dryRun.status).toBe(200);
    const preview = (await dryRun.json()) as {
      data: { convertedContent: string; draft?: unknown; warnings: string[] };
    };
    expect(preview.data.convertedContent).toContain('<article><pre>');
    expect(preview.data.draft).toBeUndefined();
    expect(preview.data.warnings.length).toBeGreaterThan(0);

    const confirmed = await app.handle(
      request('/api/agent/skills/implementation/convert', { ...body, dryRun: false }),
    );
    expect(confirmed.status).toBe(200);
    const converted = (await confirmed.json()) as {
      data: { draft: { state: string; hash: string; document: { kind: string } } };
    };
    expect(converted.data.draft.state).toBe('draft');
    expect(converted.data.draft.document.kind).toBe('html');

    const staleTest = await app.handle(
      request('/api/agent/skills/implementation/test', {
        source: 'personal',
        state: 'draft',
        expectedHash: '0'.repeat(64),
      }),
    );
    expect(staleTest.status).toBe(409);
    expect(await staleTest.json()).toMatchObject({ ok: false, code: 'CONFLICT' });

    const staleActivation = await app.handle(
      request('/api/agent/skills/implementation/activate', {
        source: 'personal',
        expectedHash: '0'.repeat(64),
      }),
    );
    expect(staleActivation.status).toBe(409);
    expect(await staleActivation.json()).toMatchObject({ ok: false, code: 'CONFLICT' });
  });

  test('maps Elysia body-schema failures to a bounded client error', async () => {
    const response = await app.handle(
      request('/api/agent/skills', {
        source: 'project',
        name: 'missing-required-fields',
      }),
    );
    expect(response.status).toBe(400);
    const payload = (await response.json()) as {
      ok: boolean;
      error: string;
      code: string;
      correlationId: string;
    };
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe('VALIDATION_ERROR');
    expect(payload.error).toBe('Request does not match the required schema');
    expect(payload.error.length).toBeLessThan(120);
    expect(payload.correlationId.length).toBeGreaterThan(0);
  });
});
