// Built-in ACP CLI provider: promotes major ACP-native coding agents from the
// official Agent Client Protocol registry to first-class Koryphaios providers.
//
// Each provider uses the exact same ACP protocol 1 enforcement model as
// `opencode` and `AcpAgentProvider`:
//   - Kory tools are injected per session via `session/new.mcpServers` with a
//     session-scoped bridge grant (never written into the user's checkout);
//   - `session/request_permission` is answered fail-closed (`bridge-only` for
//     normal turns, `read-only` for research-only / native-tools-disabled);
//   - Models are discovered via `probeAcpAgent` with a 5-minute TTL and
//     negative-caching on failed probes so `getStatus()` never spawns loops.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelDef, ProviderConfig, ProviderName } from '@koryphaios/shared';
import {
  buildSoftJail,
  inferenceSandboxPolicy,
  wrapCommand,
} from '../../collaboration/sandbox-runner';
import { providerLog } from '../../logger';
import { discardTree } from '../../runtime/discard-tree';
import { createKoryBridgeGrantLease } from '../bridge-grant';
import { whichBinary } from '../cli-detection';
import {
  buildKoryCliMcpConfig,
  koryBridgeUnavailableError,
  resolveKoryBridgeScript,
} from '../kory-cli-mcp-config';
import { safeProviderDiagnostic, safeProviderFailureMessage } from '../provider-diagnostics';
import type {
  LifecycleCapabilities,
  Provider,
  ProviderEvent,
  ProviderLifecycle,
  StreamRequest,
} from '../types';
import { AcpClient } from './client';
import { buildAcpChildEnv } from './env';
import { probeAcpAgent } from './probe';
import type { AcpStdioMcpServer } from './protocol';
import { ACP_DEFAULT_MODEL_ID, buildAcpPrompt } from './provider';
import { streamAcpTurn } from './turn';

const MODELS_CACHE_TTL_MS = 5 * 60_000;

export interface BuiltinAcpCliSpec {
  provider: ProviderName;
  label: string;
  binary: string;
  /** Alternate executable names on PATH (e.g. platform-suffixed release binaries). */
  alternateBinaries?: readonly string[];
  args: readonly string[];
  /** Optional package-runner fallback when the direct binary is not installed globally. */
  runner?: {
    tool: 'npx' | 'uvx';
    package: string;
  };
  registryId: string;
  extraEnv?: Readonly<Record<string, string>>;
  docsUrl: string;
  credentialUrl?: string;
  installCommand?: string;
  installHint: string;
  description: string;
}

