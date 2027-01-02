import {
  closeSync,
  lstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { ValidationError, NotFoundError } from '../errors/types';
import { ensureSecureDir } from '../security/fs-permissions';
import {
  artifactCreationScope,
  artifactVisibleTo,
  type ChecklistContext,
} from '../runtime/checklist-scope';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { redactSecretsInText } from '../security';

export type WorkflowRunStatus = 'running' | 'blocked' | 'completed' | 'stopped';

export interface WorkflowStage {
  id: string;
  label: string;
  description: string;
  requiresEvidence: boolean;
}

export interface WorkflowOwnership {
  scope: WorkflowScope;
  ownerUserId: string;
  sessionId?: string;
  projectPath?: string;
  workspacePath?: string;
  sourceSessionId: string;
}

export interface WorkflowDefinition extends Partial<WorkflowOwnership> {
  id: string;
  name: string;
  description: string;
  autoStartSafe: boolean;
  stages: WorkflowStage[];
}

export type WorkflowScope = 'session' | 'project' | 'workspace';
export interface WorkflowDraft extends WorkflowDefinition {
  goalId: string;
  goalItemId: string;
  status: 'draft' | 'activated';
  activatedScope?: WorkflowScope;
  createdAt: number;
  updatedAt: number;
}

export interface WorkflowRun extends Partial<WorkflowOwnership> {
  workflowName?: string;
  definition?: WorkflowDefinition;
  id: string;
  workflowId: string;
  sessionId: string;
  goalId?: string;
  /** Checklist item owned by Goal Mode when the workflow was started in a Goal turn. */
  goalItemId?: string;
  task: string;
  requestedBy: 'human' | 'agent';
  status: WorkflowRunStatus;
  stageIndex: number;
  evidence: Array<{ stageId: string; value: string; createdAt: number }>;
  blocker?: string;
  createdAt: number;
  updatedAt: number;
}

export const DEFAULT_WORKFLOW_ID = 'task-workflow';

const DEFINITIONS: WorkflowDefinition[] = [
  {
    id: DEFAULT_WORKFLOW_ID,
    name: 'Workflow',
    description:
      'A general evidence-backed workflow for carrying out and verifying a concrete task.',
    autoStartSafe: true,
    stages: [
      {
        id: 'understand',
        label: 'Understand',
        description:
          'Inspect the relevant context, constraints, and current state before changing anything.',
        requiresEvidence: true,
      },
      {
        id: 'execute',
        label: 'Execute',
        description: 'Carry out the requested work and record the concrete result or progress.',
        requiresEvidence: true,
      },
      {
        id: 'verify',
        label: 'Verify',
        description:
          'Check the result against the request and record what passed, failed, or remains blocked.',
        requiresEvidence: true,
      },
    ],
  },
];

// Kept only so an already-running workflow created by older builds can finish.
// It is intentionally excluded from the new-workflow catalog and UI.
const LEGACY_DEFINITIONS: WorkflowDefinition[] = [
  {
    id: 'design-quality',
    name: 'Design Quality Loop',
    description:
      'Turn a UI request into an evidence-backed design brief, rendered result, review, and repair loop.',
    autoStartSafe: true,
    stages: [
      {
        id: 'inspect',
        label: 'Inspect',
        description:
          'Inspect the real product, target medium, existing components, tokens, and states before proposing a direction.',
        requiresEvidence: true,
      },
      {
        id: 'brief',
        label: 'Design brief',
        description:
          'Record the audience, hierarchy, interaction flow, visual direction, and required states.',
        requiresEvidence: true,
      },
      {
        id: 'build',
        label: 'Build',
        description:
          'Implement the smallest coherent vertical slice using existing product patterns.',
        requiresEvidence: true,
      },
      {
        id: 'render',
        label: 'Render review',
        description:
          'Capture the actual rendered result and check empty, loading, error, keyboard, resize, and alternate-input states.',
        requiresEvidence: true,
      },
      {
        id: 'repair',
        label: 'Repair',
        description:
          'Repair the concrete issues found by the review; do not substitute a prose claim for a rendered result.',
        requiresEvidence: true,
      },
      {
        id: 'verify',
        label: 'Verify',
        description:
          'Run proportional checks and state exactly what passed, failed, or could not be verified.',
        requiresEvidence: true,
      },
    ],
  },
];

// New records live in the app-owned private data tree, not mutable repository
// metadata. Legacy ownerless project/personal files are left byte-for-byte
// intact and are deliberately never loaded into the authorized v2 catalog.
function workflowHome(): string {
  const override = process.env.KORYPHAIOS_WORKFLOWS_HOME?.trim();
  const data = process.env.KORYPHAIOS_DATA_DIR?.trim();
  const base = resolve(
    override ||
      (data ? join(data, 'workflows-v2') : join(homedir(), '.koryphaios', 'workflows-v2')),
  );
  ensureSecureDir(base, { repairExistingPermissions: false });
  const scoped = join(base, 'scoped-v2');
  ensureSecureDir(scoped);
  return scoped;
}
function ownerKey(owner: WorkflowOwnership): string {
  const identity =
    owner.scope === 'session'
      ? owner.sessionId
      : owner.scope === 'project'
        ? owner.projectPath
        : owner.workspacePath;
  if (!owner.ownerUserId || !identity) throw new Error('Workflow scope is unavailable.');
  return createHash('sha256')
    .update(JSON.stringify([owner.ownerUserId, owner.scope, identity]))
    .digest('hex');
}
function scopeDirectory(owner: WorkflowOwnership): string {
  const dir = join(workflowHome(), ownerKey(owner));
  ensureSecureDir(dir);
  return dir;
}
function ownershipFor(context: ChecklistContext, scope?: WorkflowScope): WorkflowOwnership {
  if (!context.sessionId) throw new Error('Workflows require an originating chat');
  return {
    ...artifactCreationScope(scope, context),
    sourceSessionId: context.sessionId,
  } as WorkflowOwnership;
}
function readableOwners(context: ChecklistContext | undefined): WorkflowOwnership[] {
  if (!context?.principalId || !context.sessionId) return [];
  const readable = { ...context, archived: false };
  const scopes: WorkflowScope[] = ['session', 'project', 'workspace'];
  return scopes.flatMap((scope) => {
    try {
      return [ownershipFor(readable, scope)];
    } catch {
      return [];
    }
  });
}

const isMissingFileError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as { code?: unknown }).code === 'ENOENT';

