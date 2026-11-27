import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inArray } from 'drizzle-orm';

const isolatedDbDir = !process.env.DATABASE_URL
  ? mkdtempSync(join(tmpdir(), 'kory-cli-cost-db-'))
  : null;
if (isolatedDbDir) {
  process.env.DATABASE_URL = join(isolatedDbDir, 'test.db');
}

const { db, initDb, messages, sessions } = await import('../db');
const { MessageStore } = await import('../stores/message-store');
const { discoverCliChats, importCliChats } = await import('./cli-chat-porting');

const createdSessionIds: string[] = [];
const tempDirs: string[] = [];

beforeAll(async () => {
  await initDb();
});

afterEach(async () => {
  if (createdSessionIds.length > 0) {
    const ids = [...createdSessionIds];
    createdSessionIds.length = 0;
    await db.delete(messages).where(inArray(messages.sessionId, ids));
    await db.delete(sessions).where(inArray(sessions.id, ids));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  if (isolatedDbDir) {
    rmSync(isolatedDbDir, { recursive: true, force: true });
  }
});

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kory-cli-cost-test-'));
  tempDirs.push(dir);
  return dir;
}

function allChats(homeDir: string) {
  return discoverCliChats({ homeDir, env: {} }).projects.flatMap((g) => g.chats);
}

/**
 * A Devin sessions.db whose chat_message payloads exceed the 32 KiB discovery
 * head window. Deep markers live past the window, so any scanner that reads
 * whole blobs — instead of substr() heads and link columns — leaks them into
 * title/preview/sample fields and fails the assertions below.
 */
