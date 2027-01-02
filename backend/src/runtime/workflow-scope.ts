import { artifactContext, type ChecklistContext } from './checklist-scope';
import { getContext } from '../context';
import { NotFoundError, ValidationError } from '../errors/types';
import type { WorkflowRun } from '../kory/workflows';

export async function workflowContext(sessionId: string | undefined, userId?: string) {
  return artifactContext(sessionId, userId);
}

export async function requireActiveWorkflowGoal(
  context: ChecklistContext,
  goalId: string | undefined,
  goalItemId?: string,
  scope?: WorkflowRun['scope'],
) {
  if (!goalId) return undefined;
  const goal = await getContext().goals.getVisible(goalId, context);
  const item = goal?.checklist.find(
    (candidate) => candidate.status === 'running' && (!goalItemId || goalItemId === candidate.id),
  );
  if (
    !goal ||
    goal.status !== 'running' ||
    goal.execution?.sessionId !== context.sessionId ||
    !item
  )
    throw new ValidationError(
      'Workflow Goal identity must match the active Goal item in this chat.',
    );
  const rank = { session: 0, project: 1, workspace: 2 };
  if (rank[scope ?? 'session'] > rank[goal.scope])
    throw new ValidationError('A linked workflow cannot have broader visibility than its Goal.');
  return { goalId: goal.id, goalItemId: item.id };
}

export async function requireWorkflowRunGoal(
  context: ChecklistContext,
  run: WorkflowRun,
  stop = false,
) {
  if (!run.goalId) return;
  if (run.sessionId !== context.sessionId) throw new NotFoundError('Workflow run', run.id);
  if (stop) {
    if (!(await getContext().goals.getVisible(run.goalId, context)))
      throw new NotFoundError('Workflow run', run.id);
    return;
  }
  await requireActiveWorkflowGoal(context, run.goalId, run.goalItemId, run.scope);
}