const readArray = <T>(path: string, guard: (value: unknown) => value is T): T[] => {
  let contents: string;
  try {
    if (!lstatSync(path).isFile()) throw new Error('Workflow storage is not a regular file');
    contents = readFileSync(path, 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) return [];
    throw new Error(
      `Could not read workflow data at ${path}; the existing file was preserved: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch (error) {
    throw new Error(
      `Invalid workflow JSON at ${path}; the existing file was preserved: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!Array.isArray(parsed) || !parsed.every(guard)) {
    throw new Error(`Invalid workflow records at ${path}; the existing file was preserved`);
  }
  return parsed;
};

const writeArray = (path: string, values: unknown[]) => {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${crypto.randomUUID()}`;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, 'wx', 0o600);
    writeFileSync(descriptor, `${JSON.stringify(values, null, 2)}\n`, 'utf8');
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, path);
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    rmSync(temporary, { force: true });
    throw error;
  }
};

const validStoredString = (value: unknown, maxLength: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;

const validDefinition = (value: unknown): value is WorkflowDefinition => {
  const item = value as WorkflowDefinition;
  return Boolean(
    item &&
    validStoredString(item.id, 200) &&
    validStoredString(item.name, 160) &&
    validStoredString(item.description, 2_000) &&
    typeof item.autoStartSafe === 'boolean' &&
    Array.isArray(item.stages) &&
    item.stages.length >= 2 &&
    item.stages.length <= 12 &&
    item.stages.every(
      (stage) =>
        stage &&
        validStoredString(stage.id, 200) &&
        validStoredString(stage.label, 160) &&
        validStoredString(stage.description, 2_000) &&
        stage.requiresEvidence === true,
    ),
  );
};
const validDraft = (value: unknown): value is WorkflowDraft =>
  validDefinition(value) &&
  validStoredString((value as WorkflowDraft).goalId, 200) &&
  validStoredString((value as WorkflowDraft).goalItemId, 200) &&
  ['draft', 'activated'].includes((value as WorkflowDraft).status) &&
  Number.isFinite((value as WorkflowDraft).createdAt) &&
  Number.isFinite((value as WorkflowDraft).updatedAt) &&
  ((value as WorkflowDraft).activatedScope === undefined ||
    ['session', 'project', 'workspace', 'personal'].includes(
      (value as WorkflowDraft).activatedScope!,
    ));
const validRun = (value: unknown): value is WorkflowRun => {
  const run = value as WorkflowRun;
  return Boolean(
    run &&
    validStoredString(run.id, 200) &&
    validStoredString(run.workflowId, 200) &&
    validStoredString(run.sessionId, 200) &&
    (run.goalId === undefined || validStoredString(run.goalId, 200)) &&
    (run.goalItemId === undefined || validStoredString(run.goalItemId, 200)) &&
    validStoredString(run.task, 4_000) &&
    ['human', 'agent'].includes(run.requestedBy) &&
    ['running', 'blocked', 'completed', 'stopped'].includes(run.status) &&
    Number.isInteger(run.stageIndex) &&
    run.stageIndex >= 0 &&
    Array.isArray(run.evidence) &&
    run.evidence.length <= 12 &&
    run.evidence.every(
      (entry) =>
        entry &&
        validStoredString(entry.stageId, 200) &&
        validStoredString(entry.value, 8_000) &&
        Number.isFinite(entry.createdAt),
    ) &&
    (run.definition === undefined || validDefinition(run.definition)) &&
    (run.blocker === undefined || validStoredString(run.blocker, 8_000)) &&
    Number.isFinite(run.createdAt) &&
    Number.isFinite(run.updatedAt),
  );
};
type StoredKind = 'definitions' | 'drafts' | 'runs';
function readOwned<T extends Partial<WorkflowOwnership>>(
  owner: WorkflowOwnership,
  kind: StoredKind,
  guard: (value: unknown) => value is T,
): T[] {
  return readArray(join(scopeDirectory(owner), kind + '.json'), guard);
}
function writeOwned<T>(owner: WorkflowOwnership, kind: StoredKind, rows: T[]) {
  writeArray(join(scopeDirectory(owner), kind + '.json'), rows);
}
function hasOwnership(row: Partial<WorkflowOwnership>): row is WorkflowOwnership {
  return (
    !!row.scope &&
    ['session', 'project', 'workspace'].includes(row.scope) &&
    !!row.ownerUserId &&
    !!row.sourceSessionId
  );
}
function visibleRecord(
  row: Partial<WorkflowOwnership>,
  owner: WorkflowOwnership,
  context: ChecklistContext,
): boolean {
  return (
    hasOwnership(row) &&
    (() => {
      try {
        return ownerKey(row) === ownerKey(owner) && artifactVisibleTo(row, context);
      } catch {
        return false;
      }
    })()
  );
}
function scopedRecords<T extends Partial<WorkflowOwnership>>(
  context: ChecklistContext | undefined,
  kind: StoredKind,
  guard: (value: unknown) => value is T,
) {
  if (!context) return [];
  return readableOwners(context).flatMap((owner) =>
    readOwned(owner, kind, guard)
      .filter((row) => visibleRecord(row, owner, context))
      .map((row) => ({ owner, row })),
  );
}

const boundedText = (value: string, label: string, maxLength: number): string => {
  const sanitized = redactSecretsInText(String(value), maxLength).trim();
  if (!sanitized) throw new Error(`${label} is required`);
  return sanitized.slice(0, maxLength);
};

const boundedId = (value: string | undefined, label: string): string | undefined => {
  if (value === undefined) return undefined;
  const sanitized = String(value)
    .trim()
    .replace(/[\0-\x1f\x7f]/g, ' ')
    .slice(0, 200);
  if (!sanitized) throw new Error(`${label} is required`);
  return sanitized;
};

export const listWorkflowDefinitions = (context?: ChecklistContext): WorkflowDefinition[] => {
  const custom = scopedRecords(context, 'definitions', validDefinition).map(({ row }) => row);
  return [...DEFINITIONS, ...custom].filter(
    (item, index, all) => all.findIndex((other) => other.id === item.id) === index,
  );
};
export const getWorkflowDefinition = (id: string, context?: ChecklistContext) =>
  listWorkflowDefinitions(context).find((item) => item.id === id) ??
  LEGACY_DEFINITIONS.find((item) => item.id === id);
export const listWorkflowDrafts = (context: ChecklistContext): WorkflowDraft[] =>
  scopedRecords(context, 'drafts', validDraft)
    .map(({ row }) => row)
    .sort((a, b) => b.updatedAt - a.updatedAt);

export function createWorkflowDraft(
  context: ChecklistContext,
  input: {
    scope?: WorkflowScope;
    name: string;
    description: string;
    goalId: string;
    goalItemId: string;
    stages: Array<{ label: string; description: string }>;
  },
): WorkflowDraft {
  const owner = ownershipFor(context, input.scope);
  const name = boundedText(input.name, 'Workflow name', 160);
  const description = boundedText(input.description, 'Workflow description', 2_000);
  const goalId = boundedId(input.goalId, 'Workflow Goal identity');
  const goalItemId = boundedId(input.goalItemId, 'Workflow Goal item identity');
  if (!goalId || !goalItemId)
    throw new Error('Workflow drafts require an active Goal item, name, and description');
  if (input.stages.length < 2 || input.stages.length > 12)
    throw new Error('Workflow drafts require 2 to 12 stages');
  const normalizedStages = input.stages.map((stage, index) => ({
    id: `stage-${index + 1}`,
    label: boundedText(stage.label, `Workflow stage ${index + 1} label`, 160),
    description: boundedText(stage.description, `Workflow stage ${index + 1} description`, 2_000),
    requiresEvidence: true,
  }));
  const unsafe = [
    name,
    description,
    ...normalizedStages.flatMap((stage) => [stage.label, stage.description]),
  ]
    .join(' ')
    .toLowerCase();
  if (
    /```|(?:&&|\|\||;\s*(?:sudo|bash|sh)\b)|\bsudo\s|\bchmod\s|\bapi[_ -]?keys?\b|\bsecret tokens?\b|\bgrant\b.{0,32}\bpermissions?\b|\bdisable\b.{0,32}\bcritic\b/.test(
      unsafe,
    )
  )
    throw new Error(
      'Workflow drafts are declarative and cannot contain executable code, credentials, or authority changes',
    );
  const now = Date.now();
  const draft: WorkflowDraft = {
    ...owner,
    id: `draft-${crypto.randomUUID()}`,
    name,
    description,
    autoStartSafe: false,
    stages: normalizedStages,
    goalId,
    goalItemId,
    status: 'draft',
    createdAt: now,
    updatedAt: now,
  };
  const drafts = readOwned(owner, 'drafts', validDraft);
  writeOwned(owner, 'drafts', [draft, ...drafts]);
  return draft;
}

