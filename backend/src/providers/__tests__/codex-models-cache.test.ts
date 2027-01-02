import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyCodexContextWindowOverride,
  codexContextWindowControl,
  parseCodexCliModelsCache,
  enrichCodexModelsWithCliCache,
  readAllCodexModelsCaches,
  readCodexModelsCacheFromProfile,
  resolveCodexContextWindowOverride,
  type CodexCliModelMeta,
} from '../codex-models-cache';
import { getKoryCodexHome } from '../auth-utils';

describe('parseCodexCliModelsCache', () => {
  it('parses the real cache shape and stamps context_window with contextVerified', () => {
    const raw = JSON.stringify({
      fetched_at: '2026-08-29T05:30:59Z',
      models: [
        {
          slug: 'gpt-5.6-terra',
          display_name: 'GPT-5.6-Terra',
          context_window: 272_000,
          visibility: 'list',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
        },
        {
          slug: 'gpt-reserve',
          display_name: 'GPT Reserve',
          context_window: 272_000,
          visibility: 'hide',
        },
        {
          slug: 'broken',
          context_window: 1,
          visibility: 'list',
        },
      ],
    });
    const parsed = parseCodexCliModelsCache(raw);
    expect(parsed.get('gpt-5.6-terra')).toMatchObject({
      slug: 'gpt-5.6-terra',
      contextWindow: 272_000,
      visible: true,
      reasoningLevels: ['low', 'high'],
    });
    expect(parsed.get('gpt-reserve')?.visible).toBe(false);
    // A context_window of 1 is below the 1024 minimum — reject.
    expect(parsed.get('broken')?.contextWindow).toBeUndefined();
  });

  it('falls back to max_context_window when context_window is missing', () => {
    const raw = JSON.stringify({
      models: [{ slug: 'm', max_context_window: 512_000, visibility: 'list' }],
    });
    expect(parseCodexCliModelsCache(raw).get('m')?.contextWindow).toBe(512_000);
  });

  it('prefers the explicit auto_compact_token_limit for bridge/web models', () => {
    const raw = JSON.stringify({
      models: [
        {
          slug: 'chatgpt-web/light',
          display_name: 'ChatGPT Web — Instant',
          context_window: 333_579,
          max_context_window: 333_579,
          auto_compact_token_limit: 285_000,
          effective_context_window_percent: 85,
          visibility: 'list',
        },
      ],
    });
    expect(parseCodexCliModelsCache(raw).get('chatgpt-web/light')?.contextWindow).toBe(285_000);
  });

  it('derives the enforced boundary from effective_context_window_percent', () => {
    const raw = JSON.stringify({
      models: [
        {
          slug: 'gpt-6-astra',
          context_window: 272_000,
          effective_context_window_percent: 95,
          visibility: 'list',
        },
      ],
    });
    // 272000 * 95% = 258400 — the boundary Codex itself compacts at.
    expect(parseCodexCliModelsCache(raw).get('gpt-6-astra')?.contextWindow).toBe(258_400);
  });

  it('never stamps a window larger than the raw limit', () => {
    const raw = JSON.stringify({
      models: [
        {
          slug: 'generous',
          context_window: 100_000,
          auto_compact_token_limit: 500_000,
          visibility: 'list',
        },
        {
          slug: 'bad-percent',
          context_window: 100_000,
          effective_context_window_percent: 150,
          visibility: 'list',
        },
        {
          slug: 'tiny-limit',
          context_window: 100_000,
          auto_compact_token_limit: 10,
          visibility: 'list',
        },
      ],
    });
    const parsed = parseCodexCliModelsCache(raw);
    expect(parsed.get('generous')?.contextWindow).toBe(100_000);
    expect(parsed.get('bad-percent')?.contextWindow).toBe(100_000);
    expect(parsed.get('tiny-limit')?.contextWindow).toBe(100_000);
  });

  it('returns an empty map for malformed or empty input', () => {
    expect(parseCodexCliModelsCache('').size).toBe(0);
    expect(parseCodexCliModelsCache('not json').size).toBe(0);
    expect(parseCodexCliModelsCache(JSON.stringify({ models: 'nope' })).size).toBe(0);
  });
});

