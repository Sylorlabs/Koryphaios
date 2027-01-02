---
name: local-service-backend
description: Engineer desktop daemons, local IPC services, sidecars, and single-host processes without importing cloud assumptions. Use when the request specifically requires local service, desktop daemon, ipc service, sidecar process.
---

# Local Service Backend

## Responsibility

Establish why a separate local process is beneficial: isolation, privilege separation, lifecycle, language boundary, sharing, or fault containment. Define startup readiness, discovery, IPC transport, authentication or peer identity, permissions, version negotiation, request cancellation, streaming, backpressure, crash recovery, single instance behavior, upgrades, logs, and shutdown ownership.

Prefer the operating system's appropriate local primitives and existing project conventions. Do not add HTTP, containers, cloud discovery, Kubernetes, or a network database merely because the component is called a service. Verify stale clients, server restart, partial messages, permission denial, path and user isolation, concurrent clients, upgrades, and supervisor behavior on the real host.

## Hierarchy and routing

- Broader skills: backend-engineering.
- No narrower bundled child is declared.

## Professional practice

### Operating contract

Build machine local service boundaries with explicit process, IPC, and lifecycle behavior.

### Execution sequence

1. Identify clients, service ownership, startup, discovery, IPC, trust, and shutdown.
2. Define protocol, versioning, identity, permissions, timeout, cancellation, and reconnect behavior.
3. Implement supervision, rules for single or multiple instances, and observable state.
4. Handle upgrades, stale sockets, crashes, partial initialization, and cleanup.
5. Verify across real process boundaries and user/session conditions.

### Prove the actual machine local service boundary

- A token manager, in process class, or written topology plan alone is not an implemented local service. If the task asks for a service, provide the listener/IPC endpoint, launcher or supervisor integration, client discovery and version handshake, request admission, cancellation, bounded concurrent work and draining, shutdown, and restart generation checks appropriate to the existing application. Make the actual process owner and readiness signal observable. If the environment lacks a launcher or native transport, identify that gap explicitly and do not claim a process level integration was exercised.
- Treat the discovered endpoint and its generation/instance identity as part of the authority contract. A stale socket, port, file, or endpoint record must fail closed rather than accidentally attach a newly started unrelated service. On restart, invalidate old bootstrap credentials and require a new authorized handshake; use protected atomic on disk token replacement where persistent bootstrap data is part of the contract, with a rollback path on a failed write.
- A loopback address proves locality only. Authenticate the requesting client and bound token lifetime/rotation by client identity; use a strict allowlist for desktop origins **including any existing application scheme** explicitly documented by the preserved client contract. Desktop webviews may use an application origin such as `app://desktop`; blocking it through a check that allows HTTP(S) only is a compatibility defect even when network origin CSRF defenses are otherwise sound. Deny foreign hosts, untrusted origins, missing or mismatched credentials, expired tokens, and stale generation IDs.
- Exercise a real local server and two independent client processes where the declared runtime supports them. Record startup readiness, negotiated protocol and instance identity, authorized request, untrusted local caller, wrong origin, token expiry/rotation, stale endpoint after restart, concurrent requests, interrupted/partial request, cancellation, bounded queue, and graceful/drained shutdown. Keep process level evidence separate from in memory API tests.
- Prioritize a reproducible end to end smoke and the strongest focused failure tests early in the work. Report observed command exit statuses and output; authored tests or an invocation that timed out cannot be counted as a verified integration. Run the project’s existing test suite, not only tests you author, before reporting completion. Establish relevant starting-suite results on the original snapshot when practical. If an existing test is red, compare the unchanged baseline and candidate with the same command and environment; a newly introduced failure blocks completion and requires correction, while a reproducible pre-existing failure must be reported separately with its evidence. Do not treat a green authored suite as a substitute for checking existing callers. Preserve source client contracts while adding local authority checks, rather than silently restricting a previously valid app origin or transport.
- Build the real listener and the two-process smoke in the first slice, not in a later polish pass. The first working increment must start the actual IPC/loopback listener, launch a second independent client process against it, and complete one authorized round trip; only then add hardening, reconnection, and edge-case tests around that proven boundary.
- Report exit codes explicitly for every build, launch, smoke, and test command in completion evidence, including nonzero and timeout exits. State the code, the command, and what it proves or leaves unverified; never summarize a failed or unrun command as assumed passing.
- Budget time so authored tests actually execute before the deadline. Reserve the final portion of the session for running the full existing suite plus the new two-process smoke; if time runs short, cut scope or new cases, never the execution. A test file written but not run, or a smoke that timed out before its assertions, is unverified work and must be reported as such.

