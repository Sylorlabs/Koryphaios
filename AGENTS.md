# Koryphaios Agent Guidance

This file is the enforceable-rules contract. `docs/README.md` indexes the rest
of the documentation and separates current docs, architecture contracts,
runbooks/ADRs, and point-in-time evidence/campaign records — check a
document's status label before trusting its specifics.

## Platform separation

Linux, macOS and Windows differences live in exactly one module per side. Never
branch on the OS inline, and never spell a keyboard shortcut literally.

**Frontend — `frontend/src/lib/utils/platform.ts`** is the only module allowed to
read `navigator`/`userAgentData` for OS detection. It exposes `getPlatform()`,
`isMac()` / `isWindows()` / `isLinux()`, and the label formatters `formatKey`,
`formatChord` and `formatShortcut`.

- **Never write `Ctrl+Shift+V`, `Cmd+K`, or `Ctrl/⌘ S` into the UI.** A literal
  `Ctrl` label is wrong on macOS and a literal `⌘` label is wrong everywhere
  else. Write the abstract chord and let the formatter render it:
  `title="Paste image ({formatShortcut('Mod+Shift+V')})"` → `⌘⇧V` on macOS,
  `Ctrl+Shift+V` on Windows and Linux. `Mod` maps to Meta on macOS and Ctrl
  elsewhere; `Meta` renders as ⌘ / Win / Super, and a bare `Ctrl` renders as ⌃ on
  macOS so it never reads as the primary modifier.
- Handler _behavior_ may keep the idiomatic `(e.ctrlKey || e.metaKey)` OR, but
  the label next to it must come from the formatter. A chord that works
  everywhere but is labelled for one OS is the bug this rule exists to prevent.
- Bindings stored in `shortcutStore` use the abstract `Mod` token. The recorder in
  `SettingsDrawer.svelte` normalizes a lone platform modifier to `Mod` so a
  binding recorded on a Mac still means Ctrl elsewhere.
- Library keymaps must use the platform-abstract prefix. ProseMirror only
  rewrites `Mod-z`; a literal `Shift-Ctrl-2` stays Ctrl on every OS and is dead
  on macOS. The same applies to any `Ctrl-`-prefixed binding in a vendored
  keymap.
- A test that asserts a rendered chord name must compose it, not hard-code it:
  `e2e/helpers/shortcut-labels.ts` mirrors `formatChord` for Playwright, and
  `setPlatformForTesting()` pins the platform in unit tests. A hard-coded
  `Ctrl + Alt + O` assertion passes on Linux and fails on a macOS runner.

**Backend — `backend/src/runtime/platform.ts`** is the only module allowed to ask
which OS the server is on. It exposes `hostOS()`, `isMac()` / `isLinux()` /
`isWindows()` / `isUnix()`, `hasPosixPermissionBits()`, `executableSuffixes()`,
`looksLikePath()`, `findOnPath()`, `findExecutableOnPath()`, `isContainedBy()`,
`canonicalizePath()`, `isDirectoryLinkType()`, and the `hasUnexpectedOwner()` /
`hasHardLinks()` / `hasUnexpectedMode()` predicates.

- Every helper reads `process.platform` **at call time**, never into a
  module-level constant, so a test can stub the platform and exercise a foreign
  branch.
- `isContainedBy` is the one path-containment check. A hand-rolled
  `startsWith('..\\\\')` will pick the wrong separator on one OS and silently
  admit or reject a traversal on the other. `canonicalizePath` is the one
  canonicalisation: `realpathSync.native` is required on Windows (8.3 names,
  junctions) and the JS path is required elsewhere, and macOS rewrites `/var` to
  `/private/var`, so sandbox binds and Seatbelt rules must compare canonical
  paths on every platform.
- `findOnPath` and `findExecutableOnPath` are deliberately different. The sandbox
  engine lookup must use the executable variant: a PATH entry that exists but
  cannot be executed is not an enforceable jail, and accepting one would report
  confinement the host cannot provide.
- `hasUnexpectedOwner` / `hasHardLinks` / `hasUnexpectedMode` are vacuously
  false on Windows, which has no `uid`, `nlink` or `mode`. Do not rewrite them as
  inline `process.platform !== 'win32' && …` guards; the point of the predicate is
  that the skip is in one place.
- A function parameter that _defaults_ to `process.platform` (an injection seam
  for tests) and a `String.raw` fixture blob that generates standalone source are
  the two places a raw read is still correct.
- `process.platform` appearing anywhere else in `backend/src` is a finding. Fix
  it by routing through `runtime/platform.ts`.

`AGENTS.md` records the reasoning; the modules are the contract.

## Backend fault isolation (lanes)

The backend is one process with many independent duties. The bulkhead contract: a lane-scoped fault degrades only its lane and self-heals; a systemic or core failure kills the process fast so the OS supervisor resurrects a clean backend. Half-dead is worse than down.