describe('enrichCodexModelsWithCliCache', () => {
  const cache = new Map<string, CodexCliModelMeta>([
    [
      'gpt-5.6-terra',
      {
        slug: 'gpt-5.6-terra',
        contextWindow: 272_000,
        visible: true,
        reasoningLevels: ['low', 'high', 'max'],
      },
    ],
    [
      'hidden',
      {
        slug: 'hidden',
        contextWindow: 128_000,
        visible: false,
      },
    ],
  ]);

  it('stamps the real context window and marks it verified', () => {
    const enriched = enrichCodexModelsWithCliCache(
      [
        {
          id: 'codex-account:abc:gpt-5.6-terra',
          apiModelId: 'gpt-5.6-terra',
          name: 'GPT-5.6-Terra',
          provider: 'codex',
          contextWindow: 0,
          contextVerified: false,
          maxOutputTokens: 0,
        },
      ],
      cache,
    );
    expect(enriched[0].contextWindow).toBe(272_000);
    expect(enriched[0].contextVerified).toBe(true);
    expect(enriched[0].reasoningLevels).toEqual(['low', 'high', 'max']);
    expect(enriched[0].canReason).toBe(true);
  });

  it('preserves live reasoningLevels when already reported by model/list', () => {
    const enriched = enrichCodexModelsWithCliCache(
      [
        {
          id: 'gpt-5.6-terra',
          apiModelId: 'gpt-5.6-terra',
          name: 'GPT-5.6-Terra',
          provider: 'codex-auth',
          contextWindow: 0,
          contextVerified: false,
          maxOutputTokens: 0,
          canReason: true,
          reasoningLevels: ['high'],
        },
      ],
      cache,
    );
    expect(enriched[0].contextWindow).toBe(272_000);
    expect(enriched[0].contextVerified).toBe(true);
    expect(enriched[0].reasoningLevels).toEqual(['high']);
  });

  it('passes models through untouched when the cache has no entry for them', () => {
    const enriched = enrichCodexModelsWithCliCache(
      [
        {
          id: 'codex-account:abc:unknown',
          apiModelId: 'unknown',
          name: 'Unknown',
          provider: 'codex',
          contextWindow: 0,
          contextVerified: false,
          maxOutputTokens: 0,
        },
      ],
      cache,
    );
    expect(enriched[0].contextWindow).toBe(0);
    expect(enriched[0].contextVerified).toBe(false);
  });

  it('returns the input unchanged when the cache is empty or null', () => {
    const models = [
      {
        id: 'a',
        apiModelId: 'a',
        name: 'a',
        provider: 'codex',
        contextWindow: 0,
        contextVerified: false,
        maxOutputTokens: 0,
      },
    ];
    expect(enrichCodexModelsWithCliCache(models, null)).toBe(models);
    expect(enrichCodexModelsWithCliCache(models, new Map())).toBe(models);
  });
});

