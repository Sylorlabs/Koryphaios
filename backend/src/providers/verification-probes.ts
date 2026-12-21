/**
 * Low-level provider verification probes.
 *
 * These are the transport-level primitives `verifyConnection` composes: HTTP
 * fetches with a hard timeout, model-catalog shape checks, and the small
 * per-service probes whose verdicts need more than a status code. They hold
 * no registry state — the policy layer (`provider-verification.ts`) decides
 * what a probe outcome means for stored records.
 */

import { buildAuthHeaders, VERTEX_EXPRESS_VERIFY_URL } from './api-endpoints';
import {
  GITHUB_MODELS_CATALOG_URL,
  githubModelsHeaders,
  parseGitHubModelsCatalog,
} from './github-models';

export function safeVerificationHttpError(
  status: number,
  label = 'Provider verification request',
): string {
  if (status === 401) return `${label} was not authenticated (HTTP 401).`;
  if (status === 403) return `${label} was denied by the provider (HTTP 403).`;
  if (status === 404) return `${label} endpoint was not found (HTTP 404).`;
  if (status === 408) return `${label} timed out (HTTP 408).`;
  if (status === 429) return `${label} was rate-limited (HTTP 429).`;
  return `${label} failed (HTTP ${status}).`;
}

/**
 * A failure is definitive when it proves the credential/setup itself is wrong
 * (401/403, missing login material, rejected key). Transient failures —
 * timeouts, 5xx, unreachable endpoints — must never demote a previously
 * verified record, because a hiccup is not a misconfiguration.
 */
export function isDefinitiveVerificationFailure(error: string | undefined): boolean {
  return /\b(?:401|403|unauthori[sz]ed|not authenticated|not signed in|no .+ login|missing (?:api key|token|authtoken)|invalid api key|login material was detected)\b/i.test(
    error ?? '',
  );
}

/** Like verifyHttp but returns status for 401/404 handling. */
export async function verifyHttpWithStatus(
  url: string,
  init?: RequestInit,
): Promise<{ success: boolean; status?: number; error?: string }> {
  const timeoutMs = 5_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = new Headers(init?.headers ?? {});
    if (!headers.has('User-Agent')) headers.set('User-Agent', 'Koryphaios/1.0');
    const response = await fetch(url, {
      method: 'GET',
      ...init,
      headers,
      signal: controller.signal,
    });
    if (response.ok) return { success: true, status: response.status };
    await response.arrayBuffer();
    return {
      success: false,
      status: response.status,
      error: safeVerificationHttpError(response.status),
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('abort') || msg.includes('timeout')) {
      return { success: false, error: 'Request timeout (5s)' };
    }
    return { success: false, error: 'Provider verification request failed.' };
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyHttp(
  url: string,
  init?: RequestInit,
): Promise<{ success: boolean; error?: string }> {
  const res = await verifyHttpWithStatus(url, init);
  return { success: res.success, error: res.error };
}

export async function verifyCapabilityGet(
  url: string,
  headers: Record<string, string>,
): Promise<{ success: boolean; error?: string }> {
  try {
    const response = await fetch(url, {
      headers: { ...headers, 'User-Agent': 'Koryphaios/1.0' },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return { success: false, error: safeVerificationHttpError(response.status) };
    return { success: true };
  } catch {
    return { success: false, error: 'Provider verification failed safely.' };
  }
}

/** Verify CCode's authenticated key metadata by status and shape. */
export async function verifyCCodeKey(
  url: string,
  token: string,
): Promise<{ success: boolean; error?: string }> {
  const timeoutMs = 5_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'Koryphaios/1.0',
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.arrayBuffer();
      return { success: false, error: safeVerificationHttpError(response.status) };
    }
    let payload: unknown;
    try {
      payload = JSON.parse(await response.text()) as unknown;
    } catch {
      return { success: false, error: 'CCode key verification did not return valid JSON' };
    }
    const body =
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : undefined;
    const credits = body?.credits;
    if (
      typeof body?.plan === 'string' &&
      credits &&
      typeof credits === 'object' &&
      !Array.isArray(credits)
    ) {
      return { success: true };
    }
    return { success: false, error: 'CCode key verification returned an unrecognized payload' };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('abort') || message.includes('timeout')) {
      return { success: false, error: 'Request timeout (5s)' };
    }
    return { success: false, error: 'CCode key verification request failed.' };
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyBearerGet(
  url: string,
  token?: string | null,
): Promise<{ success: boolean; error?: string }> {
  if (!token) return { success: false, error: 'Missing token' };
  return verifyModelCatalog(url, { headers: { Authorization: `Bearer ${token}` } }, 'openai');
}

/**
 * Verify a model-catalog endpoint by both authentication outcome and response
 * shape. HTTP 2xx alone is not evidence: reverse-proxy login pages, generic
 * mocks, empty accounts, and malformed JSON all remain unverified.
 */
export async function verifyModelCatalog(
  url: string,
  init: RequestInit | undefined,
  shape: 'openai' | 'gemini' | 'ollama' | 'litellm',
): Promise<{ success: boolean; error?: string }> {
  const result = await verifyModelCatalogWithStatus(url, init, shape);
  return { success: result.success, error: result.error };
}

export async function verifyModelCatalogWithStatus(
  url: string,
  init: RequestInit | undefined,
  shape: 'openai' | 'gemini' | 'ollama' | 'litellm',
): Promise<{ success: boolean; status?: number; error?: string }> {
  const timeoutMs = 5_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = new Headers(init?.headers ?? {});
    if (!headers.has('User-Agent')) headers.set('User-Agent', 'Koryphaios/1.0');
    const response = await fetch(url, {
      method: 'GET',
      ...init,
      headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.arrayBuffer();
      return {
        success: false,
        status: response.status,
        error: safeVerificationHttpError(response.status),
      };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(await response.text()) as unknown;
    } catch {
      return {
        success: false,
        status: response.status,
        error: `HTTP ${response.status}: model catalog did not return valid JSON`,
      };
    }

    if (!hasValidModelCatalogEntry(payload, shape)) {
      return {
        success: false,
        status: response.status,
        error: `HTTP ${response.status}: model catalog contained no valid ${shape} model entries`,
      };
    }
    return { success: true, status: response.status };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('abort') || message.includes('timeout')) {
      return { success: false, error: 'Request timeout (5s)' };
    }
    return { success: false, error: 'Provider model-catalog verification request failed.' };
  } finally {
    clearTimeout(timer);
  }
}

export function hasValidModelCatalogEntry(
  payload: unknown,
  shape: 'openai' | 'gemini' | 'ollama' | 'litellm',
): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const body = payload as Record<string, unknown>;
  const validId = (value: unknown): boolean =>
    typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 512;

  if (shape === 'openai') {
    return (
      Array.isArray(body.data) &&
      body.data.some(
        (entry) =>
          !!entry &&
          typeof entry === 'object' &&
          !Array.isArray(entry) &&
          validId((entry as Record<string, unknown>).id),
      )
    );
  }

  if (shape === 'litellm') {
    return (
      Array.isArray(body.data) &&
      body.data.some((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
        const row = entry as Record<string, unknown>;
        const info = row.model_info;
        return (
          validId(row.model_name) &&
          !!info &&
          typeof info === 'object' &&
          !Array.isArray(info)
        );
      })
    );
  }

  if (!Array.isArray(body.models)) return false;
  if (shape === 'ollama') {
    return body.models.some(
      (entry) =>
        !!entry &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        (validId((entry as Record<string, unknown>).name) ||
          validId((entry as Record<string, unknown>).model)),
    );
  }

  return body.models.some((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const model = entry as Record<string, unknown>;
    if (!validId(model.name) || !(model.name as string).trim().startsWith('models/')) return false;
    const methods = model.supportedGenerationMethods;
    return (
      !Array.isArray(methods) ||
      methods.some((method) => method === 'generateContent' || method === 'streamGenerateContent')
    );
  });
}

