#!/usr/bin/env bun
/**
 * Compile-and-smoke driver for the embedded-backend compile regression test.
 *
 * This runs in its own plain bun process, never inside `bun test`: once the
 * test harness has loaded backend modules, nested Bun.build invocations over
 * the same module graph fail reading node_modules files inside the isolated
 * store, and compiled binaries spawned directly from the harness exit 1
 * without output. Both effects vanish in a plain script process, which is
 * also the shape of the production compile route.
 *
 * Input: argv[2] is a JSON params file:
 *   entrypoint, outfile, rawOutfile, bunTarget, relayUrl,
 *   contractsInput, stagingInput, resultsPath
 * `contractsInput`/`stagingInput` are paths to JSON smoke inputs (without
 * resultPath, which the driver allocates per run). The results file receives
 * { compiles, contracts, staging, raw } where each smoke entry is either
 * { output } or { error, detail }.
 */

import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileEmbeddedBackend, embeddedBackendBuildConfig } from './build-embedded-backend';

interface SmokeResult {
  output?: unknown;
  error?: string;
  detail?: string;
}

function runSmoke(executable: string, inputPath: string): SmokeResult {
  const dir = dirname(inputPath);
  const id = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  const resultPath = join(dir, `smoke-result-${id}.json`);
  const input = JSON.parse(readFileSync(inputPath, 'utf8')) as Record<string, unknown>;
  writeFileSync(inputPath, JSON.stringify({ ...input, resultPath }));
  const stdoutPath = join(dir, `smoke-stdout-${id}.log`);
  const stderrPath = join(dir, `smoke-stderr-${id}.log`);
  const stdoutFd = openSync(stdoutPath, 'w');
  const stderrFd = openSync(stderrPath, 'w');
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync(executable, [inputPath], {
      stdio: ['ignore', stdoutFd, stderrFd],
      timeout: 60_000,
      env: { PATH: process.env.PATH },
    });
  } finally {
    closeSync(stdoutFd);
    closeSync(stderrFd);
  }
  const detail =
    `status ${result.status} error ${result.error ?? 'none'} ` +
    `stdout: ${readFileSync(stdoutPath, 'utf8').slice(0, 2000)} ` +
    `stderr: ${readFileSync(stderrPath, 'utf8').slice(0, 2000)}`;
  if (result.error || result.status !== 0) {
    return { error: 'smoke process failed', detail };
  }
  try {
    return { output: JSON.parse(readFileSync(resultPath, 'utf8')) };
  } catch (error) {
    return { error: `smoke wrote no result file: ${error}`, detail };
  }
}

export async function runCompileSmokeDriver(paramsPath: string): Promise<void> {
  const params = JSON.parse(readFileSync(paramsPath, 'utf8')) as {
    entrypoint: string;
    outfile: string;
    rawOutfile: string;
    bunTarget: Bun.Build.CompileTarget;
    relayUrl: string;
    contractsInput: string;
    stagingInput: string;
    resultsPath: string;
  };
  const results: Record<string, unknown> = {};
  await compileEmbeddedBackend({
    entrypoint: params.entrypoint,
    outfile: params.outfile,
    bunTarget: params.bunTarget,
    relayUrl: params.relayUrl,
  });
  // Same real entry/compile API without generation: the null source stub
  // cannot grant full-task contracts merely because a standalone exists.
  const rawConfig = embeddedBackendBuildConfig({
    entrypoint: params.entrypoint,
    outfile: params.rawOutfile,
    bunTarget: params.bunTarget,
  });
  rawConfig.plugins = [];
  const rawBuild = await Bun.build(rawConfig);
  if (!rawBuild.success) throw new AggregateError(rawBuild.logs, 'Raw compile smoke failed');
  results.compiles = 'ok';
  results.contracts = runSmoke(params.outfile, params.contractsInput);
  results.staging = runSmoke(params.outfile, params.stagingInput);
  results.raw = runSmoke(params.rawOutfile, params.contractsInput);
  writeFileSync(params.resultsPath, JSON.stringify(results));
}

if (import.meta.main) {
  await runCompileSmokeDriver(process.argv[2]).catch((error) => {
    process.stderr.write(`compile smoke driver failed: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