- **`backend/src/runtime/lanes.ts` is the only correct way to run background work.** `laneInterval(name, ms, fn)` for periodic duties (serial ticks, no overlap, failure-count cooldown with automatic recovery), `laneRun(name, fn)` for intentional floating promises, `laneWrap(name, fn)` for callbacks invoked by foreign event sources (PTY data, subscriber fan-out, stream hooks). A raw `setInterval`/`setTimeout` callback that can throw — or a floating promise that can reject — is a process-level fault and a review finding. Lane names must be STATIC duty names, never session ids or user input: the registry is process-lifetime state.
- **`backend/src/runtime/fault-net.ts` is the process-level last resort**, installed as the first runtime import in `server.ts`. Unhandled rejections are always contained (no synchronous state was half-mutated). Uncaught exceptions are contained individually but escalate to a fast exit when repeated inside a window — systemic corruption must restart, not continue. The net owns the secure-memory wipe hooks; `SecureBuffer` instances live in one registry (`wipeAllSecureBuffers`) and must never register their own process handlers, because any `uncaughtException` listener suppresses the runtime's default fatal-exit behavior process-wide.
- **Numbered events are never dropped for a slow client.** A client applies a session's events strictly in order, so a skipped one stalls the chat until replay repairs it. `deliverToClient` sends numbered events, or holds them in order past the delta threshold; only unnumbered progress traffic may be skipped. A replay paused by a full socket is parked on the client and resumed from the same sequence on the socket's `drain` or the retry tick, and live events for that session wait behind it so no gap opens.
- **The fan-out is isolated per subscriber.** WS session-event listeners, the broker bridge pump (which resubscribes with backoff instead of dying permanently), and PTY data callbacks each contain faults to their own lane — one throwing subscriber or event must never break delivery for anyone else.
- **CLI provider children are terminated with escalation**, `backend/src/providers/terminate-child.ts`: SIGTERM (process group first) → grace → SIGKILL, bounded reap wait, never throws. A bare `child.kill()` on an inference stream is a finding — a SIGTERM-resistant child defeats every timeout in the system (idle, stream, user stop, erasure). Consume loops must end on a termination flag, not only on child exit.
- **The wedged-backend escape hatch is external.** `backend/src/runtime/self-watchdog-child.ts` probes `/api/health` and kills the backend after a sustained unbroken failure window (default ~60s) once armed — a permanently blocked event loop cannot restart itself because it never runs JavaScript again. launchd `KeepAlive` / systemd `Restart=always` resurrection takes seconds and the frontend sentinel recovers automatically. `KORY_WATCHDOG_DISABLED=1` opts out; timings are env-tunable for tests.
- **Lane health is additive diagnostics, never a liveness input.** `/api/health` reports `lanes.summary`, degraded lane details, and fault-net counters. The compatibility gate reads only the `compat` block — a degraded lane must never make the backend report itself dead.
- Chaos proof: `backend/src/runtime/self-watchdog.test.ts` kills a real wedged backend; `lanes.test.ts`/`fault-net.test.ts` cover containment, cooldown, recovery, and classification. A change that weakens one of these tests is the bug.

## Event-loop budget

One Bun thread serves HTTP, WebSockets, SQLite and every agent turn, so any call that holds it for long enough freezes the whole app and, past about a minute, gets the backend killed by the watchdog. Measure before trusting an intuition: `backend/scripts/notes-scale-bench.ts` times the Notes paths on a 45,000-document vault and reports the worst loop stall for each.

- **Delete per-turn trees with `discardTree()`** (`backend/src/runtime/discard-tree.ts`), never a recursive `rmSync`. It renames the tree aside (so the path is gone on return) and deletes it off the loop. `blocking-delete-guard.test.ts` enforces this for providers, sandboxes, computer use and agent services. A 30,000-file tree stalled the loop 730 ms with `rmSync` and 9 ms this way.
- **Read large tables in id-keyed pages and yield between them** (`readInPages` in `notes-service.ts`). Never decode a per-row identity with a syscall: `projectDocumentIdentity` used to `realpath` every row, which made listing 45,000 notes a 900 ms stall.
- **Never query with two large `IN` lists in one statement.** Look edges up by source in slices and check the target in JS (the graph build blocked 4.8 s on this).
- **Notes caching lives in `notes/notes-cache.ts` and is trigger-driven.** SQLite triggers bump one revision and log which note changed, so no write path can forget to invalidate. `cachedByRevision` memoizes derived values (list JSON, agent catalog, folder tree); `GET /api/notes?since=<version>` returns only changed rows; `note_file_state` persists the indexed file version so a restart does not re-read the vault (12.8 s to 1.2 s). Do not add a hand-maintained "invalidate" call to a new write path; add the table to the triggers if it feeds a cached value.
- **Vault notes are file-backed.** DB-native notes keep stable ids and DB-owned metadata (title, folder, tags, pin, context, icon, properties), but the body lives in `<project>/notes/<folderPath>/<Title>.md|.html` recorded in `notes.source_path` (migrations 0066/0067); the `content` column stays `''` while the file exists, exactly like project documents. `note-document.ts` owns path sanitization and resolution (`vaultNoteSourcePath`, `resolveVaultNotePath`, `resolveNoteSourceFile`); `notes-service.ts` allocates collision-free paths per project (` (2)` suffixes), moves the file on rename/folder/format changes, and its sync pass backfills legacy rows and adopts external edits/deletions (a missing file becomes `source_removed` trash with the body retained for restore). The project scanner skips files recorded in `source_path` so vault files never duplicate as project documents; unrecorded files under `notes/` still index normally. Vault export embeds bodies read from disk and restores them as DB notes that the next sync backfills to files.
- **Breadcrumbs.** `runtime/activity.ts` records open lanes, requests and sync passes; the loop-lag monitor logs them with every stall so a freeze names its cause.
- **Frontend polling uses `visibleInterval`** (`frontend/src/lib/utils/visible-interval.ts`): no overlapping ticks, paused while the window is hidden.

## Transcript integrity and chat isolation

Two bug classes kept coming back — reasoning reordered or lost after reload, and
one chat's rows appearing in another — because the live view and the reload view
were built by different code, and session identity was optional. The full
contract is `docs/architecture/transcript-integrity.md`; these rules are the
part every change must respect.

- **One reducer orders a turn.** `reduceTurnParts()` in `shared/src/transcript/`
  is the only code that decides how reasoning, text and tool activity are ordered
  inside an assistant turn. The backend folds emitted events through it and
  persists the result as `StoredMessage.parts`; the frontend folds the same live
  events through it and renders persisted parts with the same expansion. Never
  add ordering logic to `feed.svelte.ts`, the history loader or
  `message-store.ts`; change the reducer and its tests.
- **A turn has one identity from its first event.** The assistant message id is
  allocated when the manager turn starts (`TurnTranscriptRecorder.beginTurn`) and
  `EventEmitterService.emit()` stamps it on every manager `stream.*` event as
  `payload.messageId`. Live rows are replaced by persisted rows **by id**.
  Matching live and persisted rows by text is forbidden — if two rows cannot be
  matched by id, they are different rows.
- **`reasoningContent` is provider input, `parts` is display.** Do not change what
  is replayed to a provider when touching display, and vice versa.
- **Session identity is required.** `SESSION_SCOPED_EVENT_TYPES` lists every event
  that touches a chat; the WS manager and the frontend both drop one that has no
  `sessionId`. Store mutations take `sessionId` as a required first argument and
  never default to the open chat; per-agent client state is keyed by
  `(sessionId, agentId)`. A new session-bound event type must be added to the set.
