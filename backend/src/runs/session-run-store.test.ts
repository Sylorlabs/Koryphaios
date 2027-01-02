import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  SessionRunTransitionError,
  type KoryAskUserPayload,
  type WSMessage,
} from '@koryphaios/shared';
import { MIGRATIONS } from '../db/migrations';
import { getLaneReport, resetLanesForTesting } from '../runtime/lanes';
import { SessionRunCoordinator } from './session-run-coordinator';
import { canonicalSessionTurnInputHash, SessionRunStore } from './session-run-store';

const SESSION_ID = 'session-run-test';

function createDatabase(): Database {
  const sqlite = new Database(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      active_message_id TEXT,
      provider_conversation_revision INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER,
      updated_at INTEGER
    );
    CREATE TABLE user_inputs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      input_data TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
    CREATE TABLE supervised_processes (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      status TEXT NOT NULL,
      provenance TEXT NOT NULL,
      supervision TEXT NOT NULL,
      is_background INTEGER NOT NULL,
      terminal_reason TEXT
    );
    INSERT INTO sessions (id, title, created_at, updated_at)
    VALUES ('${SESSION_ID}', 'Run test', 1, 1);
  `);
  for (const version of ['0032', '0033', '0037', '0038', '0043', '0056', '0064', '0071']) {
    const migration = MIGRATIONS.find((item) => item.version === version);
    if (!migration) throw new Error(`${version} migration missing`);
    sqlite.exec(migration.up);
  }
  return sqlite;
}

const QUESTION: Omit<KoryAskUserPayload, 'questionId'> = {
  question: 'Which runtime?',
  options: ['Desktop', 'Browser'],
  allowOther: true,
  allowKeepChatting: true,
};

describe('SessionRunStore', () => {
  let sqlite: Database;
  let store: SessionRunStore;

  beforeEach(() => {
    sqlite = createDatabase();
    store = new SessionRunStore(sqlite);
  });

  afterEach(() => sqlite.close());

  for (const accountId of [undefined, 'selected-account']) {
    test(
      'only the original turn can bind its resume route with ' + (accountId ?? 'active account'),
      () => {
        const resumeOptions = {
          accountId,
          reasoningLevel: 'high',
          userMessage: 'Do not retain my prompt here',
          attachments: [{ data: 'not-a-credential' }],
        };
        const { command } = store.beginSessionTurnCommand({
          sessionId: SESSION_ID,
          source: 'user',
          sourceCommandId: 'resume-test',
          inputHash: canonicalSessionTurnInputHash({ accountId }),
          resumeOptions,
        });
        store.bindResumeRoute('other-chat', command.runId, 'other:model', 'foreign');
        store.bindResumeRoute(SESSION_ID, command.runId, 'devin:swe', 'first-account');
        store.bindResumeRoute(SESSION_ID, command.runId, 'other:model', 'later-account');
        const restored = new SessionRunStore(sqlite).getSessionTurnCommandByRunId(command.runId);
        expect(restored?.resumeOptions).toEqual({
          accountId: accountId ?? 'first-account',
          reasoningLevel: 'high',
          resolvedModel: 'devin:swe',
        });
        const row = sqlite
          .query<{ resume_options: string }, []>('SELECT resume_options FROM session_turn_commands')
          .get();
        expect(row?.resume_options).not.toContain('prompt');
        expect(row?.resume_options).not.toContain('credential');
      },
    );
  }

  test('atomically binds one producer identity to one canonical payload', () => {
    const input = {
      sessionId: SESSION_ID,
      source: 'collaboration' as const,
      sourceCommandId: 'relay-prompt-42',
      inputHash: canonicalSessionTurnInputHash({
        attachments: [{ name: 'proof.txt', data: 'evidence' }],
        userMessage: 'Apply the approved request.',
      }),
    };
    const started = store.beginSessionTurnCommand(input, 100);

    expect(started.disposition).toBe('started');
    expect(started.command).toMatchObject({
      sessionId: SESSION_ID,
      source: 'collaboration',
      sourceCommandId: 'relay-prompt-42',
      inputHash: input.inputHash,
      status: 'active',
      createdAt: 100,
      updatedAt: 100,
    });
    expect(started.command.userMessageId).toBe(`command-user-${started.command.commandKey}`);
    expect(started.command.responseMessageId).toBe(
      `command-response-${started.command.commandKey}`,
    );
    expect(started.runTransition?.payload.snapshot.runId).toBe(started.command.runId);

    const reconstructed = new SessionRunStore(sqlite);
    expect(() =>
      reconstructed.beginSessionTurnCommand(
        {
          ...input,
          inputHash: canonicalSessionTurnInputHash({
            attachments: [{ name: 'proof.txt', data: 'changed' }],
            userMessage: 'Apply the approved request.',
          }),
        },
        200,
      ),
    ).toThrow(
      expect.objectContaining({
        code: 'INPUT_HASH_MISMATCH',
      }),
    );
    expect(
      sqlite.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM session_run_events').get()
        ?.count,
    ).toBe(1);
  });

  test('fails closed on a crash-left-active command instead of replaying it', async () => {
    const input = {
      sessionId: SESSION_ID,
      source: 'goal' as const,
      sourceCommandId: 'goal-attempt-item-turn',
      inputHash: canonicalSessionTurnInputHash({ userMessage: 'Perform this step once.' }),
    };
    const started = store.beginSessionTurnCommand(input, 100);
    const reconstructed = new SessionRunStore(sqlite);
    const receipt = reconstructed.beginSessionTurnCommand(input, 200);

    expect(receipt).toMatchObject({
      disposition: 'existing',
      runTransition: null,
      command: {
        commandKey: started.command.commandKey,
        runId: started.command.runId,
        status: 'active',
        updatedAt: 100,
      },
    });
    expect(
      sqlite.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM session_run_events').get()
        ?.count,
    ).toBe(1);

    const coordinator = new SessionRunCoordinator(reconstructed, () => undefined);
    expect(await coordinator.recoverInterruptedRuns()).toBe(1);
    expect(reconstructed.getSessionTurnCommand(started.command.commandKey)).toMatchObject({
      status: 'failed',
      terminalReason: 'backend_restarted_during_active_run',
    });
  });

  test('returns a durable completed receipt without starting another run', async () => {
    const coordinator = new SessionRunCoordinator(store, () => undefined);
    const input = {
      sessionId: SESSION_ID,
      source: 'internal' as const,
      sourceCommandId: 'internal-command-7',
      inputHash: canonicalSessionTurnInputHash({
        fastMode: false,
        userMessage: 'Complete this exactly once.',
      }),
    };
    const started = await coordinator.beginSessionTurnCommand(input, 100);
    const snapshot = started.runTransition?.payload.snapshot;
    if (!snapshot?.runId) throw new Error('Command did not start a SessionRun');
    const finished = await coordinator.finishSessionTurnCommand(
      {
        commandKey: started.command.commandKey,
        expectedRunId: snapshot.runId,
        expectedRevision: snapshot.revision,
        status: 'completed',
        terminalReason: 'provider_response_persisted',
      },
      200,
    );

    expect(finished).toMatchObject({
      disposition: 'finished',
      command: {
        runId: snapshot.runId,
        status: 'completed',
        terminalReason: 'provider_response_persisted',
        finishedAt: 200,
      },
    });
    const reconstructed = new SessionRunCoordinator(new SessionRunStore(sqlite), () => undefined);
    await expect(reconstructed.beginSessionTurnCommand(input, 300)).resolves.toMatchObject({
      disposition: 'existing',
      runTransition: null,
      command: {
        commandKey: started.command.commandKey,
        runId: snapshot.runId,
        status: 'completed',
        terminalReason: 'provider_response_persisted',
      },
    });
    expect(
      sqlite
        .query<{ count: number }, []>(
          `SELECT COUNT(*) AS count FROM session_run_events
           WHERE json_extract(payload, '$.transition.command') = 'start'`,
        )
        .get()?.count,
    ).toBe(1);
  });

  test('projects a durable wait into the owning command receipt', () => {
    const begun = store.beginSessionTurnCommand(
      {
        sessionId: SESSION_ID,
        source: 'internal',
        sourceCommandId: 'waiting-command',
        inputHash: canonicalSessionTurnInputHash({ userMessage: 'Ask before continuing.' }),
      },
      100,
    );
    store.parkForQuestion(
      SESSION_ID,
      begun.command.runId,
      begun.runTransition!.payload.snapshot.revision,
      'awaiting_user_input',
      QUESTION,
      200,
    );

    expect(store.getSessionTurnCommand(begun.command.commandKey)).toMatchObject({
      status: 'waiting',
      terminalReason: null,
      updatedAt: 200,
      finishedAt: null,
    });
  });

  test('rolls back command admission when another run owns the session', () => {
    store.transition(SESSION_ID, { kind: 'start', runId: 'existing-run' }, 100);
    expect(() =>
      store.beginSessionTurnCommand(
        {
          sessionId: SESSION_ID,
          source: 'goal',
          sourceCommandId: 'blocked-command',
          inputHash: canonicalSessionTurnInputHash({ userMessage: 'Do not partially admit me.' }),
        },
        200,
      ),
    ).toThrow(expect.objectContaining({ code: 'RUN_ALREADY_ACTIVE' }));
    expect(
      sqlite
        .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM session_turn_commands')
        .get()?.count,
    ).toBe(0);
    expect(store.get(SESSION_ID)).toMatchObject({
      runId: 'existing-run',
      revision: 1,
      status: 'active',
    });
  });

  test('commits snapshot and lifecycle outbox in one revision', () => {
    const started = store.transition(SESSION_ID, {
      kind: 'start',
      runId: 'run-1',
      reason: 'test',
    });

    expect(started.payload.snapshot.phase).toBe('analyzing');
    expect(started.payload.snapshot.revision).toBe(1);
    expect(store.listUnpublished()).toHaveLength(1);
    expect(
      sqlite.query<{ count: number }, []>('SELECT count(*) AS count FROM session_runs').get()
        ?.count,
    ).toBe(1);
    expect(
      sqlite.query<{ count: number }, []>('SELECT count(*) AS count FROM session_run_events').get()
        ?.count,
    ).toBe(1);
  });

  test('survives repository reconstruction and rejects a stale callback', () => {
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' });
    store.transition(SESSION_ID, {
      kind: 'phase',
      expectedRunId: 'run-1',
      expectedRevision: 1,
      phase: 'streaming',
    });

    const reconstructed = new SessionRunStore(sqlite);
    expect(reconstructed.get(SESSION_ID)?.phase).toBe('streaming');
    expect(() =>
      reconstructed.transition(SESSION_ID, {
        kind: 'phase',
        expectedRunId: 'old-run',
        expectedRevision: 2,
        phase: 'thinking',
      }),
    ).toThrow(SessionRunTransitionError);
    expect(reconstructed.get(SESSION_ID)?.revision).toBe(2);
  });

  test('does not manufacture revisions for repeated token-loop phase reports', () => {
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' });
    store.transition(SESSION_ID, {
      kind: 'phase',
      expectedRunId: 'run-1',
      expectedRevision: 1,
      phase: 'streaming',
    });
    const duplicate = store.transition(SESSION_ID, {
      kind: 'phase',
      expectedRunId: 'run-1',
      expectedRevision: 2,
      phase: 'streaming',
    });

    expect(duplicate.publishRequired).toBe(false);
    expect(duplicate.payload.snapshot.revision).toBe(2);
    expect(store.listUnpublished()).toHaveLength(2);
  });

  test('rejects delayed same-run callbacks instead of silently resuming a wait', () => {
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' });
    store.parkForQuestion(SESSION_ID, 'run-1', 1, 'awaiting_user_input', QUESTION);

    expect(() =>
      store.transition(SESSION_ID, {
        kind: 'phase',
        expectedRunId: 'run-1',
        expectedRevision: 2,
        phase: 'streaming',
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_PHASE' }));
    expect(store.get(SESSION_ID)).toMatchObject({ revision: 2, phase: 'waiting_user' });
  });

  test('requires the exact revision and wait kind when resuming', () => {
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' });
    store.parkForQuestion(SESSION_ID, 'run-1', 1, 'awaiting_user_input', QUESTION);

    expect(() =>
      store.transition(SESSION_ID, {
        kind: 'resume',
        expectedRunId: 'run-1',
        expectedRevision: 1,
        expectedWaitingPhase: 'waiting_user',
      }),
    ).toThrow(expect.objectContaining({ code: 'STALE_REVISION' }));
    expect(() =>
      store.transition(SESSION_ID, {
        kind: 'resume',
        expectedRunId: 'run-1',
        expectedRevision: 2,
        expectedWaitingPhase: 'waiting_terminal',
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_PHASE' }));
    expect(() =>
      store.transition(SESSION_ID, {
        kind: 'complete',
        expectedRunId: 'run-1',
        expectedRevision: 2,
        reason: 'generic_wait_completion_must_not_bypass_continuation',
      }),
    ).toThrow('A waiting run may complete only through its owned continuation');
    expect(store.get(SESSION_ID)).toMatchObject({ revision: 2, phase: 'waiting_user' });
  });

  test('generic resume cannot consume an unanswered question, but its answer can resume once', () => {
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' }, 100);
    const wait = store.parkForQuestion(SESSION_ID, 'run-1', 1, 'question', QUESTION, 200);
    const restarted = new SessionRunStore(sqlite);
    expect(() =>
      restarted.transition(
        SESSION_ID,
        {
          kind: 'resume',
          expectedRunId: 'run-1',
          expectedRevision: 2,
          expectedWaitingPhase: 'waiting_user',
        },
        300,
      ),
    ).toThrow('A waiting run may resume only through its owned continuation');
    expect(restarted.get(SESSION_ID)).toEqual(wait.payload.snapshot);
    expect(restarted.getContinuation(wait.question.questionId!)?.state).toBe('pending');
    expect(restarted.listUnpublished()).toHaveLength(2);
    expect(
      restarted.answerQuestion(
        SESSION_ID,
        'run-1',
        2,
        wait.question.questionId,
        'Desktop',
        true,
        400,
      )?.payload.snapshot,
    ).toMatchObject({ status: 'active', revision: 3 });
    expect(() =>
      store.answerQuestion(SESSION_ID, 'run-1', 2, wait.question.questionId, 'Browser', true, 500),
    ).toThrow(expect.objectContaining({ code: 'STALE_REVISION' }));
    expect(restarted.listUnpublished()).toHaveLength(3);
  });

  test('duplicate publication acknowledgement preserves retention and pending events', () => {
    const started = store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' }, 100);
    const eventId = started.payload.transition!.eventId;
    store.markPublished(eventId, 200);
    const restarted = new SessionRunStore(sqlite);
    restarted.markPublished(eventId, 900);
    restarted.transition(
      SESSION_ID,
      {
        kind: 'cancel',
        expectedRunId: 'run-1',
        expectedRevision: 1,
      },
      300,
    );
    expect(restarted.prunePublished(500)).toBe(1);
    expect(restarted.listUnpublished()).toHaveLength(1);
    expect(restarted.listUnpublished()[0]?.snapshot.phase).toBe('cancelled');
    expect(restarted.prunePublished(1_000)).toBe(0);
  });

  test('orphan recovery does not cancel a foreign continuation or delete its process ownership', () => {
    sqlite.exec(`INSERT INTO sessions (id, title) VALUES ('other-session', 'Other');
      INSERT INTO supervised_processes
        (id, session_id, status, provenance, supervision, is_background)
      VALUES ('other-process', 'other-session', 'running', 'agent-tool', 'owned-child', 1)`);
    store.transition('other-session', { kind: 'start', runId: 'other-run' }, 100);
    const owned = store.parkForProcesses(
      'other-session',
      'other-run',
      1,
      ['other-process'],
      'process',
      200,
    );
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' }, 100);
    store.parkForQuestion(SESSION_ID, 'run-1', 1, 'question', QUESTION, 200);
    sqlite
      .query('UPDATE session_runs SET continuation_id = ? WHERE session_id = ?')
      .run(owned.continuationId, SESSION_ID);
    const orphan = store.get(SESSION_ID)!;
    expect(store.isWaitingContinuationValid(orphan)).toBe(false);
    store.terminalizeOrphanedWait(orphan, 'orphaned', 300);
    const restarted = new SessionRunStore(sqlite);
    expect(restarted.get(SESSION_ID)?.phase).toBe('error');
    expect(restarted.getContinuation(owned.continuationId)?.state).toBe('pending');
    expect(restarted.isWaitingContinuationValid(owned.payload.snapshot)).toBe(true);
    expect(restarted.listProcessWaits()[0]?.processIds).toEqual(['other-process']);
  });

  test('parks and answers a question with the run, continuation, input, and outbox in lockstep', () => {
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' }, 100);
    const waiting = store.parkForQuestion(
      SESSION_ID,
      'run-1',
      1,
      'awaiting_user_input',
      QUESTION,
      200,
    );
    const questionId = waiting.question.questionId!;

    const continuation = store.getContinuation(questionId);
    const input = sqlite
      .query<{ id: string; run_id: string; run_revision: number; status: string }, [string]>(
        `SELECT id, run_id, run_revision, status FROM user_inputs WHERE id = ?`,
      )
      .get(questionId);
    expect(waiting.payload.snapshot).toMatchObject({
      revision: 2,
      phase: 'waiting_user',
      status: 'waiting',
      continuationId: questionId,
    });
    expect(continuation).toMatchObject({
      id: questionId,
      waitRevision: 2,
      kind: 'user_question',
      state: 'pending',
    });
    expect(input).toEqual({
      id: questionId,
      run_id: 'run-1',
      run_revision: 2,
      status: 'pending',
    });

    const answered = store.answerQuestion(SESSION_ID, 'run-1', 2, questionId, 'Desktop', true, 300);
    expect(answered?.payload.snapshot).toMatchObject({
      revision: 3,
      phase: 'analyzing',
      status: 'active',
      continuationId: null,
    });
    expect(answered?.handoff).toBeNull();
    expect(store.listRestartHandoffs()).toEqual([]);
    expect(store.getContinuation(questionId)?.state).toBe('consumed');
    expect(
      sqlite
        .query<{ status: string; input_data: string }, [string]>(
          'SELECT status, input_data FROM user_inputs WHERE id = ?',
        )
        .get(questionId),
    ).toMatchObject({ status: 'answered' });
    expect(store.listUnpublished().map(({ snapshot }) => snapshot.revision)).toEqual([1, 2, 3]);
  });

  test('preserves demos through restart and keeps the answer separate', () => {
    const optionPreviews = ['<b>Desktop</b>', '<b>Browser</b>'];
    store.transition(SESSION_ID, { kind: 'start', runId: 'demo' }, 100);
    const waiting = store.parkForQuestion(
      SESSION_ID,
      'demo',
      1,
      'awaiting_user_input',
      { ...QUESTION, optionPreviews },
      200,
    );
    const restarted = new SessionRunStore(sqlite);
    restarted.answerQuestion(
      SESSION_ID,
      'demo',
      2,
      waiting.question.questionId,
      'Browser',
      false,
      300,
    );
    expect(restarted.listPendingRestartHandoffs()[0]).toMatchObject({
      question: { options: QUESTION.options, optionPreviews },
      answer: 'Browser',
    });
  });

  test('commits a restart answer and discoverable handoff as one durable boundary', () => {
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' }, 100);
    const waiting = store.parkForQuestion(
      SESSION_ID,
      'run-1',
      1,
      'awaiting_user_input',
      QUESTION,
      200,
    );
    const questionId = waiting.question.questionId!;

    const answered = store.answerQuestion(
      SESSION_ID,
      'run-1',
      2,
      questionId,
      'Desktop',
      false,
      300,
    );

    expect(answered?.payload.snapshot).toMatchObject({
      runId: 'run-1',
      revision: 3,
      phase: 'done',
      status: 'terminal',
      terminalReason: 'user_input_handoff_after_restart',
      continuationId: null,
    });
    expect(answered?.handoff).toMatchObject({
      id: expect.any(String),
      sessionId: SESSION_ID,
      kind: 'resume_answered_question',
      sourceRunId: 'run-1',
      sourceRunRevision: 2,
      questionId,
      question: waiting.question,
      expectedBoundary: {
        activeMessageId: null,
        providerConversationRevision: 0,
      },
      answer: 'Desktop',
      state: 'pending',
      attemptCount: 0,
      createdAt: 300,
      updatedAt: 300,
    });
    expect(store.getContinuation(questionId)?.state).toBe('consumed');
    expect(
      sqlite
        .query<{ status: string; input_data: string }, [string]>(
          'SELECT status, input_data FROM user_inputs WHERE id = ?',
        )
        .get(questionId),
    ).toMatchObject({ status: 'answered' });

    // This is the crash boundary: no process-local state from the answering
    // call is used to rediscover the committed command.
    const afterRestart = new SessionRunStore(sqlite);
    expect(afterRestart.listPendingRestartHandoffs()).toEqual([answered!.handoff!]);
  });

  test('rolls the answer and terminal transition back when restart handoff persistence fails', () => {
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' }, 100);
    const waiting = store.parkForQuestion(
      SESSION_ID,
      'run-1',
      1,
      'awaiting_user_input',
      QUESTION,
      200,
    );
    const questionId = waiting.question.questionId!;
    sqlite.exec(`
      CREATE TRIGGER reject_restart_handoff
      BEFORE INSERT ON session_run_handoffs
      BEGIN
        SELECT RAISE(ABORT, 'simulated handoff failure');
      END;
    `);

    expect(() =>
      store.answerQuestion(SESSION_ID, 'run-1', 2, questionId, 'Desktop', false, 300),
    ).toThrow('simulated handoff failure');
    expect(store.get(SESSION_ID)).toMatchObject({
      runId: 'run-1',
      revision: 2,
      phase: 'waiting_user',
      status: 'waiting',
      continuationId: questionId,
    });
    expect(store.getContinuation(questionId)?.state).toBe('pending');
    expect(
      sqlite
        .query<{ status: string }, [string]>('SELECT status FROM user_inputs WHERE id = ?')
        .get(questionId),
    ).toEqual({ status: 'pending' });
    expect(store.listRestartHandoffs()).toEqual([]);
    expect(store.listUnpublished().map(({ snapshot }) => snapshot.revision)).toEqual([1, 2]);
  });

  test('leases a restart handoff to only one worker and rejects every stale claim token', () => {
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' }, 100);
    const waiting = store.parkForQuestion(
      SESSION_ID,
      'run-1',
      1,
      'awaiting_user_input',
      QUESTION,
      200,
    );
    const answered = store.answerQuestion(
      SESSION_ID,
      'run-1',
      2,
      waiting.question.questionId,
      'Desktop',
      false,
      300,
    )!;
    const handoffId = answered.handoff!.id;
    const contender = new SessionRunStore(sqlite);

    const first = store.claimRestartHandoff(handoffId, 'manager-a', 100, 400);
    expect(first).toMatchObject({
      id: handoffId,
      state: 'claimed',
      claimedBy: 'manager-a',
      claimedAt: 400,
      leaseExpiresAt: 500,
      attemptCount: 1,
    });
    expect(contender.claimRestartHandoff(handoffId, 'manager-b', 100, 400)).toBeNull();
    expect(store.renewRestartHandoff(handoffId, 'stale-token', 100, 425)).toBeNull();
    expect(store.renewRestartHandoff(handoffId, first!.claimToken, 100, 425)).toMatchObject({
      leaseExpiresAt: 525,
      attemptCount: 1,
    });
    expect(store.listPendingRestartHandoffs()).toEqual([]);
    expect(store.requeueRestartHandoff(handoffId, 'stale-token', 'must not win', 450)).toBeNull();
    expect(store.consumeRestartHandoff(handoffId, 'stale-token', 450)).toBeNull();

    expect(
      store.requeueRestartHandoff(handoffId, first!.claimToken, 'admission failed', 450),
    ).toMatchObject({
      id: handoffId,
      state: 'pending',
      lastError: 'admission failed',
      attemptCount: 1,
    });
    expect(store.consumeRestartHandoff(handoffId, first!.claimToken, 451)).toBeNull();
    const second = contender.claimRestartHandoff(handoffId, 'manager-b', 100, 451)!;
    expect(second).toMatchObject({ claimedBy: 'manager-b', attemptCount: 2 });
    expect(store.consumeRestartHandoff(handoffId, second.claimToken, 452)).toMatchObject({
      id: handoffId,
      state: 'consumed',
      consumedAt: 452,
      attemptCount: 2,
    });
    expect(store.listRestartHandoffs()).toEqual([]);
    expect(contender.claimRestartHandoff(handoffId, 'manager-c', 100, 453)).toBeNull();
  });

  test('terminally abandons a claimed handoff without making it claimable again', () => {
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' }, 100);
    const waiting = store.parkForQuestion(
      SESSION_ID,
      'run-1',
      1,
      'awaiting_user_input',
      QUESTION,
      200,
    );
    const handoff = store.answerQuestion(
      SESSION_ID,
      'run-1',
      2,
      waiting.question.questionId,
      'Desktop',
      false,
      300,
    )!.handoff!;
    const claimed = store.claimRestartHandoff(handoff.id, 'manager-a', 100, 400)!;

    expect(
      store.abandonRestartHandoff(
        handoff.id,
        claimed.claimToken,
        'user cancelled replacement turn',
        425,
      ),
    ).toMatchObject({
      state: 'consumed',
      consumedAt: 425,
      lastError: 'user cancelled replacement turn',
    });
    expect(store.listRestartHandoffs()).toEqual([]);
    expect(store.claimRestartHandoff(handoff.id, 'manager-b', 100, 426)).toBeNull();
  });

  test('recovers an expired claim without allowing its former owner to consume', () => {
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' }, 100);
    const waiting = store.parkForQuestion(
      SESSION_ID,
      'run-1',
      1,
      'awaiting_user_input',
      QUESTION,
      200,
    );
    const handoff = store.answerQuestion(
      SESSION_ID,
      'run-1',
      2,
      waiting.question.questionId,
      'Desktop',
      false,
      300,
    )!.handoff!;
    const first = store.claimRestartHandoff(handoff.id, 'manager-a', 100, 400)!;

    // Simulate the claiming worker disappearing. Claiming did not manufacture
    // a replacement SessionRun, and a fresh worker can recover the lease.
    const afterWorkerCrash = new SessionRunStore(sqlite);
    expect(afterWorkerCrash.get(SESSION_ID)).toMatchObject({
      runId: 'run-1',
      revision: 3,
      status: 'terminal',
    });
    expect(afterWorkerCrash.requeueExpiredRestartHandoffs(499)).toBe(0);
    expect(afterWorkerCrash.consumeRestartHandoff(handoff.id, first.claimToken, 500)).toBeNull();
    expect(afterWorkerCrash.requeueExpiredRestartHandoffs(500)).toBe(1);
    expect(afterWorkerCrash.getRestartHandoff(handoff.id)).toMatchObject({
      state: 'pending',
      claimToken: null,
      claimedBy: null,
      leaseExpiresAt: null,
      lastError: 'claim lease expired',
      attemptCount: 1,
    });
    expect(afterWorkerCrash.consumeRestartHandoff(handoff.id, first.claimToken, 501)).toBeNull();
    expect(
      afterWorkerCrash.requeueRestartHandoff(handoff.id, first.claimToken, 'stale owner', 501),
    ).toBeNull();

    const second = afterWorkerCrash.claimRestartHandoff(handoff.id, 'manager-b', 100, 501)!;
    expect(second).toMatchObject({ claimedBy: 'manager-b', attemptCount: 2 });
    expect(second.claimToken).not.toBe(first.claimToken);
    expect(afterWorkerCrash.consumeRestartHandoff(handoff.id, first.claimToken, 502)).toBeNull();
    expect(
      afterWorkerCrash.consumeRestartHandoff(handoff.id, second.claimToken, 502),
    ).toMatchObject({
      state: 'consumed',
      attemptCount: 2,
    });
  });

  test('rolls the entire question wait back when durable input insertion fails', () => {
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' }, 100);
    sqlite.exec(`
      CREATE TRIGGER reject_question_insert
      BEFORE INSERT ON user_inputs
      BEGIN
        SELECT RAISE(ABORT, 'simulated durable input failure');
      END;
    `);

    expect(() =>
      store.parkForQuestion(SESSION_ID, 'run-1', 1, 'awaiting_user_input', QUESTION, 200),
    ).toThrow('simulated durable input failure');
    expect(store.get(SESSION_ID)).toMatchObject({
      revision: 1,
      phase: 'analyzing',
      status: 'active',
      continuationId: null,
    });
    expect(
      sqlite.query<{ count: number }, []>('SELECT count(*) AS count FROM user_inputs').get()?.count,
    ).toBe(0);
    expect(
      sqlite
        .query<{ count: number }, []>('SELECT count(*) AS count FROM session_run_continuations')
        .get()?.count,
    ).toBe(0);
    expect(store.listUnpublished()).toHaveLength(1);
  });

  test('cancels the owned pending question in the same terminal transition', () => {
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' }, 100);
    const waiting = store.parkForQuestion(
      SESSION_ID,
      'run-1',
      1,
      'awaiting_user_input',
      QUESTION,
      200,
    );
    store.transition(
      SESSION_ID,
      {
        kind: 'cancel',
        expectedRunId: 'run-1',
        expectedRevision: 2,
        reason: 'cancelled_by_user',
      },
      300,
    );

    expect(store.get(SESSION_ID)).toMatchObject({
      revision: 3,
      phase: 'cancelled',
      status: 'terminal',
      continuationId: null,
    });
    expect(store.getContinuation(waiting.question.questionId!)?.state).toBe('cancelled');
    const input = sqlite
      .query<{ status: string; input_data: string }, [string]>(
        'SELECT status, input_data FROM user_inputs WHERE id = ?',
      )
      .get(waiting.question.questionId!);
    expect(input?.status).toBe('cancelled');
    expect(JSON.parse(input!.input_data)).toMatchObject({
      status: 'cancelled',
      answer: '__cancelled__',
    });
    expect(
      sqlite
        .query<{ count: number }, [string]>(
          `SELECT count(*) AS count FROM user_inputs
           WHERE session_id = ? AND (status = 'pending' OR status IS NULL)`,
        )
        .get(SESSION_ID)?.count,
    ).toBe(0);
  });

  test('quarantines a poison outbox row without blocking the next valid event', () => {
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' }, 100);
    store.transition(
      SESSION_ID,
      {
        kind: 'phase',
        expectedRunId: 'run-1',
        expectedRevision: 1,
        phase: 'thinking',
      },
      200,
    );
    const first = sqlite
      .query<{ event_id: string }, []>(
        'SELECT event_id FROM session_run_events ORDER BY created_at ASC LIMIT 1',
      )
      .get();
    sqlite
      .query('UPDATE session_run_events SET payload = ? WHERE event_id = ?')
      .run('{not-json', first!.event_id);

    const publishable = store.listUnpublished();
    expect(publishable).toHaveLength(1);
    expect(publishable[0]?.snapshot).toMatchObject({ revision: 2, phase: 'thinking' });
    expect(
      sqlite
        .query<{ dead_letter_reason: string | null }, [string]>(
          'SELECT dead_letter_reason FROM session_run_events WHERE event_id = ?',
        )
        .get(first!.event_id)?.dead_letter_reason,
    ).toBeTruthy();
  });

  test('only resumes a process wait after every exact durable process is terminal', () => {
    sqlite.exec(`
      INSERT INTO supervised_processes
        (id, session_id, status, provenance, supervision, is_background)
      VALUES
        ('proc-a', '${SESSION_ID}', 'running', 'agent-tool', 'owned-child', 1),
        ('proc-b', '${SESSION_ID}', 'exited', 'agent-tool', 'owned-child', 1);
    `);
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' }, 100);
    const waiting = store.parkForProcesses(
      SESSION_ID,
      'run-1',
      1,
      ['proc-b', 'proc-a', 'proc-a'],
      'background process is still running',
      200,
    );

    expect(waiting.processIds).toEqual(['proc-a', 'proc-b']);
    expect(() =>
      store.transition(
        SESSION_ID,
        {
          kind: 'resume',
          expectedRunId: 'run-1',
          expectedRevision: 2,
          expectedWaitingPhase: 'waiting_terminal',
        },
        250,
      ),
    ).toThrow('A waiting run may resume only through its owned continuation');
    expect(store.getContinuation(waiting.continuationId)?.state).toBe('pending');
    expect(
      sqlite
        .query<{ process_id: string }, []>(
          `SELECT process_id FROM session_run_continuation_processes ORDER BY process_id`,
        )
        .all(),
    ).toEqual([{ process_id: 'proc-a' }, { process_id: 'proc-b' }]);
    expect(() =>
      sqlite.query(`DELETE FROM supervised_processes WHERE id = 'proc-a'`).run(),
    ).toThrow('FOREIGN KEY constraint failed');
    // The payload remains readable for older binaries, but it no longer owns
    // process identity. A stale compatibility projection cannot redirect the wait.
    sqlite
      .query(`UPDATE session_run_continuations SET payload = ? WHERE id = ?`)
      .run(
        JSON.stringify({ processIds: ['payload-only'] }),
        waiting.payload.snapshot.continuationId!,
      );
    expect(new SessionRunStore(sqlite).listProcessWaits()).toEqual([
      expect.objectContaining({
        snapshot: expect.objectContaining({
          runId: 'run-1',
          revision: 2,
          phase: 'waiting_terminal',
        }),
        continuation: expect.objectContaining({
          id: waiting.payload.snapshot.continuationId,
          kind: 'process_set',
          state: 'pending',
        }),
        processIds: ['proc-a', 'proc-b'],
      }),
    ]);
    expect(() => store.resumeProcessWait(SESSION_ID, 'run-1', 2, 300)).toThrow(
      'Process continuation is not ready',
    );
    expect(store.get(SESSION_ID)).toMatchObject({ revision: 2, phase: 'waiting_terminal' });

    sqlite
      .query(
        `UPDATE supervised_processes
         SET status = 'exited', session_id = 'different-session'
         WHERE id = 'proc-a'`,
      )
      .run();
    expect(() => store.resumeProcessWait(SESSION_ID, 'run-1', 2, 350)).toThrow(
      'Process continuation references a process outside agent ownership',
    );
    expect(store.get(SESSION_ID)).toMatchObject({ revision: 2, phase: 'waiting_terminal' });

    sqlite
      .query(`UPDATE supervised_processes SET session_id = ? WHERE id = 'proc-a'`)
      .run(SESSION_ID);
    sqlite
      .query(
        `UPDATE supervised_processes SET terminal_reason = 'session-cancelled' WHERE id = 'proc-a'`,
      )
      .run();
    expect(() => store.resumeProcessWait(SESSION_ID, 'run-1', 2, 375)).toThrow(
      'Process continuation ended through cancellation or restart',
    );
    sqlite
      .query(`UPDATE supervised_processes SET terminal_reason = NULL WHERE id = 'proc-a'`)
      .run();
    const resumed = store.resumeProcessWait(SESSION_ID, 'run-1', 2, 400);
    expect(resumed.payload.snapshot).toMatchObject({
      revision: 3,
      phase: 'analyzing',
      status: 'active',
      continuationId: null,
    });
    expect(resumed.continuationId).toBe(waiting.payload.snapshot.continuationId!);
    expect(store.getContinuation(waiting.payload.snapshot.continuationId!)?.state).toBe('claimed');
    expect(store.listClaimedProcessWakes()).toMatchObject([
      {
        snapshot: { runId: 'run-1', revision: 3, status: 'active' },
        continuation: { id: waiting.payload.snapshot.continuationId, state: 'claimed' },
        processIds: ['proc-a', 'proc-b'],
      },
    ]);
    expect(
      sqlite
        .query<{ count: number }, []>(
          `SELECT COUNT(*) AS count FROM session_run_continuation_processes`,
        )
        .get()?.count,
    ).toBe(2);

    store.transition(
      SESSION_ID,
      {
        kind: 'complete',
        expectedRunId: 'run-1',
        expectedRevision: 3,
        reason: 'process continuation projected',
      },
      500,
    );
    expect(store.getContinuation(waiting.payload.snapshot.continuationId!)?.state).toBe('consumed');
    expect(store.listClaimedProcessWakes()).toEqual([]);
    expect(
      sqlite
        .query<{ count: number }, []>(
          `SELECT COUNT(*) AS count FROM session_run_continuation_processes`,
        )
        .get()?.count,
    ).toBe(0);
  });

  test('keeps a resumed process command discoverable until crash recovery fails it visibly', async () => {
    sqlite.exec(`
      INSERT INTO supervised_processes
        (id, session_id, status, provenance, supervision, is_background, terminal_reason)
      VALUES ('proc-crash', '${SESSION_ID}', 'exited', 'agent-tool', 'owned-child', 1, 'completed');
    `);
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-crash' }, 100);
    const waiting = store.parkForProcesses(
      SESSION_ID,
      'run-crash',
      1,
      ['proc-crash'],
      'waiting for crash boundary',
      200,
    );
    store.resumeProcessWait(SESSION_ID, 'run-crash', 2, 300);

    const afterCrash = new SessionRunStore(sqlite);
    expect(afterCrash.get(SESSION_ID)).toMatchObject({
      runId: 'run-crash',
      revision: 3,
      phase: 'analyzing',
      status: 'active',
    });
    expect(afterCrash.listClaimedProcessWakes()).toMatchObject([
      {
        continuation: { id: waiting.continuationId, state: 'claimed' },
        processIds: ['proc-crash'],
        expectedBoundary: { activeMessageId: null, providerConversationRevision: 0 },
      },
    ]);

    const coordinator = new SessionRunCoordinator(afterCrash, () => undefined);
    expect(await coordinator.recoverInterruptedRuns()).toBe(1);
    expect(afterCrash.get(SESSION_ID)).toMatchObject({
      phase: 'error',
      status: 'terminal',
      terminalReason: 'backend_restarted_during_active_run',
    });
    expect(afterCrash.getContinuation(waiting.continuationId)?.state).toBe('cancelled');
    expect(afterCrash.listClaimedProcessWakes()).toEqual([]);
  });

  test('rolls back a process wait when normalized ownership cannot be established', () => {
    store.transition(SESSION_ID, { kind: 'start', runId: 'run-1' }, 100);

    expect(() =>
      store.parkForProcesses(
        SESSION_ID,
        'run-1',
        1,
        ['missing-process'],
        'must not strand a wait',
        200,
      ),
    ).toThrow('Process continuation references missing process state');
    expect(store.get(SESSION_ID)).toMatchObject({
      revision: 1,
      phase: 'analyzing',
      status: 'active',
      continuationId: null,
    });
    expect(
      sqlite
        .query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM session_run_continuations`)
        .get()?.count,
    ).toBe(0);
    expect(
      sqlite
        .query<{ count: number }, []>(
          `SELECT COUNT(*) AS count FROM session_run_continuation_processes`,
        )
        .get()?.count,
    ).toBe(0);
  });
});

