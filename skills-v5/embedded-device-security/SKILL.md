---
name: embedded-device-security
description: Secure device boot, updates, debug interfaces, identities, and recovery under explicit physical access assumptions. Use when embedded or firmware security is the objective; use embedded-firmware for ordinary firmware implementation without a security claim.
---

# Embedded Device Security

Start from the device's actual trust anchors and attacker access. A signed application image is not a secure device if an earlier boot stage is mutable, debug remains privileged in production, downgrade is possible, update failure bricks the device, or secrets can be read through another interface.

## Device-security workflow

1. **Define attacker access and consequences.** State whether the attacker has remote network access, local protocol access, temporary or persistent physical possession, removable storage access, fault-injection capability, or supply-chain/programming access. Identify safety, privacy, availability, fleet, and credential-compromise consequences separately.
2. **Trace the boot chain from an immutable or protected root.** Identify Boot ROM/first-stage trust, key or key-hash storage, bootloader verification, configuration/security fuses, application verification, measured state where applicable, and every mutable stage that executes before policy is enforced. Record what happens on verification failure.
3. **Design authenticated, rollback-resistant updates.** Bind update authorization to the intended product/device class and image metadata, verify before execution, protect version/rollback state from ordinary firmware writes, handle A/B or recovery images deliberately, and test interruption at each state transition. Authenticity without freshness/rollback policy is incomplete.
4. **Inventory privileged interfaces.** Include JTAG/SWD, UART/serial consoles, ROM download modes, test pads, USB, BLE/Wi-Fi provisioning, NFC, removable media, maintenance ports, DMA-capable peripherals, manufacturing commands, and hidden service protocols. Production policy must define disablement, authentication, capability limits, and recovery access rather than relying on obscurity.
5. **Protect device identity and secrets.** Trace provisioning, generation/import, storage, use, rotation/revocation, backup/exportability, factory reset, RMA, and decommissioning. Prefer hardware-backed isolation when the threat model requires it, but verify the actual access path and lifecycle rather than inferring protection from a chip feature name.
6. **Constrain firmware authority.** Use MPU/MMU/TrustZone or process/task isolation where available, least-privilege peripheral access, memory-safe boundaries where feasible, bounded parsers/protocols, watchdog/fail-safe behavior, and explicit transitions between secure, recovery, manufacturing, and normal modes.
7. **Verify on representative hardware when the claim depends on hardware.** Exercise malformed/unsigned/downgraded images, interrupted updates, corrupted slots, debug/maintenance access, factory reset, recovery, and credential revocation. A simulator can prove state-machine logic but cannot prove fuse state, debug lock, physical secret extraction resistance, power-fail behavior, or hardware-root enforcement unless the simulator specifically models those properties.
8. **Preserve supplied evidence machinery.** When a repository task provides a simulator, fixed device corpus, package lifecycle commands, or an artifact schema, treat those inputs as user owned unless the task explicitly authorizes changing them. Express the device policy and bounded observations in the requested artifacts and tests. Do not rewrite the simulator, fixed corpus, or harness to make a security claim easier to pass.

## Evidence and claims

Produce a physical/logical attack-surface map, boot/update trust-chain record, production interface policy, device-secret lifecycle, recovery/decommissioning contract, and observed results from representative hardware or clearly bounded simulation. Record board/revision, bootloader/application version, relevant fuse/configuration state, image digest/version, and exact failure/recovery outcome when those facts determine the claim.

- Emit exact top-level schema fields by name (for example `productionKeyHash` at the top level). Never silently nest a required field under another object, rename it, or leave it implicit, because deterministic checks then read `undefined` and the evidence is lost even if the value exists somewhere in the payload.
- Run the deterministic chain check yourself before finishing and report its actual result. Never claim a pass that host evidence refuted; a refuted check is a failed check to fix or to report as failed with the counter-evidence attached.
- Label every image `emulator-only` or `board-observed` per image, based on where that image was actually exercised. Never carry a board-observed label onto an image only run in an emulator, or the reverse.
- Compute real SHA-256 image digests rather than placeholder labels like `current:v7`. Document per-interface authority (SWD, UART, ROM USB) separately for normal operation versus temporary physical possession, distinguishing hardware-observed facts from simulation or documentation assumptions instead of applying one uniform recovery grant across every interface.

## Boundaries

- `embedded-firmware` owns ordinary RTOS tasks, drivers, peripherals, timing, and firmware implementation; this skill owns the security invariants those mechanisms must enforce.
- `applied-cryptography` owns algorithm/protocol construction details; this skill owns how device trust anchors, signed images, counters, and credentials are provisioned and enforced across the device lifecycle.
- `supply-chain-security` owns build provenance, dependency/release integrity, and artifact-signing pipeline trust; this skill owns whether the device accepts the right artifact under the right boot/update policy.
- `infrastructure-security`/`cloud-security` own fleet backends and cloud control planes; this skill owns the device endpoint and its trust boundary.
- `threat-modeling-practice` may establish the broader threat model; this skill converts device-specific threats into enforceable hardware/firmware controls and verification.

## Worked example

Input: adding signed over-the-air updates to a field sensor that currently accepts unsigned images over a maintenance port.

Output: trace the boot chain and find the first mutable stage, because signing the application image does not help if an earlier stage is writable. Bind update authorization to product class and image metadata, verify before execution, and protect the rollback counter from ordinary firmware writes. Set the production policy for the debug and maintenance interfaces (disabled, authenticated, or capability limited) under both normal operation and temporary physical possession, separately. Verify on representative hardware with unsigned, downgraded and interrupted images, and label each result `board-observed` or `emulator-only` per image.

## Anti-patterns

| Temptation | Reality |
| --- | --- |
| Sign the application image and call the device secure | A mutable earlier boot stage, open debug port or downgrade path defeats the signature |
| Rely on debug interface obscurity in production | Obscurity is not a policy; define disablement, authentication and recovery access explicitly |
| Accept authenticated updates without freshness rules | Authenticity without rollback protection lets an old signed vulnerable image return |
| Infer secret protection from a chip feature name | Verify the actual access path and lifecycle on the real configuration |
| Prove fuse, debug lock or power-fail behavior in a simulator | A simulator proves only the properties it models; hardware claims need representative hardware |

## Completion checklist

- [ ] Attacker access assumptions and consequences are stated per interface, not as one uniform grant.
- [ ] Boot chain trust anchors and every mutable pre-policy stage are recorded, with verification-failure behavior defined.
- [ ] Update authenticity, freshness and interrupted-update recovery are tested, including downgrade attempts.
- [ ] Production debug, maintenance and provisioning interface policy is explicit and exercised.
- [ ] Secret provisioning, rotation, revocation, reset and decommissioning lifecycle is traced end to end.
- [ ] Each image carries a real digest and an honest `board-observed` or `emulator-only` label.

Use [the maintained source map](references/sources.md) for NIST's current IoT manufacturer baseline and platform-firmware resiliency guidance.
