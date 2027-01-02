import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSearchTool, isDuckDuckGoChallengePage } from '../web';
import { DEFAULT_AGENT_SETTINGS } from '../../agent-settings';
import type { ToolContext } from '../registry';

const context: ToolContext = {
  sessionId: 'web-search-test',
  workingDirectory: process.cwd(),
};

const DDG_RESULTS_HTML = `
<html><body>
  <div class="result__body">
    <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdoc&rut=1">Example Doc</a>
    <span class="result__snippet">A helpful result snippet.</span>
  </div>
</body></html>
`;

const DDG_EMPTY_HTML = `<html><body><div class="no-results">No results.</div></body></html>`;

const DDG_CHALLENGE_HTML = `
<html><body>
  <div class="anomaly-modal__modal">
    <form id="challenge-form">Unfortunately, bots use DuckDuckGo too.</form>
  </div>
</body></html>
`;

function mockFetch(html: string, status = 200): typeof fetch {
  return (async () =>
    new Response(html, {
      status,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })) as unknown as typeof fetch;
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('WebSearchTool host routing', () => {
  it('default settings preserve fallback and multi-source research', () => {
    expect(DEFAULT_AGENT_SETTINGS.localWebSearch).toBe('fallback');
    expect(DEFAULT_AGENT_SETTINGS.multiSourceResearch).toBe(true);
    expect(DEFAULT_AGENT_SETTINGS.autoCompactThreshold).toBe(80);
  });
  it('settings unavailable refuses both routes; uncited native callback cannot count as success', async () => {
    let native = 0,
      local = 0;
    const nativeSearch = async () => {
      native++;
      return 'Uncited text';
    };
    const fetchImpl = (async () => {
      local++;
      return new Response(DDG_RESULTS_HTML);
    }) as typeof fetch;
    const unavailable = new WebSearchTool(nativeSearch, {
      resolveMode: () => {
        throw Error('missing settings');
      },
      fetchImpl,
    });
    expect(
      (
        await unavailable.run(context, {
          id: 'unavailable',
          name: 'web_search',
          input: { query: 'fixture' },
        })
      ).isError,
    ).toBe(true);
    expect([native, local]).toEqual([0, 0]);
    const fallback = new WebSearchTool(nativeSearch, { resolveMode: () => 'fallback', fetchImpl });
    expect(
      (
        await fallback.run(context, {
          id: 'uncited',
          name: 'web_search',
          input: { query: 'fixture' },
        })
      ).output,
    ).toContain('https://example.com/doc');
    expect([native, local]).toEqual([1, 1]);
  });

  it('prefers an eligible connected CLI result in fallback mode without hitting local fetch', async () => {
    let received = '';
    let localFetchCalled = false;
    const controller = new AbortController();
    const signalContext = { ...context, signal: controller.signal };
    let receivedSignal: AbortSignal | undefined;
    const tool = new WebSearchTool(
      async ({ query, maxResults, context: receivedContext }) => {
        received = `${query}:${maxResults}`;
        receivedSignal = receivedContext.signal;
        return 'Provider: grok\n\nExample — https://example.com';
      },
      {
        resolveMode: () => 'fallback',
        fetchImpl: (async () => {
          localFetchCalled = true;
          return new Response(DDG_RESULTS_HTML, { status: 200 });
        }) as unknown as typeof fetch,
      },
    );
    const result = await tool.run(signalContext, {
      id: 'search-1',
      name: 'web_search',
      input: { query: 'current example', maxResults: 3 },
    });

    expect(received).toBe('current example:3');
    expect(receivedSignal).toBe(controller.signal);
    expect(localFetchCalled).toBe(false);
    expect(result.isError).toBe(false);
    expect(result.output).toContain('connected provider-native research');
    expect(result.output).toContain('https://example.com');
  });

  it('falls back to local DuckDuckGo search in fallback mode when CLI returns null', async () => {
    let cliCalled = false;
    let fetchCalled = false;
    const tool = new WebSearchTool(
      async () => {
        cliCalled = true;
        return null;
      },
      {
        resolveMode: () => 'fallback',
        fetchImpl: (async () => {
          fetchCalled = true;
          return new Response(DDG_RESULTS_HTML, { status: 200 });
        }) as unknown as typeof fetch,
      },
    );

    const result = await tool.run(context, {
      id: 'search-fallback-null',
      name: 'web_search',
      input: { query: 'example docs' },
    });

    expect(cliCalled).toBe(true);
    expect(fetchCalled).toBe(true);
    expect(result.isError).toBe(false);
    expect(result.output).toContain('Example Doc');
    expect(result.output).toContain('https://example.com/doc');
  });

  it('falls back to local DuckDuckGo search in fallback mode when CLI throws', async () => {
    let fetchCalled = false;
    const tool = new WebSearchTool(
      async () => {
        throw new Error('cli timed out');
      },
      {
        resolveMode: () => 'fallback',
        fetchImpl: (async () => {
          fetchCalled = true;
          return new Response(DDG_RESULTS_HTML, { status: 200 });
        }) as unknown as typeof fetch,
      },
    );

    const result = await tool.run(context, {
      id: 'search-fallback-throw',
      name: 'web_search',
      input: { query: 'example docs' },
    });

    expect(fetchCalled).toBe(true);
    expect(result.isError).toBe(false);
    expect(result.output).toContain('https://example.com/doc');
  });

  it('does not fall back to local search after abort', async () => {
    const controller = new AbortController();
    let fetchCalled = false;
    const tool = new WebSearchTool(
      async () => {
        controller.abort();
        throw new Error('aborted');
      },
      {
        resolveMode: () => 'fallback',
        fetchImpl: (async () => {
          fetchCalled = true;
          return new Response(DDG_RESULTS_HTML, { status: 200 });
        }) as unknown as typeof fetch,
      },
    );

    const result = await tool.run(
      { ...context, signal: controller.signal },
      {
        id: 'search-abort',
        name: 'web_search',
        input: { query: 'example docs' },
      },
    );

    expect(fetchCalled).toBe(false);
    expect(result.isError).toBe(true);
  });

  it('uses connected CLI research in off mode while never calling local DuckDuckGo', async () => {
    let fetchCalled = false;
    const tool = new WebSearchTool(async () => 'Provider: claude\n\nResult — https://example.org', {
      resolveMode: () => 'off',
      fetchImpl: (async () => {
        fetchCalled = true;
        return new Response(DDG_RESULTS_HTML, { status: 200 });
      }) as unknown as typeof fetch,
    });

    const result = await tool.run(context, {
      id: 'search-off-cli',
      name: 'web_search',
      input: { query: 'provider native only' },
    });

    expect(fetchCalled).toBe(false);
    expect(result.isError).toBe(false);
    expect(result.output).toContain('connected provider-native research');
    expect(result.output).toContain('https://example.org');
  });

  it('returns an honest unavailable error in off mode when no CLI research returns results', async () => {
    let fetchCalled = false;
    const tool = new WebSearchTool(async () => null, {
      resolveMode: () => 'off',
      fetchImpl: (async () => {
        fetchCalled = true;
        return new Response(DDG_RESULTS_HTML, { status: 200 });
      }) as unknown as typeof fetch,
    });

    const result = await tool.run(context, {
      id: 'search-off-none',
      name: 'web_search',
      input: { query: 'unavailable query' },
    });

    expect(fetchCalled).toBe(false);
    expect(result.isError).toBe(true);
    expect(result.output).toContain('localWebSearch="off"');
  });

  it('surfaces CLI failure details in off mode without calling local DuckDuckGo', async () => {
    let fetchCalled = false;
    const tool = new WebSearchTool(
      async () => {
        throw new Error('rate limited');
      },
      {
        resolveMode: () => 'off',
        fetchImpl: (async () => {
          fetchCalled = true;
          return new Response(DDG_RESULTS_HTML, { status: 200 });
        }) as unknown as typeof fetch,
      },
    );

    const result = await tool.run(context, {
      id: 'search-off-error',
      name: 'web_search',
      input: { query: 'unavailable query' },
    });

    expect(fetchCalled).toBe(false);
    expect(result.isError).toBe(true);
    expect(result.output).toContain('rate limited');
    expect(result.output).toContain('localWebSearch="off"');
  });

  it('routes straight to local DuckDuckGo in on mode without invoking CLI research', async () => {
    let cliCalled = false;
    let fetchCalled = false;
    const tool = new WebSearchTool(
      async () => {
        cliCalled = true;
        return 'Provider: grok\n\nUnexpected — https://should-not-run.example';
      },
      {
        resolveMode: () => 'on',
        fetchImpl: (async () => {
          fetchCalled = true;
          return new Response(DDG_RESULTS_HTML, { status: 200 });
        }) as unknown as typeof fetch,
      },
    );

    const result = await tool.run(context, {
      id: 'search-on-direct',
      name: 'web_search',
      input: { query: 'local direct' },
    });

    expect(cliCalled).toBe(false);
    expect(fetchCalled).toBe(true);
    expect(result.isError).toBe(false);
    expect(result.output).toContain('https://example.com/doc');
  });

  it('reads localWebSearch from persisted project settings when resolveMode is omitted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kory-web-search-settings-'));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, 'koryphaios.json'),
      JSON.stringify({ agentSettings: { localWebSearch: 'on' } }),
    );
    let cliCalled = false;
    const tool = new WebSearchTool(
      async () => {
        cliCalled = true;
        return 'Provider: grok\n\nUnexpected — https://example.com';
      },
      { fetchImpl: mockFetch(DDG_RESULTS_HTML, 200) },
    );

    const result = await tool.run(
      { sessionId: 'web-search-persisted', workingDirectory: dir, settingsRoot: dir },
      { id: 'search-persisted', name: 'web_search', input: { query: 'persisted mode' } },
    );

    expect(cliCalled).toBe(false);
    expect(result.isError).toBe(false);
    expect(result.output).toContain('https://example.com/doc');
  });

  it('fails validation before invoking a connected CLI or local fetch', async () => {
    let called = false;
    let fetchCalled = false;
    const tool = new WebSearchTool(
      async () => {
        called = true;
        return 'unexpected';
      },
      {
        resolveMode: () => 'fallback',
        fetchImpl: (async () => {
          fetchCalled = true;
          return new Response(DDG_RESULTS_HTML, { status: 200 });
        }) as unknown as typeof fetch,
      },
    );
    const result = await tool.run(context, {
      id: 'search-2',
      name: 'web_search',
      input: { query: '   ' },
    });

    expect(called).toBe(false);
    expect(fetchCalled).toBe(false);
    expect(result.isError).toBe(true);
  });
});