describe('SessionRunCoordinator', () => {
  test.each(['phase', 'cancel'] as const)(
    'interrupted recovery skips concurrent %s and recovers later sessions',
    async (kind) => {
      const sqlite = createDatabase();
      try {
        const store = new SessionRunStore(sqlite);
        sqlite.exec(
          `INSERT INTO sessions (id, title) VALUES ('second', 'Second'), ('third', 'Third')`,
        );
        for (const id of [SESSION_ID, 'second', 'third']) {
          store.transition(id, { kind: 'start', runId: id }, 100);
        }
        let advanced = false;
        const coordinator = new SessionRunCoordinator(store, async (_id, message) => {
          if (message.type !== 'run.state' || advanced) return;
          advanced = true;
          await Promise.resolve();
          new SessionRunStore(sqlite).transition(
            'second',
            kind === 'phase'
              ? {
                  kind,
                  expectedRunId: 'second',
                  expectedRevision: 1,
                  phase: 'streaming',
                }
              : { kind, expectedRunId: 'second', expectedRevision: 1 },
            200,
          );
        });
        expect(await coordinator.recoverInterruptedRuns()).toBe(2);
        expect(store.get('second')).toMatchObject({
          phase: kind === 'phase' ? 'streaming' : 'cancelled',
          revision: 2,
        });
        expect(store.get('third')?.phase).toBe('error');
      } finally {
        sqlite.close();
      }
    },
  );

  test.each(['run.state', 'agent.status', 'failed agent.status'] as const)(
    'recovery leaves replacement agents intact after awaiting %s publication',
    async (boundary) => {
      const sqlite = createDatabase();
      try {
        const store = new SessionRunStore(sqlite);
        const agentIds = ['critic-one', 'kory-manager', 'worker-one'];
        store.transition(
          SESSION_ID,
          {
            kind: 'start',
            runId: 'interrupted',
            activeAgentIds: agentIds,
          },
          100,
        );
        sqlite.exec(`INSERT INTO sessions (id, title) VALUES ('later-session', 'Later')`);
        store.transition('later-session', { kind: 'start', runId: 'later-run' }, 101);
        const visibleAgents = new Map(agentIds.map((id) => [id, 'streaming']));
        const staleStatuses: WSMessage[] = [];
        let replaced = false;
        const coordinator = new SessionRunCoordinator(store, async (sessionId, message) => {
          if (sessionId !== SESSION_ID) return;
          if (message.type === 'agent.status') {
            if (replaced) staleStatuses.push(message);
            const payload = message.payload as { agentId: string; status: string };
            visibleAgents.set(payload.agentId, payload.status);
          }
          const trigger = boundary === 'run.state' ? 'run.state' : 'agent.status';
          if (!replaced && message.type === trigger) {
            // Model a replacement admitted while publication is awaiting its
            // acknowledgement. New agent states supersede the delivered event.
            await Promise.resolve();
            new SessionRunStore(sqlite).transition(
              SESSION_ID,
              {
                kind: 'start',
                runId: 'replacement',
                activeAgentIds: agentIds,
              },
              300,
            );
            for (const id of agentIds) visibleAgents.set(id, 'thinking');
            replaced = true;
            if (boundary === 'failed agent.status') throw new Error('publication failed');
          }
        });

        expect(await coordinator.recoverInterruptedRuns()).toBe(2);
        expect(replaced).toBe(true);
        expect(staleStatuses).toEqual([]);
        expect([...visibleAgents.values()]).toEqual(['thinking', 'thinking', 'thinking']);
        expect(store.get(SESSION_ID)).toMatchObject({
          runId: 'replacement',
          revision: 3,
          status: 'active',
        });
        expect(store.get('later-session')?.phase).toBe('error');
      } finally {
        sqlite.close();
      }
    },
  );

  test('recovery compares the terminal revision even if a run id is reused', async () => {
    const sqlite = createDatabase();
    try {
      const store = new SessionRunStore(sqlite);
      store.transition(SESSION_ID, { kind: 'start', runId: 'reused-id' }, 100);
      const statuses: WSMessage[] = [];
      const coordinator = new SessionRunCoordinator(store, async (_id, message) => {
        if (message.type === 'agent.status') statuses.push(message);
        if (message.type !== 'run.state') return;
        await Promise.resolve();
        const otherOwner = new SessionRunStore(sqlite);
        const replacement = otherOwner.transition(
          SESSION_ID,
          { kind: 'start', runId: 'reused-id' },
          300,
        );
        otherOwner.transition(
          SESSION_ID,
          {
            kind: 'fail',
            expectedRunId: 'reused-id',
            expectedRevision: replacement.payload.snapshot.revision,
            reason: 'newer failure',
          },
          400,
        );
      });
      expect(await coordinator.recoverInterruptedRuns()).toBe(1);
      expect(statuses).toEqual([]);
      expect(store.get(SESSION_ID)).toMatchObject({
        revision: 4,
        phase: 'error',
        terminalReason: 'newer failure',
      });
    } finally {
      sqlite.close();
    }
  });

  test('orphan recovery skips a replaced run and continues with later orphaned waits', async () => {
    const sqlite = createDatabase();
    try {
      const store = new SessionRunStore(sqlite);
      sqlite.exec(
        `INSERT INTO sessions (id, title) VALUES ('second', 'Second'), ('third', 'Third')`,
      );
      for (const id of [SESSION_ID, 'second', 'third']) {
        store.transition(id, { kind: 'start', runId: id }, 100);
        const wait = store.parkForQuestion(id, id, 1, 'question', QUESTION, 200);
        sqlite
          .query('DELETE FROM session_run_continuations WHERE id = ?')
          .run(wait.question.questionId!);
      }
      let replaced = false;
      const coordinator = new SessionRunCoordinator(store, async (_id, message) => {
        if (message.type !== 'run.state' || replaced) return;
        replaced = true;
        await Promise.resolve();
        const otherOwner = new SessionRunStore(sqlite);
        otherOwner.terminalizeOrphanedWait(otherOwner.get('second')!, 'other recovery', 300);
        otherOwner.transition('second', { kind: 'start', runId: 'new-run' }, 400);
      });
      expect(await coordinator.recoverOrphanedWaits()).toBe(2);
      expect(store.get('second')).toMatchObject({
        runId: 'new-run',
        phase: 'analyzing',
        revision: 4,
      });
      expect(store.get('third')?.phase).toBe('error');
      expect(await coordinator.recoverOrphanedWaits()).toBe(0);
    } finally {
      sqlite.close();
    }
  });

  test('retains a failed publication and drains it after restart', async () => {
    const sqlite = createDatabase();
    const store = new SessionRunStore(sqlite);
    const failing = new SessionRunCoordinator(store, () => {
      throw new Error('renderer unavailable');
    });

    await expect(failing.start(SESSION_ID)).resolves.toMatchObject({ phase: 'analyzing' });
    expect(store.get(SESSION_ID)?.phase).toBe('analyzing');
    expect(store.listUnpublished()).toHaveLength(1);

    const published: WSMessage[] = [];
    const recovered = new SessionRunCoordinator(store, (_sessionId, message) => {
      published.push(message);
    });
    expect(await recovered.drainOutbox()).toBe(1);
    expect(published[0]?.type).toBe('run.state');
    expect(store.listUnpublished()).toHaveLength(0);
  });

  test('runtime outbox pump retries a transient publication failure', async () => {
    const sqlite = createDatabase();
    const store = new SessionRunStore(sqlite);
    let available = false;
    const published: WSMessage[] = [];
    const coordinator = new SessionRunCoordinator(store, (_sessionId, message) => {
      if (!available) throw new Error('temporary projection outage');
      published.push(message);
    });

    await coordinator.start(SESSION_ID);
    expect(store.listUnpublished()).toHaveLength(1);
    available = true;
    coordinator.startOutboxPump(5);
    await new Promise((resolve) => setTimeout(resolve, 30));
    coordinator.stopOutboxPump();

    expect(published).toHaveLength(1);
    expect(store.listUnpublished()).toHaveLength(0);
  });

  test('outbox pump ticks run through the session-run.outbox-pump lane', async () => {
    const sqlite = createDatabase();
    const store = new SessionRunStore(sqlite);
    const coordinator = new SessionRunCoordinator(store, () => undefined);
    resetLanesForTesting();
    coordinator.startOutboxPump(5);
    await new Promise((resolve) => setTimeout(resolve, 30));
    coordinator.stopOutboxPump();
    sqlite.close();

    const rec = getLaneReport().find((r) => r.name === 'session-run.outbox-pump');
    expect(rec).toBeDefined();
    expect(rec!.successes).toBeGreaterThanOrEqual(1);
    expect(rec!.state).toBe('stopped');
  });

  test('outbox pump skips ticks while a slow drain is in flight', async () => {
    const sqlite = createDatabase();
    const store = new SessionRunStore(sqlite);
    let inFlight = 0;
    let maxInFlight = 0;
    const coordinator = new SessionRunCoordinator(store, async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight--;
      // Publication keeps failing, so the retained rows keep every drain
      // doing ~40ms of serial work for the whole window.
      throw new Error('projection outage');
    });
    // Count real drain invocations: with the lane the ~5ms ticks that land
    // inside a ~40ms drain are skipped entirely, so only a handful of drains
    // run in the window; a raw setInterval would invoke drainOutbox on every
    // tick (each then early-returning on the drain guard), roughly 24.
    let drainCalls = 0;
    const originalDrain = coordinator.drainOutbox.bind(coordinator);
    coordinator.drainOutbox = async () => {
      drainCalls++;
      return originalDrain();
    };

    const started = await coordinator.start(SESSION_ID);
    // A second retained row so each drain has real serial work to attempt.
    await coordinator.phase(SESSION_ID, started.runId!, started.revision, 'thinking');
    expect(store.listUnpublished().length).toBeGreaterThanOrEqual(2);

    resetLanesForTesting();
    coordinator.startOutboxPump(5);
    await new Promise((resolve) => setTimeout(resolve, 120));
    coordinator.stopOutboxPump();
    sqlite.close();

    expect(maxInFlight).toBe(1);
    expect(drainCalls).toBeGreaterThanOrEqual(1);
    expect(drainCalls).toBeLessThanOrEqual(8);
    const rec = getLaneReport().find((r) => r.name === 'session-run.outbox-pump');
    expect(rec).toBeDefined();
    expect(rec!.successes).toBeGreaterThanOrEqual(1);
    expect(rec!.totalFailures).toBe(0);
  });

  test('terminalizes active provider work after backend restart', async () => {
    const sqlite = createDatabase();
    const store = new SessionRunStore(sqlite);
    const coordinator = new SessionRunCoordinator(store, () => undefined);
    await coordinator.start(SESSION_ID);

    const restarted = new SessionRunCoordinator(store, () => undefined);
    expect(await restarted.recoverInterruptedRuns()).toBe(1);
    expect(store.get(SESSION_ID)).toMatchObject({
      phase: 'error',
      status: 'terminal',
      terminalReason: 'backend_restarted_during_active_run',
    });
  });

  test('closes every durably active worker card after backend restart', async () => {
    const sqlite = createDatabase();
    const store = new SessionRunStore(sqlite);
    store.transition(SESSION_ID, {
      kind: 'start',
      runId: 'run-with-workers',
      activeAgentIds: ['kory-manager', 'worker-one', 'critic-one'],
    });
    const published: WSMessage[] = [];
    const restarted = new SessionRunCoordinator(store, (_sessionId, message) => {
      published.push(message);
    });

    expect(await restarted.recoverInterruptedRuns()).toBe(1);
    expect(published).toEqual([
      expect.objectContaining({
        type: 'run.state',
        payload: expect.objectContaining({
          snapshot: expect.objectContaining({ phase: 'error', status: 'terminal' }),
        }),
      }),
      expect.objectContaining({
        type: 'agent.status',
        payload: {
          agentId: 'critic-one',
          status: 'error',
          detail: 'Interrupted by backend restart',
        },
      }),
      expect.objectContaining({
        type: 'agent.status',
        payload: {
          agentId: 'kory-manager',
          status: 'error',
          detail: 'Interrupted by backend restart',
        },
      }),
      expect.objectContaining({
        type: 'agent.status',
        payload: {
          agentId: 'worker-one',
          status: 'error',
          detail: 'Interrupted by backend restart',
        },
      }),
      expect.objectContaining({
        type: 'run.settled',
        payload: {
          runId: 'run-with-workers',
          outcome: 'interrupted',
          settledAt: expect.any(Number),
        },
      }),
    ]);
    sqlite.close();
  });

  test('retains a durable user wait across restart and can cancel without an in-memory lease', async () => {
    const sqlite = createDatabase();
    const store = new SessionRunStore(sqlite);
    const coordinator = new SessionRunCoordinator(store, () => undefined);
    const started = await coordinator.start(SESSION_ID);
    await coordinator.waitForQuestion(SESSION_ID, started.runId!, started.revision, QUESTION);

    const restarted = new SessionRunCoordinator(new SessionRunStore(sqlite), () => undefined);
    expect(await restarted.recoverInterruptedRuns()).toBe(0);
    expect(restarted.get(SESSION_ID)).toMatchObject({
      phase: 'waiting_user',
      status: 'waiting',
    });

    await restarted.cancelCurrent(SESSION_ID);
    expect(restarted.get(SESSION_ID)).toMatchObject({
      phase: 'cancelled',
      status: 'terminal',
    });
  });

  test('terminalizes a waiting run whose continuation was lost across restart', async () => {
    const sqlite = createDatabase();
    const store = new SessionRunStore(sqlite);
    const coordinator = new SessionRunCoordinator(store, () => undefined);
    const started = await coordinator.start(SESSION_ID);
    const waiting = await coordinator.waitForQuestion(
      SESSION_ID,
      started.runId!,
      started.revision,
      QUESTION,
    );
    sqlite
      .query('DELETE FROM session_run_continuations WHERE id = ?')
      .run(waiting.question.questionId!);

    const restarted = new SessionRunCoordinator(new SessionRunStore(sqlite), () => undefined);
    expect(await restarted.recoverOrphanedWaits()).toBe(1);
    expect(restarted.get(SESSION_ID)).toMatchObject({
      revision: 3,
      phase: 'error',
      status: 'terminal',
      terminalReason: 'orphaned_waiting_user',
      continuationId: null,
    });
    sqlite.close();
  });
});
