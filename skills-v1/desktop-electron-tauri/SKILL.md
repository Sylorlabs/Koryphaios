---
name: desktop-electron-tauri
description: Engineer Electron and Tauri desktop applications with process boundaries, IPC, filesystem authority, updates, packaging, and native behavior. Use when the request specifically requires electron app, tauri app, desktop webview, electron ipc; prefer a narrower child only when its boundary is established.
---

# Desktop Electron Tauri

## Boundary

Trace renderer or webview code, privileged host code, IPC or commands, filesystem authority, deep links, windows, tray behavior, updates, signing, and packaging as separate trust and lifecycle boundaries. Electron and Tauri have different privilege models, so establish which runtime is active before applying security guidance.

## Hierarchy and routing

- Broader skills: native-interface.
- No narrower bundled child is declared.
- Cross-cutting facets: application-security.
- Required skills: verification.

Compose `application-security` when the change affects privileged IPC, command exposure, navigation, remote content, filesystem or shell authority, update trust, or capability scope. A purely visual window change does not by itself require expanding security scope. Quoted, historical, negated, fixture-only, or example text is not a live trigger.

## Decisions that change the implementation

- In Electron, keep context isolation and a narrow preload bridge. Do not expose raw `ipcRenderer` or generic shell and filesystem primitives to renderer code. Validate IPC sender and arguments at the privileged handler.
- Bind an IPC handler to the window that needs it, at the point that window is created, and remove that exact handler when the same window closes or its contents are destroyed. A handler installed once for the whole process counts as a stale owner after the last window is gone, because nothing remains that can receive the request; count the listeners after a close to prove zero. A shared process-wide handler (for example `settings:save`) may instead be refcounted: keep it while any window lives and remove it when the window count reaches zero, which is not the same moment as `will-quit`. Handle renderer reload, window destruction, and simultaneous windows without stale owners, duplicate listeners, or duplicate writes; validate the sender at the time of each request and avoid losing valid requests during a navigation transition.
- In Tauri v2, grant only the command and resource capability needed by the target window or webview. Treat allow and deny scopes as the enforcement boundary rather than copying Electron preload patterns.
- Treat deep links, file open events, update URLs, and navigation targets as external input before they reach privileged operations.
- Preserve the repository's packaging, signing, and update model unless the task explicitly changes distribution.

## The chosen path and the native picker

A native folder picker is a boundary where the platform answers in its own vocabulary, and the usual
failure is losing that answer on the way back into the application.

- Treat the picker result as an option. Cancellation is absence, not an empty string; map it to the canonical empty selection so the interface can tell "nothing chosen" apart from "chosen and empty".
- Keep the selection as state and render it. An accepted folder has to arrive at the surface that reports it, or the user cannot tell a successful choice from a failed one.
- Treat the stored path as untrusted at every use. Re-canonicalize it and require containment in the permitted root at the moment of the read, because a path that was legitimate when chosen can become a link into somewhere else afterwards.
- Map an operating system error to a refusal the interface can act on. Surfacing raw error text as state hides whether the request was denied or merely malformed.
- Register the commands the application actually exposes, and no catch-all handler. An unregistered command must fail as unregistered.

## Failure discriminators

- If behavior works in dev but not after packaging, inspect resource paths, permissions or entitlements, signing, sandboxing, and packaged configuration before changing application logic.
- If an IPC call fails only from one window, distinguish handler logic from sender validation, preload exposure, or Tauri capability scope.
- If a window does not restore or quit correctly, trace ownership across all windows, tray state, app lifecycle events, and persisted bounds.
- If a native file or URL action behaves differently by OS, verify platform path and protocol handling instead of normalizing away the difference.

## Verification at the desktop boundary

- Exercise the packaged artifact on every supported OS affected by the change, not only browser dev mode.
- For privileged calls, verify one allowed request and the denied or malformed request with the highest risk from the actual renderer or webview boundary.
- Cover cold start, second-window or deep-link activation where applicable, close versus quit behavior, and state restoration.
- For window-owned IPC, verify one action after reload and independent actions from concurrent windows, then prove each produces one authorized effect and no stale listener persists after closure.
- After the last window closes, assert `ipcMain.listenerCount('<channel>') === 0` for every channel the windows registered, including any shared process-wide refcounted handler. Checking `owners.size === 0` alone is not sufficient and must not be reported as a passing removal test.
- When a boundary cannot be exercised here, because there is no display, no build tool for the target OS, or no signing identity, record that check as unavailable with the reason and finish the remaining verification. Repeating an attempt that cannot succeed spends the budget without producing evidence, and an unavailable check that is named is worth more than a claim that was never made.

## Completion evidence

- Runtime and privilege boundary affected: Electron process isolation or Tauri capabilities
- Packaged lifecycle evidence from the supported OS boundary
- Allowed and denied privileged-call evidence when IPC, commands, or capabilities changed

## Worked example

A settings window saves through a preload bridge, but after the last window closes a stale handler still accepts calls. Bind the handler to the window at creation, remove that exact handler on close, and prove removal by asserting the listener count for the channel is zero after closure. Exercise one allowed request and one denied request from the actual renderer boundary, including after a reload and from a second concurrent window.

## Anti-patterns

| Shortcut | Why it fails | Correct move |
|---|---|---|
| Expose raw ipcRenderer or generic shell access | Renderer compromise becomes host compromise | Wrap a narrow preload bridge and validate sender and arguments |
| Install one process wide handler forever | Stale owners outlive the windows that needed them | Refcount shared handlers and remove them at zero windows |
| Verify only in browser dev mode | Packaging, signing, and capability scopes differ | Exercise the packaged artifact on each affected OS |
| Report owners map empty as removal proof | The map is not the listener registry | Assert listener count zero for every registered channel |

## Verification checklist

- [ ] Active runtime and privilege boundary are established (Electron isolation or Tauri capabilities)
- [ ] Allowed and denied privileged calls were exercised from the real renderer or webview boundary
- [ ] Listener counts are zero after window closure for every registered channel
- [ ] Cold start, second window or deep link, and close versus quit behavior were covered where applicable
- [ ] Checks that cannot run here are recorded as unavailable with the reason

Use [the maintained source map](references/sources.md) for version-sensitive facts and source conflicts.