- **Per-session server state lives in `SessionRuntime`.** Do not add a
  `Map<sessionId, …>` field to `KoryManager`; add a property to `SessionRuntime`,
  which session deletion disposes in one call.
- **Turn start is one durable write path.** New producers of user turns call
  `startSessionTurn`; never write a user message and dispatch separately. See
  `docs/architecture/transcript-integrity.md` § Turn start is one durable write path.
- **Replay never rebuilds a persisted turn.** A fresh subscribe replays
  operational state plus the in-flight turn only; the server filters `stream.*`
  events whose fold is already durable as `parts`
  (`isReplayCoveredByPersistedParts` in `websocket-handler.ts`). Never
  reintroduce transcript reconstruction from replayed stream events; fix
  `parts` coverage instead. See `docs/architecture/transcript-integrity.md`
  § Replay never rebuilds a persisted turn.
- The guards are tests: `turn-transcript-parity.test.ts` (backend),
  `transcript-reload-parity.test.ts` and `session-isolation.test.ts` (frontend).
  A change that needs one of them weakened is the bug.

## Desktop packaging

`tauri build` owns a coherent payload through `desktop/scripts/before-build.ts`:
a local build writes `compat-hash.json` first, compiles the embedded backend
(stamping it with `KORYPHAIOS_BACKEND_BUILD_HASH`), then builds the static
frontend — so a packaged app can never ship a stale backend against a fresh
frontend. `KORY_EMBEDDED_BACKEND=prebuilt` skips the hash and backend steps and
is only for CI and `scripts/build-desktop.ts`, which supply a target-matched
payload themselves.

At runtime the cached service name carries a resource stamp
(`koryphaios-service-{ver}-{id}-{hash}-{size}{mtime}`, and the persistent
`frontend-{ver}-{hash}-{stamp}` tree likewise), so a new app build always
changes the service manifest and restarts the running service on all three
OSes. Release builds always own their backend: they ignore inherited
`KORYPHAIOS_PORT`/`KORYPHAIOS_HOST` (eval scripts export them) and fail closed
when the backend resource is missing rather than falling into dev-supervisor
mode.

Packaged compatibility is fail-closed and payload-manifest driven. The static
frontend build writes `frontend/build/client/kory-bundle.json`; the desktop
shell requires that manifest before service startup, requires `/api/health` to
prove the same enforced `compat.bundleHash` before reporting ready, the
backend refuses to serve a mismatched static frontend, and the frontend boot
gate throws `Frontend and backend are incompatible. Restart Koryphaios.` when
either side is unpinned or the hashes differ. The shell's compile-time
`EMBEDDED_BUNDLE_HASH` is only a diagnostic payload-name stamp, not the compat
authority, because release shells and backend resources are built in separate
jobs.

macOS ties microphone and other permissions to the code signature. An ad-hoc
signature (`signingIdentity: "-"`) differs on every build, so each local update
silently lost them and voice captured only silence. `scripts/build-desktop.ts`
signs with a `Koryphaios Local Signing` certificate when one is in the builder's
keychain; install only builds made that way on a machine that has it.

## Releasing an update

Follow `docs/RELEASING_FROM_MAC.md` for the operator runbook. A release starts only from a push to `master` with `/update` in the final commit message, a manual **Prepare Release** dispatch, or a `v*` tag. Normal CI does not release. Do not push, tag, or dispatch a release until the user explicitly asks for an update.

## App icon

Every shipped icon is generated from one master,
`desktop/src-tauri/icons/source/app-icon-master.png` (the bare black-and-gold
hexagon on a transparent canvas). After changing the master, run
`bun run desktop/scripts/generate-app-icons.ts` (macOS: `sips` + `iconutil`); it
rewrites `icon.icns` (a real 16–1024 px ICNS), `icon.ico`, the Tauri PNGs and
`dock-icon.png`. `--check` fails when any of them is stale. Never hand-edit or
rename an image into one of those files: `icon.icns` was once a PNG with an
`.icns` extension.

macOS 26 draws any bundle icon that is not a full-bleed squircle on a gray
platter, so the hexagon cannot ship as the bundle icon without that platter.
The app shows it as drawn by setting the running Dock image
(`install_dock_icon`) and by writing a custom Finder icon onto its own bundle
at launch and after an in-app update (`desktop/src-tauri/src/bundle_icon.rs`).
That write is decided by content — `Icon\r` missing, its Finder flag missing, or
its `com.sylorlabs.koryphaios.icon-art` marker naming different artwork — never
by `Icon\r` merely existing, and it re-registers the bundle with LaunchServices
so a non-running Dock tile re-reads the icon. Never ship `Icon\r` in the bundle
(it fails strict codesign) and never `killall Dock` from the app.

## UI controls

- Never introduce native HTML `<select>` controls in Koryphaios product UI.
- Use the shared `KorySelect.svelte` component for dropdowns so styling, keyboard behavior, focus handling, and theming remain consistent.
- Use Koryphaios-native switches and steppers instead of browser-default checkboxes and numeric spinner controls.
- New reusable controls must use theme tokens rather than hard-coded light/dark surfaces.

## Rich responses

