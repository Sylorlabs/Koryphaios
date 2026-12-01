# Documentation index

`docs/` mixes four kinds of material. Read the class label at the top of a
document before trusting it: **current docs** describe how things work now,
**architecture contracts** are enforceable rules, **runbooks/ADRs** are
procedures and decisions, and **point-in-time records** (evidence, reports,
campaign handoffs, masterplans) describe a moment or a program — they are
kept for provenance, not as a description of the current tree.

## Current operator and user docs

- [configuration.md](configuration.md) — environment variables and config files
- [cli.md](cli.md) — `koryphaios` admin CLI
- [UPDATES.md](UPDATES.md) — Tauri updater system and manifest flow
- [remote-instance.md](remote-instance.md) — headless remote Koryphaios instance
- [desktop-background-service.md](desktop-background-service.md) — installed backend as a background service
- [linked-devices.md](linked-devices.md) — device linking
- [compute-delegation.md](compute-delegation.md) — delegating compute across linked computers
- [model-sharing.md](model-sharing.md) — sharing models with a team
- [notes-workspace.md](notes-workspace.md) — notes, memory, and skills workspace
- [note-network.md](note-network.md) — associative note network
- [media.md](media.md) — images, video, audio, and speech
- [chat-forks.md](chat-forks.md) — forking chats from a finished point
- [git-workspace-selection.md](git-workspace-selection.md) — Git revision selection
- [computer-use.md](computer-use.md) — computer-use contract and security acceptance
- [ui-design.md](ui-design.md) — workbench UI design rules
- [agent-registry.md](agent-registry.md) — driving arbitrary ACP agents as `acp:<id>` providers
- [capability-providers.md](capability-providers.md) — dedicated capability providers
- [freebuff-cli.md](freebuff-cli.md) — Freebuff provider setup and live probe
- [opencode-cli.md](opencode-cli.md) — OpenCode CLI provider

## Architecture contracts and integrity rules

- [architecture/](architecture/) — transcript integrity, source control, provider lifecycle, remote capabilities, project identity, legacy retirement
- [prompt-caching.md](prompt-caching.md) — prompt-cache design source of truth
- [provider-integrity.md](provider-integrity.md) — credential/provider matching rules
- [api-contract.md](api-contract.md) — generated HTTP API surface
- [core-evaluation.md](core-evaluation.md) — deterministic regression gate and task evaluation
- [chat-isolation.md](chat-isolation.md) — chat workspace isolation model
- [provider-compatibility.md](provider-compatibility.md) — offline CLI adapter evidence inventory (no live support claims)

## Runbooks and ADRs

- [RELEASING_FROM_MAC.md](RELEASING_FROM_MAC.md) — the release runbook
- [secrets-rotation.md](secrets-rotation.md) — rotating the long-lived secrets
- [adr/](adr/) — architecture decision records

## Evaluation environment procedures

- [android-compose-native-avd.md](android-compose-native-avd.md) — running the Android Compose fixture on a macOS arm64 emulator
- [ios-swiftui-native-evaluator-plan.md](ios-swiftui-native-evaluator-plan.md) — iOS SwiftUI evaluator qualification status (point-in-time)
- [../native-qualification/](../native-qualification/README.md) — native desktop qualification fixtures and receipts (point-in-time evidence)

## Point-in-time records: evidence and reports

These documents capture a measurement or decision as of their date. They are
kept for provenance; verify against the tree before relying on specifics.

- [hardening-2026-08-09.md](hardening-2026-08-09.md) — native reliability hardening report
- [performance-stress-2026-10-21.md](performance-stress-2026-10-21.md) — harness stress investigation report
- [design-qa.md](design-qa.md) — onboarding/composer design QA record (referenced screenshots are gone)
- [cache-benchmarks/](cache-benchmarks/) — dated live cache benchmark runs

## Campaign and program documents

The V5 skill-library program and the universal caching plan are tracked in
handoff/masterplan documents. They carry status labels at the top describing
whether the program is active or the record is closed.

- [skill-library-v5-masterplan.md](skill-library-v5-masterplan.md) — the skill-quality program plan
- [skill-library-v5-execution-handoff.md](skill-library-v5-execution-handoff.md) — resumable execution handoff
- [skill-library-v5-blind-review-handoff.md](skill-library-v5-blind-review-handoff.md) — resumable blind-review handoff
- [skill-library-v5-source-synthesis.md](skill-library-v5-source-synthesis.md) — point-in-time source adoption record
- [cache-universal-masterplan.md](cache-universal-masterplan.md) — forward plan; implemented portions are documented in [prompt-caching.md](prompt-caching.md)
