import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assembleMemoryContext,
  formatMemoryForContext,
  formatMemoryForContextDetailed,
  formatMemoryForContextWithRecall,
  loadMemorySettings,
  mergeCompactionMemoryForRetry,
  resolveMemoryRoot,
  type MemoryContext,
  type MemoryFile,
} from './unified-memory';
import { DEFAULT_MEMORY_SETTINGS } from './unified-memory';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function memFile(path: string, content: string): MemoryFile {
  return {
    path,
    content,
    exists: true,
    lastModified: 1,
    size: content.length,
    revision: 'test',
  };
}

function contextWith(partial: Partial<MemoryContext>): MemoryContext {
  return {
    universal: null,
    project: null,
    session: null,
    rules: null,
    settings: { ...DEFAULT_MEMORY_SETTINGS },
    ...partial,
  };
}

describe('fair memory budget allocation', () => {
  it('never lets one giant tier starve the others out of the context', () => {
    const hugeSession = `## big\n${'session filler line\n'.repeat(2000)}`;
    const context = contextWith({
      rules: memFile('/r/rules.md', 'rule: be precise'),
      session: memFile('/r/session.md', hugeSession),
      project: memFile('/r/project.md', 'project fact: the migration target is postgres'),
      universal: memFile('/r/universal.md', 'universal fact: user prefers terse answers'),
    });
    const result = formatMemoryForContextDetailed(context);
    expect(result.truncated).toBe(true);
    // Every tier survives with real content — the pre-fix behavior dropped
    // project and universal entirely once session memory ate the budget.
    expect(result.text).toContain('rule: be precise');
    expect(result.text).toContain('project fact: the migration target is postgres');
    expect(result.text).toContain('universal fact: user prefers terse answers');
    expect(result.text).toContain('session filler line');
    expect(result.text).toContain('[Memory truncated by context budget]');
    // Budget discipline: output stays inside the configured ceiling.
    expect(result.text.length).toBeLessThanOrEqual(8000 * 4 + 200);
  });

  it('is identical to whole-file injection when everything fits', () => {
    const context = contextWith({
      session: memFile('/r/session.md', 'small session fact'),
      project: memFile('/r/project.md', 'small project fact'),
    });
    const result = formatMemoryForContextDetailed(context);
    expect(result.truncated).toBe(false);
    expect(result.text).toContain('small session fact');
    expect(result.text).toContain('small project fact');
    expect(result.text).not.toContain('[Memory truncated');
  });

  it('priority order still decides who keeps excess budget', () => {
    // Session and project both exceed their fair share; session (higher
    // priority) must retain strictly more content than project.
    const filler = (tag: string) => `${tag}\n${'x'.repeat(20000)}`;
    const context = contextWith({
      session: memFile('/r/session.md', filler('SESSION-START')),
      project: memFile('/r/project.md', filler('PROJECT-START')),
    });
    const result = formatMemoryForContextDetailed(context);
    const sessionIndex = result.text.indexOf('SESSION-START');
    const projectIndex = result.text.indexOf('PROJECT-START');
    expect(sessionIndex).toBeGreaterThanOrEqual(0);
    const sessionBlock = result.text.slice(sessionIndex, projectIndex);
    const projectBlock = result.text.slice(projectIndex);
    expect(sessionBlock.length).toBeGreaterThan(projectBlock.length);
  });
});

describe('context-shrink memory floor', () => {
  it('a hard-capped override keeps rules and the session head instead of nothing', () => {
    const context = contextWith({
      rules: memFile('/r/rules.md', 'rule: never invent citations'),
      session: memFile('/r/session.md', `session head fact\n${'tail\n'.repeat(500)}`),
      project: memFile('/r/project.md', 'project fact'),
    });
    const floor = formatMemoryForContext(context, { maxCharsOverride: 1600 });
    expect(floor.length).toBeLessThanOrEqual(1750);
    expect(floor).toContain('rule: never invent citations');
    expect(floor).toContain('session head fact');
  });
});

