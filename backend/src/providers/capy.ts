// Capy provider — Capy's cloud-agent Thread API (https://api.capy.ai/api/v1)
// using a user-minted `capy_…` API key.
//
// Verified against Capy's public OpenAPI contract
// (https://docs.capy.ai/openapi.json, 92 paths, checked 2026-12-24): Capy
// exposes NO raw inference endpoint — there is no `/chat/completions`,
// `/completions`, or `/responses` route (live probes return 404 while
// `GET /models` correctly returns 401 unauthenticated). The only way to run
// a model through the key is a Capy thread: `POST /threads` creates one on a
// Capy cloud machine, `POST /threads/{id}/message` sends follow-ups, and
// `GET /threads/{id}/stream` (SSE) reports the run.
//
// That thread API also offers NO client-side tool surface: neither
// `CreateThreadRequest` nor `SendMessageRequest` accepts client tool schemas
// or tool results (`additionalProperties: false`, no `tools` field anywhere
// in the spec; the only tool frames are Capy's own `tool_call` events), and
// there is no parameter to disable Capy's built-in cloud tools. A thread
// therefore always runs Capy's own agent tools on Capy's VM — it can never
// execute Koryphaios tools.
//
// Consequences, kept honest rather than faked:
//  - When a turn carries Koryphaios tool definitions, this provider refuses
//    with a clear error instead of silently dropping the tools and letting
//    Capy's agent act with its own tools while claiming otherwise.
//  - Text-only turns run the real thread API below. Capy's own tool activity
//    is surfaced as display-only `tool_executed` events (already-done actions
//    on Capy's VM), never as Kory tool calls to execute.
//  - `-ads` free models are refused before any request is sent because Capy
//    itself rejects them on API paths (web/desktop-only models).

import type { ModelDef, ProviderConfig, ProviderName } from '@koryphaios/shared';
import { providerLog } from '../logger';
import type { Provider, ProviderEvent, ProviderMessage, StreamRequest } from './types';
import {
  CAPY_API_BASE_URL,
  CAPY_API_DOCS_URL,
  CAPY_BASELINE_API_MODELS,
  isCapyAdsOnlyModel,
  modelsFromCapyCatalog,
} from './capy-runtime';

const CATALOG_TTL_MS = 5 * 60_000;
const FAILURE_BACKOFF_MS = 60_000;
/** How long to wait for a Capy run to settle after its `done` frame. */
const STREAM_IDLE_TIMEOUT_MS = 120_000;

function extractBlockText(blocks: { type?: string; text?: string }[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && block.text) parts.push(block.text);
  }
  return parts.join('\n').trim();
}

/**
 * Flatten a Koryphaios turn into the plain-text prompt a Capy thread accepts.
 * Capy threads take a single message string — there is no roles/tools wire
 * format — so history is rendered readably and tool results are included as
 * text. This is used only for text-only turns (tool-bearing turns refuse
 * before reaching here).
 */
export function toCapyThreadPrompt(request: StreamRequest): string {
  const sections: string[] = [];
  const system = request.systemPrompt?.trim();
  if (system) sections.push(system);
  for (const msg of request.messages as ProviderMessage[]) {
    const content =
      typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? extractBlockText(msg.content)
          : '';
    if (!content.trim()) continue;
    if (msg.role === 'user') sections.push(content);
    else if (msg.role === 'tool') sections.push(`Tool result:\n${content}`);
    else if (msg.role === 'assistant') sections.push(`Assistant: ${content}`);
    else sections.push(content);
  }
  return sections.join('\n\n').trim();
}

