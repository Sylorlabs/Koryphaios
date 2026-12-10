/**
 * Offline examples for the public demo, not a live catalog or account receipt.
 * Share identities across the picker, simulated routing, and usage so rebuilding
 * the demo cannot leave old model names in one view. Installed provider adapters
 * discover their own catalogs at runtime; do not add an unverified provider SKU.
 * Audited 2026-12-10: https://learn.chatgpt.com/docs/models
 * https://code.claude.com/docs/en/model-config
 * https://platform.claude.com/docs/en/models/overview
 * https://antigravity.google/docs/models/
 * https://antigravity.google/docs/cli/headless/
 * https://antigravity.google/docs/enterprise/
 */
const CODEX_ASTRA = { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' };
const CODEX_SOL = { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' };
const CODEX_TERRA = { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' };
const CODEX_LUNA = { id: 'gpt-6-luna', name: 'GPT-6 Luna' };
const CLAUDE_FABLE = { id: 'claude-code-claude-fable-5-2', name: 'Claude Fable 5.2' };
const CLAUDE_OPUS = { id: 'claude-code-claude-opus-5-5', name: 'Claude Opus 5.5' };
const CLAUDE_SONNET = { id: 'claude-code-claude-sonnet-5-5', name: 'Claude Sonnet 5.5' };
const CLAUDE_HAIKU = { id: 'claude-code-claude-haiku-5-5', name: 'Claude Haiku 5.5' };
// The Antigravity adapter collapses agy's per-effort slugs to this base UI ID.
const ANTIGRAVITY_NEON = { id: 'antigravity-gemini-4-neon', name: 'Gemini 4 Neon' };

export const DEMO_MODELS = {
  codexAstra: CODEX_ASTRA,
  codexSol: CODEX_SOL,
  codexTerra: CODEX_TERRA,
  codexLuna: CODEX_LUNA,
  claudeFable: CLAUDE_FABLE,
  claudeOpus: CLAUDE_OPUS,
  claudeSonnet: CLAUDE_SONNET,
  claudeHaiku: CLAUDE_HAIKU,
  antigravityNeon: ANTIGRAVITY_NEON,
};

// Common documented efforts only. No account-specific Ultra/speed settings.
const CODEX_EFFORT = ['low', 'medium', 'high', 'xhigh', 'max'];
const CLAUDE_EFFORT = ['low', 'medium', 'high', 'xhigh', 'max'];
const GEMINI_EFFORT = ['low', 'medium', 'high'];
const GEMINI_EXTRA_EFFORT = [...GEMINI_EFFORT, 'xhigh'];
const ANTIGRAVITY_CLAUDE_EFFORT = [...GEMINI_EFFORT, 'max'];

export const DEMO_CODEX_PROVIDER = 'codex-auth';
type SampleProvider = typeof DEMO_CODEX_PROVIDER | 'claude' | 'antigravity';

// Older public demos saved the transport alias. Never rewrite desktop selections.
export function normalizeDemoModelSelection(selection?: string | null) {
  return selection?.startsWith('codex:')
    ? DEMO_CODEX_PROVIDER + selection.slice('codex'.length)
    : selection;
}

type SampleModel = { id: string; name: string };
function sample(
  provider: SampleProvider,
  model: SampleModel,
  reasoningLevels: string[],
) {
  return {
    ...model,
    provider,
    contextWindow: 0,
    maxOutputTokens: 0,
    contextVerified: false,
    canReason: reasoningLevels.length > 0,
    reasoningLevels,
  };
}

function simulatedConnection(
  name: SampleProvider,
  label: string,
  allAvailableModels: ReturnType<typeof sample>[],
) {
  const models = allAvailableModels.map(({ id }) => id);
  return {
    name,
    label,
    enabled: true,
    authenticated: true,
    authSource: 'Simulated demo connection',
    models,
    selectedModels: [...models],
    allAvailableModels,
    hideModelSelector: false,
    authMode: 'auth_only',
    supportsApiKey: false,
    supportsAuthToken: true,
    requiresBaseUrl: false,
  };
}

export const CONNECTED_DEMO_PROVIDERS = [
  simulatedConnection(
    DEMO_CODEX_PROVIDER,
    'OpenAI Codex',
    [CODEX_ASTRA, CODEX_SOL, CODEX_TERRA, CODEX_LUNA].map((m) =>
      sample(DEMO_CODEX_PROVIDER, m, CODEX_EFFORT),
    ),
  ),
  simulatedConnection(
    'claude',
    'Claude Code',
    [CLAUDE_FABLE, CLAUDE_OPUS, CLAUDE_SONNET, CLAUDE_HAIKU].map((m) =>
      sample('claude', m, CLAUDE_EFFORT),
    ),
  ),
  simulatedConnection('antigravity', 'Antigravity', [
    sample('antigravity', ANTIGRAVITY_NEON, GEMINI_EXTRA_EFFORT),
    sample('antigravity', { id: 'antigravity-gemini-4-carbon', name: 'Gemini 4 Carbon' }, GEMINI_EFFORT),
    sample('antigravity', { id: 'antigravity-gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }, GEMINI_EXTRA_EFFORT),
    // Orchestrator is a mode; the real provider configures the pair's efforts separately.
    sample('antigravity', { id: 'antigravity-gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }, []),
    sample('antigravity', { id: 'antigravity-claude-sonnet-5-5', name: 'Claude Sonnet 5.5 (Thinking)' }, ANTIGRAVITY_CLAUDE_EFFORT),
    sample('antigravity', { id: 'antigravity-claude-opus-5-5', name: 'Claude Opus 5.5 (Thinking)' }, ANTIGRAVITY_CLAUDE_EFFORT),
  ]),
];

export const DEMO_ROUTING_TEXT =
  `Routing: frontend → OpenAI Codex / ${CODEX_SOL.name} · backend → Claude Code / ${CLAUDE_OPUS.name} · tests → Claude Code / ${CLAUDE_SONNET.name}`;

export const DEMO_DEFAULT_MODEL = `${DEMO_CODEX_PROVIDER}:${CODEX_SOL.id}`;

export function resolveDemoManager(selection?: string, effort?: string) {
  for (const provider of CONNECTED_DEMO_PROVIDERS) {
    const model = provider.allAvailableModels.find((m) => `${provider.name}:${m.id}` === normalizeDemoModelSelection(selection));
    if (model) {
      return {
        modelId: model.id,
        label: `${provider.label} / ${model.name}`,
        effort: effort && model.reasoningLevels.includes(effort) ? effort : undefined,
      };
    }
  }
  return { modelId: CODEX_SOL.id, label: `OpenAI Codex / ${CODEX_SOL.name}`, effort: undefined };
}
