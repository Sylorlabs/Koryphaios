// Run only in the isolated child spawned by steering-restart.test.ts.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { getDb, initDb } from '../../db';
import { MIGRATIONS, MigrationRunner } from '../../db/migrations';
import { migrateLegacySteering } from '../../db/legacy-steering';
import { SessionRunCoordinator } from '../../runs/session-run-coordinator';
import {
  canonicalSessionTurnInputHash,
  deriveSessionTurnCommandIdentity,
  SessionRunStore,
} from '../../runs/session-run-store';
import { agentSteeringStore as queue } from '../agent-steering-store';
import { MessageStore } from '../message-store';

const root = process.env.KORY_STEERING_FIXTURE!;
assert(
  root && root === process.env.HOME && process.env.DATABASE_URL === join(root, 'db', 'test.db'),
);
const sqlite = getDb();
const runs = new SessionRunStore(sqlite);
const messages = new MessageStore();
const manager = 'kory-manager';
const attachment = {
  type: 'image' as const,
  name: 'evidence.png',
  data: 'aGVsbG8=',
  mimeType: 'image/png',
};
const settings = {
  preferredModel: 'simulated/one',
  accountId: 'slot',
  reasoningLevel: 'high',
  speedTier: 'priority',
  fastMode: true,
  contextWindow: 65536,
  interactionMode: 'plan',
  fusion: { enabled: true },
  modelParameters: { temperature: 0.1 },
  imageInputMode: 'reject',
  attachments: [attachment],
  action: 'queue',
};
const key = (sessionId: string, sourceCommandId = 'B') => ({
  sessionId,
  sourceCommandId,
  source: 'user' as const,
});
const input = (sessionId: string, sourceCommandId = 'B') => ({
  ...key(sessionId, sourceCommandId),
  inputHash: canonicalSessionTurnInputHash({ ...settings, sourceCommandId }),
});
const id = (session: string, label = 'B') => `usrsteer_${session}_${label}`;
function session(sessionId: string) {
  sqlite
    .query('INSERT INTO sessions(id,title,created_at,updated_at) VALUES(?,?,1,1)')
    .run(sessionId, sessionId);
}
async function save(sessionId: string, label = 'B') {
  await queue.enqueue({
    sessionId,
    id: id(sessionId, label),
    agentId: manager,
    content: label,
    inputHash: input(sessionId, label).inputHash,
    payload: JSON.stringify({ ...key(sessionId, label), ...settings }),
  });
}
async function claim(sessionId: string, label = 'B') {
  assert.equal((await queue.claimNext(sessionId, manager))?.id, id(sessionId, label));
}
function finish(sessionId: string) {
  const { commandKey, runId } = runs.getSessionTurnCommand(
    deriveSessionTurnCommandIdentity(key(sessionId)).commandKey,
  )!;
  runs.finishSessionTurnCommand({
    commandKey,
    expectedRunId: runId,
    expectedRevision: runs.get(sessionId)!.revision,
    status: 'completed',
    terminalReason: 'completed',
  });
}
async function legacy() {
  const sessionId = 'legacy';
  session(sessionId);
  const add = (messageId: string, role: 'user' | 'assistant') =>
    messages.add(sessionId, {
      sessionId,
      id: messageId,
      role,
      content: 'identical',
      createdAt: Date.now(),
      ...(role === 'user' ? { attachments: [attachment] } : {}),
    });
  const completed = runs.beginSessionTurnCommand(input(sessionId)).command;
  await add(completed.userMessageId, 'user');
  await add(completed.responseMessageId, 'assistant');
  finish(sessionId);
  const parked = deriveSessionTurnCommandIdentity(key(sessionId, 'C'));
  await add(parked.userMessageId, 'user');
  await add('descendant', 'assistant');
  await add(deriveSessionTurnCommandIdentity(key(sessionId, 'D')).userMessageId, 'user');
  for (const label of ['B', 'C', 'D', 'missing']) {
    sqlite
      .query(
        `INSERT INTO agent_steering_commands
      (id,session_id,agent_id,content,status,position,created_at,updated_at)
      VALUES(?,?,?,'identical','queued',1,1,1)`,
      )
      .run(id(sessionId, label), sessionId, manager);
  }
}