export function activateWorkflowDraft(
  context: ChecklistContext,
  draftId: string,
  scope: WorkflowScope = 'session',
): WorkflowDraft {
  const entry = scopedRecords(context, 'drafts', validDraft).find(({ row }) => row.id === draftId);
  if (!entry) throw new Error('Workflow draft not found');
  const { owner, row: draft } = entry;
  if (draft.status !== 'draft') throw new Error('Workflow draft is already activated');
  const target = ownershipFor(context, scope);
  const definition: WorkflowDefinition = {
    ...target,
    sourceSessionId: draft.sourceSessionId,
    id: `custom-${createHash('sha256')
      .update(draft.id + '|' + ownerKey(target))
      .digest('hex')}`,
    name: draft.name,
    description: draft.description,
    autoStartSafe: false,
    stages: draft.stages,
  };
  // A failed target write must not publish an activated draft.
  const priorDefinitions = readOwned(target, 'definitions', validDefinition);
  writeOwned(target, 'definitions', [
    definition,
    ...priorDefinitions.filter((row) => row.id !== definition.id),
  ]);
  const activated = {
    ...draft,
    status: 'activated' as const,
    activatedScope: scope,
    updatedAt: Date.now(),
  };
  try {
    writeOwned(
      owner,
      'drafts',
      readOwned(owner, 'drafts', validDraft).map((row) => (row.id === draftId ? activated : row)),
    );
  } catch (error) {
    // Preserve the prior definition set if the second atomic write fails.
    writeOwned(target, 'definitions', priorDefinitions);
    throw error;
  }
  return activated;
}
export const listWorkflowRuns = (
  context: ChecklistContext,
  executionSessionId?: string,
): WorkflowRun[] =>
  scopedRecords(context, 'runs', validRun)
    .map(({ row }) => row)
    .filter((run) => !executionSessionId || run.sessionId === executionSessionId)
    .sort((left, right) => right.updatedAt - left.updatedAt);
