// Web search and fetch tools.
// WebSearchTool routes between isolated provider-native research and local DuckDuckGo HTML
// according to the `localWebSearch` setting (`fallback` | `off` | `on`).
// WebFetchTool fetches URLs with SSRF protection — validates each hop before following redirects.

import { validateUrl } from '../security';
import { loadAgentSettingsForSession } from '../agent-settings';
import { hasResearchCitation, type LocalWebSearchMode } from '../providers/cli-research';
import type { Tool, ToolCallInput, ToolContext, ToolCallOutput } from './registry';
import { serverLog } from '../logger';

export type CliWebSearch = (input: {
  query: string;
  maxResults: number;
  context: ToolContext;
}) => Promise<string | null>;

export interface WebSearchToolOptions {
  /** Override how `localWebSearch` is resolved for a tool call (used by tests). */
  resolveMode?: (ctx: ToolContext) => LocalWebSearchMode;
  /** Override the HTTP fetch implementation for local search (used by tests). */
  fetchImpl?: typeof fetch;
}

const MAX_REDIRECTS = 5;
const DEFAULT_MAX_LENGTH = 10_000;
const USER_AGENT = 'Koryphaios/1.0 (AI Agent; +https://github.com/micahcooley/Koryphaios)';

const DDG_CHALLENGE_PATTERNS: readonly RegExp[] = [
  /class=["'][^"']*anomaly-modal/i,
  /bots use duckduckgo too/i,
  /id=["']challenge-form["']/i,
  /anomaly\.js/i,
  /please complete the following challenge/i,
  /select all squares containing/i,
];

/**
 * Detect DuckDuckGo HTML rate-limit / anti-bot challenge pages.
 *
 * DuckDuckGo commonly serves HTTP 202 (which still has `resp.ok === true`) or an HTML
 * anomaly modal when throttling automated requests. Only call this when zero search
 * results were parsed so legitimate results mentioning these phrases are unaffected.
 */
export function isDuckDuckGoChallengePage(html: string, status: number): boolean {
  if (status === 202) return true;
  return DDG_CHALLENGE_PATTERNS.some((pattern) => pattern.test(html));
}

function normalizeLocalWebSearchMode(value: unknown): LocalWebSearchMode {
  return value === 'off' || value === 'on' || value === 'fallback' ? value : 'fallback';
}

// ─── Web Search ──────────────────────────────────────────────────────────────

/** Web search with host-controlled routing between isolated native research and local DuckDuckGo HTML. */
export class WebSearchTool implements Tool {
  readonly name = 'web_search';
  readonly role = 'worker' as const; // manager + worker only (not critic)
  readonly description =
    'Search the web for current information using host search routing (isolated provider native research and/or local search). Returns cited results.';

  constructor(
    private readonly cliSearch?: CliWebSearch,
    private readonly options?: WebSearchToolOptions,
  ) {}

  readonly inputSchema = {
    type: 'object' as const,
    properties: {
      query: { type: 'string', description: 'The search query.' },
      maxResults: { type: 'number', description: 'Max results to return (default: 5, max: 10).' },
    },
    required: ['query'],
  };

  /** Resolve the effective `localWebSearch` routing mode for the active session/project. */
  private resolveMode(ctx: ToolContext): LocalWebSearchMode | null {
    try {
      if (this.options?.resolveMode)
        return normalizeLocalWebSearchMode(this.options.resolveMode(ctx));
      const root = ctx.settingsRoot ?? ctx.workingDirectory;
      return normalizeLocalWebSearchMode(
        loadAgentSettingsForSession(root, ctx.sessionId).localWebSearch,
      );
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'web_search: failed to load localWebSearch setting, refusing both routes',
      );
      return null;
    }
  }

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const query = call.input.query as string;
    const rawLimit = call.input.maxResults;
    const maxResults =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(10, Math.floor(rawLimit)))
        : 5;

    if (!query || typeof query !== 'string' || query.trim().length === 0) {
      return {
        callId: call.id,
        name: this.name,
        output: 'Error: query must be a non-empty string.',
        isError: true,
        durationMs: 0,
      };
    }

    const trimmedQuery = query.trim();
    const mode = this.resolveMode(ctx);

    try {
      ctx.signal?.throwIfAborted();
      if (mode === null)
        return {
          callId: call.id,
          name: this.name,
          output: 'Web search unavailable: the search preference could not be loaded.',
          isError: true,
          durationMs: 0,
        };
      // `fallback` (default) and `off` both prioritize isolated provider-native research.
      // `on` routes directly to local DuckDuckGo search without another provider search turn.
      if (mode !== 'on') {
        let cliError: string | null = null;
        if (this.cliSearch) {
          try {
            const cliOutput = await this.cliSearch({
              query: trimmedQuery,
              maxResults,
              context: ctx,
            });
            ctx.signal?.throwIfAborted();
            if (cliOutput?.trim() && hasResearchCitation(cliOutput)) {
              return {
                callId: call.id,
                name: this.name,
                output: `Search results for "${query}" (connected provider-native research):\n\n${cliOutput.trim()}`,
                isError: false,
                durationMs: 0,
              };
            }
          } catch (err: unknown) {
            if (ctx.signal?.aborted) throw err;
            cliError = err instanceof Error ? err.message : String(err);
            serverLog.debug({ err: cliError }, 'web_search: connected CLI research failed');
          }
        }

        if (mode === 'off') {
          const reason = cliError
            ? `connected provider native research failed (${cliError})`
            : 'no eligible connected provider returned cited native research';
          return {
            callId: call.id,
            name: this.name,
            output: `Web search unavailable: ${reason} and local web search is disabled (localWebSearch="off").`,
            isError: true,
            durationMs: 0,
          };
        }
      }

      ctx.signal?.throwIfAborted();
      const encoded = encodeURIComponent(trimmedQuery);
      const searchUrl = `https://html.duckduckgo.com/html/?q=${encoded}`;
      const fetchImpl = this.options?.fetchImpl ?? fetch;

      const resp = await fetchImpl(searchUrl, {
        headers: { 'User-Agent': USER_AGENT },
        signal: ctx.signal,
        redirect: 'follow',
      });

      if (!resp.ok) {
        return {
          callId: call.id,
          name: this.name,
          output: `Search failed: HTTP ${resp.status}`,
          isError: true,
          durationMs: 0,
        };
      }

      const html = await resp.text();
      let results = parseSearchResults(html, maxResults);

      // The html endpoint challenges automated clients often enough that an
      // empty parse is usually "blocked", not "no results". Retry once
      // against the lite endpoint (simpler markup, far less challenged)
      // before reporting failure.
      if (results.length === 0) {
        try {
          const liteResp = await fetchImpl(`https://lite.duckduckgo.com/lite/?q=${encoded}`, {
            headers: { 'User-Agent': USER_AGENT },
            signal: ctx.signal,
            redirect: 'follow',
          });
          if (liteResp.ok) {
            results = parseLiteSearchResults(await liteResp.text(), maxResults);
          }
        } catch (error) {
          if (ctx.signal?.aborted) throw error;
          /* keep the original empty/failed outcome below */
        }
      }

      if (results.length === 0) {
        if (isDuckDuckGoChallengePage(html, resp.status)) {
          return {
            callId: call.id,
            name: this.name,
            output: `Local web search was rate-limited or challenged by DuckDuckGo (HTTP ${resp.status}).`,
            isError: true,
            durationMs: 0,
          };
        }
        return {
          callId: call.id,
          name: this.name,
          output: `No results found for: ${query}`,
          isError: false,
          durationMs: 0,
        };
      }

      const output = results
        .map((r, i) => `[${i + 1}] ${r.title}\n    ${r.url}\n    ${r.snippet}`)
        .join('\n\n');

      return {
        callId: call.id,
        name: this.name,
        output: `Search results for "${query}":\n\n${output}`,
        isError: false,
        durationMs: 0,
      };
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'web_search: search failed',
      );
      return {
        callId: call.id,
        name: this.name,
        output: `Search error: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
        durationMs: 0,
      };
    }
  }
}

// ─── Web Fetch ───────────────────────────────────────────────────────────────

/**
 * Fetch a URL and extract readable text content.
 *
 * Security: validates the URL and every redirect hop against the SSRF blocklist
 * before following. Uses manual redirect handling (redirect: "manual") so we
 * can inspect each Location header before following it.
 */
export class WebFetchTool implements Tool {
  readonly name = 'web_fetch';
  readonly role = 'worker' as const;
  readonly description =
    'Fetch a URL and extract readable text content. Good for reading documentation, API references, or any web page. Blocked for private/internal network addresses.';

  readonly inputSchema = {
    type: 'object' as const,
    properties: {
      url: { type: 'string', description: 'The URL to fetch. Must be a public http/https URL.' },
      maxLength: {
        type: 'number',
        description: `Max characters to return (default: ${DEFAULT_MAX_LENGTH}).`,
      },
    },
    required: ['url'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const url = call.input.url as string;
    const maxLength = (call.input.maxLength as number) || DEFAULT_MAX_LENGTH;

    if (!url || typeof url !== 'string') {
      return {
        callId: call.id,
        name: this.name,
        output: 'Error: url must be a non-empty string.',
        isError: true,
        durationMs: 0,
      };
    }

    // Validate the initial URL before any network activity
    const initialCheck = await validateUrl(url);
    if (!initialCheck.safe) {
      return {
        callId: call.id,
        name: this.name,
        output: `Blocked: ${initialCheck.reason}`,
        isError: true,
        durationMs: 0,
      };
    }

    try {
      const text = await this.fetchWithSafeRedirects(url, ctx.signal);
      const contentType = ''; // determined inside fetchWithSafeRedirects

      let output: string;
      if (text.trimStart().startsWith('{') || text.trimStart().startsWith('[')) {
        // Likely JSON
        output = text.slice(0, maxLength);
      } else if (/<html/i.test(text.slice(0, 200))) {
        output = extractTextFromHTML(text).slice(0, maxLength);
      } else {
        output = text.slice(0, maxLength);
      }

      return {
        callId: call.id,
        name: this.name,
        output: `Content from ${url}:\n\n${output}`,
        isError: false,
        durationMs: 0,
      };
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'web_fetch: fetch failed',
      );
      return {
        callId: call.id,
        name: this.name,
        output: `Fetch error: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
        durationMs: 0,
      };
    }
  }

  /**
   * Fetch a URL following redirects manually, validating each hop for SSRF safety.
   *
   * SECURITY: Uses validated IPs directly to prevent DNS rebinding attacks.
   * Replaces the hostname with the validated IP address and sets the Host header
   * to ensure the request goes to the pre-validated IP only.
   */
  private async fetchWithSafeRedirects(url: string, signal?: AbortSignal): Promise<string> {
    let currentUrl = url;
    let hops = 0;

    while (hops < MAX_REDIRECTS) {
      // Validate URL and get validated IPs
      const validation = await validateUrl(currentUrl);
      if (!validation.safe) {
        throw new Error(`URL validation failed: ${validation.reason}`);
      }

      // SECURITY: Use the validated IPs directly to prevent TOCTOU race
      // If we have validated IPs, use the first one directly
      const fetchUrl = this.buildIpBasedUrl(
        currentUrl,
        validation.validatedIps,
        validation.validatedHostname,
      );

      const resp = await fetch(fetchUrl, {
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html, application/json, text/plain, */*',
          // Preserve original hostname for virtual hosting
          ...(validation.validatedHostname && { Host: validation.validatedHostname }),
        },
        signal,
        redirect: 'manual', // Never auto-follow — we validate each hop
      });

      // Handle redirects
      if (resp.status >= 300 && resp.status < 400) {
        const location = resp.headers.get('location');
        if (!location) {
          throw new Error(`Redirect response (${resp.status}) missing Location header`);
        }

        // Resolve relative redirects against the current URL
        const nextUrl = new URL(location, currentUrl).toString();

        // Validate the redirect destination before following
        const check = await validateUrl(nextUrl);
        if (!check.safe) {
          throw new Error(`Redirect blocked: ${check.reason}`);
        }

        currentUrl = nextUrl;
        hops++;
        continue;
      }

      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
      }

      return await resp.text();
    }

    throw new Error(`Too many redirects (max ${MAX_REDIRECTS})`);
  }

  /**
   * Build an IP-based URL to prevent DNS rebinding.
   * If validated IPs are available, replace the hostname with the IP.
   */
  private buildIpBasedUrl(
    originalUrl: string,
    validatedIps?: string[],
    validatedHostname?: string,
  ): string {
    // If no validated IPs available, return original URL (for literal IPs)
    if (!validatedIps || validatedIps.length === 0) {
      return originalUrl;
    }

    try {
      const url = new URL(originalUrl);
      const ip = validatedIps[0]; // Use first validated IP

      // Determine if we need to change the hostname
      // Only replace if the current hostname is not already an IP
      const isAlreadyIp = /^[\d.]+$|^[\da-f:]+$/i.test(url.hostname);

      if (!isAlreadyIp && validatedHostname) {
        // Replace hostname with validated IP, preserve original hostname for Host header
        url.hostname = ip;
      }

      return url.toString();
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'web_fetch: failed to build IP-based URL, using original',
      );
      return originalUrl;
    }
  }
}

// ─── HTML Parsing Helpers ────────────────────────────────────────────────────

interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

function parseSearchResults(html: string, max: number): SearchResult[] {
  const results: SearchResult[] = [];

  // DuckDuckGo HTML search results use class="result__body" as block separators
  const resultBlocks = html.split('class="result__body"');

  for (let i = 1; i < resultBlocks.length && results.length < max; i++) {
    const block = resultBlocks[i];

    // Extract title and URL from anchor
    const titleMatch = block.match(/class="result__a"[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/s);
    const snippetMatch = block.match(/class="result__snippet"[^>]*>(.*?)<\/(?:span|td)/s);

    if (titleMatch) {
      let url = titleMatch[1];
      // DuckDuckGo wraps URLs in a redirect — extract the actual destination
      const uddgMatch = url.match(/uddg=([^&]+)/);
      if (uddgMatch) {
        url = safeDecodeURIComponent(uddgMatch[1]);
      }

      results.push({
        title: stripHTML(titleMatch[2]).trim(),
        url,
        snippet: snippetMatch ? stripHTML(snippetMatch[1]).trim() : '',
      });
    }
  }

  return results;
}

/** DuckDuckGo lite results: `<a class='result-link' href='...'>title</a>` rows
 *  followed by `<td class='result-snippet'>` snippets. */
function parseLiteSearchResults(html: string, max: number): SearchResult[] {
  const results: SearchResult[] = [];
  const linkRe =
    /<a[^>]*class=["'][^"']*result-link[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>(.*?)<\/a>|<a[^>]*href=["']([^"']+)["'][^>]*class=["'][^"']*result-link[^"']*["'][^>]*>(.*?)<\/a>/gis;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) && results.length < max) {
    const rawUrl = m[1] ?? m[3] ?? '';
    const title = stripHTML(m[2] ?? m[4] ?? '').trim();
    if (!title || !rawUrl) continue;
    let url = rawUrl;
    const uddg = url.match(/uddg=([^&]+)/);
    if (uddg) url = safeDecodeURIComponent(uddg[1]);
    const rest = html.slice(linkRe.lastIndex, linkRe.lastIndex + 2000);
    const snippetMatch = rest.match(/result-snippet[^>]*>(.*?)<\/td>/is);
    results.push({ title, url, snippet: snippetMatch ? stripHTML(snippetMatch[1]).trim() : '' });
  }
  return results;
}

/** decodeURIComponent that never throws: a malformed % escape in one
 *  result URL must not discard every other result parsed so far. */
function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function stripHTML(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTextFromHTML(html: string): string {
  // Remove non-content blocks
  let text = html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, '')
    .replace(/<header[^>]*>[\s\S]*?<\/header>/gi, '')
    .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, '');

  // Convert block elements to newlines for readability
  text = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<\/li>/gi, '\n')
    .replace(/<\/h[1-6]>/gi, '\n\n')
    .replace(/<\/tr>/gi, '\n');

  // Strip remaining tags and decode entities
  text = stripHTML(text);

  // Normalize whitespace
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
}
