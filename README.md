# Koryphaios

**Use the right AI agents in parallel. Ship work that survives evidence.**

Koryphaios is a free, local-first native desktop workspace that coordinates the
agents and model providers you already use. It keeps serious attempts isolated,
makes changes and costs inspectable, and gives you a clean path back when an
agent gets it wrong.

[Website](https://koryphaios.com) · [Documentation](https://koryphaios.com/docs) · [Published builds](https://github.com/Sylorlabs/Koryphaios/releases/latest) · [Contributors](./CONTRIBUTORS.md)

[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](./LICENSE)
[![Bun](https://img.shields.io/badge/runtime-Bun-orange.svg)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/language-TypeScript-blue.svg)](https://www.typescriptlang.org/)

---

## Install Koryphaios

**macOS (recommended):** paste this into Terminal.

```bash
curl -fsSL https://koryphaios.com/install | sh
```

It installs straight into Applications. The script downloads the build for your Mac,
checks its checksum when one is published, copies `Koryphaios.app` into `/Applications`
(or `~/Applications` if you decline the administrator prompt), clears the download
quarantine flag on that installed copy only, and opens the app. If Koryphaios is already
running, it asks before quitting it. Nothing is sent anywhere beyond the release download.

**Linux x64:**

```bash
curl -fsSL https://koryphaios.com/install | sh
```

Installs the AppImage as `~/.local/bin/koryphaios` (or `$XDG_BIN_HOME/koryphaios`) and adds
an application-menu launcher entry.

**Windows x64 (PowerShell):**

```powershell
curl.exe -fsSL https://koryphaios.com/install.ps1 | powershell.exe -NoProfile -ExecutionPolicy Bypass -Command -
```

Downloads and opens the setup executable; the installer adds the Start-menu entry.

The macOS build is ad-hoc signed, not notarized, so macOS treats a DMG downloaded in a
browser as quarantined and refuses the first launch; on macOS 15 and later control-click →
Open no longer bypasses that. Two ways past that prompt:

- Use the terminal installer above (it does the quarantine step for you), or
- Download the DMG and open the **"If macOS says the app can't be opened"** guide inside it.
  The steps are in **System Settings → Privacy & Security → Open Anyway**.

Manually clearing quarantine on an app you already copied is also possible:

```bash
xattr -dr com.apple.quarantine /Applications/Koryphaios.app
```

In-app updates depend on the installed package and a compatible signed release artifact.
OS approval, install, and relaunch behavior must be verified on each supported target;
see the [V0.5 preview verification status](docs/UPDATES.md#v05-preview-verification-status).
Unsupported architectures fail with a clear message. Inspect the scripts before running them:
[macOS/Linux](https://koryphaios.com/install) and [Windows](https://koryphaios.com/install.ps1)
(source: [`scripts/install/`](scripts/install/)).

## See it in action

[![Koryphaios coordinating an analytics dashboard project](https://koryphaios.com/media/koryphaios-workspace.png)](https://koryphaios.com/#demo-media)

[Watch the short product demo](https://koryphaios.com/media/koryphaios-demo.mp4) ·
[Open the second interface capture](https://koryphaios.com/media/koryphaios-auth-review.png)

## What Koryphaios is

Koryphaios is a native desktop application that puts a fast local AI workspace on your machine. It runs a local backend server inside a Tauri shell and gives you a clean SvelteKit interface for talking to language models, running agents, and getting real work done without leaving your computer. Koryphaios itself has no subscription or account wall; configured providers and CLI subscriptions keep their own pricing, quota, terms, and availability.

The backend handles orchestration, tools, sessions, HTTP APIs, and WebSocket streaming. The frontend provides the interface and runs inside the Tauri webview. App state and orchestration are local, while prompts, attachments, and tool context sent to a configured remote provider leave the machine under that provider's contract. Direct API credentials are stored locally in `.koryphaios/credentials.json` with owner-only file permissions; that store is plaintext, not an OS keychain or encryption claim. CLI-backed providers continue to own their login material.

## Features

**Native desktop experience.** Koryphaios is a real desktop app with a custom frameless window, system tray integration, and direct native file system access through Tauri. It is not a website wearing a desktop costume.

**Multi-provider workspace with explicit capability boundaries.** Koryphaios includes first-class paths for direct APIs such as Anthropic, OpenAI, Google Gemini, GitHub Models, Groq, OpenRouter, Azure OpenAI, SAP AI Core, and Anthropic Claude on AWS Bedrock; it also has local CLI harnesses for selected coding subscriptions and supports user-supplied OpenAI-, Anthropic-, or Gemini-compatible endpoints. Catalog presence is not a compatibility promise: Settings distinguishes locally detected configuration from a provider probe completed during the current backend run. Azure and SAP require explicit deployment identifiers. The Bedrock catalog check lists only Anthropic text models supported by this adapter, but remains a detected catalog-access state until runtime inference proves InvokeModel access. Unsupported non-chat or restricted adapters fail closed instead of inheriting a generic chat route. Custom endpoints must actually implement the protocol selected by the user.

**Capability-aware agent routing.** The router compares enabled model metadata and task requirements, while preserving an explicit provider/model choice when one is required. Local credential or CLI-file detection is not treated as proof of account entitlement, quota, or runtime availability; verify the provider in Settings before relying on it for unattended work.

**Session-scoped Time Travel.** Koryphaios publishes private Git checkpoints only after their snapshot, metadata, manifest, and cursor are durable. Recovery is limited to the session-owned paths and conversation boundary recorded at that checkpoint. It is refused while an agent tool is active or when the current index/worktree cannot be proven safe, so unrelated work is not silently overwritten. Repositories without an initial Git commit cannot use delegated rollback and fail closed before a worker starts.

**Parallel agent isolation.** Git worktrees let multiple agents work at the same time without clobbering each other's files. Each delegated task runs in its own worktree on a dedicated branch, and its filesystem grant is pinned to exactly that worktree and re-verified on every attempt. Reconciliation is preflighted in memory with `git merge-tree`, so a task that conflicts with a concurrent one never modifies your checkout: the destination is left clean and the work is preserved on its `ai/*` branch as a pending resolution you can retry or discard. Two tasks that edit the same file therefore do not merge silently — the overlap is reported instead of being resolved for you. Where the destination branch is not the one you have checked out, the merge is applied with `commit-tree`/`update-ref` and your working tree and uncommitted changes are not touched at all.

**Real time streaming.** WebSocket streaming pushes response deltas, status changes, tool approvals, process lifecycle events, and recovery state to the desktop interface as they happen.

**Local MCP diagnostics.** The bundled MCP server exposes workspace error detection and bounded diagnostic tools over Model Context Protocol. It does not install, impersonate, or claim a native VS Code, Cursor, Windsurf, or Augment extension; editor-specific compatibility fields remain readable only for older configuration files.

**Sub agent teams with explicit recovery boundaries.** A manager plans and synthesizes while workers execute a bounded task and an independent Critic reviews the evidence using approved experiments in disposable project copies. Delegation requires a project-scoped Git baseline. Workers stay inside a kernel-confined worktree under every permission mode, including YOLO: the permission mode decides whether you are asked, and `workspace.sandbox` decides what the process can reach. Setting `workspace.sandbox` to `always` makes a missing OS engine fail the command closed instead of running it unconfined.

**Notes, feedback, and cost tracking.** Project-scoped long-form Notes and Memory use revision checks, explicit context budgets, and bounded attachments. The feedback dialog opens a prefilled GitHub issue containing only the text and optional app version you review; it does not silently upload diagnostics, source, prompts, screenshots, or keys. Session history tracks provider-reported usage and Koryphaios-attributed cost without inventing unavailable account totals.

**Associative Note Network.** Notes → Network offers evidence-backed relationship proposals and review, plus bounded query activation showing retrieved excerpts and connection paths. Agents can retrieve project context through lexical/semantic seeds and up to two graph hops without loading the whole vault. Durable relationships survive document edits, preserve endpoint revisions, and require separate human approval before an agent accepts a proposal. See [usage, permissions, and limits](docs/note-network.md).

**Optional semantic retrieval.** Notes search can use an explicitly configured authenticated embedding endpoint. Associative retrieval also supports an explicitly rebuilt, persistent revision-aware index; reads do not upload note bodies or build that index. Both paths apply project visibility and permissions, validate vectors, and retain local retrieval on failure. Embeddings are disabled by default. Index coverage counts bounded note representations, not every passage in every document. See [configuration and limits](docs/adr/006-embeddings-explicit-stub.md).

**Signed-update plumbing with a verification boundary.** The Tauri shell includes signed-manifest update support and platform build workflows. A configured updater is not proof that every external artifact currently exists or works; each published OS/architecture target must pass its own build, signature, install, restart, and rollback checks. This checkout's local verification does not certify unavailable platform targets.

**A marketing demo that runs offline.** A dedicated demo mode powers the public website embed with a realistic sample workspace and performs zero backend requests during its guided tour, so anyone can see the product without installing it.

## Architecture

```
┌───────────────────────────────┐
│ Tauri Desktop Shell           │
│ • Native window + OS APIs     │
└──────────────┬────────────────┘
               │ loads local UI
┌──────────────▼────────────────┐
│ Frontend (SvelteKit build)    │
│ • Chat UI                     │
│ • Session / provider views    │
│ • Uses HTTP + WebSocket       │
└──────────────┬────────────────┘
               │ /api/* and /ws
┌──────────────▼────────────────────────────────────────────────┐
│ Backend (Bun / Elysia / Bun.serve)                           │
│ • Kory manager and worker orchestration                      │
│ • Tool registry, provider registry, session persistence      │
│ • Serves REST-like API routes, WebSocket updates, static UI  │
│ • Loads local plugins and MCP-backed tools                   │
└───────────────────────────────────────────────────────────────┘
```

## Agent roles and permissions

**Manager (Kory).** The manager uses the tools and provider routes allowed by the selected permission mode. YOLO can remove routine prompts, but it cannot waive the catastrophic-command approval floor. Agent-tool processes run with a stripped environment and bounded lifecycle evidence; user-authorized unsandboxed work is labeled as such rather than described as contained.

**Workers (builders).** Workers require a validated session project, path grant, and recoverable Git baseline. Sandbox-required commands need a real kernel confinement mechanism; unavailable confinement, missing baselines, and unsafe reconciliation stop the worker before provider execution.

**Critic.** With Critic On, manager replies, managed workers, worker follow-ups, and generated image responses are reviewed before delivery. A fresh, distinct provider/model evaluates the proposed answer and actual artifacts, reproduces checks with terminal commands, and can delegate targeted verification or red-team work to its own specialists. Commands and specialist actions request the manager's permission in YOLO/Guarded and the user's permission in other modes. Experiments run in kernel-confined disposable project copies; dependency links are copied rather than linked back to the producer. A clickable **Critic running · View evaluation** entry opens the review chat. Strict review sends findings back for bounded repair; advisory review returns explicit unverified findings. Unavailable or same-identity review never counts as independent verification.

Critic **Auto** is the default for new configurations. After a manager or worker finishes its turn, that agent receives a prompt asking whether to invoke a Critic for its completed work. Declining skips review. Accepting lets the agent choose from the enabled Critic model pool, prioritizing a model different from the manager and builders, then a different provider. If only a shared identity is available, its review is explicitly labeled as not independent. **Always** reviews every eligible response, while **Off** skips review. The menu lists **Off**, **Auto**, **Always** in that order without descriptions. Existing On/Off preferences retain their meaning. Auto and Always use the same enabled Critic icon.

## Environment-dependent limits

Koryphaios is free, open, and genuinely useful, and it is also still growing. The honest weak spots are:

**CLI integrations depend on the installed CLI and local profile.** Koryphaios can detect an executable or login file without claiming that the account is authenticated. Those signals remain explicitly detected and unverified unless a supported read-only account probe succeeds; definitive access is known only when the CLI actually runs. Freebuff uses its real TUI through a private tmux PTY with mandatory Linux bubblewrap, including a pinned Docker/Colima Linux runtime on macOS. Native tools remain confined to a disposable workspace; authoritative project work and Notes use Kory's authenticated MCP bridge. Modern CLI model selection stays CLI-owned. See [Freebuff setup and verification](docs/freebuff-cli.md). The official OpenCode CLI is likewise a first-class provider: turns run through `opencode acp` with the Kory MCP bridge passed per session, and models, context windows, and reasoning ladders come from the CLI's authenticated live catalog. See [OpenCode CLI provider](docs/opencode-cli.md). Results can vary with CLI version, profile layout, provider entitlement, and sandbox support.

**Kernel sandboxing is platform-dependent.** Linux sandbox-required work needs Bubblewrap. Unsupported or unavailable confinement is reported as unavailable and does not count as a successful sandboxed run. Explicit unsandboxed execution remains a separate user-controlled mode.

**External targets remain unverified until exercised.** A catalog entry, build workflow, detected CLI, updater endpoint, or local credential file is not proof of a successful provider call, paid entitlement, native installer, or platform recovery. Koryphaios reports these states as detected, unavailable, unknown, or verified instead of treating absence as a pass.

## Develop from source

```bash
git clone https://github.com/Sylorlabs/Koryphaios.git
cd Koryphaios
bun install
bun run dev
```

The supported development entrypoint is `bun run dev` (an alias for
`bun run dev:desktop`). The launcher in `scripts/launch-desktop.ts` starts the
local backend and frontend, waits for both to become healthy, and then launches
the native Tauri shell.

The localhost dev server is an implementation detail of Tauri development, not the supported user facing runtime.

## Runtime model

Koryphaios is a native desktop application.

**User facing runtime.** The app launches as a Tauri window, not as a browser tab.

**Local transport.** The desktop UI talks to the local backend over HTTP and WebSocket inside your machine.

**Backend binding.** The canonical backend host and port come from `config/app.config.json`, currently `127.0.0.1:3001`.

**Dev shell behavior.** During development Tauri loads the UI from an internal Vite dev server. That localhost URL exists only to feed the native webview.

For local tooling the backend writes the active runtime address to `.koryphaios/.active-port.json` after startup.

### Local chat CLI

With Koryphaios running, launch a chat and use the returned session ID for later commands.

```sh
bun scripts/kory-agent.ts launch --workspace . --prompt-file task.md --receipt receipt.json
bun scripts/kory-agent.ts send --session-id "$SESSION_ID" --prompt-file follow-up.md
bun scripts/kory-agent.ts status --session-id "$SESSION_ID"
```

Launch keeps the project's approval, delegation and Critic settings. Prompt commands use the configured route unless you supply `--model PROVIDER:MODEL`. A receipt reports admission or delivery. Use `status` and `messages` to check progress and results.

During active execution with an unpaused queue, `send` follows the chat's saved preference, initially **Steer**. With a paused queue, `send` requests direct admission and keeps the queue paused. Use `steer` to offer a correction to the live turn or queue it with priority when live delivery is unavailable, `queue` to wait for a later turn, or `interrupt` to stop the observed turn and start the new prompt. Check the receipt for queued or uncertain delivery.

Use `bun scripts/kory-agent.ts stop --session-id "$SESSION_ID"` to cancel an active or waiting turn and pause the queue while preserving pending prompts. This replaces the old promptless `steer` command. To replace a blocked turn with a prompt in one command, use `interrupt`.

## Project structure

```
Koryphaios/
├── desktop/           # Tauri Desktop Shell
│   └── src-tauri/     # Rust backend & native config
├── backend/           # Bun server, orchestration, APIs, WebSocket
│   ├── src/kory/      # Manager logic
│   └── src/providers/ # LLM integrations
├── frontend/          # SvelteKit UI
│   └── src/lib/       # Components, stores, utilities
├── shared/            # Shared types & contracts
├── config/            # Runtime app config (host/port/window)
└── koryphaios.json    # Additional app configuration
```

## Engineering documentation

- [Configuration and sandbox boundaries](docs/configuration.md)
- [2026-08-09 native reliability hardening](docs/hardening-2026-08-09.md)
- [Architecture decision records](docs/adr/README.md)
- [Core regression and task evaluation](docs/core-evaluation.md)
- [Provider compatibility evidence](docs/provider-compatibility.md)
- [Prompt caching architecture and verification](docs/prompt-caching.md)

## Troubleshooting

### Window dragging

If you cannot drag the window:

**Title bar.** Drag from the main menu area at the top.

**Sidebar.** Drag from the logo or project area in the sidebar header.

**Zen mode.** A 16px drag region is active at the very top edge of the window.

### Integrated launch issues

Check `config/app.config.json` for the expected backend host and port. After startup inspect `.koryphaios/.active-port.json` to confirm the active backend URL. Use `bun run dev` for the supported integrated native desktop workflow.

---

**Version:** 0.5.0
**License:** Apache 2.0
**Cost:** Free, forever