export const getWorkflowRun = (context: ChecklistContext, id: string) =>
  listWorkflowRuns(context).find((run) => run.id === id);

export function startWorkflow(
  context: ChecklistContext,
  input: Pick<WorkflowRun, 'sessionId' | 'task' | 'requestedBy'> & {
    workflowId?: string;
    scope?: WorkflowScope;
  } & Pick<WorkflowRun, 'goalId' | 'goalItemId'>,
): WorkflowRun {
  const workflowId = boundedId(input.workflowId, 'Workflow identity') ?? DEFAULT_WORKFLOW_ID;
  const owner = ownershipFor(context, input.scope);
  const definition = listWorkflowDefinitions(context).find((item) => item.id === workflowId);
  if (!definition) throw new NotFoundError('Workflow definition', workflowId);
  const rank = { session: 0, project: 1, workspace: 2 };
  if (definition.scope && rank[owner.scope] > rank[definition.scope])
    throw new ValidationError(
      'Activate the workflow definition in the intended shared scope before starting a broader run.',
    );
  const task = boundedText(input.task, 'Workflow task', 4_000);
  const sessionId = boundedId(input.sessionId, 'Workflow session identity');
  const goalId = boundedId(input.goalId, 'Workflow Goal identity');
  const goalItemId = boundedId(input.goalItemId, 'Workflow Goal item identity');
  if (!sessionId || sessionId !== context.sessionId)
    throw new Error('Workflow session must match the originating chat');
  const now = Date.now();
  const run: WorkflowRun = {
    ...owner,
    workflowName: definition.name,
    definition: {
      id: definition.id,
      name: definition.name,
      description: definition.description,
      autoStartSafe: definition.autoStartSafe,
      stages: definition.stages,
    },
    id: crypto.randomUUID(),
    workflowId,
    sessionId,
    goalId,
    goalItemId,
    task,
    requestedBy: input.requestedBy,
    status: 'running',
    stageIndex: 0,
    evidence: [],
    createdAt: now,
    updatedAt: now,
  };
  writeOwned(owner, 'runs', [run, ...readOwned(owner, 'runs', validRun)]);
  return run;
}

