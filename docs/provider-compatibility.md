# CLI adapter compatibility evidence

This is an offline inventory of local adapter contracts and existing tests. **Supported CLI versions are unknown for every entry. No live support is established by this inventory.** A parser fixture, local login signal, successful version probe, or skipped live test does not prove authentication, model entitlement, quota, service availability, or end-to-end generation.

The machine-readable catalog is [cli-compatibility.ts](../backend/src/providers/cli-compatibility.ts). Each evidence item records its level, repository path, stable text anchor, and limited scope. It is passive metadata: it does not probe installations, enable providers, enforce a version gate, or change registry behavior.

Consumers can retain `CLI_ADAPTER_COMPATIBILITY` and `getCliAdapterCompatibility` for report rows and evidence lookup. `CLI_ADAPTER_PROVIDER_NAMES`, `CliAdapterProviderName`, and `CLI_ADAPTER_COMPATIBILITY_BY_PROVIDER` also expose derived typed names and a map without maintaining another provider list.

Run [the provider evidence harness](provider-evidence.md) for current per-role simulation, offline SDK and CLI results, the scratch backend smoke check, and outstanding verification gaps. On 2026-12-29 the macOS arm64 fixtures exercised Codex 0.174.0 and Claude Code 2.1.337 against loopback models. Codex covered both HTTP roles. Claude covered both adapter roles. These checks establish local behavior for the tested versions. Hosted model access and release qualification remain open.

## Evidence levels

- **Source contract:** behavior or assumptions found in the adapter; not execution evidence.
- **Synthetic fixture:** deterministic canned input exercises a parser or helper; not proof that any released CLI emits that input.
- **Plumbing test:** local or mocked wiring, account state, availability, or cache behavior; not a remote authentication or generation test.

These levels describe individual claims, not a whole-provider certification. The catalog cites existing tests; the new inventory test checks coverage and evidence references, and does not rerun those adapter tests automatically. No release-qualified or live evidence level is assigned.

## Adapter matrix

