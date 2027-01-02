import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  assembleMemoryContext,
  formatMemoryForContextDetailed,
  initializeProjectMemory,
  initializeUniversalMemory,
  initializeUniversalPreferences,
  initializeUniversalRules,
  isUnfilledMemoryTemplate,
  parseMemoryFrontmatter,
  saveMemorySettings,
} from '../../memory/unified-memory';
import { ForgetTool, ManageMemoryTool, RecallTool, RememberTool } from '../external-memory';
import { READ_ONLY_TOOLS } from '../permission-policy';
import type { ToolContext } from '../registry';

function makeContext(workingDirectory: string, sessionId = 'sess-1'): ToolContext {
  return {
    workingDirectory,
    settingsRoot: workingDirectory,
    sessionId,
    agentId: 'manager-1',
    agentRole: 'manager',
    isSandboxed: false,
    signal: new AbortController().signal,
  };
}

describe('local-first universal and project memory/rules/preferences system', () => {
  const originalKoryHome = process.env.KORY_HOME_DIR;
  let tempRoot = '';
  let fakeHome = '';
  let projectA = '';
  let projectB = '';

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'kory-local-mem-'));
    fakeHome = join(tempRoot, 'home');
    projectA = join(tempRoot, 'project-a');
    projectB = join(tempRoot, 'project-b');
    // Real project roots are required before project-scoped memory operations.
    mkdirSync(projectA);
    mkdirSync(projectB);
    process.env.KORY_HOME_DIR = fakeHome;
  });

  afterEach(() => {
    if (originalKoryHome === undefined) {
      delete process.env.KORY_HOME_DIR;
    } else {
      process.env.KORY_HOME_DIR = originalKoryHome;
    }
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('refuses settings for an unavailable project without creating it', () => {
    const unavailable = join(tempRoot, 'unavailable-project');
    expect(existsSync(unavailable)).toBe(false);
    expect(() => saveMemorySettings(unavailable, { universalMemoryEnabled: false })).toThrow(
      'Project directory is unavailable',
    );
    expect(existsSync(unavailable)).toBe(false);
  });

  it('enforces source and write controls across the memory tools', async () => {
    const ctx = makeContext(projectA);
    saveMemorySettings(projectA, { universalMemoryEnabled: false });
    const remember = new RememberTool();
    const save = (scope: string) =>
      remember.run(ctx, { id: 'r', name: 'remember', input: { scope, text: 'Keep this line' } });
    expect((await save('universal')).isError).toBe(true);
    expect((await save('project')).isError).toBe(false);
    saveMemorySettings(projectA, { agentMemoryEnabled: false });
    expect((await save('project')).isError).toBe(true);
    const forget = await new ForgetTool().run(ctx, {
      id: 'f',
      name: 'forget',
      input: { text: 'Keep this line' },
    });
    expect(forget.isError).toBe(true);
    const clear = await new ManageMemoryTool().run(ctx, {
      id: 'd',
      name: 'manage_memory',
      input: { action: 'delete', scope: 'project' },
    });
    expect(clear.isError).toBe(true);
    expect(assembleMemoryContext(projectA, null).project?.content).toContain('Keep this line');
  });

  it('skips unfilled boilerplate templates from assembled prompt context', () => {
    const universal = initializeUniversalMemory(projectA);
    const project = initializeProjectMemory(projectA);
    const universalRules = initializeUniversalRules(projectA);
    const universalPrefs = initializeUniversalPreferences(projectA);

    expect(isUnfilledMemoryTemplate(universal.content)).toBe(true);
    expect(isUnfilledMemoryTemplate(project.content)).toBe(true);
    expect(isUnfilledMemoryTemplate(universalRules.content)).toBe(true);
    expect(isUnfilledMemoryTemplate(universalPrefs.content)).toBe(true);

    const ctx = assembleMemoryContext(projectA, 'sess-1');
    const formatted = formatMemoryForContextDetailed(ctx);
    expect(formatted.text).toBe('');
  });

  it('lets agents remember universal preferences and rules without external memory and isolates project memory per project', async () => {
    const remember = new RememberTool();
    const ctxA = makeContext(projectA);
    const ctxB = makeContext(projectB);

    // Store a universal user preference (defaults to scope="universal" for kind="preferences")
    const prefRes = await remember.run(ctxA, {
      id: 'c1',
      name: 'remember',
      input: {
        text: 'User hates long responses; keep replies concise and direct.',
        kind: 'preferences',
        section: 'Communication Style',
      },
    });
    expect(prefRes.isError).toBe(false);
    const prefData = JSON.parse(prefRes.output);
    expect(prefData.stored).toBe(true);
    expect(prefData.scope).toBe('universal');
    expect(prefData.kind).toBe('preferences');

    // Duplicate call should deduplicate cleanly
    const dupRes = await remember.run(ctxA, {
      id: 'c2',
      name: 'remember',
      input: {
        text: 'User hates long responses; keep replies concise and direct.',
        kind: 'preferences',
        section: 'Communication Style',
      },
    });
    expect(dupRes.isError).toBe(false);
    expect(JSON.parse(dupRes.output).deduplicated).toBe(true);

    // Store a universal rule
    const ruleRes = await remember.run(ctxA, {
      id: 'c3',
      name: 'remember',
      input: {
        text: 'Always run tests before claiming a fix is complete.',
        scope: 'universal',
        kind: 'rules',
      },
    });
    expect(ruleRes.isError).toBe(false);

    // Store a project-A-only memory
    const projARes = await remember.run(ctxA, {
      id: 'c4',
      name: 'remember',
      input: {
        text: 'Project A deploys via Fly.io in region sjc.',
        scope: 'project',
        kind: 'memory',
      },
    });
    expect(projARes.isError).toBe(false);

    // Project A sees universal preferences, universal rules, AND Project A memory
    const assembledA = formatMemoryForContextDetailed(assembleMemoryContext(projectA, 'sess-1'));
    expect(assembledA.text).toContain('## Universal Rules');
    expect(assembledA.text).toContain('Always run tests before claiming a fix is complete.');
    expect(assembledA.text).toContain('## Universal User Preferences');
    expect(assembledA.text).toContain('User hates long responses');
    expect(assembledA.text).toContain('## Project Memory');
    expect(assembledA.text).toContain('Project A deploys via Fly.io');

    // Project B sees universal preferences and universal rules, NEVER Project A memory
    const assembledB = formatMemoryForContextDetailed(assembleMemoryContext(projectB, 'sess-2'));
    expect(assembledB.text).toContain('Always run tests before claiming a fix is complete.');
    expect(assembledB.text).toContain('User hates long responses');
    expect(assembledB.text).not.toContain('Project A deploys via Fly.io');

    // Recall works locally on Project B for universal items without external memory
    const recall = new RecallTool();
    const recallRes = await recall.run(ctxB, {
      id: 'c5',
      name: 'recall',
      input: { query: 'long responses concise', scope: 'universal' },
    });
    expect(recallRes.isError).toBe(false);
    const recalled = JSON.parse(recallRes.output);
    expect(recalled.noMatch).toBe(false);
    expect(
      recalled.memories.some((m: { text: string }) => m.text.includes('hates long responses')),
    ).toBe(true);
  });

  it('loads extra topic documents and honors frontmatter triggers selectively', async () => {
    const remember = new RememberTool();
    const ctxA = makeContext(projectA);

    // Always-on extra project rule document (no triggers)
    const alwaysOn = await remember.run(ctxA, {
      id: 't1',
      name: 'remember',
      input: {
        text: 'Never mutate SQLite rows without parameterized bindings.',
        scope: 'project',
        kind: 'rules',
        document: 'database-rules.md',
      },
    });
    expect(alwaysOn.isError).toBe(false);

    // Trigger-scoped extra universal memory document
    const triggered = await remember.run(ctxA, {
      id: 't2',
      name: 'remember',
      input: {
        text: 'Use Stripe webhook signing secret verification before handling events.',
        scope: 'universal',
        kind: 'memory',
        document: 'stripe-notes.md',
        triggers: ['stripe', 'billing'],
      },
    });
    expect(triggered.isError).toBe(false);

    const assembled = assembleMemoryContext(projectA, 'sess-1');
    // Verify frontmatter parsing
    const stripeDoc = assembled.extraUniversalMemory?.find((d) => d.name === 'stripe-notes.md');
    expect(stripeDoc).toBeDefined();
    expect(parseMemoryFrontmatter(stripeDoc!.file.content).metadata.triggers).toEqual([
      'stripe',
      'billing',
    ]);

    // Unrelated query includes always-on database-rules.md, omits trigger-scoped stripe-notes.md
    const unrelated = formatMemoryForContextDetailed(assembled, {
      query: 'fix CSS button padding',
    });
    expect(unrelated.text).toContain('database-rules.md');
    expect(unrelated.text).toContain('Never mutate SQLite rows');
    expect(unrelated.text).not.toContain('stripe-notes.md');

    // Matching query activates stripe-notes.md automatically
    const matching = formatMemoryForContextDetailed(assembled, { query: 'debug stripe webhook' });
    expect(matching.text).toContain('stripe-notes.md');
    expect(matching.text).toContain('Stripe webhook signing secret');
  });

  it('supports full CRUD with manage_memory, forget, and secret rejection', async () => {
    const remember = new RememberTool();
    const manage = new ManageMemoryTool();
    const forget = new ForgetTool();
    const ctxA = makeContext(projectA);

    // Secret guard blocks API keys
    const secretRes = await remember.run(ctxA, {
      id: 's1',
      name: 'remember',
      input: { text: 'OPENAI_API_KEY=sk-1234567890abcdefghijklmnop', scope: 'universal' },
    });
    expect(secretRes.isError).toBe(true);

    // Create a custom universal profile doc via manage_memory write
    const writeRes = await manage.run(ctxA, {
      id: 'm1',
      name: 'manage_memory',
      input: {
        action: 'write',
        scope: 'universal',
        kind: 'memory',
        document: 'user-profile.md',
        content: '# User Profile\n\n- Role: Systems architect\n- OS: macOS\n',
      },
    });
    expect(writeRes.isError).toBe(false);
    const rev1 = JSON.parse(writeRes.output).revision;

    // Targeted edit via manage_memory edit
    const editRes = await manage.run(ctxA, {
      id: 'm2',
      name: 'manage_memory',
      input: {
        action: 'edit',
        scope: 'universal',
        kind: 'memory',
        document: 'user-profile.md',
        old_str: '- Role: Systems architect',
        new_str: '- Role: Principal engineer',
        expectedRevision: rev1,
      },
    });
    expect(editRes.isError).toBe(false);

    // Read verifies updated text
    const readRes = await manage.run(ctxA, {
      id: 'm3',
      name: 'manage_memory',
      input: {
        action: 'read',
        scope: 'universal',
        kind: 'memory',
        document: 'user-profile.md',
      },
    });
    expect(readRes.isError).toBe(false);
    expect(JSON.parse(readRes.output).content).toContain('Principal engineer');

    // Forget removes a single line by text
    const forgetLineRes = await forget.run(ctxA, {
      id: 'f1',
      name: 'forget',
      input: { text: 'OS: macOS', scope: 'universal', kind: 'memory' },
    });
    expect(forgetLineRes.isError).toBe(false);
    expect(JSON.parse(forgetLineRes.output).removedCount).toBe(1);

    // List discovers the custom doc
    const listRes = await manage.run(ctxA, {
      id: 'm4',
      name: 'manage_memory',
      input: { action: 'list', scope: 'universal' },
    });
    expect(listRes.isError).toBe(false);
    const docs = JSON.parse(listRes.output).documents;
    expect(
      docs.some(
        (d: { document: string; exists: boolean }) => d.document === 'user-profile.md' && d.exists,
      ),
    ).toBe(true);

    // Delete custom doc via manage_memory delete
    const delRes = await manage.run(ctxA, {
      id: 'm5',
      name: 'manage_memory',
      input: {
        action: 'delete',
        scope: 'universal',
        kind: 'memory',
        document: 'user-profile.md',
      },
    });
    expect(delRes.isError).toBe(false);
    expect(JSON.parse(delRes.output).deleted).toBe(true);

    // Permission policy checks
    expect(READ_ONLY_TOOLS.has('recall')).toBe(true);
    expect(READ_ONLY_TOOLS.has('remember')).toBe(false);
    expect(READ_ONLY_TOOLS.has('forget')).toBe(false);
    expect(READ_ONLY_TOOLS.has('manage_memory')).toBe(false);
  });
});
