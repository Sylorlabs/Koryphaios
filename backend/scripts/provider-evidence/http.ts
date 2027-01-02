import { createRequire } from 'node:module';
import type { ProviderConfig, ProviderName } from '@koryphaios/shared';
import { providerDefaultBaseUrl } from '../../src/providers/constants';
import { check } from './report';

export const marker = 'fixture-ok';
export const toolName = 'fixture_probe';
const key = 'synthetic-only';
export function config(name: ProviderName, endpoint?: string): ProviderConfig {
  const base: ProviderConfig = {
    name,
    disabled: false,
    selectedModels: [],
    hideModelSelector: false,
    apiKey: key,
    baseUrl: endpoint ?? providerDefaultBaseUrl(name) ?? undefined,
  };
  switch (name) {
    case 'copilot':
    case 'kimicode':
      return { ...base, apiKey: undefined, authToken: key };
    case 'local':
      return { ...base, baseUrl: endpoint ?? 'http://127.0.0.1:1234/v1' };
    case 'bedrock':
      return { ...base, awsRegion: 'us-east-1', authToken: key };
    case 'azure':
    case 'azurecognitive':
      return {
        ...base,
        baseUrl:
          'https://fixture.' + (name === 'azure' ? 'openai' : 'cognitiveservices') + '.azure.com',
        deployment: 'fixture-deployment',
      };
    case 'sapai':
      return {
        ...base,
        deployment: 'fixture-deployment',
        headers: { 'AI-Resource-Group': 'test' },
        apiKey: JSON.stringify({
          clientid: 'test',
          clientsecret: key,
          url: 'https://fixture.authentication.sap.hana.ondemand.com',
          serviceurls: { AI_API_URL: 'https://fixture.ai.us10.hana.ondemand.com' },
        }),
      };
    default:
      return base;
  }
}

export function modelFor(name: string) {
  if (name === 'github-models') return 'openai/gpt-test';
  if (['azure', 'azurecognitive', 'sapai'].includes(name)) return 'fixture-deployment';
  if (name === 'gitlab') return 'duo';
  return 'test-model';
}
function sse(events: unknown[], format: 'openai' | 'messages' | 'gemini' | 'responses' = 'openai') {
  const rows = events.map(
    (event) =>
      (format === 'messages' ? 'event: ' + (event as { type: string }).type + '\n' : '') +
      'data: ' +
      JSON.stringify(event) +
      (format === 'gemini' ? '\r\n\r\n' : '\n\n'),
  );
  if (format === 'openai') rows.push('data: [DONE]\n\n');
  return new Response(rows.join(''), { headers: { 'content-type': 'text/event-stream' } });
}

// Reuse the installed Bedrock SDK's event stream serializer. The adapter
// itself still signs the request and decodes binary frames.
function bedrock(events: unknown[]) {
  const requireSDK = createRequire(import.meta.resolve('@anthropic-ai/bedrock-sdk'));
  const { EventStreamMarshaller } = requireSDK('@smithy/eventstream-serde-node');
  const marshaller = new EventStreamMarshaller({
    utf8Encoder: (bytes: Uint8Array) => Buffer.from(bytes).toString(),
    utf8Decoder: (s: string) => Buffer.from(s),
  });
  const stream = marshaller.serialize(
    (async function* () {
      yield* events;
    })(),
    (event: unknown) => ({
      headers: {
        ':message-type': { type: 'string', value: 'event' },
        ':event-type': { type: 'string', value: 'chunk' },
        ':content-type': { type: 'string', value: 'application/json' },
      },
      body: Buffer.from(
        JSON.stringify({ bytes: Buffer.from(JSON.stringify(event)).toString('base64') }),
      ),
    }),
  );
  return new Response(stream, {
    headers: { 'content-type': 'application/vnd.amazon.eventstream' },
  });
}

