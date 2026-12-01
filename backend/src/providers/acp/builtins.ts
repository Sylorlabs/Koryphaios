// Agent CLIs that Koryphaios already drives as built-in providers. The ACP
// registry knows nothing about them, so without this table the Agents screen
// tells the user to install tools that are already installed and connected.
//
// Presence only: this looks for the executable on PATH and never runs it.
// Whether the provider is connected is the provider registry's answer.

import { findExecutableOnPath } from '../../runtime/platform';
import type { ProviderName } from '@koryphaios/shared';

export interface BuiltinAgentTool {
  provider: ProviderName;
  name: string;
  binary: string;
  /** Ids in the official ACP registry that describe this same tool. */
  registryIds: readonly string[];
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
  { provider: 'freebuff', name: 'Freebuff', binary: 'freebuff', registryIds: [] },
  { provider: 'omnirush', name: 'Omnirush', binary: 'omnirush', registryIds: [] },
];

export interface DetectedBuiltinAgentTool {
  provider: ProviderName;
  name: string;
  installed: boolean;
  binaryPath?: string;
  registryIds: string[];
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
    };
  });
}