- Use standard GitHub-flavored Markdown tables for structured comparisons; never imitate tables with spaces or ASCII art.
- Chat and composer previews render inline TeX (`$...$` or `\(...\)`), display TeX (`$$...$$` or `\[...\]`), and fenced `math` / `latex` / `tex` blocks with KaTeX. Keep equations as source TeX, not screenshots or HTML glyph trees. Rich browser paste recovers headings, lists, simple tables, and equations when source TeX annotations are present; screenshots remain image attachments, not editable math.
- Koryphaios renders fenced `chart` JSON blocks as native charts. Supported types are `bar`, `line`, and `pie`, using `labels` plus Chart.js-style `datasets` containing `label` and numeric `data` arrays.
- Koryphaios renders fenced `color` (or `kory-color`) blocks as themed swatch chips. Accept one color per line (`<value>[ <label>]`) or JSON (`{ "value": ..., "label": ... }`, arrays, or `{ "colors": [...] }`). Supported value forms: `#hex`, `rgb()/rgba()`, `hsl()/hsla()`, and named colors. Values are validated and escaped before entering the `style` attribute.
- Koryphaios renders fenced `html` (or `kory-html` / `html-sandbox`) blocks as sandboxed iframes so agents can show arbitrary HTML + CSS layouts (grids, diagrams, styled cards). The iframe uses `sandbox=""` (no scripts, no same-origin, no forms) and a strict CSP (`default-src 'none'`; `style-src 'unsafe-inline'`; `img-src data: blob:`). Never rely on JavaScript inside these blocks — it will not execute. Frames default to borderless and transparent (`background: transparent`) and auto-fit their rendered height via `fitHtmlSandboxes` (measuring an inert, sanitized closed Shadow DOM clone so previews blend into the chat without nested scrollbars). `sandboxedHtml` injects a low-priority `@layer kory-base` reset carrying the active theme's `color-scheme` and `--color-*`/`--font-*`/`--radius-*` CSS variables (`background: transparent`, `color: var(--color-text-primary)`, `display: flow-root` on `body`) so author CSS can style naturally against the active light/dark/custom theme or override cleanly when intentional. Optional fence attributes (` ```html height=240 `, `h=240`, `flush`, `framed`) or `<meta name="kory-height" content="240">` / `<!-- kory-height: 240 -->` remain supported as pre-measure fallback heights or opt-in framing.
- Chat supports agent inline styling with accent priority: `[text]{color, size, flags}` (e.g. `[alert]{red, large, bold}`, `[note]{color=accent, size=xl}`; colors accept `#hex`, `rgb()/hsl()`, CSS names, or the `accent` keyword that resolves to the user's theme accent), plus `==highlight==`, `++underline++`, and a validated `<span style="...">` subset (color, background-color, font-size, font-weight, font-style, text-decoration). Validators live in `frontend/src/lib/utils/kory-inline-style.ts`; unrecognized input stays literal. Default link/highlight styling uses `var(--color-accent)` so the user's chosen accent stays the default voice — custom colors are for emphasis only.
- Chat `[label](https://...)` links render with the destination site's favicon and open externally (`frontend/src/lib/utils/kory-link-favicon.ts`). Only `http(s)` links get icons; `javascript:`/`data:` URLs render as inert text.

## MCP server

- Koryphaios has **two** stdio MCP servers, both on `@modelcontextprotocol/server` v2 (the TypeScript SDK for the MCP `2026-07-28` spec). The retired `@modelcontextprotocol/sdk` v1 package must not be re-added anywhere (root, `mcp-server/`, or `backend/`).
  - `mcp-server/` — the error-detection/debugging server (entry point `mcp-server/dist/index.js`).
  - `backend/src/providers/kory-mcp-bridge.ts` — the control-plane bridge that exposes all `kory__*` tools to CLIs (Devin, Claude, Codex, etc.). Requires a bridge grant file to start.
- Both servers use `serveStdio(() => buildServer())` from `@modelcontextprotocol/server/stdio`, which owns the stdio transport and serves the `2026-07-28` protocol revision by default with `2025-11-25` fallback for legacy clients. Do not revert to `new StdioServerTransport()` + `server.connect()`.
- **Auxiliary provider calls have no bridge tools.** Compaction, tool-output summarization, and CLI web research run under synthetic child session ids (`<chat>:compaction:<id>`, `<chat>:tool-summary`, `<chat>:web-search:<provider>`) so provider-native state stays isolated from the chat's own conversation. `auxiliaryBridgeSessionParent()` in `bridge-grant.ts` resolves them to the parent chat; the catalog route returns an empty tool list for a signed auxiliary grant and the execute route rejects it. Demanding a real chat for the synthetic id made compaction through any bridge CLI (Freebuff first, at its catalog readiness probe) fail before the prompt was submitted, and granting the parent role's catalog would hand a summarizer reading an untrusted transcript full manager tool authority. Covered by the auxiliary-session test in `mcp-bridge-role-authority.test.ts`.
- Both servers use the high-level `McpServer` class (not the low-level `Server`). `buildServer()` returns a `McpServer` instance. Tools, resources, and prompts are registered via `registerTool()` / `registerResource()` / `registerPrompt()`, not via `setRequestHandler('tools/call', …)`. The SDK automatically handles `tools/list`, `tools/call`, `resources/list`, `resources/read`, `prompts/list`, and `prompts/get` dispatch, plus per-call input validation.
  - The error-detection server (`mcp-server/`) uses Zod schemas (`zod/v4`) for tool and prompt input validation. Static schemas are defined in `TOOL_SCHEMAS` and `PROMPT_SCHEMAS` on `KoryphaiosMCPServer`.
  - The bridge server (`kory-mcp-bridge.ts`) uses `fromJsonSchema()` from `@modelcontextprotocol/server` to wrap the dynamic JSON Schemas fetched from the backend catalog at runtime. This provides the same automatic validation that Zod-based tools get, but for JSON Schema objects.
- Errors from `McpServer` use `ProtocolError` / `ProtocolErrorCode` (renamed from `McpError` / `ErrorCode`). Unknown tools throw `ProtocolError(InvalidParams, "Tool <name> not found")`.
- Build the error-detection server before registering it: `bun run --filter @koryphaios/mcp-server build` (entry point is `mcp-server/dist/index.js`).
- **The v2 story is verified on the wire, not assumed.** `mcp-server/tests/unit/protocol-negotiation.test.ts` spawns the real entry point as a stdio client and asserts the negotiated revision for a modern (`auto`, `pin: 2026-07-28`) and a legacy (`initialize`) client, the empty tool surface of the passive responder, the nine registered tools in active mode, and `-32602` for an unknown tool. `backend/src/providers/__tests__/kory-mcp-bridge-protocol.test.ts` does the same for the bridge over `InMemoryTransport` in both eras. Change either server and these are the tests that notice.
- **No v1 remains in Kory's own stack.** Both manifests declare `@modelcontextprotocol/server`/`client` `2.0.0`, both installed trees are `2.0.0`, and no source file imports `@modelcontextprotocol/sdk`. The single `@modelcontextprotocol/sdk@1.30.0` entry in `bun.lock` is the _optional_ peer of `@google/genai`; it is not installed (`node_modules/@modelcontextprotocol/sdk` is absent), so it is unreachable at runtime and must not be treated as a Kory dependency or "migrated".
- The error-detection server is registered in Devin CLI at the machine-local scopes: project-local (`.devin/mcp_config.local.json`) and user (`~/.config/devin/mcp_config.json`). These are local-only and never committed.
- Note: `backend/src/validation/schemas.ts` defines Koryphaios's own Zod HTTP API schemas named `*RequestSchema` (e.g. `CreateSessionRequestSchema`). These are NOT MCP SDK schemas and are unrelated to the v1-to-v2 migration.

## Dedicated capability providers

Eight built-ins have no chat-completions contract: `lmnt`, `voyageai`, `mem0`, `letta`, `prodia`, `luma`, `klingai`, `replicate`. They are reached through dedicated adapters in `backend/src/providers/capabilities/`, and `docs/capability-providers.md` is the reference.

- They stay in `UNSUPPORTED_CHAT_PROVIDER_NAMES`. `createProvider()` must keep returning `null` for them and they must never appear in the chat model picker. Faking an OpenAI-compatible chat adapter would let a user select a model that cannot answer a message.
- They are also in `DEDICATED_CAPABILITY_PROVIDER_NAMES`, so a credential verifies against the adapter's own endpoint and `configurationBlocked` stays false.
- `shared/src/provider-support.ts` records them at tier `preview` with evidence `capability-adapter-contract`. Never mark a capability provider `certified`.
- An adapter may implement only the capabilities it actually supports. A test asserts every adapter's declared capability set matches its implemented methods, so an adapter must never advertise audio without a `synthesize` implementation.
- `ResolvedCapabilityConfig` is passed per call, never held in adapter module state.
- Model lists describe how to call a provider's models, never entitlement. Return `[]` rather than inventing a catalog when a provider publishes no enumeration endpoint.
- Async generation goes through `capabilities/poll.ts`. Provider media must be downloaded and persisted, not linked: Kling clears generated assets after 30 days.
- Adding a `video` or `embedding` usage kind requires the CHECK constraints in migration `0049` and `ensureSchema` to agree.

## Provider auto-detection

Built-in providers whose connection material is found on the machine connect automatically — but only after that provider's real verification probe succeeds. `ProviderRegistry.autoDetectProviders` runs inside `autoConnectCliProviders` (the same refresh-status pass that auto-enables agent CLIs). Covered sources: env-var API keys/auth tokens (`ENV_API_KEY_MAP` / `ENV_AUTH_TOKEN_MAP`), AWS credentials for Bedrock, and running local model servers (Ollama / LM Studio / llama.cpp, plus `LOCAL_ENDPOINT` for `local`).

- **Verified-only enablement.** Detection never enables; the pass calls `setCredentials(..., { autoDetected: true })`, so the same `verifyConnection` path a manual Connect uses decides. A failed probe retains nothing.
- **Runtime-only material.** Configs marked `autoDetected` are sanitized in `syncProviderConfigsToConfig` — discovered keys, endpoints, enabled state, and probe verdicts never reach koryphaios.json or the secret store. Next launch the provider is default-disabled and the pass re-verifies; a removed env var or a stopped Ollama simply isn't connected.
- **Disconnect always wins.** A persisted `disabledByUser: true` (set only by an explicit Disconnect; the default `disabled: true` a config sync writes for an unconfigured provider does not count) or an in-session `removeApiKey` (`userDisconnected`) blocks reconnection; an explicit non-autodetect `setCredentials` retires the `autoDetected` flag and its source label.
- **Opt-outs.** `KORY_DISABLE_PROVIDER_AUTODETECT=1`, or `KORY_DISABLE_CLI_AUTODETECT=1` (the flag the test suite already sets to isolate from the host).
- **Login-shell hydration.** Packaged/background launches inherit no rc exports, so `runtime/login-shell-env.ts` runs the user's login shell once per process and adopts only allowlisted provider env names. Unix-only, marker-delimited `env -0` output, 3 s hard kill, values never logged.
- Agent CLIs keep their existing `cliAutoEnableCreds` path untouched; capability providers stay out of chat and out of the pass.

## Freebuff and Codebuff providers

Freebuff runs through its real TUI (OpenTUI; the qualified floor is native 0.2.36) in `backend/src/providers/freebuff-cli.ts`. Kory auto-tracks the latest Freebuff release exactly like the official npm launcher: `resolveLatestFreebuffVersion` in `freebuff-runtime-version.ts` reads the unauthenticated npm `latest` tag (10 s, redirects refused, 6 h success / 10 min negative cache) and `freebuff-runtime.ts` builds a versioned image `koryphaios/freebuff-runtime:<version>-bun1.3.14-r<recipeRev>` from the embedded Dockerfile. Known archive hashes are verified; new releases build trust-on-first-use and record the hash into the image. A missing latest image builds in the background while the proven one keeps serving, then swaps after a real isolation probe; a Codebuff 410 `freebuff_update_required` forces an update and one retried turn — never a loop, and never after content was emitted. The adapter uses a private tmux server as a PTY, stages the CLI-owned login and selected model settings in a per-turn private HOME, installs `.agents/mcp.json`, and reads structured completion/tool evidence from Freebuff's own `log.jsonl` inside isolation. It has no headless mode or general native-tool deny hook, so Linux bubblewrap isolation is mandatory, either on native Linux or inside the Docker/Colima Linux runtime on macOS: native Freebuff tools can affect only a disposable checkout. The real session workspace is available only through `backend/src/providers/kory-mcp-bridge.ts`, whose grant is scoped to the Kory session and role and whose executions flow through `ToolRegistry.execute()` and `permission-policy.ts`. Never weaken this to an unsandboxed fallback or claim the native tools are disabled. Freebuff turns have no fixed wall-clock limit unless the sandbox sets one, but a turn that goes silent with no open tool is stopped after five minutes of inactivity, and account-slot and waiting-room queues are bounded at thirty minutes with waiting heartbeats, so a parked turn stays visible instead of dying silently at the manager idle deadline. A session that expires mid-turn (`session_expired`, HTTP 410, which is not a runtime retirement) starts a new session that continues from the recorded work; only three restarts in a row with no output stop the turn. The Docker turn container must run with `--init`, and each `docker exec` of bwrap needs a waiting shell parent: under `sleep infinity` the polls left zombie bwraps that filled the 256 PID limit in about 90 s, and `--die-with-parent` SIGKILLed about 1% of execs (exit 137). A compiled-standalone backend cannot restage the bridge TypeScript source — Bun's virtual filesystem has no readable source for a fresh `bun build` — so the desktop compile embeds a prebuilt runtime-neutral bridge bundle: `freebuff-embedded-mcp-bridge.ts` is a null stub that only `backend/scripts/build-freebuff-bridge-artifact.ts` (wired into `scripts/build-embedded-backend.ts`) replaces, and per-turn staging writes that artifact with private permissions or fails closed when it is absent. Source checkouts and bundled-directory layouts still stage from their real sibling source/bundle. The same decoupling is why the shared catalog/execute deadlines live in `freebuff-bridge-timeouts.ts`: the host-side staging orchestrator must never import the bridge server implementation — the whole MCP SDK graph — for two constants.

Credentials remain owned by `freebuff login` in `~/.config/manicode/credentials.json` or the Freebuff-owned Keychain item it references. Koryphaios resolves only that exact referenced item through the normal OS permission gate, stages a private 0600 per-turn copy, and deletes it afterward; never dump Keychains, log tokens, alter the original login, or reuse the token as a Codebuff SDK key. Modern account models come only from authenticated read-only `GET https://www.codebuff.com/api/v1/freebuff/models` (protocol 1) in `freebuff-model-catalog.ts`. Only open, issued rows are selectable; vision, windows and reasoning levels come from those rows. Kory wraps stable picker keys as `freebuff/catalog-<key>` and writes `freebuffModelKey`/`freebuffCatalogReasoningEfforts` into the private turn settings. Opaque handles stay backend-only for root-model verification; never publish them as upstream IDs or guess prices. `freebuff/cli-default` preserves CLI-owned selection. Docker discovery inspects the actual selected execution binary, not the independently auto-updating host launcher. Native Linux runs the installed binary at any version >= 0.2.36, re-probing once when the account catalog version disagrees. Connect prepares the runtime image automatically using its embedded credential-free recipe and then proves isolation; do not make users run setup scripts. Per-turn fail-closed evidence — the MCP ready marker, root-model verification against the account handle, and exact completion/error log shapes — is the runtime qualification, and real upstream errors are surfaced with only bounded code/message fields. The 0.2.36 concurrent-session "take over" gate is reported, never auto-confirmed. Turn teardown sends the TUI's own Ctrl-C quit sequence first — a defensive bid for Freebuff's clean-exit path to release its server-side session lease (a stale lease from a crashed session was observed once; our teardown leaving one was never reproduced) — then the forced tmux/container cleanup runs unconditionally. Any change to Kory's TUI/log assumptions must be revalidated with the live probes. See `docs/freebuff-cli.md` and `docker/freebuff-runtime/README.md`.

The 0.2.36 Docker/Colima live qualification includes actual signed MCP Notes reads with short and long prompts, root completion, and account-attributed input-only billing samples; each newly tracked runtime version must re-earn the same evidence. Use explicit bracketed paste frames and wait for the bordered composer's receipt (or a native long-text attachment's character count) before Enter. Freebuck billing lives in `freebuff-account.ts`: read-only GET on the canonical `www.codebuff.com` host, the same narrowly scoped credential resolver, per-profile cached balances with stale/unavailable states, and no USD conversion. The runtime requires a native x64 Docker kernel, not an x64 container emulated by an ARM daemon; context selection is local to Freebuff and never changes Docker's global context.

