#!/usr/bin/env bun
/** CLI client for Kory's existing authenticated session/turn ledger, not a second agent loop. */
import { parseArgs } from 'node:util';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { SERVER } from '../backend/src/constants';

import type { KoryApiOperations } from '../shared/src/api/generated-client';
import type { SessionRunSnapshot } from '../shared/src/run/SessionRun';

type Message = KoryApiOperations['POST /api/messages'];
type Action = NonNullable<Message['input']['body']['action']>;
type Sessions = Omit<KoryApiOperations['GET /api/sessions']['response'], 'runStates'> & {
  runStates: SessionRunSnapshot[];
};
type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export class KoryAgentClient {
  private bearer = '';
  constructor(
    readonly base: string,
    private fetcher: Fetcher = fetch,
  ) {
    const u = new URL(base);
    if (
      u.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) ||
      u.username ||
      u.password ||
      u.pathname !== '/' ||
      u.search ||
      u.hash
    )
      throw new Error('Use a loopback HTTP origin');
    this.base = u.origin;
  }
  async request<T = { data: unknown }>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const r = await this.fetcher(this.base + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(40_000),
      headers: {
        ...(this.bearer ? { authorization: this.bearer } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const j = (await r.json()) as T & { ok: boolean; error?: string };
    if (!r.ok || !j.ok) throw new Error(`${method} ${path}: ${j.error ?? r.status}`);
    return j;
  }
  async connect() {
    const h = await this.request<{ data: { id: string } }>('/api/health');
    if (h.data?.id !== 'koryphaios') throw new Error('Not a Koryphaios backend');
    const auth = await this.request<{ data: { bearerToken: string } }>('/api/auth/session', 'POST');
    const token = auth.data?.bearerToken;
    if (typeof token !== 'string' || !token.startsWith('Bearer '))
      throw new Error('Local authentication failed');
    this.bearer = token;
  }
  async close() {
    if (this.bearer) {
      try {
        await this.request('/api/auth/session', 'DELETE');
      } finally {
        this.bearer = '';
      }
    }
  }
  async start(workspace: string, title: string, prompt: string, model?: string) {
    const { data: s } = await this.request<KoryApiOperations['POST /api/sessions']['response']>(
      '/api/sessions',
      'POST',
      {
        workingDirectory: resolve(workspace),
        title,
      },
    );
    try {
      const turn = await this.submit(s.id, prompt, model, 'send');
      return { sessionId: s.id, ...turn };
    } catch (error) {
      throw new Error(`Session ${s.id} was created but admission failed: ${String(error)}`);
    }
  }
  private async submit(
    sessionId: string,
    content: string,
    model: string | undefined,
    action: Action,
    expectedRunId?: string,
  ) {
    const body: Message['input']['body'] = {
      sessionId,
      content,
      model,
      action,
      expectedRunId,
      clientMessageId: `cli_${crypto.randomUUID().replaceAll('-', '')}`,
    };
    return (await this.request<Message['response']>('/api/messages', 'POST', body)).data;
  }
  private async observedRun(sessionId: string) {
    const { run } = await this.state(sessionId);
    return run?.status === 'active' || run?.status === 'waiting'
      ? (run.runId ?? undefined)
      : undefined;
  }
  async send(sessionId: string, prompt: string, model?: string, action: Action = 'send') {
    // The server resolves 'send' against the chat preference and queue pause at admission.
    return this.submit(sessionId, prompt, model, action, await this.observedRun(sessionId));
  }
  async stop(sessionId: string) {
    const expectedRunId = await this.observedRun(sessionId);
    if (!expectedRunId) throw new Error('No active or waiting run to stop');
    return this.request<{ ok: true; message: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/cancel`,
      'POST',
      { expectedRunId },
    );
  }
  async state(sessionId: string) {
    const j = await this.request<Sessions>('/api/sessions');
    const session = j.data.find((s) => s.id === sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    return {
      sessionId,
      run: j.runStates.find((r) => r.sessionId === sessionId) ?? null,
      session,
    };
  }
}
function atomicJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(temp, path);
}
export async function main(argv = process.argv.slice(2)) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      url: { type: 'string', default: `http://127.0.0.1:${SERVER.PACKAGED_PORT}` },
      workspace: { type: 'string' },
      title: { type: 'string' },
      'prompt-file': { type: 'string' },
      model: { type: 'string' },
      receipt: { type: 'string' },
      'session-id': { type: 'string' },
    },
  });
  const action = positionals[0];
  const sendsPrompt =
    action === 'send' || action === 'steer' || action === 'queue' || action === 'interrupt';
  if (
    positionals.length !== 1 ||
    (!sendsPrompt && !['launch', 'status', 'messages', 'stop'].includes(action ?? ''))
  )
    throw new Error(
      'Usage: bun scripts/kory-agent.ts launch --workspace PATH --prompt-file FILE [--title TITLE --model PROVIDER:MODEL --receipt FILE] | status|messages|stop --session-id ID | send|steer|queue|interrupt --session-id ID --prompt-file FILE [--model PROVIDER:MODEL]',
    );
  if (action === 'launch' && !values.workspace) throw new Error('launch needs --workspace');
  if (action !== 'launch' && !values['session-id']) throw new Error('Supply --session-id');
  if ((sendsPrompt || action === 'launch') && !values['prompt-file'])
    throw new Error(`${action} needs --prompt-file`);
  if (!sendsPrompt && action !== 'launch' && values['prompt-file'])
    throw new Error(`${action} does not accept --prompt-file`);
  const client = new KoryAgentClient(values.url!);
  try {
    await client.connect();
    let result: unknown;
    if (action === 'launch')
      result = await client.start(
        values.workspace!,
        values.title ?? 'CLI agent',
        readFileSync(values['prompt-file']!, 'utf8'),
        values.model,
      );
    else if (sendsPrompt)
      result = await client.send(
        values['session-id']!,
        readFileSync(values['prompt-file']!, 'utf8'),
        values.model,
        action,
      );
    else if (action === 'status') result = await client.state(values['session-id']!);
    else if (action === 'stop') result = await client.stop(values['session-id']!);
    else
      result = (
        await client.request(`/api/messages/${encodeURIComponent(values['session-id']!)}?limit=200`)
      ).data;
    if (values.receipt) atomicJson(resolve(values.receipt), result);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await client.close();
  }
}
if (import.meta.main)
  main().catch((e) => {
    console.error(String(e));
    process.exitCode = 1;
  });