describe('DuckDuckGo challenge detection', () => {
  it('reports HTTP 202 anomaly responses as an error instead of No results found', async () => {
    const tool = new WebSearchTool(undefined, {
      resolveMode: () => 'on',
      fetchImpl: mockFetch('<html><body>anomaly</body></html>', 202),
    });

    const result = await tool.run(context, {
      id: 'ddg-202',
      name: 'web_search',
      input: { query: 'throttled query' },
    });

    expect(result.isError).toBe(true);
    expect(result.output).toContain('HTTP 202');
    expect(result.output).not.toContain('No results found');
  });

  it('reports HTTP 200 bot challenge pages as an error', async () => {
    const tool = new WebSearchTool(undefined, {
      resolveMode: () => 'on',
      fetchImpl: mockFetch(DDG_CHALLENGE_HTML, 200),
    });

    const result = await tool.run(context, {
      id: 'ddg-challenge',
      name: 'web_search',
      input: { query: 'challenged query' },
    });

    expect(isDuckDuckGoChallengePage(DDG_CHALLENGE_HTML, 200)).toBe(true);
    expect(result.isError).toBe(true);
    expect(result.output).toContain('challenged by DuckDuckGo');
  });

  it('keeps genuine empty DuckDuckGo responses as non-error No results found', async () => {
    const tool = new WebSearchTool(undefined, {
      resolveMode: () => 'on',
      fetchImpl: mockFetch(DDG_EMPTY_HTML, 200),
    });

    const result = await tool.run(context, {
      id: 'ddg-empty',
      name: 'web_search',
      input: { query: 'zzzz-no-such-match-zzzz' },
    });

    expect(isDuckDuckGoChallengePage(DDG_EMPTY_HTML, 200)).toBe(false);
    expect(result.isError).toBe(false);
    expect(result.output).toContain('No results found');
  });

  it('still returns parsed results even if a snippet mentions bot challenge text', async () => {
    const htmlWithMention = `
      <html><body>
        <div class="result__body">
          <a class="result__a" href="https://example.com/ddg-article">Why bots use DuckDuckGo too</a>
          <span class="result__snippet">Explaining the anomaly-modal challenge page.</span>
        </div>
      </body></html>
    `;
    const tool = new WebSearchTool(undefined, {
      resolveMode: () => 'on',
      fetchImpl: mockFetch(htmlWithMention, 200),
    });

    const result = await tool.run(context, {
      id: 'ddg-mention',
      name: 'web_search',
      input: { query: 'bots use duckduckgo too' },
    });

    expect(result.isError).toBe(false);
    expect(result.output).toContain('https://example.com/ddg-article');
  });
});
