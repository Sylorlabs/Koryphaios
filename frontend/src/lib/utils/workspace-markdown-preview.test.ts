import { expect, it, vi } from 'vitest';
import { requestMarkdownPreview, markdownPreviewOwner } from './workspace-markdown-preview';
const mocked = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('$lib/api.svelte', () => ({
  apiFetch: mocked.fetch,
  parseJsonResponse: (response: Response) => response.json(),
}));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
it('pins the request to the originating chat and provides a Markdown File', async () => {
  mocked.fetch.mockResolvedValueOnce(
    new Response(JSON.stringify({ ok: true, data: { name: 'readme.md', content: '# hi' } })),
  );
  const onFile = vi.fn();
  await requestMarkdownPreview('/work/readme.md', 'chat-a', {
    getActiveSession: () => 'chat-a',
    onFile,
  });
  expect(mocked.fetch).toHaveBeenLastCalledWith(
    '/api/workspace/markdown-preview',
    expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ 'X-Koryphaios-Session': 'chat-a' }),
      body: JSON.stringify({ path: '/work/readme.md' }),
    }),
  );
  const file = onFile.mock.calls[0]?.[0] as File;
  expect(file.name).toBe('readme.md');
  expect(await file.text()).toBe('# hi');
});
it('never leaks a response into a different active chat', async () => {
  mocked.fetch.mockResolvedValueOnce(
    new Response(JSON.stringify({ ok: true, data: { name: 'readme.md', content: 'A only' } })),
  );
  const onFile = vi.fn();
  await requestMarkdownPreview('readme.md', 'chat-a', { getActiveSession: () => 'chat-b', onFile });
  expect(onFile).not.toHaveBeenCalled();
});
it('reports a refused workspace file without opening anything', async () => {
  mocked.fetch.mockResolvedValueOnce(
    new Response(JSON.stringify({ ok: false, error: 'Not found' }), { status: 404 }),
  );
  const onFile = vi.fn();
  await expect(
    requestMarkdownPreview('elsewhere.md', 'chat-a', { getActiveSession: () => 'chat-a', onFile }),
  ).rejects.toThrow('Not found');
  expect(onFile).not.toHaveBeenCalled();
});

it('binds a side-chat link to the visible child checkout and refuses a late response after tab switch', () => {
  const pane = document.createElement('div');
  pane.dataset.koryPreviewSession = 'side-child';
  const anchor = document.createElement('a');
  pane.append(anchor);
  document.body.append(pane);
  let host = 'main';
  const owner = markdownPreviewOwner(anchor, () => host);
  expect(owner()).toBe('side-child');
  pane.hidden = true;
  expect(owner()).toBe('');
  pane.hidden = false;
  host = 'different-main';
  expect(owner()).toBe('');
  pane.remove();
});
