import { afterEach, describe, expect, it } from 'bun:test';
import { createProviderInstance } from '../provider-factory';
import { __resetModelsDevCacheForTesting } from '../models-dev';
import type { ProviderConfig } from '@koryphaios/shared';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  __resetModelsDevCacheForTesting();
});

function jsonFetch(handler: (url: string) => unknown) {
  const requests: Request[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    requests.push(req);
    return Response.json(handler(req.url));
  }) as typeof fetch;
  return requests;
}

describe('Ollama local discovery via /api/tags', () => {
  it('lists installed and signed-in cloud models from the native endpoint, skipping non-completion rows', async () => {
    const requests = jsonFetch((url) => {
      if (url === 'http://localhost:11434/api/tags') {
        return {
          models: [
            {
              name: 'llama3.1:8b',
              model: 'llama3.1:8b',
              size: 4_700_000_000,
              digest: 'abc',
              capabilities: ['completion', 'tools'],
            },
            {
              name: 'llava:7b',
              model: 'llava:7b',
              capabilities: ['completion', 'vision', 'tools'],
            },
            {
              name: 'qwen3:8b',
              model: 'qwen3:8b',
              capabilities: ['completion', 'thinking', 'tools'],
            },
            {
              // Signed-in cloud model: present in tags, absent from the
              // OpenAI shim's installed-only list.
              name: 'deepseek-v4.1-flash:cloud',
              model: 'deepseek-v4.1-flash:cloud',
              capabilities: ['completion', 'thinking', 'tools'],
            },
            {
              name: 'nomic-embed-text',
              model: 'nomic-embed-text',
              capabilities: ['embedding'],
            },
            {
              name: 'clef:27b',
              model: 'clef:27b',
              capabilities: ['decision', 'vision'],
            },
          ],
        };
      }
      return {};
    });

    const provider = createProviderInstance(
      'ollama',
      {
        name: 'ollama',
        baseUrl: 'http://localhost:11434',
        disabled: false,
      } satisfies ProviderConfig,
      new Set(),
    );
    expect(provider).not.toBeNull();
    await provider!.refreshModels(true);

    expect(requests.some((req) => req.url === 'http://localhost:11434/api/tags')).toBe(true);
    const models = provider!.listModels();
    expect(models.map((m) => m.apiModelId)).toEqual([
      'llama3.1:8b',
      'llava:7b',
      'qwen3:8b',
      'deepseek-v4.1-flash:cloud',
    ]);
    const byId = new Map(models.map((m) => [m.apiModelId, m]));
    expect(byId.get('llava:7b')).toMatchObject({ vision: true, supportsAttachments: true });
    expect(byId.get('qwen3:8b')).toMatchObject({ canReason: true });
    expect(byId.get('deepseek-v4.1-flash:cloud')).toMatchObject({ canReason: true });
  });
});

describe('Ollama Cloud discovery via raw /v1/models', () => {
  const payload = {
    object: 'list',
    data: [
      { id: 'gemma4:31b', object: 'model', owned_by: 'ollama' },
      { id: 'clef:27b', object: 'model', owned_by: 'ollama' },
      { id: 'ergo', object: 'model', owned_by: 'ollama' },
    ],
    models: [
      {
        slug: 'gemma4:31b',
        display_name: 'gemma4:31b',
        default_reasoning_level: 'none',
        supported_reasoning_levels: [
          { effort: 'none', description: 'Disable thinking' },
          { effort: 'medium', description: 'Enable thinking' },
        ],
        visibility: 'list',
        supported_in_api: true,
        context_window: 262_144,
        input_modalities: ['text', 'image'],
      },
      {
        slug: 'clef:27b',
        display_name: 'clef:27b',
        supported_reasoning_levels: [],
        visibility: 'hide',
        supported_in_api: false,
        context_window: 65_536,
        input_modalities: ['text', 'image'],
      },
      {
        slug: 'ergo',
        display_name: 'ergo',
        supported_reasoning_levels: [],
        visibility: 'list',
        supported_in_api: true,
        context_window: 1_048_576,
        input_modalities: ['text'],
      },
    ],
  };

  it('merges the rich sibling models array onto bare ids and drops hidden API-unsupported rows', async () => {
    const requests = jsonFetch((url) => (url === 'https://ollama.com/v1/models' ? payload : {}));

    const provider = createProviderInstance(
      'ollamacloud',
      {
        name: 'ollamacloud',
        // The dormant manifest spelling: discovery must normalize it to the
        // served /v1 surface instead of probing the 404 /api/models path.
        baseUrl: 'https://ollama.com/api',
        apiKey: 'ollama-test-key',
        disabled: false,
      } satisfies ProviderConfig,
      new Set(),
    );
    expect(provider).not.toBeNull();
    await provider!.refreshModels(true);

    const catalogRequest = requests.find((req) => req.url === 'https://ollama.com/v1/models');
    expect(catalogRequest).toBeDefined();
    expect(catalogRequest?.headers.get('authorization')).toBe('Bearer ollama-test-key');

    const models = provider!.listModels();
    expect(models.map((m) => m.apiModelId)).toEqual(['gemma4:31b', 'ergo']);
    const byId = new Map(models.map((m) => [m.apiModelId, m]));
    expect(byId.get('gemma4:31b')).toMatchObject({
      contextWindow: 262_144,
      contextVerified: true,
      canReason: true,
      reasoningLevels: ['none', 'medium'],
      vision: true,
      supportsAttachments: true,
    });
    expect(byId.get('ergo')).toMatchObject({
      contextWindow: 1_048_576,
      contextVerified: true,
    });
    expect(byId.get('ergo')?.canReason).toBeUndefined();
    expect(byId.get('ergo')?.reasoningLevels).toBeUndefined();
  });

  it('keeps bare-id discovery working when the rich array is absent', async () => {
    jsonFetch((url) =>
      url === 'https://ollama.com/v1/models'
        ? { object: 'list', data: [{ id: 'glm-5.2', object: 'model', owned_by: 'ollama' }] }
        : {},
    );

    const provider = createProviderInstance(
      'ollamacloud',
      {
        name: 'ollamacloud',
        baseUrl: 'https://api.ollama.com/v1',
        apiKey: 'ollama-test-key',
        disabled: false,
      } satisfies ProviderConfig,
      new Set(),
    );
    expect(provider).not.toBeNull();
    await provider!.refreshModels(true);
    expect(provider!.listModels().map((m) => m.apiModelId)).toEqual(['glm-5.2']);
  });
});
