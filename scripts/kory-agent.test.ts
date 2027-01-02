import { test, expect } from 'bun:test';
import { KoryAgentClient, main } from './kory-agent';
test('rejects remote targets and credential-bearing origins', () => {
  for (const u of [
    'https://example.com',
    'http://example.com',
    'http://user:pass@localhost:3000',
    'http://localhost:3000/api',
    'http://localhost:3000/?token=x',
  ])
    expect(() => new KoryAgentClient(u)).toThrow();
});
test('uses authenticated durable turn path, explicit provider, and revokes auth', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fake = async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    let data: unknown = {};
    if (String(url).endsWith('/api/health')) data = { id: 'koryphaios' };
    else if (String(url).endsWith('/api/auth/session') && init.method === 'POST')
      data = { bearerToken: 'Bearer test' };
    else if (String(url).endsWith('/api/sessions') && init.method === 'POST') data = { id: 'ours' };
    else if (String(url).endsWith('/api/messages'))
      data = { status: 'processing', runId: 'run', messageId: 'message' };
    return Response.json({ ok: true, data });
  };
  const c = new KoryAgentClient('http://127.0.0.1:3000', fake);
  await c.connect();
  const result = await c.start('/tmp/ours', 'title', 'prompt', 'inferhub:deepseek-v4.1-flash-1017');
  await c.close();
  expect(result).toEqual({
    sessionId: 'ours',
    status: 'processing',
    runId: 'run',
    messageId: 'message',
  });
  const m = calls.find((c) => c.url.endsWith('/api/messages'))!;
  expect(JSON.parse(String(m.init.body)).model).toBe('inferhub:deepseek-v4.1-flash-1017');
  expect(JSON.parse(String(m.init.body)).clientMessageId).toMatch(/^cli_[a-f0-9]{32}$/);
  expect(new Headers(m.init.headers).get('authorization')).toBe('Bearer test');
  expect(calls.some(({ init }) => init.method === 'PATCH')).toBe(false);
  expect(JSON.parse(String(m.init.body))).toMatchObject({ action: 'send', content: 'prompt' });
  expect(calls.at(-1)!.init.method).toBe('DELETE');
  expect(calls.every((c) => c.init.redirect === 'error')).toBe(true);
});
test('rejects API errors rather than calling them completion', async () => {
  const c = new KoryAgentClient('http://localhost:3000', async () =>
    Response.json({ ok: false, error: 'denied' }, { status: 403 }),
  );
  await expect(c.request('/api/health')).rejects.toThrow('denied');
});

function fixture(status = 'active') {
  const posts: Array<{ path: string; body: unknown }> = [];
  const client = new KoryAgentClient('http://localhost:3000/', async (url, init) => {
    const path = new URL(url).pathname;
    if (init.method === 'GET' && path === '/api/sessions')
      return Response.json({
        ok: true,
        data: [{ id: 'ours', busySendAction: 'queue' }],
        runStates: [
          { sessionId: 'other', status: 'active', runId: 'other-run' },
          { sessionId: 'ours', status, runId: 'observed' },
        ],
      });
    if (init.method !== 'POST') throw new Error('Unexpected request');
    posts.push({ path, body: JSON.parse(String(init.body)) });
    if (path === '/api/sessions/ours/cancel')
      return Response.json({ ok: true, message: 'Session cancelled' });
    return Response.json({
      ok: true,
      data: { status: 'queued', delivery: 'late', messageId: 'm' },
    });
  });
  return { client, posts };
}

test('send leaves the busy preference to the server and explicit prompts use the observed chat run', async () => {
  const { client, posts } = fixture();
  for (const action of ['send', 'steer', 'queue', 'interrupt'] as const) {
    const result =
      action === 'send'
        ? await client.send('ours', 'update')
        : await client.send('ours', 'update', undefined, action);
    expect(result).toEqual({ status: 'queued', delivery: 'late', messageId: 'm' });
    expect(posts.at(-1)).toEqual({
      path: '/api/messages',
      body: {
        action,
        content: 'update',
        sessionId: 'ours',
        expectedRunId: 'observed',
        clientMessageId: expect.stringMatching(/^cli_[a-f0-9]{32}$/),
      },
    });
  }
  expect(posts).toHaveLength(4);
});

test('stop anchors cancellation to the waiting chat without sending a prompt', async () => {
  const { client, posts } = fixture('waiting');
  await client.stop('ours');
  expect(posts).toEqual([
    { path: '/api/sessions/ours/cancel', body: { expectedRunId: 'observed' } },
  ]);
});

test('completed runs cannot authorize a stop or become the next message target', async () => {
  const { client, posts } = fixture('terminal');
  await expect(client.stop('ours')).rejects.toThrow('No active');
  await client.send('ours', 'next');
  expect(posts).toHaveLength(1);
  expect(posts[0]!.body).not.toHaveProperty('expectedRunId');
});

test('promptless steer fails before connection and stop refuses prompts', async () => {
  await expect(main(['steer', '--session-id', 'ours'])).rejects.toThrow('needs --prompt-file');
  await expect(main(['stop', '--session-id', 'ours', '--prompt-file', 'file'])).rejects.toThrow(
    'does not accept',
  );
});
