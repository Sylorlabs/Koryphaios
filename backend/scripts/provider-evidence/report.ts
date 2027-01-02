import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import type { LifecycleCapabilities, ProviderEvent } from '../../src/providers/types';
import { hostOS } from '../../src/runtime/platform';

export type Layer = 'simulation' | 'offline' | 'live';
export type Role = 'manager' | 'worker' | 'service' | 'transport';
export type Outcome = 'passed' | 'failed' | 'unsupported' | 'blocked' | 'untested';
export interface Result {
  role: Role;
  layer: Layer;
  scenario: string;
  outcome: Outcome;
  reason?: string;
  trace?: string[];
  version?: string;
}
export interface Route {
  name: string;
  adapter: string;
  transport: string;
  nonChat?: boolean;
  offlineTransport?: 'loopback via baseUrl' | 'loopback via fetch routing';
  declared?: LifecycleCapabilities;
  results: Result[];
}

export const roles = ['manager', 'worker'] as const;
export const layers = ['simulation', 'offline', 'live'] as const;

// Report only fixed vocabulary. Never serialize provider errors, user content,
// raw test output or identifiers supplied by a child process.
export class CheckFailure extends Error {}
export function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new CheckFailure(reason);
}

export function record(route: Route, result: Result) {
  if (
    route.results.some(
      (r) => r.role === result.role && r.layer === result.layer && r.scenario === result.scenario,
    )
  )
    throw new Error('Duplicate provider evidence row');
  route.results.push(result);
}

export async function observe(
  route: Route,
  layer: Layer,
  role: Role,
  scenario: string,
  run: (trace: string[]) => Promise<void>,
  version?: string,
) {
  const trace: string[] = [];
  const row = { layer, role, scenario, trace, version };
  try {
    await run(trace);
  } catch (e) {
    record(route, {
      ...row,
      outcome: 'failed',
      reason: e instanceof CheckFailure ? e.message : 'Fixture or adapter threw an exception',
    });
    return;
  }
  record(route, { ...row, outcome: 'passed' });
}

const eventNames = new Set([
  'content_delta',
  'thinking_delta',
  'thinking_stop',
  'tool_use_start',
  'tool_use_delta',
  'tool_use_stop',
  'usage_update',
  'waiting',
  'retry_scheduled',
  'attempt_reset',
  'file_edit',
  'tool_executed',
  'complete',
  'error',
  'cli_commands',
]);
export function eventName(event: ProviderEvent) {
  return eventNames.has(event.type) ? event.type : 'unknown';
}

export function fillGaps(route: Route, nonChat: boolean) {
  const serviceCases = route.results.filter(
    (r) => r.role === 'service' && r.layer === 'simulation',
  );
  for (const layer of layers) {
    for (const { scenario } of serviceCases)
      if (
        !route.results.some(
          (r) => r.role === 'service' && r.layer === layer && r.scenario === scenario,
        )
      )
        record(route, { layer, role: 'service', scenario, outcome: 'untested' });
    for (const role of roles) {
      const missing = (scenario: string, outcome: Outcome = 'untested', reason?: string) => {
        if (
          !route.results.some(
            (r) => r.layer === layer && r.role === role && r.scenario === scenario,
          )
        )
          record(route, { layer, role, scenario, outcome, reason });
      };
      if (nonChat) {
        missing('chat', 'unsupported', 'No chat contract');
        continue;
      }
      missing('generation');
      missing('priority-queue');
      if (route.name !== 'codex' && route.declared?.steerInFlight === false)
        missing('native-steer', 'unsupported', 'No in-flight input channel declared');
      else missing('native-steer');
      if (route.name === 'capy')
        missing('tools', 'unsupported', 'Thread API refuses client-defined tools');
      else missing('tools');
    }
  }
}

// Use resolved packages (including Bun's isolated linker), not semver ranges.
function installedVersion(name: string) {
  let dir = dirname(createRequire(import.meta.url).resolve(name));
  while (dirname(dir) !== dir) {
    const path = join(dir, 'package.json');
    if (existsSync(path)) {
      const pkg = JSON.parse(readFileSync(path, 'utf8'));
      if (pkg.name === name) return pkg.version;
    }
    dir = dirname(dir);
  }
  return 'unknown';
}
export function report(routes: Route[], revision: string) {
  const totals: Record<Layer, Record<Outcome, number>> = {
    simulation: { passed: 0, failed: 0, blocked: 0, unsupported: 0, untested: 0 },
    offline: { passed: 0, failed: 0, blocked: 0, unsupported: 0, untested: 0 },
    live: { passed: 0, failed: 0, blocked: 0, unsupported: 0, untested: 0 },
  };
  for (const route of routes) for (const r of route.results) totals[r.layer][r.outcome]++;
  const installed = Object.fromEntries(
    [
      'openai',
      '@anthropic-ai/sdk',
      '@anthropic-ai/bedrock-sdk',
      '@google/genai',
      '@codebuff/sdk',
    ].map((name) => [name, installedVersion(name)]),
  );
  return {
    schema: 1,
    installed,
    generated: new Date().toISOString(),
    revision,
    platform: hostOS(),
    arch: process.arch,
    bun: Bun.version,
    totals,
    routes,
  };
}