describe('query-aware memory recall wiring', () => {
  function seedProject(
    root: string,
    files: { session?: string; project?: string; rules?: string },
  ) {
    mkdirSync(join(root, '.koryphaios', 'sessions', 's1'), { recursive: true });
    mkdirSync(join(root, '.koryphaios', 'memory'), { recursive: true });
    mkdirSync(join(root, '.koryphaios', 'rules'), { recursive: true });
    // Deterministic scope: no host universal memory, no external provider.
    writeFileSync(
      join(root, '.koryphaios', 'memory-settings.json'),
      JSON.stringify({
        universalMemoryEnabled: false,
        externalMemoryEnabled: false,
      }),
    );
    if (files.session)
      writeFileSync(join(root, '.koryphaios', 'sessions', 's1', 'memory.md'), files.session);
    if (files.project)
      writeFileSync(join(root, '.koryphaios', 'memory', 'project.md'), files.project);
    if (files.rules) writeFileSync(join(root, '.koryphaios', 'rules', 'rules.md'), files.rules);
  }

  it('keeps isolated worker automatic memory on the parent chat settings root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kory-worker-memory-root-'));
    roots.push(root);
    seedProject(root, {
      session: 'Current chat decision: align the chart to UTC.',
      project: 'Project decision: use the shared chart schema.',
    });
    // No live universal memory, semantic endpoint, external store, or rule
    // file participates in this fixture.
    writeFileSync(
      join(root, '.koryphaios', 'memory-settings.json'),
      JSON.stringify({
        universalMemoryEnabled: false,
        rulesEnabled: false,
        externalMemoryEnabled: false,
        semanticMemoryMode: 'off',
      }),
    );
    mkdirSync(join(root, '.koryphaios', 'sessions', 's2'), { recursive: true });
    writeFileSync(
      join(root, '.koryphaios', 'sessions', 's2', 'memory.md'),
      'Private other-chat decision: use local time.',
    );
    const worktree = join(root, '.trees', 'worker-a');
    mkdirSync(worktree, { recursive: true });

    // Ordinary isolated worktrees of a standalone project are not registered
    // session-owned checkouts or ancestor workspaces. The old root is wrong;
    // even memory settings would have fallen back to their defaults.
    expect(resolveMemoryRoot(worktree)).toBe(worktree);
    expect(loadMemorySettings(worktree).universalMemoryEnabled).toBe(true);

    // This is the same settingsRoot already used by the worker memory tools.
    const context = assembleMemoryContext(root, 's1');
    expect(context.settings.universalMemoryEnabled).toBe(false);
    expect(context.universal).toBeNull();
    expect(context.rules).toBeNull();
    const formatted = await formatMemoryForContextWithRecall(
      context,
      root,
      's1',
      'What chart decision should I follow?',
    );
    expect(formatted).toContain('Current chat decision: align the chart to UTC.');
    expect(formatted).toContain('Project decision: use the shared chart schema.');
    expect(formatted).not.toContain('Private other-chat decision');

    // Assert the exact ordinary worker call sites use that canonical tool
    // root while the execution directory remains the isolated worktree.
    const source = readFileSync(join(import.meta.dir, '../kory/manager.ts'), 'utf8');
    expect(source).toContain('const workerMemoryRoot = ctx.settingsRoot ?? workerWorkingDirectory;');
    expect(source).toContain('assembleAgentContext(workerMemoryRoot, workerSettings)');
    expect(source).toContain('assembleMemoryContext(workerMemoryRoot, sessionId)');
    expect(source).toMatch(
      /formatMemoryForContextWithRecall\(\s*workerMemory,\s*workerMemoryRoot,\s*sessionId,/,
    );
    expect(source).toContain('workingDirectory: workerWorkingDirectory,');
    expect(source).not.toContain('assembleMemoryContext(workerWorkingDirectory, sessionId)');
  });

  it('recovers relevant overflow content instead of silently truncating it away', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kory-recall-test-'));
    roots.push(root);
    // The fact that matters is deep inside the over-budget session memory —
    // exactly what sequential truncation used to lose. 2500 filler lines
    // exceed the default 8000-token (32000-char) injection budget.
    const filler = Array.from({ length: 2500 }, (_, i) => `filler line ${i}`).join('\n');
    seedProject(root, {
      session: `${filler}\nthe provenance replication experiment needs voyage embeddings\n${filler}`,
    });
    const context = assembleMemoryContext(root, 's1');
    const recalled = await formatMemoryForContextWithRecall(
      context,
      root,
      's1',
      'what does the provenance replication experiment need?',
    );
    expect(recalled).toContain('## Relevant Memory Recall');
    expect(recalled).toContain('voyage embeddings');
    expect(recalled).toContain('Partial recall');
    // Budget is never exceeded by the recall sections.
    expect(recalled.length).toBeLessThanOrEqual(8000 * 4 + 500);
  });

  it('adds no recall section when memory already fits whole', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kory-recall-test-'));
    roots.push(root);
    writeFileSync;
    mkdirSync(join(root, '.koryphaios'), { recursive: true });
    writeFileSync(
      join(root, '.koryphaios', 'memory-settings.json'),
      JSON.stringify({ universalMemoryEnabled: false, externalMemoryEnabled: false }),
    );
    mkdirSync(join(root, '.koryphaios', 'sessions', 's1'), { recursive: true });
    writeFileSync(join(root, '.koryphaios', 'sessions', 's1', 'memory.md'), 'one small fact');
    const context = assembleMemoryContext(root, 's1');
    const result = await formatMemoryForContextWithRecall(context, root, 's1', 'one small fact');
    expect(result).not.toContain('## Relevant Memory Recall');
    expect(result).toContain('one small fact');
  });

  it('recall failure never costs the deterministic injection', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kory-recall-test-'));
    roots.push(root);
    seedProject(root, { session: 'kept no matter what' });
    const context = assembleMemoryContext(root, 's1');
    // A root that cannot be searched still formats: the try/catch contract.
    const result = await formatMemoryForContextWithRecall(context, root, 's1', '');
    expect(result).toContain('kept no matter what');
  });
});

