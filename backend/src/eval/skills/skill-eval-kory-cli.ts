import { spawn } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  lstatSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SkillEvalExecutor } from './skill-eval-execution';
import type { SkillInfrastructureFailure } from '../../kory/skill-evaluations';

/**
 * Koryphaios' own CLI as the evaluation subject.
 *
 * `scripts/kory-cli.ts run` creates a chat in the running backend, sends one agent
 * turn, and follows it to completion. Unlike the OpenCode adapter, the process that
 * does the work is the backend, not the CLI: the CLI is an HTTP client, so wrapping it
 * in `sandbox-exec` would confine nothing. The turn runs inside the session workspace
 * named by `--cwd`, which is the pair's private directory.
 *
 * That difference is recorded rather than hidden: the runtime identity says the
 * subject is the Kory backend, and every evidence line names the CLI, the model and
 * the reasoning level that produced the turn. Nothing about this adapter can make a
 * turn look sandboxed when it is not.
 */

const BACKEND = `http://${process.env.KORYPHAIOS_HOST?.trim() || '127.0.0.1'}:${process.env.KORYPHAIOS_PORT?.trim() || '3001'}`;
const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  '.next',
  'dist',
  'build',
  '.cache',
  '.turbo',
  '.svelte-kit',
]);

export const KORY_CLI_AGENTIC_MODE = 'kory-cli-agentic';
export const KORY_CLI_DEFAULT_MODEL = 'inferhub/deepseek-v4.1-flash-1017';
/** The operator's stated fallback when the primary provider is down. */
export const KORY_CLI_FALLBACK_MODEL = 'inferhub/glm-5.3-flash';

/**
 * The operator's ordering for a subject that has to keep working when a provider is out:
 * deepseek on inferhub, the cheaper inferhub model next, and vyceai's GLM flash when inferhub
 * itself is unavailable. Only a provider the backend has actually verified for this account
 * is eligible, so an exhausted budget or an unconfigured key is a subject failure rather
 * than a scored candidate answer.
 */
export const KORY_CLI_FALLBACK_CHAIN = [
  'inferhub/deepseek-v4.1-flash-1017',
  'inferhub/glm-5.3-flash',
  'vyceai/glm-5.3-flash',
] as const;

export interface KoryCliAgenticOptions {
  model?: string;
  reasoning?: string;
  wallClockMs?: number;
  runnerPath?: string;
  backendBaseUrl?: string;
}

type Fingerprint = { size: number; mtimeMs: number };

function fingerprintWorkspace(root: string): Map<string, Fingerprint> {
  const files = new Map<string, Fingerprint>();
  const walk = (directory: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(directory);
    } catch {
      return;
    }
    for (const name of entries) {
      if (SKIPPED_DIRECTORIES.has(name)) continue;
      const path = join(directory, name);
      let stat;
      try {
        stat = lstatSync(path);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(path);
        continue;
      }
      if (!stat.isFile()) continue;
      files.set(path.slice(root.length + 1), { size: stat.size, mtimeMs: stat.mtimeMs });
    }
  };
  walk(root);
  return files;
}

function changedPaths(before: Map<string, Fingerprint>, after: Map<string, Fingerprint>): string[] {
  const changed: string[] = [];
  for (const [path, stat] of after) {
    const previous = before.get(path);
    if (!previous || previous.size !== stat.size || previous.mtimeMs !== stat.mtimeMs)
      changed.push(path);
  }
  for (const path of before.keys()) if (!after.has(path)) changed.push(`${path} (deleted)`);
  return changed.sort();
}

async function backendHealthy(base: string): Promise<boolean> {
  try {
    const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return false;
    const body = (await response.json()) as { ok?: boolean };
    return body.ok !== false;
  } catch {
    return false;
  }
}

/**
 * Composes the prompt handed to `kory-cli.ts run`. The `without-skill` arm sends only
 * the task prompt; the `with-skill` arm appends the candidate skill's `SKILL.md` so the
 * paired evaluation actually measures the candidate skill revision under test.
 */
export function koryCliAgenticPrompt(taskPrompt: string, skillContext: string | null): string {
  const trimmedSkill = skillContext?.trim();
  if (!trimmedSkill) return taskPrompt;
  return `${taskPrompt}\n\n## Active skill guidance\n\nFollow the skill guidance below for this task:\n\n${trimmedSkill}`;
}

interface UsableProvider {
  name: string;
  model: string;
}

/**
 * Reads the backend's own provider status. A model is only usable when its provider is
 * authenticated, verified and publishing that exact model, which is the same bar the
 * manager's `resolveProvider` applies before it accepts a turn.
 */