| Provider            | Binary / transport                                                                                                                                                  | Cited local coverage                                                                                                                                                             | Version boundary                                                     | Supported versions                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------- |
| `claude`            | Print mode with stream-json                                                                                                                                         | Private input, signed MCP, streaming and cancellation on the installed CLI for both roles                                                                                        | Local loopback with 2.1.337                                          | Unknown                                     |
| `codex`             | Separate app-server processes for discovery and inference. One-shot `exec --json` for older protocols.                                                              | Scripted and installed CLI tests cover native steering, late delivery, signed MCP, image input, reload and priority queueing.                                                    | Local loopback with 0.174.0                                          | Unknown                                     |
| `grok`              | `grok`, headless JSON plus session telemetry                                                                                                                        | Final-output parser and research capability restrictions                                                                                                                         | Unknown                                                              | Unknown                                     |
| `codebuddy`         | `codebuddy`, Claude Code-style print mode NDJSON plus the CLI's product catalog                                                                                     | Product-catalog plumbing and availability gating; live login not attested                                                                                                        | Unknown                                                              | Unknown                                     |
| `workbuddy-desktop` | WorkBuddy AI desktop app's authenticated edge-sync command plane; daemon-owned conversation runtime                                                                 | Product-catalog plumbing, reasoning-ladder derivation, edge-envelope fixtures, terminal/error ledger parsing, and live exact-output CLI turns including the free Hy4 Flash model | Live only against the local 5.11.x install used for the proof        | Unknown (not release-qualified)             |
| `deepai-code`       | DeepAI Code desktop app plus CLI shim; catalog from app-owned `caches/deepai.json` (37 models: free 0-theos + paid), app-owned sign-in with zero credential copying | Catalog/install plumbing in source; live turns not release-qualified                                                                                                             | Unknown                                                              | Unknown                                     |
| `antigravity`       | `agy`, stream-json input/output                                                                                                                                     | Malformed-line rejection and synthetic final usage; private-input gate in source                                                                                                 | Unknown                                                              | Unknown                                     |
| `cursor`            | `cursor-agent`, print / stream-json                                                                                                                                 | Model-list parser and mocked cache lifecycle; streaming is source evidence only                                                                                                  | Unknown                                                              | Unknown                                     |
| `devin`             | In-process ACP over stdio, with CLI-default prompt-file / export fallback                                                                                           | Account selector options and exact session model confirmation. Discovery metadata enriches only matching model IDs.                                                              | Unknown                                                              | Unknown                                     |
| `omnirush`          | `omnirush`, current `--print` engine; CLI-owned `model-catalog.json` (legacy JSON RPC fallback)                                                                     | Synthetic current-catalog parser, legacy RPC fixtures, and CLI-owned auth/model transport                                                                                        | Unknown                                                              | Unknown                                     |
| `opencode`          | `opencode` over ACP v1 and `opencode api model.list` catalog discovery                                                                                              | Installed ACP sessions for both roles with a signed MCP file read, streaming and cancellation                                                                                    | Local loopback with 2.5.1                                            | Unknown                                     |
| `freebuff`          | Real OpenTUI via private tmux, root log.jsonl, mandatory Linux bubblewrap (native or Docker/Colima)                                                                 | Native 0.2.36 confined runtime plus live signed MCP Notes reads, long-prompt transport and account-attributed billing usage                                                      | Source reference: qualified floor native 0.2.36; separate live probe | Unknown beyond the qualified 0.2.36 runtime |
| `kiro`              | `kiro-cli acp`, ACP (protocolVersion 1) over stdio                                                                                                                  | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `junie`             | `junie --acp=true`, ACP (protocolVersion 1) over stdio                                                                                                              | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `factory`           | `droid exec --output-format acp-daemon`, ACP (protocolVersion 1) over stdio                                                                                         | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `goose`             | `goose acp`, ACP (protocolVersion 1) over stdio                                                                                                                     | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `cortexcode`        | `cortex acp serve`, ACP (protocolVersion 1) over stdio                                                                                                              | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `amp`               | `amp-acp`, ACP (protocolVersion 1) over stdio                                                                                                                       | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `auggie`            | `auggie --acp`, ACP (protocolVersion 1) over stdio                                                                                                                  | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `autohand`          | `autohand --acp`, ACP (protocolVersion 1) over stdio                                                                                                                | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `corust`            | `corust-agent-acp`, ACP (protocolVersion 1) over stdio                                                                                                              | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `crow-cli`          | `crow-cli acp`, ACP (protocolVersion 1) over stdio                                                                                                                  | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `deepagents`        | `deepagents-acp` / `npx deepagents-acp`, ACP (protocolVersion 1) over stdio                                                                                         | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `dimcode`           | `dimcode acp` / `npx dimcode acp`, ACP (protocolVersion 1) over stdio                                                                                               | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `dirac`             | `dirac-cli --acp` / `npx dirac-cli --acp`, ACP (protocolVersion 1) over stdio                                                                                       | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `fast-agent`        | `fast-agent-acp -x` / `uvx fast-agent-acp -x`, ACP (protocolVersion 1) over stdio                                                                                   | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `harn`              | `harn serve acp`, ACP (protocolVersion 1) over stdio                                                                                                                | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `kimchi`            | `kimchi --mode acp`, ACP (protocolVersion 1) over stdio                                                                                                             | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `minion-code`       | `minion-code acp` / `uvx minion-code acp`, ACP (protocolVersion 1) over stdio                                                                                       | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `muse-code`         | `muse acp`, ACP (protocolVersion 1) over stdio                                                                                                                      | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `nova`              | `nova acp` / `npx @compass-ai/nova acp`, ACP (protocolVersion 1) over stdio                                                                                         | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `pi-acp`            | `pi-acp` / `npx pi-acp`, ACP (protocolVersion 1) over stdio                                                                                                         | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `poolside`          | `pool acp`, ACP (protocolVersion 1) over stdio                                                                                                                      | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `sigit`             | `sigit` / `npx @smbcloud/sigit`, ACP (protocolVersion 1) over stdio                                                                                                 | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `stakpak`           | `stakpak acp`, ACP (protocolVersion 1) over stdio                                                                                                                   | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `vtcode`            | `vtcode acp`, ACP (protocolVersion 1) over stdio                                                                                                                    | Shared ACP v1 transport, availability/negative-cache plumbing, and fail-closed permission veto; live CLI release not exercised                                                   | Unknown                                                              | Unknown                                     |
| `qoder`             | `qodercli -p --output-format stream-json`, stdin prompt                                                                                                             | Canned stream-json parser fixtures (text, thinking, tool merge, result usage); live CLI release not exercised                                                                    | Unknown                                                              | Unknown                                     |
| `hermes`            | `hermes chat --format stream-json --query-file -`                                                                                                                   | Canned JSONL parser fixtures (text/tool/result; never fabricates reasoning); live CLI release not exercised                                                                      | Unknown                                                              | Unknown                                     |

