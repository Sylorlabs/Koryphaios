import type { spawn } from 'node:child_process';
import { laneRun, laneWrap } from '../runtime/lanes';
import { idleTurnTimeout } from '../runtime/user-wait';
import { CodexAppServer, CodexRpcError } from './codex-app-server';
import { compareCliVersions } from './cli-compatibility';
import { appendPrivateDiagnostic } from './provider-diagnostics';
import type {
  ProviderEvent,
  ProviderSteeringHandle,
  ProviderSteeringOutcome,
  StreamRequest,
} from './types';

/** 0.174.0 exposes the client ID on the accepted user item and is exercised offline. */
export const CODEX_STEERING_PROTOCOL_FLOOR = '0.174.0';
const TURN_START_TIMEOUT_MS = 15_000;
const STEER_RECEIPT_MS = 8_000;
const INTERRUPT_GRACE_MS = 900;
const MAX_PENDING_STEERS = 128;
const MAX_BUFFERED_EVENTS = 2_048;
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
const KORY_TOOL_TAG = '<KORY_TOOL_CALL>';

export interface CodexAppTurnOptions {
  binary: string;
  codexHome: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  spawnChild: typeof spawn;
  sessionId?: string;
  signal?: AbortSignal;
  idleMs: number;
  ceilingMs: number;
  threadOptions: Record<string, unknown>;
  turnOptions: Record<string, unknown>;
  onSteeringReady: NonNullable<StreamRequest['onSteeringReady']>;
  onNativeReady(): void;
  completedItem(item: Record<string, unknown>): ProviderEvent[];
  usage(usage: Record<string, unknown>): ProviderEvent[];
  failure(
    error: unknown,
    stderr: string,
    steeringAttempted: boolean,
    definitive: boolean,
  ): ProviderEvent;
}

type RawRecord = Record<string, unknown>;
type SteerInput = Parameters<ProviderSteeringHandle['steer']>[0];
type NativeTerminal = 'completed' | 'failed' | 'interrupted';
type ReasoningKind = 'summary' | 'trace';
type ReasoningItem = {
  observedStart: boolean;
  startedAtMs?: number;
  activeKind?: ReasoningKind;
  sections: Record<ReasoningKind, Map<number, string>>;
  bytes: number;
};
type PendingSteer = {
  input: SteerInput;
  receipt: Promise<ProviderSteeringOutcome>;
  resolve: (outcome: ProviderSteeringOutcome) => void;
  timer?: ReturnType<typeof setTimeout>;
  outcome?: ProviderSteeringOutcome;
  accepted: boolean;
};

function record(value: unknown): RawRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as RawRecord)
    : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function supportedVersion(userAgent: unknown): boolean {
  const version =
    typeof userAgent === 'string' && /^[^/ ]+\/(\d+\.\d+\.\d+)\s/.exec(userAgent)?.[1];
  return Boolean(
    version && (compareCliVersions(version, CODEX_STEERING_PROTOCOL_FLOOR) ?? -1) >= 0,
  );
}

function rejectedSteer(error: unknown): ProviderSteeringOutcome {
  if (!(error instanceof CodexRpcError)) return 'uncertain';
  if (error.code === -32601) return 'unsupported';
  if (error.code !== -32600) return 'uncertain';
  const message = error.rpcMessage.trim();
  if (
    message === 'no active turn to steer' ||
    /^expected active turn id `[^`]+` but found `[^`]+`$/.test(message)
  ) {
    return 'late';
  }
  if (message === 'cannot steer a review turn' || message === 'cannot steer a compact turn') {
    return 'unsupported';
  }
  return 'uncertain';
}

/** Before a complete item, hold a possible tool tag (including a split tag).
 *  The completed text still goes through the same tool-envelope translator as exec. */
function visibleAgentText(text: string): string {
  const tag = text.indexOf(KORY_TOOL_TAG);
  if (tag !== -1) return text.slice(0, tag).trimEnd();
  for (let len = Math.min(KORY_TOOL_TAG.length - 1, text.length); len > 0; len--) {
    if (text.endsWith(KORY_TOOL_TAG.slice(0, len))) return text.slice(0, -len).trimEnd();
  }
  return text.trimEnd();
}

