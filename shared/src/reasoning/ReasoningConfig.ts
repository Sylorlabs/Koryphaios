// Reasoning Configuration Data
// Domain: Data-driven configuration for LLM reasoning/thinking modes
//
// There are NO static per-provider reasoning tables. A model's reasoning
// levels are discovered at runtime — either from the provider's CLI/API
// (Codex supportedReasoningEfforts, Claude Code catalog, Grok cache), from
// models.dev enrichment, or from a user's custom provider config. If a
// model does not report reasoningLevels, the reasoning picker is not shown.

import type { ReasoningRule, ReasoningOption, ReasoningConfig } from './ReasoningTypes';

// Standard reasoning options shared across providers
export const STANDARD_REASONING_OPTIONS: Record<string, ReasoningOption> = {
  none: {
    value: 'none',
    label: 'None',
    description: 'Standard generation without explicit reasoning',
  },
  low: { value: 'low', label: 'Low', description: 'Minimal reasoning effort for speed' },
  medium: { value: 'medium', label: 'Medium', description: 'Balanced depth and speed' },
  high: { value: 'high', label: 'High', description: 'Standard deep reasoning' },
  xhigh: { value: 'xhigh', label: 'Xhigh', description: 'Extended reasoning depth' },
  max: { value: 'max', label: 'Max', description: 'Absolute maximum reasoning capability' },
  ultracode: {
    value: 'ultracode',
    label: 'Ultracode',
    description: 'CodeBuddy ultra-deep collaborative reasoning tier',
  },
  auto: {
    value: 'auto',
    label: 'Auto',
    description: 'Automatically decide reasoning level based on task complexity',
  },
};

// Extended reasoning options
const EXTENDED_REASONING_OPTIONS: Record<string, ReasoningOption> = {
  ...STANDARD_REASONING_OPTIONS,
  minimal: {
    value: 'minimal',
    label: 'Minimal',
    description: 'Lightest available explicit reasoning effort',
  },
  max: {
    value: 'max',
    label: 'Max',
    description: 'Maximum capability, no token constraints',
  },
  off: { value: 'off', label: 'Off', description: 'Disable explicit reasoning mode' },
  on: { value: 'on', label: 'On', description: 'Enable default reasoning mode' },
  default: { value: 'default', label: 'Default', description: 'Provider default reasoning mode' },
  // Budget-based options (Gemini, Haiku 4.5)
  budget_0: { value: '0', label: 'Off', description: 'Disable thinking budget' },
  budget_1024: { value: '1024', label: 'Low', description: 'Thinking budget: 1,024 tokens' },
  budget_8192: { value: '8192', label: 'Medium', description: 'Thinking budget: 8,192 tokens' },
  budget_24576: { value: '24576', label: 'High', description: 'Thinking budget: 24,576 tokens' },
  budget_65536: { value: '65536', label: 'xhigh', description: 'Thinking budget: 65,536 tokens' },
};

// Display-only parity with the Freebuff CLI's official reasoningEffortLabel:
// CodebuffAI/freebuff 1374fbb951d19ee47eb7f0bf4a76cc6b9f72791c,
// common/src/constants/reasoning-effort.ts. This names reported wire values;
// it never determines available efforts or changes the selected value.
function freebuffReasoningLabel(level: string, levels: readonly string[]): string {
  if (levels.includes('minimal') && !levels.includes('medium')) {
    if (level === 'minimal') return 'Instant';
    if (level === 'low') return 'Balanced';
  }
  switch (level) {
    case 'minimal': return 'Minimal';
    case 'low': return 'Low';
    case 'medium': return 'Balanced';
    case 'high': return 'High';
    case 'xhigh': return 'Extra high';
    case 'max': return 'Max';
    case 'ultra': return 'Ultra';
    default: return level;
  }
}

// No static reasoning rules — reasoning is entirely data-driven.
// Providers report reasoningLevels per model via live discovery; the frontend
// builds the picker from those levels using buildReasoningConfigFromLevels().
export const DEFAULT_REASONING_RULES: ReasoningRule[] = [];

/**
 * Build a ReasoningConfig from a model's own live-reported effort levels (e.g. Codex's
 * `supported_reasoning_levels` from its models API) instead of a static table.
 * Unrecognized level strings still get a usable option via a generic label/description.
 */
export function buildReasoningConfigFromLevels(
  levels: string[] | undefined | null,
  parameter = 'reasoning.effort',
  provider?: string,
): ReasoningConfig | null {
  if (!levels || levels.length === 0) return null;

  const options = levels.map((level) => {
    if (provider === 'freebuff') {
      return {
        value: level,
        label: freebuffReasoningLabel(level, levels),
        description: `Freebuff effort: ${level}`,
      };
    }
    return (
      EXTENDED_REASONING_OPTIONS[level] ?? {
        value: level,
        label: level.charAt(0).toUpperCase() + level.slice(1),
        description: `${level} reasoning effort`,
      }
    );
  });

  const defaultValue = levels.includes('medium') ? 'medium' : levels[Math.floor(levels.length / 2)];

  return { parameter, options, defaultValue };
}

/**
 * Resolve the composer's reasoning level against a model's live-reported
 * option values. A current level that is still offered is kept. When it is
 * not offered and exactly one option exists, that sole level is returned so
 * the UI auto-selects instead of asking the user to pick from a list of
 * one. Otherwise '' (no valid selection — the user must choose).
 */
export function resolveReasoningLevel(current: string, options: string[]): string {
  if (current && options.includes(current)) return current;
  if (options.length === 1) return options[0];
  return '';
}
