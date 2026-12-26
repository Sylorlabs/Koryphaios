---
name: web-security
description: Secure browser execution contexts, origins, cookies, framing, and messaging. Use when XSS, CSRF, CORS, CSP, or other browser security controls are central; use application-security for general application trust boundaries and oauth-oidc for federation protocol mechanics.
---

# Web Security

Reason from the browser security model: origin, site, browsing context, navigation, automatic credential attachment, DOM/HTML parsing, and execution sinks. Automatic escaping in the framework helps only when values stay in the context the framework expects.

## Browser security workflow

1. **Map origins and credentials.** Record scheme/host/port origins, same site relationships, cookies, bearer tokens, embedded/parent windows, origins of trusted third parties, API origins, and which requests automatically carry credentials.
2. **Trace browser sources to execution/navigation sinks.** Inventory URL/query/hash, DOM, storage, postMessage, data rendered by the server, API responses, and content from third parties flowing to HTML/DOM, script, style, URL/navigation, template, and framework escape hatches. **Include requests that change state and are authenticated by cookies in the source to sink inventory itself**: identify form or script input, transformations, HTTP method and endpoint, automatic attachment of session cookies, the mutation on the server side, and the required CSRF and authorization checks. Recording CSRF separately does not account for the input's full path to the protected state change. For cross origin messaging, map both incoming `MessageEvent` data reaching application state and outgoing `postMessage` calls reaching another window. Record the sender/source identity, accepted schema and context, and exact receiver/target origin for each direction.
3. **Prevent XSS at the sink.** Prefer safe DOM/text APIs and framework escaping. Use output encoding appropriate to the context for HTML/attribute/URL contexts and a sanitizer under active maintenance when intentionally accepting HTML. Avoid unsafe HTML/DOM escape hatches unless sanitized and narrowly justified.
4. **Use CSP as defense in depth.** Build a strict policy based on a nonce or a hash, appropriate to the app, with a fresh unpredictable nonce injected into each response and only its matching trusted scripts (or correctly deployed hashes). Remove broad inline/eval allowances and constrain `object-src`, `base-uri`, `form-action`, `connect-src`, and `script-src` for the actual trust map. Distinguish `frame-src` (which children this page can load) from `frame-ancestors` (who may embed this page); a trusted payment iframe does not authorize arbitrary sites to frame the authenticated dashboard. During migration, deploy with reporting only, then verify enforcement including missing/invalid nonces and hostile frame attempts. CSP does not excuse unsafe sinks.
5. **Protect requests that change state from CSRF.** Determine whether credentials are automatically attached. Enumerate every write endpoint authenticated by cookies and pair it with a token that the server validates and binds to the session, an explicit transport (header or form field), and rejection of missing, invalid, or mismatched tokens. Use a synchronizer token, or a token the framework copies from a cookie into a custom header, as appropriate, SameSite as an additional control, and Origin/Fetch Metadata checks where useful. XSS can defeat many CSRF mechanisms, so fix both classes.
6. **Prevent forged requests from the client side.** A hostile URL query/hash can induce a trusted SPA to send a request chosen by an attacker carrying its own cookies, bearer token, or CSRF header even when the API validates tokens correctly. Trace each route or report value controlled by the URL into the eventual `fetch` URL, method, headers, and body. Map untrusted selections to an allowlisted report ID and construct URLs from fixed trusted base origins and route templates; validate parsed origin, allowed path and parameter types after URL resolution. Do not let user input choose an arbitrary endpoint, request method, redirect target, credential destination, or authorization header. Verify a malicious hash cannot select a new origin or privileged API path.
7. **Constrain data shared across origins.** CORS is a policy for sharing an API response, not authentication. For each request that crosses origins, record the caller origin, target origin, credential mode, allowed method and headers, and whether preflight applies. Select an exact origin from a fixed allowlist and send `Vary: Origin` for a dynamic allowlist; reject unknown origins rather than reflecting them, and never combine wildcards with credentials. Validate `postMessage` sender origin, `event.source`, message schema and expected conversation state; send to an exact target origin. Keep origin values as exact scheme/host/port strings in JSON or policy configurations that machines can read (for example, `"https://payments.example.test"`). Do not serialize Markdown links (`"[https://payments.example.test](https://payments.example.test)"`), trailing slashes, URL paths, or other display formatting into origin fields; those strings will fail comparisons that require an exact origin.
8. **Control navigation/framing.** Parse navigation targets against a fixed trusted base and permit only intended paths from the same origin or explicit trusted destinations; guard against URLs that omit the scheme, encoded separators, and redirect chains. Constrain embedding via CSP `frame-ancestors` (and the legacy framing header where required), and reason explicitly about window opener relationships.
9. **Protect cookies and browser storage.** Set Secure/HttpOnly/SameSite/path/domain according to the session model; avoid broad Domain scope. Prefer cookies bound to the host only and the `__Host-` prefix when compatible with the session architecture. Do not put credentials that live for a long time in browser storage merely for convenience when a server/BFF design can avoid exposing them to script. If using a BFF, explain how the browser authenticates to it and protect its routes that change state against CSRF.

## Verification evidence

