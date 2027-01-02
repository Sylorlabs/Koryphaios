import {
  DEFAULT_WORKFLOW_ID,
  advanceWorkflow,
  createWorkflowDraft,
  getWorkflowDefinition,
  listWorkflowDefinitions,
  listWorkflowRuns,
  startWorkflow,
  workflowNextInstruction,
  type WorkflowScope,
} from '../kory/workflows';
import type { Tool, ToolCallInput, ToolCallOutput, ToolContext } from './registry';
import {
  workflowContext,
  requireActiveWorkflowGoal,
  requireWorkflowRunGoal,
} from '../runtime/workflow-scope';
import type { ChecklistContext } from '../runtime/checklist-scope';
import { getContext } from '../context';

function workflowCatalog(context: ChecklistContext): string {
  const definitions = listWorkflowDefinitions(context);
  return definitions.length
    ? definitions.map((item) => `${item.name} (${item.id})`).join(', ')
    : 'none';
}

function resolveWorkflow(reference: string, context: ChecklistContext) {
  const normalized = reference.trim().toLowerCase();
  if (!normalized) return getWorkflowDefinition(DEFAULT_WORKFLOW_ID, context);
  return listWorkflowDefinitions(context).find(
    (item) => item.id.toLowerCase() === normalized || item.name.toLowerCase() === normalized,
  );
}

export class ListWorkflowsTool implements Tool {
  readonly name = 'list_workflows';
  readonly role = 'manager' as const;
  readonly description =
    'List the registered host-owned workflows available in this workspace before selecting one to start.';
  readonly inputSchema = { type: 'object', properties: {} };
  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const context = await workflowContext(ctx.sessionId, ctx.userId).catch(() => undefined);
    if (!context)
      return {
        callId: call.id,
        name: this.name,
        output: 'Error: workflow chat unavailable.',
        isError: true,
        durationMs: 0,
      };
    const definitions = listWorkflowDefinitions(context);
    const output = definitions.length
      ? definitions.map((item) => `${item.name} (${item.id}): ${item.description}`).join('\n')
      : 'No workflows are registered in this workspace.';
    return { callId: call.id, name: this.name, output, isError: false, durationMs: 0 };
  }
}

export class StartWorkflowTool implements Tool {
  readonly name = 'start_workflow';
  readonly role = 'manager' as const;
  readonly description =
    'Start the general host-owned task workflow when the user explicitly asks for a workflow. A registered workflow ID or name may be supplied only when a specific saved workflow is requested. Workflows never grant tools, create Goals, or change permissions.';
  readonly inputSchema = {
    type: 'object',
    properties: {
      workflowId: {
        type: 'string',
        description: 'A registered built-in, chat, project, or workspace workflow ID',
      },
      workflow: {
        type: 'string',
        description:
          'Registered workflow ID or exact display name; accepted as a compatibility alias',
      },
      name: {
        type: 'string',
        description: 'Exact registered workflow display name; accepted when workflowId is unknown',
      },
      scope: {
        type: 'string',
        enum: ['session', 'project', 'workspace'],
        description: 'Run visibility, defaults to this chat',
      },
      task: {
        type: 'string',
        description: 'The concrete user task this workflow should carry out',
      },
      goalId: {
        type: 'string',
        description: 'Optional outside Goal Mode. Goal Mode supplies and validates this identity.',
      },
    },
    required: ['task'],
  };
  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const reference =
      typeof call.input.workflowId === 'string'
        ? call.input.workflowId
        : typeof call.input.workflow === 'string'
          ? call.input.workflow
          : typeof call.input.name === 'string'
            ? call.input.name
            : '';
    const task = typeof call.input.task === 'string' ? call.input.task : '';
    const context = await workflowContext(ctx.sessionId, ctx.userId).catch(() => undefined);
    if (!context)
      return {
        callId: call.id,
        name: this.name,
        output: 'Error: workflow chat unavailable.',
        isError: true,
        durationMs: 0,
      };
    const definition = resolveWorkflow(reference, context);
    if (!task.trim())
      return {
        callId: call.id,
        name: this.name,
        output: `Error: a non-empty task is required. Registered workflows: ${workflowCatalog(context)}.`,
        isError: true,
        durationMs: 0,
      };
    if (!definition)
      return {
        callId: call.id,
        name: this.name,
        output: `Error: no registered workflow matches ${reference.trim() ? `"${reference.trim()}"` : 'the empty selection'}. Registered workflows: ${workflowCatalog(context)}. Call list_workflows before retrying.`,
        isError: true,
        durationMs: 0,
      };
    const workflowId = definition.id;
    const requestedGoalId = typeof call.input.goalId === 'string' ? call.input.goalId : undefined;
    if (requestedGoalId && requestedGoalId !== ctx.goalId) {
      return {
        callId: call.id,
        name: this.name,
        output: 'Error: workflow goal identity must match the host-owned active Goal.',
        isError: true,
        durationMs: 0,
      };
    }
    let run;
    try {
      if (ctx.goalId && !ctx.goalItemId)
        throw new Error('Workflow linkage requires the host-owned active Goal item');
      const link = await requireActiveWorkflowGoal(
        context,
        ctx.goalId,
        ctx.goalItemId,
        call.input.scope as WorkflowScope | undefined,
      );
      run = startWorkflow(context, {
        workflowId,
        task,
        sessionId: ctx.sessionId,
        scope: call.input.scope as WorkflowScope | undefined,
        ...link,
        requestedBy: 'agent',
      });
    } catch (error) {
      return {
        callId: call.id,
        name: this.name,
        output: `Error: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
        durationMs: 0,
      };
    }
    return {
      callId: call.id,
      name: this.name,
      output: `Started ${definition.name} (run ${run.id})${run.goalId ? ` linked to Goal ${run.goalId}${run.goalItemId ? ` item ${run.goalItemId}` : ''}` : ''}. ${workflowNextInstruction(run)} Record concrete stage evidence with update_workflow; do not claim Goal completion until the Goal host and its critic accept the resulting evidence.`,
      isError: false,
      durationMs: 0,
    };
  }
}

export class UpdateWorkflowTool implements Tool {
  readonly name = 'update_workflow';
  readonly role = 'manager' as const;
  readonly description =
    'Record concrete evidence for the current stage of a workflow run, or report a genuine blocker. This host advances the stage; the agent cannot skip stages or declare a Goal complete.';
  readonly inputSchema = {
    type: 'object',
    properties: {
      runId: { type: 'string' },
      evidence: { type: 'string' },
      status: { type: 'string', enum: ['evidence', 'blocked'] },
    },
    required: ['runId', 'evidence', 'status'],
  };
  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const runId = typeof call.input.runId === 'string' ? call.input.runId : '';
    const evidence = typeof call.input.evidence === 'string' ? call.input.evidence : '';
    const block = call.input.status === 'blocked';
    try {
      const context = await workflowContext(ctx.sessionId, ctx.userId);
      const existing = listWorkflowRuns(context).find((run) => run.id === runId);
      if (!existing) throw new Error('Workflow run not found in this session');
      if ((ctx.goalId || existing.goalId) && existing.goalId !== ctx.goalId)
        throw new Error('Workflow run is not linked to the active Goal');
      if ((ctx.goalItemId || existing.goalItemId) && existing.goalItemId !== ctx.goalItemId)
        throw new Error('Workflow run is not linked to the active Goal item');
      await requireWorkflowRunGoal(context, existing);
      const run = advanceWorkflow(context, runId, { evidence, block });
      return {
        callId: call.id,
        name: this.name,
        output:
          run.status === 'completed'
            ? 'Workflow completed with recorded stage evidence. This does not complete any linked Goal.'
            : run.status === 'blocked'
              ? `Workflow blocked: ${run.blocker}`
              : workflowNextInstruction(run),
        isError: false,
        durationMs: 0,
      };
    } catch (error) {
      return {
        callId: call.id,
        name: this.name,
        output: `Error: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
        durationMs: 0,
      };
    }
  }
}

