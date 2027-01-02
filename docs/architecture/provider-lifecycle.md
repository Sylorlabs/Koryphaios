# Provider lifecycle contract

**Status** · Architecture contract

## Capabilities and active invocation

`backend/src/providers/types.ts` defines `ProviderLifecycle.capabilities()` and
`LifecycleCapabilities` version 1. Each boolean requires an implemented adapter
operation. Without a declaration, the flags default to false and
`terminalStatusQuality` defaults to `weak`. A `resumeHandle()`, when implemented,
returns only a provider-owned conversation id that the adapter has stored.
`resumeAfterRestart` requires that handle to survive backend restart.

`ProviderRegistry.getStatus()` includes read-only `lifecycle` metadata when an
adapter instance exists. Availability can change after the adapter has
qualified a transport. The live input path uses a handle exposed through
`StreamRequest.onSteeringReady`. The manager and worker services bind the
handle to their current invocation in `SessionRuntime`. A late callback from a
finished invocation cannot revoke the successor's handle. Routing a correction
requires the captured run id, the current handle, and compatible input. A text
correction carries the current model, account and authority. New attachments
or incompatible routing require another turn. See
[Transcript integrity](transcript-integrity.md#busy-sends-queue-ownership-and-stop).

| Adapter path                           | Interrupt | In-flight input | Resume / after restart | Rollback | Fork | Terminal status |
| -------------------------------------- | --------- | --------------- | ---------------------- | -------- | ---- | --------------- |
| Codex app-server, qualified invocation | Yes       | Yes             | No / No                | No       | No   | Strong          |
| Codex one-shot `exec --ephemeral`      | No        | No              | No / No                | No       | No   | Weak            |
| Claude Code one-shot                   | No        | No              | No / No                | No       | No   | Weak            |
| OpenCode ACP                           | Yes       | No              | No / No                | Yes      | No   | Strong          |

Codex app-server reports terminal status for the bound turn. Codex exec and
Claude Code can end on a clean process exit without their terminal envelope.
Both have a process abort path. The declared interrupt capability requires
provider-level evidence of interruption. OpenCode sends `session/cancel` and
uses the `session/prompt` stop reason as its terminal signal. Its
`supportsFreshConversation` declaration lets rollback rebuild input from the
saved message list, and each turn starts an ACP session with `session/new`.

## ACP client requests

Permission replies preserve the incoming JSON-RPC ID and its type, including
numeric zero. Only requests for the active prompt session can receive an
approval. A malformed or unrelated request receives a cancellation, and
session updates from outside the active prompt are ignored. The client returns
method-not-found for unsupported requests, including filesystem and terminal
operations. It does not acknowledge unsolicited notifications as requests.

## Codex app-server

- Inference creates its own stdio JSON-RPC process for the invocation, separate
  from the managed app-server used for account and catalog operations. The
  adapter uses the selected account and model, working directory, private
  home, and scoped MCP bridge configuration. The reported model must match
  the selection when Codex supplies one. The handshake requires Codex CLI
  0.174.0 or later. `thread/start` must confirm an ephemeral thread, read-only
  sandbox and approval policy `never` before sending model input.
- `turn/start` binds the thread's turn to the Kory run. A text correction
  sends `turn/steer` with that thread, the expected native turn id and the
  stable command id as `clientUserMessageId`. The RPC reply is evidence of
  acceptance. The correlated user item with matching id and text is evidence
  of delivery. A matching item can confirm a correction after a lost reply.
  Unknown delivery enters the `uncertain` state for review. Automatic drains
  skip that state.
- Cancellation sends `turn/interrupt` to the exact thread and turn, with
  bounded child termination and a grace period for a terminal notification.
  Success requires matching completed-turn evidence. EOF, a malformed frame
  or a timeout without terminal evidence fails the stream. A lost
  `turn/start` response can be recovered by a matching `turn/started`.
- The host declines native command-execution and file-change approval requests
  and returns a method-not-supported error for other server requests.
  Tool authorization stays with the scoped Kory bridge. Provider notifications,
  tool outputs and project peer notices carry evidence and cannot grant
  authority. A peer notice can nudge the already-open invocation through this
  channel while retaining its identity as a project update.
- The one-shot CLI path remains available when native steering is disabled,
  unsupported or cannot qualify before submission. A definitive stale-turn or
  unsupported correction goes to the priority queue. Once a native inference
  start might have been accepted, lost transport evidence cannot trigger a
  one-shot replay. Research and calls with native tools disabled use the
  existing execution path.

## Rollout and recovery

Set `KORY_DISABLE_CODEX_APP_SERVER=1` in the backend service environment and
restart the matching service to disable native inference. Busy Steer remains
available through the priority queue. If dispatch itself is in doubt, pause the
affected queues and preserve the database and attachment files.

Never run a pre-`0068` build against a `0068` or newer database with pending
work. Older builds can bypass the pause, confirmation and uncertain-delivery
rules even if the tables still load. Use a compatible forward fix. Keep the
`0070` legacy projection bindings and run startup claim recovery before any
dispatch. Rehearse recovery on a copy and compare pending, delivered and held
commands before resuming. See [Queue upgrade and recovery](transcript-integrity.md#queue-upgrade-and-recovery).

## Verification

`provider-lifecycle.test.ts`, `provider-conformance.test.ts`,
`codex-app-turn.test.ts` and `codex-replay.test.ts` check declarations,
protocol outcomes and the one-shot path. Linux CI runs the provider evidence
harness with local fixtures and loopback endpoints. The runbook records which
checks require an installed binary, a matching bundle or explicit live
credentials. The default CI invocation gates observed failures and records
evidence gaps. [Provider evidence](../provider-evidence.md)