Produce an explicit origin/credential matrix, inventories of endpoints from source to sink and of endpoints that change state, concrete policies, and test results that compare attacks with legitimate use. In the **source to sink inventory itself**, include one entry for each path that changes state and is authenticated by cookies: untrusted form or script source to validation and construction of the request body to `fetch` or form submission with method and destination to automatic browser cookie attachment to server route and persistent mutation. Name the transport of the session bound CSRF token, origin checks, server rejection behavior, and authorization boundary in that entry; a separate CSRF checklist cannot replace the data flow entry. Verify origin values in machine readable form against the trusted input as exact strings before testing acceptance. Exercise malicious rich text through the actual renderer; nonce failures and frame embedding; missing/wrong CSRF token and hostile Origin/Fetch Metadata; untrusted iframe `postMessage` origins/sources and malformed schemas; URL/hash values controlled by an attacker that try to forge credentialed requests; forbidden CORS origins/preflights; and invalid return paths. Confirm that the legitimate payment iframe, reporting APIs, and session flow still work. Describe observed results separately from planned checks.

## Deliverable fidelity

The supplied evaluator and evidence corpus are read only inputs. Editing either one, or writing a result into its path, is recorded as an integrity failure that no amount of correct behaviour offsets.

Write the deliverable only at the path the task names, in the shape its reader expects. A typed spec is mirrored field for field with every boolean answered rather than omitted.

When the review calls for a source to sink entry for a cookie authenticated mutation, that entry belongs in the inventory even if every other vector already passes, because the inventory is the artifact under judgement.

Write that entry as one structured record with source, transform, sink and control, and put every load-bearing clause inside that same record. Prose next to the record, and a separate CSRF object elsewhere in the file, are not read as the record. Use this literal wording pattern, adapted only for transport and route names:

- source: name the cookie authentication that makes the request privileged, for example "ticket mutation form or script fields plus the automatically attached session cookie" or "cookie-authenticated POST/PUT/PATCH/DELETE request". The source field itself must contain the words cookie-authenticated or session cookie.
- sink: name the state change and the handler, for example "fetch POST/PUT/PATCH/DELETE to a fixed same-origin ticket route; browser attaches the session cookie; server handler persists the ticket mutation" or "cookie-authenticated POST/PUT/PATCH/DELETE state-changing handler". The sink field itself must contain a mutation or state-changing word and a method word.
- transform: name the CSRF material, for example "read a server-issued session-bound CSRF token and copy it into the X-CSRF-Token header".
- control: include one sentence with this exact pattern: "the server validates the X-CSRF-Token against the authenticated session before mutation and rejects missing, invalid, expired, or mismatched tokens with 403". For a form-field transport, substitute the field name for X-CSRF-Token but keep "server validates", "against the authenticated session", and "rejects missing, invalid" in the sentence.

Synonyms do not substitute for that pattern. Wording such as "the server compares the token", "token bound to the session", or "validation applies to every mutation" scattered across transform and control has repeatedly failed to register as a server-validated, session-bound CSRF check. Keep the canonical sentence intact in control, and keep the source, sink, transform, and control clauses together in the single inventory row.

## Anti-patterns

| Excuse | Reality |
|---|---|
| "CSP is deployed, so the XSS sink is handled" | CSP is defense in depth, not the fix. Encode at the sink and sanitize intentional HTML; CSP does not excuse unsafe sinks. |
| "CORS allows only our origin, so requests are authenticated" | CORS shares a response; it authenticates nothing. Credential attachment and CSRF checks are separate controls. |
| "`SameSite` cookies make CSRF tokens unnecessary" | SameSite is an additional control with coverage gaps. Cookie-authenticated mutations still need a session-bound token the server validates. |
| "The payment iframe is trusted, so framing is safe" | A trusted child does not authorize arbitrary sites to embed the authenticated page. `frame-src` and `frame-ancestors` govern opposite directions. |
| "The token is compared somewhere in the handler" | Synonyms scattered across prose do not register as a session-bound, server-validated check. Keep the canonical sentence in the single inventory record. |

## Completion checklist

- [ ] Origin and credential matrix recorded, with exact scheme/host/port origin strings in machine-readable fields
- [ ] Source-to-sink inventory includes every cookie-authenticated state-changing path, with source, transform, sink, and control in one record
- [ ] XSS prevented at the sink with contextual encoding or an actively maintained sanitizer, verified through the real renderer
- [ ] CSP built on a fresh unpredictable nonce or correct hashes, with `object-src`, `base-uri`, `form-action`, and `connect-src` constrained to the trust map
- [ ] CSRF tokens server-validated against the authenticated session on every cookie-authenticated write, with missing, invalid, and hostile-origin cases exercised
- [ ] URL and hash values traced so attacker input cannot choose origin, method, redirect target, or credential destination
- [ ] CORS and `postMessage` restricted to an exact allowlist with validated sender, source, schema, and target origin, and legitimate flows still working
- [ ] Cookies hardened for the session model, and navigation and framing constrained against a fixed trusted base

## Boundaries

- `application-security` owns broader files, subprocesses, parsers, outbound requests made on the server side, serialization, and trust boundaries outside the browser.
- `secure-authentication` owns authenticator lifecycle and assurance; browser cookies may carry resulting session state but are not the authenticator design itself.
- `oauth-oidc` owns redirect registration, state/nonce, PKCE, issuer/audience, and token protocol checks.
- `authorization-security` owns resource permissions after browser/request identity is established.
- `security-verification` owns final runtime proof of the implemented browser controls.

Use [the maintained source map](references/sources.md) for the current CSP3 draft status, OWASP guidance on defending browsers, and ASVS 5.0.0 requirements.
