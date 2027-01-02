// Sequence bookkeeping for one integrated terminal view.
//
// The server numbers every output chunk per terminal. A view restores from the
// scrollback snapshot (`throughSeq` = the newest chunk it contains), then
// applies only live chunks with seq > throughSeq, in order. A chunk that skips
// ahead means the socket dropped something (reconnect, backpressure), so the
// view refetches the scrollback instead of rendering a torn screen. Chunks that
// arrive while a fetch is in flight are held and replayed after it lands.
//
// Pure TypeScript (no runes) so it is unit-testable without a component.

import type { TerminalScrollback } from '@koryphaios/shared';

export interface TerminalSink {
  /** Clear the screen and scrollback before a snapshot is replayed. */
  reset(): void;
  write(bytes: Uint8Array): void;
}

export type ScrollbackFetcher = () => Promise<TerminalScrollback>;

export interface TerminalStreamOptions {
  /** Consecutive gap-driven refetches before giving up until the next live chunk. */
  maxConsecutiveResyncs?: number;
  onError?: (error: unknown) => void;
  /** Called after a snapshot was applied, with whether older output was evicted. */
  onRestored?: (scrollback: TerminalScrollback) => void;
}

export function decodeBase64(data: string): Uint8Array {
  if (!data) return new Uint8Array(0);
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export class TerminalStream {
  /** Newest applied seq; -1 until the first snapshot lands. */
  private throughSeq = -1;
  private sink: TerminalSink | null = null;
  private inFlight: Promise<void> | null = null;
  private again = false;
  private pending = new Map<number, Uint8Array>();
  private consecutiveResyncs = 0;
  private disposed = false;
  private readonly maxConsecutiveResyncs: number;

  constructor(
    private readonly fetchScrollback: ScrollbackFetcher,
    private readonly options: TerminalStreamOptions = {},
  ) {
    this.maxConsecutiveResyncs = options.maxConsecutiveResyncs ?? 3;
  }

  get appliedThroughSeq(): number {
    return this.throughSeq;
  }

  get isSyncing(): boolean {
    return this.inFlight !== null;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /** Bind a screen and restore it from the scrollback. */
  attach(sink: TerminalSink): Promise<void> {
    this.sink = sink;
    this.disposed = false;
    return this.resync();
  }

  detach(): void {
    this.sink = null;
    this.disposed = true;
    this.pending.clear();
    this.throughSeq = -1;
  }

  /** One live `terminal.output` chunk. */
  onOutput(seq: number, base64: string): void {
    if (this.disposed || !this.sink || !Number.isSafeInteger(seq)) return;
    if (this.inFlight || this.throughSeq < 0) {
      // Held until the snapshot lands; the snapshot may already contain it.
      this.pending.set(seq, decodeBase64(base64));
      if (!this.inFlight && this.consecutiveResyncs < this.maxConsecutiveResyncs) {
        void this.runResync();
      }
      return;
    }
    if (seq <= this.throughSeq) return;
    if (seq === this.throughSeq + 1) {
      this.sink.write(decodeBase64(base64));
      this.throughSeq = seq;
      this.consecutiveResyncs = 0;
      return;
    }
    // A gap: something between throughSeq and seq never arrived.
    // A fresh gap starts a new bounded chain of refetches.
    this.pending.set(seq, decodeBase64(base64));
    void this.resync();
  }

  /** Refetch the scrollback and replay it (a reconnect, a fresh gap, attach).
   *  Starts a new bounded chain of follow-up refetches; coalesces with one in flight. */
  resync(): Promise<void> {
    this.consecutiveResyncs = 0;
    return this.runResync();
  }

  private runResync(): Promise<void> {
    if (this.inFlight) {
      this.again = true;
      return this.inFlight;
    }
    this.consecutiveResyncs++;
    const run = (async () => {
      try {
        const scrollback = await this.fetchScrollback();
        if (this.disposed || !this.sink) return;
        this.sink.reset();
        const data = decodeBase64(scrollback.data);
        if (data.length > 0) this.sink.write(data);
        this.throughSeq = scrollback.throughSeq;
        this.options.onRestored?.(scrollback);
        this.drainPending();
      } catch (error) {
        this.options.onError?.(error);
      }
    })();
    this.inFlight = run.finally(() => {
      this.inFlight = null;
      if (this.disposed) return;
      const gapRemains = this.pending.size > 0;
      const rerun = this.again || gapRemains;
      this.again = false;
      if (rerun && this.consecutiveResyncs < this.maxConsecutiveResyncs) void this.runResync();
    });
    return this.inFlight;
  }

  private drainPending(): void {
    if (!this.sink) return;
    const seqs = [...this.pending.keys()].sort((a, b) => a - b);
    for (const seq of seqs) {
      if (seq <= this.throughSeq) {
        this.pending.delete(seq);
        continue;
      }
      if (seq !== this.throughSeq + 1) break;
      this.sink.write(this.pending.get(seq)!);
      this.pending.delete(seq);
      this.throughSeq = seq;
    }
    if (this.pending.size === 0) this.consecutiveResyncs = 0;
  }
}
