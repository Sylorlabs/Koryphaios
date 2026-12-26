---
name: native-interface
description: Design and implement native desktop or mobile interfaces using confirmed platform and toolkit conventions. Use when the target is a native app, desktop app, mobile app, iOS interface, Android interface, or another OS-level application surface rather than a browser or terminal UI.
---

# Native interface

Confirm the native platform, toolkit, supported OS versions, window or scene model, lifecycle, input methods, accessibility APIs, localization, scaling, and existing application components before editing. Preserve platform conventions unless a concrete user benefit justifies divergence.

For native visual anti-slop, start from the platform's information density, commands, display behavior, and user tasks rather than web-page composition. On desktop, cover windows, menus, shortcuts, keyboard-first operation, precision input, focus across active/inactive states, scaling, long sessions, and multi-window behavior where relevant. On mobile, cover touch, safe areas, virtual keyboards, rotation or window changes where supported, permissions, interruptions, navigation restoration, and constrained attention.

Keep lifecycle and interaction state explicit. Verify loading, empty, partial, disabled, destructive, success, failure, cancellation, background/foreground transitions, restoration, resize or display changes, and supported alternate inputs in the real runtime or a faithful platform simulator. Do not substitute browser screenshots for native verification.

For a desktop operations surface, record evidence per state, not as one sweep claim: at every size and scale in the required matrix, assert that each frame is inside the window, the primary control is visible, and status text does not overlap other controls; read back first responder (or the platform focus owner) and state-gated commands per state; and prove restoration with a relaunch round trip. If your own capture sweep disagrees with an independent bounds or visibility check, treat the independent check as the result, fix the layout, and rerun; never report "all fit" from captures alone. List checks you could not observe (for example a confirmation dialog or a live activation cycle the harness cannot drive) under an explicit unverified heading with the concrete reason, and hash the evidence artifact; an empty unverified list beside a failing check forfeits the verification claim.

Give every lifecycle state its own truthful status text. A cancelled job must not
still read as running, a disabled surface must not report progress it is not
making, and a restored job must not be indistinguishable from a fresh success,
because the status line is the user's only evidence of what the job is doing. Two
states that share a sentence are one state to the reader. Measured example: a
desktop operations window whose cancelled state printed "Running: cancellation
requested", whose disabled state printed the running text, and whose recovered
state printed "Job complete" left the user unable to tell a stopped job from a
live one, even though the cancel button was correctly disabled.

When the evaluator supplies an immutable shell and the deliverable is one model
file, read that boundary as part of the platform contract. Editing the shell to
make the window fit, or adding the missing element there, moves work outside the
part that gets measured.

Scope native evidence to the inspected application, platform, toolkit, and
states. AppKit/WindowServer accessibility observations and compositor captures
can establish evidence for the inspected macOS app and state when their source
and hashes are recorded; they do not by themselves establish Electron/Tauri
behavior, another native toolkit, device behavior, or full task qualification.

## Worked example

Input: a desktop operations window with a long-running job and a cancel control.

```text
Good: per-state evidence at every size and scale in the matrix; each lifecycle state gets its own truthful status text (running, cancelling, cancelled, recovered-distinct-from-fresh-success); primary control visible and non-overlapping in every frame; restoration proven by a relaunch round trip; unobservable checks listed under an explicit unverified heading with the reason.
Bad: one capture sweep claiming "all fit" while cancelled still reads running, disabled prints the running text, and restored prints "Job complete".
```

## Verification checklist

- [ ] Platform, toolkit, OS versions, lifecycle, input methods, and existing components confirmed before editing
- [ ] Platform conventions preserved or divergence justified per benefit; no web composition imported by default
- [ ] Desktop: windows, menus, shortcuts, keyboard-first operation, focus across active/inactive states, scaling, multi-window behaviour checked where relevant
- [ ] Mobile: touch targets, safe areas, virtual keyboard, rotation/resize, permissions, interruption and restoration checked where relevant
- [ ] Loading, empty, partial, disabled, destructive, success, failure, cancellation, and background/foreground states each verified with distinct truthful status text
- [ ] Evidence from the real runtime or a faithful simulator; browser screenshots never substituted for native verification
- [ ] Per-state bounds, visibility, focus-owner, and state-gated command read-backs recorded; independent check wins over a disagreeing capture sweep
- [ ] Unobservable states listed explicitly with reasons; evidence artifacts hashed; evidence scoped to the inspected app, toolkit, and states

## Anti-patterns and rationalizations

| Excuse | Reality |
|---|---|
| "The screenshots look right, so states are correct." | Captures can hide wrong status text and focus. Read back state text, focus owner, and gated commands per state. |
| "Cancelled and running can share a status line." | Two states sharing one sentence are one state to the reader. Give each state its own text. |
| "Web layout patterns will modernize it." | Native surfaces follow platform density, commands, and input models. Import web composition only with a concrete benefit. |
| "Tested on one toolkit, so native is covered." | Evidence scopes to the inspected app, platform, and toolkit. Other toolkits need their own checks. |
| "The shell needed a tweak to fit." | An immutable shell is part of the contract; editing it moves work outside what is measured. |

[Sources](references/sources.md).
