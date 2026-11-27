import { describe, expect, it } from 'bun:test';
import {
  EmbeddingClient,
  EmbeddingError,
  detectLocalEmbeddings,
  resetLocalEmbeddingDetectionForTesting,
} from './semantic-embeddings';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const LOCAL = 'http://localhost:11434/v1/embeddings';

describe('local embedding endpoint support', () => {
  it('accepts an empty API key for loopback endpoints and omits the Authorization header', async () => {
    let seenAuth: string | null = 'unset';
    const client = new EmbeddingClient(
      { endpoint: LOCAL, model: 'nomic-embed-text', apiKey: '', dimensions: 0 },
      async (_url, init) => {
        seenAuth = (init.headers as Record<string, string>)['Authorization'] ?? null;
        return jsonResponse({ data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }] });
      },
    );
    const [vector] = await client.embed(['hello']);
    expect(vector).toEqual([0.1, 0.2, 0.3]);
    expect(seenAuth).toBeNull();
  });

  it('still requires an API key for remote endpoints', () => {
    expect(
      () =>
        new EmbeddingClient({
          endpoint: 'https://api.example.com/v1/embeddings',
          model: 'm',
          apiKey: '',
          dimensions: 0,
        }),
    ).toThrow(EmbeddingError);
  });

  it('rejects non-loopback plain HTTP even with a key', () => {
    expect(
      () =>
        new EmbeddingClient({
          endpoint: 'http://192.168.1.10/v1/embeddings',
          model: 'm',
          apiKey: 'k',
          dimensions: 0,
        }),
    ).toThrow(EmbeddingError);
  });

  it('dimensions 0 auto-detects vector length from the response', async () => {
    const embedding = Array.from({ length: 768 }, (_, i) => i / 768 + 0.01);
    const client = new EmbeddingClient(
      { endpoint: LOCAL, model: 'nomic-embed-text', apiKey: '', dimensions: 0 },
      async () => jsonResponse({ data: [{ index: 0, embedding }] }),
    );
    const [vector] = await client.embed(['probe']);
    expect(vector).toHaveLength(768);
  });

  it('sends the OpenAI-compatible request shape Ollama understands', async () => {
    let seenBody: Record<string, unknown> = {};
    const client = new EmbeddingClient(
      { endpoint: LOCAL, model: 'nomic-embed-text', apiKey: '', dimensions: 0 },
      async (_url, init) => {
        seenBody = JSON.parse(String(init.body));
        return jsonResponse({ data: [{ index: 0, embedding: [1, 2] }] });
      },
    );
    await client.embed(['test input']);
    expect(seenBody.model).toBe('nomic-embed-text');
    expect(seenBody.input).toEqual(['test input']);
    expect(seenBody.encoding_format).toBe('float');
  });
});

describe('local embedding detection', () => {
  it('reports no-server cleanly against a dead endpoint', async () => {
    resetLocalEmbeddingDetectionForTesting();
    const status = await detectLocalEmbeddings({
      KORY_LOCAL_EMBEDDING_ENDPOINT: 'http://localhost:1/v1/embeddings',
    } as NodeJS.ProcessEnv);
    expect(status.available).toBe(false);
    expect(status.reason).toBe('no-server');
    resetLocalEmbeddingDetectionForTesting();
  });
});