async function usableProviderFor(
  base: string,
  model: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const separator = model.indexOf('/');
  if (separator <= 0) return { ok: false, reason: `${model} is not a provider/model id` };
  const provider = model.slice(0, separator);
  const modelId = model.slice(separator + 1);
  try {
    const tokenResponse = await fetch(`${base}/api/auth/session`, { method: 'POST' });
    if (!tokenResponse.ok)
      return {
        ok: false,
        reason: `backend refused a local session token (${tokenResponse.status})`,
      };
    const tokenPayload = (await tokenResponse.json()) as {
      data?: { bearerToken?: string };
      bearerToken?: string;
    };
    const bearer = tokenPayload.data?.bearerToken ?? tokenPayload.bearerToken;
    if (!bearer) return { ok: false, reason: 'backend returned no local session token' };
    const response = await fetch(`${base}/api/providers`, { headers: { authorization: bearer } });
    if (!response.ok)
      return { ok: false, reason: `provider status request failed (${response.status})` };
    const payload = (await response.json()) as { data?: unknown };
    const rows = Array.isArray(payload.data)
      ? (payload.data as Array<Record<string, unknown>>)
      : [];
    const row = rows.find((item) => item?.name === provider);
    if (!row)
      return { ok: false, reason: `provider ${provider} is not configured on this backend` };
    if (row.authenticated !== true)
      return { ok: false, reason: `provider ${provider} has no verified credential` };
    if (row.connectionState !== 'verified') {
      return {
        ok: false,
        reason: `provider ${provider} is ${String(row.connectionState ?? 'unknown')}, not verified`,
      };
    }
    const models = Array.isArray(row.models) ? (row.models as string[]) : [];
    if (models.length > 0 && !models.includes(modelId)) {
      return { ok: false, reason: `provider ${provider} does not publish ${modelId}` };
    }
    return { ok: true };
  } catch (error: unknown) {
    return {
      ok: false,
      reason: `provider status request failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Reports the availability of every model the operator approved. The run keeps the model it
 * was told to use, so the ledger never claims a fallback model did work it did not do; when
 * the named model is unusable this list tells the operator which approved model to re-run.
 */
async function describeModelAvailability(base: string, preferred: string): Promise<string[]> {
  const candidates = [preferred, ...KORY_CLI_FALLBACK_CHAIN.filter((item) => item !== preferred)];
  const lines: string[] = [];
  for (const candidate of candidates) {
    const usable = await usableProviderFor(base, candidate);
    lines.push(`${candidate}: ${usable.ok ? 'available' : usable.reason}`);
  }
  return lines;
}

function runnerPath(options: KoryCliAgenticOptions): string {
  if (options.runnerPath) return options.runnerPath;
  // The repository root is two levels above backend/src/eval/skills.
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../../../scripts/kory-cli.ts');
}

export function createKoryCliAgenticExecutor(
  options: KoryCliAgenticOptions = {},
): SkillEvalExecutor {
  const model = (options.model ?? KORY_CLI_DEFAULT_MODEL).trim();
  const reasoning = (options.reasoning ?? 'high').trim();
  const wallClockMs = options.wallClockMs ?? 3_600_000;
  const base = options.backendBaseUrl ?? BACKEND;
  return {
    id: `kory-cli:${model}:${reasoning}`,
    subject: 'other',
    provider: model.includes('/') ? model.slice(0, model.indexOf('/')) : 'koryphaios',
    // The full provider/model id is what the operator named and what the CLI is given, so
    // it is also the identity recorded against the run.
    model,
    runtimeIdentity: `kory-backend:${model}:reasoning-${reasoning}:session-workspace`,
    tools: ['read', 'write', 'exec'],
    budget: { wallClockMs },
    execute: async (input) => {
      const started = Date.now();
      if (!(await backendHealthy(base))) {
        const infrastructureFailure: SkillInfrastructureFailure = {
          kind: 'setup',
          retryable: true,
          evidence: [`Kory backend is not reachable at ${base}`],
          detail: `Kory backend is not reachable at ${base}; start it with \`bun run user -- --no-window\``,
        };
        return {
          output: '',
          evidence: [...infrastructureFailure.evidence],
          artifacts: [],
          durationMs: 0,
          infrastructureFailure,
        };
      }
      const availability = await usableProviderFor(base, model);
      if (!availability.ok) {
        const lines = await describeModelAvailability(base, model);
        const infrastructureFailure: SkillInfrastructureFailure = {
          kind: 'provider',
          retryable: true,
          evidence: [
            `The named subject ${model} cannot run on this backend: ${availability.reason}`,
            ...lines,
          ],
          detail: `The named subject ${model} cannot run: ${availability.reason}`,
        };
        return {
          output: '',
          evidence: [...infrastructureFailure.evidence],
          artifacts: [],
          durationMs: Date.now() - started,
          infrastructureFailure,
        };
      }
      const before = fingerprintWorkspace(input.workingDirectory);
      let promptDirectory: string | null = null;
      try {
        promptDirectory = mkdtempSync(join(tmpdir(), 'kory-cli-prompt-'));
        writeFileSync(
          join(promptDirectory, 'prompt.md'),
          koryCliAgenticPrompt(input.taskPrompt, input.skillContext),
          { mode: 0o600 },
        );
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        const infrastructureFailure: SkillInfrastructureFailure = {
          kind: 'setup',
          retryable: false,
          evidence: [`Prompt staging failed: ${detail}`],
          detail: 'Prompt staging failed',
        };
        return {
          output: '',
          evidence: [...infrastructureFailure.evidence],
          artifacts: [],
          durationMs: 0,
          infrastructureFailure,
        };
      }
      const promptPath = join(promptDirectory!, 'prompt.md');
      const timeoutSeconds = Math.max(60, Math.floor(wallClockMs / 1_000));
      const outcome = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
        stdout: string;
        timedOut: boolean;
      }>((resolveOutcome) => {
        const child = spawn(
          process.execPath,
          [
            runnerPath(options),
            'run',
            '--cwd',
            input.workingDirectory,
            '--prompt-file',
            promptPath,
            '--model',
            model,
            '--reasoning',
            reasoning,
            '--timeout',
            String(timeoutSeconds),
            '--title',
            `skill-eval ${input.scenario.id}`,
            '--json',
            '--quiet',
          ],
          {
            cwd: input.workingDirectory,
            env: {
              ...process.env,
              NO_COLOR: '1',
              KORYPHAIOS_HOST: new URL(base).hostname,
              KORYPHAIOS_PORT: new URL(base).port,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let stdout = '';
        let settled = false;
        const finish = (
          code: number | null,
          signal: NodeJS.Signals | null,
          timedOut: boolean,
        ): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveOutcome({ code, signal, stdout, timedOut });
        };
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // The child may already have exited.
          }
          finish(null, 'SIGKILL', true);
        }, wallClockMs);
        child.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
        });
        child.on('error', (error: Error) => {
          stdout += `\n${error.message}`;
          finish(null, null, false);
        });
        child.on('close', (code, signal) => finish(code, signal, false));
      });
      if (promptDirectory) rmSync(promptDirectory, { recursive: true, force: true });

      const durationMs = Date.now() - started;
      const after = fingerprintWorkspace(input.workingDirectory);
      const changed = changedPaths(before, after);
      const output = outcome.stdout.replace(/\u001b\[[0-9;]*m/gu, '');
      const diagnostic = output.trim().slice(-1_500);
      const evidence = [
        `Kory CLI run: model=${model} reasoning=${reasoning} exit=${String(outcome.code)} signal=${outcome.signal ?? 'none'}`,
        `Kory CLI changed ${String(changed.length)} file(s) in ${String(durationMs)}ms`,
        ...(changed.length ? [`Kory CLI modified: ${changed.slice(0, 12).join(', ')}`] : []),
        ...(diagnostic ? [diagnostic] : []),
      ];
      // The CLI reports the turn it followed. An `ok: false` result with no text means the
      // backend never produced an assistant message at all: nothing was attempted against
      // the workspace, so this is a subject failure, not a candidate failure.
      const reply = (() => {
        const start = output.lastIndexOf('{\n  "ok"');
        if (start < 0) return null;
        try {
          return JSON.parse(output.slice(start)) as {
            ok?: boolean;
            status?: string;
            text?: string;
            error?: string;
          };
        } catch {
          return null;
        }
      })();
      if (
        reply &&
        reply.ok === false &&
        !String(reply.text ?? '').trim() &&
        !changed.some((path) => !path.startsWith('.koryphaios/'))
      ) {
        const timedOut = reply.status === 'timeout';
        const infrastructureFailure: SkillInfrastructureFailure = {
          kind: timedOut ? 'timeout' : 'setup',
          retryable: timedOut,
          evidence: [
            `Kory CLI turn produced no assistant message on ${model}: status=${String(reply.status ?? 'unknown')} error=${String(reply.error ?? 'none')}`,
            JSON.stringify(reply).slice(0, 400),
          ],
          detail: `The Kory backend produced no assistant message for this turn (${String(reply.status ?? 'unknown')})`,
        };
        return { output, evidence, artifacts: [], durationMs, infrastructureFailure };
      }
      // Koryphaios withholds a turn whose provider generation did not complete. The arm never got
      // to write its artifact, so this is the harness refusing to ship a response, not a candidate
      // that produced nothing. Score it as infrastructure and let the campaign retry the pair.
      if (
        reply &&
        reply.ok === false &&
        /withheld|did not complete/iu.test(
          `${String(reply.error ?? '')} ${String(reply.text ?? '')}`,
        )
      ) {
        const withheld: SkillInfrastructureFailure = {
          kind: 'setup',
          retryable: true,
          evidence: [
            `Kory CLI withheld the turn on ${model}: ${JSON.stringify(reply).slice(0, 400)}`,
          ],
          detail:
            'The Kory backend withheld the turn because the provider generation did not complete',
        };
        return { output, evidence, artifacts: [], durationMs, infrastructureFailure: withheld };
      }
      if (outcome.timedOut) {
        const infrastructureFailure: SkillInfrastructureFailure = {
          kind: 'timeout',
          retryable: true,
          evidence: [`Kory CLI exceeded ${String(wallClockMs)}ms wall-clock budget on ${model}`],
          detail: `Kory CLI exceeded ${String(wallClockMs)}ms wall-clock budget`,
        };
        return { output, evidence, artifacts: [], durationMs, infrastructureFailure };
      }
      if (/backend is not reachable|ECONNREFUSED/u.test(diagnostic)) {
        const infrastructureFailure: SkillInfrastructureFailure = {
          kind: 'setup',
          retryable: true,
          evidence: [`Kory backend became unreachable during the turn: ${diagnostic.slice(-300)}`],
          detail: 'Kory backend became unreachable during the turn',
        };
        return { output, evidence, artifacts: [], durationMs, infrastructureFailure };
      }
      if (
        /401|unauthori[sz]ed|invalid api key|not configured|no provider|model .* not found/iu.test(
          diagnostic,
        )
      ) {
        const infrastructureFailure: SkillInfrastructureFailure = {
          kind: 'provider',
          retryable: false,
          evidence: [
            `The provider rejected the kory-cli turn on ${model}: ${diagnostic.slice(-300)}`,
          ],
          detail: `The provider rejected the kory-cli turn on ${model}`,
        };
        return { output, evidence, artifacts: [], durationMs, infrastructureFailure };
      }
      if (!changed.length) {
        return {
          output,
          evidence,
          artifacts: [],
          durationMs,
          taskFailure: 'The Kory CLI turn exited without changing any file',
        };
      }
      return { output, evidence, artifacts: [], durationMs };
    },
  };
}

