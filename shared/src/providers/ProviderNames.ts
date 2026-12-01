// Provider Names - canonical enumeration of every built-in provider.
// Domain: Provider identification and enumeration
//
// DERIVED from `PROVIDER_MANIFEST` (./ProviderManifest.ts) — the manifest is
// the single source of truth for provider identity; this module only projects
// it into the historical `ProviderName` constant-object shape. New providers
// are added to the manifest, never to a hand-maintained list here.

import { PROVIDER_MANIFEST } from './ProviderManifest';

/**
 * Stable `ProviderName` object keys for ids that shipped under a hand-picked
 * spelling before the manifest became canonical. Keys are an ergonomic alias
 * only — the value is always the canonical manifest name. New entries use
 * `providerKeyFor` (PascalCase of the id) so the map never grows again.
 */
const LEGACY_PROVIDER_KEYS: Readonly<Record<string, string>> = {
  '302ai': '302AI',
  'aistudio': 'AIStudio',
  'anthropic': 'Anthropic',
  'antigravity': 'Antigravity',
  'apinex': 'APInex',
  'azure': 'Azure',
  'azurecognitive': 'AzureCognitive',
  'baseten': 'Baseten',
  'beam': 'Beam',
  'bedrock': 'Bedrock',
  'ccode': 'CCode',
  'cerebras': 'Cerebras',
  'claude': 'Claude',
  'cline': 'Cline',
  'cloudflare': 'Cloudflare',
  'coarena': 'Coarena',
  'codebuddy': 'CodeBuddy',
  'codebuff': 'Codebuff',
  'codex': 'Codex',
  'codex-auth': 'CodexAuth',
  'commandcode': 'CommandCode',
  'copilot': 'Copilot',
  'cortecs': 'Cortecs',
  'crowllm': 'CrowLLM',
  'cursor': 'Cursor',
  'deepinfra': 'DeepInfra',
  'deepseek': 'DeepSeek',
  'devin': 'Devin',
  'digitalocean': 'DigitalOcean',
  'experientiallabs': 'ExperientialLabs',
  'fireworks': 'Fireworks',
  'freebuff': 'Freebuff',
  'gitlab': 'GitLab',
  'google': 'Google',
  'grok': 'Grok',
  'groq': 'Groq',
  'gwarden': 'Gwarden',
  'helicone': 'Helicone',
  'hoplite': 'Hoplite',
  'huggingface': 'HuggingFace',
  'hundredmillionseek': 'HundredMillionSeek',
  'ionet': 'IoNet',
  'kilocode': 'KiloCode',
  'kimicode': 'KimiCode',
  'llamacpp': 'LlamaCpp',
  'lmstudio': 'LMStudio',
  'local': 'Local',
  'logfare': 'Logfare',
  'minimax': 'MiniMax',
  'mistral': 'Mistral',
  'moonshot': 'Moonshot',
  'nebius': 'Nebius',
  'notion': 'Notion',
  'numes': 'Numes',
  'ollama': 'Ollama',
  'ollamacloud': 'OllamaCloud',
  'omnirush': 'Omnirush',
  'openai': 'OpenAI',
  'opencode': 'OpenCodeCli',
  'opencodego': 'OpenCodeGo',
  'opencodezen': 'OpenCodeZen',
  'openrouter': 'OpenRouter',
  'ovhcloud': 'OVHcloud',
  'poe': 'Poe',
  'radeon': 'RadeonCloud',
  'respan': 'Respan',
  'runcrate': 'Runcrate',
  'sapai': 'SAPAI',
  'scaleway': 'Scaleway',
  'stackit': 'Stackit',
  'togetherai': 'TogetherAI',
  'tokenharbor': 'TokenHarbor',
  'tokenrouter': 'TokenRouter',
  'unorouter': 'UnoRouter',
  'venice': 'Venice',
  'vercel': 'Vercel',
  'vertexai': 'VertexAI',
  'workbuddy': 'WorkBuddy',
  'workbuddy-desktop': 'WorkBuddyDesktop',
  'xai': 'XAI',
  'zai': 'ZAI',
  'zenmux': 'ZenMux',
};

function providerKeyFor(name: string): string {
  const key = name
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  return /^[0-9]/.test(key) ? `A${key}` : key;
}

const entries = Object.fromEntries(
  PROVIDER_MANIFEST.map((entry) => [
    LEGACY_PROVIDER_KEYS[entry.name] ?? providerKeyFor(entry.name),
    entry.name,
  ]),
);

/**
 * `ProviderName.<Alias>` resolves to the canonical provider id for every
 * manifest entry. The object is deliberately `Record<string, string>`-typed:
 * provider ids are an open set (custom providers use runtime strings), so a
 * closed literal-union type would misrepresent the contract.
 */
export const ProviderName: Readonly<Record<string, string>> = Object.freeze(entries);

export type ProviderName = string;

// Helper to validate provider names
export function isValidProvider(name: string): boolean {
  return getAllProviderNames().includes(name);
}

// Get all provider names as array
export function getAllProviderNames(): string[] {
  return PROVIDER_MANIFEST.map((entry) => entry.name);
}
