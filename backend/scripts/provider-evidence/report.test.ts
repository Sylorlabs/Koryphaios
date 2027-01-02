import { expect, test } from 'bun:test';
import { eventName, observe, fillGaps, record, report, roles, layers, type Route } from './report';
import { junieOfflineCases } from './junie';
import { opencodeOfflineCases } from './opencode';
import { offlineCli, suiteVerdict } from './suites';
import { validateRequest } from './smoke-transport';
import { selectLive } from './smoke';

const route = (): Route => ({ name: 'fixture', adapter: 'Test', transport: 'local', results: [] });

test('No paid smoke without an explicit provider and model', () => {
  expect(selectLive()).toBeUndefined();
  for (const pair of [
    ['openai'],
    [undefined, 'test'],
    ['unknown', 'test'],
    ['openai', 'bad\nmodel'],
  ])
    expect(() => selectLive(...pair)).toThrow();
  expect(() => selectLive(undefined, undefined, true)).toThrow();
  expect(() => selectLive(undefined, undefined, false, 'worker')).toThrow();
  expect(() => selectLive('openai', 'm', false, 'critic')).toThrow();
  for (const name of ['codex', 'local', 'custom:openai', 'hoplite', 'replicate', 'capy', 'azure'])
    expect(() => selectLive(name, 'm')).toThrow();
  for (const model of ['../m', 'm/../m', 'm?key=1', 'm#x', 'm//m', '/m'])
    expect(() => selectLive('openai', model)).toThrow();
  for (const name of ['google', 'aistudio', 'groq', 'xai', 'deepseek', 'mistral'])
    expect(selectLive(name, 'm', true, 'worker')).toEqual({
      provider: name,
      model: 'm',
      tools: true,
      role: 'worker',
    });
  expect(selectLive('openai', 'test')).toEqual({
    provider: 'openai',
    model: 'test',
    tools: false,
    role: 'manager',
  });
});

test('Only linked native steering depends on the owner Codex CLI', () => {
  expect(offlineCli('linked-chat', 'native-steer')).toBe('codex');
  for (const scenario of ['generation', 'tools', 'priority-queue'])
    expect(offlineCli('linked-chat', scenario)).toBeUndefined();
  expect(offlineCli('codex', ['generation', 'native-steer', 'tools', 'priority-queue'])).toBe(
    'codex',
  );
});

test('Registered ACP and built-in OpenCode have independent offline role checks', () => {
  expect(offlineCli('acp:other', 'generation')).toBeUndefined();
  expect(opencodeOfflineCases).toHaveLength(4);
  for (const provider of ['opencode', 'acp:fixture']) {
    for (const role of roles) {
      const entry = opencodeOfflineCases.find((c) => c.provider === provider && c.role === role)!;
      const filter = new RegExp(entry.pattern);
      expect(opencodeOfflineCases.filter((c) => filter.test(c.title))).toEqual([entry]);
      expect(offlineCli(provider, entry.scenarios)).toBe('opencode');
      for (const scenario of entry.scenarios)
        expect(offlineCli(provider, scenario)).toBe('opencode');
      expect(entry.scenarios).toEqual([
        'generation',
        'tools',
        'priority-queue',
        'cancel in flight',
      ]);
    }
  }
});

test('Junie requires its own installed binary for both offline roles', () => {
  expect(junieOfflineCases.map((entry) => entry.role)).toEqual([...roles]);
  for (const entry of junieOfflineCases) {
    const filter = new RegExp(entry.pattern);
    expect(junieOfflineCases.filter((c) => filter.test(c.title))).toEqual([entry]);
    expect(offlineCli('junie', entry.scenarios)).toBe('junie');
    for (const scenario of entry.scenarios) expect(offlineCli('junie', scenario)).toBe('junie');
  }
});

test('A process success without one executed test cannot pass', () => {
  expect(suiteVerdict(0, ' 1 pass\n 0 fail')).toBe('passed');
  expect(suiteVerdict(0, ' 0 pass\n 1 skip')).toBe('blocked');
  expect(suiteVerdict(0, ' 0 pass')).toBe('failed');
  expect(suiteVerdict(0, ' 2 pass')).toBe('failed');
  expect(suiteVerdict(0, 'fixture logged 1 pass\n 0 pass\n 0 fail')).toBe('failed');
  expect(suiteVerdict(0, ' 1 pass\n 1 skip')).toBe('failed');
  expect(suiteVerdict(0, ' 1 pass\n 1 pass')).toBe('failed');
  expect(suiteVerdict(1, ' 1 pass\n 1 fail')).toBe('failed');
  expect(suiteVerdict(null, ' 1 pass')).toBe('failed');
});

test('A transport fixture cannot confer manager or worker success', () => {
  const r = route();
  record(r, { role: 'transport', layer: 'simulation', scenario: 'parser', outcome: 'passed' });
  fillGaps(r, false);
  for (const layer of layers)
    for (const role of roles) {
      const rows = r.results.filter((s) => s.layer === layer && s.role === role);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((x) => x.outcome === 'untested')).toBe(true);
    }
  expect(() => record(r, r.results[0])).toThrow('Duplicate');
  const summary = report([r], 'test');
  expect(summary.totals.simulation.passed).toBe(1);
  expect(summary.totals.offline.passed).toBe(0);
  expect(summary.totals.live.passed).toBe(0);
  expect(summary.installed.openai).toMatch(/^\d+\./);
});

