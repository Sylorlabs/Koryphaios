import { Elysia, t } from 'elysia';
import {
  workflowContext,
  requireActiveWorkflowGoal,
  requireWorkflowRunGoal,
} from '../../runtime/workflow-scope';
import { getContext } from '../../context';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';
import {
  advanceWorkflow,
  getWorkflowRun,
  listWorkflowDefinitions,
  listWorkflowRuns,
  listWorkflowDrafts,
  activateWorkflowDraft,
  startWorkflow,
  stopWorkflow,
} from '../../kory/workflows';
import { hasIndependentGoalEvidence } from '../../stores/goal-store';
import { NotFoundError, ValidationError } from '../../errors/types';

export const workflowRoutes = new Elysia({ name: 'workflow-routes' })
  .get(
    '/workflows',
    async ({ request, query, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const context = await workflowContext(
        request.headers.get('x-koryphaios-session') ?? undefined,
      );
      if (query.sessionId && query.sessionId !== context.sessionId)
        throw new ValidationError('Workflow chat must match originating request');
      return {
        ok: true,
        data: {
          definitions: listWorkflowDefinitions(context),
          drafts: listWorkflowDrafts(context),
          runs: listWorkflowRuns(context),
        },
      };
    },
    { query: t.Object({ sessionId: t.Optional(t.String()) }) },
  )
  .get('/workflows/:id', async ({ request, params, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const context = await workflowContext(request.headers.get('x-koryphaios-session') ?? undefined);
    const run = getWorkflowRun(context, params.id);
    if (!run) throw new NotFoundError('Workflow run', params.id);
    return { ok: true, data: run };
  })
  .post(
    '/workflows/start',
    async ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const context = await workflowContext(
        request.headers.get('x-koryphaios-session') ?? undefined,
      );
      if (body.sessionId !== context.sessionId)
        throw new ValidationError('Workflow chat must match originating request');
      const link = await requireActiveWorkflowGoal(context, body.goalId, undefined, body.scope);
      return { ok: true, data: startWorkflow(context, { ...body, ...link, requestedBy: 'human' }) };
    },
    {
      body: t.Object({
        workflowId: t.Optional(t.String()),
        sessionId: t.String(),
        task: t.String({ minLength: 1 }),
        goalId: t.Optional(t.String()),
        scope: t.Optional(
          t.Union([t.Literal('session'), t.Literal('project'), t.Literal('workspace')]),
        ),
      }),
    },
  )
  .post(
    '/workflows/:id/advance',
    async ({ request, params, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const context = await workflowContext(
        request.headers.get('x-koryphaios-session') ?? undefined,
      );
      const run = getWorkflowRun(context, params.id);
      if (!run) throw new NotFoundError('Workflow run', params.id);
      await requireWorkflowRunGoal(context, run);
      return { ok: true, data: advanceWorkflow(context, params.id, body) };
    },
    { body: t.Object({ evidence: t.String(), block: t.Optional(t.Boolean()) }) },
  )
  .post('/workflows/:id/stop', async ({ request, params, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const context = await workflowContext(request.headers.get('x-koryphaios-session') ?? undefined);
    const run = getWorkflowRun(context, params.id);
    if (!run) throw new NotFoundError('Workflow run', params.id);
    await requireWorkflowRunGoal(context, run, true);
    return { ok: true, data: stopWorkflow(context, params.id) };
  })
  .post(
    '/workflows/drafts/:id/activate',
    async ({ request, params, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const context = await workflowContext(
        request.headers.get('x-koryphaios-session') ?? undefined,
      );
      const draft = listWorkflowDrafts(context).find((item) => item.id === params.id);
      if (!draft) throw new NotFoundError('Workflow draft', params.id);
      const goal = await getContext().goals.getVisible(draft.goalId, context);
      const sourceItem = goal?.checklist.find((item) => item.id === draft.goalItemId);
      if (!sourceItem || !hasIndependentGoalEvidence(sourceItem))
        throw new ValidationError(
          'Finish and verify the source Goal item before activating this workflow',
        );
      const activated = activateWorkflowDraft(context, params.id, body.scope ?? 'session');
      await getContext().goals.addActivity(
        draft.goalId,
        'workflow_activated',
        `${draft.id}|${body.scope ?? 'session'}|${draft.name}`,
        context.sessionId,
      );
      return { ok: true, data: activated };
    },
    {
      body: t.Object({
        scope: t.Optional(
          t.Union([t.Literal('session'), t.Literal('project'), t.Literal('workspace')]),
        ),
      }),
    },
  );
