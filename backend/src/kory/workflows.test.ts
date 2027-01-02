import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { initDb } from '../db';
import { SessionStore } from '../stores/session-store';
import { GoalStore } from '../stores/goal-store';
import { setContext } from '../context';
import { GoalRunner } from './goal-runner';
import {
  advanceWorkflow,
  getWorkflowDefinition,
  listWorkflowRuns,
  startWorkflow,
  stopWorkflow,
  workflowNextInstruction,
  createWorkflowDraft,
  activateWorkflowDraft,
  listWorkflowDrafts,
  listWorkflowDefinitions,
} from './workflows';
import { ListWorkflowsTool, StartWorkflowTool, UpdateWorkflowTool } from '../tools/workflows';

const roots: string[] = [];
const sessions = new SessionStore();
const goals = new GoalStore();
beforeAll(async () => {
  await initDb();
  setContext({ sessions, goals } as never);
});
const access = (projectPath: string, sessionId = 'session-1') => ({
  projectPath,
  sessionId,
  principalId: 'local-user',
});
async function actualAccess(projectPath: string) {
  return access(
    projectPath,
    (await sessions.create('local-user', 'Workflow fixture', undefined, projectPath)).id,
  );
}
const bucket = (ctx: ReturnType<typeof access>, scope: 'session' | 'project' = 'session') =>
  join(
    process.env.KORYPHAIOS_WORKFLOWS_HOME!,
    'scoped-v2',
    createHash('sha256')
      .update(
        JSON.stringify([
          ctx.principalId,
          scope,
          scope === 'session' ? ctx.sessionId : ctx.projectPath,
        ]),
      )
      .digest('hex'),
  );
let previousPersonalWorkflowRoot: string | undefined;
const root = () => {
  const value = mkdtempSync(join(tmpdir(), 'kory-workflow-'));
  roots.push(value);
  return value;
};
beforeEach(() => {
  previousPersonalWorkflowRoot = process.env.KORYPHAIOS_WORKFLOWS_HOME;
  process.env.KORYPHAIOS_WORKFLOWS_HOME = root();
});
afterEach(() => {
  if (previousPersonalWorkflowRoot === undefined) {
    delete process.env.KORYPHAIOS_WORKFLOWS_HOME;
  } else {
    process.env.KORYPHAIOS_WORKFLOWS_HOME = previousPersonalWorkflowRoot;
  }
  roots.splice(0).forEach((value) => rmSync(value, { recursive: true, force: true }));
});