Codebuff is a separate API-key provider in `backend/src/providers/codebuff.ts`, using `@codebuff/sdk` v0.10.7 and the documented `codebuff/base@0.0.16` store agent. It must use a real `CODEBUFF_API_KEY`; Freebuff CLI credentials are never reused as an SDK key. Supported SDK filesystem and command tools are overridden through Kory's tool pipeline, while SDK-local artifacts are confined to a disposable workspace with native reads blocked. Notes, retrieval, memory, and delegation reach the agent as custom tools: the pinned `codebuff/base@0.0.16` template is fetched over the authenticated store API at turn time and extended with the Kory tool names in object form (`codebuff-base-agent.ts`), because SDK 0.10.7 filters both exposed definitions and invocations by template membership — a custom tool absent from toolNames is silently dead. The fetch fails the turn closed rather than degrading to a Notes-less agent. `RunState.output.type === "error"` is a provider error and must never be converted into an empty successful completion.

## Antigravity provider

The Antigravity CLI (`agy`) has a real declarative permission engine, and Koryphaios drives it directly. The contract below was measured against a live `agy` 1.2.16 turn; treat it as verified fact, not documentation to re-derive.

- Tool authority lives in the managed home's `$GEMINI_DIR/antigravity-cli/settings.json` (`backend/src/providers/antigravity-permissions.ts` owns the payload). `permissions.deny` blocks `command(*)`, `unsandboxed(*)`, `write_file(*)`, `read_url(*)`, and `execute_url(*)`; `permissions.allow` contains exactly `mcp(kory/*)` plus `read_file(<workspace>)`. Rules evaluate **Deny > Ask > Allow**.
- `permissions.allow` must contain `mcp(kory/*)`. `call_mcp_tool` defaults to Ask, and a headless turn auto-denies Ask, so without that entry the `kory__*` bridge is unreachable and every real action is refused. Verified in both directions.
- The workspace must also appear in `trustedWorkspaces`, matched against its **canonical** path. An untrusted workspace makes even reads require approval, which headless cannot grant. agy resolves symlinks before matching rules, so `/var/...` style paths never match (the same trap applies to Seatbelt rules).
- `toolPermission` must stay `request-review`. `always-proceed` is `--dangerously-skip-permissions`; `strict` additionally auto-denies workspace reads headlessly, leaving the agent unable to read its own checkout.
- **`--mode plan|accept-edits` is not a control.** agy logs "Print mode: --mode <x> is not supported headless" and continues in the default mode. Never reintroduce it as a permission lever; plan posture comes from the permission rules plus the session policy on bridge calls.
- MCP servers are registered in `$GEMINI_DIR/config/mcp_config.json`. agy reads neither `.claude.json` nor `.agents/mcp.json`, and it surfaces MCP through the single built-in `call_mcp_tool` rather than one tool per server.
- Lifecycle hooks live at `$GEMINI_DIR/config/hooks.json` (global) or `<workspace>/.agents/hooks.json`; use the global path so a turn never writes into the user's checkout. agy keys hooks by **name**, matches tools by **regex**, sends camelCase `{ toolCall: { name, args } }`, and accepts only `allow` / `deny` / `ask` / `force_ask`. `CliHookConfig` encodes Claude Code's shape and is not reusable here, so `AntigravityCliBridge.buildHooks()` intentionally returns null. agy's tool names are lowercased step types (`run_command`, `view_file`, `write_to_file`), not `Bash`/`Write`.
- The OAuth credential is `$GEMINI_DIR/antigravity-cli/antigravity-oauth-token`. The staged home links it; if that link is missing the CLI silently falls into the browser OAuth flow. Credential filenames are discovered, not hardcoded, because a stale name links nothing.
- A macOS inference jail must deny execution of `/usr/bin/security` through `seatbeltDeniedExecutables`. agy's go-keyring probe otherwise tries to write through a keychain the Seatbelt profile deliberately makes unavailable, and macOS shows the interactive "keychain cannot be found to store antigravity" dialog even when the linked file token would authenticate the turn. The helper is not a working credential path inside that jail; agy must use its file-backed token/secret storage or fail as an ordinary headless CLI error.
- Set `GEMINI_DIR` explicitly to the managed home's `.gemini` and keep the child `HOME`/`USERPROFILE` on that managed home after soft-jail environment construction. The macOS keyring login still fails with a temporary `HOME` even when `GEMINI_DIR` is correct. Keep the soft jail's private temp/XDG roots mounted along with the managed home; a live OS-sandboxed turn verified this layout.
- Enforcement is fail-closed: if the settings or hooks cannot be written, the turn is refused rather than spawned ungated.
- **The window is shared with agy's own prompt.** agy's native system prompt, tool surface, MCP registration and `AGENTS.md` are in context before Kory's first turn, and Kory can neither see nor shrink that prefix. Budgeting against the raw model window therefore overstates what the CLI accepts and the turn dies on overflow. `antigravityPromptBudget()` reserves a quarter of the window (8k floor, 48k ceiling) plus an output reserve, and `fitAntigravityPrompt()` keeps the instruction header and the newest turns, marking how many older ones it dropped. The header is instructions, never history: it is never trimmed. agy's usage receipt is a turn total (`estimated`), so it is never used for accounting or compaction — only, above 95% of the window, as the signal to drop the cached `--conversation` and replay Kory's authority next turn.

