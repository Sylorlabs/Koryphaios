# Changelog

All notable Koryphaios changes are recorded here. Release automation prepends a versioned entry when an `/update` commit creates a release.

## Unreleased

### ✨ Features

- **App zoom**: Cmd/Ctrl `+`, `-`, and `0`, plus pinch, scale the whole app through the theme font-size system (60% to 250%), persisted with your appearance settings. A stepper lives in Settings → Appearance.
- **Recent-chat shortcuts**: Cmd/Ctrl `1`–`9` jump to your most recent chats in the project currently most visible in the sidebar.
- **Chat media**: images and videos render natively in chat, including tool-generated and provider-generated media.
- **Paste as file**: pasting more than 6,000 characters attaches the text as a file chip you can put back into the text field or detach as a text-file attachment.
- **Appearance**: the custom color picker opens reliably, primary/secondary accent "Choose" opens the picker, and the font picker is larger, categorized, searchable, and previews fonts live.
- **Goals**: `/goal` creates or shows your current goal; `/goal create` can create several. Goals persist across chats.
- **Skills**: no more "v5" anywhere; the package tree is now `skills-v1`, and native skills carry a non-invasive in-border badge ("Koryphaios native skill" on hover).
- **Skill updates**: if you customized an installed skill, update conflicts offer keep mine / update / cherry-pick, or let an agent handle it in a new chat with the prompt prefilled unsent.
- **Scheduled tasks** are on by default and show inactivity; agents can create automations and set settings you ask for under your permission preset.
- **Model matching** tolerates `:free`/`-free` suffixes, provider names inside model IDs, and dot/dash/underscore separators.
- **MCP**: agents can search and connect registry servers on request.
- **Voice Conductor** is labelled beta/experimental, and saying "stop" stops the conductor itself.
- **Phone/tablet pairing** QR and pairing code connect again.
- **Terminal** via Cmd/Ctrl+J is usable again.
- **Providers**: Freecode desktop sign-in errors and DeepAI stalls are fixed; CLI providers (Grok, Hermes, Qoder, Omnirush, Codex) have bounded probes, version floors, honest stale-catalog and maintenance states, and safer update handling. Compaction progress now grows steadily instead of jumping.
- **Goal picker** no longer leaks goals across chats, and the empty goal bar is gone.

- **OpenCode provider**: the official `opencode` CLI is now a first-class CLI provider. Chat turns run through `opencode acp` (Agent Client Protocol, protocolVersion 1) — the CLI owns auth (`opencode auth login`, detected via `~/.local/share/opencode/auth.json`) and inference; Koryphaios owns the tool loop. Host actions flow through the Kory MCP bridge passed per ACP session (`session/new.mcpServers`) with a session-scoped grant — nothing is written into your workspace or OpenCode configuration. Models, context windows, output limits, reasoning-effort ladders, capabilities, and pricing come from the CLI's authenticated live catalog (`opencode api model.list`, with a `--standalone` fallback) — never from bundled tables. Native-tool asks are vetoed at the ACP layer (read-like kinds allowed; mutating kinds rejected); research-only turns run the read-only `plan` agent. See [OpenCode CLI provider](docs/opencode-cli.md).

## [0.5.0] - 2026-10-03

### ✨ Features

- **Isolated chat workspaces**: every project-backed chat now runs in its own host-owned independent Git repository under `~/.koryphaios/chat-repositories`. Legacy chats migrate on first use, worker delegation uses per-chat worktrees, and UI Git operations are bound to that checkout. See [chat isolation](docs/chat-isolation.md) and [Git workspace selection](docs/git-workspace-selection.md).
- **Computer use**: an authorized desktop and browser control surface with live target identity, fresh observation before coordinate dependent actions, host-owned permission and application grants, platform consent reporting, and structured blocked/unsupported results. See [computer use](docs/computer-use.md).
- **Associative Note Network**: Notes → Network proposes evidence-backed relationships for human review, supports bounded query activation with retrieved excerpts and connection paths, and exposes project context retrieval to agents within explicit permission and context budgets. See [Note Network](docs/note-network.md).
- **Freebuff provider**: the real Freebuff TUI runs through a private tmux PTY with mandatory Linux bubblewrap confinement (native Linux or the pinned Docker/Colima runtime on macOS). Native tools can only affect a disposable transport workspace; authoritative work flows through Kory's authenticated MCP bridge. See [Freebuff setup and verification](docs/freebuff-cli.md).
- **Multi-provider image studio**: image generation now works across OpenAI (GPT Image 2/1.5/1/1-mini, DALL·E 3), xAI Grok, Google Gemini & AI Studio (Gemini 2.5 Flash Image, Imagen 4), OpenRouter, and Local / LM Studio / llama.cpp OpenAI-compatible endpoints, with per-model canvas, quality, format, and background options plus custom model IDs.
- **Image editing**: GPT Image and Gemini 2.5 Flash Image models accept a source image for edit-style generation through the new `/api/images/edit` route.
- **Image history**: generated and edited images persist under the data dir with a gallery that can re-open, copy prompts, and delete entries.
- **API usage ledger**: every billable image/voice call is recorded with an estimated cost and surfaced via `GET /api/usage`.
- **Multi-provider voice**: speech synthesis dispatches to the selected provider — OpenAI TTS, Groq PlayAI TTS, Deepgram Aura, and local/custom OpenAI-compatible endpoints — with per-provider voice lists and speech models discovered from connected providers.
- **Voice model discovery**: transcription and speech model dropdowns merge models discovered from authenticated providers, so local endpoints and newly released audio models appear without app changes.
- **Skill library growth**: new `computer-use` and `response-style` packages, a dash-free prose ratchet covering every package, and additional qualified V1 evaluation fixtures.