/** Read-only helper used by readiness: is a backend reachable for this subject? */
export async function koryCliBackendReachable(base = BACKEND): Promise<boolean> {
  return backendHealthy(base);
}

/** Model identifiers the operator has approved for this subject, in preference order. */
/**
 * Measured substitute for the day inferhub's daily request budget is exhausted. It is the same
 * deepseek flash family the operator named, reached through a provider this backend has a
 * verified credential for, and it is only ever used when the operator passes it explicitly.
 */
/** The full GLM subject on inferhub, named by the operator for quality runs. It is
 * slower and more expensive than the flash arm, so it stays opt-in rather than in
 * the automatic chain. */
export const KORY_CLI_OPERATOR_GLM_MODEL = 'inferhub/glm-5.3';

/**
 * The InferHub catalog rotates. On 2026-11-20 the account published seventeen ids and only
 * `gemma-4-26b` answered a chat turn: `deepseek-v4.1-flash-1017`, `glm-5.3`, `clef`,
 * `qwen-3.8-27b` and `gpt-6-luna` all returned `404 Model '<id>' not found` while still being
 * listed. A subject that the endpoint refuses is not a candidate failure, so the approved set
 * names a served model explicitly rather than assuming yesterday's id still resolves.
 */
export const KORY_CLI_SERVED_INFERHUB_MODEL = 'inferhub/gemma-4-26b';

