# Fix now — architecture findings

Reviewed 2026-12-27. Everything below is agreed as real and to be fixed.
Evidence is from the tree at `~/Documents/koryphaios`.

## 1. The orchestrator was split into files, not into responsibilities — FIX

**Status:** PARTIAL — enforced boundary: ESLint bans route imports outside routes/ plus the new `scripts/import-boundaries.test.ts` guard (in `test:guards`) checks static/dynamic routes imports, cross-layer frontend imports, and freezes the largest cyclic SCC at its 171-file baseline. Boundary leaks fixed: `routes/v1/session-recovery-guard` → `services/`, `routes/v1/mcp-registry` search logic → `mcp/registry-search.ts`, `routes/v1/video` job logic → `services/video-jobs.ts`. The `ManagerTurnHost` (323 members) → small ports interface and `KoryManager` thin-facade refactor remain open.

- `backend/src/kory/manager.ts`: 6,865 lines, 254 methods.
- `backend/src/kory/services/ManagerTurnService.ts`: 5,175 lines, takes a
  `ManagerTurnHost` interface with 323 members that re-dispatch into
  `KoryManager` through `this.<method>` (deliberately, so tests that install own
  properties on the manager still intercept).
- 45 test sites cast `manager as any` to reach private state.
- Import graph (878 non-test files): one strongly connected component of 171
  files centred on `kory/`, also containing `routes/v1/agent-settings.ts`,
  `billing/`, `collaboration/`, `config-schema.ts`.

**Target:** turn execution depends on a small ports interface (store, events,
provider, tools, settings); `KoryManager` becomes a thin facade. Add an
import-boundary check so the cycle cannot grow back.

## 2. A turn crosses too many coordinators; durable state is an informal contract — FIX

**Status:** OPEN — not started in this pass.

A single manager turn touches `KoryManager`, `ManagerTurnService`, `TurnRuntime`,
`ManagerRunLifecycle`, `SessionRunCoordinator`, `TurnTranscriptRecorder`,
`CompactionService`, `RestartHandoffService`, `ProcessCompletionCoordinator`,
`EventEmitterService`. Each feature (steering, usage-limit resume, restart
handoff, fork, process wake, compaction) added its own path into the same run
state machine.

