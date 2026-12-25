import type { ProviderName } from '@koryphaios/shared';
import { createHash } from 'node:crypto';
import { sandboxCapabilities } from '../collaboration/sandbox-runner';
import { BUILTIN_ACP_CLI_PROVIDER_NAMES } from './acp/builtin-cli-provider';
import { getFreebuffRuntimeStatus } from './freebuff-runtime';

export type HarnessRole = 'manager' | 'worker' | 'critic';

export interface ProviderHarnessCapabilities {
  version: 'provider-harness-v1';
  hash: string;
  provider: string;
  mode: 'managed' | 'native-passthrough';
  roles: HarnessRole[];
  hardRoleToolPolicy: boolean;
  filesystemIsolation: boolean;
  isolationMechanism: string;
  edit: boolean;
  shell: boolean;
  browser: boolean;
  verificationEligible: boolean;
  limitations: string[];
}

const NATIVE_PROVIDERS = new Set([
  'codex',
  'claude',
  'grok',
  'codebuddy',
  'antigravity',
  'cursor',
  'devin',
  'kimicode',
  'omnirush',
  'opencode',
  'qoder',
  'hermes',
  ...BUILTIN_ACP_CLI_PROVIDER_NAMES,
]);

// Harnesses that cannot invoke arbitrary Kory control-plane tools. Most CLI
// providers bridge through MCP or hooks, and Codebuff composes the pinned store
// agent with the Kory tool names at turn time. Keep the capability honest — a
// provider must never be advertised as bridged when it is not.
//
// Qoder and Hermes Agent run headless with their own tool catalogs and no
// measured MCP/kory-tool wiring yet, so they are explicitly excluded.
// freecode-desktop drives the app's runtime.mjs over HTTP with no MCP-config
// lever (its bridge honestly declares supportsMcp: false), and deepai-code
// serializes the turn into one `deepai chat -p` prompt with no client-tool
// surface — neither can invoke Kory tools today. capy's Thread API likewise
// has no client-tool surface at all (capy.ts refuses tool-bearing turns), so
// claiming control-plane support for it is simply false.
const PROVIDERS_WITHOUT_KORY_TOOL_BRIDGE = new Set<string>([
  'qoder',
  'hermes',
  'freecode-desktop',
  'deepai-code',
  'capy',
]);

export function supportsKoryControlPlaneTools(provider: ProviderName | string): boolean {
  return !PROVIDERS_WITHOUT_KORY_TOOL_BRIDGE.has(String(provider));
}

/** Runtime truth shared by prompt manifests, routing UI, and qualification evidence. */
export function getProviderHarnessCapabilities(
  provider: ProviderName | string,
): ProviderHarnessCapabilities {
  const freebuff = provider === 'freebuff' ? getFreebuffRuntimeStatus() : undefined;
  const native = NATIVE_PROVIDERS.has(provider) || !!freebuff;
  const isolation = freebuff
    ? {
        osIsolation: freebuff.available,
        mechanism: freebuff.available
          ? `${freebuff.kind}-linux-bubblewrap-disposable`
          : 'unverified-freebuff-runtime',
      }
    : sandboxCapabilities();
  const base = {
    version: 'provider-harness-v1' as const,
    provider: String(provider),
    mode: native ? ('native-passthrough' as const) : ('managed' as const),
    roles: ['manager', 'worker', 'critic'] as HarnessRole[],
    // Native adapters translate roles into CLI plan/read-only modes; managed
    // providers only receive Kory-owned role-filtered tool definitions.
    hardRoleToolPolicy: true,
    filesystemIsolation: native ? isolation.osIsolation : true,
    isolationMechanism: native ? isolation.mechanism : 'kory-tool-boundary',
    edit: true,
    shell: true,
    browser: false,
    verificationEligible: !native || isolation.osIsolation,
    limitations: [
      ...(native && !isolation.osIsolation
        ? ['OS filesystem isolation is unavailable; execution must be labeled unverified.']
        : []),
      ...(freebuff
        ? [
            'Native Freebuff tools remain enabled only inside a disposable Linux bubblewrap workspace; real workspace operations use authenticated Kory MCP tools.',
            ...(!freebuff.available
              ? [freebuff.reason ?? 'Freebuff isolation has not been verified.']
              : []),
          ]
        : []),
    ],
  };
  return {
    ...base,
    hash: createHash('sha256').update(JSON.stringify(base)).digest('hex'),
  };
}