describe('host-owned workflows', () => {
  test('starts the general workflow and persists each evidence-gated stage', () => {
    const project = root();
    const run = startWorkflow(access(project), {
      sessionId: 'session-1',
      task: 'Improve the settings screen',
      requestedBy: 'human',
    });
    expect(run.workflowId).toBe('task-workflow');
    expect(workflowNextInstruction(run)).toContain('Understand');
    let current = run;
    const definition = getWorkflowDefinition('task-workflow')!;
    for (const stage of definition.stages) {
      current = advanceWorkflow(access(project), current.id, { evidence: `${stage.id} evidence` });
    }
    expect(current.status).toBe('completed');
    expect(current.evidence).toHaveLength(definition.stages.length);
    expect(listWorkflowRuns(access(project), 'session-1')[0]?.status).toBe('completed');
  });

  test('cannot skip evidence or confuse a stopped workflow with a Goal', () => {
    const project = root();
    const run = startWorkflow(access(project), {
      workflowId: 'task-workflow',
      sessionId: 'session-1',
      task: 'Improve the settings screen',
      requestedBy: 'agent',
    });
    expect(() => advanceWorkflow(access(project), run.id, { evidence: '' })).toThrow(
      'Evidence is required',
    );
    expect(stopWorkflow(access(project), run.id).status).toBe('stopped');
    expect(() => advanceWorkflow(access(project), run.id, { evidence: 'later' })).toThrow(
      'Workflow is not running',
    );
  });

  test('managed and CLI tool contexts bind workflows to the host-owned Goal item', async () => {
    const project = root();
    const authorized = await actualAccess(project);
    const goal = await goals.create({
      ownerUserId: 'local-user',
      objective: 'Workflow fixture',
      scope: 'session',
      sessionId: authorized.sessionId,
    });
    await new GoalRunner(goals).startNext(goal.id);
    await goals.update(goal.id, {
      execution: {
        sessionId: authorized.sessionId,
        provider: 'openai',
        model: 'openai:fixture',
        attemptId: 'workflow-fixture',
      },
    });
    const ctx = {
      sessionId: authorized.sessionId,
      workingDirectory: project,
      goalId: goal.id,
      goalItemId: goal.checklist[0]!.id,
    };
    const start = new StartWorkflowTool();
    const result = await start.run(ctx, {
      id: 'start-1',
      name: start.name,
      input: { workflowId: 'task-workflow', task: 'Polish Goal Mode' },
    });
    expect(result.isError).toBe(false);
    const run = listWorkflowRuns(authorized, ctx.sessionId)[0]!;
    expect(run.goalId).toBe(goal.id);
    expect(run.goalItemId).toBe(ctx.goalItemId);

    const update = new UpdateWorkflowTool();
    const wrongItem = await update.run(
      { ...ctx, goalItemId: 'item-2' },
      {
        id: 'update-1',
        name: update.name,
        input: { runId: run.id, evidence: 'real inspection', status: 'evidence' },
      },
    );
    expect(wrongItem.isError).toBe(true);
    expect(wrongItem.output).toContain('active Goal item');
  });

  test('agents can discover workflows and start one by its exact display name', async () => {
    const project = root();
    const authorized = await actualAccess(project);
    const ctx = { sessionId: authorized.sessionId, workingDirectory: project };
    const list = await new ListWorkflowsTool().run(ctx, {
      id: 'list-1',
      name: 'list_workflows',
      input: {},
    });
    expect(list.isError).toBe(false);
    expect(list.output).toContain('Workflow (task-workflow)');

    const start = await new StartWorkflowTool().run(ctx, {
      id: 'start-by-name',
      name: 'start_workflow',
      input: { name: 'Workflow', task: 'Polish workflow feedback' },
    });
    expect(start.isError).toBe(false);
    expect(listWorkflowRuns(authorized, ctx.sessionId)[0]?.workflowId).toBe('task-workflow');

    const aliased = await new StartWorkflowTool().run(ctx, {
      id: 'start-by-common-alias',
      name: 'start_workflow',
      input: { workflow: 'task-workflow', task: 'Verify the compatibility alias' },
    });
    expect(aliased.isError).toBe(false);
  });

  test('invalid workflow calls return actionable registered choices', async () => {
    const project = root();
    const tool = new StartWorkflowTool();
    const authorized = await actualAccess(project);
    const unknown = await tool.run(
      { sessionId: authorized.sessionId, workingDirectory: project },
      {
        id: 'unknown',
        name: tool.name,
        input: { name: 'test', task: 'test' },
      },
    );
    expect(unknown.isError).toBe(true);
    expect(unknown.output).toContain('no registered workflow matches "test"');
    expect(unknown.output).toContain('Workflow (task-workflow)');
    expect(unknown.output).toContain('list_workflows');
  });

  test('Goal drafts remain inactive until explicit scoped activation', () => {
    const project = root();
    const draft = createWorkflowDraft(access(project), {
      name: 'Release evidence loop',
      description: 'Repeatable release review',
      goalId: 'goal-1',
      goalItemId: 'item-1',
      stages: [
        { label: 'Inspect', description: 'Inspect release inputs' },
        { label: 'Verify', description: 'Record release evidence' },
      ],
    });
    expect(listWorkflowDefinitions(access(project)).some((item) => item.name === draft.name)).toBe(
      false,
    );
    expect(listWorkflowDrafts(access(project))[0]?.status).toBe('draft');
    const active = activateWorkflowDraft(access(project), draft.id, 'project');
    expect(active.activatedScope).toBe('project');
    expect(listWorkflowDefinitions(access(project)).some((item) => item.name === draft.name)).toBe(
      true,
    );
  });

  test('workflow drafts reject executable or authority-bearing content', () => {
    const project = root();
    expect(() =>
      createWorkflowDraft(access(project), {
        name: 'Unsafe shell workflow',
        description: 'Run a command automatically',
        goalId: 'goal-1',
        goalItemId: 'item-1',
        stages: [
          { label: 'One', description: 'Use sudo' },
          { label: 'Two', description: 'Finish' },
        ],
      }),
    ).toThrow('declarative');
  });

  test('malformed persisted workflow data fails visibly and is never overwritten', () => {
    const project = root();
    const workflowDirectory = bucket(access(project));
    const draftsPath = join(workflowDirectory, 'drafts.json');
    mkdirSync(workflowDirectory, { recursive: true });
    writeFileSync(draftsPath, '{ malformed draft data');

    expect(() =>
      createWorkflowDraft(access(project), {
        name: 'Safe draft',
        description: 'A valid description',
        goalId: 'goal-1',
        goalItemId: 'item-1',
        stages: [
          { label: 'Inspect', description: 'Inspect first' },
          { label: 'Verify', description: 'Verify second' },
        ],
      }),
    ).toThrow('existing file was preserved');
    expect(readFileSync(draftsPath, 'utf8')).toBe('{ malformed draft data');
  });

  test('activation preserves a malformed definition library and leaves the draft inactive', () => {
    const project = root();
    const draft = createWorkflowDraft(access(project), {
      name: 'Safe draft',
      description: 'A valid description',
      goalId: 'goal-1',
      goalItemId: 'item-1',
      stages: [
        { label: 'Inspect', description: 'Inspect first' },
        { label: 'Verify', description: 'Verify second' },
      ],
    });
    const definitionsDirectory = bucket(access(project), 'project');
    mkdirSync(definitionsDirectory, { recursive: true });
    const definitionsPath = join(definitionsDirectory, 'definitions.json');
    writeFileSync(definitionsPath, '{ malformed definitions');

    expect(() => activateWorkflowDraft(access(project), draft.id, 'project')).toThrow(
      'existing file was preserved',
    );
    expect(readFileSync(definitionsPath, 'utf8')).toBe('{ malformed definitions');
    expect(listWorkflowDrafts(access(project))[0]?.status).toBe('draft');
  });

  test('bounds and redacts persisted tasks and stage evidence', () => {
    const project = root();
    const secret = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456';
    const run = startWorkflow(access(project), {
      workflowId: 'task-workflow',
      sessionId: 'session-1',
      task: `Inspect token=${secret}`,
      requestedBy: 'human',
    });
    const advanced = advanceWorkflow(access(project), run.id, {
      evidence: `token=${secret}\n${'proof '.repeat(2_000)}`,
    });

    expect(advanced.task).not.toContain(secret);
    expect(advanced.evidence[0]?.value).not.toContain(secret);
    expect(advanced.evidence[0]?.value.length).toBeLessThanOrEqual(8_000);
    expect(readFileSync(join(bucket(access(project)), 'runs.json'), 'utf8')).not.toContain(secret);
  });
});