The registry's standard and managed CLI harness sets define this inventory's scope. Codex Auth is a direct ChatGPT plan API connection in Koryphaios and is not a CLI adapter. Kimi Code consumes CLI-owned credentials through its API adapter; Kilo's `kilo-cli.ts` implements an HTTP gateway adapter; Codebuff uses its separate API-key SDK. Those are not subprocess CLI adapters in this catalog. The provider conformance suite derives its CLI external-suite classification from this manifest and reports concrete evidence paths/levels plus version and live-verification status.

## WorkBuddy Desktop live edge-sync proof

`workbuddy-desktop` no longer relies on directly spawning WorkBuddy's bundled CLI for normal turns. That direct path starts but cannot receive the desktop credential bootstrap and fails inference authentication. The active path is backend-only but not fully local: Koryphaios obtains short-lived edge credentials through the authenticated local WBIPC `wb.request` channel, signs and encrypts an executor `prompt.submit` command, publishes it through WorkBuddy's edge channel, and lets the already-running authenticated desktop daemon create and execute the conversation. No UI automation, screenshots, keystrokes, or window control are involved.

Live proof on this machine, WorkBuddy 5.11.x: a packaged-backend Kory CLI turn using the paid/default route completed with exit 0 and exact assistant text `KORY_WB_CLI_OK` in Kory session `YKlX7bi3g5ve`. After the account's paid credits were exhausted, the free Hy4 Flash variant was identified as WorkBuddy model id `hy4flash-free` and also proved end to end. This exact packaged-backend invocation:

```bash
KORYPHAIOS_PORT=3101 bun scripts/kory-cli.ts run \
  --cwd /tmp/kory-wb-cli-hy4free \
  --prompt 'Reply with exactly: KORY_WB_CLI_HY4FREE_OK' \
  --model workbuddy-desktop/hy4flash-free \
  --reasoning high --timeout 180 --title wb-hy4free-proof --json --quiet
```

completed with exit 0, Kory session `RBTzhcMF0yll`, exact text `KORY_WB_CLI_HY4FREE_OK`, in 176 seconds. The longer wall time is Kory's manager/critic orchestration, not a single WorkBuddy inference call. A direct provider turn with the same free pin completed exact text `KORY_WB_PROVIDER_HY4FREE_OK` with 29,685 input tokens and 27 output tokens; WorkBuddy ledger usage recorded zero credits for the free model. An earlier direct edge proof completed exact text `KORY_WB_OK` in WorkBuddy session `7773f04f-8b3a-46a0-ad15-80d606d796a4`, reached `TURN_COMPLETED`, and reported about 30,194 input tokens, 5 output tokens, and 1.29 WorkBuddy credits because WorkBuddy injects substantial workspace/identity context into even trivial prompts.

Current limitations are explicit:

- WorkBuddy must be installed, running, logged in, and edge-sync connected; the path uses WorkBuddy's cloud/edge transport before the local daemon consumes the command.
- Output collection currently reads the daemon's local JSONL ledger and returns the completed assistant text. Incremental provider streaming, rich tool-event mapping, and multi-turn reuse are not certified.
- Kory MCP/tool injection is **not yet working** through this transport. Both a raw `mcpConfigJson` and an ACP-shaped session `mcpServers` array were observed reaching WorkBuddy `conv.create` keys, but the generated runtime `CODEBUDDY_MCP_CONFIG` contained only WorkBuddy's own connector proxies. Live WorkBuddy session `fe976af5-05a6-4047-9657-e2169739116a` correctly reported that no `kory` MCP server was exposed, and no `bridge-proof.txt` file was created. Treat `kory__*` tool use through `workbuddy-desktop` as unproven/unsupported until this daemon-side projection is solved.
- Static catalog aliases such as `default-model` are account presentation buckets, not runtime-selectable ids; they are left unpinned so WorkBuddy uses its own auto/default route. Concrete model ids are pinned and unavailable-model errors are surfaced. The concrete free model is `hy4flash-free`; the paid similarly named variant is `hy4flash`.
- Cancellation sends a best-effort `session.stop` once the daemon conversation ledger has been associated. Very early cancellation can still leave a short-lived daemon turn because `prompt.submit` does not synchronously expose its new session id.