/** One isolated app-server, one ephemeral thread, one invocation. Returning
 *  false permits legacy exec only when the native turn was never submitted. */
export async function* streamCodexAppTurn(
  options: CodexAppTurnOptions,
): AsyncGenerator<ProviderEvent, boolean> {
  const turn = new CodexAppTurn(options);
  try {
    if (!(await turn.prepare())) return false;
    yield* turn.stream();
    return true;
  } finally {
    await turn.close();
  }
}

class CodexAppTurn {
  private readonly client: CodexAppServer;
  private readonly steers = new Map<string, PendingSteer>();
  private readonly nativeTools = new Set<string>();
  private readonly agentText = new Map<string, { text: string; emitted: string }>();
  private readonly reasoning = new Map<string, ReasoningItem>();
  private readonly completedItems = new Set<string>();
  private readonly events: Array<{ event: ProviderEvent; bytes: number }> = [];
  private pendingBytes = 0;
  private partialTextBytes = 0;
  private readonly earlyNotifications: Array<{
    method: string;
    params: RawRecord;
    emittedAtMs?: number;
  }> = [];
  private waiter?: () => void;
  private threadId?: string;
  private turnId?: string;
  private finishing = false;
  private submitted = false;
  private published = false;
  private closed = false;
  private interruptTimer?: ReturnType<typeof setTimeout>;
  private idle?: ReturnType<typeof idleTurnTimeout>;
  private stderr = '';
  private terminal?: { status: NativeTerminal; error?: unknown };
  private streamError?: Error;
  private substitutedModel = false;
  private latestUsage?: RawRecord;
  private itemFailure?: ProviderEvent;

  constructor(private readonly options: CodexAppTurnOptions) {
    this.client = new CodexAppServer(options.codexHome, options.binary, {
      inference: {
        cwd: options.cwd,
        env: options.env,
        spawnChild: options.spawnChild,
        onNotification: (method, params, emittedAtMs) =>
          this.notification(method, params, emittedAtMs),
        onFailure: (error) => this.fail(error),
        onStderr: (chunk) => {
          this.stderr = appendPrivateDiagnostic(this.stderr, chunk);
        },
      },
    });
    options.signal?.addEventListener('abort', this.abort, { once: true });
  }

  async prepare(): Promise<boolean> {
    if (this.options.signal?.aborted) return true;
    try {
      const handshake = await this.client.start();
      if (!supportedVersion(handshake.userAgent)) return false;
      const response = record(
        await this.client.request(
          'thread/start',
          {
            ...this.options.threadOptions,
            cwd: this.options.cwd,
            approvalPolicy: 'never',
            sandbox: 'read-only',
            ephemeral: true,
          },
          TURN_START_TIMEOUT_MS,
        ),
      );
      const thread = record(response?.thread);
      const threadId = string(thread?.id);
      if (
        !threadId ||
        thread?.ephemeral !== true ||
        response?.approvalPolicy !== 'never' ||
        record(response?.sandbox)?.type !== 'readOnly'
      ) {
        // A version that does not prove it made an ephemeral thread does not
        // get the user's input. It can still use the established exec path.
        return false;
      }
      this.threadId = threadId;
      const selected = string(this.options.threadOptions.model);
      const actual = string(response?.model);
      if (selected && actual && selected !== actual) this.substitutedModel = true;
      return true;
    } catch {
      // No turn/start was sent. Falling back does not duplicate model work.
      return this.options.signal?.aborted === true;
    }
  }

