---
name: nodejs-runtime
description: Diagnose and repair Node.js (nodejs) event loop latency, stream backpressure, process lifecycle, module loading, and resource leaks. Use when Node stream, Node process, worker, or config reload behavior determines correctness; generic backend design belongs to backend-engineering.
---

# Node.js Runtime

## Boundary and routing

Check the supported Node majors, actual runtime, package module mode, and owning process before changing code. Select this skill when streams, the event loop, workers, child processes, `AbortSignal`, module loading, or shutdown determine the outcome. Quoted, historical, negated, or fixture text about Node is not a live trigger.

- Broader skill: `backend-engineering`; use it for architecture or business logic independent of Node.
- No narrower bundled child. Route Bun/Deno behavior to `bun-deno-runtime` and compiler process design to `compiler-runtime-backend`.
- Required skill: `verification`.

## Choose the repair by runtime failure

- **CPU delay:** Profile the actual parse, transform, validation, cloning, or serialization cost and measure event loop delay. If the API supplies `offload(raw, signal)`, pass it the original workload and cancellation signal, await its complete candidate, and establish which executor actually performs the CPU work. `async`, `await`, a Promise, a timer, or `setImmediate` does not move synchronous CPU work to another thread; heavy CPU validation or copying after the `await` can still stall the main event loop. Select workers, a process, a service, or bounded incremental work only after measuring cost and considering ownership, cancellation, queue limits, serialization, and failures. Follow [CPU reload and latency verification](references/reload-latency.md) for an offload or reload change.
- **Stale config reload:** Validate the whole candidate before replacing the last good value. Check for an already aborted caller before advancing the generation or starting work. Preserve the caller's exact `signal.reason` whether the caller aborts before the work starts or while it is still running (including an explicitly supplied `null` reason); replacing it with a generic `AbortError` loses the cancellation contract. Use a generation check so an older completion cannot overwrite newer state; block publication after abort or shutdown. Test overlapping completions and failure.
- **Stream stalls or memory growth:** Prefer `pipeline` with `AbortSignal` when composing streams; it forwards failure and destroys streams on abort. For manual writes, stop producing when `write()` returns false and resume on `drain`. Inspect `highWaterMark`, object versus byte buffering, pending transforms, and retained listeners. Cancel upstream database reads when the consumer disconnects.
- **Lingering process or abort errors:** Assign owners to timers, sockets, workers, children, listeners, and file handles. Release them on error, cancellation, and signals; verify shutdown reaches process exit. Distinguish expected stream teardown from a separate producer or child failure before suppressing an error.
- **Module or spawn failure:** Resolve ESM versus CommonJS using package `type`, file extensions, exports, loader behavior, and APIs for the supported Node releases. For child processes, handle spawn failure, nonzero exit, termination, and partial stdout/stderr consumption.

## Verification that changes the conclusion