## Runtime diagnostic integration

[provider-diagnostics.ts](../backend/src/providers/provider-diagnostics.ts) attaches a `cliCompatibility` object to `safeProviderDiagnostic()` output for exact CLI provider IDs. Existing structured logging callers in Claude Code, Codex, managed Codex, Grok, Antigravity, Cursor, and Devin now carry the catalog's evidence scopes, version boundary, and revalidation checklist. This makes the inventory available when investigating real adapter failures without changing provider activation or registry behavior.

The context explicitly marks installed and supported versions as unknown and live verification as not established. It comes from the local catalog, never from upstream error claims, credentials, or a new executable probe. It does not diagnose incompatibility as the cause of a failure. HTTP/SDK providers and unknown IDs receive no CLI context. Existing error classification, redaction, and user-facing failure messages remain in place. The provider lookup export uses a typed `ReadonlyMap`, avoiding an unchecked `Object.fromEntries` record assertion.

[provider-diagnostics-cli-compatibility.test.ts](../backend/src/providers/__tests__/provider-diagnostics-cli-compatibility.test.ts) exercises serialization, exact provider matching, untrusted claim exclusion, existing diagnostic behavior, and detached metadata. These are deterministic helper tests, not live CLI execution evidence.

## Cline (API-key provider, not a CLI harness)

Cline is an **API-key** provider and is deliberately absent from the matrix
above. [cline.ts](../backend/src/providers/cline.ts) calls Cline's hosted
OpenAI-compatible endpoint (`https://api.cline.bot/api/v1`) directly with a
Cline API key. No `cline` CLI is spawned, no local Cline installation is read,
and no Cline-owned credential is stored; the old CLI-harness adapter and its
`~/.cline` model scraping have been removed. The retired adapter's
`clineRequiresArgvPrompt` implementation branch no longer exists, so the
corresponding version-boundary entry is gone with it.

Discovery reads three documented endpoints, none of which is a superset of the
others. Note that Cline answers `/api/v1/models` **publicly** (HTTP 200 with or
without a credential), so that list is a deployment inventory and never a
per-key entitlement claim; the credential is validated by `verifyConnection()`
and by the first real completion instead:

| Read               | Auth   | Endpoint                              | Supplies                                                                                                      |
| ------------------ | ------ | ------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Served models      | public | `/api/v1/models`                      | the model ids this deployment serves (gates the picker)                                                       |
| Capability catalog | public | `/api/v1/ai/cline/models`             | `context_length`, `top_provider.max_completion_tokens`, USD pricing, input modalities, `supported_parameters` |
| Curated sets       | public | `/api/v1/ai/cline/recommended-models` | recommended and promotional free model ids used to order the picker                                           |

Per-model reasoning _values_ are reported by no endpoint, so they are resolved
from three real sources, in precedence order, and the first one that speaks for
a model wins:

| Order | Source                                                                                                                                                                     | Covers                                                                  |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 1     | Cline's own live catalog `supported_parameters`                                                                                                                            | whether a model accepts `reasoning_effort` / `include_reasoning` at all |
| 2     | Cline's published catalog, generated into [cline-catalog.generated.ts](../backend/src/providers/cline-catalog.generated.ts) by `bun run scripts/generate-cline-catalog.ts` | the exact tier list for Cline-specific and vendor-specific models       |
| 3     | the shared models.dev enrichment chain ([models-dev.ts](../backend/src/providers/models-dev.ts))                                                                           | the upstream lab's own entry for anything 1 and 2 miss                  |

Step 3 is what keeps this from being hardcoded per provider: Cline is
registered in the same `GATEWAY_FALLBACK_PROVIDERS` set as the other multi-lab
gateways, so a newly-launched model resolves against the lab that serves it with
no code change and no regeneration. Enrichment is fill-only, so Cline's own
numbers always win where it reports them.

Models whose only reasoning control is the boolean `include_reasoning` are
offered exactly `off`/`on`; tiered models are offered only the `reasoning_effort`
values that source declares. A model no source describes gets no reasoning
picker rather than a guessed one, matching the data-driven rule in
[ReasoningConfig.ts](../shared/src/reasoning/ReasoningConfig.ts). Reasoning
deltas arrive as `reasoning` (the OpenRouter shape Cline documents) as well as
`reasoning_content`.

