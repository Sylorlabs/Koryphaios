import assert from 'node:assert/strict';
import type { ChatRole } from '../../../scripts/provider-evidence/scenarios';
import type { Provider, ProviderEvent, StreamRequest } from '../types';

// A uses the signed MCP tool, so its prompt appears once on the initial
// request and once alongside the tool result. Count actual model requests,
// excluding OpenCode's separate title generation.
export class CliOfflineQueue {
  private readonly script = ['tool', 'fixture-ok', 'ack-D', 'ack-B', 'ack-C', 'pending'];
  private readonly inputs: string[][] = [];
  private release?: () => void;

  next(messages: string, answer: string) {
    this.inputs.push(messages.match(/probe-[A-D]/g) ?? []);
    const id = this.inputs.length;
    const text = this.script[id - 1];
    assert(text, 'Unexpected extra inference request');
    if (text === 'fixture-ok') assert(answer && messages.includes(answer));
    if (text === 'pending') assert(messages.includes('cancel-now'));
    // A must deliver text on both sides of the queue checkpoint.
    return text === 'fixture-ok'
      ? { id, text: 'fixture-', remainder: 'ok' }
      : { id, text, remainder: '' };
  }

  verifyCancellation() {
    assert.equal(this.inputs.length, this.script.length);
    assert.deepEqual(this.inputs.at(-1), []);
  }

  response(head: string, tail: string) {
    const step = this.script[this.inputs.length - 1];
    const encode = new TextEncoder();
    return new Response(
      new ReadableStream({
        start: (controller) => {
          controller.enqueue(encode.encode(head));
          const finish = () => {
            controller.enqueue(encode.encode(tail));
            controller.close();
          };
          if (step === 'fixture-ok') this.release = finish;
          else if (step !== 'pending') finish();
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  }

  async run(adapter: Provider, req: StreamRequest, role: ChatRole) {
    // Load the queue and open SQLite only inside the verified scratch fixture.
    const { initDb } = await import('../../db');
    await initDb();
    const { finished, priorityQueue } =
      await import('../../../scripts/provider-evidence/scenarios');
    let first: ProviderEvent[] = [];
    await priorityQueue(role, [], async (letter, sessionId, hold) => {
      // withBridge checks every grant against the same request object.
      req.sessionId = sessionId;
      const signal = AbortSignal.timeout(13000);
      const events: ProviderEvent[] = [];
      for await (const event of adapter.streamResponse({
        ...req,
        signal,
        messages: [{ role: 'user', content: 'offline-' + role + ' probe-' + letter }],
      })) {
        events.push(event);
        if (letter === 'A' && event.type === 'content_delta' && this.release) {
          // Neither CLI can finish A before all three commands are saved
          // and D's unsupported handoff has fallen back to priority delivery.
          assert.equal(event.content, 'fixture-');
          await hold();
          assert(!signal.aborted);
          this.release();
          this.release = undefined;
        }
      }
      assert(!signal.aborted);
      finished(events, letter === 'A' ? 'fixture-ok' : 'ack-' + letter);
      assert.equal(events.at(-1)?.finishReason, 'end_turn');
      if (letter === 'A') first = events;
    });
    assert.deepEqual(this.inputs, [
      ['probe-A'],
      ['probe-A'],
      ['probe-D'],
      ['probe-B'],
      ['probe-C'],
    ]);
    return first;
  }
}