### 🐛 Fixes

- Sandboxed Git can reach an owned chat checkout again. Reaching the checkout requires walking and creating its leading path components, so denying reads on the whole Koryphaios data directory made `git rev-parse --is-inside-work-tree` and `git worktree add` fail closed with `EPERM` and disabled worktree-isolated delegation. Metadata access under the data directory is allowed again; file contents, sibling chats, and credentials stay unreadable.
- Context pruning, compaction, and worker orchestration resolve their chat's isolated checkout instead of failing with `Session ... is unavailable`.
- Image effect presets apply again — a refactor had silently stopped sending the effect field to the backend.
- Voice settings no longer advertise downloadable model packs that nothing consumed; local speech models are supported through OpenAI-compatible endpoints, and the unused `liveTranscription` stub flag was removed.
- Provider compatibility evidence and the documentation matrix describe Freebuff as an unknown-support source reference against the qualified native 0.2.12 build instead of a pinned, claimed version range.

### 📦 Release alignment

- All package manifests, `tauri.conf.json`, `Cargo.toml`/`Cargo.lock`, both app configs, the backend `VERSION` constant, and the `COMPAT` frontend contract are aligned at **0.5.0**.

## [0.2.0] - 2026-08-22

### ✨ Features

- **Freebuff provider**: a new provider integration has been added to the provider registry.
- **Account selection**: discovered CLI accounts can be selectively enabled or reordered via a saved fallback order, giving users control over which accounts supply models and run requests.
- **CLI research boundary**: native research answers are now validated for inspectable source URLs before being accepted, with a clear eligibility/reason contract.
- **Conversation history service**: a dedicated conversation-history service persists and retrieves multi-turn context across sessions.
- **Metrics endpoint**: an Elysia metrics plugin wraps every request with timing and status recording, feeding the `/metrics` endpoint.
- **Appearance settings**: a new frontend settings panel for theme and appearance preferences.
- **Context-window tracker**: a frontend utility for tracking and displaying context-window usage.
- **Agent skills**: six new bundled skills — `imagegen`, `openai-docs`, `plugin-creator`, `review-agent`, `skill-creator`, and `skill-installer`.
- **MCP v2 protocol**: both stdio servers use `@modelcontextprotocol/server` v2 with the 2026-07-28 protocol and legacy negotiation fallback.
- **Image studio**: OpenAI image generation includes canvas, quality, format, transparency, visual-effect presets, animated previews, and downloads.
- **Voice workflows**: composer microphone recording, OpenAI transcription and speech synthesis, system voice playback, reply read-aloud controls, and verified Moonshine model downloads.

### 🐛 Fixes

- Removed eager model validation that broke startup after the model catalog consolidation.
- Removed obsolete Gemini provider alias.
- Fixed feedback delivery error handling.
- Fixed macOS startup window and public feedback path.
- Fixed AppImage extraction validation and cross-platform install release paths.
- Restored native macOS cut, copy, paste, select-all, undo, and redo behavior with predefined Edit menu actions.
- Replaced forced macOS startup fullscreen with a resizable maximized window and added cross-platform edge resize handles.
- Restored auth-token inputs for providers that advertise token authentication and expanded branded provider icon coverage.
- Enforced saved permissions across internal tool paths and CLI bridge approvals.

### 🚀 Improvements