export function advanceWorkflow(
  context: ChecklistContext,
  runId: string,
  input: { evidence: string; block?: boolean },
): WorkflowRun {
  const entry = scopedRecords(context, 'runs', validRun).find(({ row }) => row.id === runId);
  if (!entry) throw new Error('Workflow run not found');
  const { owner, row: current } = entry;
  if (context.archived) throw new Error('Recover this archived chat before advancing workflows');
  if (current.goalId && current.sessionId !== context.sessionId)
    throw new Error('Linked workflow belongs to another Goal execution chat');
  const runs = readOwned(owner, 'runs', validRun);
  const index = runs.findIndex((row) => row.id === runId);
  const definition = current.definition;
  if (!definition || !validDefinition(definition) || current.status !== 'running')
    throw new Error('Workflow is not running');
  const stage = definition.stages[current.stageIndex];
  const evidence = input.evidence.trim()
    ? boundedText(input.evidence, 'Workflow evidence', 8_000)
    : '';
  if (stage?.requiresEvidence && !evidence)
    throw new Error(`Evidence is required for ${stage.label}`);
  const now = Date.now();
  const next: WorkflowRun = input.block
    ? { ...current, status: 'blocked', blocker: evidence || 'Blocked', updatedAt: now }
    : {
        ...current,
        stageIndex: current.stageIndex + 1,
        status: current.stageIndex + 1 >= definition.stages.length ? 'completed' : 'running',
        evidence: evidence
          ? [...current.evidence, { stageId: stage.id, value: evidence, createdAt: now }]
          : current.evidence,
        updatedAt: now,
      };
  runs[index] = next;
  writeOwned(owner, 'runs', runs);
  return next;
}

export function stopWorkflow(context: ChecklistContext, runId: string): WorkflowRun {
  const entry = scopedRecords(context, 'runs', validRun).find(({ row }) => row.id === runId);
  if (!entry) throw new Error('Workflow run not found');
  const { owner, row: current } = entry;
  if (current.goalId && current.sessionId !== context.sessionId)
    throw new Error('Linked workflow belongs to another Goal execution chat');
  if (current.status !== 'running' && current.status !== 'blocked') return current;
  const next = { ...current, status: 'stopped' as const, updatedAt: Date.now() };
  writeOwned(
    owner,
    'runs',
    readOwned(owner, 'runs', validRun).map((row) => (row.id === runId ? next : row)),
  );
  return next;
}

export function workflowNextInstruction(run: WorkflowRun): string {
  const definition = run.definition;
  if (!definition) return 'Workflow definition is unavailable.';
  const stage = definition.stages[run.stageIndex];
  return stage
    ? `${definition!.name} · ${stage.label}: ${stage.description}`
    : `${definition?.name ?? 'Workflow'} is complete.`;
}