async function seed() {
  const runner = new MigrationRunner(sqlite);
  for (const migration of MIGRATIONS) {
    if (migration.version === '0068') {
      // The current run store writes resume_options. Lend it the column only
      // while seeding, then restore the real pre-upgrade schema before SIGKILL.
      sqlite.exec(MIGRATIONS.find((m) => m.version === '0071')!.up);
      await legacy();
    }
    if (migration.version === '0070') break;
    await runner.applyMigration(migration);
  }
  for (const name of [
    'saved',
    'paused',
    'claimed',
    'admitted',
    'running',
    'settled',
    'native',
    'accepted',
    'delivered',
    'archived',
  ]) {
    session(name);
    await save(name);
    if (name === 'archived') {
      sqlite.query('UPDATE sessions SET archived_at=1 WHERE id=?').run(name);
      continue;
    }
    if (name === 'paused' || name === 'saved') {
      await save(name, 'C');
      if (name === 'paused') {
        runs.beginSessionTurnCommand(input(name, 'A'));
        queue.setPaused(name, manager, true);
      }
      continue;
    }
    await claim(name);
    if (name === 'claimed') continue;
    if (['native', 'accepted', 'delivered'].includes(name)) {
      const { command } = runs.beginSessionTurnCommand(input(name, 'A'));
      assert(queue.beginNative(id(name)));
      if (name !== 'native') queue.accepted(id(name));
      if (name === 'delivered')
        assert(queue.delivery(id(name), 'delivered', command.responseMessageId));
      continue;
    }
    const { command } = runs.beginSessionTurnCommand(input(name));
    if (name === 'admitted') continue;
    await messages.addIdempotent(name, {
      id: command.userMessageId,
      sessionId: name,
      role: 'user',
      content: 'B',
      attachments: [attachment],
      createdAt: Date.now(),
    });
    await queue.updateStatus(id(name), 'running');
    if (name === 'settled') finish(name);
  }
  // A direct, unpaused turn unrelated to queue delivery retains the user's
  // configured restart policy.
  session('direct');
  runs.beginSessionTurnCommand(input('direct', 'A'));
  session('orphan');
  await queue.enqueue({
    sessionId: 'orphan',
    id: 'worker-row',
    agentId: 'worker-a',
    content: 'worker',
    inputHash: 'old',
    payload: '{}',
  });
  await queue.enqueue({
    sessionId: 'orphan',
    id: 'hoststeer_orphan_batch',
    agentId: manager,
    content: 'internal',
  });
  await queue.enqueue({
    sessionId: 'orphan',
    id: id('orphan'),
    agentId: manager,
    content: 'broken',
    inputHash: 'old',
    payload: '{',
  });
  await queue.enqueue({
    sessionId: 'orphan',
    id: id('orphan', 'wrong'),
    agentId: manager,
    content: 'wrong target',
    inputHash: 'old',
    payload: JSON.stringify({ ...key('other', 'wrong'), ...settings }),
  });
  await queue.enqueue({
    sessionId: 'orphan',
    id: id('other', 'crossed'),
    agentId: manager,
    content: 'misbound ID',
    inputHash: 'old',
    payload: JSON.stringify({ ...key('other', 'crossed'), ...settings }),
  });
  sqlite.exec(MIGRATIONS.find((m) => m.version === '0071')!.down!);
  // Kill with both an uncommitted save and an in-progress migration. On
  // reopening, SQLite must restore the old lineage and apply 0070 exactly once.
  sqlite.exec('BEGIN IMMEDIATE');
  sqlite.exec(MIGRATIONS.find((m) => m.version === '0070')!.up);
  migrateLegacySteering(sqlite);
  sqlite.exec(
    "INSERT INTO agent_steering_commands (id,session_id,agent_id,content,status,position,created_at,updated_at) VALUES ('partial','saved','kory-manager','partial','queued',3,1,1)",
  );
}

async function restart() {
  await initDb();
  assert.deepEqual(sqlite.query("SELECT DISTINCT resume_options FROM session_turn_commands").all(), [{resume_options:null}]);
  const coordinator = new SessionRunCoordinator(runs, () => undefined);
  await coordinator.recoverInterruptedRuns({ resumeInterruptedRuns: true });
  await queue.resetInterruptedClaims();
  assert.deepEqual((await queue.listSessionIdsWithActive()).sort(), ['claimed', 'saved']);
  assert.equal(await queue.getById('partial'), null);
  for (const name of ['saved', 'claimed', 'admitted', 'running', 'native', 'accepted', 'paused']) {
    assert.deepEqual(JSON.parse(queue.payload(id(name))!), { ...key(name), ...settings });
  }
  for (const name of ['admitted', 'running', 'native', 'accepted']) {
    assert.equal((await queue.getById(id(name)))?.status, 'uncertain');
    assert.equal(await queue.claimNext(name, manager), null);
  }
  assert.equal((await queue.getById(id('settled')))?.status, 'completed');
  assert.equal((await queue.getById(id('delivered')))?.delivery, 'delivered');
  assert.equal((await queue.getById('worker-row'))?.error, 'worker_thread_unavailable');
  assert.equal(await queue.claimNext('orphan', 'worker-a'), null);
  assert.equal((await queue.getById('hoststeer_orphan_batch'))?.status, 'cancelled');
  assert.equal((await queue.getById(id('orphan')))?.error, 'legacy_input_incomplete');
  assert.equal((await queue.getById(id('orphan', 'wrong')))?.error, 'legacy_input_incomplete');
  assert.equal((await queue.getById(id('other', 'crossed')))?.error, 'legacy_input_incomplete');
  assert.equal((await queue.getById(id('legacy', 'missing')))?.error, 'legacy_input_incomplete');
  assert.equal((await queue.getById(id('legacy')))?.status, 'completed');
  const { userMessageId, responseMessageId } = deriveSessionTurnCommandIdentity(key('legacy'));
  assert.deepEqual(
    (await messages.getContextMessages('legacy')).map((m) => m.id),
    [userMessageId, responseMessageId, 'descendant'],
  );
  const parkedId = deriveSessionTurnCommandIdentity(key('legacy', 'C')).userMessageId;
  assert.deepEqual((await messages.getById('legacy', parkedId))?.attachments, [attachment]);
  assert.deepEqual(await messages.getContextMessagesAtBoundary('legacy', parkedId), []);
  await assert.rejects(messages.setActiveBoundary('legacy', parkedId), /queued input/);
  assert.equal(queue.state('paused', manager).paused, true);
  assert.equal(await queue.claimNext('paused', manager), null);
  const pending = coordinator.listPendingRunResumes().map((r) => r.sessionId);
  assert.deepEqual(pending, ['direct']);
  assert.deepEqual(sqlite.query('PRAGMA integrity_check').get(), { integrity_check: 'ok' });
  assert.equal(await queue.resetInterruptedClaims(), 0);
}

