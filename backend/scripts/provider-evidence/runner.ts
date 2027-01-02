import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROVIDER_MANIFEST, type ProviderConfig } from '@koryphaios/shared';
import { check, layers, observe, record, type Route } from './report';

if (!process.env.KORY_EVIDENCE_SCRATCH || process.env.KORY_EVIDENCE_SCRATCH !== process.env.HOME)
  throw new Error('Start through the evidence launcher');
const nativeFetch = globalThis.fetch;
globalThis.fetch = (async () =>
  Response.json({ error: 'network disabled' }, { status: 403 })) as unknown as typeof fetch;
const { Endpoint, closedTransport, config } = await import('./http');
const server = closedTransport(nativeFetch);
const { installWorkBuddy } = await import('./workbuddy');
const runWorkBuddy = await installWorkBuddy(process.env.KORY_EVIDENCE_SCRATCH);
const { runHttp } = await import('./scenarios');
const { createProviderInstance } = await import('../../src/providers/provider-factory');
const { HOPLITE_DELEGATION_NOT_AVAILABLE } = await import('../../src/providers/hoplite');
const { lifecycleCapabilities } = await import('../../src/providers/types');
const { getCliAdapterCompatibility } = await import('../../src/providers/cli-compatibility');
const {
  UNSUPPORTED_CHAT_PROVIDER_NAMES,
  DEDICATED_CAPABILITY_PROVIDER_NAMES,
  unavailableProviderReason,
  CLI_HARNESS_PROVIDERS,
  MANAGED_CLI_PROVIDERS,
} = await import('../../src/providers/provider-taxonomy');
const { getCapabilityAdapter } = await import('../../src/providers/capabilities/registry');
const { initDb } = await import('../../src/db');
await initDb();
const scratch = process.env.KORY_EVIDENCE_SCRATCH;
const { AcpAgentProvider } = await import('../../src/providers/acp/provider');
const { BuiltinAcpCliProvider } = await import('../../src/providers/acp/builtin-cli-provider');
const { runDedicated, runVoice } = await import('./dedicated');
const { runCli } = await import('./cli');
const { runFreebuff } = await import('./freebuff');
const { runRelay } = await import('./relay');
const { runAcp } = await import('./acp');
const direct = join(scratch, 'direct');
mkdirSync(direct);
process.env.KORY_CHATGPT_DIRECT_HOME = direct;
writeFileSync(
  join(direct, 'credentials.json'),
  JSON.stringify({
    version: 1,
    records: [
      {
        subject: 'test',
        client_id: 'fixture',
        ext_agent_host_id: 'test',
        scopes: ['chatgpt.tokens.use.direct'],
        access_token: 'fixture',
        expires_at: Date.now() + 3600000,
      },
    ],
  }),
  { mode: 0o600 },
);
const transports: Record<string, string> = {
  anthropic: 'Anthropic Messages',
  bedrock: 'Bedrock event stream',
  google: 'Gemini',
  vertexai: 'Gemini on Vertex AI',
  aistudio: 'Gemini',
  gitlab: 'GitLab Duo',
  notion: 'Notion sessions',
  capy: 'Capy threads',
  hoplite: 'Hoplite projects',
  codebuff: 'Codebuff SDK',
  'codex-auth': 'Responses',
  deepgram: 'speech',
  assemblyai: 'speech',
};
const routes: Route[] = [];
let sdkProvider: import('../../src/providers/types').Provider | undefined;
const cases: ProviderConfig[] = PROVIDER_MANIFEST.map(({ name }) => config(name));
for (const kind of ['openai', 'anthropic', 'gemini'] as const)
  cases.push({
    name: 'custom:' + kind,
    disabled: false,
    kind,
    custom: true,
    apiKey: 'fixture',
    baseUrl: 'https://test.invalid',
  });