function completion(path: string, call: number, beam: boolean) {
  const chunks = ['fixture-', 'ok'];
  const id = 'fixture_' + call;
  const args = JSON.stringify({ step: call });
  const parts = [args.slice(0, 5), args.slice(5)];
  if (path.endsWith('/messages') || path.endsWith('/invoke-with-response-stream')) {
    const frames = [
      {
        type: 'message_start',
        message: {
          id: 'm',
          type: 'message',
          role: 'assistant',
          model: 'test-model',
          content: [],
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: call
          ? { type: 'tool_use', name: toolName, id, input: {} }
          : { type: 'text', text: '' },
      },
      ...(call ? parts : chunks).map((text) => ({
        type: 'content_block_delta',
        index: 0,
        delta: call
          ? { type: 'input_json_delta', partial_json: text }
          : { type: 'text_delta', text },
      })),
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: call ? 'tool_use' : 'end_turn' },
        usage: { output_tokens: 5 },
      },
      { type: 'message_stop' },
    ];
    return path.endsWith('/messages') ? sse(frames, 'messages') : bedrock(frames);
  }
  if (path.includes('streamGenerateContent'))
    return sse(
      (call
        ? [
            {
              thoughtSignature: btoa('opaque-' + call),
              functionCall: { ...(call === 1 ? { id } : {}), name: toolName, args: { step: call } },
            },
          ]
        : chunks.map((text) => ({ text }))
      ).map((part, index) => ({
        candidates: [
          {
            content: { role: 'model', parts: [part] },
            ...(call || index ? { finishReason: 'STOP' } : {}),
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      })),
      'gemini',
    );
  if (path.endsWith('/responses')) {
    const item = { type: 'function_call', id: 'fc', call_id: id, name: toolName, arguments: args };
    return sse(
      [
        { type: 'response.created', response: { id: 'resp' } },
        ...(call
          ? [
              {
                type: 'response.output_item.added',
                output_index: 0,
                item: { ...item, arguments: '' },
              },
              ...parts.map((delta) => ({
                type: 'response.function_call_arguments.delta',
                item_id: 'fc',
                delta,
              })),
              { type: 'response.function_call_arguments.done', item_id: 'fc', arguments: args },
              { type: 'response.output_item.done', output_index: 0, item },
            ]
          : chunks.map((delta) => ({ type: 'response.output_text.delta', delta }))),
        {
          type: 'response.completed',
          response: {
            id: 'resp',
            status: 'completed',
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        },
      ],
      'responses',
    );
  }
  return sse([
    ...(beam && call ? [{ choices: [{ delta: { reasoning_content: 'fixture-thought' } }] }] : []),
    ...(call ? parts : chunks).map((text, i) => ({
      choices: [
        {
          index: 0,
          delta: call
            ? {
                tool_calls: [
                  {
                    index: 0,
                    ...(!i ? { id, type: 'function' } : {}),
                    function: { ...(!i ? { name: toolName } : {}), arguments: text },
                  },
                ],
              }
            : { content: text },
        },
      ],
    })),
    {
      choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    },
  ]);
}

// Only these fixed HTTPS endpoints are redirected to the loopback server.
// All other providers must use the public baseUrl option. The map is explicit
// so a request sent to another provider cannot receive a plausible reply.
export const pinnedHosts: Record<string, string[]> = {
  xai: ['api.x.ai'],
  openrouter: ['openrouter.ai'],
  unorouter: ['api.unorouter.com'],
  cline: ['api.cline.bot'],
  experientiallabs: ['api.experientiallabs.ai'],
  hundredmillionseek: ['100milionseek.top'],
  numes: ['api.numes.ai'],
  ccode: ['api.ccode.si'],
  coarena: ['coarena.ai'],
  crowllm: ['crowllm.com'],
  radeon: ['developer.amd.com.cn'],
  runcrate: ['api.runcrate.ai'],
  tokenharbor: ['tokenharbor.ai'],
  respan: ['api.respan.ai'],
  groq: ['api.groq.com'],
  commandcode: ['api.commandcode.ai'],
  copilot: ['api.github.com', 'api.githubcopilot.com'],
  'codex-auth': ['api.openai.com'],
  kilocode: ['api.kilo.ai'],
  azure: ['fixture.openai.azure.com'],
  bedrock: ['bedrock-runtime.us-east-1.amazonaws.com'],
  opencodego: ['opencode.ai'],
  azurecognitive: ['fixture.cognitiveservices.azure.com'],
  sapai: [
    'fixture.ai.us10.hana.ondemand.com',
    'fixture.authentication.sap.hana.ondemand.com',
    'fixture.inference.ai.us10.hana.ondemand.com',
  ],
  gitlab: ['gitlab.com'],
  mem0: ['api.mem0.ai'],
};

export class Endpoint {
  constructor(private readonly provider?: string) {}
  readonly forwardedHosts = new Set<string>();
  allows(url: URL) {
    return (
      url.protocol === 'https:' &&
      (this.forwardedHosts.has(url.host) || !!pinnedHosts[this.provider ?? '']?.includes(url.host))
    );
  }
  inputs: string[] = [];
  call = 0;
  reject = false;
  hold = false;
  cancelled = false;
  async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (url.host === 'models.dev') return Response.json({});
    if (path.endsWith('/copilot_internal/v2/token'))
      return Response.json({ token: key, expires_at: Math.floor(Date.now() / 1000) + 3600 });
    if (path.endsWith('/oauth/token'))
      return Response.json({ access_token: key, token_type: 'bearer', expires_in: 3600 });
    if (path.endsWith('/lm/deployments/fixture-deployment'))
      return Response.json({
        id: 'fixture-deployment',
        status: 'RUNNING',
        deploymentUrl:
          'https://fixture.inference.ai.us10.hana.ondemand.com/v2/inference/deployments/fixture-deployment',
      });
    if (path.endsWith('/models') || path === '/api/tags')
      return Response.json({ object: 'list', data: [{ id: 'test-model' }], models: [] });
    if (path.endsWith('/archive')) return Response.json({ id: 'thread', archived: true });
    if (path.endsWith('/threads/thread/stream'))
      return new Response(
        'event: assistant\ndata: {"callId":"call","text":"fixture-ok"}\n\nevent: done\ndata: {}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    if (
      request.method !== 'POST' ||
      !/(\/(messages|chat\/completions|invoke-with-response-stream|responses|sessions|threads)|:streamGenerateContent)$/.test(
        path,
      )
    )
      return Response.json({ error: 'unexpected endpoint' }, { status: 418 });
    const body = await request.text();
    this.inputs.push(body);
    if (this.reject)
      return Response.json(
        { error: { message: 'bad fixture input', type: 'invalid_request_error' } },
        { status: 403 },
      );
    const reply = this.call
      ? '<<TOOL_CALL>>' +
        JSON.stringify({ tool: toolName, arguments: { step: this.call } }) +
        '<<END_TOOL_CALL>>'
      : marker;
    if (path.endsWith('/threads')) return Response.json({ id: 'thread' });
    if (path.endsWith('/sessions'))
      return sse(
        [
          { object: 'session', id: 'session', status: 'in_progress' },
          { type: 'agent.message', sequence: 2, content: [{ type: 'text', text: reply }] },
          { object: 'session', id: 'session', status: 'completed' },
        ],
        'responses',
      );
    if (this.provider === 'gitlab') return Response.json(reply, { status: 201 });
    if (this.hold) {
      const first = path.includes('streamGenerateContent')
        ? 'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"first"}]}}]}\r\n\r\n'
        : path.endsWith('/messages')
          ? 'event: message_start\ndata: {"type":"message_start","message":{"id":"m","type":"message","role":"assistant","model":"test-model","content":[],"usage":{"input_tokens":10,"output_tokens":0}}}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"first"}}\n\n'
          : 'data: {"choices":[{"index":0,"delta":{"content":"first"}}]}\n\n';
      const stopped = () => {
        this.cancelled = true;
      };
      request.signal.addEventListener('abort', stopped, { once: true });
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(first));
          },
          cancel: stopped,
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    return completion(path, this.call, this.provider === 'beam');
  }
}