Any `agy` upgrade must revalidate settings.json key names, hook schema and decision vocabulary, MCP config location, the credential filename, and the headless soft-deny behavior. Each of these has changed before and each failure is silent.

## One banned name: “Native Settings”

The name `Native Settings` is banned on the owner’s Mac. It arrived as desktop-evaluation
spam — an agent asked to fix a settings window leaves a file, an app bundle, a window title or
a Dock entry carrying that name — and cleaning up afterwards never works: something always
survives the sweep (a window still on screen, a LaunchServices registration, a path outside
the scanned tree). So the name is refused at the door, by a bouncer.

- `backend/src/security/banned-names.ts` holds the pattern (`native[\s._-]*settings`, any
  case, any separator) and `BANNED_NAME_REASON`, the refusal text the agent reads back.
  `screenToolCall()` walks every string in a tool call’s input.
- `backend/src/tools/execution-pipeline.ts` calls `screenToolCall()` before ownership, sandbox
  or approval work, so a refused call never reaches the filesystem or the process table and
  leaves no artifact. Returning a later error would make this a killer instead of a bouncer.
- Observation-only tools are exempt because the repository legitimately contains the token
  (`frontend/src/lib/components/native-settings-controls.test.ts`). `READ_ONLY_TOOLS` is
  deliberately not reused for that exemption: it also lists window-driving tools like
  `computer_place_window`, which must be screened.
