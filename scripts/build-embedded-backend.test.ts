import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { collectCurrentV1SkillEvaluationContracts } from '../backend/scripts/build-current-v1-contracts';
import { loadV1SkillPackages } from '../backend/src/kory/skill-packages';
import { createKoryBridgeGrantLease } from '../backend/src/providers/bridge-grant';
import { detectHostTarget, embeddedBackendBuildConfig } from './build-embedded-backend';

const PROJECT_ROOT = resolve(import.meta.dir, '..');

describe('desktop embedded backend build', () => {
  test('preserves the host target triples, executable suffixes, and Linux resource compression', () => {
    const cases = [
      ['win32', 'x64', 'x86_64-pc-windows-msvc', 'bun-windows-x64', '.exe', false],
      ['win32', 'arm64', 'aarch64-pc-windows-msvc', 'bun-windows-arm64', '.exe', false],
      ['darwin', 'x64', 'x86_64-apple-darwin', 'bun-darwin-x64', '', false],
      ['darwin', 'arm64', 'aarch64-apple-darwin', 'bun-darwin-arm64', '', false],
      ['linux', 'x64', 'x86_64-unknown-linux-gnu', 'bun-linux-x64', '', true],
      ['linux', 'arm64', 'aarch64-unknown-linux-gnu', 'bun-linux-arm64', '', true],
    ] as const;
    for (const [platform, arch, rustTarget, bunTarget, suffix, compressResource] of cases) {
      expect(detectHostTarget(platform, arch)).toEqual({
        rustTarget,
        bunTarget,
        suffix,
        compressResource,
      });
    }
    expect(() => detectHostTarget('freebsd', 'x64')).toThrow('Unsupported platform');
    expect(() => detectHostTarget('linux', 'ia32')).toThrow('Unsupported linux arch');
  });

  test('uses Bun native compile options with the shared fresh-source plugin and an escaped relay define', () => {
    const options = {
      entrypoint: join(PROJECT_ROOT, 'backend/src/server.ts'),
      outfile: join(tmpdir(), 'unused-embedded-backend'),
      bunTarget: detectHostTarget().bunTarget,
      relayUrl: 'https://relay.example.test/path?value="quoted"\\tail',
      freebuffBridgeArtifact: 'synthetic-artifact',
    };
    const config = embeddedBackendBuildConfig(options);
    expect(config.entrypoints).toEqual([options.entrypoint]);
    expect(config.target).toBe('bun');
    expect(config.compile).toEqual({ target: options.bunTarget, outfile: options.outfile });
    expect(config.define).toEqual({ 'process.env.RELAY_URL': JSON.stringify(options.relayUrl) });
    expect(config.plugins?.map((plugin) => plugin.name)).toEqual([
      'current-v1-skill-evaluation-contracts',
      'bundled-v1-skill-pack-pin',
      'freebuff-mcp-bridge-artifact',
    ]);
    expect(config.external).toBeUndefined();
    expect(embeddedBackendBuildConfig({ ...options, relayUrl: undefined }).define).toBeUndefined();
  });

  test('bakes the backend build hash define only when a bundle hash is given', () => {
    const options = {
      entrypoint: join(PROJECT_ROOT, 'backend/src/server.ts'),
      outfile: join(tmpdir(), 'unused-embedded-backend'),
      bunTarget: detectHostTarget().bunTarget,
      relayUrl: 'https://relay.example.test',
      bundleHash: 'abc123def456',
    };
    expect(embeddedBackendBuildConfig(options).define).toEqual({
      'process.env.RELAY_URL': JSON.stringify(options.relayUrl),
      'process.env.KORYPHAIOS_BACKEND_BUILD_HASH': JSON.stringify(options.bundleHash),
    });
    // No relay URL still carries the build hash on its own.
    expect(embeddedBackendBuildConfig({ ...options, relayUrl: undefined }).define).toEqual({
      'process.env.KORYPHAIOS_BACKEND_BUILD_HASH': JSON.stringify(options.bundleHash),
    });
    expect(embeddedBackendBuildConfig({ ...options, bundleHash: undefined }).define).toEqual({
      'process.env.RELAY_URL': JSON.stringify(options.relayUrl),
    });
  });

  test('genuine host compile embeds immutable current helper contracts; raw compile stays fail-closed', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'kory-desktop-contract-compile-'));
    let entryScratch = '';
    try {
      const catalog = loadV1SkillPackages(join(PROJECT_ROOT, 'skills-v1'));
      expect(catalog.errors).toEqual([]);
      const metadata = collectCurrentV1SkillEvaluationContracts();
      expect(metadata.packages.some((pkg) => pkg.tasks.length > 0)).toBe(true);
      // The entrypoint must live inside the compile root: one outside it is
      // embedded under escape-relative virtual paths that normalize away the
      // /$bunfs prefix, so isCompiledStandalone() would misdetect the layout.
      entryScratch = mkdtempSync(join(PROJECT_ROOT, '.compile-smoke-entry-'));
      const entrypoint = join(entryScratch, 'current-contract-smoke.ts');
      writeFileSync(
        entrypoint,
        `
import { currentV1SkillEvaluationContracts } from ${JSON.stringify(join(PROJECT_ROOT, 'backend/src/eval/skills/skill-eval-current-contract.ts'))};
import { EMBEDDED_CURRENT_V1_SKILL_EVALUATION_CONTRACTS as embedded } from ${JSON.stringify(join(PROJECT_ROOT, 'backend/src/eval/skills/skill-eval-embedded-contracts.ts'))};
import { EMBEDDED_FREEBUFF_MCP_BRIDGE_BUNDLE as freebuffBridge } from ${JSON.stringify(join(PROJECT_ROOT, 'backend/src/providers/freebuff-embedded-mcp-bridge.ts'))};
import { prepareFreebuffBridge } from ${JSON.stringify(join(PROJECT_ROOT, 'backend/src/providers/freebuff-bridge-runtime.ts'))};
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join as joinPath } from 'node:path';
const input = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if (input.bridgeStaging) {
  const staging = input.bridgeStaging;
  const prepared = await prepareFreebuffBridge({
    runRoot: staging.runRoot,
    bunBinary: staging.bunBinary,
    runtimeKind: 'native',
    servers: [
      {
        name: 'kory',
        command: 'unused-host-runtime',
        args: [],
        transport: 'stdio',
        env: { KORY_BACKEND_URL: staging.backendUrl, KORY_BRIDGE_AUTH_FILE: staging.authFile },
      },
    ],
  });
  const runner = prepared.probeArgs[0];
  const bridgeDirectory = dirname(runner);
  const bundlePath = joinPath(bridgeDirectory, 'kory-mcp-bridge.js');
  const stagedBundle = readFileSync(bundlePath, 'utf8');
  const bridgeStaging = {
    size: stagedBundle.length,
    shebang: stagedBundle.startsWith('#!/usr/bin/env node'),
    exportsRunBridge: /\\brunBridge\\b/.test(stagedBundle),
    probeFlag: prepared.probeArgs[1] === '--probe',
    cleaned: false,
  };
  await prepared.cleanup();
  bridgeStaging.cleaned = !existsSync(bridgeDirectory);
  writeFileSync(input.resultPath, JSON.stringify({ bridgeStaging }));
} else {
  const { packages, contractVersion } = input;
  const rows = packages.map((pkg) => ({
    packageName: pkg.sidecar.name,
    contracts: [...currentV1SkillEvaluationContracts(pkg, contractVersion)],
    stalePackageCount: currentV1SkillEvaluationContracts({ ...pkg, sidecar: { ...pkg.sidecar, version: pkg.sidecar.version + '-stale' } }, contractVersion).size,
    staleEpochCount: currentV1SkillEvaluationContracts(pkg, contractVersion + 1).size,
  }));
  function frozen(value) {
    return !value || typeof value !== 'object' || (Object.isFrozen(value) && Object.values(value).every(frozen));
  }
  const freebuffBridgeArtifact = typeof freebuffBridge === 'string'
    ? {
        length: freebuffBridge.length,
        shebang: freebuffBridge.startsWith('#!/usr/bin/env node'),
        exportsRunBridge: /\\brunBridge\\b/.test(freebuffBridge),
      }
    : null;
  writeFileSync(input.resultPath, JSON.stringify({ rows, metadata: embedded, frozen: frozen(embedded), freebuffBridgeArtifact, relayUrl: process.env.RELAY_URL }));
}
`,
      );
      const target = detectHostTarget();
      const outfile = join(scratch, `with-contracts${target.suffix}`);
      const rawOutfile = join(scratch, `without-contracts${target.suffix}`);
      const relayUrl = 'https://relay.example.test/path?value="quoted"\\tail';
      // Neither the compiles nor the compiled smoke executables can run inside
      // this harness process: once `bun test` has loaded backend modules,
      // nested Bun.build invocations fail reading node_modules inside the
      // isolated store, and compiled binaries spawned directly from the
      // harness exit 1 without output. A plain script child — the same shape
      // as the production compile route — does both and reports through files.
      const contractsInput = join(scratch, 'contracts-input.json');
      writeFileSync(
        contractsInput,
        JSON.stringify({ packages: catalog.packages, contractVersion: metadata.contractVersion }),
      );
      const stagingInput = join(scratch, 'staging-input.json');
      const lease = createKoryBridgeGrantLease('compiled-freebuff-stage', 'critic');
      const stagedRoot = mkdtempSync(join(tmpdir(), 'kory-compiled-freebuff-stage-'));
      try {
        const grant = lease.grant(['mcp:catalog', 'mcp:execute']);
        writeFileSync(
          stagingInput,
          JSON.stringify({
            bridgeStaging: {
              runRoot: stagedRoot,
              authFile: grant.path,
              backendUrl: 'http://127.0.0.1:9',
              bunBinary: process.execPath,
            },
          }),
        );
        const paramsPath = join(scratch, 'driver-params.json');
        const resultsPath = join(scratch, 'driver-results.json');
        writeFileSync(
          paramsPath,
          JSON.stringify({
            entrypoint,
            outfile,
            rawOutfile,
            bunTarget: target.bunTarget,
            relayUrl,
            contractsInput,
            stagingInput,
            resultsPath,
          }),
        );
        const driverRun = spawnSync(
          process.execPath,
          [
            '--no-env-file',
            join(PROJECT_ROOT, 'scripts/embedded-backend-compile-smoke.ts'),
            paramsPath,
          ],
          {
            encoding: 'utf8',
            timeout: 300_000,
            env: { PATH: process.env.PATH, HOME: process.env.HOME },
          },
        );
        if (driverRun.status !== 0) {
          throw new Error(
            `compile smoke driver failed with status ${driverRun.status}: ${driverRun.stderr || driverRun.stdout}`,
          );
        }
        const results = JSON.parse(readFileSync(resultsPath, 'utf8')) as {
          compiles: string;
          contracts: { output?: any; error?: string; detail?: string };
          staging: { output?: any; error?: string; detail?: string };
          raw: { output?: any; error?: string; detail?: string };
        };
        expect(results.compiles).toBe('ok');
        expect(statSync(outfile).size).toBeGreaterThan(0);
        expect(statSync(rawOutfile).size).toBeGreaterThan(0);

        if (!results.contracts.output) {
          throw new Error(
            `contracts smoke: ${results.contracts.error} ${results.contracts.detail}`,
          );
        }
        const compiled = results.contracts.output;
        expect(compiled.metadata).toEqual(metadata);
        expect(compiled.frozen).toBe(true);
        expect(compiled.freebuffBridgeArtifact.length).toBeGreaterThan(100_000);
        expect(compiled.freebuffBridgeArtifact.shebang).toBe(true);
        expect(compiled.freebuffBridgeArtifact.exportsRunBridge).toBe(true);
        expect(compiled.relayUrl).toBe(relayUrl);

        if (!results.staging.output) {
          throw new Error(`staging smoke: ${results.staging.error} ${results.staging.detail}`);
        }
        const staged = results.staging.output;
        expect(staged.bridgeStaging.size).toBeGreaterThan(100_000);
        expect(staged.bridgeStaging.shebang).toBe(true);
        expect(staged.bridgeStaging.exportsRunBridge).toBe(true);
        expect(staged.bridgeStaging.probeFlag).toBe(true);
        expect(staged.bridgeStaging.cleaned).toBe(true);

        if (!results.raw.output) {
          throw new Error(`raw smoke: ${results.raw.error} ${results.raw.detail}`);
        }
        const raw = results.raw.output;
        expect(raw.metadata).toBeNull();
        expect(raw.freebuffBridgeArtifact).toBeNull();
        expect(raw.rows.every((row: { contracts: unknown[] }) => row.contracts.length === 0)).toBe(
          true,
        );

        const expected = metadata.packages.map((pkg) => ({
          packageName: pkg.packageName,
          contracts: pkg.tasks.map((task) => [
            task.taskId,
            {
              evaluationContractVersion: metadata.contractVersion,
              evaluationContractHash: task.evaluationContractHash,
              materializerIds: task.materializerIds,
              scorerIds: task.scorerIds,
            },
          ]),
          stalePackageCount: 0,
          staleEpochCount: 0,
        }));
        expect(compiled.rows).toEqual(expected);
      } finally {
        lease.cleanup();
        rmSync(stagedRoot, { recursive: true, force: true });
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
      if (entryScratch) rmSync(entryScratch, { recursive: true, force: true });
    }
  }, 300_000);
});
