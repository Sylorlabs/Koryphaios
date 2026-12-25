---
name: ios-swiftui
description: Engineer iOS and SwiftUI apps with correct state ownership, NavigationStack identity, scene lifecycle, task cancellation, persistence, Dynamic Type, and VoiceOver. Use when the request involves SwiftUI views, UIKit bridges, iOS navigation, or scenePhase behavior; use swift-engineering for language or concurrency semantics alone.
---

# Ios Swiftui

## Boundary

Model the source of truth for state, along with environment dependencies, navigation identity, scene lifecycle, task cancellation, persistence, and UIKit bridges explicitly. SwiftUI view state follows view lifetime and is not automatically durable application storage. Use platform controls and accessibility semantics unless a custom interaction has a demonstrated requirement.

## Hierarchy and routing

- Broader skills: native-interface.
- No narrower bundled child is declared.
- Required skills: verification.

Use this skill when the live task is specifically iOS, SwiftUI, UIKit integration, or Apple mobile lifecycle. Use `swift-engineering` alongside it when the core problem is language or concurrency semantics rather than UI lifecycle. Quoted, historical, negated, fixture only, or example text is not a live trigger.

## Decisions that change the implementation

- Place mutable UI state at the lowest stable owner shared by the views that need it. Do not duplicate a source of truth solely to simplify binding.
- Distinguish transient view state from durable model or persistence state. Recreating a view may legitimately recreate its local state.
- Give navigation destinations stable model identity. Avoid using transient view position or newly generated IDs as restoration identity.
- Tie asynchronous work to an owner whose lifecycle matches the work and handle cancellation when that owner disappears.
- Respect safe areas, Dynamic Type, localization, reduced motion, focus behavior, and VoiceOver semantics before replacing a platform control with a custom surface.

## Navigation and asynchronous detail state

- For a `NavigationStack` detail identified by a stable model ID, use a `.task(id: itemID)` scoped to identity or an explicitly cancelled owned task instead of launching detached loads in `onAppear` or `body`. Revisit, back navigation, and changing IDs must invalidate the previous request; a retry must issue a fresh generation.
- Cancellation is cooperative: an HTTP client or fake delayed loader may still return after cancellation. Capture the requested ID and a generation/token; on the main actor, verify the task was not cancelled **and** that the captured ID/generation still owns the displayed state before publishing success or error. Never let an old success overwrite the new screen, or an old failure clear its loading state. Run that same ownership check before mutating any published state, including setting `loading`: a task that starts late for a departed ID must not touch the active screen at all. Keep retry tokens at view or scene scope, not in shared model state that another destination can bump.
- Compile against the iOS simulator SDK, not the host macOS toolchain. SwiftUI and UIKit types resolve only through `xcodebuild -scheme <scheme> -destination 'platform=iOS Simulator,id=<UDID>' build`, or through `swiftc -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" -target arm64-apple-ios18.0-simulator`. A bare `swiftc` or `swift build` compiles against the macOS SDK and fails on correct SwiftUI code with missing modules, which reads as a defect that is not there.
- Edit only the sources the task names. A second feature's source and every fixture support file or test bundle belong to the evaluator: do not locate, read, or tune to evaluator oracle tests outside the workspace, and never write them; derive behavior from the task contract, and treat matching an oracle literally as no evidence. When a macro expansion or a sandbox flag blocks the build, change the invocation and build in a scratch directory instead of editing a shared file.
- A failing build or a failing XCTest oracle means the delivery is unfinished. Do not offer a typecheck failure as a caveat beside a claimed fix: either the pinned simulator build and its native test run pass, or the change is incomplete and must say so.
- Model loading, success, offline error, and retry as explicit states with current item identity. Restore only stable, serializable navigation identity after process relaunch; reload transient data and do not resurrect a cancelled task. Verify accessibility labels and focus in loading/error/recovered states, not just the happy path.

## Document and scene ownership

- For a multiwindow editor, place the editable draft and focus/selection state inside the owning `WindowGroup`/document scene, with the document ID as its stable identity. A global singleton may coordinate immutable shared metadata or persistence, but cannot own one mutable draft, pending save, focus target, or undo history for every window.
- Keep durable document content and revision records in a store keyed by document (`DocumentGroup`/`FileDocument` or an equally explicit persistence boundary). Serialize saves for the same document, commit atomically where feasible, and preserve a dirty draft and actionable error when disk writes fail. Reopen a discarded scene from its own persisted document; do not infer durability from `@State`, `@SceneStorage`, or an in memory singleton.
- Scope undo operations to the correct document/scene and record the state transitions they invert; undo in one window must never mutate another document. Confirm concurrent scenes keep independent draft, undo, focus, autosave, and recovery lifecycles, including after process termination. Give each scene its own draft, pending-save, and failed-save state created in that scene's initializer (for example a per-scene `@StateObject`), route autosave through a task keyed to the draft text with a scene-phase flush, and keep undo, focus, and retry save-scoped, so a failed save in one window cannot leak into another.