- `scripts/native-settings-bouncer.ts` (`bun run guard:native-settings`, `--kill`, `--watch N`,
  `--dock`) is the backstop for anything that entered before the bouncer existed or through a
  provider that bypassed the tool pipeline. It imports the same pattern, so there is one
  definition. Deleting the artifact is not enough on macOS, so it also covers the places a
  deleted app keeps showing up: `~/Applications`, `/Applications`, Desktop/Documents/Downloads,
  `Application Support`, `LaunchAgents` (unloaded with `launchctl bootout` first), `Saved
Application State`, `Preferences`, and `/tmp` + `/private/tmp` (one hit per canonical path).
  An `.app` is deregistered with `lsregister -u` before removal, and a Dock tile is cleared only
  when `--dock` is passed. Its own test is `scripts/native-settings-bouncer.test.ts`
  (`bun run test:guards`).
- Do not rename the ban into a settings-window feature, and do not add the name to fixtures,
  window titles, or generated app metadata. Pick a different name.

## Evidence runs target the packaged backend

**There is no official blind-review agent, model, or vendor.** Any independent
subagent/reviewer the operator directs may do blind reviews. Eligibility is
independence from the candidate's author plus a sealed/blinded assignment and
recorded real provenance (`isEligibleBlindReviewerProvenance` in
`backend/src/kory/skill-stewards.ts`) — never membership of `chatgpt-web`,
`inferhub`, or any other preferred vendor/model. Do not refuse, delay, or
relabel a review because of its vendor; do not present any vendor as required.

Qualification campaigns and blind reviews spend provider calls through the Kory backend, so
that backend must never be a file watcher. `bun run --filter backend dev` is
`bun --watch src/server.ts`: any edit under `backend/src` restarts it, the restart kills the
turn mid stream, and the arm is then scored as a candidate failure. This produced two false
"svelte-engineering delivered nothing" verdicts before it was diagnosed.

`bun run eval:backend` is the fixture: it rebuilds `backend/build/server.js` when it is older
than the newest `backend/src` file, then runs that bundle with the same config, credentials
and data directory, on `KORYPHAIOS_PORT` (default 3001), logging to `outputs/eval-backend.log`.
`scripts/eval-backend-guard.ts` asks the backend which executable is serving it and both
campaign scripts refuse a source watcher unless `--allow-watcher-backend` (or
`KORY_SKILL_EVAL_ALLOW_WATCHER_BACKEND`) is set deliberately. A stale bundle silently serves
older evaluator code, which is why the launcher rebuilds rather than trusting an existing file.