### Decisions that must be explicit

- IPC mechanism and security boundary.
- Who launches, supervises, upgrades, and stops the service.
- State location and concurrency with multiple clients.
- Offline, restart, and compatibility policy.

### Failure and recovery discipline

- Stale endpoints connect to the wrong instance.
- A local boundary is assumed trusted.
- Client and daemon versions deadlock or corrupt state.
- Shutdown leaks processes, files, locks, or sockets.

### Evidence required before completion

- Process and protocol identity.
- Permission and denied path tests.
- Restart, reconnect, upgrade, and cleanup results.
- Observable supervision evidence.

### Guarding against misinterpretation

- Do not imply network service guarantees.
- Do not use local endpoints accessible to the world.
- Do not hide lifecycle behind client retries.
- Do not claim a live backend proves its UI consumer.

## Completion evidence

- Process and IPC contract
- Restart and failure verification

## Worked example

Input: a desktop app needs a privileged helper so the UI process does not run as administrator.

```text
Good: first slice starts the real IPC listener on a per-instance socket under the app support directory, generates a short-lived bootstrap token, launches a second independent client process, completes one authorized round trip, then adds wrong-origin, expired-token, and stale-endpoint-after-restart checks. Evidence reports exit codes for launch, smoke, and test commands separately.
Bad: an in-process class plus a topology note, with loopback treated as authentication and HTTP added "because it is a service". Nothing proves a second process, a denied caller, or shutdown cleanup.
```

## Verification checklist

- [ ] Separate process justification recorded (isolation, privilege, lifecycle, or language boundary); no cloud or HTTP assumption imported by default
- [ ] Real listener/IPC endpoint and second independent client exercised; in-memory tests labelled separately from process-level evidence
- [ ] Peer identity authenticated; loopback alone never treated as trust; desktop app origin (including any app scheme) explicitly allowlisted or denied
- [ ] Stale endpoint, wrong instance, and restart-generation checks fail closed; old credentials invalidated on restart
- [ ] Partial message, concurrent clients, bounded queue, cancellation, and drained shutdown tested
- [ ] Upgrade, reconnect, and cleanup (manifests, sockets, locks, temp files) verified on the real host
- [ ] Existing project test suite run, not only newly authored tests; every command exit code reported, timeouts and unrun checks marked unverified

## Common mistakes and rationalizations

| Excuse                                             | Reality                                                                                                         |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| "Loopback only, so any local caller is trusted."   | Locality proves where the socket is, not who called. Authenticate the peer and bound token lifetime per client. |
| "The in-process tests pass, so the service works." | Process boundaries are the risk. Evidence needs a real listener plus an independent client process.             |
| "A stale socket reconnected fine."                 | It may have attached to an unrelated new instance. Fail closed on generation or instance mismatch.              |
| "Client retries will sort out shutdown."           | Retries hide leaked processes and sockets. Shutdown drains admitted work, then proves cleanup.                  |
| "HTTP is familiar, so use it locally."             | Use OS local primitives first; HTTP adds exposure and lifecycle the task did not ask for.                       |

Use [the maintained source map](references/sources.md) for version sensitive facts and source conflicts.
