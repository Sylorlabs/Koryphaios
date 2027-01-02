import { validateRequest } from './smoke-transport';

const {
  KORY_EVIDENCE_ORIGIN: origin,
  KORY_EVIDENCE_MODEL: model,
  KORY_EVIDENCE_PROVIDER: provider,
  KORY_EVIDENCE_MOCK: mock,
} = process.env;
if (!origin || !model || !provider || (mock && !/^http:\/\/127\.0\.0\.1:\d+$/.test(mock)))
  throw new Error('Invalid smoke transport');
const original = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const inference = await validateRequest(request, origin, model, provider);
  const url = new URL(request.url);
  const response = await original(mock ? mock + url.pathname + url.search : request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body ? await request.arrayBuffer() : undefined,
    signal: request.signal,
    redirect: 'error',
  });
  if (inference && response.ok) process.send?.('inference');
  return response;
}) as typeof fetch;