function errorMessageForStatus(status: number): string {
  switch (status) {
    case 400:
      return 'Capy rejected the thread request (400). The model selection may be invalid for this key — pick a model from the catalog.';
    case 401:
      return "Capy rejected the API key (401). Mint a fresh `capy_…` key in Capy Settings → API and paste it into this provider's API key field.";
    case 402:
      return 'Capy denied the run (402, paid feature unavailable). Check the key\u2019s billing and spend cap in Settings → API in Capy.';
    case 403:
      return 'Capy denied access (403). The API key may lack permission for this model or its spend cap is exhausted — check Settings → API in Capy.';
    case 404:
      return 'Capy could not find the thread, project, or model (404). Pick a model from the catalog and try again.';
    case 409:
      return 'Capy refused the request (409). The thread state does not allow this operation right now.';
    case 429:
      return "Capy rate-limited the request (429). Wait a moment and try again, or check the key's spend cap in Settings → API.";
    default:
      return `Capy API request failed with HTTP ${status}.`;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export class CapyProvider implements Provider {
  readonly name: ProviderName = 'capy';
  config: ProviderConfig;

  private cachedModels: ModelDef[] | null = null;
  private lastModelsFetchAt = 0;
  private refreshInFlight: Promise<void> | null = null;

  constructor(config: ProviderConfig) {
    this.config = config;
  }

  isAvailable(): boolean {
    return Boolean(this.config.apiKey?.trim());
  }

  private baseUrl(): string {
    return (this.config.baseUrl?.trim() || CAPY_API_BASE_URL).replace(/\/+$/, '');
  }

  private headers(apiKey: string): Record<string, string> {
    return {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    };
  }

  listModels(): ModelDef[] {
    if (this.cachedModels && Date.now() - this.lastModelsFetchAt < CATALOG_TTL_MS) {
      return this.cachedModels;
    }

    // Trigger a background live refresh, backoff-guarded so getStatus()
    // never retry-storms a failing catalog endpoint.
    if (
      this.isAvailable() &&
      !this.refreshInFlight &&
      Date.now() - this.lastModelsFetchAt >= FAILURE_BACKOFF_MS
    ) {
      void this.refreshModels();
    }

    return this.cachedModels ?? modelsFromCapyCatalog(CAPY_BASELINE_API_MODELS);
  }

  async refreshModels(): Promise<void> {
    if (this.refreshInFlight) return this.refreshInFlight;
    // Advance the timestamp first so a failed probe is negative-cached.
    this.lastModelsFetchAt = Date.now();
    this.refreshInFlight = (async () => {
      try {
        const apiKey = this.config.apiKey?.trim();
        if (!apiKey) return;
        const response = await fetch(`${this.baseUrl()}/models`, {
          headers: this.headers(apiKey),
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) {
          await response.arrayBuffer().catch(() => undefined);
          providerLog.debug(
            { provider: 'capy', status: response.status },
            'capy: live model catalog refresh failed (using baseline)',
          );
          return;
        }
        const payload = (await response.json()) as unknown;
        const models = modelsFromCapyCatalog(payload);
        if (models.length > 0) {
          this.cachedModels = models;
        }
      } catch (err) {
        providerLog.debug(
          { err: err instanceof Error ? err.message : String(err) },
          'capy: live model catalog refresh failed (using baseline)',
        );
      } finally {
        this.refreshInFlight = null;
      }
    })();
    return this.refreshInFlight;
  }

  /** POST a JSON body to the thread API; returns the parsed 200 payload. */
  private async postJson(
    apiKey: string,
    path: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; status: number }> {
    const response = await fetch(`${this.baseUrl()}${path}`, {
      method: 'POST',
      headers: {
        ...this.headers(apiKey),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      await response.arrayBuffer().catch(() => undefined);
      return { ok: false, status: response.status };
    }
    const payload = asRecord(await response.json().catch(() => undefined)) ?? {};
    return { ok: true, payload };
  }

  async *streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    const apiKey = this.config.apiKey?.trim();
    if (!apiKey) {
      yield {
        type: 'error',
        error: `No Capy API key is configured. Mint a \`capy_…\` API key in Capy → Settings → API (a service user with a spend cap is recommended; see ${CAPY_API_DOCS_URL}) and paste it into this provider's API key field.`,
      };
      return;
    }

    const modelId = (request.model ?? '').trim().replace(/^capy\//, '');
    if (!modelId) {
      yield {
        type: 'error',
        error: 'No Capy model was selected. Pick any non `-ads` model from the catalog.',
      };
      return;
    }

    if (isCapyAdsOnlyModel(modelId)) {
      yield {
        type: 'error',
        error: `Capy refuses \`-ads\` free models on the API path (API, CLI, Slack, and automations) — "${modelId}" is only available inside Capy's web/desktop UI. Pick a non-\`-ads\` model instead.`,
      };
      return;
    }

    // Honesty gate: Capy's thread API cannot accept Koryphaios tool schemas
    // or tool results, and cannot disable Capy's own cloud tools. Running a
    // tool-bearing turn here would silently substitute Capy's tools for
    // Kory's — refuse instead of faking local tool execution.
    const toolCount = request.tools?.length ?? 0;
    if (toolCount > 0) {
      yield {
        type: 'error',
        error:
          `Capy cannot run Koryphaios tools: its API only offers cloud agent threads, which execute Capy's own built-in tools on Capy's machines. ` +
          `There is no Capy endpoint for raw inference or client-defined tools, and no way to disable Capy's tools or return tool results to Koryphaios ` +
          `(${toolCount} tool(s) were requested for this turn). Run this conversation with a provider that supports Koryphaios tools, or use Capy without tools.`,
      };
      return;
    }

    if (request.signal?.aborted) return;

    const prompt = toCapyThreadPrompt(request);
    if (!prompt) {
      yield { type: 'error', error: 'Capy requires a non-empty message to start a thread.' };
      return;
    }

    // ── Create the Capy thread with the turn as its initial message ─────────
    let threadId: string | undefined;
    try {
      const created = await this.postJson(
        apiKey,
        '/threads',
        {
          requestId: `kory-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
          message: prompt,
          model: { modelId },
        },
        request.signal,
      );
      if (!created.ok) {
        yield { type: 'error', error: errorMessageForStatus(created.status) };
        return;
      }
      threadId = asString(created.payload.id);
    } catch (err) {
      if (request.signal?.aborted) return;
      yield {
        type: 'error',
        error: `Capy API request failed: ${err instanceof Error ? err.message : String(err)}`,
        errorTransient: true,
      };
      return;
    }

    if (!threadId) {
      yield {
        type: 'error',
        error: 'Capy created a thread without an id; cannot stream its run.',
        errorTransient: true,
      };
      return;
    }

    // ── Stream the run until Capy closes it with `until=run` ────────────────
    let streamResponse: Response;
    try {
      streamResponse = await fetch(
        `${this.baseUrl()}/threads/${encodeURIComponent(threadId)}/stream?until=run`,
        {
          headers: {
            ...this.headers(apiKey),
            Accept: 'text/event-stream',
          },
          signal: request.signal,
        },
      );
    } catch (err) {
      await this.archiveQuietly(apiKey, threadId);
      if (request.signal?.aborted) return;
      yield {
        type: 'error',
        error: `Capy stream request failed: ${err instanceof Error ? err.message : String(err)}`,
        errorTransient: true,
      };
      return;
    }

    if (!streamResponse.ok) {
      await streamResponse.arrayBuffer().catch(() => undefined);
      await this.archiveQuietly(apiKey, threadId);
      yield { type: 'error', error: errorMessageForStatus(streamResponse.status) };
      return;
    }

    const body = streamResponse.body;
    if (!body) {
      await this.archiveQuietly(apiKey, threadId);
      yield {
        type: 'error',
        error: 'Capy API returned an empty streaming response.',
        errorTransient: true,
      };
      return;
    }

    yield* this.consumeThreadStream(body, request);
    await this.archiveQuietly(apiKey, threadId);
  }

  /**
   * Consume Capy's `GET /threads/{id}/stream?until=run` SSE. Frame contract
   * (OpenAPI `StreamEvent`): `status`, `transcript`, `run`, `turn`,
   * `assistant` (live {callId,text} fragments), `tool_call` (Capy's own tool,
   * display-only), `subagent`, `task`, `heartbeat`, `error`, `done`.
   */
  private async *consumeThreadStream(
    body: ReadableStream<Uint8Array>,
    request: StreamRequest,
  ): AsyncGenerator<ProviderEvent> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let frameEvent = '';
    let thinkingOpen = false;
    let lastFrameAt = Date.now();
    const streamedCalls = new Set<string>();
    let sawTerminal = false;

    const handleFrame = function* (
      eventName: string,
      dataText: string,
    ): Generator<ProviderEvent> {
      let data: Record<string, unknown> | undefined;
      try {
        data = asRecord(JSON.parse(dataText));
      } catch {
        return;
      }
      if (!data) return;

      switch (eventName) {
        case 'assistant': {
          // Live fragment of the reply being written, ordered within callId.
          streamedCalls.add(asString(data.callId) ?? '');
          const text = asString(data.text);
          if (text) {
            if (thinkingOpen) {
              thinkingOpen = false;
              yield { type: 'thinking_stop' };
            }
            yield { type: 'content_delta', content: text };
          }
          return;
        }
        case 'transcript': {
          const source = asString(data.source);
          const text = asString(data.text);
          if (source === 'assistant') {
            // The committed entry replaces the live fragments for its callId.
            // Only emit text that was never streamed live, to avoid duplication.
            const callId = asString(data.callId) ?? '';
            if (text && !streamedCalls.has(callId)) {
              if (thinkingOpen) {
                thinkingOpen = false;
                yield { type: 'thinking_stop' };
              }
              yield { type: 'content_delta', content: text };
            }
          } else if (source === 'tool') {
            // Capy's own already-executed tool — display only, never executed
            // by Koryphaios and never presented as a Kory tool call.
            const name = asString(data.tool);
            if (name) {
              yield {
                type: 'tool_executed',
                toolName: `capy:${name}`,
                ...(text ? { toolOutput: text } : {}),
              };
            }
          }
          return;
        }
        case 'tool_call': {
          // Live preview of a Capy tool call whose input has parsed.
          const name = asString(data.name);
          const text = asString(data.text);
          if (name) {
            yield {
              type: 'tool_executed',
              toolName: `capy:${name}`,
              ...(text ? { toolOutput: text } : {}),
            };
          }
          return;
        }
        case 'turn': {
          if (data.phase === 'end' && data.outcome !== 'settled') {
            // Turn aborted/dropped: fragments never settle into a transcript.
            yield {
              type: 'error',
              error: `Capy turn ended without settling (${asString(data.outcome) ?? 'aborted'}).`,
              errorTransient: true,
            };
          }
          return;
        }
        case 'error': {
          yield {
            type: 'error',
            error:
              asString(data.message) ??
              asString(data.error) ??
              'Capy stream error during the run.',
            errorTransient: true,
          };
          return;
        }
        case 'status': {
          if (asString(data.status) === 'failed' && !sawTerminal) {
            yield {
              type: 'error',
              error: 'Capy thread failed during the run.',
              errorTransient: true,
            };
          }
          return;
        }
        default:
          // run / subagent / task / heartbeat / done: lifecycle only.
          return;
      }
    };

    try {
      while (true) {
        if (request.signal?.aborted) {
          await reader.cancel().catch(() => undefined);
          return;
        }
        // Race each read against an idle deadline so a wedged Capy run
        // cannot park the turn forever.
        const readPromise = reader.read();
        const idlePromise = new Promise<'idle'>((resolve) => {
          const remaining = Math.max(0, STREAM_IDLE_TIMEOUT_MS - (Date.now() - lastFrameAt));
          const timer = setTimeout(() => resolve('idle'), remaining);
          request.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve('idle');
            },
            { once: true },
          );
        });
        const raced = await Promise.race([
          readPromise.then((r) => ({ kind: 'read' as const, r })),
          idlePromise.then(() => ({ kind: 'idle' as const })),
        ]);
        if (raced.kind === 'idle') {
          await reader.cancel().catch(() => undefined);
          if (request.signal?.aborted) return;
          yield {
            type: 'error',
            error: 'Capy stream went silent mid-run (120s with no frames).',
            errorTransient: true,
          };
          return;
        }
        const { done, value } = raced.r;
        if (done) break;
        lastFrameAt = Date.now();
        buffer += decoder.decode(value, { stream: true });

        // Parse SSE frames: `event:` / `data:` lines terminated by a blank line.
        let boundary: number;
        while ((boundary = buffer.indexOf('\n\n')) >= 0 || (boundary = buffer.indexOf('\r\n\r\n')) >= 0) {
          const sepLen = buffer.startsWith('\r\n\r\n', boundary) ? 4 : 2;
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + sepLen);
          frameEvent = '';
          for (const line of frame.split('\n')) {
            const trimmed = line.replace(/\r$/, '');
            if (trimmed.startsWith('event:')) {
              frameEvent = trimmed.slice(6).trim();
            } else if (trimmed.startsWith('data:')) {
              for (const event of handleFrame(frameEvent, trimmed.slice(5).trim())) {
                yield event;
              }
            }
          }
          lastFrameAt = Date.now();
        }
      }
    } catch (err) {
      if (request.signal?.aborted) return;
      yield {
        type: 'error',
        error: `Capy stream failed: ${err instanceof Error ? err.message : String(err)}`,
        errorTransient: true,
      };
      return;
    } finally {
      reader.releaseLock();
    }

    sawTerminal = true;
    if (thinkingOpen) {
      yield { type: 'thinking_stop' };
    }
    yield { type: 'complete', finishReason: 'end_turn' };
  }

  /** Best-effort thread cleanup so text-only runs do not leak Capy threads. */
  private async archiveQuietly(apiKey: string, threadId: string): Promise<void> {
    try {
      await fetch(`${this.baseUrl()}/threads/${encodeURIComponent(threadId)}/archive`, {
        method: 'POST',
        headers: this.headers(apiKey),
        signal: AbortSignal.timeout(10_000),
      }).then((r) => r.body?.cancel().catch(() => undefined));
    } catch {
      // Cleanup is best-effort; a failed archive must not fail the turn.
    }
  }
}