/**
 * The provider's own router. It answered a turn in 24 s while the per-model ids were either
 * 404 or "at capacity", and it is the only subject on the account that reaches a capable
 * model; recording it keeps the subject identity honest instead of dressing up a weak one.
 */
export const KORY_CLI_SERVED_INFERHUB_AUTO = 'inferhub/inferhub/auto';

/**
 * A second account that still serves the model family this work used before the InferHub
 * rotation: a ping is the discriminating test, and these two answered while every
 * inferhub id was 404 or at capacity. Recording them keeps the subject identity accurate.
 */
export const KORY_CLI_NUMES_DEEPSEEK_MODEL = 'numes/deepseek/deepseek-v4.1-flash:free';
export const KORY_CLI_NUMES_KIMI_MODEL = 'numes/moonshotai/kimi-k3.1-pro:free';

export const KORY_CLI_SUBSTITUTE_MODEL = 'opencode/opencode/deepseek-v4.1-flash-free';

/** Second measured substitute, used when the deepseek free tier is itself rate limited. */
export const KORY_CLI_SUBSTITUTE_MODEL_FALLBACK = 'opencode/opencode/hy4-flash-free';

/** Operator-named paired subject for the skill qualification campaign (served by the devin CLI provider). */
export const KORY_CLI_DEVIN_MODEL = 'devin/swe-2';
export const KORY_CLI_DEVIN_SWE_2_1_MODEL = 'devin/swe-2-1';

