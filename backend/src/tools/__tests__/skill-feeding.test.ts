import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LoadSkillDetailTool,
  ManageSkillFeedingTool,
  RemindOfSkillTool,
  skillContextControls,
  toolResultsContain,
} from '../skills';
import { listSkills } from '../../kory/skills';
import { previewAssessmentFor } from '../../kory/skill-preview';
import type { ToolCallInput, ToolContext } from '../registry';

let root = '';
let skillsHome = '';
const FEEDER_SKILL = 'local-feeder-test-fixture';
const FEEDER_BODY = 'Read this synthetic local fixture before answering a context-feeder test.';

function writeProjectFixture(name: string, content: string): void {
  const directory = join(root, '.koryphaios', 'skills', name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'SKILL.md'), content, 'utf8');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kory-skill-feeding-'));
  skillsHome = mkdtempSync(join(tmpdir(), 'kory-skill-feeding-home-'));
  process.env.KORYPHAIOS_SKILLS_HOME = skillsHome;
  // Feeder mechanics are independent of the shipped V0.5 package catalog.
  // Use an actual, unique, disposable project skill—not bundled package text,
  // altered source freshness, or fabricated qualification evidence.
  writeProjectFixture(
    FEEDER_SKILL,
    [
      '---',
      `name: ${FEEDER_SKILL}`,
      'description: Synthetic local skill for context feeder tests.',
      'metadata:',
      '  koryphaios:',
      '    version: 1.0.0',
      '    sourceScope: local-only',
      '    contextBudget: 200',
      '---',
      `# ${FEEDER_SKILL}`,
      FEEDER_BODY,
      '',
    ].join('\n'),
  );
});

afterEach(() => {
  delete process.env.KORYPHAIOS_SKILLS_HOME;
  rmSync(root, { recursive: true, force: true });
  rmSync(skillsHome, { recursive: true, force: true });
});

const call = (input: Record<string, unknown>): ToolCallInput => ({
  id: 'call-1',
  name: 'test',
  input,
});

const baseCtx = (): ToolContext => ({
  sessionId: 'session-1',
  workingDirectory: root,
});

