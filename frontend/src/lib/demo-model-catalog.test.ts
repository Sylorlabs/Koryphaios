import { describe, expect, it } from 'vitest';
import {
  CONNECTED_DEMO_PROVIDERS,
  DEMO_DEFAULT_MODEL,
  DEMO_MODELS,
  DEMO_ROUTING_TEXT,
  resolveDemoManager,
} from './demo-model-catalog';

describe('offline demo catalog', () => {
  it('derives available and enabled IDs from one simulated provider catalog', () => {
    for (const p of CONNECTED_DEMO_PROVIDERS) {
      expect(p.models).toEqual(p.allAvailableModels.map((m) => m.id));
      expect(p.selectedModels).toEqual(p.models);
      expect(p.authSource).toBe('Simulated demo connection');
      expect(p.allAvailableModels.every((m) => m.provider === p.name && !m.contextVerified)).toBe(true);
    }
  });

  it('uses the current documented sample IDs without exposing a real account', () => {
    expect(DEMO_DEFAULT_MODEL).toBe('codex-auth:gpt-6.2-sol');
    expect(CONNECTED_DEMO_PROVIDERS.map(({ name, models }) => [name, models])).toEqual([
      ['codex-auth', ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna']],
      ['claude', [
        'claude-code-claude-fable-5-2',
        'claude-code-claude-opus-5-5',
        'claude-code-claude-sonnet-5-5',
        'claude-code-claude-haiku-5-5',
      ]],
      ['antigravity', [
        'antigravity-gemini-4-neon',
        'antigravity-gemini-4-carbon',
        'antigravity-gemini-4-hydrogen',
        'antigravity-gemini-pro-orchestrator-neon',
        'antigravity-claude-sonnet-5-5',
        'antigravity-claude-opus-5-5',
      ]],
    ]);
  });

  it('applies the selected model and valid effort to a simulated manager only', () => {
    expect(resolveDemoManager('antigravity:antigravity-gemini-4-neon', 'xhigh')).toEqual({
      modelId: 'antigravity-gemini-4-neon',
      label: 'Antigravity / Gemini 4 Neon',
      effort: 'xhigh',
    });
    expect(resolveDemoManager('claude:claude-code-claude-haiku-5-5', 'max')).toEqual({
      modelId: 'claude-code-claude-haiku-5-5',
      label: 'Claude Code / Claude Haiku 5.5',
      effort: 'max',
    });
    expect(resolveDemoManager('codex:gpt-6-luna', 'ultra').effort).toBeUndefined();
    expect(resolveDemoManager('unknown:injected-model', 'high').modelId).toBe('gpt-6.2-sol');
  });

  it('migrates the old Codex selection without showing a second provider', () => {
    expect(resolveDemoManager('codex:gpt-6-luna', 'high'))
      .toEqual(resolveDemoManager('codex-auth:gpt-6-luna', 'high'));
    expect(resolveDemoManager().label).toBe('OpenAI Codex / GPT-6.2 Sol');
    expect(DEMO_ROUTING_TEXT).not.toContain('Codex CLI');
  });

  it('uses documented Antigravity effort levels without forcing an effort on Orchestrator', () => {
    expect(resolveDemoManager('antigravity:antigravity-gemini-4-carbon', 'xhigh').effort).toBeUndefined();
    expect(resolveDemoManager('antigravity:antigravity-gemini-4-hydrogen', 'xhigh').effort).toBe('xhigh');
    expect(resolveDemoManager('antigravity:antigravity-claude-opus-5-5', 'max').effort).toBe('max');
    expect(resolveDemoManager('antigravity:antigravity-claude-sonnet-5-5', 'xhigh').effort).toBeUndefined();
    expect(resolveDemoManager('antigravity:antigravity-gemini-pro-orchestrator-neon', 'high').effort).toBeUndefined();
  });

  it('keeps the simulated worker trace in sync with picker labels', () => {
    expect(DEMO_ROUTING_TEXT).toContain(DEMO_MODELS.codexSol.name);
    expect(DEMO_ROUTING_TEXT).toContain(DEMO_MODELS.claudeOpus.name);
    expect(DEMO_ROUTING_TEXT).toContain(DEMO_MODELS.claudeSonnet.name);
  });
});