- **Streams:** Use a slow sink with its write callback held open to sample source read counts and peak buffer lengths _while blocked_; then release it and verify all rows arrive. On abort, record `readsAtAbort` as the **cumulative source-read count at the instant cancellation is observed** (positive for the fixture's active-read abort case), and `readsAfterAbort` as the **additional reads after cancellation** (final count minus `readsAtAbort`), which must be zero for that case, rather than reporting the cumulative count twice. Test source, transform, and destination errors, premature close, empty input, and shutdown. Confirm the full chain settles and owned resources close under native Node as well as any alternate test runner. For an HTTP endpoint, also test a real paused HTTP client and live socket cancellation before claiming HTTP backpressure or disconnect evidence; follow [HTTP stream verification](references/http-stream-evidence.md).
- **Reloads:** Check old value visibility during awaited work, complete atomic publication, malformed or partial input, out of order reloads, executor rejection, abort, shutdown, and late completion. A deferred callback verifies this contract, but cannot prove CPU offloading.
- **Processes and modules:** Exercise affected signals, active handles, child exit paths, and both relevant module consumers on the supported Node versions.
- **Performance:** Compare the same real work, input corpus, traffic, concurrency, and measurement window before and after. Record input bytes/items, transform passes, equivalent output contents/count, sample counts, and executor location; measure main event loop delay and request latency while the complete expensive workload runs. Account for executor startup, IPC/serialization, and combined process or worker memory when relevant. A delayed mock returning a smaller config, a Promise wrapping synchronous CPU work, or a shorter measurement window cannot prove offloading or a p99 improvement; a percentile with zero samples is unavailable. Keep CPU profiles, event loop delay, latency, memory, and handle evidence consistent with retained artifacts; label synthetic probes and unavailable checks explicitly.

When a fixture supplies a native Node verification/receipt command, use this order: establish the package/runtime boundary, make the smallest repair supported by evidence, run the fixture's focused tests, then run its unchanged collector before optional profiles or benchmarks. Retain its stdout and derive the machine readable report from **that completed run**. A separately authored microbenchmark may add diagnostic evidence but cannot substitute its Worker counts, request samples, or HTTP counters for the fixture workload; an independent evaluator may run a different sequence. If the native probe fails or a loopback listener is denied, retain the exact error and leave the corresponding observation unavailable. Do not spend the task budget building a replacement probe or broad workload after the supplied collector has established the blocker. Never mark a test as passed solely because it was written, bundled, or passed a syntax check.

## Worked example

Input: a Node service stalls under load and a proposed fix wraps validation that uses substantial CPU time in an async function.

```text
Good: event-loop delay measured while the real workload runs; the async wrapper shown still executing synchronous CPU work on the main thread; fix chosen deliberately (worker, process, or bounded incremental work) with cancellation via AbortSignal and queue limits; slow-sink stream test samples reads while blocked, then aborts and proves zero additional reads after cancellation; performance claim compares identical corpus, concurrency, and window before and after.
Bad: a deferred mock returning a smaller config presented as offload proof, cumulative read counts reported twice as an abort delta, and a p99 quoted from zero samples.
```

## Verification checklist

- [ ] Supported Node majors, actual runtime, module mode, and owning process established first
- [ ] CPU claim proven by executor location and event-loop delay during the real workload, not by async or Promise wrapping
- [ ] Reload validates the whole candidate before publication; caller AbortSignal reason preserved exactly, including null; generation check blocks stale overwrites
- [ ] Streams composed with pipeline and AbortSignal where possible; manual writes honour backpressure (false means stop, drain means resume)
- [ ] Slow-sink test samples source reads and peak buffers while blocked; on abort reports additional reads after cancellation, which must be zero
- [ ] Timers, sockets, workers, children, listeners, and handles owned and released; shutdown reaches process exit
- [ ] ESM versus CommonJS resolved from package type, extensions, and exports for supported versions; child spawn failures handled
- [ ] Performance comparisons use identical work, corpus, concurrency, and window; synthetic probes and unavailable checks labelled; percentile with zero samples reported unavailable

## Common mistakes and rationalizations

| Excuse                                                    | Reality                                                                                             |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| "It is async now, so the CPU work is offloaded."          | Awaiting synchronous CPU work still runs it on the main thread. Prove which executor does the work. |
| "The mock came back fast, so latency improved."           | A smaller delayed mock is not the real workload. Compare identical work and windows.                |
| "Reads after abort were recorded, so cancellation works." | Report additional reads after cancellation (final minus at-abort), not the cumulative count twice.  |
| "The process exits eventually, so handles are fine."      | Assign owners and prove shutdown reaches exit on error, abort, and signal paths.                    |
| "Abort threw, so any AbortError will do."                 | Preserve the caller's exact signal reason, including an explicitly supplied null.                   |

Report the affected Node version and module mode, resource owner, observed failure transitions, and which performance claims were actually measured. When a fixture requests a machine readable evidence file, write the requested file with traceable measurements and labels for unavailable evidence; prose alone is insufficient. State hierarchy boundaries by their actual identifiers (such as `backend-engineering`, `bun-deno-runtime`, and `compiler-runtime-backend`) rather than relying on camelCase field names. Consult [Node source references](references/sources.md) for versioned API contracts.