function makeDevinHome(): { homeDir: string; project: string } {
  const homeDir = makeTempHome();
  const project = join(homeDir, 'workspace', 'devinbig');
  mkdirSync(project, { recursive: true });
  const devinDir = join(homeDir, '.local', 'share', 'devin', 'cli');
  mkdirSync(devinDir, { recursive: true });
  const dbPath = join(devinDir, 'sessions.db');
  const db = new Database(dbPath);
  db.run(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT, model TEXT,
      created_at INTEGER, last_activity_at INTEGER, title TEXT, main_chain_id INTEGER,
      hidden INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT,
      node_id INTEGER, parent_node_id INTEGER, chat_message TEXT, created_at INTEGER);
  `);
  const base = 1760300000;
  const pad64k = 'p'.repeat(64 * 1024);
  const pad48k = 'q'.repeat(48 * 1024);
  const huge = 'x'.repeat(2 * 1024 * 1024);
  const nodes: Array<[number, number | null, Record<string, unknown>]> = [
    [0, null, { message_id: 'sys', role: 'system', content: 'You are Devin' }],
    [
      1,
      0,
      {
        message_id: 'u1',
        role: 'user',
        content: 'Fix the flaky spec',
        metadata: { is_user_input: true, created_at: base + 1 },
      },
    ],
    // `content` sits 64 KiB into the blob — past the discovery head window.
    [2, 1, { message_id: 'a1', role: 'assistant', pad: pad64k, content: 'DEEP_ASSISTANT_TEXT' }],
    // `role` itself is past the head window; only the import lane may see it.
    [
      3,
      2,
      {
        message_id: 'u2',
        pad: pad48k,
        role: 'user',
        content: 'DEEP_USER_MARKER',
        metadata: { is_user_input: true, created_at: base + 3 },
      },
    ],
    // A multi-MiB row: discovery reads its head, import reads it whole.
    [
      4,
      3,
      {
        message_id: 'u3',
        role: 'user',
        content: huge,
        metadata: { is_user_input: true, created_at: base + 4 },
      },
    ],
    // A sub-agent tree: never part of the advertised main-conversation count.
    [5, null, { message_id: 'sk-sys', role: 'system', content: 'You are the Sidekick' }],
    [
      6,
      5,
      {
        message_id: 'sk-u',
        role: 'user',
        content: 'Delegated task',
        metadata: { is_user_input: true, created_at: base + 6 },
      },
    ],
  ];
  const insert = db.query(
    `INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at)
     VALUES ('dv-big', ?, ?, ?, ?)`,
  );
  for (const [nodeId, parent, msg] of nodes) {
    insert.run(nodeId, parent, JSON.stringify(msg), base + nodeId);
  }
  db.query(
    `INSERT INTO sessions (id, working_directory, model, created_at, last_activity_at, title, main_chain_id)
     VALUES ('dv-big', ?, 'swe', ?, ?, 'Devin big session', 4)`,
  ).run(project, base, base + 6);
  // A session with no message nodes is still listed by title.
  db.query(
    `INSERT INTO sessions (id, working_directory, model, created_at, last_activity_at, title)
     VALUES ('dv-empty', ?, 'swe', ?, ?, 'Titled but empty')`,
  ).run(project, base + 100, base + 100);
  db.close();
  return { homeDir, project };
}

describe('CLI chat discovery stays metadata-first', () => {
  it('lists Devin chats without reading chat_message payloads past a head window', async () => {
    const { homeDir } = makeDevinHome();

    const chat = allChats(homeDir).find((c) => c.id === 'devin:dv-big');
    expect(chat).toBeDefined();
    // The main tree (nodes 0–4, rooted via main_chain_id) folds the way import
    // folds it: the system node drops, u1 and u3 open user turns, a1 opens one
    // assistant run — 3 persisted turns. The Sidekick tree is not counted, and
    // u2, whose role sits past the head window, is not counted either: a head
    // window counts under rather than over.
    expect(chat!.messageCount).toBe(3);
    expect(chat!.title).toBe('Devin big session');
    expect(chat!.preview).toContain('Fix the flaky spec');
    expect(chat!.sampleMessages[0]?.content).toContain('Fix the flaky spec');

    // Everything a full-blob read would have surfaced stays out of discovery.
    const serialized = JSON.stringify(chat);
    expect(serialized).not.toContain('DEEP_ASSISTANT_TEXT');
    expect(serialized).not.toContain('DEEP_USER_MARKER');
    expect(serialized).not.toContain('p'.repeat(100));
    expect(serialized).not.toContain('Delegated task');

    // The title-only session survives with a minimal count.
    const empty = allChats(homeDir).find((c) => c.id === 'devin:dv-empty');
    expect(empty?.title).toBe('Titled but empty');
    expect(empty?.messageCount).toBe(1);

    // The import lane still reads every blob whole.
    const result = await importCliChats({ chatIds: ['devin:dv-big'] }, { homeDir, env: {} });
    for (const s of result.sessions) createdSessionIds.push(s.id);
    expect(result.importedCount).toBe(1);
    const stored = await new MessageStore().getAll(result.items[0].sessionId);
    // The Sidekick run arrives nested as one synthesized subagent row.
    expect(stored.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'user', 'assistant']);
    expect(stored[0].content).toBe('Fix the flaky spec');
    expect(stored[1].content).toBe('DEEP_ASSISTANT_TEXT');
    expect(stored[2].content).toBe('DEEP_USER_MARKER');
    expect(stored[3].content).toContain('x'.repeat(1000));
    expect(JSON.stringify(stored[4])).toContain('Delegated task');
  });

  it('counts OpenCode turns in one ordered scan, not per-session queries', () => {
    const homeDir = makeTempHome();
    const project = join(homeDir, 'workspace', 'oc');
    mkdirSync(project, { recursive: true });
    const ocDir = join(homeDir, '.local', 'share', 'opencode');
    mkdirSync(ocDir, { recursive: true });
    const db = new Database(join(ocDir, 'opencode.db'));
    db.run(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, parent_id TEXT,
        time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
      CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT, message_id TEXT, time_created INTEGER, data TEXT);
    `);
    db.query(
      `INSERT INTO session (id, directory, title, parent_id, time_created, time_updated)
       VALUES ('s1', ?, 'oc chat', NULL, 1760400000, 1760400100)`,
    ).run(project);
    // Six message rows fold into four persisted turns: each run of assistant
    // steps merges into one turn and the mid-run user message opens a new one.
    // A raw COUNT(*) would advertise 6. Step parts carry no text, so discovery
    // samples only the three text-bearing rows — the count must come from the
    // role scan, not the sample list.
    const msgInsert = db.query(
      `INSERT INTO message (id, session_id, time_created, data) VALUES (?, 's1', ?, ?)`,
    );
    const partInsert = db.query(
      `INSERT INTO part (id, message_id, time_created, data) VALUES (?, ?, ?, ?)`,
    );
    let t = 1760400000;
    const msg = (id: string, role: string, parts: unknown[]) => {
      t += 1;
      msgInsert.run(
        id,
        t,
        JSON.stringify({ role, modelID: role === 'assistant' ? 'glm' : undefined }),
      );
      for (const data of parts) {
        t += 1;
        partInsert.run(`${id}-p${t}`, id, t, JSON.stringify(data));
      }
    };
    msg('m1', 'user', [{ type: 'text', text: 'help me debug' }]);
    msg('m2', 'assistant', [{ type: 'step-start' }, { type: 'step-finish' }]);
    msg('m3', 'assistant', [{ type: 'step-start' }, { type: 'step-finish' }]);
    msg('m4', 'user', [{ type: 'text', text: 'one more thing' }]);
    msg('m5', 'assistant', [{ type: 'step-start' }, { type: 'step-finish' }]);
    msg('m6', 'assistant', [{ type: 'text', text: 'all done' }]);
    db.close();

    const chat = allChats(homeDir).find((c) => c.id === 'opencodezen:s1');
    expect(chat).toBeDefined();
    // user, merged assistant run, user, merged assistant run.
    expect(chat!.messageCount).toBe(4);
    expect(chat!.sampleMessages.map((m) => m.role)).toEqual(['user', 'user', 'assistant']);
  });

  it('lists a >32 MiB generic .json transcript from head metadata only, and still imports it whole', async () => {
    const homeDir = makeTempHome();
    const project = join(homeDir, 'workspace', 'bigjson');
    mkdirSync(project, { recursive: true });
    const cursorSessions = join(homeDir, '.cursor', 'sessions');
    mkdirSync(cursorSessions, { recursive: true });
    writeFileSync(
      join(cursorSessions, 'cursor-big.json'),
      JSON.stringify({
        id: 'cursor-big',
        cwd: project,
        title: 'Huge cursor chat',
        createdAt: 1760500000000,
        updatedAt: 1760500060000,
        messages: [
          { role: 'user', content: 'first prompt', createdAt: 1760500000000 },
          { role: 'assistant', content: 'y'.repeat(33 * 1024 * 1024), createdAt: 1760500030000 },
        ],
      }),
    );

    const chat = allChats(homeDir).find((c) => c.id === 'cursor:cursor-big');
    expect(chat).toBeDefined();
    expect(chat!.title).toBe('Huge cursor chat');
    expect(chat!.messageCount).toBe(2);
    expect(chat!.preview).toContain('first prompt');
    expect(chat!.sampleMessages[0]?.content).toBe('first prompt');

    const result = await importCliChats({ chatIds: ['cursor:cursor-big'] }, { homeDir, env: {} });
    for (const s of result.sessions) createdSessionIds.push(s.id);
    expect(result.importedCount).toBe(1);
    const stored = await new MessageStore().getAll(result.items[0].sessionId);
    expect(stored.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(stored[0].content).toBe('first prompt');
    expect(stored[1].content).toContain('y'.repeat(1000));
  });
});