describe('compaction memory merge retry', () => {
  const prior = '# Memory\n- fact alpha\n- fact beta\n';
  const durable = '# Memory\n- fact alpha\n- fact beta\n- compaction decision gamma\n';

  it('returns the durable memory verbatim when the file did not actually change', () => {
    expect(mergeCompactionMemoryForRetry(prior, prior, durable)).toBe(durable.trim());
  });

  it('preserves user lines added during compaction', () => {
    const current = `${prior}- user added delta\n`;
    const merged = mergeCompactionMemoryForRetry(prior, current, durable)!;
    expect(merged).toContain('compaction decision gamma');
    expect(merged).toContain('user added delta');
    expect(merged).toContain('User additions preserved during compaction');
  });

  it('respects user deletions — deleted lines stay deleted even inside the compaction output', () => {
    const current = '# Memory\n- fact alpha\n- user note\n';
    const merged = mergeCompactionMemoryForRetry(prior, current, durable)!;
    expect(merged).toContain('user note');
    // Beta was deleted by the user but carried verbatim into the compaction
    // document. The subtraction pass strips it — deletion is intent.
    expect(merged).not.toContain('fact beta');
    expect(merged).toContain('fact alpha');
    expect(merged).toContain('compaction decision gamma');
  });

  it('an edit-in-place does not leave the stale version behind', () => {
    const current = '# Memory\n- fact alpha v2\n- fact beta\n';
    const merged = mergeCompactionMemoryForRetry(prior, current, durable)!;
    // The correction arrives as an addition; the stale verbatim original is
    // subtracted out of the compaction document. No contradiction survives.
    expect(merged).toContain('fact alpha v2');
    expect(merged).not.toContain('- fact alpha\n');
    expect(merged).toContain('fact beta');
  });

  it('never strips structural header lines even if the user removed them', () => {
    const current = '- fact alpha\n- fact beta\n';
    const merged = mergeCompactionMemoryForRetry(prior, current, durable)!;
    expect(merged).toContain('# Memory');
  });

  it('abstains when the user wholesale rewrote the file', () => {
    expect(mergeCompactionMemoryForRetry(prior, 'completely new memory\n', durable)).toBeNull();
  });

  it('avoids duplicating additions the compaction already incorporated', () => {
    const current = `${prior}- compaction decision gamma\n`;
    const merged = mergeCompactionMemoryForRetry(prior, current, durable)!;
    expect(merged).not.toContain('User additions preserved');
    expect(merged).toBe(durable.trim());
  });

  it('returns null for empty durable memory', () => {
    expect(mergeCompactionMemoryForRetry(prior, prior, '  ')).toBeNull();
  });
});
