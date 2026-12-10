/**
 * Offline examples for the public demo, not a live catalog or account receipt.
 * Share identities across the picker, simulated routing, and usage so rebuilding
 * the demo cannot leave old model names in one view. Installed provider adapters
 * discover their own catalogs at runtime; do not add an unverified provider SKU.
 */
const CODEX_SOL = { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' };
const CODEX_TERRA = { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra' };
const CODEX_LUNA = { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna' };
const CLAUDE_FABLE = { id: 'claude-code-fable', name: 'Claude Fable 5' };
const CLAUDE_OPUS = { id: 'claude-code-opus', name: 'Claude Opus 4.8' };
const CLAUDE_SONNET = { id: 'claude-code-sonnet', name: 'Claude Sonnet 5' };
const CLAUDE_HAIKU = { id: 'claude-code-haiku', name: 'Claude Haiku 4.5' };

export const DEMO_MODELS = {
  codexSol: CODEX_SOL,
  codexTerra: CODEX_TERRA,
  codexLuna: CODEX_LUNA,
  claudeFable: CLAUDE_FABLE,
  claudeOpus: CLAUDE_OPUS,
  claudeSonnet: CLAUDE_SONNET,
  claudeHaiku: CLAUDE_HAIKU,
};

const CODEX_EFFORT = ['none', 'low', 'medium', 'high', 'xhigh'];
const CLAUDE_EFFORT = ['low', 'medium', 'high'];

type SampleModel = { id: string; name: string };
function sample(
  provider: 'codex' | 'codex-auth' | 'claude',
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
  name: 'codex' | 'codex-auth' | 'claude',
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
    'codex',
    'Codex CLI',
    [CODEX_SOL, CODEX_TERRA, CODEX_LUNA].map((m) => sample('codex', m, CODEX_EFFORT)),
  ),
  simulatedConnection(
    'codex-auth',
    'OpenAI Codex',
    [CODEX_TERRA, CODEX_LUNA].map((m) => sample('codex-auth', m, CODEX_EFFORT)),
  ),
  simulatedConnection('claude', 'Claude Code', [
    ...[CLAUDE_FABLE, CLAUDE_OPUS, CLAUDE_SONNET].map((m) => sample('claude', m, CLAUDE_EFFORT)),
    // Current harness's installed-CLI adapter explicitly reports Haiku 4.5 has
    // no adjustable effort. In particular, accepting --effort does not prove it.
    sample('claude', CLAUDE_HAIKU, []),
  ]),
];

export const DEMO_ROUTING_TEXT =
  `Routing: frontend → Codex CLI / ${CODEX_SOL.name} · backend → Claude Code / ${CLAUDE_OPUS.name} · tests → Claude Code / ${CLAUDE_SONNET.name}`;
