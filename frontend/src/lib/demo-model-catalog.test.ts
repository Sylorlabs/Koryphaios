import { describe, expect, it } from 'vitest';
import { CONNECTED_DEMO_PROVIDERS, DEMO_MODELS, DEMO_ROUTING_TEXT } from './demo-model-catalog';

describe('offline demo catalog', () => {
  it('derives available and enabled IDs from one simulated provider catalog', () => {
    for (const p of CONNECTED_DEMO_PROVIDERS) {
      expect(p.models).toEqual(p.allAvailableModels.map((m) => m.id));
      expect(p.selectedModels).toEqual(p.models);
      expect(p.authSource).toBe('Simulated demo connection');
      expect(p.allAvailableModels.every((m) => m.provider === p.name && !m.contextVerified)).toBe(true);
    }
  });

  it('does not show a nonexistent Haiku effort control', () => {
    const model = CONNECTED_DEMO_PROVIDERS
      .find((p) => p.name === 'claude')?.allAvailableModels.find((m) => m.id === DEMO_MODELS.claudeHaiku.id);
    expect(model).toMatchObject({ canReason: false, reasoningLevels: [] });
  });

  it('keeps the simulated worker trace in sync with picker labels', () => {
    expect(DEMO_ROUTING_TEXT).toContain(DEMO_MODELS.codexSol.name);
    expect(DEMO_ROUTING_TEXT).toContain(DEMO_MODELS.claudeOpus.name);
    expect(DEMO_ROUTING_TEXT).toContain(DEMO_MODELS.claudeSonnet.name);
  });
});
