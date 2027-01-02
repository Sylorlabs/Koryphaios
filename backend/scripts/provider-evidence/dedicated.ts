import {
  resolveCapabilityConfig,
  type CapabilityAdapter,
} from '../../src/providers/capabilities/registry';
import { Endpoint, type FixtureServer } from './http';
import { check, observe, type Route } from './report';

export async function runDedicated(
  route: Route,
  service: CapabilityAdapter,
  server: FixtureServer,
) {
  route.offlineTransport = ['mem0', 'luma', 'klingai', 'replicate'].includes(route.name)
    ? 'loopback via fetch routing'
    : 'loopback via baseUrl';
  const settings = (origin?: string) =>
    resolveCapabilityConfig(service, {
      apiKey: 'test-only',
      baseUrl: origin ? origin + new URL(service.defaultBaseUrl).pathname : undefined,
    });
  for (const layer of ['simulation', 'offline'] as const) {
    await observe(route, layer, 'service', 'credential-rejection', async (trace) => {
      const fixture = new Endpoint(route.name);
      fixture.answer = async (req) => {
        trace.push(req.method === 'GET' ? 'read' : 'submit');
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      };
      await server(fixture, layer === 'offline', async (origin) => {
        const result = await service.verify(settings(origin), AbortSignal.timeout(5000));
        check(
          trace.length === 1 && !result.ok && result.credentialProblem === true,
          'Missing provider credential rejection',
        );
        trace.push('rejected');
      });
    });
    for (const capability of service.capabilities) {
      await observe(route, layer, 'service', capability, async (trace) => {
        const fixture = new Endpoint(route.name);
        const signal = AbortSignal.timeout(5000);
        const type =
          capability === 'audio'
            ? route.name === 'lmnt'
              ? 'audio/mpeg'
              : 'audio/wav'
            : capability === 'video'
              ? 'video/mp4'
              : route.name === 'prodia'
                ? 'image/jpeg'
                : 'image/png';
        const bytes = new Uint8Array([1, 2, 3]);
        const url = 'https://assets.invalid/fixture';
        if (['luma', 'replicate', 'klingai'].includes(route.name))
          fixture.forwardedHosts.add('assets.invalid');
        fixture.answer = async (request) => {
          const path = new URL(request.url).pathname;
          const download = path === '/fixture';
          const get = request.method === 'GET';
          trace.push(download ? 'download' : get ? 'read' : 'submit');
          if (download || route.name === 'prodia' || route.name === 'lmnt')
            return new Response(bytes, { headers: { 'content-type': type } });
          if (capability === 'embedding')
            return Response.json({
              data: [
                { index: 1, embedding: [0, 1] },
                { index: 0, embedding: [1, 0] },
              ],
            });
          if (capability === 'rerank')
            return Response.json({ data: [{ index: 1, relevance_score: 0.9 }] });
          if (route.name === 'letta' && path.endsWith('/agents/fixture-user/passages'))
            return Response.json({ items: [{ id: 'id', text: 'ok' }] });
          if (route.name === 'mem0' && !get) {
            const body = (await request.json()) as { filters: unknown };
            if (JSON.stringify(body.filters)?.includes('fixture-user'))
              return Response.json({ results: [{ id: 'id', memory: 'ok' }] });
          }
          if (route.name === 'luma')
            return Response.json(
              get ? { state: 'completed', assets: { [capability]: url } } : { id: 'job' },
            );
          if (route.name === 'klingai')
            return Response.json({
              code: 0,
              data: get
                ? { task_status: 'succeed', task_result: { [capability + 's']: [{ url }] } }
                : { task_id: 'job' },
            });
          if (route.name === 'replicate')
            return Response.json({
              id: 'job',
              status: get ? 'succeeded' : 'processing',
              output: get ? url : undefined,
            });
          return Response.json({}, { status: 403 });
        };
        await server(fixture, layer === 'offline', async (origin) => {
          const config = settings(origin);
          const model =
            route.name === 'replicate'
              ? 'owner/model'
              : capability === 'video'
                ? 'wan2-7'
                : 'flux-2.klein';
          if (capability === 'memory') {
            const records = await service.memory!.search(
              config,
              { scope: 'fixture-user', query: 'query' },
              signal,
            );
            check(
              records.length === 1 && records[0].text === 'ok',
              'Memory scope or response mismatch',
            );
          } else if (capability === 'embedding') {
            const vectors = await service.embed!({
              config,
              signal,
              model: 'voyage-3',
              inputs: ['first', 'second'],
            });
            check(JSON.stringify(vectors) === '[[1,0],[0,1]]', 'Embedding order changed');
          } else if (capability === 'rerank') {
            const ranking = await service.rerank!({
              config,
              signal,
              model: 'rerank-3',
              query: 'test',
              documents: ['a', 'b'],
            });
            check(
              ranking.length === 1 && ranking[0].index === 1 && ranking[0].relevanceScore === 0.9,
              'Rerank output changed',
            );
          } else {
            const media =
              capability === 'audio'
                ? await service.synthesize!({
                    config,
                    signal,
                    model: route.name === 'lmnt' ? 'blizzard' : model,
                    text: 'test',
                    voice: 'leah',
                  })
                : await service.generate!({
                    config,
                    signal,
                    model,
                    capability,
                    options: {},
                    prompt: 'test',
                    timeoutMs: 5000,
                  });
            check(
              media.capability === capability &&
                media.mimeType === type &&
                media.dataBase64 === 'AQID',
              'Missing or incorrect asset bytes',
            );
            if (['luma', 'replicate', 'klingai'].includes(route.name))
              check(
                trace.join() === 'submit,read,download',
                'Expected submit, poll and asset fetch',
              );
          }
        });
      });
    }
  }
}
export async function runVoice(route: Route, server: FixtureServer) {
  const { setContext } = await import('../../src/context');
  const { saveVoiceSettings, DEFAULT_VOICE_SETTINGS, transcribeRecording, synthesizeCloud } =
    await import('../../src/voice/voice-service');
  const provider = route.name;
  route.adapter = 'voice/voice-service';
  route.offlineTransport = 'loopback via baseUrl';
  for (const layer of ['simulation', 'offline'] as const) {
    const fixture = new Endpoint(route.name);
    await server(fixture, layer === 'offline', async (origin) => {
      setContext({
        providers: {
          getConfigs: () => ({
            [provider]: { apiKey: 'test', baseUrl: origin ?? 'https://voice.invalid' },
          }),
        },
      } as never);
      const modelId = provider === 'deepgram' ? 'nova-3' : 'universal-2';
      await saveVoiceSettings({
        ...DEFAULT_VOICE_SETTINGS,
        input: { provider, modelId, language: 'en' },
      });

      await observe(route, layer, 'service', 'transcription', async (trace) => {
        fixture.answer = async (request) => {
          const path = new URL(request.url).pathname;
          if (path.endsWith('/listen')) {
            trace.push('listen');
            return Response.json({
              results: { channels: [{ alternatives: [{ transcript: 'fixture' }] }] },
            });
          }
          if (path.endsWith('/upload')) {
            trace.push('upload');
            return Response.json({ upload_url: (origin ?? 'https://voice.invalid') + '/clip' });
          }
          if (path.endsWith('/transcript')) {
            trace.push('create');
            return Response.json({ id: 'job' });
          }
          if (path.endsWith('/transcript/job')) {
            trace.push('poll');
            return Response.json({ status: 'completed', text: 'fixture' });
          }
          return new Response(null, { status: 403 });
        };
        const output = await transcribeRecording({ audioBase64: 'AQID', mimeType: 'audio/wav' });
        check(
          output.text === 'fixture' &&
            output.provider === provider &&
            trace.join() === (provider === 'deepgram' ? 'listen' : 'upload,create,poll'),
          'Unexpected transcription or request sequence',
        );
      });
      if (provider === 'deepgram')
        await observe(route, layer, 'service', 'synthesis', async (trace) => {
          fixture.answer = async (request) => {
            check(new URL(request.url).pathname.endsWith('/speak'), 'Wrong speech endpoint');
            trace.push('speak');
            return new Response(new Uint8Array([1, 2, 3]), {
              headers: { 'content-type': 'audio/mpeg' },
            });
          };
          const result = await synthesizeCloud({
            provider,
            modelId: 'aura-asteria-en',
            text: 'test',
          });
          check(
            result.provider === provider && result.audioBase64 === 'AQID',
            'Wrong speech bytes',
          );
        });
    });
  }
}