export class CreateWorkflowDraftTool implements Tool {
  readonly name = 'create_workflow_draft';
  readonly role = 'manager' as const;
  readonly description =
    'Inside an active Goal item only, save a declarative reusable-workflow draft after recognizing a genuinely recurring procedure. This never activates the workflow; the human must review and activate it in the Workflows panel.';
  readonly inputSchema = {
    type: 'object',
    properties: {
      name: { type: 'string' },
      description: { type: 'string' },
      scope: {
        type: 'string',
        enum: ['session', 'project', 'workspace'],
        description: 'Draft visibility, defaults to this chat',
      },
      stages: {
        type: 'array',
        minItems: 2,
        maxItems: 12,
        items: {
          type: 'object',
          properties: { label: { type: 'string' }, description: { type: 'string' } },
          required: ['label', 'description'],
        },
      },
    },
    required: ['name', 'description', 'stages'],
  };
  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    if (!ctx.goalId || !ctx.goalItemId)
      return {
        callId: call.id,
        name: this.name,
        output: 'Error: workflow drafts can only be created inside an active Goal item.',
        isError: true,
        durationMs: 0,
      };
    try {
      const input = call.input as {
        name: string;
        scope?: WorkflowScope;
        description: string;
        stages: Array<{ label: string; description: string }>;
      };
      const context = await workflowContext(ctx.sessionId, ctx.userId);
      await requireActiveWorkflowGoal(
        context,
        ctx.goalId,
        ctx.goalItemId,
        call.input.scope as WorkflowScope | undefined,
      );
      const draft = createWorkflowDraft(context, {
        ...input,
        goalId: ctx.goalId,
        goalItemId: ctx.goalItemId,
      });
      await getContext().goals.addActivity(
        ctx.goalId,
        'workflow_drafted',
        `${draft.id}|${draft.name}`,
        ctx.sessionId,
      );
      return {
        callId: call.id,
        name: this.name,
        output: `Drafted ${draft.name} with ${draft.stages.length} evidence-gated stages. It is temporary and inactive until the user explicitly activates it for this chat, project, or registered workspace in the Workflows panel.`,
        isError: false,
        durationMs: 0,
      };
    } catch (error) {
      return {
        callId: call.id,
        name: this.name,
        output: `Error: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
        durationMs: 0,
      };
    }
  }
}
