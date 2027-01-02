import { expect, test } from 'bun:test';
import { isMac } from '../../src/runtime/platform';
import { selectLive, type SmokeTarget } from './smoke';
import { codexGateway, validateCodexStream } from './smoke-codex';

const target: SmokeTarget = { provider: 'codex', model: 'fixture', tools: true, role: 'manager' };

test('Codex live requires a role, binary, model and explicit key', () => {
  expect(() => selectLive('codex', 'm', false, 'worker')).toThrow();
  expect(() => selectLive('codex', 'm', false, undefined, '/bin/codex')).toThrow();
  expect(() => selectLive('codex', 'm', false, 'worker', 'codex')).toThrow();
  expect(() => selectLive('codex', 'org/m', false, 'worker', '/bin/codex')).toThrow();
  expect(() => codexGateway(target, 'marker', { key: '  ' })).toThrow();
  if (isMac())
    expect(selectLive('codex', 'fixture', true, 'manager', '/bin/codex')).toEqual({
      ...target,
      binary: '/bin/codex',
    });
});

test('Loopback Codex rehearsal enforces one call, one correlated result and no retries', async () => {
  for (const scenario of ['unauthorized', 'model', 'missing-result', 'wrong-id', 'success']) {
    const gateway = codexGateway(target, 'marker', { fixture: true });
    try {
      const send = (input: unknown[]) =>
        fetch(new URL('/v1/responses', gateway.server.url), {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + (scenario === 'unauthorized' ? 'wrong' : gateway.token),
          },
          body: JSON.stringify({
            model: scenario === 'model' ? 'other' : target.model,
            stream: true,
            input,
          }),
        });
      const first = await send([]);
      expect(gateway.verified()).toBeFalse();
      if (scenario === 'unauthorized' || scenario === 'model') {
        expect(first.status).toBe(403);
        continue;
      }
      expect(first.status).toBe(200);
      expect(await first.text()).toContain('kory__read_file');
      const next = await send([
        {
          type: 'function_call_output',
          call_id: scenario === 'wrong-id' ? 'wrong' : 'call_read',
          output: scenario === 'missing-result' ? 'wrong' : 'marker',
        },
      ]);
      expect(next.status).toBe(scenario === 'success' ? 200 : 403);
      expect(gateway.verified()).toBe(scenario === 'success');
      expect((await send([])).status).toBe(403);
      expect(gateway.verified()).toBeFalse();
    } finally {
      await gateway.close();
    }
  }
});

test('The Codex stream gate refuses native, unselected, duplicate and incomplete tool calls', () => {
  const call = (name: string, path: string) =>
    'data: ' +
    JSON.stringify({
      type: 'response.output_item.done',
      item: {
        type: 'function_call',
        call_id: 'call_read',
        namespace: 'mcp__kory',
        name,
        arguments: JSON.stringify({ path }),
      },
    }) +
    '\n\n';
  const completed = 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n';
  const read = call('kory__read_file', 'probe.txt');
  for (const stream of [
    call('exec_command', 'probe.txt') + completed,
    call('kory__read_file', 'other') + completed,
    read + read + completed,
    read,
    completed,
  ])
    expect(() => validateCodexStream(stream, true)).toThrow();
  expect(() => validateCodexStream(read + completed, false)).toThrow();
});
