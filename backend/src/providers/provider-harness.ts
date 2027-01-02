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
  'deepai-code',
  ...BUILTIN_ACP_CLI_PROVIDER_NAMES,
]);

// These adapters carry Kory requests in assistant text. This describes the
// host channel only, and confers no authority over vendor-native tools.
const TEXT_TOOL_PROVIDERS = new Set(['qoder', 'hermes', 'deepai-code', 'notion', 'gitlab']);

export function usesTextToolProtocol(provider: ProviderName | string): boolean {
  return TEXT_TOOL_PROVIDERS.has(provider);
}

const PROVIDERS_WITHOUT_TOOL_TRANSPORT = new Set(['capy']);

export function supportsKoryControlPlaneTools(provider: ProviderName | string): boolean {
  // Capy's Thread API refuses tool-bearing requests before creating a thread.
  return !PROVIDERS_WITHOUT_TOOL_TRANSPORT.has(String(provider));
}

/** Runtime truth shared by prompt manifests, routing UI, and qualification evidence. */
export function getProviderHarnessCapabilities(
  provider: ProviderName | string,
): ProviderHarnessCapabilities {
  const freebuff = provider === 'freebuff' ? getFreebuffRuntimeStatus() : undefined;
  const native = NATIVE_PROVIDERS.has(provider) || !!freebuff;
  // Text request parsing does not establish vendor-native filesystem isolation.
  const nativeText = native && usesTextToolProtocol(provider);
  const isolation = nativeText
    ? { osIsolation: false, mechanism: 'unverified-native-client' }
    : freebuff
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
    hardRoleToolPolicy: !nativeText,
    filesystemIsolation: native ? isolation.osIsolation : true,
    isolationMechanism: native ? isolation.mechanism : 'kory-tool-boundary',
    edit: true,
    shell: true,
    browser: false,
    verificationEligible: !native || isolation.osIsolation,
    limitations: [
      ...(nativeText
        ? [
            'Kory checks role and permissions on managed requests. Native client isolation is unverified.',
          ]
        : []),
      ...(native && !nativeText && !isolation.osIsolation
        ? ['OS filesystem isolation is unavailable; execution must be labeled unverified.']
        : []),
      ...(freebuff
        ? [
            'Native Freebuff tools remain enabled only inside a disposable Linux bubblewrap workspace; real workspace operations use authenticated Kory MCP tools.',
            'The Freebuff CLI has no official unattended/headless interface; runtime isolation verification is not evidence of supported unattended host operation.',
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