// Install before importing adapters. SDKs that capture fetch on construction
// must also hit this gate. Only the fixture server's exact origin can be dialled.
export function closedTransport(localFetch: typeof fetch) {
  let current: Endpoint | undefined;
  let origin: string | undefined;
  const fetchFixture = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const target = new URL(request.url);
    if (origin && current?.allows(target)) {
      // Never resolve the upstream hostname. Replacing the origin by
      // concatenation also keeps paths beginning with // on loopback.
      const local = new Request(origin + target.pathname + target.search, {
        method: request.method,
        headers: request.headers,
        signal: request.signal,
        body: request.body ? await request.arrayBuffer() : undefined,
        redirect: 'error',
      });
      check(new URL(local.url).origin === origin, 'URL escaped loopback transport');
      return localFetch(local);
    }
    if (origin && target.origin === origin) return localFetch(request, { redirect: 'error' });
    if (!origin && current) return current.answer(request);
    return Response.json({ error: 'network disabled' }, { status: 403 });
  };
  globalThis.fetch = fetchFixture as typeof fetch;
  return async (fixture: Endpoint, loopback: boolean, run: (base?: string) => Promise<void>) => {
    check(!current, 'Overlapping endpoint fixtures');
    current = fixture;
    const server = loopback
      ? Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => fixture.answer(request) })
      : undefined;
    origin = server?.url.origin;
    try {
      await run(origin);
    } finally {
      current = undefined;
      origin = undefined;
      server?.stop(true);
    }
  };
}
export type FixtureServer = ReturnType<typeof closedTransport>;

// Text echoes cannot prove a Gemini tool round trip. Require the model call
// and its function response to be separate, correctly ordered content parts.
export function verifyGemini(body: string, count: number) {
  const { tools, contents } = JSON.parse(body);
  const declaration = tools?.[0]?.functionDeclarations?.[0];
  const parameters = declaration?.parametersJsonSchema ?? declaration?.parameters;
  check(
    declaration?.name === toolName &&
      parameters?.properties?.step?.type?.toLowerCase() === 'integer',
    'Missing Gemini function declaration or schema',
  );
  check(contents?.length === count * 2 + 1, 'Unexpected Gemini history length');
  for (let step = 1; step <= count; step++) {
    const model = contents[step * 2 - 1];
    const response = contents[step * 2];
    const call = model.parts?.[0]?.functionCall;
    const result = response.parts?.[0]?.functionResponse;
    check(
      model.role === 'model' &&
        model.parts?.[0]?.thoughtSignature === btoa('opaque-' + step) &&
        call?.id === (step === 1 ? 'fixture_1' : undefined) &&
        result?.id === call?.id &&
        call?.name === toolName &&
        call.args?.step === step &&
        ['user', 'function'].includes(response.role) &&
        result?.name === toolName &&
        JSON.stringify(result.response ?? {}).includes('result-' + step),
      'Missing or mismatched Gemini function call and response',
    );
  }
}