### What was verified live

Verified against `api.cline.bot` with a real key. Discovery returned 458 models
through the registry, all carrying a real context window and max output tokens,
432 priced, 292 vision, and 259 with a real reasoning ladder.

| Behavior                  | Result                                                                                                                                        |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Served-model route        | `/api/v1/models` is public; HTTP 200 with or without a credential                                                                             |
| Capability route          | `/api/v1/ai/cline/models` is public and returns 460 rows of real metadata                                                                     |
| Content streaming         | `content_delta` works                                                                                                                         |
| Tool calling              | `tool_use_start` / `tool_use_stop` with parsed arguments, `finish_reason: tool_use`                                                           |
| Reasoning deltas          | `delta.reasoning` streams real reasoning text (OpenRouter shape), as does `delta.reasoning_content`                                           |
| Reasoning control         | `reasoning_effort` reaches the wire only for a tier the model declares; an undeclared tier is dropped without a 400                           |
| Usage accounting          | arrives on the **same chunk as `finish_reason`**, with `prompt_tokens_details.cached_tokens` and `completion_tokens_details.reasoning_tokens` |
| Insufficient credit (402) | surfaces as a provider error, never a successful empty completion                                                                             |
| Credential check          | `verifyConnection` succeeds against the served-model route for a valid key                                                                    |

Two provider behaviors were found only by that live run and fixed:

1. **Usage on the finish chunk.** Cline attaches `usage` to the chunk that
   carries `finish_reason` rather than sending a trailing usage-only chunk. The
   shared reader only looked at usage on choice-less chunks, so _every_ Cline
   turn reported zero tokens — silently breaking the context meter and billing.
   [openai.ts](../backend/src/providers/openai.ts) now reads `usage` whenever it
   is present, independent of `choices`, and emits `complete` only once even
   when a provider repeats `finish_reason`.
2. **Reasoning control depended on async discovery.** The reasoning hook
   originally resolved the model from the live model list, which populates
   asynchronously, so on a cold adapter the user's reasoning selection was
   dropped. The hook now also receives the request's own model id, so a
   committed ladder is sufficient evidence and works immediately.

A third bug was generic rather than Cline-specific: the registry resolved a
configured base URL with `??`, so a stored-but-blank `baseUrl` (what the
Settings UI and the shipped `koryphaios.json` both write) shadowed the
provider's own default and produced `Unsupported provider`. It now falls back
when the configured value is blank.

A provider-side quirk worth knowing: `reasoning_effort: "high"` on the
zero-priced `stealth/space-bunny-alpha` returned `Provider returned an empty
response`. The adapter surfaces that as an error instead of a silent success;
the cause is upstream, not the adapter.

Cline's `cline-free/*` models are refused with HTTP 403
("only available via Cline product surfaces"), so they are unreachable through
this API adapter. The promotional `stealth/*` models do work.

### Known gap

A model that Cline's own catalog does not describe can still be covered by the
lab that serves it. `anthropic/claude-sonnet-5.5` is absent from Cline's
published catalog (`@cline/llms` 0.0.86, the newest release) but present in
models.dev's `anthropic` entry, so it resolves to
`low, medium, high, xhigh, max` at a 1M context window without any Cline-side
regeneration. Adding the cross-lab step took live coverage from 259 to 316 of
458 models with a reasoning picker (56.6% → 69.0%).

142 models still get no picker: neither Cline nor any upstream lab publishes
reasoning tiers for them, so there is no honest answer. That is a coverage gap
in the public data, not something to paper over with a guessed ladder.

The zero-priced models that were executed do not certify paid-model turns, so
this entry stays `preview`.

## Retired adapters

The Chatbase provider (`backend/src/providers/chatbase.ts`) and its
`chatbase-conformance.test.ts` suite were removed; no Chatbase adapter,
registry entry, or conformance coverage remains. This section formerly
documented that adapter's synthetic conformance evidence, which is why older
revisions of this document cite files that no longer exist.

## Notion Agent APIs