An evaluation fixture builds, renders and screenshots, and the `guarded` agent preset refuses that
shell: the backend records `SHELL_METACHARACTERS` or `EXECUTABLE_NOT_ALLOWED` and the subject's turn
ends with no artifact to score. `scripts/eval-permission.ts` reads, sets and restores the project
scoped preset through the product API; `scripts/run-skill-v1-qualification-campaign.ts
--permission-mode=<preset>` applies it for the run and restores it on the way out, and
`scripts/eval-permission-profile.ts --mode=<preset> -- <command>` does the same around any command.
The preset is project scoped, so a wrapper that forgets to restore leaves the operator's own chats
unguarded.

## Model catalog refresh

`backend/src/providers/catalog-refresh.ts` is the only timer that polls model catalogs. Tiers are decided by `catalogRefreshTier()`, and the tier must reflect what discovery actually costs:

- **cheap** (10 min, ±10% jitter, ×4 when idle) — one HTTP GET. Includes every `custom:*` provider: a user-defined OpenAI-compatible endpoint costs exactly what `local`/`ollama`/`lmstudio` cost. Do not move `custom:*` back to `hourly`; that is what made a newly added model take up to an hour to appear on the cheapest possible source.
- **cli** (60 min, suspended entirely after 2 h idle) — any adapter that spawns a subprocess. `MAX_REFRESHES_PER_TICK = 3` bounds the scheduler.
- **hourly** (60 min) — metered catalogs and the shared models.dev / OpenRouter registries.

An activity catch-up tick may refresh a **cheap** catalog once it is older than `ACTIVITY_REFRESH_INTERVAL_MS` (5 min, matching the adapters' own model-list TTL), so a model added to a custom endpoint appears when the user returns rather than on the next tick. Never extend that bar to the cli tier: `noteActivity()` fires from `getStatus()`, so a cli provider would otherwise spawn on every status render. For the same reason, the manual/connect path in `registry.ts` refreshes cli-backed providers **serially** — fanning them out launched every installed CLI at once.

Every adapter must advance its freshness timestamp on a failed probe. Otherwise `listModels()` — which `getStatus()` calls per provider — retries forever: `antigravity` did a blocking `spawnSync` (up to 8 s on the server event loop) per status render, and `grok` re-spawned two processes per render. Both now negative-cache a failure. `cursor.ts` already documents this failure mode and is the reference implementation.

Every provider row also has a per-provider Refresh button (`POST /api/providers/:name/refresh`, `registry.ts refreshProviderAndVerify()`). It re-probes that one provider and reloads only its catalog, then pushes `provider.status`. Two properties are load-bearing: the work is **coalesced per provider with a 10 s cooldown** using a single clock for both the check and the recorded timestamp, because a CLI-backed refresh spawns a subprocess and a double-click must not queue two probes; and it calls `noteManualRefresh()` so the background scheduler does not immediately repeat it. `runtimeCheck` (a real, token-spending generation) is opt-in — the default probe already contacts the provider.

Delivery needs no frontend work: the scheduler diffs a catalog signature and broadcasts `provider.status` over the WebSocket, which `providers.svelte.ts` applies directly. There is no frontend polling for provider status, and `?refreshModels=1` bypasses all TTLs.

## CLI provider config surfaces

Every native CLI provider writes configuration that the CLI only honours if it reads the exact path and schema. Getting this wrong is silent: no error, the turn still completes, and the enforcement layer simply never runs. Treat every config path as load-bearing. The verified per-CLI detail (codex, devin, claude, opencode, the unverified cursor/grok hedge, the `buildSoftJail` `$HOME` trap, and the per-event hook-decision vocabulary) lives in `docs/cli-provider-config-surfaces.md`.

## Skill store installs and the V1 evidence windows

V1 skill packages are installed with `scripts/install-skill-v1-package.ts --root=personal`.
The flag is load-bearing: the default root is **project**, and a skill that exists in both
stores (or a leftover `~/.koryphaios/skills/.<skill>.retired/` shadow that still holds a
readable SKILL.md) is a resolver **collision** — `resolveSkills` returns `blocked: true` for
every prompt, `run-skill-v1-routing-evidence.ts` fails hundreds of cases across _unrelated_
skills (the children report the skill as a missing broader/facet), and the audit reads
"Observed pass rate is below 80%" for skills whose own evidence never changed. The signature
is a `collisions` entry in the resolver result and `blocked: true` with empty per-arm
`hierarchyErrors`; the fix is to delete the duplicate store copy (keep the one whose hash the
ledger evidence is bound to), not to re-run anything. Verified 2026-11-25: a project-store
`frontend-engineering` copy plus an invalid `.language-runtime-security.retired` shadow took
routing from 2961/2961 to 2435/2961; removing both restored 2961/2961.

Routing-evidence runs are recorded into the sharded evaluation ledger rooted at
`.koryphaios/skills/evaluations.index.json` and count in the promotion gate's
newest-3-runs-per-case window. The legacy monolithic `evaluations.json` is migrated on the
first write and moved aside as a pre-shard backup. One collided routing run therefore poisons
every held-out case it touched until newer clean runs flush it — after fixing a collision, run
`run-skill-v1-routing-evidence.ts` twice (each run contributes one run per case) before
re-auditing.

The promotion gate's candidate window filters by the **installed SKILL.md hash** (`listSkills`
hash), while the audit ledger's staleness guard fingerprints the **source package**
(`skills-v1/<skill>/` including `kory.json`). They move independently: refreshing an expired
source `verifiedAt` in `kory.json` makes the package `fresh` again without changing the
installed bytes, so qualification evidence recorded at the old hash stays valid — re-verify
each URL first (all stale sources must return HTTP 200), then re-run `sync-skill-v1-audit.ts`;
its reconcile pass re-applies the promotion gate over the fingerprint bump and the skill lands
`qualified`, not blocked. Conversely, editing SKILL.md content (or reinstalling different
bytes) changes the revision hash and orphans every prior pair, blind review and regression
closure for that skill.

## Repository search

Use `rg` (or the `grep` tool) for file-content search, never recursive `grep -r`. This
repository contains a large `node_modules` tree and a large `.git` directory; shell grep
walks both and can stall for minutes, while `rg` honors ignore files and finishes in
milliseconds. `rg` is on the sandbox command whitelist.
