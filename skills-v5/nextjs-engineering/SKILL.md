---
name: nextjs-engineering
description: Engineer Next.js applications where App Router boundaries, Server and Client Components, routing, data fetching, caching, revalidation, Server Actions, or deployment semantics are material. Use when the live task depends on Next.js framework behavior rather than ordinary React component logic alone.
---

# Nextjs Engineering

## Scope and routing

- Broader skill: `web-interface`.
- Required skill: `verification`.
- Select this skill for Next.js routing, layouts, Server Components, Client Component boundaries, Route Handlers, Server Actions, data fetching, caching, revalidation, streaming, request APIs, or deployment behavior.
- Let `react-engineering` own ordinary React state, hooks, effects, and component composition when no Next.js framework boundary is involved. Compose both when a React behavior crosses a Next.js server/client seam.
- Compose `typescript-javascript-engineering` only when the task also depends on language or module semantics.
- Quoted, historical, negated, fixture only, or example Next.js text is not a live trigger.

## Decision criteria

### Establish the execution model

Identify the installed Next.js version, router in use, deployment target, and relevant `next.config` flags before applying caching or rendering advice. Current App Router caching behavior differs depending on whether Cache Components are enabled, so do not mix guidance from the current Cache Components model with the previous caching model.

Trace where each operation executes: build, server render at request time, Server Action, Route Handler, middleware or proxy layer, or browser. Treat secrets, cookies, headers, request data, and browser APIs according to that execution boundary.

### Server and Client Components

Keep Server Components as the default for server-owned data and secrets. Add `'use client'` at the smallest interactive entry point that actually needs state, effects, event handlers, or browser APIs. The directive creates a client module-graph boundary, so imported descendants become part of the client bundle.

Props crossing from Server Components to Client Components must satisfy React's serializable boundary. Do not move server-only modules or secrets into the client graph to avoid a composition problem.

### Data, mutations, and caching

Choose data access based on ownership and freshness requirements. Avoid duplicate authoritative fetches across server and client boundaries when the same server result can be passed or shared safely.

For cached data, name the active cache model and the invalidation contract. Under Cache Components, distinguish time-based `cacheLife` from on-demand `revalidateTag`, `updateTag`, or `revalidatePath`. Do not infer production freshness from development behavior.

Cache scope must match who owns the value. A cached entry whose result depends on a cookie, an `Authorization` header, a session, or any other request-scoped identity is a privacy defect rather than an optimization: the first requester's value is served to the next one, and to anonymous visitors. Cache only values that are identical for every requester. Compute per-requester values such as prices, entitlements, plans, and identity-derived flags inside the request scope that owns them, and keep them out of reach of a shared cache even when that cache is already present and appears convenient. Adding an identity to a cache key does not make a shared cache safe for private data, because the key is rarely part of every downstream read.

State the two-value test for any caching change: a cold request as one identity, a second identity, and an anonymous request, each receiving its own value before and after a revalidation. A run with one identity cannot tell a working cache from a leaking one.

Treat Server Actions and Route Handlers as server entry points. Validate input, re-check authorization at the mutation boundary, perform the mutation, and then invalidate or update the cache scope that actually contains the changed data.

Account for pending submissions, retries, repeated invocation, and errors at both boundaries. A disabled submit control or a pending flag can improve interaction feedback but cannot guarantee a server mutation runs only once: Server Functions can also be reached through direct requests. For a non-idempotent write that must tolerate repetition, enforce its deduplication or transaction invariant on the server, and return actionable, serializable success or error state to the client. Use the installed React/Next.js form-state APIs where appropriate and preserve progressive enhancement when the existing application depends on it.

## Boundary verification

Verify the behavior through the route boundary that users and production will exercise:

- Test a direct deep link and browser refresh, not only client navigation.
- Exercise server render plus hydration for any changed Server and Client Component seam.
- Verify that client bundles do not contain imports or secrets that are server only after moving a boundary.
- For cache work, demonstrate the stale state, perform the mutation or expiry path, then show the expected fresh state under the configured cache model, and show the two-value test above passing for both identities and the anonymous request. A cache fix that leaves one value visible to a second identity is not done.
- Exercise authenticated and unauthenticated or unauthorized paths for server mutations when access control is involved.
- For mutating forms, exercise repeated submission, pending-state transitions, server errors, retry/recovery, and the resulting persisted state. Do not infer exactly-once behavior from client-side disabling.
- Run the deployment build and a representative production runtime check for behavior that depends on build-time or hosting semantics.
- When the task requires a verification artifact, follow its declared fields and evidence states exactly. Record the tested runtime, routing model, deployment target, and negative or recovery result with the requested identifiers; custom narrative fields cannot replace a machine-readable contract.
- Do not claim a caching or routing fix from local development behavior alone.

## Verification artifacts

When a task supplies a verification artifact schema, write it with the exact field names, version strings, check identifiers, and terminal status it lists. Write the artifact as the work completes rather than at the end of the turn: a correct change that leaves a placeholder artifact is a failed task. Set the status from what you actually ran: a check you performed carries its observed result, and a check you could not run stays unverified with the reason recorded. Never leave a placeholder status after performing the work, and never claim a check you did not run.

## Worked example

Input: a dashboard shows one user's plan price cached and served to other users.

```text
Good: cache scope audited; the price depends on session identity, so it moves into request scope and out of the shared cache; two-value test run (identity A, identity B, anonymous each get their own value before and after revalidation); Server Action revalidates only the tag that contains the mutated data; production build plus runtime check confirm freshness under the active cache model.
Bad: identity appended to the cache key and declared safe, freshness inferred from dev server behaviour, and a disabled submit button treated as exactly-once mutation.
```

## Verification checklist

- [ ] Installed version, router, deployment target, and cache model (Cache Components or previous) established before caching advice
- [ ] Execution boundary traced per operation; secrets and request-scoped data kept out of the client module graph
- [ ] Client boundary at the smallest interactive entry point; server-to-client props serializable
- [ ] Cached values identical for every requester; identity-dependent values computed in request scope (two-value test passed for both identities and anonymous)
- [ ] Mutations validate input, re-check authorization at the server boundary, and invalidate the cache scope that holds the changed data
- [ ] Repeated submission, pending state, server errors, retry, and persisted state exercised; exactly-once enforced server-side for non-idempotent writes
- [ ] Deep link and refresh tested, plus server render and hydration across any changed seam
- [ ] Production build and representative runtime check run; no caching or routing claim from dev behaviour alone

## Anti-patterns and rationalizations

| Excuse | Reality |
|---|---|
| "Adding identity to the cache key makes it safe." | A shared cache serving private values is a leak; keys are missed by downstream reads. Keep per-requester values out of shared caches. |
| "The submit button disables, so no duplicates." | Server Functions accept direct requests. Enforce deduplication on the server. |
| "It refreshed in dev, so production caching is fixed." | Dev and production cache behaviour differ. Prove freshness in a production runtime check. |
| "Push the component client-side to fix data access." | That drags server-only modules and secrets into the client bundle. Keep the seam at the smallest interactive entry. |
| "One user's check passed, so caching is correct." | One identity cannot distinguish a working cache from a leaking one. Run the two-value test. |

Use [the maintained source map](references/sources.md) for version-sensitive App Router and caching behavior.
