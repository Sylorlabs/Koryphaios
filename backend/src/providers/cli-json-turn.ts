import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { laneRun, laneWrap } from '../runtime/lanes';
import { idleTurnTimeout } from '../runtime/user-wait';
import { appendBoundedProviderFrames } from './bounded-provider-stream';
import { writePrivatePromptToStdin } from './private-cli-transport';
import {
  appendPrivateDiagnostic,
  safeProviderDiagnostic,
  safeProviderFailureMessage,
} from './provider-diagnostics';
import { terminateChildProcess } from './terminate-child';
import type { ProviderEvent, StreamRequest } from './types';

interface JsonTurnOptions<T> {
  provider: 'cursor' | 'qoder';
  request: StreamRequest;
  prompt: string;
  child: ChildProcessWithoutNullStreams;
  idleMs: number;
  toolOpen: () => boolean;
  parse: (row: T) => Iterable<ProviderEvent>;
  onIncomplete?: () => Iterable<ProviderEvent>;
}

// Both CLIs write newline-delimited JSON, then report a process status.
// A clean exit without a result, or a partial answer followed by a nonzero
// exit, must not release the next task under a false completion.
export async function* consumeCliJsonTurn<T extends object>({
  provider,
  request,
  prompt,
  child,
  idleMs,
  toolOpen,
  parse,
  onIncomplete,
}: JsonTurnOptions<T>): AsyncGenerator<ProviderEvent> {
  let stopped = false;
  let timedOut = false;
  let failed = false;
  let disposed = false;
  let terminal: ProviderEvent | undefined;
  let stderr = '';
  let finishDeadline: ReturnType<typeof setTimeout> | undefined;
  let release!: (code: number | null) => void;
  const exited = new Promise<number | null>((resolve) => {
    release = resolve;
  });
  const stop = laneWrap('cli-json-stop', () => {
    if (stopped) return;
    stopped = true;
    release(null);
    laneRun('cli-json-reap', () => terminateChildProcess(child, { label: provider }));
    child.stdout.destroy();
  });
  const fail = laneWrap('cli-json-error', () => {
    failed = true;
    stop();
  });
  const expire = laneWrap('cli-json-timeout', () => {
    timedOut = true;
    stop();
  });
  const finishSoon = () => {
    if (disposed || finishDeadline) return;
    finishDeadline = setTimeout(expire, 5000);
    finishDeadline.unref?.();
  };
  const idle = idleTurnTimeout(request.sessionId, idleMs, expire, { deferWhile: toolOpen });
  child.once(
    'exit',
    laneWrap('cli-json-exit', (code: number | null) => {
      release(code);
      finishSoon();
    }),
  );
  child.once('error', fail);
  child.stdin.once('error', fail);
  child.stderr.once('error', fail);
  child.stderr.on(
    'data',
    laneWrap('cli-json-stderr', (data: Buffer) => {
      stderr = appendPrivateDiagnostic(stderr, data);
    }),
  );
  request.signal?.addEventListener('abort', stop, { once: true });

  const decoder = new TextDecoder();
  let rest = '';
  function* consume(line: string): Generator<ProviderEvent> {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    // Bytes, blank lines and diagnostic text cannot indefinitely reset idle.
    if (!('type' in parsed) || typeof parsed.type !== 'string') return;
    if (parsed.type === 'error') {
      const diagnostic = safeProviderDiagnostic(provider, 'stdout', parsed);
      yield { type: 'error', error: safeProviderFailureMessage(provider, diagnostic) };
      return;
    }
    const events = [...parse(parsed as T)];
    if (events.length || parsed.type === 'tool_call' || parsed.type === 'tool_result') idle.reset();
    for (const event of events) {
      if (terminal) {
        yield {
          type: 'error',
          error: provider + ' sent unexpected activity after the final result.',
          errorTransient: false,
        };
        return;
      }
      if (event.type === 'complete') {
        terminal = event;
        finishSoon();
      } else yield event;
    }
  }

  try {
    if (request.signal?.aborted) return;
    writePrivatePromptToStdin(child, prompt);
    try {
      for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
        if (stopped) break;
        const bounded = appendBoundedProviderFrames(rest, decoder.decode(chunk, { stream: true }));
        rest = bounded.remainder;
        for (const raw of bounded.frames) {
          if (stopped) break;
          for (const event of consume(raw)) {
            yield event;
            if (event.type === 'error' || request.signal?.aborted) return;
            if (stopped) break;
          }
        }
      }
      if (!stopped) {
        const final = appendBoundedProviderFrames(rest, decoder.decode() + '\n');
        for (const raw of final.frames) {
          for (const event of consume(raw)) {
            yield event;
            if (event.type === 'error' || request.signal?.aborted) return;
            if (stopped) break;
          }
        }
      }
    } catch (error) {
      if (!stopped) {
        const diagnostic = safeProviderDiagnostic(provider, 'stream', error);
        yield {
          type: 'error',
          error: safeProviderFailureMessage(provider, diagnostic),
          errorTransient: false,
        };
        return;
      }
    }
    if (request.signal?.aborted) return;
    finishSoon();
    const code = child.exitCode ?? (await exited);
    if (request.signal?.aborted) return;
    if (!terminal && onIncomplete) yield* onIncomplete();
    if (timedOut) {
      yield {
        type: 'error',
        error:
          provider +
          (terminal
            ? ' did not exit after its final result.'
            : ' timed out with no output and was stopped.'),
        errorTransient: false,
      };
    } else if (failed || code !== 0) {
      const diagnostic = safeProviderDiagnostic(provider, 'stderr', stderr, {
        exitCode: code ?? -1,
      });
      yield {
        type: 'error',
        error: safeProviderFailureMessage(provider, diagnostic),
        errorTransient: false,
      };
    } else if (!terminal) {
      yield {
        type: 'error',
        error: provider + ' ended before a final result.',
        errorTransient: false,
      };
    } else {
      yield terminal;
    }
  } finally {
    disposed = true;
    idle.clear();
    if (finishDeadline) clearTimeout(finishDeadline);
    request.signal?.removeEventListener('abort', stop);
    if (child.exitCode === null && !child.signalCode)
      await terminateChildProcess(child, { label: provider });
  }
}