export async function verifyGitHubModelsCatalog(
  token: string,
): Promise<{ success: boolean; error?: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(GITHUB_MODELS_CATALOG_URL, {
      method: 'GET',
      headers: githubModelsHeaders(token),
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.arrayBuffer();
      return {
        success: false,
        error: safeVerificationHttpError(response.status, 'GitHub Models catalog verification'),
      };
    }
    const models = parseGitHubModelsCatalog(await response.json());
    if (models.length === 0) {
      return {
        success: false,
        error: 'GitHub Models catalog returned no chat-capable models for this token',
      };
    }
    return { success: true };
  } catch (error: unknown) {
    return { success: false, error: 'GitHub Models verification request failed.' };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Prove a Vertex AI express-mode key against Google's authenticated API.
 * Presence alone is never treated as authentication. countTokens performs
 * no content generation and its response shape gives us authenticated
 * service metadata to validate instead of accepting an arbitrary HTTP 200.
 */
export async function verifyVertexExpressKey(
  apiKey: string,
): Promise<{ success: boolean; error?: string }> {
  const timeoutMs = 5_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const { headers } = buildAuthHeaders('vertexai', { apiKey });
    const response = await fetch(VERTEX_EXPRESS_VERIFY_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'Koryphaios connection check' }] }],
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      await response.arrayBuffer();
      return {
        success: false,
        error: safeVerificationHttpError(response.status, 'Vertex AI verification'),
      };
    }

    const payload = (await response.json()) as { totalTokens?: unknown };
    if (typeof payload.totalTokens !== 'number' || !Number.isFinite(payload.totalTokens)) {
      return {
        success: false,
        error: 'Vertex AI returned an invalid countTokens response; connection remains unverified',
      };
    }

    return { success: true };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.toLowerCase().includes('abort') || message.toLowerCase().includes('timeout')) {
      return { success: false, error: 'Vertex AI verification timed out after 5 seconds' };
    }
    return { success: false, error: 'Vertex AI verification request failed.' };
  } finally {
    clearTimeout(timer);
  }
}