describe('Codex context-window override', () => {
  const cache = new Map<string, CodexCliModelMeta>([
    [
      'gpt-6-luna',
      {
        slug: 'gpt-6-luna',
        contextWindow: 258_400,
        maxContextWindow: 872_000,
        effectiveContextWindowPercent: 95,
        visible: true,
      },
    ],
    [
      'chatgpt-web/light',
      {
        slug: 'chatgpt-web/light',
        contextWindow: 285_000,
        maxContextWindow: 333_579,
        autoCompactTokenLimit: 285_000,
        effectiveContextWindowPercent: 85,
        visible: true,
      },
    ],
  ]);
  const baseModel = (slug: string) => ({
    id: slug,
    apiModelId: slug,
    name: slug,
    provider: 'codex' as const,
    contextWindow: 258_400,
    contextVerified: true,
    maxOutputTokens: 0,
  });

  it('raises the effective window up to the model maximum and clamps above it', () => {
    expect(resolveCodexContextWindowOverride(872_000, cache.get('gpt-6-luna'))).toBe(828_400);
    expect(resolveCodexContextWindowOverride(1_000_000, cache.get('gpt-6-luna'))).toBe(828_400);
    expect(resolveCodexContextWindowOverride(500_000, cache.get('gpt-6-luna'))).toBe(475_000);
  });

  it('honours an explicit auto-compact limit and ignores invalid overrides', () => {
    expect(resolveCodexContextWindowOverride(872_000, cache.get('chatgpt-web/light'))).toBe(
      285_000,
    );
    expect(resolveCodexContextWindowOverride(undefined, cache.get('gpt-6-luna'))).toBeUndefined();
    expect(resolveCodexContextWindowOverride(8_000, cache.get('gpt-6-luna'))).toBeUndefined();
    expect(resolveCodexContextWindowOverride(100_000.5, cache.get('gpt-6-luna'))).toBeUndefined();
  });

  it('applies the save override to discovered models and clears it when unset', () => {
    const models = [baseModel('gpt-6-luna')];
    expect(applyCodexContextWindowOverride(models, 872_000, cache)[0].contextWindow).toBe(828_400);
    expect(applyCodexContextWindowOverride(models, undefined, cache)).toBe(models);
  });

  it('reports a bounded free-form Settings control from the model cache', () => {
    const control = codexContextWindowControl(cache, [baseModel('gpt-6-luna')]);
    expect(control).toMatchObject({ min: 16_000, max: 872_000, step: 16_000 });
    expect(codexContextWindowControl(cache, [])).toBeUndefined();
  });
});

describe('readCodexModelsCacheFromProfile', () => {
  it('returns null when the profile dir is missing the cache file', () => {
    expect(readCodexModelsCacheFromProfile('/nonexistent/path')).toBeNull();
  });

  it('returns null for an empty profileDir', () => {
    expect(readCodexModelsCacheFromProfile('')).toBeNull();
  });
});

describe('readAllCodexModelsCaches', () => {
  it('merges profile homes and lets the freshest cache win for a shared slug', () => {
    const root = mkdtempSync(join(tmpdir(), 'kory-codex-cache-'));
    try {
      const older = join(root, 'older');
      const newer = join(root, 'newer');
      mkdirSync(older);
      mkdirSync(newer);
      const olderPath = join(older, 'models_cache.json');
      const newerPath = join(newer, 'models_cache.json');
      writeFileSync(
        olderPath,
        JSON.stringify({
          models: [{ slug: 'shared', context_window: 272_000, visibility: 'list' }],
        }),
      );
      writeFileSync(
        newerPath,
        JSON.stringify({
          models: [{ slug: 'shared', context_window: 500_000, visibility: 'list' }],
        }),
      );
      utimesSync(olderPath, new Date(1_000_000), new Date(1_000_000));
      utimesSync(newerPath, new Date(2_000_000), new Date(2_000_000));
      const merged = readAllCodexModelsCaches([older, newer]);
      expect(merged.get('shared')?.contextWindow).toBe(500_000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('always includes the managed app-server home used by codex-auth', () => {
    const root = mkdtempSync(join(tmpdir(), 'kory-codex-cache-'));
    try {
      const managed = getKoryCodexHome();
      // The managed cache reader must see the same CODEX_HOME the app-server
      // and codex-auth turns use, even when no profile dirs are supplied.
      const fs = require('node:fs') as typeof import('node:fs');
      fs.mkdirSync(managed, { recursive: true });
      const previous = join(managed, 'models_cache.json');
      const hadPrevious = fs.existsSync(previous);
      const backup = hadPrevious ? fs.readFileSync(previous, 'utf8') : null;
      try {
        fs.writeFileSync(
          previous,
          JSON.stringify({
            models: [
              {
                slug: 'kory-managed-cache-probe',
                context_window: 500_000,
                effective_context_window_percent: 95,
                visibility: 'list',
              },
            ],
          }),
        );
        const future = new Date(Date.now() + 60_000);
        fs.utimesSync(previous, future, future);
        expect(readAllCodexModelsCaches().get('kory-managed-cache-probe')?.contextWindow).toBe(
          475_000,
        );
      } finally {
        if (hadPrevious && backup !== null) fs.writeFileSync(previous, backup);
        else fs.rmSync(previous, { force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
