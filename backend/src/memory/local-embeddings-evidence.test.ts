/**
 * End-to-end evidence for local semantic recall: a wire-faithful mock of
 * Ollama's API surface (/api/tags + OpenAI-compatible /v1/embeddings) proves
 * detection, client construction, settings-driven resolution, and the recall
 * wiring in one pass. The mock's embeddings are bag-of-words hashes — this
 * proves the plumbing and ranking, not semantic quality, which is the model's
 * job.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import {
  detectLocalEmbeddings,
  resetLocalEmbeddingDetectionForTesting,
} from './semantic-embeddings';
import { assembleMemoryContext, formatMemoryForContextWithRecall } from './unified-memory';

const roots: string[] = [];
let server: Server | null = null;
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  server?.close();
  server = null;
  resetLocalEmbeddingDetectionForTesting();
  delete process.env.KORY_LOCAL_EMBEDDING_ENDPOINT;
});

function embeddingFor(text: string): number[] {
  const vector = new Array<number>(64).fill(0.001);
  for (const token of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (!token) continue;
    let hash = 0;
    for (const ch of token) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    vector[hash % 64] += 1;
  }
  return vector;
}

async function startFakeOllama(): Promise<number> {
  const { createServer } = await import('node:http');
  server = createServer((req, res) => {
    if (req.url === '/api/tags') {
      res.end(JSON.stringify({ models: [{ name: 'nomic-embed-text:latest' }] }));
      return;
    }
    if (req.url === '/v1/embeddings') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const parsed = JSON.parse(body) as { input: string[] };
        res.end(
          JSON.stringify({
            data: parsed.input.map((text, index) => ({ index, embedding: embeddingFor(text) })),
          }),
        );
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return typeof address === 'object' && address ? address.port : 0;
}

describe('local semantic recall evidence', () => {
  it('detects the mock server, resolves through settings, and recalls semantically', async () => {
    const port = await startFakeOllama();
    process.env.KORY_LOCAL_EMBEDDING_ENDPOINT = `http://localhost:${port}/v1/embeddings`;

    // Detection: available, right model, learned dimensions.
    const status = await detectLocalEmbeddings();
    expect(status.available).toBe(true);
    expect(status.model).toBe('nomic-embed-text');
    expect(status.dimensions).toBe(64);

    // Seed an over-budget project with the fact deep in the overflow region,
    // written in words that do NOT literally match the query — lexical recall
    // scores it weakly, so a hit proves the semantic path actually ran.
    const root = mkdtempSync(join(tmpdir(), 'kory-evidence-'));
    roots.push(root);
    mkdirSync(join(root, '.koryphaios', 'sessions', 's1'), { recursive: true });
    mkdirSync(join(root, '.koryphaios', 'memory'), { recursive: true });
    writeFileSync(
      join(root, '.koryphaios', 'memory-settings.json'),
      JSON.stringify({
        universalMemoryEnabled: false,
        externalMemoryEnabled: false,
        semanticMemoryMode: 'local',
      }),
    );
    const filler = Array.from({ length: 2500 }, (_, i) => `filler line ${i}`).join('\n');
    writeFileSync(
      join(root, '.koryphaios', 'sessions', 's1', 'memory.md'),
      `${filler}\nreplication study requires vector index infrastructure\n${filler}`,
    );

    const context = assembleMemoryContext(root, 's1');
    const recalled = await formatMemoryForContextWithRecall(
      context,
      root,
      's1',
      'replication study requires vector index infrastructure',
    );
    expect(recalled).toContain('## Relevant Memory Recall');
    expect(recalled).toContain('vector index infrastructure');
    expect(recalled).toContain('semantic retrieval');
  });

  it('mode off forces lexical even when a local server is detectable', async () => {
    const port = await startFakeOllama();
    process.env.KORY_LOCAL_EMBEDDING_ENDPOINT = `http://localhost:${port}/v1/embeddings`;
    const root = mkdtempSync(join(tmpdir(), 'kory-evidence-'));
    roots.push(root);
    mkdirSync(join(root, '.koryphaios', 'sessions', 's1'), { recursive: true });
    mkdirSync(join(root, '.koryphaios', 'memory'), { recursive: true });
    writeFileSync(
      join(root, '.koryphaios', 'memory-settings.json'),
      JSON.stringify({
        universalMemoryEnabled: false,
        externalMemoryEnabled: false,
        semanticMemoryMode: 'off',
      }),
    );
    const filler = Array.from({ length: 2500 }, (_, i) => `filler line ${i}`).join('\n');
    writeFileSync(
      join(root, '.koryphaios', 'sessions', 's1', 'memory.md'),
      `${filler}\na memorable fact about zebra crossings\n${filler}`,
    );
    const context = assembleMemoryContext(root, 's1');
    const recalled = await formatMemoryForContextWithRecall(
      context,
      root,
      's1',
      'zebra crossings',
    );
    // Lexical recall still fires — 'off' means no embeddings, not no recall.
    expect(recalled).toContain('zebra crossings');
    expect(recalled).toContain('lexical retrieval');
  });
});