async function verify() {
  for (const name of ['saved', 'claimed', 'paused']) {
    if (name === 'paused') queue.setPaused(name, manager, false);
    for (const label of name === 'claimed' ? ['B'] : ['B', 'C']) {
      await claim(name, label);
      assert.equal(runs.beginSessionTurnCommand(input(name, label)).disposition, 'started');
      const second = runs.beginSessionTurnCommand(input(name, label));
      assert.equal(second.disposition, 'existing');
      runs.finishSessionTurnCommand({
        commandKey: second.command.commandKey,
        expectedRunId: second.command.runId,
        expectedRevision: runs.get(name)!.revision,
        status: 'completed',
        terminalReason: 'completed',
      });
      await queue.updateStatus(id(name, label), 'completed');
    }
    assert.equal(await queue.claimNext(name, manager), null);
  }
  for (const name of ['admitted', 'running', 'settled']) {
    assert.equal(runs.beginSessionTurnCommand(input(name)).disposition, 'existing');
  }
  assert.throws(() => queue.retry('orphan', 'worker-a', 'worker-row'));
  assert.throws(() => queue.retry('orphan', manager, id('orphan')));
  assert.throws(() => queue.retry('admitted', manager, id('admitted')));
  const dismissed = deriveSessionTurnCommandIdentity(key('legacy', 'D'));
  queue.dismiss('legacy', manager, id('legacy', 'D'), queue.state('legacy', manager).revision);
  assert.deepEqual((await messages.getById('legacy', dismissed.userMessageId))?.attachments, [
    attachment,
  ]);
  assert.equal((await messages.getContextMessages('legacy')).at(-1)?.id, 'descendant');
  const parked = deriveSessionTurnCommandIdentity(key('legacy', 'C'));
  queue.retry('legacy', manager, id('legacy', 'C'), queue.state('legacy', manager).revision);
  await claim('legacy', 'C');
  runs.beginSessionTurnCommand(input('legacy', 'C'));
  assert.equal(
    await messages.addIdempotent('legacy', {
      id: parked.userMessageId,
      sessionId: 'legacy',
      role: 'user',
      content: 'identical',
      attachments: [attachment],
      createdAt: Date.now(),
    }),
    'existing',
  );
  const context = await messages.getContextMessages('legacy');
  assert.deepEqual(
    context.slice(-2).map((m) => m.id),
    ['descendant', parked.userMessageId],
  );
  assert.deepEqual(context.at(-1)?.attachments, [attachment]);
  assert.equal(context.filter((m) => m.id === parked.userMessageId).length, 1);
  assert(!context.some((m) => m.id === dismissed.userMessageId));

  sqlite.query('DELETE FROM sessions WHERE id=?').run('orphan');
  assert.equal(await queue.getById('worker-row'), null);
  assert.deepEqual(queue.state('orphan', manager), { paused: false, revision: 0 });
  // The ledger alone must not conceal a broken queue revision trigger.
  sqlite.exec('DROP TRIGGER steering_update');
  await assert.rejects(new MigrationRunner(sqlite).migrate(), /missing steering_update trigger/);
}

if (process.argv[2] === 'seed') await seed();
else {
  await restart();
  if (process.argv[2] === 'verify') {
    await verify();
    process.exit(0);
  }
}
process.send!('ready');
await Bun.sleep(60_000);