  async *stream(): AsyncGenerator<ProviderEvent> {
    if (this.options.signal?.aborted || !this.threadId) return;
    if (this.substitutedModel) {
      yield {
        type: 'error',
        error:
          'Codex selected a different model. Refresh your account and choose an available model before retrying.',
        errorTransient: false,
      };
      return;
    }
    if (this.streamError) {
      yield this.options.failure(this.streamError, this.stderr, false, false);
      return;
    }
    const threadId = this.threadId;
    this.submitted = true;
    const keepTool = () => this.nativeTools.size > 0;
    this.idle = idleTurnTimeout(
      this.options.sessionId,
      this.options.idleMs,
      () => {
        this.fail(new Error('Codex CLI timed out and was stopped'));
        void this.client.close();
      },
      { deferWhile: keepTool, ceilingDeferWhile: keepTool, ceilingMs: this.options.ceilingMs },
    );
    laneRun('codex.app-server-start-turn', async () => {
      try {
        const response = record(
          await this.client.request(
            'turn/start',
            {
              ...this.options.turnOptions,
              threadId,
            },
            TURN_START_TIMEOUT_MS,
          ),
        );
        const turnId = string(record(response?.turn)?.id);
        if (!turnId) throw new Error('Codex app-server returned an invalid turn identity');
        this.bindTurn(turnId);
      } catch (error) {
        // A lost turn/start reply with a matching turn/started still has an
        // authoritative turn. No evidence of a turn means an uncertain start.
        if (!this.turnId)
          this.fail(error instanceof Error ? error : new Error('Codex turn start failed'));
        else if (error instanceof CodexRpcError) this.fail(error);
      }
    });

    while (!this.finishing || this.events.length > 0) {
      const next = this.events.shift();
      if (next) {
        this.pendingBytes -= next.bytes;
        yield next.event;
      } else {
        await new Promise<void>((resolve) => {
          this.waiter = resolve;
        });
      }
    }
    if (this.options.signal?.aborted) return;
    if (this.latestUsage) yield* this.options.usage(this.latestUsage);
    if (this.substitutedModel) {
      yield {
        type: 'error',
        error: 'Codex rerouted this turn to a different model. Koryphaios stopped the turn.',
        errorTransient: false,
      };
    } else if (this.terminal?.status === 'completed' && !this.itemFailure) {
      yield { type: 'complete', finishReason: 'end_turn' };
    } else if (this.terminal?.status === 'interrupted') {
      yield {
        type: 'error',
        error: 'Codex CLI interrupted the turn before it completed.',
        errorTransient: false,
      };
    } else {
      yield this.options.failure(
        this.terminal?.error ?? this.streamError ?? this.itemFailure?.error,
        this.stderr,
        this.steers.size > 0,
        this.terminal !== undefined,
      );
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.finish();
    this.options.signal?.removeEventListener('abort', this.abort);
    const pending =
      this.terminal && !this.options.signal?.aborted
        ? [...this.steers.values()].filter((entry) => !entry.outcome && !entry.accepted)
        : [];
    if (pending.length) {
      // The turn has ended. A racing RPC may still give us definitive
      // rejection. It cannot steer a successor because this process has one
      // thread and never accepts another turn. Let the host finish its run.
      laneRun('codex.app-server-late-steer', async () => {
        await Promise.all(pending.map((entry) => entry.receipt));
        await this.client.close();
      });
    } else {
      for (const entry of this.steers.values()) this.settle(entry, 'uncertain');
      await this.client.close();
    }
  }

  private readonly abort = laneWrap('codex.app-server-interrupt', () => {
    this.clearHandle();
    if (!this.submitted) {
      this.finish();
      void this.client.close();
      return;
    }
    if (this.finishing || this.interruptTimer) return;
    this.interruptTimer = setTimeout(
      laneWrap('codex.app-server-interrupt-timeout', () => {
        this.finish();
        void this.client.close();
      }),
      INTERRUPT_GRACE_MS,
    );
    this.interruptTimer.unref?.();
    if (this.turnId) this.sendInterrupt(this.turnId);
  });

  private sendInterrupt(turnId: string): void {
    laneRun('codex.app-server-send-interrupt', async () => {
      try {
        await this.client.request(
          'turn/interrupt',
          {
            threadId: this.threadId,
            turnId,
          },
          INTERRUPT_GRACE_MS,
        );
      } catch {
        // The completion notification or bounded child teardown decides when
        // the old invocation has released its input channel.
      }
    });
  }

  private wake(): void {
    const resolve = this.waiter;
    this.waiter = undefined;
    resolve?.();
  }

  private push(event: ProviderEvent): void {
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (
      this.events.length >= MAX_BUFFERED_EVENTS ||
      this.pendingBytes + bytes > MAX_BUFFERED_BYTES
    ) {
      this.fail(new Error('Codex app-server exceeded its pending output limit'));
      void this.client.close();
      return;
    }
    this.events.push({ event, bytes });
    this.pendingBytes += bytes;
    this.wake();
  }

  private clearHandle(): void {
    if (!this.published) return;
    this.published = false;
    this.options.onSteeringReady(null);
  }

  private finish(): void {
    if (this.finishing) return;
    this.finishing = true;
    this.idle?.clear();
    clearTimeout(this.interruptTimer);
    this.clearHandle();
    for (const entry of this.steers.values()) {
      if (!this.terminal || entry.accepted) this.settle(entry, 'uncertain');
    }
    this.wake();
  }

  private fail(error: Error): void {
    if (this.finishing) return;
    this.streamError = error;
    this.finish();
  }

  private bindTurn(turnId: string): void {
    if (this.finishing || this.closed) return;
    if (this.turnId) {
      if (this.turnId !== turnId)
        this.fail(new Error('Codex app-server reported conflicting turn identities'));
      return;
    }
    this.turnId = turnId;
    this.options.onNativeReady();
    if (this.options.signal?.aborted) {
      this.sendInterrupt(turnId);
    } else {
      this.published = true;
      this.options.onSteeringReady({ steer: (input) => this.steer(turnId, input) });
    }
    for (const { method, params, emittedAtMs } of this.earlyNotifications.splice(0)) {
      this.notification(method, params, emittedAtMs);
    }
  }

  private steer(turnId: string, input: SteerInput): Promise<ProviderSteeringOutcome> {
    const existing = this.steers.get(input.id);
    if (existing) {
      if (existing.input.text !== input.text) return Promise.resolve('uncertain');
      return existing.outcome ? Promise.resolve(existing.outcome) : existing.receipt;
    }
    if (this.finishing || this.closed || this.options.signal?.aborted || this.turnId !== turnId) {
      return Promise.resolve('late');
    }
    if (!input.id || !input.text.trim() || this.steers.size >= MAX_PENDING_STEERS) {
      return Promise.resolve('unsupported');
    }
    const { promise, resolve } = Promise.withResolvers<ProviderSteeringOutcome>();
    const entry: PendingSteer = { input, receipt: promise, resolve, accepted: false };
    this.steers.set(input.id, entry);
    entry.timer = setTimeout(
      laneWrap('codex.app-server-steer-receipt', () => {
        this.settle(entry, 'uncertain');
      }),
      STEER_RECEIPT_MS,
    );
    entry.timer.unref?.();
    laneRun('codex.app-server-steer', async () => {
      if (this.finishing || this.closed || this.options.signal?.aborted) {
        this.settle(entry, 'late');
        return;
      }
      try {
        await this.client.request(
          'turn/steer',
          {
            threadId: this.threadId,
            expectedTurnId: turnId,
            clientUserMessageId: input.id,
            input: [{ type: 'text', text: input.text, text_elements: [] }],
          },
          STEER_RECEIPT_MS,
          (response) => {
            if (record(response)?.turnId !== turnId || entry.outcome) return;
            entry.accepted = true;
            input.onAccepted?.();
            if (this.terminal) this.settle(entry, 'uncertain');
          },
        );
      } catch (error) {
        const rejected = rejectedSteer(error);
        if (rejected !== 'uncertain') this.settle(entry, rejected);
        // A lost response can still be recovered by the correlated user item.
      }
    });
    return promise;
  }

  private settle(entry: PendingSteer, outcome: ProviderSteeringOutcome): void {
    if (entry.outcome) return;
    entry.outcome = outcome;
    clearTimeout(entry.timer);
    entry.resolve(outcome);
  }

  private delivered(item: RawRecord): void {
    const id = string(item.clientId);
    const entry = id && this.steers.get(id);
    if (
      !entry ||
      entry.outcome === 'delivered' ||
      entry.outcome === 'late' ||
      entry.outcome === 'unsupported'
    )
      return;
    const text = Array.isArray(item.content)
      ? item.content
          .map((block: unknown) => record(block))
          .filter((block) => block?.type === 'text')
          .map((block) => block?.text)
          .join('')
      : undefined;
    if (text !== entry.input.text) return;
    this.settle(entry, 'delivered');
    entry.outcome = 'delivered';
    entry.input.onDelivered?.();
  }

  private notification(method: string, raw: unknown, emittedAtMs?: number): void {
    if (!this.submitted || this.finishing) return;
    const params = record(raw);
    if (!params || params.threadId !== this.threadId) return;
    const turn = record(params.turn);
    const observedId = string(params.turnId ?? turn?.id);
    if (!observedId) return;
    if (method === 'turn/started') this.bindTurn(observedId);
    if (!this.turnId) {
      if (this.earlyNotifications.length < MAX_PENDING_STEERS)
        this.earlyNotifications.push({ method, params, emittedAtMs });
      else this.fail(new Error('Codex app-server sent too many frames before turn start'));
      return;
    }
    if (observedId !== this.turnId || this.finishing) return;
    this.idle?.reset();
    if (method === 'model/rerouted') {
      const selected = string(this.options.threadOptions.model);
      const destination = string(params.toModel);
      if (selected && destination && selected !== destination) {
        // The service changed the route after submission. Stop here without
        // replaying the prompt through exec or retrying the provider.
        this.substitutedModel = true;
        this.finish();
        void this.client.close();
      }
      return;
    }
    if (method === 'error') {
      if (params.willRetry === true) {
        this.push({ type: 'waiting', waitingReason: 'Codex is retrying the current request.' });
      } else if (params.willRetry === false) {
        // This turn can end here without a separate turn/completed frame.
        // Keep the error for sanitized diagnostics. No automatic replay.
        const detail = string(record(params.error)?.message);
        this.fail(new Error(detail ?? 'Codex CLI stopped the current request.'));
      }
      return;
    }
    if (method === 'turn/completed' && turn) {
      if (Array.isArray(turn.items)) {
        for (const candidate of turn.items) {
          const item = record(candidate);
          if (item?.type === 'userMessage') this.delivered(item);
        }
      }
      if (
        turn.status !== 'completed' &&
        turn.status !== 'failed' &&
        turn.status !== 'interrupted'
      ) {
        this.fail(new Error('Codex app-server reported an invalid terminal status'));
        return;
      }
      this.terminal = { status: turn.status, error: turn.error };
      this.finish();
    } else if (method === 'item/agentMessage/delta') {
      const id = string(params.itemId);
      const delta = string(params.delta);
      if (id && delta) this.textDelta(id, delta);
    } else if (
      method === 'item/reasoning/summaryTextDelta' ||
      method === 'item/reasoning/textDelta'
    ) {
      const id = string(params.itemId);
      const delta = string(params.delta);
      const kind = method === 'item/reasoning/summaryTextDelta' ? 'summary' : 'trace';
      const index = kind === 'summary' ? params.summaryIndex : params.contentIndex;
      if (id && delta && typeof index === 'number' && Number.isSafeInteger(index) && index >= 0) {
        this.reasoningDelta(id, kind, index, delta, true);
      }
    } else if (method === 'item/started' || method === 'item/completed') {
      const item = record(params.item);
      if (!item) return;
      if (item.type === 'userMessage') this.delivered(item);
      else if (method === 'item/started') this.openItem(item, emittedAtMs);
      else this.completeItem(item, emittedAtMs);
    } else if (method === 'thread/tokenUsage/updated') {
      this.latestUsage = record(record(params.tokenUsage)?.total);
    }
  }

  private openItem(item: RawRecord, emittedAtMs?: number): void {
    const id = string(item.id);
    if (
      item.type === 'reasoning' &&
      id &&
      !this.reasoning.has(id) &&
      !this.completedItems.has(id)
    ) {
      const reasoning = this.reasoningItem(id);
      reasoning.observedStart = true;
      reasoning.startedAtMs = emittedAtMs;
      this.push({ type: 'thinking_delta', started: true });
    }
    if (
      typeof item.id === 'string' &&
      (item.type === 'mcpToolCall' ||
        item.type === 'commandExecution' ||
        item.type === 'dynamicToolCall' ||
        item.type === 'fileChange')
    ) {
      this.nativeTools.add(item.id);
    }
  }

  private reasoningItem(id: string): ReasoningItem {
    const existing = this.reasoning.get(id);
    if (existing) return existing;
    const item: ReasoningItem = {
      observedStart: false,
      sections: { summary: new Map(), trace: new Map() },
      bytes: 0,
    };
    this.reasoning.set(id, item);
    return item;
  }

  private reasoningDelta(
    id: string,
    kind: ReasoningKind,
    index: number,
    delta: string,
    live: boolean,
  ): void {
    if (this.completedItems.has(id)) return;
    const item = this.reasoningItem(id);
    const bytes = Buffer.byteLength(delta);
    this.partialTextBytes += bytes;
    if (this.partialTextBytes > MAX_BUFFERED_BYTES) {
      this.fail(new Error('Codex app-server exceeded its incomplete reasoning limit'));
      void this.client.close();
      return;
    }
    item.bytes += bytes;
    if (item.activeKind && item.activeKind !== kind) {
      this.push({ type: 'thinking_stop', timeUnknown: !item.observedStart });
    }
    const sections = item.sections[kind];
    const previous = sections.get(index) ?? '';
    const separator = !sections.has(index) && sections.size > 0 ? '\n\n' : '';
    sections.set(index, previous + delta);
    item.activeKind = kind;
    this.push({
      type: 'thinking_delta',
      thinking: separator + delta,
      reasoningKind: kind,
      ...(!item.observedStart ? { timeUnknown: true } : {}),
      ...(live ? { active: true } : {}),
    });
  }

  private completeReasoning(id: string, item: RawRecord, emittedAtMs?: number): void {
    for (const kind of ['trace', 'summary'] as const) {
      const streamed = this.reasoning.get(id)?.sections[kind];
      // The public trace delta is explicit display evidence for models that
      // stream it. Do not expose raw lifecycle payload content otherwise.
      const parts = kind === 'summary' ? item.summary : streamed?.size ? item.content : undefined;
      if (!Array.isArray(parts)) continue;
      for (const [index, text] of parts.entries()) {
        const prefix = streamed?.get(index) ?? '';
        if (typeof text === 'string' && text.startsWith(prefix) && text.length > prefix.length) {
          this.reasoningDelta(id, kind, index, text.slice(prefix.length), false);
        }
      }
    }
    const reasoning = this.reasoning.get(id);
    if (reasoning) {
      const dualChannel = reasoning.sections.summary.size > 0 && reasoning.sections.trace.size > 0;
      const durationMs =
        !dualChannel && emittedAtMs !== undefined && reasoning.startedAtMs !== undefined
          ? emittedAtMs - reasoning.startedAtMs
          : undefined;
      this.push({
        type: 'thinking_stop',
        timeUnknown: !reasoning.observedStart || (durationMs !== undefined && durationMs <= 0),
        ...(durationMs !== undefined && durationMs > 0 ? { durationMs } : {}),
      });
      this.partialTextBytes -= reasoning.bytes;
      this.reasoning.delete(id);
    }
  }

  private textDelta(id: string, delta: string): void {
    if (this.completedItems.has(id)) return;
    this.partialTextBytes += Buffer.byteLength(delta);
    if (this.partialTextBytes > MAX_BUFFERED_BYTES) {
      this.fail(new Error('Codex app-server exceeded its incomplete text limit'));
      void this.client.close();
      return;
    }
    const item = this.agentText.get(id) ?? { text: '', emitted: '' };
    item.text += delta;
    const visible = visibleAgentText(item.text);
    if (visible.length > item.emitted.length) {
      this.push({ type: 'content_delta', content: visible.slice(item.emitted.length) });
      item.emitted = visible;
    }
    this.agentText.set(id, item);
  }

  private completeItem(item: RawRecord, emittedAtMs?: number): void {
    const id = string(item.id);
    if (!id || this.completedItems.has(id)) return;
    if (item.type === 'reasoning') {
      this.completeReasoning(id, item, emittedAtMs);
      this.completedItems.add(id);
      return;
    }
    this.completedItems.add(id);
    this.nativeTools.delete(id);
    const streamed = this.agentText.get(id);
    if (streamed) {
      this.partialTextBytes -= Buffer.byteLength(streamed.text);
      this.agentText.delete(id);
    }
    for (const event of this.options.completedItem(item)) {
      if (event.type === 'error') {
        this.itemFailure = event;
      } else if (event.type === 'content_delta' && streamed?.emitted) {
        // App-server echoes the whole item on completion. Emit only the
        // suffix withheld by the delta reader, never a second copy.
        const tail = event.content?.startsWith(streamed.emitted)
          ? event.content.slice(streamed.emitted.length)
          : undefined;
        if (tail) this.push({ ...event, content: tail });
      } else {
        this.push(event);
      }
    }
  }
}