`runs/session-run-store.ts` (1,977 lines) is the right aggregate, but its
invariants ("turn start is one durable write path", "replay never rebuilds a
persisted turn") are enforced by AGENTS.md prose and parity tests, not by the
data model. `StoredMessage` keeps `content`/`reasoningContent` (provider input)
and `parts` (display) as parallel representations.

**Target:** the run aggregate is the only writer; explicit command → transition
→ event table; anything that acts on a turn submits a command instead of
calling into the manager.

## 3. Provider layer is the biggest subsystem and the abstraction leaks — FIX

**Status:** PARTIAL — dead provider modules removed (#13); B4 capability consumption and adapter convergence remain open.

- `backend/src/providers/`: 409 files, 135k lines, 185 non-test modules.
- Two families: HTTP API adapters and ~20 CLI wrappers (spawn CLI, parse
  JSONL, write per-CLI config files/hooks, set up sandboxes). `cli-bridges.ts`
  is shared, but process lifecycle, retry, diagnostics and session state are
  still re-implemented per adapter.
- `ProviderLifecycle` capability contract exists
  (`docs/architecture/provider-lifecycle.md`) but the doc says the manager does
  not read it yet; `lifecycleCapabilities()` has no call sites outside
  `providers/`. The orchestrator still branches on provider names.
- The capability providers (`providers/capabilities/` + `poll.ts`) show the
  pattern that works: adapter owns everything, config passed per call, no
  module state.

**Target:** finish B4 — the manager consumes capabilities, never provider
names. Converge chat/CLI adapters on the capability-provider pattern.

## 4. Evaluation harness lives inside the production backend source — FIX

**Status:** PARTIAL — 17 dead `kory/skill-eval-*` re-export shims deleted; `eval/` still lives in `backend/src` and production (`kory/skill-evaluations.ts`) still imports 3 contracts from `eval/skills`.

- `backend/src/eval/`: 93k lines, ~24% of backend source.
- Production `kory/skill-evaluations.ts` (imported by
  `routes/v1/agent-settings.ts`) imports from `../eval/skills/...`.
- 18 `kory/skill-eval-*.ts` re-export shims forward into `eval/skills/`.
- The 110-file import cycle in the graph is entirely eval fixtures.

**Target:** eval is a separate workspace package that depends on the backend,
not the reverse. Production consumes only a small contract type.

## 5. Invariants are policed by prose and guard tests because boundaries don't enforce them — FIX

**Status:** DONE, VERIFIED (after independent review remediation) — ESLint enforces `process.platform` (backend) and `navigator.platform/userAgent/userAgentData` (frontend) reads, raw `setInterval`, and non-route imports of `routes/**`. The two default-parameter seams now use `hostOS()` instead of `process.platform`, so no whole-file platform exemptions remain (only `runtime/platform.ts` and eval/ tooling); existing raw timers carry per-call `eslint-disable-next-line` comments with reasons instead of whole-file exemptions, so a new interval in the same file fails. Added a Svelte-component navigator guard to `scripts/import-boundaries.test.ts` (ESLint has no Svelte parser). Verified with probes in previously exempt files (both now fail) and clean-file lint.

AGENTS.md is 408 lines of "X is a finding": only one module may read
`process.platform`, background work goes through `lanes.ts`, no `rmSync` in
request paths, no `Map<sessionId>` on the manager, no native `<select>`, etc.
Each has a hand-written guard test because nothing structural prevents the
violation.

**Target:** mechanical rules (platform reads, raw `setInterval`, sync fs,
import direction) move to ESLint `no-restricted-imports` /
`no-restricted-syntax` or a dependency-cruiser rule. AGENTS.md states intent.

## 6. Single-threaded monolith is deliberate with sharp edges — FIX

**Status:** DONE, VERIFIED — audit showed the heavy non-request paths already yield/offload (notes project sync uses async `readdir` + `readInPages`, CLI chat discovery/import runs in the existing child-process runner, eval campaigns run as separate scripts). Converted the remaining sync-fs request handlers (`routes/v1/workspace.ts`, `notes.ts`, `mcp-bridge.ts`, `agent-settings.ts`) to `node:fs/promises` and added the ESLint rule banning `node:fs`/`fs` imports in `backend/src/routes/**`. Verified: rule fires on a synthetic route, all route files lint clean, backend typecheck passes.

HTTP, WebSocket, SQLite, PTY fan-out, agent turns, notes indexing and eval
campaigns share one Bun event loop. Managed via lanes, fault-net, external
watchdog, `discardTree`, paged reads. Failure mode of any synchronous stall is
watchdog kill + restart.

**Target:** keep the model, but isolate the heaviest non-request work (notes
indexing, eval/skill evaluation) into worker threads or a child process, and
lint sync fs out of request paths.

## 7. Frontend concentrates state in a few very large rune stores — FIX

**Status:** PARTIAL — confirmed the frontend already has one WebSocket client (`websocket.svelte.ts`) and one `apiFetch` client; 27 dead UI files (~2,900 lines) removed (#15). Splitting the four large rune stores and the two 2,000+ line components remains open.

- `feed.svelte.ts` 2,708 lines, `websocket.svelte.ts` 2,763,
  `providers.svelte.ts` 2,744, `notes.svelte.ts` 2,798.
- `AgentSettings.svelte` 3,106, `CommandInput.svelte` 2,240.
- Transcript reducer is correctly shared in `shared/src/transcript/`, but
  reconnection, provider status and notes caching are per-store monoliths.

**Target:** one WS client, one API client, split big components by section, no
new logic in the feed store.

## 8. Codemod residue makes the code lie about its structure — FIX

**Status:** DONE, VERIFIED — 20 no-op parenthesized import strings removed from `kory/manager.ts` (only file in the repo with them); 17 dead `kory/skill-eval-*` shims deleted; `.tmp-master-lockfix/` (1.0 GB) removed. Backend typecheck passes.

- 20 no-op statements like `('../services/session-fork-coordinator');` at the
  top of `kory/manager.ts` — an automated refactor (commit `0e125c91c`) turned
  real imports into parenthesized string literals. They look like imports and
  do nothing.
- 18 `kory/skill-eval-*.ts` re-export shims.
- 1 GB `.tmp-master-lockfix` copy of the repo inside the repo (gitignored),
  plus stray files at the repo root.

**Target:** delete the no-op lines, delete the shims (with #4), remove the
stale tmp copy.

## Order of attack

1. Kill the 171-file cycle: ports interface for the turn lane + import-boundary
   check (#1).
2. Finish B4: manager consumes `ProviderLifecycle` instead of provider names
   (#3).
3. Move `eval/` out of `backend/src` (#4).

These three shrink the surface that #2, #5 and #8 feed on.

## What's strong (keep)

- Transcript-integrity contract: one reducer, message identity from the first
  event, session id required.
- ADRs are real decisions (session store optimistic locking, process
  supervisor backoff, ordered event delivery, authoritative run aggregate).
- Capability-adapter pattern for dedicated providers.


---

# Second pass — CLI providers and desktop providers

Scope: `backend/src/providers/` (409 files, 135k lines, 185 non-test modules).
Provider kinds in `provider-taxonomy.ts`: API providers, `CLI_HARNESS_PROVIDERS`
(claude, codex, codebuddy, grok, antigravity, cursor, devin, freebuff, omnirush,
opencode, qoder, hermes + 24 ACP-registry CLIs), `MANAGED_CLI_PROVIDERS`
(codex-auth, workbuddy-desktop, deepai-code), local runtimes,
capability providers.

## 9. Provider metadata is smeared across ~20 tables and switches, not owned by the adapter — FIX

**Status:** PARTIAL — orphan/dead provider modules removed (#13); descriptor-owned metadata consolidation not started.

Adding one desktop provider (e.g. `workbuddy-desktop`) is a 25-file edit across
19 modules: `cli-compatibility.ts` (14 mentions), `cli-detection.ts` (9),
`provider-verification.ts` (7), `cli-environment.ts` (7), `cli-bridges.ts` (7),
`provider-taxonomy.ts` (6), `provider-factory.ts` (6), `billing/cli-usage.ts`
(5), `provider-harness.ts` (4), shared `ProviderManifest.ts` and
`provider-support.ts` (3 each), `provider-display.ts`, `provider-diagnostics.ts`,
`catalog-refresh.ts`, `auth-utils.ts`, `RoutingServiceEnhanced.ts`,
`kory/manager.ts`.

Parallel tables keyed by `ProviderName` (27 `Record<ProviderName>` /
`Set<ProviderName>` declarations in backend + shared):

- `shared/src/providers/ProviderManifest.ts` — 977 lines
- `shared/src/provider-support.ts` — 508 lines (tier, capabilities, evidence)
- `backend/src/providers/provider-display.ts` — 807 lines (label, icon, deployment, description, install command, manager hint)
- `provider-taxonomy.ts` — 278 lines of Set membership
- `cli-compatibility.ts` — 693 lines of offline evidence
- `cli-detection.ts` — 782 lines of detection/auth switches
- `cli-environment.ts`, `provider-harness.ts`, `provider-verification.ts` (1,250), `catalog-refresh.ts`, `provider-diagnostics.ts`, `auth-utils.ts`, `billing/cli-usage.ts`

AGENTS.md itself says CLI config mistakes are silent — the same is true for
forgetting one of these tables.

**Target:** one provider descriptor per provider (id, label, kind, binary/app
locator, auth mode, deployment, support tier, catalog source, bridge
capability, lifecycle defaults, evidence) declared by the adapter. Generic code
reads the descriptor; provider-specific branches live only inside the adapter.

## 10. Two adapter classes; the generic one shows the right shape — FIX

**Status:** OPEN — no adapter convergence performed.

- **ACP family (good):** 24 providers from one `BuiltinAcpCliProvider`
  (`acp/builtin-cli-provider.ts` 736) + a spec table, over shared transport
  (`acp/client.ts` 397, `acp/turn.ts` 262, `acp/protocol.ts` 359) — spawn,
  permission decisions, `session/new`, config options, probes all shared. Adding
  an ACP CLI is a spec entry. `devin-acp.ts` and `opencode-cli.ts` reuse it.
- **Bespoke family:** each implements `Provider` directly with its own spawn,
  JSONL parse, env, temp dirs, sandbox wrapping, MCP config writing, catalog
  parsing, model probing: `freebuff-cli.ts` 3,222, `omnirush-cli.ts` 2,959,
  `antigravity.ts` 2,734, `claude-code.ts` 1,696, `codex-cli.ts` 1,544,
  `codebuddy.ts` 1,294, `grok-build.ts` 1,187, `opencode-cli.ts` 1,115,
  `devin.ts` 1,038, `cursor.ts` 794, `qoder-cli.ts` 698, `hermes-cli.ts` 597,
  plus `codex-auth.ts` 470 / `codex-app-server.ts` 437.
- Protocol code is re-implemented: `workbuddy-desktop-acp.ts` (507) declares its
  own `AcpInitializeResult` / `AcpConfigOption` / `AcpSessionUpdate` types
  instead of reusing `acp/protocol.ts`; `codex-app-server.ts` (437) is a third
  JSON-RPC client; `workbuddy-desktop-acp` speaks its own HTTP dialect.

**Target:** one shape for every harness: transport + turn pump + provider spec.
Port bespoke adapters onto it as they are touched; delete duplicate protocol
types first.

## 11. `ProviderLifecycle` is a declarative contract with no consumers — FIX

**Status:** PARTIAL — dead provider modules removed; 20 adapters still declare no lifecycle and manager/registry still branch on provider names.

- Only 3 adapters declare `lifecycle`: `claude-code.ts`, `codex-cli.ts`,
  `opencode-cli.ts`. The other ~20 CLI/desktop harnesses declare nothing and
  fall back to the conservative default.
- `lifecycleCapabilities()` has zero call sites outside `providers/`
  (`provider-status.ts`, `types.ts` only). `docs/architecture/provider-lifecycle.md`
  says "the manager does not read these capabilities yet".
- Meanwhile the rest of the backend branches on provider names: 33 non-test
  name comparisons outside `providers/` — `billing/cost-summary.ts` (7),
  `billing/cli-usage.ts` (5), `routes/v1/providers.ts` (4),
  `routes/v1/mcp-bridge.ts` (4), `devices/provider-bundle.ts` (4),
  `CompactionService.ts` (2), `kory/prompts/index.ts` (2), `kory/manager.ts`
  (2), plus `security.ts`, `pricing.ts`, `billing/cost-awareness.ts`.

**Target:** finish B4 — the manager and registry consume capabilities (interrupt,
resume, rollback, fork, terminal status quality, bridge support, billing kind,
prompt family, compaction safety), not names. If it is not going to be consumed,
delete the interface; a half-declared contract documents intent the code does
not honor.

## 12. Desktop providers: three independent app integrations, three process models, no shared "installed app" abstraction — FIX

**Status:** OPEN — no `desktop-app` adapter kind or shared app locator introduced.

- `workbuddy-desktop`: `workbuddy-desktop.ts` 1,341 + `workbuddy-desktop-runtime.ts`
  865 + `workbuddy-desktop-acp.ts` 507 + `workbuddy-daemon.ts` 1,001 — long-lived
  sidecar, ACP over HTTP SSE, idle reaping, own MCP config injection, own app
  locator. (`workbuddy-edge-sync.ts` 925 + `workbuddy-local-rpc.ts` 530 are dead —
  see #13.)
- `deepai-code`: 742 + `deepai-code-runtime.ts` 267 — locates app/shim, one-shot
  `deepai chat -p --output-format stream-json`, parses the app cache catalog.
- `codex-auth` 470 + `codex-app-server.ts` 437 — managed `codex app-server`
  JSON-RPC.
- All three are `MANAGED_CLI_PROVIDERS` ("local" deployment, verified by an
  `…:installed:` auth prefix) but are wired through the `cli-*` modules
  (`cli-detection`, `cli-environment`, `cli-bridges`, `cli-compatibility`) as if
  they were binaries on PATH.
- `provider-harness.ts` keeps a hard-coded name set of providers with no Kory
  tool bridge (`qoder`, `hermes`, `deepai-code`, `capy`);
  `devices/provider-bundle.ts` special-cases `antigravity` in 4 places;
  `CompactionService.ts` special-cases `freebuff` in 2.

**Target:** a `desktop-app` adapter kind with one shared locator contract
(find install → paths → catalog → env → spawn model), per-app code limited to
what is actually app-specific. Desktop names then disappear from the `cli-*`
tables.

## 13. Dead and legacy provider code — FIX

**Status:** DONE, VERIFIED — deleted `providers/{workbuddy-edge-sync,workbuddy-local-rpc,smart-router,discovery-service,openai-types,provider-credential-guard,account-selection,jules,jules-runner,jules-client,jules-session-store}.ts` and `providers/plugin/*`, plus their dedicated tests (image-input-contract test updated). Corrections from the audit: `freebuff.ts` is live (`codebuff.ts` dynamically imports five helpers from it) and `providers/omnirush-plugin-runtime.ts` is path-referenced by `omnirush-plugin-bundle.ts` and the build script, so both were kept. Backend typecheck and image-input tests pass.

Orphan modules in `providers/` with no non-test importer anywhere in the repo
(verified by scanning all imports):

| Lines | Module |
|------:|--------|
| 925 | `workbuddy-edge-sync.ts` (imported only by the orphan below) |
| 531 | `workbuddy-local-rpc.ts` |
| 501 | `smart-router.ts` |
| 465 | `plugin/sdk-generator.ts` |
| 380 | `jules-runner.ts` → 238 `jules-client.ts`, 71 `jules-session-store.ts`, 33 `jules.ts` |
| 370 | `discovery-service.ts` |
| 203 | `omnirush-plugin-runtime.ts` |
| 66 | `openai-types.ts` |
| 46 | `provider-credential-guard.ts` |
| 18 | `account-selection.ts` |

Plus `freebuff.ts` (1,792 lines) — the legacy SDK adapter whose own header says
the registry does not instantiate it; it stays alive only because
`codebuff-base-agent.ts` imports `KORY_CUSTOM_TOOL_NAMES` from it. Tests for the
dead modules keep them green, so they do not show up as broken.

**Target:** move `KORY_CUSTOM_TOOL_NAMES` to its own module, then delete
`freebuff.ts`; delete the orphan set and their tests. ~4.9k lines of provider
code nothing runs.

## 14. Where the provider layer is already right (keep)

- ACP built-in provider: 24 CLIs, one adapter, one spec table.
- `cli-compatibility.ts` is type-only offline evidence — reading it never
  discovers or starts a CLI.
- `provider-factory.ts` uses a name → factory map instead of a central switch
  (adding a provider is one entry there, unlike the other tables in #9).
- Capability providers (`providers/capabilities/` + `poll.ts`): per-call config,
  no module state, honest capability sets.
- `provider-diagnostics.ts` bounded/safe error messages, `terminate-child.ts`
  escalation, `bounded-provider-stream.ts`.


---

# Third pass — old code, dead UI, unused icons, repo litter

Method: import-graph reachability (non-test files, resolved relative and `$lib`
specifiers) from `frontend/src/routes/**` + hooks for the frontend, and from
`backend/src/server.ts` + `packaged-entry.ts` for the backend, then checked each
hit against tests and scripts so "test-only" and "script-only" are called out
separately from "nothing at all".

## 15. Dead frontend UI — 27 files, ~2,900 lines unreachable from the app — FIX

**Status:** DONE, VERIFIED — removed all 27 dead UI files and their dedicated tests (plus the dead `lib/constants` dir); trimmed the two dead-component tests from `websocket-review-confirmation.test.ts`. Full frontend vitest suite passes (305 files, 2,542 tests) and svelte-check reports 0 errors.

None of these are imported by any reachable file (some are imported only by
their own test, which is why CI stays green):

| Lines | File |
|------:|------|
| 344 | `components/DeviceChatView.svelte` (test-only) |
| 316 | `utils/cost-overview.ts` |
| 315 | `components/CostPopover.svelte` (the live popover is `sidebar/cost-popover.svelte.ts`) |
| 208 | `components/AgentMessages.svelte` (test-only) |
| 189 | `components/icons/FileIcon.svelte` |
| 141 | `components/ToolOutputPanel.svelte` (test-only) |
| 134 | `utils/desktop-notifications.ts` |
| 125 | `utils/file-drop.ts` |
| 113 | `components/settings/ProjectColorPicker.svelte` |
| 112 | `stores/response-style.svelte.ts` |
| 110 | `components/ChangesSummary.svelte` (test-only) |
| 93 | `utils/log.ts` |
| 90 | `stores/agent-messages.svelte.ts` |
| 80 | `constants/prompts.ts` |
| 80 | `components/FolderToggleIcon.svelte` (test-only) |
| 58 | `stores/ws-handler-registry.ts` |
| 49 | `components/ExpandableFeedSection.svelte` |
| 48 | `components/Drawer.svelte` |
| 46 | `components/CommandResult.svelte` |
| 43 | `components/ActivitySummaryRow.svelte` |
| 41 | `stores/ws-handlers/session-handlers.ts` |
| 39 | `utils/clipboard-shortcuts.ts` |
| 35 | `components/ErrorDisplay.svelte` |
| 34 | `utils/captured-click.ts` |
| 31 | `utils/advanced-settings.ts` (test-only) |
| 28 | `components/icons/CriticIcon.svelte` |
| 9 | `components/UpdateBanner.svelte` |

Also 15 `__fixtures__` harness components used only by tests (fine to keep, but
they are test assets living in the component tree).

Note the `ws-handler-registry.ts` + `ws-handlers/session-handlers.ts` pair: an
abandoned WS handler registry pattern; the live handler is inline in
`stores/websocket.svelte.ts`.

## 16. Dead backend subsystems — 135 modules, ~29.6k lines unreachable from the server — FIX

**Status:** DONE, VERIFIED — after re-running reachability, deleted ~120 unreachable backend modules and their dedicated tests (legacy auth stack, middleware, apikeys, dead kory helpers, replay/*, dead runtime/state/server/store modules, crypto migration + unused cloud KMS providers, macOS document inspector, notes-sync, permission-matrix, RASP, CSP, metrics registry, remote-operation-ledger, shell-manager, auto-test). Kept script/test tooling: eval/, api-contract/ (+ validation/api-responses), fake-oauth-mcp, kory/skill-v1-audit|quality, providers/replay. Note: `runtime/startup-launch-marker.ts` was restored and re-imported by `server.ts` in concurrent work after this pass and is live again.

`server.ts` / `packaged-entry.ts` reachability, grouped (lines, modules):

| Lines | Modules | Group |
|------:|--------:|-------|
| 8,835 | 22 | `eval/skills/*` — script-only (ties to #4) |
| 5,248 | 19 | dead providers: `providers/plugin/*` (1,280), `jules-*` (722), `smart-router` (501), `workbuddy-edge-sync` + `workbuddy-local-rpc` (1,456), `discovery-service` (370), `omnirush-plugin-runtime` (203), `providers/replay/*`, `openai-types`, `account-selection`, `provider-credential-guard` |
| 3,071 | 17 | legacy user-auth + security middleware: `auth.ts`, `auth/auth.ts`, `auth/routes.ts`, `auth/session-store.ts`, `auth/token-service.ts`, `auth/middleware.ts`, `auth/key-validator.ts`, `auth/elysia-auth-guard.ts`, `auth/host-join.ts`, `auth/types.ts`, `auth/index.ts`, `middleware/auth.ts`, `middleware/index.ts`, `middleware/metrics.ts`, `middleware/security-headers.ts`, `security/csp.ts`, `security/index.ts`. The live app uses `auth/local-auth.ts`, `local-route-auth.ts`, `request-peer.ts`, `host-guard.ts`; `middleware/auth.ts` imports the whole legacy stack and nothing imports `middleware/auth.ts`. |
| 2,590 | 13 | dead kory helpers: `skill-v1-audit` / `skill-v1-quality` (script-only), `workflow-evals` (389), `skill-priority` (328), `skill-pruning-planner` (327), `browser-verification` (261), `task-manager` (230), `clarification-gate`, `conversation-history`, `shadow-logger`, `kory/skill-eval-*` shims |
| 2,524 | 16 | misc runtime/state/tools/services: `context/smart-context` (373), `testing/auto-test` (389), `stores/persistent-session` (185), `notes/notes-sync` (181), `services/remote-operation-ledger` (170), `tools/shell-manager` (165), `runtime/compute-scheduler` (192), `runtime/plugin-loader` (151), `runtime/config-manager` (81), `state/abort-controllers` (148), `state/active-workers` (137), `computer-use/macos-qualification` (117), `server/socket-server` (98), `server/handlers/health` (79), `server/http-helpers` (50), `runtime/startup-launch-marker` (8) |
| 1,651 | 6 | `replay/*` engine (`buffer`, `player`, `types`, `transcript`, `event-store`, `exporter`, `index`) — no production or script importer |
| 1,322 | 6 | `crypto/providers/*` (gcp-kms 331, azure-kv 262, cloudflare 227, age 219, index 19) + `crypto/migration` 264. `crypto/index.ts` itself notes the provider implementations exist but are not wired. |
| 1,082 | 8 | `api-contract/*` — script-only (used by `scripts/generate-api-contract.ts`; keep as tooling) |
| 1,060 | 2 | `kory/native-macos-document-inspector/` (`qualification.ts` 629, `evidence.ts` 431, plus 3 Swift sources) |
| 853 | 2 | `security/rasp.ts` (497), `security/permission-matrix.ts` (356 — imported only by 4 tool tests) |
| 488 | 1 | `mcp/testing/fake-oauth-mcp.ts` — script-only |
| 467 | 3 | legacy API key system: `apikeys/service`, `apikeys/middleware`, `apikeys/index` |
| 390 | 3 | `metrics/index` (355), `memory/index` (23), `config/types` (12) |
| 68 | 1 | `validation/api-responses.ts` (imported only by dead `api-contract/manifest.ts`) |

59 of the 135 have no importer anywhere in the package at all; the rest are
reached only by scripts or tests. Excluding the script-only tooling (eval,
api-contract, fake-oauth-mcp, skill-v1-audit/quality), roughly 19k lines of
backend source are unreachable from anything that runs.

## 17. Old icons and assets — FIX

**Status:** DONE, VERIFIED — removed 728 unused lobehub icons (106 kept: built-in provider names, `providerSlugMap` slugs/values, and explicit `provider-display.ts` icon paths; `-text`/`-brand` variants only if referenced) and regenerated `provider-icon-assets.ts` from disk (173 existing entries). Deleted unused `frontend/src/lib/assets/favicon.svg` and `frontend/static/logo-512.png`. Correction: `static/provider-icons/letta.svg` is referenced by `provider-display.ts` and was kept. ProviderIcon + manifest tests (53) pass; svelte-check 0 errors.

- `frontend/static/provider-icons/lobehub/`: 834 files, 4.8 MB. 623 of them
  (1.65 MB, 231 slugs) can never be selected by any built-in provider or
  `providerSlugMap` entry — slugs like `adobe`, `figma`, `dify`, `comfyui`,
  `langchain`, `gemini`, `deepl`, `cherrystudio`. They only resolve if a user
  happens to name a custom provider exactly that.
- `frontend/static/provider-icons/letta.svg` — not referenced by `ProviderIcon.svelte`
  or `provider-icon-assets.ts` (the generated path set).
- `frontend/static/logo-512.png` — not referenced by `app.html`, `AppShell.svelte`
  or any config; only present because the whole static dir is copied into the bundle.
- `frontend/src/lib/assets/favicon.svg` — not referenced anywhere (favicons come
  from `static/favicon.ico`, `logo-favicon.png`, `logo-64.png`, `logo-192.png`).

## 18. Repo and disk litter — FIX

**Status:** DONE, VERIFIED (clean at deletion time; note litter regenerates) — removed the 25 `.*.bun-build` files, `.tmp-master-lockfix/` (1.0 GB), untracked files under `outputs/` (kept tracked `t3code-teardown.md`), stray root files, `backend/.koryphaios/`, `backend/test-tmp/`, `*-out.log`, `.kory-eval/`, `test-results/`, and stale build outputs. Later independent verification found new `.bun-build` bundles, `outputs/` logs and `frontend/build` had reappeared from concurrent builds/tests in the working tree; the stale bundles were removed again.

All gitignored / untracked, sitting in the working tree:

- 23 `.*.bun-build` temp bundles at the repo root — 1.3 GB.
- `.tmp-master-lockfix/` — 1.0 GB stale full copy of the repo inside the repo.
- `outputs/` — 466 MB, 393 files (blind-review batch logs, ingest batches, skill
  campaign logs); only `outputs/t3code-teardown.md` is tracked.
- `.eslint-report.json` 2.5 MB + `.eslint-report.err`, `.nx-nc-debug.mjs`,
  `.nx-runtime-check.mjs`, `run.log`, `snaps.txt`, `power.txt`, `script.txt`,
  `flash-fast-badge.png`, `freebuff-card-hours.png`, `freebuff-picker-e2e.png`.
- `error-debugging-config.json`, `ollama-v1.json`, `daemon-app-server-entry.js`
  (6 KB), `daemon-app-server-main.js` (196 KB) at root — no source references
  (the `daemon-app-server-*.js` names are leftovers of a build output).
- `backend/.koryphaios/` 354 MB, `backend/test-tmp/`, `backend/typecheck-out.log`,
  `frontend/check-out.log`, `frontend/verify-out.log`, `frontend/vitest-out.log`,
  `.kory-eval/`, `test-results/`.

Keep: `compat-hash.json` and `koryphaios.json` (referenced by launch/build
scripts), `config/app.config.json`, `openapi.json` (tracked, generated by
`api:generate`).

Separately: the app data dir `~/.koryphaios` is 42 GB on this machine — not repo
litter, but worth a retention policy for session/context archives.


---

# Fourth pass — speed and optimization

Measured on this machine (macOS arm64, Bun 1.3.14) where noted; otherwise
read from the code. The repo already has a stress harness and a prior report
(`docs/performance-stress-2026-10-21.md`, `scripts/benchmark-harness.ts`), so
these are things it does not cover.

## 19. Every prompt compile re-scans every skill from disk — 45–85 ms synchronous, per role, per turn — FIX

**Status:** DONE, VERIFIED (after two independent review rounds) — `listSkills()` caches parsed `SkillRevision[]` per root behind a metadata fingerprint of every file `scan()` can read. The fingerprint now reuses the exact document-extension contract (`SKILL_DOCUMENT_EXTENSION_PATTERN`: 1–17 lowercase letters/digits/underscores/hyphens) that `normalizeSkillDocumentSpec` validates, and resolves the native document name from the sidecar instead of enumerating unrelated trees in the skill directory, so external edits to `DRAFT.md`, `DRAFT.txt`, `my-fmt` or 17-character custom extensions all invalidate the cache. Callers get `structuredClone`d revisions so in-memory mutations cannot poison the cache. Skills tests 82/82 pass (including external-edit and mutation-isolation regressions). Measured with 187 installed skills: cold 83.5 ms, warm ~10–12 ms (the clone is the main remaining cost and is required for isolation).

- `listSkills(projectRoot)` (`kory/skills.ts:3035`) walks the personal and
  project skill directories with `readdirSync`/`readFileSync`, parses frontmatter,
  validates and hashes every SKILL.md. No cache.
- Measured here with the 187 installed skills (3.0 MB): `listSkills()` = **45 ms
  average** (79 ms first call); `resolveSkills()` = **54–85 ms** per call.
- `resolveSkills()` calls `listSkills()` unless `skillRevisions` is passed —
  and `skillRevisions` is never passed in production (only one eval fixture).
- `compilePrompt()` calls `resolveSkills()` (`kory/prompts/index.ts:941`) and is
  called for the manager (`ManagerTurnService.ts:3373`), every worker
  (`manager.ts:4298`), and every critic (`CriticService.ts:745, 1411`).
  `ManagerRoutingService.ts:237` calls it again for routing.
- A manager + worker + critic turn therefore burns roughly **150–300 ms of
  event-loop time** re-reading unchanged files, before any model call. This is
  more than the 23.8 ms history p95 in the benchmark report.

**Target:** cache the scanned `SkillRevision[]` keyed by root and a cheap
directory fingerprint (or memoize per turn and pass `skillRevisions` through
`compilePrompt`), invalidated by the skill write paths
(`saveSkillDraft`, `activateSkill`, `reinstallBundledSkill`, seeder). The
seed marker in `seedDefaultSkills` already shows the pattern.

## 20. SQLite runs WAL with `synchronous = FULL`, one transaction per WebSocket event — FIX

**Status:** DONE, VERIFIED — `PRAGMA synchronous = NORMAL` added to `openDatabaseAt` with rationale (WAL pairing; NORMAL replaces per-event fsync). New `db/pragmas.test.ts` asserts WAL + synchronous=1 + foreign_keys=ON and passes.

- `db/index.ts` sets `journal_mode = WAL`, `foreign_keys = ON`,
  `busy_timeout = 15000` — and never sets `synchronous`. Bun's SQLite default is
  `PRAGMA synchronous = 2` (FULL), verified here. In WAL mode that means an
  fsync on every commit.
- `OrderedEventLog.append()` runs one `BEGIN IMMEDIATE … COMMIT` per event
  (`ws/ordered-event-log.ts:217`), and `ws-manager.broadcast()` persists every
  event before delivery (`ws/ws-manager.ts:810`). `StreamCoalescer` batches
  stream deltas to one flush per 16 ms per (session, type, agent) — so a turn
  with manager + 3 workers streaming is up to ~240 commits/s, each fsynced.
- Non-stream events (tool calls, status, run.state) are one transaction each.

**Target:** `PRAGMA synchronous = NORMAL` for the WAL connection (standard
pairing: crash-safe, only the last transactions at risk on power loss — decide
explicitly), and/or batch appends into one transaction per microtask/frame
instead of one per event.

## 21. Omnirush polls its whole telemetry file synchronously every 20 ms — FIX

**Status:** DONE, VERIFIED — added `createTelemetryTailReader` (stat + open + read only appended bytes from a byte offset, reset on truncation) and used it in both Omnirush telemetry paths. Backend typecheck passes; the telemetry streaming test in `omnirush-cli.test.ts` passes (two other tests in that file fail only under the command sandbox because they create a temp `.git`).

- `providers/omnirush-cli.ts:1504` and `:1939` start
  `setInterval(readTelemetryContained, 20)` for the life of a turn.
- `readTelemetry` does `readFileSync(telemetryPath, 'utf8')` — the **entire**
  file — then slices from an offset. Cost is O(file size) × 50/s per active
  Omnirush turn, on the single event-loop thread, and grows as the turn grows.

**Target:** `fs.watch`/`stat` + read only the new bytes, or a 250 ms interval
with incremental `open`+`read` from the last offset. Nothing needs 50 Hz here.

## 22. Frontend first paint ships 777 KB of preloaded JS — FIX

**Status:** DONE, VERIFIED (audit + one fix) — audited the build: marked/KaTeX/mermaid/highlight.js/Chart.js/ProseMirror/xterm/CodeMirror are all already in lazy chunks, not in the preload graph; removed DOMPurify (27 KB) from the preload graph by dynamically importing it in `+layout.svelte` (copy handler falls back to plain text until it lands). `demo-api` (30 KB) is still eager via `api.svelte.ts`; font-weight pruning is left as a build-policy decision. svelte-check passes.

From the current `frontend/build/client`:

- `index.html` preloads 17 JS chunks = **777,600 bytes** uncompressed
  (largest: 268 KB, 140 KB lucide, 116 KB, 57 KB, 57 KB node 0, 31 KB, 27 KB …).
- Whole client build: **160 JS chunks, 8.7 MB**; 638 KB CSS; 569 woff2 files
  (7.7 MB) — fonts are lazy at runtime (good) but all weights of 23 families
  are still emitted into the bundle.
- Largest lazy chunks: 1.93 MB (marked + ProseMirror), 1.09 MB (KaTeX + xterm),
  663 KB (mermaid), 435 KB (marked), 430 KB (highlight.js + KaTeX + marked),
  332 KB (xterm), 268 KB (Chart.js).

**Target:** audit what the root layout eagerly imports (AppShell, stores,
renderers) so the landing screen preloads only what it renders; confirm
KaTeX/mermaid/highlight.js/Chart.js/ProseMirror/xterm are all behind dynamic
imports; consider dropping unused font weights from the build.

## 23. Sync whole-file reads in CLI chat import — FIX

**Status:** DONE, VERIFIED — already isolated: `discoverCliChatsIsolated`/`importCliChatsIsolated` spawn `services/cli-chat-import-scan-child.ts` in a child process (180 s timeout) via `cli-chat-discovery-runner.ts`, so the sync whole-file reads do not run on the API event loop. No code change required.

`services/cli-chat-porting.ts` has 62 synchronous fs calls, including
`JSON.parse(readFileSync(transcriptPath, 'utf8'))` on whole CLI transcripts
(`:4234`) and whole-file reads at `:548`, `:1393`, `:2377`. Importing a large
CLI session (tens of MB of JSONL) blocks the event loop for the whole parse.

**Target:** read/chunk asynchronously (or run the import scan in the existing
child-process runner) and parse line-by-line.

## 24. Runtime data growth with no retention — FIX

**Status:** DONE, VERIFIED — runtime retention (`runtime/data-retention.ts`) now also reports per-directory managed data sizes (`managedRuntimeDataUsage`, async yielding walk, 60 s cache), exposed at `GET /api/spend-caps/storage` and `POST /api/spend-caps/storage/prune`, and surfaced in Settings → Safety limits (sizes, refresh, prune) via `experimental.svelte.ts`. Tests: data-retention usage/prune tests pass; backend typecheck and frontend svelte-check (0 errors) pass.

`~/.koryphaios` is **42 GB** on this machine: `devin-home` 6.9 GB,
`chat-repositories` 6.6 GB, `antigravity-home` 749 MB, `speech-asr-runtime`
355 MB, `codebuddy-home` 290 MB, `freebuff-runs` 117 MB, `codex-home` 84 MB,
`omnirush-home` 82 MB, plus smaller homes. Workspaces and checkpoints have
`prune()`; the managed CLI homes and `chat-repositories` do not.

**Target:** retention/size policy for managed CLI homes and chat repositories
(prune on startup or on a lane), and surface their size in settings.

## What is already fast (keep)

- `StreamCoalescer` (16 ms fixed micro-batch, never resets), delta merging per
  client, and the ordered event log's prepared statements + indexes
  (`idx_ordered_events_session`, `idx_ordered_events_dispatched`).
- Streaming render fast path (`streaming-segments.ts` + `FeedEntry.svelte`) and
  the benchmark harness with latency/memory budgets (`scripts/benchmark-harness.ts`,
  `docs/performance-stress-2026-10-21.md`).
- Lazy font loading (`frontend/src/lib/fonts.ts`), notes revision cache with
  SQLite triggers, `discardTree`, loop-lag monitor, lane-based background work.
- No `structuredClone`/deep-clone churn in hot frontend stores (4 sites total,
  none per delta).


---

# Fifth pass — bugs

Found by reading the hot paths and simulating the SQL / buffer logic in
isolation. Each item says how it was confirmed.

## 25. "Load older messages" jumps to the oldest page and skips the middle — FIX

**Status:** DONE, VERIFIED (after independent review remediation) — the cursor page now keeps every row on a short final page (`hasMore ? slice(len - limit) : all`); the previous arithmetic dropped the oldest 20 rows of a 30-row final page when page size was 40. Added a 70-message / 40-per-page regression that walks to the first message; `message-store.test.ts` 18/18 pass.

`MessageStore.getDisplayProjectionPage` (`stores/message-store.ts:918`) asks
`getActiveLineageIds(..., 'oldest', undefined, beforeMessageId)`. The CTE starts
at the active message with `depth = 0` (newest) and walks parents upward
(`depth` grows older). The `before` filter keeps `depth > depth(cursor)`, and
`ORDER BY depth DESC LIMIT limit + 1` then returns the **oldest** rows of the
whole older range, not the rows just before the cursor.

- Repro (simulated the exact CTE in bun:sqlite): 500-message lineage, initial
  page of 50 → `m499..m450`. "Load older" with `before = m450` → returns
  `m0..m120` (the 121 oldest), not `m449..m329`.
- The backend test (`message-store.test.ts:984`) uses only 5 messages, where
  the single remaining page happens to be all of them, so it passes.
- Consequence: the frontend prepends the oldest 120 messages next to the newest
  50; `oldestMessageId` becomes the global oldest; `hasMore` is still true; the
  next request returns `[]` and sets `hasMore = false`. The middle of the chat
  (depth 121..378 in the example) is unreachable. Any chat with more than
  170 messages (50 + 120) triggers it.
- Also: if `beforeMessageId` is not in the active lineage (variant switch,
  stale cursor), `COALESCE(..., MAX)` makes `depth > MAX` match nothing and the
  page is empty, silently ending paging.

**Target:** for `before`, order `depth ASC` (closest older first), take
`limit + 1`, check `hasMore` from that, reverse the page for display, and set
`oldestMessageId` from the deepest row of the page. Add a >2-page test.

## 26. Context and compaction reads drop the newest messages past 1,000 (same root cause) — FIX

**Status:** DONE, VERIFIED — same ordering fix makes `getContextMessages`/`getAll` return the newest `limit` messages chronologically (and the anchored-boundary query orders smallest depths first). New test asserts 200-message lineage returns the newest 30 for context and newest 25 for `getAll`; `message-store.test.ts` passes.

`getAllSync` / `getContextMessages` also call `getActiveLineageIds(...,
'oldest')`. With a lineage longer than the limit, they return the **oldest**
`limit` messages and omit the newest:

- Verified with the same simulation: a 1,500-message lineage, limit 1,000 →
  returns `m0..m999`; the newest message `m1499` is absent.
- Callers: `getContextMessages(sessionId, 1000)` at `kory/manager.ts:4579`,
  `:4685`, `:5557` and `CompactionService.ts:357` (compaction transcript),
  plus `getAll(sessionId)` default 1000 at `manager.ts:2058` (latest-model
  lookup) and `:3100`.
- Effect: on a chat with >1,000 messages in one context revision, the model
  context and the compaction source omit the most recent turns; `getAll` for
  the last-used model picks a model from the oldest 1,000 messages.

**Target:** `'newest'` + reverse (or no limit) for context reads; the same
paging helper fix likely covers both. Add a >1,000-message test.

## 27. File-edit tools corrupt replacements containing `$` patterns — FIX

**Status:** DONE, VERIFIED — function replacers at `tools/files.ts` (single edit, batch non-replace_all, multi-edit), `tools/external-memory.ts`, plus same-class fixes in `notes-service.ts` wikilink rename and `cli-launch-command.ts`/`unified-memory.ts` HOME/sessionId replacement. Added EditFileTool test covering `${x}`, `$&`, `$'`, `` $` ``, `$$`, `$1`; `files.test.ts` 31/31 pass.

`content.replace(old_str, new_str)` treats `$&`, `` $` ``, `$'`, `$$`, `$1…$99`
in the replacement string as substitution patterns. Confirmed in bun:
`'foo'.replace('foo', 'a$&b')` → `'afoob'` (not `'a$&b'`).

Sites:

- `tools/files.ts:349` — single edit (`edit_file`): `content.replace(old_str, new_str)`.
- `tools/files.ts:490` — batch edit, non-`replace_all` branch
  (`working.replace(e.old_str, e.new_str)`).
- `tools/files.ts:1499` — multi-edit loop.
- `tools/external-memory.ts:1096` — document edit.

`replace_all` uses `split(old_str).join(new_str)` and is unaffected, so
`replace_all: true` and `false` produce different bytes for the same edit.
Editing code that inserts `$&` (JS/Perl/shell snippets, regex replacements)
silently rewrites it to the matched old text.

**Target:** use a function replacer (`content.replace(old_str, () => new_str)`)
or split/join in all four sites, and add a test whose `new_str` contains `$&`
and `$1`.

## 28. Event reorder buffer deadlocks after an overflow — FIX

**Status:** DONE, VERIFIED — `OrderedEventBuffer.ingest` accepts the gap-filling event even at capacity (capacity only bounds events behind a gap), and the ingress treats `overflow` as a gap that requests replay. Added capacity-4 overflow-recovery tests and a 4,096-pending ingress overflow test; ordered-event-buffer + ordered-session-events tests 17/17 pass.

`OrderedEventBuffer.ingest` (`frontend/src/lib/utils/ordered-event-buffer.ts`)
checks `if (this.pending.size >= this.capacity) return { kind: 'overflow' }`
**before** inserting the incoming event. When the buffer is full while waiting
for a missing sequence, the event that fills the gap is itself dropped, and
from then on every event overflows because the pending map never drains —
verified with a capacity-4 run: after `2,3,4,5` fill the buffer, `6` becomes
`overflow`, then `1` (the gap) also returns `overflow` with `lastApplied` still
0 and every later event continues to overflow.

`OrderedSessionEventIngress.ingestWithReplayRequest` also does not request a
replay for `kind === 'overflow'`, and `replayRequestedForGap` stays set while
the buffer is waiting, so a stuck session only recovers on reconnect. Needs
4,096 out-of-order pending events to trigger, so it is an edge case, not a
daily one.

**Target:** check capacity after accepting the gap-filling event (or evict the
newest pending), and treat `overflow` as a gap that asks for replay again.

## 29. `windowsFromDailyUsage` over-counts the day and hour windows — FIX

**Status:** DONE, VERIFIED — `windowsFromDailyUsage` now derives UTC-day-aligned windows ending today (day = today, week = 7 days, month = 30 days; hour = today's bucket, the finest live granularity). Exported and tested in `cli-usage.test.ts` (day/week/month token sums); 22/22 pass.

`billing/cli-usage.ts:365` derives `windows` from the live Codex snapshot's
daily buckets:

```ts
const cutoff = new Date(now - ms).toISOString().slice(0, 10);
const inRange = dailyUsage.filter((entry) => entry.date >= cutoff && entry.date <= today);
```

- `day` (ms = 24h): `cutoff` is **yesterday's** date, and the filter is
  inclusive, so the "day" window sums yesterday + today (up to 48h).
- `hour`: `cutoff` collapses to today's date, so the "hour" window shows the
  whole day.

Used only when `activityIsLive` (Codex app-server), where day-granular data is
all there is; the windows should be derived from day boundaries, not a rolling
`now - ms` date. `day` = today's bucket, `week` = last 7 buckets, etc.

## 30. Minor: a throwing observer disables itself permanently — FIX

**Status:** DONE, VERIFIED — `collectProviderEvents` uses a local observer variable and no longer mutates `options.onEvent`. Added regression test asserting the caller's options object keeps its hook; provider-retry tests 11/11 pass.

`collectProviderEvents` (`providers/provider-retry.ts:246`) catches an
`options.onEvent` throw and then sets `options.onEvent = undefined` — mutating
the caller's options object and silently dropping all later events for every
remaining attempt, not just the failing callback. Harmless in practice, but
the comment says the hook is observational only; a `disabled` local flag or
`try/catch` around each call is what it means.


## Independent verification (subagent)

A Codex subagent independently re-ran typechecks, the full frontend suite, the targeted backend tests, guard tests, and code-level probes against this file. Verdict at the time: 16 VERIFIED, 4 FAILED, 6 PARTIAL-CONFIRMED, 3 OPEN-CONFIRMED. The 4 failures were real and were remediated in #5, #18, #19 and #25. A second focused re-verification subagent then confirmed #5, #18 and #25, and caught one remaining mismatch in #19 (the fingerprint's extension validation was narrower than the document validation); that was fixed by sharing `SKILL_DOCUMENT_EXTENSION_PATTERN` and adding custom-extension regressions (skills tests 82/82). All other claimed-complete items passed as written.