- **Backend decoupled from Rust shell**: the backend now ships as a Tauri resource read from disk at runtime instead of being embedded in the Rust binary via `include_bytes!`. This eliminates the need for Windows/macOS Rust compilation on every release — most releases only swap the backend binary in the resources directory.
- **Windows installer assembled on Linux**: NSIS installers are produced via `makensis` on Linux, no Windows runner needed. macOS bundles are assembled from pre-built shells with codesign + DMG creation — no Rust compilation, just file assembly (~2 min vs 30+ min).
- **Pre-built shell caching**: the 1,800-line Tauri shell is compiled once per platform and cached as a CI artifact (90-day retention). It's only recompiled when `desktop/src-tauri/**` changes, not on every backend or frontend update.
- **Post-release smoke tests**: Windows and macOS runners download the published installers, install them silently, launch the app, and poll the backend `/api/health` endpoint to verify the full stack works. Non-blocking — reports failures as a separate check.
- **AppImage CI runtime independence**: Linux AppImage builds no longer depend on the build-host runtime, improving portability across distributions.
- **Cross-platform artifact validation**: release artifacts are validated per-platform before publishing, preventing silent partial shipments.
- **Serialized release publishing**: verified release publishing is serialized to avoid race conditions between artifact upload and updater-metadata generation.
- **Permission enforcement**: saved permissions are enforced across all internal tool paths; CLI bridge approvals are authenticated; permission presets propagate to CLI sandboxes.
- **mcp-server type safety**: fixed 18 TypeScript errors across detectors, monitoring, and validation modules — base detector now provides a shared logger, Zod v4 API usage corrected, chokidar v3 option compatibility fixed.
- **Model catalog consolidated**: per-provider model catalogs merged into a single `models/index` registry, simplifying new provider onboarding.
- **Reasoning picker now data-driven**: appears only when a provider explicitly reports reasoning capability, removing hardcoded per-provider assumptions.
- **Browser-auth flows extracted into strategy registry**: OAuth, device-code, and CLI-login flows are self-contained strategies instead of central switch blocks.
- **Process completion coordinator**: a new coordinator service manages process lifecycle completion events, ensuring clean handoffs between worker pipelines and the orchestrator.
- **Global error-handling middleware**: a single chokepoint normalizes all unhandled API errors — structured response bodies, taxonomy-driven status codes, and correlation-ID logging.
- **Architecture Decision Records**: seven ADRs added under `docs/adr/` covering pino destination mode, terminal event delivery guarantees, process-supervisor restart backoff, bootstrap graceful degradation, session-store optimistic locking, embeddings explicit stub, and KMS env-based selection.

### 📦 Version alignment

- All package manifests, Tauri config, Cargo.toml, and app config are aligned at **0.2.0**.
- Obsolete 1.0.x version tags and build artifacts have been removed.

### Known platform notes

- Windows code signing and Apple Developer ID notarization are not included in 0.2.0. Windows may show SmartScreen reputation warnings, and macOS uses ad-hoc signing with a one-time user approval path.
- Linux x64 is supported. ARM Linux is not published in this release.

## [0.1.0] - 2026-08-04

### ✨ Features

- Koryphaios 0.1.0 is the first public native desktop release for Windows x64, macOS Intel, macOS Apple Silicon, and Linux x64.
- A local embedded backend, native Tauri shell, persistent sessions, project workspaces, notes, memory, and provider configuration are packaged together so the workspace can run without a hosted Koryphaios account.
- Multi-provider agent workflows, real-time reasoning and tool activity, project-scoped work, MCP support, and CLI bridges ship in the desktop application.
- The release includes the native updater and signed updater metadata, so later compatible releases can be discovered from inside the app.

### 🚀 Improvements — installation and platform experience

- Windows uses the normal setup executable and creates a Start-menu entry.
- macOS ships Intel and Apple Silicon DMGs; the curl installer copies Koryphaios into the user Applications folder, while a downloaded DMG installs by dragging the app into Applications.
- Linux ships Debian, RPM, and portable AppImage packages. The curl installer creates a desktop launcher, and an AppImage creates or refreshes its launcher when it runs.
- Packaged state is stored in each operating system’s per-user application-data directory rather than beside an installer, AppImage, or source checkout.

### 🐛 Fixes and hardening

- Restored a coherent desktop/backend startup contract, including dynamic local-port recovery when the default port is already occupied.
- Added embedded-backend supervision so a failed backend surfaces a recovery state instead of leaving a misleading live-looking window.
- Aligned desktop data placement so SQLite state, sessions, local credentials, memory, and keys stay in the app data directory.
- Added application-search integration for Linux installs and explicit completion status for the Windows installer.
- Added explicit macOS ad-hoc signing for browser-downloaded builds, preventing unsigned Apple Silicon bundles from being labelled damaged solely because they lack a code signature. macOS may still require a one-time Finder control-click → Open confirmation.
- Kept bundle and backend compatibility checks fail-closed so a stale frontend cannot silently attach to a newer backend.

### 🚀 Improvements — release quality

- The desktop build now requires Debian, RPM, and AppImage artifacts; Linux packaging cannot silently ship only one format.
- macOS CI verifies the generated app bundle with `codesign --verify --deep --strict` before publishing it.
- Version metadata is aligned at 0.1.0 across the native package, website release, and frontend configuration.
- Core type checking and frontend diagnostics pass for this release candidate.

### Known platform notes

- Windows code signing and Apple Developer ID notarization are not included in 0.1.0. Windows may show SmartScreen reputation warnings, and macOS uses ad-hoc signing with a one-time user approval path.
- Linux x64 is supported. ARM Linux is not published in this release.
