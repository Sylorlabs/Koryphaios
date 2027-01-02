import { spawn } from 'node:child_process';
import type { ModelDef } from '@koryphaios/shared';
import { laneRun, laneWrap } from '../runtime/lanes';
import { terminateChildProcess } from './terminate-child';
import type { StreamRequest } from './types';
import { isUnix } from '../runtime/platform';

// Qoder 1.2.1 treats positional text as a prompt. Use only the documented
// --list-models flag. Empty output, diagnostics, timeouts and partial output
// must never add selectable models or submit another command.
export function queryCliModelList(
  source: { binary: string; env: NodeJS.ProcessEnv; args: string[] },
  signal?: AbortSignal,
  spawnChild: typeof spawn = spawn,
): Promise<string | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise<string | undefined>((resolve) => {
    const child = spawnChild(source.binary, [...source.args, '--list-models'], {
      env: source.env,
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: isUnix(),
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener('abort', stop);
      if (!ok)
        laneRun('cli-catalog-reap', () => terminateChildProcess(child, { label: 'cli-catalog' }));
      resolve(ok ? Buffer.concat(chunks).toString('utf8') : undefined);
    };
    const stop = laneWrap('cli-catalog-stop', () => finish(false));
    const deadline = setTimeout(stop, 12_000);
    deadline.unref?.();
    signal?.addEventListener('abort', stop, { once: true });
    child.stdout.on(
      'data',
      laneWrap('cli-catalog-data', (chunk: Buffer) => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > 64 * 1024) stop();
        else chunks.push(chunk);
      }),
    );
    child.stdout.once('error', stop);
    child.once('error', stop);
    child.once(
      'close',
      laneWrap('cli-catalog-close', (code: number | null) => finish(code === 0)),
    );
  }).catch(() => undefined);
}

interface CatalogSnapshot {
  generation: number;
  revision: string;
  models: ModelDef[];
  checkedAt: number;
  startedAt: number;
  inFlight?: Promise<void>;
  warning?: string;
}

export function shouldStartCliModelRefresh(input: {
  forceRefresh: boolean;
  inFlight: boolean;
  lastStartedAt: number;
  now: number;
}): boolean {
  return (
    !input.inFlight &&
    !(input.forceRefresh && input.lastStartedAt > 0 && input.now - input.lastStartedAt < 10_000)
  );
}

interface CliSelectorOptions<T> {
  name: string;
  source: (accountId?: string) => T | undefined;
  read: (source: T, signal?: AbortSignal) => Promise<string | undefined>;
  parse: (output: string) => ModelDef[];
  changed: () => void;
}

const ttl = 5 * 60_000;

// A selector belongs to the active CLI login and binary. A snapshot never
// carries credentials. Empty and failed lookups expire just like positive
// results. The UI cache does not authorize dispatch, including after queueing.
export class CliModelSelector<T extends { revision: string }> {
  private snapshot?: CatalogSnapshot;
  private generation = 0;
  constructor(private readonly options: CliSelectorOptions<T>) {}

  private current(source?: T) {
    return source && this.snapshot?.revision === source.revision ? this.snapshot : undefined;
  }

  list(): ModelDef[] {
    const source = this.options.source();
    if (!source) return [];
    const current = this.current(source);
    if (current && Date.now() - current.checkedAt < ttl) return current.models;
    if (!current?.inFlight) laneRun('cli-selector-refresh', () => this.refresh(false, source));
    return [];
  }

  get warning() {
    return this.current(this.options.source())?.warning;
  }
  get pending() {
    return !!this.current(this.options.source())?.inFlight;
  }

  async refresh(forceRefresh = false, source = this.options.source()): Promise<void> {
    if (!source) {
      this.snapshot = undefined;
      return;
    }
    const prior = this.current(source);
    if (prior?.inFlight) return prior.inFlight;
    const now = Date.now();
    if (
      prior &&
      !shouldStartCliModelRefresh({
        forceRefresh,
        inFlight: false,
        now,
        lastStartedAt: prior.startedAt,
      })
    ) {
      prior.warning =
        'Model discovery was refreshed moments ago. Retry the refresh in a few seconds.';
      return;
    }
    const entry: CatalogSnapshot = {
      generation: ++this.generation,
      revision: source.revision,
      models: [],
      checkedAt: 0,
      startedAt: now,
    };
    this.snapshot = entry;
    entry.inFlight = this.read(source).then((models) => {
      entry.inFlight = undefined;
      if (this.snapshot === entry) this.publish(source, models, entry.generation, now);
    });
    return entry.inFlight;
  }

  private async read(source: T, signal?: AbortSignal): Promise<ModelDef[] | undefined> {
    try {
      const output = await this.options.read(source, signal);
      return output === undefined ? undefined : this.options.parse(output);
    } catch {
      return undefined;
    }
  }

  private publish(
    source: T,
    models: ModelDef[] | undefined,
    generation = ++this.generation,
    startedAt = Date.now(),
  ) {
    if (this.options.source()?.revision !== source.revision) return;
    const prior = this.current(source);
    if (prior && prior.generation > generation) return;
    const { name } = this.options;
    const warning =
      models === undefined
        ? 'Could not verify ' + name + ' models for this login. Check the CLI and refresh models.'
        : models.length === 0
          ? name + ' reported no selectable models for this login.'
          : undefined;
    this.snapshot = {
      generation,
      revision: source.revision,
      models: models ?? [],
      startedAt,
      checkedAt: Date.now(),
      warning,
    };
    if (
      !prior?.checkedAt ||
      prior.warning !== warning ||
      JSON.stringify(prior.models) !== JSON.stringify(this.snapshot.models)
    ) {
      this.options.changed();
    }
  }

  // A prompt gets an independent, abortable check. Never let a late
  // observation overwrite a newer picker or another account's results.
  async select(request: StreamRequest): Promise<
    | { error: string }
    | {
        source: T;
        modelId: string;
        rejected: () => void;
      }
  > {
    const { name } = this.options;
    const source = this.options.source(request.accountId);
    if (!source)
      return {
        error:
          'The selected ' +
          name +
          ' CLI login or executable is unavailable. Reconnect this account before trying again.',
      };
    const generation = ++this.generation;
    const models = await this.read(source, request.signal);
    if (
      request.signal?.aborted ||
      this.options.source(request.accountId)?.revision !== source.revision
    )
      return {
        error:
          'The ' +
          name +
          ' login changed during model discovery. Refresh models and review your selection.',
      };
    this.publish(source, models, generation);
    if (!models)
      return {
        error: 'Could not verify the selected ' + name + ' model. Refresh models before retrying.',
      };
    const model =
      models.find((m) => m.id === request.model) ??
      models.find((m) => m.apiModelId === request.model);
    const latest = this.current(source);
    if (
      !model?.apiModelId ||
      (latest?.checkedAt &&
        latest.generation > generation &&
        !latest.models.some((m) => m.apiModelId === model.apiModelId))
    )
      return {
        error:
          'The selected model is unavailable for this ' +
          name +
          ' login. Refresh models or choose an available model.',
      };
    return {
      source,
      modelId: model.apiModelId,
      rejected: () => {
        const snapshot = this.current(source);
        if (snapshot && snapshot.models.some((m) => m.apiModelId === model.apiModelId)) {
          this.publish(
            source,
            snapshot.models.filter((m) => m.apiModelId !== model.apiModelId),
          );
        }
      },
    };
  }
}