cases.push({
  name: 'acp:fixture',
  disabled: false,
  acpAgent: {
    id: 'fixture',
    label: 'Test',
    command: process.execPath,
    args: [join(scratch, 'agent.cjs')],
    envNames: [],
    cwdPolicy: 'workspace',
    permissionProfile: 'bridge-only',
    source: 'manual',
    probe: { ok: true, checkedAt: Date.now(), protocolVersion: 1, models: [] },
  },
});
for (const providerConfig of cases) {
  const { name } = providerConfig;
  const nonChat = UNSUPPORTED_CHAT_PROVIDER_NAMES.has(name) || name === 'hoplite';
  const service = getCapabilityAdapter(name);
  const cli =
    !!providerConfig.acpAgent || CLI_HARNESS_PROVIDERS.has(name) || MANAGED_CLI_PROVIDERS.has(name);
  const transport = providerConfig.acpAgent
    ? 'ACP v1 stdio'
    : (providerConfig.kind ??
      (name === 'codex'
        ? 'App-server JSON-RPC or exec --json'
        : (getCliAdapterCompatibility(name)?.transport ??
          transports[name] ??
          service?.capabilities.join('/') ??
          (nonChat ? 'No chat surface' : 'Chat Completions'))));
  const route: Route = { name, transport, nonChat, adapter: 'none', results: [] };
  routes.push(route);
  try {
    // The enabled Freebuff constructor would probe the host container runtime.
    const adapter = createProviderInstance(
      name,
      name === 'freebuff' ? { ...providerConfig, disabled: true } : providerConfig,
      new Set(),
    );
    route.adapter =
      adapter?.constructor.name ?? (service ? 'capabilities/adapters/' + service.provider : 'none');
    if (adapter) route.declared = lifecycleCapabilities(adapter);
    if (UNSUPPORTED_CHAT_PROVIDER_NAMES.has(name))
      check(!adapter, 'Dedicated provider exposed a chat adapter');
    else check(adapter && adapter.name === name, 'Adapter missing or registry identity mismatch');
    const unavailable = unavailableProviderReason(name);
    if (unavailable)
      for (const layer of layers)
        record(route, {
          layer,
          role: 'service',
          scenario: 'dedicated adapter',
          outcome: 'unsupported',
          reason: unavailable,
        });
    if (name === 'hoplite' && adapter) {
      const { HopliteClient } = await import('../../src/providers/hoplite-client');
      route.offlineTransport = 'loopback via fetch routing';
      for (const layer of ['simulation', 'offline'] as const) {
        await observe(route, layer, 'service', 'delegation-refused', async (trace) => {
          const key = 'synthetic-hop';
          const endpoint = new Endpoint('hoplite');
          endpoint.forwardedHosts.add('api.hoplite.sh');
          let requests = 0;
          endpoint.answer = async (request) => {
            requests++;
            if (
              request.method !== 'GET' ||
              new URL(request.url).pathname !== '/api/projects' ||
              request.headers.get('X-Api-Key') !== key
            )
              return new Response(null, { status: 403 });
            return Response.json({ ok: true, projects: [{ id: 'fixture' }] });
          };
          await server(endpoint, layer === 'offline', async () => {
            const projects = await new HopliteClient({ apiKey: key }).listProjects();
            check(
              projects.length === 1 && projects[0].id === 'fixture',
              'Hoplite project catalog failed',
            );
            trace.push('projects');
            const events = await Array.fromAsync(
              adapter.streamResponse({
                model: 'test',
                systemPrompt: '',
                messages: [{ role: 'user', content: 'probe-A' }],
              }),
            );
            trace.push(...events.map((e) => e.type));
            check(
              requests === 1 &&
                !adapter.isAvailable() &&
                events.length === 1 &&
                events[0].type === 'error' &&
                events[0].error === HOPLITE_DELEGATION_NOT_AVAILABLE,
              'Hoplite unexpectedly accepted a delegated turn',
            );
          });
        });
      }
      for (const layer of layers)
        record(route, {
          layer,
          role: 'service',
          scenario: 'delegated thread',
          outcome: 'unsupported',
          reason: 'Hoplite adapter explicitly refuses delegation',
        });
    }
    if (
      nonChat &&
      DEDICATED_CAPABILITY_PROVIDER_NAMES.has(name) &&
      !['assemblyai', 'deepgram', 'hoplite'].includes(name)
    )
      check(service, 'Missing dedicated adapter');
    if (service) await runDedicated(route, service, server);
    if (adapter && name === 'workbuddy-desktop') await runWorkBuddy(route, adapter);
    if (adapter && name === 'freebuff') await runFreebuff(route, scratch);
    if (adapter && name === 'codebuff') sdkProvider = adapter;
    if (cli && adapter) await runCli(route, adapter, scratch);
    if (
      adapter instanceof BuiltinAcpCliProvider ||
      adapter instanceof AcpAgentProvider ||
      (adapter && ['opencode', 'devin'].includes(name))
    )
      await runAcp(route, adapter, scratch);
    if (!nonChat && adapter && !cli && name !== 'codebuff') {
      await runHttp(route, adapter, server, 'simulation');
      await runHttp(route, adapter, server, 'offline');
    }
  } catch {
    record(route, {
      scenario: 'adapter',
      layer: 'simulation',
      role: 'transport',
      outcome: 'failed',
      reason: 'Adapter absent, mismatched or could not be exercised',
    });
  }
}
await runRelay(routes, server);
const { runLinked } = await import('./linked');
await runLinked(routes, server, scratch);
for (const route of routes)
  if (['assemblyai', 'deepgram'].includes(route.name)) await runVoice(route, server);
if (sdkProvider) {
  const { runCodebuff } = await import('./codebuff');
  await runCodebuff(
    routes.find((r) => r.name === 'codebuff')!,
    sdkProvider,
    server,
  );
}
writeFileSync(join(scratch, 'matrix.json'), JSON.stringify(routes));
process.exit(0);
