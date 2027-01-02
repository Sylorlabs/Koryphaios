import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn(), error: vi.fn() }));
vi.mock('$lib/api.svelte', () => ({
  apiFetch: mocks.apiFetch,
  parseJsonResponse: (response: Response) => response.json(),
}));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/stores/toast.svelte', () => ({
  toastStore: { error: mocks.error, success: vi.fn(), info: vi.fn() },
}));
import McpServersSettings from './McpServersSettings.svelte';
import { mcpServersStore, type McpRegistrySearchResult } from '$lib/stores/mcp-servers.svelte';
import { mcpRegistryIconUrl } from '$lib/utils/mcp-registry-icon';

function entry(id: string, title = id): McpRegistrySearchResult {
  return {
    id,
    name: id,
    title,
    description: 'Synthetic catalog fixture',
    version: '1.0',
    websiteUrl: null,
    repositoryUrl: null,
    transport: 'sse',
    command: null,
    args: [],
    envVars: [],
    url: 'https://example.invalid/mcp',
    headerVars: [],
  };
}
const brave = entry('io.github.modelcontextprotocol/server-brave-search', 'Brave Search');
const rows = [brave, ...Array.from({ length: 14 }, (_, i) => entry('fixture-' + i, 'Server ' + i))];
function response(results: McpRegistrySearchResult[], nextCursor: string | null) {
  return Response.json({ ok: true, data: { results, nextCursor } });
}
beforeEach(() => {
  mcpServersStore.clearRegistry();
  mocks.apiFetch.mockReset();
  mocks.error.mockClear();
});
afterEach(() => {
  cleanup();
  mcpServersStore.clearRegistry();
});

it('opens the official blank catalog with more than ten entries, stable dedupe, brand icon, opaque pagination, and review before adding', async () => {
  mocks.apiFetch.mockImplementation((raw: string, init?: RequestInit) => {
    const url = new URL(raw, 'http://localhost');
    if (init?.method && init.method !== 'GET')
      throw new Error('Unexpected install or mutation: ' + raw);
    if (url.pathname === '/api/v1/mcp-servers' || url.pathname === '/api/v1/mcp-registry/featured')
      return Promise.resolve(Response.json({ ok: true, data: [] }));
    if (url.pathname !== '/api/v1/mcp-registry/search')
      throw new Error('Unexpected request ' + raw);
    if (url.searchParams.get('cursor') === 'cursor +/?')
      return Promise.resolve(response([rows[1], entry('new', 'Second page entry')], null));
    expect(url.searchParams.has('q')).toBe(false);
    return Promise.resolve(response([...rows, rows[1]], 'cursor +/?'));
  });
  render(McpServersSettings);
  await fireEvent.click((await screen.findAllByRole('button', { name: /browse registry/i }))[0]!);
  await screen.findByRole('heading', { name: 'Brave Search' });
  expect(mcpServersStore.registryResults).toHaveLength(15);
  const braveRow = screen.getByRole('heading', { name: 'Brave Search' }).closest('article')!;
  expect(braveRow.querySelector('img')?.getAttribute('src')).toBe(
    '/provider-icons/brave-color.svg',
  );
  expect(
    mcpRegistryIconUrl({ id: 'thirdparty/brave-search', websiteUrl: null, repositoryUrl: null }),
  ).toBe('');
  expect(screen.getByRole('heading', { name: 'Server 13' })).toBeTruthy();
  await fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  await screen.findByRole('heading', { name: 'Second page entry' });
  expect(mcpServersStore.registryResults.map((x) => x.id)).toEqual(['new']);
  expect(screen.queryByRole('heading', { name: 'Server 0' })).toBeNull();
  await fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
  await screen.findByRole('heading', { name: 'Brave Search' });
  expect(mcpServersStore.registryResults).toHaveLength(15);
  const browseRequests = mocks.apiFetch.mock.calls.filter(([u]) =>
    String(u).includes('/mcp-registry/search'),
  );
  expect(browseRequests).toHaveLength(2);
  const current = screen.getByRole('heading', { name: 'Brave Search' }).closest('article')!;
  await fireEvent.click(within(current).getByRole('button', { name: 'Add' }));
  await screen.findByRole('heading', { name: 'Add MCP server' });
  expect(mocks.apiFetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});

it('rejects stale query and stale page responses after a replacement search', async () => {
  let resolveOld: (v: Response) => void = () => {};
  let resolvePage: (v: Response) => void = () => {};
  mocks.apiFetch.mockImplementation((raw: string) => {
    const url = new URL(raw, 'http://localhost');
    if (url.searchParams.get('q') === 'old')
      return new Promise<Response>((resolve) => {
        resolveOld = resolve;
      });
    if (url.searchParams.get('cursor') === 'next')
      return new Promise<Response>((resolve) => {
        resolvePage = resolve;
      });
    if (url.searchParams.get('q') === 'new')
      return Promise.resolve(response([entry('new')], 'next'));
    return Promise.resolve(response([entry('final')], null));
  });
  const old = mcpServersStore.searchRegistry('old');
  await mcpServersStore.searchRegistry('new');
  resolveOld(response([entry('stale')], null));
  await old;
  expect(mcpServersStore.registryResults.map((x) => x.id)).toEqual(['new']);
  const stalePage = mcpServersStore.goToRegistryPage(2);
  await mcpServersStore.searchRegistry('final');
  resolvePage(response([entry('stale-page')], null));
  await stalePage;
  expect(mcpServersStore.registryResults.map((x) => x.id)).toEqual(['final']);
  expect(mcpServersStore.registryPage).toBe(1);
});

it('stops an upstream cursor cycle and dedupes across pages even for all-duplicate pages', async () => {
  mocks.apiFetch.mockImplementation((raw: string) => {
    const url = new URL(raw, 'http://localhost');
    return Promise.resolve(
      url.searchParams.has('cursor')
        ? response([entry('one')], 'repeat')
        : response([entry('one')], 'repeat'),
    );
  });
  await mcpServersStore.searchRegistry('');
  await mcpServersStore.goToRegistryPage(9);
  expect(mcpServersStore.registryPage).toBe(2);
  expect(mcpServersStore.registryLastPage).toBe(2);
  expect(mcpServersStore.registryResults).toEqual([]);
  expect(mcpServersStore.registryNextCursor).toBeNull();
  expect(mocks.apiFetch).toHaveBeenCalledTimes(2);
});