/** Operator-named subject for 2026-11: the current inferhub flagship. */
export const KORY_CLI_INFERHUB_GPT_MODEL = 'inferhub/gpt-6.1-terra';

/** Operator-named subjects for the 2026-11-25 InferHub rotation: the catalog now
 * publishes gpt-6.2-astra, grok-4.7 and kimi-k3.1-pro while gpt-6.1-terra and
 * inferhub/auto no longer resolve. The operator directed inferhub models for the
 * remaining qualification batch, so the served ids are recorded explicitly. */
export const KORY_CLI_INFERHUB_ASTRA_MODEL = 'inferhub/gpt-6.2-astra';
export const KORY_CLI_INFERHUB_GROK_MODEL = 'inferhub/grok-4.7';
export const KORY_CLI_INFERHUB_KIMI_MODEL = 'inferhub/kimi-k3.1-pro';

/** Operator-directed channel discovery for 2026-11-26: numes withholds long turns
 *  and inferhub serves only a slow kimi, so the served opencode subjects were probed
 *  with a real multi-step task and recorded for the remaining qualification batch. */
export const KORY_CLI_OPENCODE_NEMOTRON_MODEL = 'opencode/opencode/nemotron-3.5-super-vl-free';
export const KORY_CLI_OPENCODE_HY4_FLASH_MODEL = 'opencode/opencode/hy4-flash-free';
export const KORY_CLI_BEAM_MODEL = 'beam/Beam-1.0-501B-A23B';

export const KORY_CLI_APPROVED_MODELS = [
  KORY_CLI_DEVIN_MODEL,
  KORY_CLI_DEVIN_SWE_2_1_MODEL,
  KORY_CLI_INFERHUB_GPT_MODEL,
  KORY_CLI_INFERHUB_ASTRA_MODEL,
  KORY_CLI_INFERHUB_GROK_MODEL,
  KORY_CLI_INFERHUB_KIMI_MODEL,
  KORY_CLI_OPENCODE_NEMOTRON_MODEL,
  KORY_CLI_OPENCODE_HY4_FLASH_MODEL,
  KORY_CLI_BEAM_MODEL,
  KORY_CLI_DEFAULT_MODEL,
  KORY_CLI_FALLBACK_MODEL,
  KORY_CLI_OPERATOR_GLM_MODEL,
  KORY_CLI_SERVED_INFERHUB_MODEL,
  KORY_CLI_SERVED_INFERHUB_AUTO,
  KORY_CLI_NUMES_DEEPSEEK_MODEL,
  KORY_CLI_NUMES_KIMI_MODEL,
  ...KORY_CLI_FALLBACK_CHAIN,
  KORY_CLI_SUBSTITUTE_MODEL,
  KORY_CLI_SUBSTITUTE_MODEL_FALLBACK,
] as const;

/**
 * Historical name retained for callers. No vendor/model allowlist any longer
 * gates evaluation workers: KORY_CLI_APPROVED_MODELS above is only the
 * recorded set of preferred subjects, not an enrolment rule. This guards
 * only against a malformed `provider/model` string (typos that lose the
 * provider prefix), never against which capable model the operator chose.
 * Provenance must still name the model that actually ran.
 */
export function assertApprovedKoryCliModel(model: string): void {
  if (/^[a-z0-9][a-z0-9-]*\/[^\s]+$/.test(model)) return;
  throw new Error(
    `kory-cli-agentic model "${model}" must be a provider/model id (e.g. provider/model-name)`,
  );
}

/** Exposed for tests: the file-change report a turn produces. */
export function computeChangedPaths(root: string, before: Map<string, Fingerprint>): string[] {
  return changedPaths(before, fingerprintWorkspace(root));
}

export function fileStatSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

export function readPromptFile(path: string): string {
  return readFileSync(path, 'utf8');
}
