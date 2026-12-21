// Agent products that Koryphaios already supports as built-in providers. The
// ACP registry knows nothing about them, so without this table the Agents
// screen tells the user to install tools that are already installed and
// connected (or available natively through their own API key).
//
// Presence only: this looks for the executable on PATH and never runs it.
// Whether the provider is connected is the provider registry's answer.

import { findExecutableOnPath } from '../../runtime/platform';
import type { ProviderName } from '@koryphaios/shared';
import { BUILTIN_ACP_CLI_SPECS } from './builtin-cli-provider';

export interface BuiltinAgentTool {
  provider: ProviderName;
  name: string;
  binary: string;
  /** Ids in the official ACP registry that describe this same tool. */
  registryIds: readonly string[];
  /** Reachable through an API key even when the CLI binary is not installed. */
  apiProvider?: boolean;
}

export const BUILTIN_AGENT_TOOLS: readonly BuiltinAgentTool[] = [
  { provider: 'claude', name: 'Claude Code', binary: 'claude', registryIds: ['claude-acp'] },
  { provider: 'codex', name: 'Codex', binary: 'codex', registryIds: ['codex-acp'] },
  {
    provider: 'antigravity',
    name: 'Antigravity',
    binary: 'agy',
    registryIds: ['antigravity-acp'],
  },
  { provider: 'cursor', name: 'Cursor', binary: 'cursor-agent', registryIds: ['cursor'] },
  { provider: 'devin', name: 'Devin', binary: 'devin', registryIds: ['devin'] },
  {
    provider: 'opencode',
    name: 'OpenCode',
    binary: 'opencode',
    registryIds: ['opencode', 'opencode-v2'],
  },
  {
    provider: 'codebuddy',
    name: 'CodeBuddy',
    binary: 'codebuddy',
    registryIds: ['codebuddy-code'],
  },
  { provider: 'grok', name: 'Grok Build', binary: 'grok', registryIds: ['grok-build'] },
  { provider: 'kimicode', name: 'Kimi Code', binary: 'kimi', registryIds: ['kimi', 'kimi-code'] },
  {
    provider: 'bob',
    name: 'IBM Bob',
    binary: 'bob',
    registryIds: ['bob'],
    apiProvider: true,
  },
  { provider: 'cline', name: 'Cline', binary: 'cline', registryIds: ['cline'], apiProvider: true },
  {
    provider: 'aistudio',
    name: 'Gemini',
    binary: 'gemini',
    registryIds: ['gemini'],
    apiProvider: true,
  },
  {
    provider: 'copilot',
    name: 'GitHub Copilot',
    binary: 'copilot',
    registryIds: ['github-copilot-cli'],
    apiProvider: true,
  },
  {
    provider: 'gitlab',
    name: 'GitLab Duo',
    binary: 'duo',
    registryIds: ['gitlab-duo'],
    apiProvider: true,
  },
  {
    provider: 'kilocode',
    name: 'Kilo Code',
    binary: 'kilo',
    registryIds: ['kilo'],
    apiProvider: true,
  },
  {
    provider: 'minimax',
    name: 'MiniMax Code',
    binary: 'code-acp',
    registryIds: ['minimax-code'],
    apiProvider: true,
  },
  {
    provider: 'mistral',
    name: 'Mistral Vibe',
    binary: 'vibe',
    registryIds: ['mistral-vibe'],
    apiProvider: true,
  },
  {
    provider: 'qwen',
    name: 'Qwen Code',
    binary: 'qwen',
    registryIds: ['qwen-code'],
    apiProvider: true,
  },
  {
    provider: 'zai',
    name: 'GLM Agent',
    binary: 'glm-acp-agent',
    registryIds: ['glm-acp-agent'],
    apiProvider: true,
  },
  { provider: 'freebuff', name: 'Freebuff', binary: 'freebuff', registryIds: [] },
  { provider: 'omnirush', name: 'Omnirush', binary: 'omnirush', registryIds: [] },
  { provider: 'qoder', name: 'Qoder', binary: 'qodercli', registryIds: ['qoder'] },
  { provider: 'hermes', name: 'Hermes Agent', binary: 'hermes', registryIds: [] },
  ...BUILTIN_ACP_CLI_SPECS.map((spec) => ({
    provider: spec.provider,
    name: spec.label,
    binary: spec.binary,
    registryIds: [spec.registryId],
  })),
];

export interface DetectedBuiltinAgentTool {
  provider: ProviderName;
  name: string;
  installed: boolean;
  binaryPath?: string;
  registryIds: string[];
  apiProvider?: boolean;
}

export function detectBuiltinAgentTools(
  find: (bin: string) => string | null = (bin) => findExecutableOnPath(bin),
): DetectedBuiltinAgentTool[] {
  return BUILTIN_AGENT_TOOLS.map((tool) => {
    const binaryPath = find(tool.binary);
    return {
      provider: tool.provider,
      name: tool.name,
      installed: !!binaryPath,
      ...(binaryPath ? { binaryPath } : {}),
      registryIds: [...tool.registryIds],
      ...(tool.apiProvider ? { apiProvider: true } : {}),
    };
  });
}