test('Retain event order, stripping provider content, identifiers and exception data', async () => {
  const r = route();
  await observe(r, 'simulation', 'worker', 'generation', async (trace) => {
    trace.push(eventName({ type: 'tool_use_start', toolCallId: 'raw-id', toolInput: 'raw-body' }));
    trace.push(eventName({ type: 'error', error: 'raw-provider-detail' }));
    throw new Error('raw-credential');
  });
  const output = JSON.stringify(report([r], 'test'));
  expect(output).not.toContain('raw-');
  expect(r.results[0].outcome).toBe('failed');
  expect(r.results[0].trace).toEqual(['tool_use_start', 'error']);
});

test('Managed tools and native telemetry are independent evidence', () => {
  const cli = { ...route(), name: 'hermes' };
  record(cli, {
    role: 'worker',
    layer: 'simulation',
    scenario: 'native-tool-telemetry',
    outcome: 'passed',
  });
  fillGaps(cli, false);
  expect(
    cli.results.find(
      (r) => r.layer === 'simulation' && r.role === 'worker' && r.scenario === 'tools',
    )?.outcome,
  ).toBe('untested');
  const capy = { ...route(), name: 'capy' };
  fillGaps(capy, false);
  expect(capy.results.filter((r) => r.scenario === 'tools').map((r) => r.outcome)).toEqual(
    Array(6).fill('unsupported'),
  );
  expect(capy.results.some((r) => r.outcome === 'passed')).toBe(false);
});

test('Offline fixed-host routing never dials the upstream host or follows redirects', async () => {
  const { closedTransport, Endpoint } = await import('./http');
  const old = globalThis.fetch;
  const requests: Request[] = [];
  const transport = closedTransport((async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return new Response(null, { status: 204 });
  }) as typeof fetch);
  try {
    const fixture = new Endpoint('groq');
    await transport(fixture, true, async (origin) => {
      expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      for (const target of [
        'http://api.groq.com/',
        'https://api.groq.com:9999/',
        'https://api.groq.com.invalid/',
        'https://api.x.ai/',
        'http://127.0.0.1:1/',
      ]) {
        expect((await fetch(target)).status).toBe(403);
      }
      expect(requests).toHaveLength(0);
      expect(
        (
          await fetch('https://api.groq.com//example.invalid/chat?model=test', {
            method: 'POST',
            body: 'fixture',
          })
        ).status,
      ).toBe(204);
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toBe(origin + '//example.invalid/chat?model=test');
      expect(requests[0].redirect).toBe('error');
      expect(await requests[0].text()).toBe('fixture');
    });
    expect((await fetch('https://api.groq.com/')).status).toBe(403);
    expect(requests).toHaveLength(1);
  } finally {
    globalThis.fetch = old;
  }
});

test('A managed text exchange covers only the observed role and layer', () => {
  for (const name of ['qoder', 'hermes', 'deepai-code']) {
    const cli = { ...route(), name };
    record(cli, { role: 'manager', layer: 'simulation', scenario: 'tools', outcome: 'passed' });
    fillGaps(cli, false);
    for (const row of cli.results.filter((row) => row.scenario === 'tools'))
      expect(row.outcome).toBe(
        row.role === 'manager' && row.layer === 'simulation' ? 'passed' : 'untested',
      );
  }
});

test('Gemini tool evidence rejects echoed text, mismatched results and dropped continuations', async () => {
  const { verifyGemini, toolName } = await import('./http');
  const body = {
    tools: [
      {
        functionDeclarations: [
          { name: toolName, parametersJsonSchema: { properties: { step: { type: 'integer' } } } },
        ],
      },
    ],
    contents: [
      { role: 'user', parts: [{ text: 'probe-A' }] },
      {
        role: 'model',
        parts: [
          {
            thoughtSignature: btoa('opaque-1'),
            functionCall: { name: toolName, id: 'fixture_1', args: { step: 1 } },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: { name: toolName, id: 'fixture_1', response: { output: 'result-1' } },
          },
        ],
      },
    ],
  };
  expect(() => verifyGemini(JSON.stringify(body), 1)).not.toThrow();
  for (const [key, value] of [
    ['thoughtSignature', ''],
    ['functionCall', { text: 'fixture_probe' }],
    ['functionResponse', { name: toolName, id: 'foreign', response: { output: 'result-1' } }],
  ] as const) {
    const invalid = JSON.stringify(body, (k, v) => (k === key ? value : v));
    expect(() => verifyGemini(invalid, 1)).toThrow();
  }
});

test('Smoke transport permits only selected model inference and catalog reads', async () => {
  const origin = 'https://fixture.invalid';
  const post = (url: string, model = 'm', provider = 'anthropic') =>
    validateRequest(
      new Request(url, { method: 'POST', body: JSON.stringify({ model }) }),
      origin,
      'm',
      provider,
    );
  expect(await validateRequest(new Request(origin + '/v1/models'), origin, 'm', 'openai')).toBe(
    false,
  );
  for (const [provider, path] of [
    ['anthropic', '/v1/messages'],
    ['groq', '/v1/chat/completions'],
    ['openai', '/v1/responses'],
    ['google', '/v1beta/models/m:streamGenerateContent'],
  ])
    expect(await post(origin + path, 'm', provider)).toBe(true);
  await expect(post(origin + '/v1/messages', 'm', 'google')).rejects.toThrow();
  await expect(post(origin + '/v1/messages', 'other')).rejects.toThrow();
  await expect(
    post(origin + '/v1beta/models/other:streamGenerateContent', 'm', 'google'),
  ).rejects.toThrow();
  await expect(post(origin + '/other')).rejects.toThrow();
  await expect(post(origin + '.other.invalid/v1/messages')).rejects.toThrow();
  await expect(post('http://127.0.0.1/v1/messages')).rejects.toThrow();
});
