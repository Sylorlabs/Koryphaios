import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { MIGRATIONS, MigrationRunner } from './migrations';
import { SessionRunStore } from '../runs/session-run-store';
import { deriveSessionTurnCommandIdentity } from '../runs/session-turn-identity';

test('0072 retains 0071 command options, prior queue projections and native evidence; distinguishes peer source', async () => {
  const db = new Database(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=ON');
    const runner = new MigrationRunner(db);
    const oldMigrations = MIGRATIONS.filter((m) => m.version !== '0072');
    for (const migration of oldMigrations) await runner.applyMigration(migration);
    db.exec("INSERT INTO sessions(id,title,created_at,updated_at) VALUES ('s','fixture',1,1)");
    const insert = db.prepare(`INSERT INTO session_turn_commands(
      command_key,session_id,source,source_command_id,input_hash,user_message_id,response_message_id,
      run_id,status,terminal_reason,created_at,updated_at,finished_at,preferred_model,resume_options
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const resume = JSON.stringify({
      accountId: 'account-a',
      reasoningLevel: 'high',
      contextWindow: 64000,
      modelParameters: { seed: 9 },
    });
    const user = deriveSessionTurnCommandIdentity({
      sessionId: 's',
      source: 'user',
      sourceCommandId: 'ordinary-user',
    });
    const legacyPeer = deriveSessionTurnCommandIdentity({
      sessionId: 's',
      source: 'user',
      sourceCommandId: 'agent-chat-legacy-peer',
    });
    for (const [i, identity, model] of [
      [1, user, 'codex:real-picker'],
      [2, legacyPeer, 'anthropic:legacy-wrong'],
    ] as const) {
      insert.run(
        identity.commandKey,
        's',
        identity.source,
        identity.sourceCommandId,
        'a'.repeat(64),
        identity.userMessageId,
        identity.responseMessageId,
        `run-${i}`,
        'completed',
        'finished',
        i,
        i,
        i,
        model,
        resume,
      );
    }
    db.exec(
      `INSERT INTO messages(id,session_id,role,content,created_at) VALUES ('legacy-message','s','user','Peer envelope',1);`,
    );
    const payload = JSON.stringify({
      source: 'user',
      action: 'steer',
      sourceCommandId: 'agent-chat-legacy-peer',
    });
    db.prepare(
      `INSERT INTO agent_steering_commands(id,session_id,agent_id,content,status,position,created_at,updated_at,delivery,payload,priority,native_pending)
      VALUES ('q','s','kory-manager','Peer envelope','completed',0,1,1,'delivered',?,1,0)`,
    ).run(payload);
    db.exec(
      "INSERT INTO agent_queue_projections(message_id,command_id) VALUES ('legacy-message','q')",
    );
    const beforeQueue = db.query('SELECT * FROM agent_steering_commands').all();
    const beforeProjection = db.query('SELECT * FROM agent_queue_projections').all();
    const beforeRows = db.query('SELECT * FROM session_turn_commands ORDER BY command_key').all();
    const migration = MIGRATIONS.find((m) => m.version === '0072')!;
    expect(await runner.applyMigration(migration)).toBe(true);
    expect(db.query('SELECT * FROM session_turn_commands ORDER BY command_key').all()).toEqual(
      beforeRows,
    );
    expect(db.query('SELECT * FROM agent_steering_commands').all()).toEqual(beforeQueue);
    expect(db.query('SELECT * FROM agent_queue_projections').all()).toEqual(beforeProjection);
    expect(new SessionRunStore(db).latestUserPreferredModel('s')).toBe('codex:real-picker');
    const peer = deriveSessionTurnCommandIdentity({
      sessionId: 's',
      source: 'agent',
      sourceCommandId: 'new-peer',
    });
    db.prepare(
      `INSERT INTO session_turn_commands(command_key,session_id,source,source_command_id,input_hash,user_message_id,response_message_id,run_id,status,created_at,updated_at,preferred_model,resume_options)
      VALUES (?,?,?,?,?,?,?,?,'active',3,3,NULL,?)`,
    ).run(
      peer.commandKey,
      's',
      'agent',
      'new-peer',
      'b'.repeat(64),
      peer.userMessageId,
      peer.responseMessageId,
      'peer-run',
      resume,
    );
    expect(new SessionRunStore(db).getSessionTurnCommand(peer.commandKey)?.source).toBe('agent');
    expect(await new MigrationRunner(db).migrate()).toBe(0);
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    db.close();
  }
});