describe('LoadSkillDetailTool feeder tracking', () => {
  const load = (ctx: ReturnType<typeof baseCtx>, extra: Record<string, unknown> = {}) =>
    new LoadSkillDetailTool().run(ctx, call({ name: FEEDER_SKILL, ...extra }));

  test('uses an actual active, valid project-only fixture, not a packaged skill', async () => {
    const candidates = listSkills(root).filter((skill) => skill.name === FEEDER_SKILL);
    expect(candidates).toHaveLength(1);
    const skill = candidates[0]!;
    expect(skill.source).toBe('project');
    expect(skill.state).toBe('active');
    expect(skill.validation.valid).toBe(true);
    expect(skill.instructions).toContain(FEEDER_BODY);
    expect(previewAssessmentFor(root, skill)).toBeUndefined();
    const result = await load(baseCtx());
    expect(result.isError).toBe(false);
    expect(result.output).toContain(FEEDER_BODY);
    expect(result.output).toContain(`Revision: ${skill.hash}`);
  });

  test('an invalid local revision stays blocked before a reload or reminder', async () => {
    const name = 'invalid-local-feeder-test-fixture';
    const body = 'Invalid fixture instructions must not be delivered.';
    writeProjectFixture(name, `---\nname: ${name}\ndescription: Invalid fixture.\n---\n${body}\n`);
    const loaded: string[] = [];
    let contextChecks = 0;
    const ctx = {
      ...baseCtx(),
      isSkillInContext: () => {
        contextChecks++;
        return true;
      },
      onSkillDetailLoaded: (skill: string) => loaded.push(skill),
    };
    const results = [
      await new LoadSkillDetailTool().run(ctx, call({ name, source: 'project', reload: true })),
      await new RemindOfSkillTool().run(ctx, call({ name, source: 'project' })),
    ];
    for (const result of results) {
      expect(result.isError).toBe(true);
      expect(result.output).toContain('V0.5 Preview blocked');
      expect(result.output).not.toContain(body);
    }
    expect(contextChecks).toBe(0);
    expect(loaded).toEqual([]);
  });

  test('a second load before the first result is appended is not repeated', async () => {
    const messages = [{ role: 'assistant', content: '' }];
    const ctx = {
      ...baseCtx(),
      ...skillContextControls({ owner: {}, messages: () => messages }),
    };
    const [first, second] = await Promise.all([load(ctx), load(ctx)]);
    expect(first.output).toContain('Revision:');
    expect(second.output).toContain('already in your context');
    // A new assistant turn with no result in the window may load it again.
    messages.push({ role: 'assistant', content: '' });
    expect((await load(ctx)).output).toBe(first.output);
  });

  test('a CLI turn gets it once, can force a reload, and a new turn starts clean', async () => {
    const turn = () => ({ ...baseCtx(), ...skillContextControls({ owner: {} }) });
    const ctx = turn();
    const first = await load(ctx);
    expect((await load(ctx)).output).toContain('already in your context');
    expect((await load(ctx, { reload: true })).output).toBe(first.output);
    expect((await load(turn())).output).toBe(first.output);
  });

  test('a skill already in full in the prompt is not sent', async () => {
    const ctx = {
      ...baseCtx(),
      ...skillContextControls({ owner: {}, fullInPrompt: (name) => name === FEEDER_SKILL }),
    };
    expect((await load(ctx)).output).toContain('already in your context');
  });

  test('sends the text once while it is in context, and again once it is gone', async () => {
    const messages: { role: string; content: string }[] = [];
    const ctx = {
      ...baseCtx(),
      isSkillInContext: (_: string, detail: string) => toolResultsContain(messages, detail),
    };
    const load = () => new LoadSkillDetailTool().run(ctx, call({ name: FEEDER_SKILL }));
    const first = await load();
    messages.push({ role: 'tool', content: JSON.stringify(first) });
    expect((await load()).output).toContain('already in your context');
    messages.length = 0;
    expect((await load()).output).toBe(first.output);
  });

  test('reports a successfully loaded skill to the host', async () => {
    const loaded: string[] = [];
    const ctx = { ...baseCtx(), onSkillDetailLoaded: (skill: string) => loaded.push(skill) };
    const output = await new LoadSkillDetailTool().run(ctx, call({ name: FEEDER_SKILL }));
    expect(output.isError).toBe(false);
    expect(loaded).toEqual([FEEDER_SKILL]);
    expect(output.output).toContain(`# ${FEEDER_SKILL}`);
  });

  test('remind_of_skill returns a short pointer without re-pasting the body', async () => {
    const ctx = {
      ...baseCtx(),
      ...skillContextControls({ owner: {}, fullInPrompt: (name) => name === FEEDER_SKILL }),
    };
    const output = await new RemindOfSkillTool().run(ctx, call({ name: FEEDER_SKILL }));
    expect(output.isError).toBe(false);
    expect(output.output).toContain(`Reminder: ${FEEDER_SKILL}`);
    expect(output.output).toContain('Revision:');
    expect(output.output).not.toContain(`# ${FEEDER_SKILL}`);
    expect(output.output.length).toBeLessThan(600);
  });

  test('remind_of_skill points at load_skill_detail when the skill is not held yet', async () => {
    const ctx = { ...baseCtx(), ...skillContextControls({ owner: {} }) };
    const output = await new RemindOfSkillTool().run(ctx, call({ name: FEEDER_SKILL }));
    expect(output.isError).toBe(true);
    expect(output.output).toContain('not in your context yet');
    expect(output.output).toContain('load_skill_detail');
    expect(output.output).not.toContain(`# ${FEEDER_SKILL}`);
  });

  test('does not report when the skill is unknown', async () => {
    const loaded: string[] = [];
    const ctx = { ...baseCtx(), onSkillDetailLoaded: (skill: string) => loaded.push(skill) };
    const output = await new LoadSkillDetailTool().run(ctx, call({ name: 'missing-skill' }));
    expect(output.isError).toBe(true);
    expect(loaded).toEqual([]);
  });

  test('a throwing tracker never fails delivery', async () => {
    const ctx = {
      ...baseCtx(),
      onSkillDetailLoaded: () => {
        throw new Error('tracker exploded');
      },
    };
    const output = await new LoadSkillDetailTool().run(ctx, call({ name: FEEDER_SKILL }));
    expect(output.isError).toBe(false);
    expect(output.output).toContain(`# ${FEEDER_SKILL}`);
  });
});

describe('ManageSkillFeedingTool', () => {
  test('fails closed when the host does not wire the callback', async () => {
    const output = await new ManageSkillFeedingTool().run(baseCtx(), call({ action: 'report' }));
    expect(output.isError).toBe(true);
    expect(output.output).toContain('not available');
  });

  test('forwards the request to the host callback', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const ctx: ToolContext = {
      ...baseCtx(),
      manageSkillFeeding: async (request) => {
        seen.push(request);
        return 'ok';
      },
    };
    const output = await new ManageSkillFeedingTool().run(
      ctx,
      call({ action: 'block', skills: ['plan-mode'], reason: 'already absorbed it' }),
    );
    expect(output.isError).toBe(false);
    expect(output.output).toBe('ok');
    expect(seen[0]).toEqual({
      action: 'block',
      skills: ['plan-mode'],
      reason: 'already absorbed it',
    });
  });

  test('callback errors surface as tool errors', async () => {
    const ctx: ToolContext = {
      ...baseCtx(),
      manageSkillFeeding: async () => {
        throw new Error('No active skill named nope.');
      },
    };
    const output = await new ManageSkillFeedingTool().run(
      ctx,
      call({ action: 'block', skills: ['nope'] }),
    );
    expect(output.isError).toBe(true);
    expect(output.output).toContain('No active skill named nope.');
  });
});