export const BUILTIN_ACP_CLI_SPECS: readonly BuiltinAcpCliSpec[] = [
  {
    provider: 'kiro',
    label: 'Kiro CLI',
    binary: 'kiro-cli',
    args: ['acp'],
    registryId: 'kiro',
    docsUrl: 'https://kiro.dev/docs/cli/acp/',
    installCommand: 'curl -fsSL https://cli.kiro.dev/install | bash',
    installHint: 'Install Kiro CLI (kiro-cli) and sign in, then reconnect.',
    description:
      "CLI only. Runs Amazon's Kiro CLI over the Agent Client Protocol (kiro-cli acp). Native edits and shell commands are vetoed; host actions run through Kory's approval-gated tool bridge.",
  },
  {
    provider: 'junie',
    label: 'Junie',
    binary: 'junie',
    args: ['--acp=true'],
    registryId: 'junie',
    docsUrl: 'https://junie.jetbrains.com',
    installCommand: 'npm install -g @jetbrains/junie-cli',
    installHint: 'Install JetBrains Junie CLI (junie) and sign in, then reconnect.',
    description:
      "CLI only. Runs JetBrains' Junie coding agent over the Agent Client Protocol (junie --acp=true). Native edits and shell commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'factory',
    label: 'Factory Droid',
    binary: 'droid',
    args: ['exec', '--output-format', 'acp-daemon'],
    registryId: 'factory-droid',
    extraEnv: {
      DROID_DISABLE_AUTO_UPDATE: 'true',
      FACTORY_DROID_AUTO_UPDATE_ENABLED: 'false',
    },
    docsUrl: 'https://factory.ai/product/cli',
    installCommand: 'curl -fsSL https://app.factory.ai/cli | sh',
    installHint: 'Install Factory Droid CLI (droid) and sign in, then reconnect.',
    description:
      "CLI only. Runs Factory AI's Droid coding agent over ACP (droid exec --output-format acp-daemon). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'goose',
    label: 'Goose',
    binary: 'goose',
    args: ['acp'],
    registryId: 'goose',
    docsUrl: 'https://block.github.io/goose/',
    installCommand: 'curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | bash',
    installHint: 'Install Block Goose CLI (goose) and configure a provider, then reconnect.',
    description:
      "CLI only. Runs Block's open-source Goose agent over the Agent Client Protocol (goose acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'cortexcode',
    label: 'Cortex Code',
    binary: 'cortex',
    args: ['acp', 'serve'],
    registryId: 'cortex-code',
    docsUrl: 'https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code',
    installCommand: 'curl -fsSL https://ai.snowflake.com/static/cc-scripts/install.sh | sh',
    installHint: 'Install Snowflake Cortex Code CLI (cortex) and sign in, then reconnect.',
    description:
      "CLI only. Runs Snowflake's Cortex Code agent over the Agent Client Protocol (cortex acp serve). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'amp',
    label: 'Amp',
    binary: 'amp-acp',
    args: [],
    registryId: 'amp-acp',
    docsUrl: 'https://ampcode.com',
    installCommand: 'npm install -g @sourcegraph/amp',
    installHint: 'Install the Amp ACP binary (amp-acp) and sign in with Amp, then reconnect.',
    description:
      "CLI only. Runs Sourcegraph's Amp coding agent over the Agent Client Protocol (amp-acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'auggie',
    label: 'Auggie CLI',
    binary: 'auggie',
    args: ['--acp'],
    registryId: 'auggie',
    extraEnv: {
      AUGMENT_DISABLE_AUTO_UPDATE: '1',
    },
    docsUrl: 'https://www.augmentcode.com/',
    installCommand: 'npm install -g @augmentcode/auggie',
    installHint: 'Install Augment Code Auggie CLI (auggie) and sign in, then reconnect.',
    description:
      "CLI only. Runs Augment Code's Auggie CLI over the Agent Client Protocol (auggie --acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'autohand',
    label: 'Autohand Code',
    binary: 'autohand',
    args: ['--acp'],
    registryId: 'autohand',
    docsUrl: 'https://github.com/autohandai/code-cli/blob/main/docs/guides/ACP.md',
    installCommand: 'curl -fsSL https://autohand.ai/install.sh | sh',
    installHint: 'Install Autohand Code CLI (autohand) and configure it, then reconnect.',
    description:
      "CLI only. Runs Autohand Code over the Agent Client Protocol (autohand --acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'corust',
    label: 'Corust Agent',
    binary: 'corust-agent-acp',
    args: [],
    registryId: 'corust-agent',
    docsUrl: 'https://corust.ai/',
    installCommand: 'curl -fsSL https://corust.ai/install.sh | sh',
    installHint: 'Install Corust Agent (corust-agent-acp) from corust.ai, then reconnect.',
    description:
      "CLI only. Runs Corust Agent over the Agent Client Protocol (corust-agent-acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'crow-cli',
    label: 'crow-cli',
    binary: 'crow-cli',
    args: ['acp'],
    registryId: 'crow-cli',
    docsUrl: 'https://crow-ai.dev',
    installCommand: 'cargo install crow-cli',
    installHint: 'Install crow-cli on PATH (or download from GitHub releases), then reconnect.',
    description:
      "CLI only. Runs crow-cli over the Agent Client Protocol (crow-cli acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'deepagents',
    label: 'DeepAgents',
    binary: 'deepagents-acp',
    args: [],
    runner: { tool: 'npx', package: 'deepagents-acp' },
    registryId: 'deepagents',
    docsUrl: 'https://docs.langchain.com/oss/javascript/deepagents/overview',
    installCommand: 'npm install -g deepagents-acp',
    installHint: 'Install deepagents-acp (or have npx available on PATH), then reconnect.',
    description:
      "CLI / npx. Runs LangChain DeepAgents over the Agent Client Protocol (deepagents-acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'dimcode',
    label: 'DimCode',
    binary: 'dimcode',
    args: ['acp'],
    runner: { tool: 'npx', package: 'dimcode' },
    registryId: 'dimcode',
    docsUrl: 'https://dimagent.cn/',
    installCommand: 'npm install -g dimcode',
    installHint: 'Install dimcode (or have npx available on PATH), then reconnect.',
    description:
      "CLI / npx. Runs DimCode over the Agent Client Protocol (dimcode acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'dirac',
    label: 'Dirac',
    binary: 'dirac-cli',
    alternateBinaries: ['dirac'],
    args: ['--acp'],
    runner: { tool: 'npx', package: 'dirac-cli' },
    registryId: 'dirac',
    docsUrl: 'https://dirac.run',
    installCommand: 'npm install -g dirac-cli',
    installHint: 'Install dirac-cli (or have npx available on PATH), then reconnect.',
    description:
      "CLI / npx. Runs Dirac over the Agent Client Protocol (dirac-cli --acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'fast-agent',
    label: 'fast-agent',
    binary: 'fast-agent-acp',
    args: ['-x'],
    runner: { tool: 'uvx', package: 'fast-agent-acp' },
    registryId: 'fast-agent',
    extraEnv: {
      FAST_AGENT_MODEL: 'codexplan',
    },
    docsUrl: 'https://fast-agent.ai',
    installCommand: 'uv tool install fast-agent-acp',
    installHint: 'Install fast-agent-acp via uv (or have uvx available on PATH), then reconnect.',
    description:
      "CLI / uvx. Runs fast-agent over the Agent Client Protocol (fast-agent-acp -x). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'harn',
    label: 'Harn',
    binary: 'harn',
    args: ['serve', 'acp'],
    registryId: 'harn',
    docsUrl: 'https://harnlang.com',
    installCommand: 'brew install burin-labs/tap/harn',
    installHint: 'Install Harn CLI (harn) on PATH, then reconnect.',
    description:
      "CLI only. Runs Harn agent pipelines over the Agent Client Protocol (harn serve acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'kimchi',
    label: 'Kimchi',
    binary: 'kimchi',
    args: ['--mode', 'acp'],
    registryId: 'kimchi',
    docsUrl: 'https://kimchi.dev',
    installCommand: 'brew install getkimchi/tap/kimchi',
    installHint: 'Install Kimchi CLI (kimchi) on PATH, then reconnect.',
    description:
      "CLI only. Runs Kimchi over the Agent Client Protocol (kimchi --mode acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'minion-code',
    label: 'Minion Code',
    binary: 'minion-code',
    args: ['acp'],
    runner: { tool: 'uvx', package: 'minion-code' },
    registryId: 'minion-code',
    docsUrl: 'https://github.com/femto/minion-code',
    installCommand: 'uv tool install minion-code',
    installHint: 'Install minion-code via uv (or have uvx available on PATH), then reconnect.',
    description:
      "CLI / uvx. Runs Minion Code over the Agent Client Protocol (minion-code acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'muse-code',
    label: 'Muse Code',
    binary: 'muse',
    args: ['acp'],
    registryId: 'muse-code',
    extraEnv: {
      MUSE_EXPERIMENTAL_ACP: 'on',
    },
    docsUrl: 'https://dev.meta.ai/docs/muse-code',
    installHint: 'Install Meta Muse Code (muse) from dev.meta.ai/docs/muse-code, then reconnect.',
    description:
      "CLI only. Runs Meta's Muse Code agent over the Agent Client Protocol (muse acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'nova',
    label: 'Nova',
    binary: 'nova',
    args: ['acp'],
    runner: { tool: 'npx', package: '@compass-ai/nova' },
    registryId: 'nova',
    docsUrl: 'https://www.compassap.ai/portfolio/nova.html',
    installCommand: 'npm install -g @compass-ai/nova',
    installHint: 'Install @compass-ai/nova (or have npx available on PATH), then reconnect.',
    description:
      "CLI / npx. Runs Compass AI Nova over the Agent Client Protocol (nova acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'pi-acp',
    label: 'pi ACP',
    binary: 'pi-acp',
    args: [],
    runner: { tool: 'npx', package: 'pi-acp' },
    registryId: 'pi-acp',
    docsUrl: 'https://github.com/svkozak/pi-acp',
    installCommand: 'npm install -g pi-acp',
    installHint: 'Install pi-acp (or have npx available on PATH), then reconnect.',
    description:
      "CLI / npx. Runs pi coding agent over the Agent Client Protocol (pi-acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'poolside',
    label: 'Poolside',
    binary: 'pool',
    alternateBinaries: [
      'pool-darwin-arm64',
      'pool-darwin-amd64',
      'pool-linux-arm64',
      'pool-linux-amd64',
    ],
    args: ['acp'],
    registryId: 'poolside',
    docsUrl: 'https://poolside.ai',
    installCommand: 'curl -fsSL https://poolside.ai/install.sh | sh',
    installHint: 'Install Poolside CLI (pool) on PATH, then reconnect.',
    description:
      "CLI only. Runs Poolside's coding agent over the Agent Client Protocol (pool acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'sigit',
    label: 'siGit Code',
    binary: 'sigit',
    args: [],
    runner: { tool: 'npx', package: '@smbcloud/sigit' },
    registryId: 'sigit',
    docsUrl: 'https://github.com/getsigit/sigit',
    installCommand: 'npm install -g @smbcloud/sigit',
    installHint: 'Install siGit Code (sigit) or have npx available on PATH, then reconnect.',
    description:
      "CLI / npx. Runs siGit Code over the Agent Client Protocol (sigit). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'stakpak',
    label: 'Stakpak',
    binary: 'stakpak',
    args: ['acp'],
    registryId: 'stakpak',
    docsUrl: 'https://stakpak.dev',
    installCommand: 'brew install stakpak/tap/stakpak',
    installHint: 'Install Stakpak CLI (stakpak) on PATH, then reconnect.',
    description:
      "CLI only. Runs Stakpak DevOps agent over the Agent Client Protocol (stakpak acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
  {
    provider: 'vtcode',
    label: 'VT Code',
    binary: 'vtcode',
    args: ['acp'],
    registryId: 'vtcode',
    extraEnv: {
      VT_ACP_ENABLED: '1',
      VT_ACP_ZED_ENABLED: '1',
    },
    docsUrl: 'https://github.com/vinhnx/VTCode/blob/main/docs/guides/zed-acp.md',
    installCommand: 'cargo install vtcode',
    installHint: 'Install VT Code (vtcode) on PATH, then reconnect.',
    description:
      "CLI only. Runs VT Code over the Agent Client Protocol (vtcode acp). Native edits and commands are vetoed; host actions run through Kory's tool bridge.",
  },
];

export const BUILTIN_ACP_CLI_BY_PROVIDER: ReadonlyMap<ProviderName, BuiltinAcpCliSpec> = new Map(
  BUILTIN_ACP_CLI_SPECS.map((spec) => [spec.provider, spec]),
);

export const BUILTIN_ACP_CLI_PROVIDER_NAMES: readonly ProviderName[] = BUILTIN_ACP_CLI_SPECS.map(
  (spec) => spec.provider,
);

export function isBuiltinAcpCliProvider(name: ProviderName): boolean {
  return BUILTIN_ACP_CLI_BY_PROVIDER.has(name);
}

export class BuiltinAcpCliProvider implements Provider {
  readonly imageInputTransport = 'none' as const;
  readonly name: ProviderName;
  readonly supportsFreshConversation = true;
  readonly lifecycle: ProviderLifecycle = {
    capabilities: (): LifecycleCapabilities => ({
      version: 1,
      interrupt: true,
      resume: false,
      resumeAfterRestart: false,
      steerInFlight: false,
      rollback: true,
      fork: false,
      terminalStatusQuality: 'strong',
    }),
    resumeHandle: () => null,
  };

  private discoveredModels: ModelDef[] | null = null;
  private lastProbeAt = 0;
  private lastProbeError: string | undefined;
  private probeOk = false;

  constructor(
    readonly config: ProviderConfig,
    readonly spec: BuiltinAcpCliSpec,
  ) {
    this.name = spec.provider;
  }

  private findDirectBinary(): string | null {
    const primary = whichBinary(this.spec.binary);
    if (primary) return primary;
    if (this.spec.alternateBinaries) {
      for (const alt of this.spec.alternateBinaries) {
        const hit = whichBinary(alt);
        if (hit) return hit;
      }
    }
    return null;
  }

  /** Resolve the executable + args to spawn. Prefers a globally installed
   *  binary on PATH; falls back to `npx` / `uvx` when the spec declares a
   *  package runner. */
  resolveLaunch(): { command: string; args: string[]; viaRunner: boolean } | null {
    const bin = this.findDirectBinary();
    if (bin) {
      return { command: bin, args: [...this.spec.args], viaRunner: false };
    }
    if (this.spec.runner) {
      const runnerBin = whichBinary(this.spec.runner.tool);
      if (runnerBin) {
        const prefix =
          this.spec.runner.tool === 'npx'
            ? ['-y', this.spec.runner.package]
            : [this.spec.runner.package];
        return {
          command: runnerBin,
          args: [...prefix, ...this.spec.args],
          viaRunner: true,
        };
      }
    }
    return null;
  }

  isAvailable(): boolean {
    if (this.config.disabled) return false;
    if (this.findDirectBinary()) return true;
    // Allow runner-backed ACP agents (npx/uvx) only when explicitly enabled,
    // never on speculative auto-detect — having Node/uv installed must not
    // auto-enable every npx/uvx agent on the machine.
    if (this.spec.runner && !this.config.autoDetected && whichBinary(this.spec.runner.tool)) {
      return true;
    }
    return false;
  }

  listModels(): ModelDef[] {
    if (!this.isAvailable()) return [];
    if (this.discoveredModels && this.discoveredModels.length > 0) {
      return this.discoveredModels;
    }
    return [this.defaultModelDef()];
  }

  isModelCatalogAuthoritative(): boolean {
    return this.probeOk;
  }

  getModelDiscoveryError(): string | undefined {
    return this.lastProbeError;
  }

  async refreshModels(forceRefresh = false): Promise<ModelDef[]> {
    return this.discoverModels(forceRefresh);
  }

  /** Probe the CLI over ACP to discover its live model catalog. Always advances
   *  `lastProbeAt` — including on failure — so status renders never loop. */
  async discoverModels(force = false): Promise<ModelDef[]> {
    const now = Date.now();
    if (!force && this.lastProbeAt > 0 && now - this.lastProbeAt < MODELS_CACHE_TTL_MS) {
      return this.listModels();
    }
    const launch = this.resolveLaunch();
    if (!launch) {
      this.lastProbeAt = now;
      this.probeOk = false;
      this.lastProbeError = `${this.spec.label} (${this.spec.binary}) was not found on PATH.`;
      this.discoveredModels = [];
      return [];
    }
    const verdict = await probeAcpAgent(
      {
        id: String(this.spec.provider),
        label: this.spec.label,
        command: launch.command,
        args: launch.args,
      },
      {
        secretEnv: this.spec.extraEnv ? { ...this.spec.extraEnv } : undefined,
      },
    );
    this.lastProbeAt = Date.now();
    if (!verdict.ok) {
      this.probeOk = false;
      this.lastProbeError = verdict.error ?? `${this.spec.label} ACP probe failed.`;
      this.discoveredModels = [];
      return this.listModels();
    }
    this.probeOk = true;
    this.lastProbeError = undefined;
    const ids = verdict.models.length > 0 ? verdict.models : [ACP_DEFAULT_MODEL_ID];
    this.discoveredModels = ids.map((id) =>
      id === ACP_DEFAULT_MODEL_ID
        ? this.defaultModelDef()
        : {
            id,
            name: id,
            provider: this.name,
            apiModelId: id,
            contextWindow: 0,
            maxOutputTokens: 0,
            supportsAttachments: false,
            supportsStreaming: true,
          },
    );
    return this.discoveredModels;
  }

  async verifyConnection(): Promise<{ ok: boolean; error?: string }> {
    const launch = this.resolveLaunch();
    if (!launch) {
      return {
        ok: false,
        error: `${this.spec.label} (${this.spec.binary}) was not found on PATH. ${this.spec.installHint}`,
      };
    }
    await this.discoverModels(true);
    if (!this.probeOk) {
      return {
        ok: false,
        error: this.lastProbeError ?? `${this.spec.label} did not complete the ACP handshake.`,
      };
    }
    return { ok: true };
  }

  private defaultModelDef(): ModelDef {
    return {
      id: ACP_DEFAULT_MODEL_ID,
      name: `${this.spec.label} (agent default)`,
      provider: this.name,
      apiModelId: ACP_DEFAULT_MODEL_ID,
      contextWindow: 0,
      maxOutputTokens: 0,
      supportsAttachments: false,
      supportsStreaming: true,
    };
  }

  async *streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    const launch = this.resolveLaunch();
    if (!launch) {
      yield {
        type: 'error',
        error: `${this.spec.label} (${this.spec.binary}) was not found on PATH. ${this.spec.installHint}`,
      };
      return;
    }

    const researchOnly = request.capabilityProfile === 'research-only';
    const nativeToolsDisabled = request.nativeToolsDisabled === true;
    const wireKoryMcp = !researchOnly && !nativeToolsDisabled;
    const includeHarnessNote = wireKoryMcp && !!request.sessionId;
    const prompt = buildAcpPrompt(request.systemPrompt, request.messages, includeHarnessNote);
    if (!prompt.trim()) {
      yield { type: 'error', error: `${this.spec.label}: empty prompt` };
      return;
    }

    const privateWorkspace = nativeToolsDisabled;
    const sessionCwd = privateWorkspace
      ? mkdtempSync(join(tmpdir(), `kory-${String(this.spec.provider)}-private-`))
      : request.workingDirectory?.trim() || process.cwd();
    const cleanupPrivate = () => {
      if (privateWorkspace) discardTree(sessionCwd);
    };

    const bridgeGrantLease =
      wireKoryMcp && request.sessionId
        ? createKoryBridgeGrantLease(request.sessionId, request.harnessRole ?? 'manager')
        : undefined;
    let mcpServers: AcpStdioMcpServer[] = [];
    if (wireKoryMcp && request.sessionId) {
      const servers = buildKoryCliMcpConfig(
        {
          provider: this.name,
          role: request.harnessRole ?? 'manager',
          sandbox: request.sandbox,
          workingDirectory: sessionCwd,
          sessionId: request.sessionId,
          systemPrompt: request.systemPrompt ?? '',
          tools: request.tools ?? [],
          bridgeGrantLease,
        },
        this.name,
      );
      mcpServers = (servers ?? []).map((server) => ({
        name: server.name,
        command: server.command,
        args: server.args,
        env: server.env,
      }));
      if (mcpServers.length === 0 && !resolveKoryBridgeScript()) {
        bridgeGrantLease?.cleanup();
        cleanupPrivate();
        yield { type: 'error', error: koryBridgeUnavailableError(this.name) };
        return;
      }
    }

    const extraEnv = this.spec.extraEnv ? { ...this.spec.extraEnv } : {};
    let spawnEnv = buildAcpChildEnv(extraEnv);
    let spawnCommand = launch.command;
    let spawnArgs = [...launch.args];
    let jail: ReturnType<typeof buildSoftJail> | null = null;
    if (request.sandbox) {
      jail = buildSoftJail(spawnEnv, [], {}, request.sessionId);
      spawnEnv = { ...jail.env, ...extraEnv };
      const policy = inferenceSandboxPolicy(request.sandbox);
      const wrapped = wrapCommand(launch.command, [...launch.args], {
        cwd: sessionCwd,
        homeDir: jail.env.HOME as string,
        configDirs: [jail.env.HOME as string, sessionCwd],
        policy,
      });
      spawnCommand = wrapped.command;
      spawnArgs = wrapped.args;
    }

    const permissionProfile = researchOnly || nativeToolsDisabled ? 'read-only' : 'bridge-only';
    const client = new AcpClient({
      command: spawnCommand,
      args: spawnArgs,
      cwd: sessionCwd,
      env: spawnEnv,
      providerName: this.name,
      label: this.spec.label,
      permissionProfile,
    });

    const teardown = async () => {
      await client.disconnect().catch(() => undefined);
      bridgeGrantLease?.cleanup();
      jail?.cleanup();
      cleanupPrivate();
    };

    let sessionId: string;
    try {
      const init = await client.connect();
      if (init.protocolVersion !== 1) {
        throw new Error(`agent speaks ACP protocol ${init.protocolVersion}; Kory supports 1`);
      }
      const session = await client.newSession({ cwd: sessionCwd, mcpServers });
      sessionId = session.sessionId;

      const offered = session.configOptions ?? [];
      const modelOption = offered.find((o) => o.id === 'model' || o.category === 'model');
      const requestedModel = request.model?.trim();
      if (requestedModel && requestedModel !== ACP_DEFAULT_MODEL_ID) {
        const allowed = (modelOption?.options ?? []).map((o) => o.value);
        if (!modelOption || !allowed.includes(requestedModel)) {
          throw new Error(`${this.spec.label} does not offer model "${requestedModel}"`);
        }
        await client.setConfigOption(sessionId, modelOption.id, requestedModel);
      }
      const modeOption = offered.find((o) => o.id === 'mode' || o.category === 'mode');
      if (
        (researchOnly || nativeToolsDisabled) &&
        modeOption?.options?.some((o) => o.value === 'plan')
      ) {
        await client.setConfigOption(sessionId, modeOption.id, 'plan');
      }
    } catch (err) {
      await teardown();
      const diagnostic = safeProviderDiagnostic(
        this.name,
        'configuration',
        err instanceof Error ? err.message : String(err),
      );
      providerLog.warn(diagnostic, `${this.spec.label} ACP session negotiation failed`);
      yield { type: 'error', error: safeProviderFailureMessage(this.name, diagnostic) };
      return;
    }

    try {
      yield* streamAcpTurn({
        client,
        sessionId,
        promptBlocks: [{ type: 'text', text: prompt }],
        korySessionId: request.sessionId,
        signal: request.signal,
        providerName: this.name,
        label: this.spec.label,
      });
    } finally {
      await teardown();
    }
  }
}
