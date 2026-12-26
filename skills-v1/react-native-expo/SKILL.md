---
name: react-native-expo
description: Engineer React Native and Expo applications across JavaScript, native modules, navigation, lifecycle, offline, and platform behavior. Use when the request specifically requires react native, expo app, expo router, native module expo; prefer a narrower child only when its boundary is established.
---

# React Native Expo

## Boundary

Confirm Expo SDK, routing model, supported platforms, native dependencies, development-client requirements, and EAS runtime compatibility before changing an Expo or React Native application. Keep JavaScript state, native module lifecycle, permissions, app state, deep links, safe areas, keyboard behavior, and over-the-air update compatibility explicit.

## Hierarchy and routing

- Broader skills: native-interface.
- No narrower bundled child is declared.
- Required skills: verification.

Use this skill for React Native and Expo application behavior. Compose platform-native skills when the task crosses into custom Swift, Objective-C, Kotlin, or Java code. Quoted, historical, negated, fixture-only, or example text is not a live trigger.

## Decisions that change the implementation

- Determine whether the change is JavaScript-only or changes native code, native configuration, permissions, or bundled libraries. A native change requires a matching native build or development client.
- Treat Expo Go as a fixed native runtime with a limited library set. Do not use it as proof for a custom native module or production native configuration.
- Keep EAS Update `runtimeVersion` aligned with native compatibility. A build must not receive an update whose JavaScript expects incompatible native code.
- Preserve platform-specific behavior when iOS and Android contracts differ. Do not hide meaningful differences behind a shared abstraction that cannot express them.
- Resolve deep-link and Expo Router identity against the actual route tree before changing navigation state or URL handling.

## Failure discriminators

- If JavaScript works in Expo Go but a development build fails, inspect native dependency installation, config plugins, rebuild state, and platform permissions before rewriting JS logic.
- If an OTA update fails only on older installed builds, compare `runtimeVersion` and native dependency changes before changing update code.
- If behavior differs by platform, separate React state from native lifecycle, permission, keyboard, safe-area, and OS API behavior.
- If a deep link works on warm launch but not cold launch, inspect route readiness and initial URL handling rather than only navigation actions.

## Verification at the React Native boundary

- Use a development build, or a build that resembles production, whenever the changed path depends on native libraries or configuration.
- Exercise cold start, background and foreground, deep link, offline state, and permission denial when relevant to the feature.
- Verify both iOS and Android when the shared code path claims cross platform behavior.
- For OTA changes, verify the intended update is accepted by compatible runtimes and excluded from incompatible native builds.
- Distinguish evidence from Expo Go, a development build, a simulator or emulator, and a physical device in the result.

## Runtime readiness and evidence discipline

- Before a native verification claim, record the Expo SDK, build type, platform, exact simulator/emulator or device identity, and the observed readiness result. A tool probe only establishes tool/device availability; it does not establish AppState, safe-area, keyboard, lifecycle, permission, or rendered interaction behavior.
- If the required simulator, emulator, device, native build, or development client is unavailable, report that check as unavailable and keep source-level, static, or simulated observations separate. Do not convert a successful JavaScript test, package install, or host-tool version probe into native-runtime evidence.
- Treat iOS and Android readiness independently. A missing `simctl`/booted iOS simulator does not explain Android behavior, and a missing `adb`/connected Android target does not explain iOS behavior.
- For lifecycle, safe-area, keyboard, permission, and rendered-layout claims, retain the runtime receipt or test output that observed the behavior, including the target identity and build lineage. Without that receipt, describe the behavior as unverified.

## Completion evidence

- Expo SDK, native-runtime, and platform assumptions affected
- Development or production-build evidence for native-dependent paths
- OTA runtime-compatibility and cross platform evidence when those contracts changed

## Worked example

An over-the-air update ships new JavaScript that imports a native module added in the same release. Users on the previous installed build receive the update and crash at startup.

- Diagnosis first: compare `runtimeVersion` and native dependency changes. The JS expects native code that older builds do not have.
- Fix shape: bump `runtimeVersion` for the native change so only compatible builds receive the update, and verify the intended update is accepted by compatible runtimes and excluded from incompatible ones.
- Evidence distinction: JavaScript passing in Expo Go proves nothing here. Expo Go is a fixed native runtime with a limited library set, so the native path needs a development build or a production-like build.

Cold-start variant: a deep link works on warm launch but fails cold. Inspect route readiness and initial URL handling before changing navigation actions.

## Anti-patterns

| Excuse | Reality |
|---|---|
| "Works in Expo Go, so native behavior is verified" | Expo Go cannot prove custom native modules or production native configuration. Use a development build for native paths. |
| "Hide the platform difference behind one abstraction" | Meaningful iOS and Android contract differences must stay expressible. Do not flatten them away. |
| "OTA update failed, rewrite the update code" | Compare `runtimeVersion` and native changes first. Update-code rewrites miss runtime incompatibility. |
| "Simulator unavailable, general failure explains both platforms" | iOS and Android readiness are independent. A missing simctl result says nothing about Android behavior. |
| "JS tests pass, lifecycle behavior is covered" | A tool probe proves availability only. AppState, safe-area, keyboard, and permission behavior need a runtime receipt for the exact target. |

## Verification checklist

- [ ] Expo SDK, build type, platform, and exact simulator, emulator, or device identity recorded
- [ ] JavaScript-only versus native change classified before choosing the build evidence
- [ ] `runtimeVersion` aligned with native compatibility for every OTA change
- [ ] Development or production-like build used for native-dependent paths
- [ ] Cold start, foreground and background, deep link, offline, and permission denial exercised where relevant
- [ ] Both platforms verified when shared code claims cross-platform behavior
- [ ] Unavailable targets reported as unavailable, with source-level observations kept separate

Use [the maintained source map](references/sources.md) for facts that are sensitive to the version in use and source conflicts.