## Failure discriminators

- If state resets unexpectedly, determine whether the view identity changed, the owner moved, or persistence was incorrectly assumed before adding a global store.
- If navigation duplicates or pops unexpectedly, inspect destination identity and path mutation before rewriting the navigation stack.
- If work continues after leaving a screen, inspect task ownership and cancellation before adding manual flags.
- If behavior differs only on device, isolate hardware, entitlement, permission, background execution, and UIKit bridge assumptions from pure SwiftUI state.

## Verification at the iOS boundary

- Exercise cold launch, background and foreground transitions, and the relevant `scenePhase` changes when lifecycle is material.
- Test navigation restoration and repeated presentation for changes that are sensitive to identity.
- Verify keyboard and focus, large Dynamic Type sizes, and accessibility semantics for changed interactions.
- Use a physical device for camera, sensors, push, background modes, or other hardware and entitlement claims. Simulator evidence is sufficient only for behavior it faithfully implements.
- Cover permission denial and offline or interrupted state where the changed feature depends on them.
- For cancellation bugs, deliberately finish the older request after navigating to a newer ID; assert that its data, error, and loading transitions are ignored. Repeat after cancellation/revisit, app background/foreground, and recovery from offline to retry.
- For document bugs, open two actual iPad windows, edit and undo separately, inject save failure, discard/reopen one scene, terminate/relaunch the process, and independently check persisted document bytes/revisions. Exercise hardware keyboard focus and large Dynamic Type in each window.
- Preserve native simulator identity, Xcode build/test result bundles, per test status and attached rendered captures when claiming native interaction. XCTest accessibility tree checks do not by themselves prove spoken VoiceOver output; distinguish these claims explicitly.

## Completion evidence

- State and navigation ownership affected by the change
- Lifecycle and accessibility evidence for the changed interaction
- Device evidence for hardware, entitlement, permission, or background claims, with device only gaps stated explicitly

## Worked example

Input: a NavigationStack detail screen whose item ID changes while a load is in flight. Shape that satisfies this skill:

```swift
// Scoped to identity: changing the ID cancels the previous load.
.task(id: item.id) {
    loading = true                       // only after the ownership check below passes for this ID
    let requestedID = item.id
    let generation = token.next()
    do {
        let value = try await loader.load(requestedID)   // may still return after cancellation
        guard !Task.isCancelled, requestedID == item.id, generation == token.current else { return }
        state = .loaded(value)           // a late old success must not overwrite the new screen
    } catch {
        guard !Task.isCancelled, requestedID == item.id, generation == token.current else { return }
        state = .failed                   // a late old failure must not clear the new loading state
    }
}
```

Build proof uses the simulator SDK, not the host macOS toolchain: `xcodebuild -scheme <scheme> -destination 'platform=iOS Simulator,id=<UDID>' build`. A bare `swift build` failure on correct SwiftUI code is SDK mismatch, not a defect.

## Verification checklist

- [ ] Single source of truth placed at the lowest stable owner; transient view state separated from durable persistence
- [ ] Navigation destinations carry stable model identity; restoration uses only stable serializable identity
- [ ] Async work scoped to its owner with cancellation; the ownership and generation check runs before any published-state mutation, including loading
- [ ] Simulator-SDK build (xcodebuild or simulator swiftc) passes; a failing build or XCTest means the delivery is unfinished, not a caveat
- [ ] Safe areas, Dynamic Type, reduced motion, focus, and VoiceOver semantics verified in loading, error, and recovered states
- [ ] Multiwindow work keeps draft, undo, focus, autosave, and recovery per scene, proven with two real windows, save-failure injection, and relaunch
- [ ] Hardware, entitlement, permission, or background claims backed by a physical device, with simulator-only gaps stated explicitly

## Anti-patterns and rationalizations

| Excuse | Reality |
|---|---|
| "Just launch the load in onAppear." | Detached loads outlive the screen and race identity changes. Scope with .task(id:) or an explicitly cancelled owned task. |
| "Add a global store so state stops resetting." | First determine whether view identity changed, the owner moved, or persistence was wrongly assumed. A global store hides the actual fault. |
| "The build fails with missing modules; the code must be wrong." | A bare swiftc or swift build targets the macOS SDK. Compile against the iOS simulator SDK before diagnosing. |
| "Offer the typecheck failure as a caveat beside the fix." | A failing pinned simulator build means the delivery is unfinished. Fix it or say so plainly. |
| "XCTest accessibility checks prove VoiceOver works." | Accessibility tree checks do not prove spoken output. Distinguish the claims explicitly. |

Use [the maintained source map](references/sources.md) for version sensitive facts and source conflicts.
