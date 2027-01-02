// In-process video generation jobs, shared by the HTTP route and the agent
// video tool. Kept outside routes/ so tools/video.ts can call it without
// importing the route layer (which would close the tools -> routes cycle).

import { randomUUID } from 'node:crypto';
import { recordApiUsageRequired } from '../billing/api-usage-ledger';
import { ConflictError, ValidationError } from '../errors/types';
import { saveVideoHistory } from '../images/video-history';
import {
  capabilitySettings,
  isCapabilityProviderConfigured,
  requireCapabilityConfig,
} from '../providers/capability-service';
import { CAPABILITY_VIDEO_MODELS } from '../providers/capabilities/adapters/models';
import { getCapabilityAdapter } from '../providers/capabilities';
import { reserveSpendCapacity } from '../security/spend-caps-enforced';

/** Video generation routinely runs for minutes; bound it generously. */
const GENERATION_TIMEOUT_MS = 15 * 60_000;
const COMPLETED_RESULT_RETENTION_MS = 30 * 60_000;

interface VideoJobBody {
  jobId?: string;
  prompt: string;
  provider?: string;
  model?: string;
  accountId?: string;
  duration?: string;
  aspectRatio?: string;
  resolution?: string;
  sound?: boolean;
  seed?: number;
  negativePrompt?: string;
}

interface VideoJobRuntime {
  signal?: AbortSignal;
  sessionId?: string;
}

const videoJobs = new Map<string, AbortController>();
const completedVideoJobs = new Map<string, { completedAt: number; historyId?: string }>();

function pruneCompletedJobs(now = Date.now()): void {
  for (const [jobId, result] of completedVideoJobs) {
    if (result.completedAt + COMPLETED_RESULT_RETENTION_MS <= now) {
      completedVideoJobs.delete(jobId);
    }
  }
}

export function cancelVideoJob(jobId: string): boolean {
  const controller = videoJobs.get(jobId);
  if (!controller) return false;
  controller.abort();
  videoJobs.delete(jobId);
  return true;
}

export function getVideoJobStatus(jobId: string): {
  status: 'running' | 'completed' | 'unknown';
  historyId?: string;
} {
  if (videoJobs.has(jobId)) return { status: 'running' };
  pruneCompletedJobs();
  const completed = completedVideoJobs.get(jobId);
  return completed
    ? { status: 'completed', historyId: completed.historyId }
    : { status: 'unknown' };
}

/**
 * Rough cost ceiling used for the spend gate before a job is submitted.
 *
 * These are deliberately high relative to typical per-second rates: the gate
 * exists to stop a runaway loop of video requests, not to bill accurately.
 * Actual cost is recorded per job in the usage ledger.
 */
function estimateVideoCostUsd(model: string, durationSeconds: number): number {
  const perSecond = /kling|wan|minimax|video/i.test(model) ? 0.08 : 0.05;
  return Number((perSecond * Math.max(1, durationSeconds)).toFixed(4));
}

function durationSeconds(duration: string | undefined): number {
  const match = /^(\d+(?:\.\d+)?)/.exec(duration?.trim() ?? '');
  const value = match ? Number(match[1]) : 5;
  return Number.isFinite(value) && value > 0 ? value : 5;
}

export function listVideoGenerationProviders() {
  return [...CAPABILITY_VIDEO_MODELS.entries()]
    .filter(([provider]) => {
      const adapter = getCapabilityAdapter(provider);
      return adapter?.capabilities.includes('video') && !!adapter.generate;
    })
    .map(([provider, models]) => {
      const settings = capabilitySettings(provider);
      return {
        provider,
        label: settings?.label?.trim() || provider,
        configured: isCapabilityProviderConfigured(provider),
        accountId: settings?.activeAccountId,
        models: models.map((model) => ({ ...model, evidence: 'adapter-contract' as const })),
      };
    });
}

