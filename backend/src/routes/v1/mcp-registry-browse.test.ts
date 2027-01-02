import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { localAuth } from '../../auth/local-auth';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { mcpRegistryRoutes } from './mcp-registry';

const app = new Elysia().use(mcpRegistryRoutes);
const originalFetch = globalThis.fetch;
let calls: URL[] = [];
function item(id: string) {
  return {
    server: {
      name: 'io.github.fixture/' + id,
      title: id,
      remotes: [{ type: 'streamable-http', url: 'https://example.invalid/mcp' }],
    },
  };
}
beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    calls.push(url);
    if (
      url.origin !== 'https://registry.modelcontextprotocol.io' ||
      url.pathname !== '/v0.1/servers'
    )
      throw new Error('Unexpected request');
    return Response.json({
      servers: url.searchParams.has('cursor')
        ? [item('second')]
        : [...Array.from({ length: 15 }, (_, i) => item('server-' + i)), item('server-3')],
      metadata: { nextCursor: url.searchParams.has('cursor') ? null : 'cursor +/?' },
    });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});
function req(query: string, auth = true) {
  return new Request('http://localhost/api/v1/mcp-registry/search?' + query, {
    headers: auth ? { Authorization: buildLocalBearerToken(localAuth.createSession(['*'])) } : {},
  });
}
test('authenticated blank browse uses official latest catalog page and opaque cursor without installing anything', async () => {
  const unauthorized = await app.handle(req('q=', false));
  expect(unauthorized.status).toBe(401);
  expect(calls).toHaveLength(0);
  const first = await app.handle(req('q=&limit=20'));
  expect(first.status).toBe(200);
  const data = (
    (await first.json()) as { data: { results: Array<{ id: string }>; nextCursor: string } }
  ).data;
  expect(data.results).toHaveLength(15);
  expect(new Set(data.results.map((x) => x.id)).size).toBe(15);
  expect(data.nextCursor).toBe('cursor +/?');
  expect(calls[0]?.searchParams.has('search')).toBe(false);
  expect(calls[0]?.searchParams.get('version')).toBe('latest');
  expect(calls[0]?.searchParams.get('limit')).toBe('20');
  const next = await app.handle(req(new URLSearchParams({ cursor: data.nextCursor }).toString()));
  expect(next.status).toBe(200);
  expect(
    ((await next.json()) as { data: { results: Array<{ id: string }>; nextCursor: null } }).data,
  ).toMatchObject({ nextCursor: null, results: [{ id: 'io.github.fixture/second' }] });
  expect(calls[1]?.searchParams.get('cursor')).toBe('cursor +/?');
});

test('keyword search preserves bounded limit and exact query with latest version', async () => {
  const response = await app.handle(
    req(new URLSearchParams({ q: '  search & query  ', limit: '999' }).toString()),
  );
  expect(response.status).toBe(200);
  expect(calls[0]?.searchParams.get('search')).toBe('search & query');
  expect(calls[0]?.searchParams.get('limit')).toBe('50');
});
