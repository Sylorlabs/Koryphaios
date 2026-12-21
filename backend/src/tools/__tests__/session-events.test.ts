import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type { WSMessage } from '@koryphaios/shared';
import { getDb, initDb } from '../../db';
import type { KoryManager } from '../../kory/manager';
import { MessageStore } from '../../stores/message-store';
import { SessionStore } from '../../stores/session-store';
import { OrderedEventLog, setOrderedEventLogForTests } from '../../ws/ordered-event-log';
import type { ToolCallInput, ToolContext } from '../registry';
import {
  configureSessionsDirectory,
  ReadSessionEventsTool,
  resetSessionsDirectory,
} from '../sessions-directory';

const sessions = new SessionStore();
const messages = new MessageStore();
const tool = new ReadSessionEventsTool();
let log: OrderedEventLog;

beforeAll(async () => {
  await initDb();
  log = new OrderedEventLog(getDb());
  setOrderedEventLogForTests(log);
});

afterEach(() => {
  resetSessionsDirectory();
});

function configure(): void {
  configureSessionsDirectory({
    kory: { isSessionRunning: () => false } as unknown as KoryManager,
    sessions,
    messages,
  });
}

function caller(sessionId: string): ToolContext {
  return { sessionId, workingDirectory: '/tmp', callerRole: 'worker' };
}

function call(input: Record<string, unknown>): ToolCallInput {
  return { id: crypto.randomUUID(), name: 'read_session_events', input };
}

function emit(
  sessionId: string,
  type: string,
  payload: Record<string, unknown>,
  agentId = 'kory-manager',
): WSMessage {
  return log.append({
    type: type as WSMessage['type'],
    sessionId,
    timestamp: Date.now(),
    agentId,
    payload,
  } as WSMessage);
}

function cursorOf(output: string): { epoch: number; nextAfter: number } {
  const epoch = /epoch (\d+)/.exec(output);
  const nextAfter = /nextAfter (\d+)/.exec(output);
  if (!epoch || !nextAfter) throw new Error(`No cursor in output:\n${output}`);
  return { epoch: Number(epoch[1]), nextAfter: Number(nextAfter[1]) };
}

async function seedSession(title: string) {
  return sessions.create('local-user', title);
}

describe('read_session_events', () => {
  test('tails recent work and skips operational traffic by default', async () => {
    const session = await seedSession('Live own');
    emit(session.id, 'stream.delta', {
      agentId: 'kory-manager',
      content: 'Hello world',
      model: 'test-model',
    });
    emit(session.id, 'stream.usage', { agentId: 'kory-manager', tokensIn: 3 });
    emit(session.id, 'stream.tool_call', {
      agentId: 'kory-manager',
      toolCall: { id: 't1', name: 'read_file', input: { path: 'a.ts' } },
    });
    emit(session.id, 'stream.tool_result', {
      agentId: 'kory-manager',
      toolResult: {
        callId: 't1',
        name: 'read_file',
        output: 'file body',
        isError: false,
        durationMs: 12,
      },
    });
    configure();

    const result = await tool.run(caller(session.id), call({ sessionId: session.id }));
    expect(result.isError).toBe(false);
    expect(result.output).toContain('text: Hello world');
    expect(result.output).toContain('tool call: read_file');
    expect(result.output).toContain('tool result: read_file (ok, 12ms)');
    expect(result.output).not.toContain('stream.usage');

    const everything = await tool.run(
      caller(session.id),
      call({ sessionId: session.id, include: 'all' }),
    );
    expect(everything.output).toContain('stream.usage');
  });

  test('continues from the returned nextAfter', async () => {
    const session = await seedSession('Live cursor');
    emit(session.id, 'stream.delta', {
      agentId: 'kory-manager',
      content: 'first chunk',
      model: 'test-model',
    });
    configure();

    const first = await tool.run(caller(session.id), call({ sessionId: session.id }));
    const cursor = cursorOf(first.output);
    expect(first.output).toContain('first chunk');

    emit(session.id, 'stream.delta', {
      agentId: 'kory-manager',
      content: 'second chunk',
      model: 'test-model',
    });
    const second = await tool.run(
      caller(session.id),
      call({ sessionId: session.id, afterSequence: cursor.nextAfter, epoch: cursor.epoch }),
    );
    expect(second.output).toContain('second chunk');
    expect(second.output).not.toContain('first chunk');
    expect(cursorOf(second.output).nextAfter).toBeGreaterThan(cursor.nextAfter);
  });

  test('waits for work that arrives during the call', async () => {
    const session = await seedSession('Live wait');
    configure();

    setTimeout(() => {
      emit(session.id, 'stream.delta', {
        agentId: 'kory-manager',
        content: 'arrived during wait',
        model: 'test-model',
      });
    }, 60);

    const result = await tool.run(caller(session.id), call({ sessionId: session.id, waitSec: 2 }));
    expect(result.isError).toBe(false);
    expect(result.output).toContain('arrived during wait');
    expect(result.output).toContain('waited:');
  });

  test('follows the new epoch after a timeline rewrite', async () => {
    const session = await seedSession('Live rewrite');
    emit(session.id, 'stream.delta', {
      agentId: 'kory-manager',
      content: 'discarded branch',
      model: 'test-model',
    });
    log.rewriteTimeline(session.id);
    emit(session.id, 'stream.delta', {
      agentId: 'kory-manager',
      content: 'kept branch',
      model: 'test-model',
    });
    configure();

    const result = await tool.run(
      caller(session.id),
      call({ sessionId: session.id, epoch: 1, afterSequence: 1 }),
    );
    expect(result.isError).toBe(false);
    expect(result.output).toContain('rewritten: yes');
    expect(result.output).toContain('epoch 2');
    expect(result.output).toContain('kept branch');
  });

  test('defaults to the caller chat and rejects an unknown chat', async () => {
    const session = await seedSession('Live default');
    emit(session.id, 'stream.delta', {
      agentId: 'kory-manager',
      content: 'own chat work',
      model: 'test-model',
    });
    configure();

    const own = await tool.run(caller(session.id), call({}));
    expect(own.isError).toBe(false);
    expect(own.output).toContain('own chat work');
    expect(own.output).not.toContain('another chat');

    const missing = await tool.run(caller(session.id), call({ sessionId: 'missing-chat' }));
    expect(missing.isError).toBe(true);
    expect(missing.output).toContain('No chat with id');
  });

  test('marks another chat as data and validates waitSec', async () => {
    const own = await seedSession('Live caller');
    const other = await seedSession('Live other');
    emit(other.id, 'stream.delta', {
      agentId: 'kory-worker',
      content: 'other chat work',
      model: 'test-model',
    });
    configure();

    const result = await tool.run(caller(own.id), call({ sessionId: other.id }));
    expect(result.output).toContain('another chat');
    expect(result.output).toContain('other chat work');

    const invalid = await tool.run(caller(own.id), call({ waitSec: 999 }));
    expect(invalid.isError).toBe(true);
    expect(invalid.output).toContain('waitSec must be between');
  });
});