export async function runVideoJob(body: VideoJobBody, runtime: VideoJobRuntime = {}) {
  const provider = body.provider?.trim();
  if (!provider) {
    throw new ValidationError(
      'No video provider was selected. Connect Luma, Kling AI, Prodia, or Replicate in Providers & models first.',
    );
  }
  const adapterContract = getCapabilityAdapter(provider);
  if (!adapterContract?.generate || !adapterContract.capabilities.includes('video')) {
    throw new ValidationError(`${provider} does not support video generation.`);
  }
  if (!isCapabilityProviderConfigured(provider)) {
    throw new ValidationError(`Connect ${provider} in Providers & models before using it.`);
  }
  const activeAccountId = capabilitySettings(provider)?.activeAccountId;
  if ((body.accountId || activeAccountId) && body.accountId !== activeAccountId) {
    throw new ConflictError(
      'The video provider account changed or was not selected. Refresh the model selection.',
    );
  }
  const model = body.model?.trim();
  if (
    !model ||
    !CAPABILITY_VIDEO_MODELS.get(provider)?.some((candidate) => candidate.id === model)
  ) {
    throw new ValidationError(
      `Choose a catalog-supported video model for ${provider} before generating.`,
    );
  }
  const { config } = requireCapabilityConfig(provider);
  const generate = adapterContract.generate.bind(adapterContract);
  const prompt = body.prompt.trim();
  if (!prompt) throw new ValidationError('Describe the video you want before generating.');

  const timeoutSignal = AbortSignal.timeout(GENERATION_TIMEOUT_MS);
  const signal = runtime.signal ? AbortSignal.any([runtime.signal, timeoutSignal]) : timeoutSignal;
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException('Video generation cancelled', 'AbortError');
  }

  const seconds = durationSeconds(body.duration);
  const estimatedCostUsd = estimateVideoCostUsd(model, seconds);
  const estimatedCostCents = Math.max(1, Math.ceil(estimatedCostUsd * 100));
  const spendGate = await reserveSpendCapacity(runtime.sessionId, estimatedCostCents);
  if (!spendGate.canProceed) {
    throw new ConflictError(
      spendGate.reason ?? 'A configured spend limit blocked this video request.',
      { spendPolicy: true, paused: spendGate.paused ?? false },
    );
  }

  try {
    const result = await generate({
      config,
      capability: 'video',
      model,
      prompt,
      options: {
        duration: body.duration,
        aspectRatio: body.aspectRatio,
        resolution: body.resolution,
        sound: body.sound,
        seed: body.seed,
        negativePrompt: body.negativePrompt,
      },
      signal,
      timeoutMs: GENERATION_TIMEOUT_MS,
    });
    if (result.capability !== 'video') {
      throw new ValidationError(
        `${provider} returned ${result.capability} output for a video request.`,
      );
    }
    const runId = randomUUID();
    const usageId = await recordApiUsageRequired({
      kind: 'video',
      provider,
      model,
      estimatedCostUsd,
      units: { measure: 'videos', amount: 1 },
      detail: `${body.duration ?? `${seconds}s`} · ${body.aspectRatio ?? 'default'} · ${
        body.sound ? 'audio on' : 'audio off'
      }`,
      runId,
      sessionId: runtime.sessionId,
    });
    const history = await saveVideoHistory({
      videoBase64: result.dataBase64,
      mimeType: result.mimeType,
      prompt,
      provider,
      model,
      duration: body.duration,
      aspectRatio: body.aspectRatio,
      resolution: body.resolution,
      mode: 'generate',
    });
    return {
      ok: true as const,
      data: {
        videoBase64: result.dataBase64,
        mimeType: result.mimeType,
        provider,
        model,
        historyId: history?.id,
        usageId,
        runId,
        estimatedCostUsd,
        spendWarning: spendGate.reason,
        meta: result.meta,
      },
    };
  } finally {
    spendGate.release();
  }
}

export async function runTrackedVideoJob(jobId: string, body: VideoJobBody) {
  if (videoJobs.has(jobId)) {
    throw new ConflictError('This video generation is already in progress.');
  }
  const controller = new AbortController();
  videoJobs.set(jobId, controller);
  try {
    const response = await runVideoJob(body, { signal: controller.signal });
    pruneCompletedJobs();
    completedVideoJobs.set(jobId, {
      completedAt: Date.now(),
      historyId: response.data.historyId,
    });
    return response;
  } finally {
    videoJobs.delete(jobId);
  }
}
/** Reset in-process job tracking. Test-only. */
export function resetVideoJobsForTests(): void {
  for (const controller of videoJobs.values()) controller.abort();
  videoJobs.clear();
  completedVideoJobs.clear();
}
