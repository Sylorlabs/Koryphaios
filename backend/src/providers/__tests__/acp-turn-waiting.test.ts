import { expect, it } from 'bun:test';
import { beginUserWait } from '../../runtime/user-wait';
import type { AcpClient } from '../acp/client';
import type { AcpPromptResult, AcpSessionEvent } from '../acp/protocol';
import { streamAcpTurn } from '../acp/turn';
import type { ProviderEvent } from '../types';

function fixture(ignoreCancel = false) {
  const session = crypto.randomUUID();
  const controller = new AbortController();
  const events: ProviderEvent[] = [];
  let emit!: (event: AcpSessionEvent) => void;
  let finish!: () => void;
  let cancelled = false;
  let disconnected = false;
  const client = {
    prompt(_id, _blocks, onEvent) {
      emit = onEvent;
      return new Promise<AcpPromptResult>((resolve) => {
        finish = () => resolve({ stopReason: 'end_turn' });
      });
    },
    cancel() {
      cancelled = true;
      if (!ignoreCancel) finish();
    },
    async disconnect() {
      disconnected = true;
      finish();
    },
  } satisfies Pick<AcpClient, 'prompt' | 'cancel' | 'disconnect'>;
  async function run() {
    for await (const event of streamAcpTurn({
      client: client as AcpClient,
      sessionId: session,
      korySessionId: session,
      promptBlocks: [],
      signal: controller.signal,
      providerName: 'acp:fake',
      label: 'Fake',
      waitingDelayMs: 15,
      idleTimeoutMs: 90,
      cancelDisconnectMs: 10,
    }))
      events.push(event);
  }
  return {
    session,
    events,
    run,
    emit: (event: AcpSessionEvent) => emit(event),
    finish: () => finish(),
    abort: () => controller.abort(),
    cancelled: () => cancelled,
    disconnected: () => disconnected,
  };
}

it('shows one wait per silent stretch and still cancels an idle prompt', async () => {
  const turn = fixture();
  await turn.run();
  expect(turn.events.map((event) => event.type)).toEqual(['waiting', 'error']);
  expect(turn.events[0]?.waitingReason).toContain('model output');
  expect(turn.cancelled()).toBe(true);
  await Bun.sleep(30);
  expect(turn.disconnected()).toBe(false);
});

it('pauses both clocks during user waits and re-arms feedback after output', async () => {
  const turn = fixture();
  const resume = beginUserWait(turn.session);
  const done = turn.run();
  try {
    await Bun.sleep(120);
    expect(turn.events).toEqual([]);
    expect(turn.cancelled()).toBe(false);
  } finally {
    resume();
  }
  await Bun.sleep(35);
  turn.emit({ type: 'agent_message_chunk', text: 'hello' });
  await Bun.sleep(35);
  turn.finish();
  await done;
  expect(turn.events.map((event) => event.type)).toEqual([
    'waiting',
    'content_delta',
    'waiting',
    'complete',
  ]);
});

it('distinguishes open tools without extending cancellation or repeating the status', async () => {
  const turn = fixture();
  const done = turn.run();
  turn.emit({ type: 'tool_call', toolCallId: 'call', name: 'read_file' });
  await Bun.sleep(120);
  expect(turn.cancelled()).toBe(false);
  turn.abort();
  await done;
  expect(turn.events.map((event) => event.type)).toEqual(['thinking_stop', 'waiting']);
  expect(turn.events[1]?.waitingReason).toContain('tool');
  expect(turn.cancelled()).toBe(true);
});

it('disconnects a wedged prompt after abort without publishing a wait', async () => {
  const turn = fixture(true);
  const done = turn.run();
  turn.abort();
  await done;
  expect(turn.events).toEqual([]);
  expect(turn.disconnected()).toBe(true);
});
