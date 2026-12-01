# Native qualification evidence

**Status: point-in-time evaluation evidence and reusable fixtures — not a
living test suite.** Everything here supports the `desktop-electron-tauri`
V5 skill qualification (scenario `desktop-electron-tauri-full-task-2-individual`).
Receipts record runs as they happened; paths embedded inside receipt JSON are
historical locations (the fixtures previously lived under a root `.kory-tmp/`
directory before being consolidated here).

## Layout

- [`tauri-macos/`](tauri-macos/) — **reusable.** Real, executable Tauri v2
  arm64 fixture plus a packaged WebView-to-Rust IPC smoke test, with its own
  reproduction instructions in [tauri-macos/README.md](tauri-macos/README.md).
  It is deliberately a _partial_ qualification: it must never be used to set
  `nativeDeviceVerified` or `scenarioQualified`.
- [`vm-fixture/`](vm-fixture/) — **reusable.** Tauri v2 fixture used by the
  VM/Xvfb native drivers (`scripts/kory-vm-*-driver.sh`,
  `scripts/kory-tauri-native-driver.ts`). See
  [vm-fixture/README.md](vm-fixture/README.md) for the scorer contract —
  button labels, window-close semantics, and the confinement rules are
  load-bearing.
- [`linux-fixture-e0cad365/`](linux-fixture-e0cad365/) — **evidence.** The
  Linux/Xvfb fixture snapshot used for `receipts/linux-receipt-1.json`
  (that run recorded `passed: false` — the fixture did not build in the
  container). Retained so the receipt's failure detail stays checkable.
- [`receipts/`](receipts/) — **evidence.** Point-in-time qualification
  receipts (`linux-receipt-1.json`, `vm-receipt-1.json`,
  `vm-receipt-2.json`). They are immutable records, not gates.
- [`captures/`](captures/) — **evidence.** VM session screenshots paired
  with the VM receipts.

## Hygiene

Fixture `src-tauri/gen/` schemas and `target/` build output are Tauri/Rust
codegen — regenerable, never source — and are ignored at the repo level
(`**/src-tauri/gen/schemas/`, `**/src-tauri/target/`) plus
[.gitignore](.gitignore) in this directory for `.build/` and vendored
`node_modules/`.
