import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DevinLiveTail } from '../devin-live-tail';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS message_nodes (
  row_id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  node_id INTEGER NOT NULL,
  parent_node_id INTEGER,
  chat_message TEXT NOT NULL,
  created_at INTEGER,
  metadata TEXT
);
CREATE TABLE IF NOT EXISTS tool_call_state (
  session_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  tool_call_json TEXT,
  tool_call_update_json TEXT,
  source_node_ids TEXT
);`;

let home: string | null = null;
const tails = new Set<DevinLiveTail>();
const writers = new Set<Database>();

function makeTail(directory: string): DevinLiveTail {
  const tail = new DevinLiveTail(directory);
  tails.add(tail);
  return tail;
}

function finishTail(tail: DevinLiveTail): ReturnType<DevinLiveTail['drainFinal']> {
  const events = tail.drainFinal();
  tails.delete(tail);
  return events;
}

function closeWriter(db: Database): void {
  db.close();
  writers.delete(db);
}

function makeHome(): string {
  home = mkdtempSync(join(tmpdir(), 'devin-tail-test-'));
  return home;
}

function openDb(mode: 'create' | 'append' = 'create'): Database {
  if (!home) makeHome();
  const dir = join(home!, '.local', 'share', 'devin', 'cli');
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'sessions.db'));
  writers.add(db);
  db.exec('PRAGMA journal_mode=WAL');
  if (mode === 'create') db.exec(SCHEMA);
  return db;
}

function insertNode(db: Database, chat: object): void {
  db.query(
    'INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at, metadata) VALUES (?,?,?,?,?,?)',
  ).run('sess', 1, null, JSON.stringify(chat), Date.now(), null);
}

function insertTool(db: Database, call: object, update?: object): void {
  db.query(
    'INSERT INTO tool_call_state (session_id, tool_call_id, tool_call_json, tool_call_update_json, source_node_ids) VALUES (?,?,?,?,?)',
  ).run(
    'sess',
    (call as { toolCallId: string }).toolCallId,
    JSON.stringify(call),
    update ? JSON.stringify(update) : null,
    '[]',
  );
}

function updateTool(db: Database, toolCallId: string, update: object): void {
  db.query('UPDATE tool_call_state SET tool_call_update_json = ? WHERE tool_call_id = ?').run(
    JSON.stringify(update),
    toolCallId,
  );
}

afterEach(() => {
  // The fixture owns the writers and tail readers. Complete their real SQLite
  // lifecycles before removing the temporary directory, including on failure.
  try {
    for (const writer of writers) closeWriter(writer);
  } finally {
    try {
      for (const tail of tails) finishTail(tail);
    } finally {
      const directory = home;
      home = null;
      if (directory) {
        rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        expect(existsSync(directory)).toBe(false);
      }
    }
  }
});

describe('DevinLiveTail', () => {
  test('survives a missing sessions.db and picks it up once created', () => {
    const tail = makeTail(makeHome());
    tail.snapshot();
    expect(tail.drain()).toEqual([]);

    const db = openDb();
    insertNode(db, { role: 'assistant', content: 'hello live' });
    closeWriter(db);
    const events = tail.drain();
    expect(events).toEqual([{ type: 'content_delta', content: 'hello live' }]);
    expect(tail.emittedAnyContent).toBe(true);
  });

  test('emits thinking, content and completed tool calls for new rows only', () => {
    const db = openDb();
    insertNode(db, { role: 'system', content: 'old prefix' });
    const tail = makeTail(home!);
    tail.snapshot();

    insertNode(db, {
      role: 'assistant',
      content: 'working on it',
      thinking: { thinking: 'plan first' },
    });
    insertNode(db, { role: 'user', content: 'not streamed' });
    insertTool(
      db,
      {
        toolCallId: 'call_1',
        title: 'Calling kory__write_file from kory',
        rawInput: { path: '/w/a.txt', content: 'x' },
        _meta: { 'cognition.ai/inferenceToolName': 'mcp_call_tool' },
      },
      {
        toolCallId: 'call_1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'wrote a.txt' } }],
      },
    );
    closeWriter(db);

    const events = tail.drain();
    expect(events).toEqual([
      { type: 'thinking_delta', thinking: 'plan first', timeUnknown: true },
      { type: 'thinking_stop', timeUnknown: true },
      { type: 'content_delta', content: 'working on it' },
      // The call row starts before its result updates it.
      { type: 'thinking_stop' },
      {
        type: 'tool_executed',
        toolCallId: 'call_1',
        toolName: 'mcp_call_tool',
        toolInput: JSON.stringify({ path: '/w/a.txt', content: 'x' }),
        toolOutput: 'wrote a.txt',
        isError: false,
      },
    ]);
    // A second drain finds nothing new.
    expect(tail.drain()).toEqual([]);
  });

  test('holds a tool call until its update row lands, marks rejections as errors', () => {
    const db = openDb();
    const tail = makeTail(home!);
    tail.snapshot();
    insertTool(db, {
      toolCallId: 'call_denied',
      title: "Search for 'foo'",
      rawInput: { query: 'foo' },
      _meta: { 'cognition.ai/inferenceToolName': 'grep' },
    });
    closeWriter(db);

    // The call started; its result update has not landed yet.
    expect(tail.drain()).toEqual([{ type: 'thinking_stop' }]);

    const db2 = openDb('append');
    updateTool(db2, 'call_denied', {
      toolCallId: 'call_denied',
      status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: 'denied by a deny rule' } }],
      _meta: { 'cognition.ai/rejected': true },
    });
    closeWriter(db2);

    const events = tail.drain();
    expect(events).toEqual([
      {
        type: 'tool_executed',
        toolCallId: 'call_denied',
        toolName: 'grep',
        toolInput: JSON.stringify({ query: 'foo' }),
        toolOutput: 'denied by a deny rule',
        isError: true,
      },
    ]);
  });

  test('drainFinal flushes pending calls and dedupeExportEvents removes live duplicates', () => {
    const db = openDb();
    const tail = makeTail(home!);
    tail.snapshot();
    insertNode(db, { role: 'assistant', content: 'done already', thinking: { thinking: 't' } });
    insertTool(db, {
      toolCallId: 'call_open',
      title: 'Calling kory__bash',
      rawInput: { command: 'ls', cwd: '/w' },
      _meta: { 'cognition.ai/inferenceToolName': 'mcp_call_tool' },
    });
    insertTool(
      db,
      {
        toolCallId: 'call_done',
        title: 'Calling kory__read_file',
        rawInput: { path: '/w/a.txt' },
        _meta: { 'cognition.ai/inferenceToolName': 'mcp_call_tool' },
      },
      { toolCallId: 'call_done', status: 'completed', content: [] },
    );
    closeWriter(db);

    const finalEvents = finishTail(tail);
    expect(finalEvents.map((e) => e.type)).toEqual([
      'thinking_delta',
      'thinking_stop',
      'content_delta',
      'thinking_stop',
      'thinking_stop',
      'tool_executed',
      'tool_executed',
    ]);

    const exportEvents = [
      { type: 'thinking_delta' as const, thinking: 't' },
      { type: 'content_delta' as const, content: 'done already' },
      // A receipt without a result can't improve on live DB evidence.
      {
        type: 'tool_executed' as const,
        toolCallId: 'tc_atif_different_id',
        toolName: 'mcp_call_tool',
        toolInput: JSON.stringify({ path: '/w/a.txt' }),
      },
      {
        type: 'tool_executed' as const,
        toolCallId: 'call_done',
        toolName: 'mcp_call_tool',
        toolOutput: 'the full result from the export',
      },
      { type: 'usage_update' as const, tokensIn: 5, tokensOut: 2 },
    ];
    const remaining = tail.dedupeExportEvents(exportEvents);
    expect(remaining).toEqual(exportEvents.slice(-2));
  });

  test('reads a result from the tool message node the CLI writes for it', () => {
    const db = openDb();
    const tail = makeTail(home!);
    tail.snapshot();
    insertTool(db, {
      toolCallId: 'call_read',
      title: 'Calling kory__read_file from kory',
      rawInput: { path: '/w/a.txt' },
      _meta: { 'cognition.ai/inferenceToolName': 'mcp_call_tool' },
    });
    closeWriter(db);
    // The call is open; the state row has no progress update at all.
    expect(tail.drain()).toEqual([{ type: 'thinking_stop' }]);

    const db2 = openDb('append');
    insertNode(db2, {
      role: 'tool',
      tool_call_id: 'call_read',
      content: 'file body',
      metadata: { extensions: { 'chisel/tool_result_meta': { success: true } } },
    });
    closeWriter(db2);

    expect(tail.drain()).toEqual([
      {
        type: 'tool_executed',
        toolCallId: 'call_read',
        toolName: 'mcp_call_tool',
        toolInput: JSON.stringify({ path: '/w/a.txt' }),
        toolOutput: 'file body',
        isError: false,
      },
    ]);
  });

  test('marks a tool node failure from its result metadata', () => {
    const db = openDb();
    const tail = makeTail(home!);
    tail.snapshot();
    insertTool(db, {
      toolCallId: 'call_fail',
      title: 'Calling kory__bash',
      rawInput: { command: 'false' },
      _meta: { 'cognition.ai/inferenceToolName': 'mcp_call_tool' },
    });
    closeWriter(db);
    tail.drain();

    const db2 = openDb('append');
    insertNode(db2, {
      role: 'tool',
      tool_call_id: 'call_fail',
      content: 'exit code 1',
      metadata: { extensions: { 'chisel/tool_result_meta': { success: false } } },
    });
    closeWriter(db2);

    expect(tail.drain()).toEqual([
      {
        type: 'tool_executed',
        toolCallId: 'call_fail',
        toolName: 'mcp_call_tool',
        toolInput: JSON.stringify({ command: 'false' }),
        toolOutput: 'exit code 1',
        isError: true,
      },
    ]);
  });

  test('holds a completed call with no text in its state row for the tool node', () => {
    const db = openDb();
    const tail = makeTail(home!);
    tail.snapshot();
    insertTool(
      db,
      {
        toolCallId: 'call_late',
        title: 'Calling kory__write_file',
        rawInput: { path: '/w/a.txt', content: 'x' },
        _meta: { 'cognition.ai/inferenceToolName': 'mcp_call_tool' },
      },
      { toolCallId: 'call_late', status: 'completed', content: [] },
    );
    closeWriter(db);

    // Reporting "nothing" here is what showed a finished call as no output.
    expect(tail.drain()).toEqual([{ type: 'thinking_stop' }]);
    expect(tail.hasOpenToolCall).toBe(false);

    const db2 = openDb('append');
    insertNode(db2, {
      role: 'tool',
      tool_call_id: 'call_late',
      content: 'wrote a.txt',
      metadata: { extensions: { 'chisel/tool_result_meta': { success: true } } },
    });
    closeWriter(db2);

    expect(tail.drain()).toEqual([
      {
        type: 'tool_executed',
        toolCallId: 'call_late',
        toolName: 'mcp_call_tool',
        toolInput: JSON.stringify({ path: '/w/a.txt', content: 'x' }),
        toolOutput: 'wrote a.txt',
        isError: false,
      },
    ]);
  });

  test('falls back to rawOutput when an update carries no rendered content', () => {
    const db = openDb();
    const tail = makeTail(home!);
    tail.snapshot();
    insertTool(
      db,
      {
        toolCallId: 'call_raw',
        title: 'Calling kory__bash',
        rawInput: { command: 'true' },
        _meta: { 'cognition.ai/inferenceToolName': 'mcp_call_tool' },
      },
      { toolCallId: 'call_raw', status: 'completed', rawOutput: { exit: 0 } },
    );
    closeWriter(db);

    const events = tail.drain();
    expect(events.at(-1)).toEqual({
      type: 'tool_executed',
      toolCallId: 'call_raw',
      toolName: 'mcp_call_tool',
      toolInput: JSON.stringify({ command: 'true' }),
      toolOutput: JSON.stringify({ exit: 0 }),
      isError: false,
    });
  });

  test('reports a call once when both its state row and tool node carry output', () => {
    const db = openDb();
    const tail = makeTail(home!);
    tail.snapshot();
    insertTool(
      db,
      {
        toolCallId: 'call_once',
        title: 'Calling kory__bash',
        rawInput: { command: 'ls' },
        _meta: { 'cognition.ai/inferenceToolName': 'mcp_call_tool' },
      },
      {
        toolCallId: 'call_once',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'a.ts' } }],
      },
    );
    closeWriter(db);
    expect(tail.drain().filter((e) => e.type === 'tool_executed')).toHaveLength(1);

    const db2 = openDb('append');
    insertNode(db2, {
      role: 'tool',
      tool_call_id: 'call_once',
      content: 'a.ts',
      metadata: { extensions: { 'chisel/tool_result_meta': { success: true } } },
    });
    closeWriter(db2);
    expect(tail.drain()).toEqual([]);
  });

  test('publishes the full available text and following tool result on the first poll', () => {
    const db = openDb();
    const tail = makeTail(home!);
    tail.snapshot();
    const long = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ');
    insertNode(db, { role: 'assistant', content: long, thinking: { thinking: long } });
    insertTool(
      db,
      { toolCallId: 'after_text', title: 'read_file', rawInput: { path: 'a.ts' } },
      { toolCallId: 'after_text', status: 'completed', content: 'file contents' },
    );
    closeWriter(db);

    expect(tail.drain()).toEqual([
      { type: 'thinking_delta', thinking: long, timeUnknown: true },
      { type: 'thinking_stop', timeUnknown: true },
      { type: 'content_delta', content: long },
      { type: 'thinking_stop' },
      {
        type: 'tool_executed',
        toolCallId: 'after_text',
        toolName: 'read_file',
        toolInput: '{"path":"a.ts"}',
        toolOutput: 'file contents',
        isError: false,
      },
    ]);
    expect(tail.drain()).toEqual([]);
  });

  test('drainFinal publishes the last writes without repeating already delivered blocks', () => {
    const db = openDb();
    const tail = makeTail(home!);
    tail.snapshot();
    insertNode(db, { role: 'assistant', content: 'Checking.' });
    expect(tail.drain()).toEqual([{ type: 'content_delta', content: 'Checking.' }]);
    insertNode(db, { role: 'assistant', content: 'Done.' });
    closeWriter(db);

    expect(finishTail(tail)).toEqual([{ type: 'content_delta', content: 'Done.' }]);
  });

  test('disposes an abandoned tail without reopening it or losing prior live dedupe', () => {
    const db = openDb();
    const tail = makeTail(home!);
    tail.snapshot();
    insertNode(db, { role: 'assistant', content: 'first' });
    insertTool(db, {
      toolCallId: 'pending',
      title: 'read_file',
      rawInput: { path: 'fixture.txt' },
    });
    expect(tail.drain()).toEqual([
      { type: 'content_delta', content: 'first' },
      { type: 'thinking_stop' },
    ]);
    expect(tail.hasOpenToolCall).toBe(true);

    tail.dispose();
    tail.dispose();
    expect(tail.hasOpenToolCall).toBe(false);
    insertNode(db, { role: 'assistant', content: 'later' });
    closeWriter(db);

    expect(tail.drain()).toEqual([]);
    expect(finishTail(tail)).toEqual([]);
    expect(
      tail.dedupeExportEvents([
        { type: 'content_delta', content: 'first' },
        { type: 'content_delta', content: 'later' },
      ]),
    ).toEqual([{ type: 'content_delta', content: 'later' }]);
  });

  test('keeps export tool events when the tail emitted none', () => {
    const tail = makeTail(makeHome());
    const exportEvents = [
      {
        type: 'tool_executed' as const,
        toolCallId: 'tc_1',
        toolName: 'mcp_call_tool',
        toolInput: '{}',
      },
      { type: 'content_delta' as const, content: 'kept' },
    ];
    expect(tail.dedupeExportEvents(exportEvents)).toEqual(exportEvents);
  });
});