[notion.ts](../backend/src/providers/notion.ts) implements the Notion Agent APIs (`2026-03-11`) with a Personal Access Token: `POST /v1/agents/query` discovers Custom Agents live from the server (models map to agent IDs), and `POST /v1/sessions {agent_id|session_id, message}` runs a turn, preferring `Accept: text/event-stream` and falling back to `GET /v1/sessions/{id}` polling plus `POST /v1/sessions/{id}/events/query`. Stale session references are restarted fresh; agent.message events supply the text. Agentic tool use uses the shared text protocol in [text-tool-protocol.ts](../backend/src/providers/text-tool-protocol.ts). [provider-conformance.test.ts](../backend/src/providers/__tests__/provider-conformance.test.ts) categorizes Notion as a dedicated request shape and verifies the session URL, PAT Bearer + `Notion-Version` headers, flattened message body, and session-SSE parsing synthetically; these checks establish no live account, workspace, or Custom Agent entitlement.

## Version boundaries and gaps

Freebuff's qualified floor is native 0.2.36 (0.2.16 is server-retired; the floor is `FREEBUFF_MIN_RUNTIME_VERSION` in `freebuff-runtime-version.ts`), distinct from the independently updated host launcher. Connect prepares the credential-free image automatically and probes actual embedded execution version/protocol markers. Authenticated protocol-1 account catalog reads supply open model rows and their real vision/context/reasoning metadata; selection stages stable CLI picker keys, while opaque handles stay backend-only for root verification. `freebuff/cli-default` preserves CLI-owned selection. Real Docker/Colima probes exercise bubblewrap confinement, private tmux and credential-free TUI startup. Separate live account probes verified signed MCP Notes reads, short and long prompt submission, root completion and account-attributed input-only billing usage. Billing also reads current Freebuck daily allowance, wallet and reset data without submitting inference. Keychain-backed CLI logins use only the precisely addressed Freebuff-owned item through normal OS consent. Execution-runtime upgrades require revalidating actual model selection, private-workspace `--trust-agents`, composer readiness, `.agents/mcp.json` and root completion/error log shapes. Native tools remain enabled only in a disposable Linux bubblewrap workspace; authoritative work uses scoped Kory MCP. See [setup and explicit live Notes probe](freebuff-cli.md).

For all other entries, the cited evidence establishes no numeric CLI release boundary. Model IDs, MCP protocol revisions, SDK package versions, and arbitrary version-looking fixture strings must not be substituted for a CLI version. Unknown must remain explicit until attributable release evidence exists.

## Maintenance and deterministic validation

When an adapter changes, update its evidence scope and upgrade checklist in the catalog, then update this matrix. Add or revise a deterministic fixture for the changed protocol or capability branch. Evidence anchors should identify meaningful behavior; do not replace a failing anchor with an unrelated string merely to pass validation. Adding a registry CLI harness requires an explicit inventory row; the coverage test reads those declarations without importing the registry.

The inventory suite checks registry coverage, duplicate IDs, evidence files/anchors, unknown-version honesty, exact lookup exclusions, and matrix coverage. It imports no adapters and invokes no provider CLI or network transport. Run it with the same environment builder and database preload as `scripts/test-backend-isolated.ts`. From the repository root, this focused invocation creates and removes a disposable home/database and explicitly disables live mode even if the parent environment opted in:

```sh
bun --no-env-file -e '
import { createIsolatedTestEnvironment } from "./scripts/test-backend-isolated.ts";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const dir = mkdtempSync(join(tmpdir(), "kory-cli-compat-"));
try {
  const testHome = join(dir, "home");
  mkdirSync(join(testHome, "tmp"), { recursive: true });
  mkdirSync(join(testHome, "project"), { recursive: true });
  const env = createIsolatedTestEnvironment(
    { ...process.env, KORY_RUN_LIVE_PROVIDER_TESTS: "0" }, testHome);
  const result = spawnSync(process.execPath, [
    "--no-env-file", "test", "--timeout", "60000",
    "--preload", "./backend/src/__tests__/setup-db.ts",
    "./backend/src/providers/__tests__/cli-compatibility.test.ts"
  ], { env: { ...env, DATABASE_URL: `sqlite:${join(dir, "db", "test.db")}` }, stdio: "inherit" });
  process.exitCode = result.status ?? 1;
} finally { rmSync(dir, { recursive: true, force: true }); }
'
```

Passing this suite validates inventory consistency only. It does not upgrade the cited evidence level or establish live support. Review each existing adapter suite's transport isolation before running it separately; a suite name or a disabled autodetection flag alone is not a guarantee against provider invocation.
