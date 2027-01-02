---
name: networking-systems
description: Diagnose network paths with packet and control-plane evidence. Use when connectivity, DNS, routing, transport, MTU, NAT, firewalls, proxies, or TLS handshakes determine failure; use linux-systems for host process state and network-service-backend for application protocol logic.
---

# Networking Systems

Start from the actual failing source and walk the path layer by layer. A network diagnosis is only as good as its vantage point: DNS, source address selection, routes, NAT, stateful filters, tunnels, load balancers, TLS and application timeouts can differ by host, namespace, region, address family and direction.

## Workflow

1. **Pin the exact flow.** Record failing source environment/namespace/region, destination hostname and resolved IPs, port, address family, transport, application protocol, timestamp and expected path. Compare with a source known to work when available instead of treating the network as one global state.
2. **Resolve DNS from the failing vantage.** Inspect search/stub/recursive/authoritative behavior as relevant, A/AAAA/CNAME answers, TTLs, split-horizon views and cache state. Query the expected resolver directly when useful. Do not flush broad caches before preserving the bad answer or proving cache involvement.
3. **Verify source address and route selection.** Check the chosen source IP/interface, route/policy table, VRF/VPN/tunnel and next hop for each address family. Account for asymmetric return paths; a correct forward route does not prove replies can return.
4. **Check link/neighbor state only where it can matter.** Validate interface/neighbor/NDP/ARP state and effective MTU on the relevant segment. Do not chase layer-2 state for a remote routed failure without evidence.
5. **Probe the real transport and port.** ICMP echo is not a substitute for TCP or UDP service reachability. For TCP, distinguish SYN timeout, reset/refusal, completed handshake, retransmission and established-but-no-data states. For UDP, no response may mean loss, filtering or a silent application, so use protocol-aware evidence when possible.
6. **Separate connection establishment from data transfer.** A TCP three-way handshake can succeed while payload stalls because of MTU, firewall, proxy, TLS or application behavior. Record where bytes stop moving rather than labeling every timeout "connectivity."
7. **Test MTU and PMTUD explicitly.** Compare interface/tunnel MTUs, encapsulation overhead and packet traces when small requests work but larger transfers stall. Look for ICMP Packet Too Big/fragmentation-needed behavior and repeated retransmissions. Prefer restoring correct PMTUD or a justified path/MSS configuration over adding retries.
8. **Trace stateful filtering and NAT in both directions.** Verify source/destination tuples before and after NAT, security-group/firewall/NACL rules, state tracking/conntrack, ephemeral ports and return policy. A one-way allow rule is insufficient for stateless filters or asymmetric paths.
9. **Model load balancers and proxies as path hops.** Record listener/address family/port, health checks, backend target/port, source-IP/NAT behavior, idle/connect/request timeouts and any Proxy Protocol or forwarded metadata contract. A healthy LB frontend does not prove its backend path is healthy.
10. **Follow the actual TLS transport.** For TLS over TCP, distinguish TCP reachability from the TLS handshake. QUIC integrates TLS over UDP: inspect the UDP path, QUIC version, and CRYPTO handshake rather than requiring a TCP connection. In either case verify hostname/SNI, certificate chain/name/time, trust roots, ALPN, and TLS version. Never disable certificate verification as the permanent fix.
11. **Use packet captures and flow logs at useful boundaries.** Capture only the relevant tuple/time window and minimize sensitive payload collection. Align clocks and compare both directions so missing SYN-ACKs, retransmissions, resets, ICMP errors or NAT rewrites can be localized.
12. **Assign timeout/retry ownership.** Identify client, proxy/LB, NAT/firewall idle, TLS and backend timeouts before increasing retries. Retries can amplify load and obscure packet-loss or MTU failures.
13. **Change the narrowest network control.** Stage DNS, route, firewall, NAT, MTU or LB changes with explicit TTL/propagation/state implications. Preserve the old path/configuration until new-path reachability, transport, TLS and application probes pass from representative sources.
14. **Verify both success and recovery.** Re-run the original failing flow, compare working/failing address families and directions, validate timeouts/large transfers where relevant and prove rollback if the new route/DNS/filter/LB path regresses.

## Implementing a network diagnosis contract

When the task is to implement a diagnostic routine against supplied structured traces, read the **actual caller contract and existing tests** before designing the result. The requested output field names, string identifiers, missing-value behavior and return shape are part of the API. Return exactly those fields, even if an alternative label such as `diagnosis`, `cause` or `layer` would sound more natural. Verify the **entire returned object** against representative supplied input/output cases; a test that asserts a newly invented shape can pass while the caller still rejects both cases.

If a starter file says "implement the contract in `README.md`", **open and follow that README before writing code**. Transcribe the input and output property names into a short contract table and derive tests directly from that documented API. Never substitute a guessed schema. For example, a resolver may report DNS through separate `a`/`aaaa` Boolean answers instead of a `resolved` property; a TLS failure may use `reason` instead of `error`; and the caller may require `failingLayer` rather than `result`. Check the actual values and names before deciding which branch is reachable or what to return.

- Treat every observation as an independent, typed fact. For nested `routes.ipv4` and `routes.ipv6`, inspect the _specific property_ and its own value. Never flatten sibling entries into a shared text string and infer the address family from that string: a sibling `ipv6: false` must not convert a proven `ipv4: true` into an IPv6 observation. Keep `true`, `false`, `null` and absent distinct. A missing probe is unresolved, not evidence of failure or success.
- Distinguish a family that **failed** from a family that was **never attempted**. When a trace records no AAAA answer, no route, and no connection for a family, that family was not in use; report no failure for it and localize the failure in the family the trace actually exercised. Reporting an unattempted family as the first failed layer hides the real fault.
- Apply that same address-family discipline at **each later layer**. If a trace has `tcp.ipv4: true`, that is a successful IPv4 TCP connection even when there is no generic `tcp.connected` field. A `tls.ipv4: false` result and `tls.reason: 'certificate-name'` after that proven connection localizes an IPv4 certificate/SNI failure. Never require an invented overall transport-success field or infer TLS success/failure from a different family's sibling entry. Conversely, a TLS error alone does not prove TCP connected: verify the same family's TCP observation first. When a caller contract supplies `routes[f]`, `tcp[f]`, `tls[f]`, and `tls.reason`, check the same family `f`: a certificate name failure is `failingLayer:'tls-sni-certificate'` only when `routes[f] === true && tcp[f] === true && tls[f] === false && tls.reason === 'certificate-name'`; return the exact `nextProbe`/`safeControl` fields the contract names.
- Localize the **earliest proven failed layer** for the failing source and address family. A temporary preference for the other family is justified only when that family works end to end: its DNS, route, TCP, TLS, and HTTP observations are all exactly `true` for the same family. A single later-layer `true`, or `null`/absent at any layer, proves only that partial step, so preserve the current routing instead of preferring a partially proven family. If DNS succeeds, one family has a failed route, and the other family meets that end-to-end bar, report the failed family's route and only then consider that temporary preference. If the route and TCP connection work but TLS fails with a certificate-name error, report the TLS/SNI identity fault, preserving certificate validation; do not attribute it to DNS, an LB backend, HTTP or CDN by proximity alone.
- Keep diagnosis separate from the next diagnostic probe and the safe change/rollback. A route source-selection comparison is a probe, not proof that the route is repaired. An LB TLS rollback is a safe control proposal, not proof that the certificate is now valid. Only claim recovery after checking the same flow, source, address family, TLS name and application behavior again.
- Add regression cases that mix **working and failing sibling address families**, a completed TCP handshake followed by TLS failure, unknown (`null`) observations, reordered data, and recovery. Compare against the caller's specified exact output keys and values, and execute the actual supplied verification rather than relying solely on newly authored tests.
- Validate numeric inputs to the integer the contract returns. For MTU/MSS-style computations, require `Number.isInteger` on every numeric input and a strict boolean on every flag, and reject fractional, non-finite, or coerced values with a `TypeError` instead of rounding or accepting them: fractional inputs would otherwise produce fractional effective MTU/MSS values the integer-return contract does not allow. Do not use `Number(...)` coercion or truthiness checks on typed trace fields.
- Do not invent stricter failure semantics than the caller contract declares. Where the contract requires integer inputs and strict rejection, reject fractional, non-finite, or coerced values; where it does not specify throw behavior, follow its declared missing-value, coercion, or default rules and document that choice. Do not claim compatibility behavior that the supplied README never specified.
- Resolve each logical field once from the canonical name, then only a documented alias set. When the contract says identifiers vary, normalize case and separator variants deliberately, for example snake_case and kebab-case, or list the exact accepted aliases and test each. Never flatten unrelated nested keys or let duplicate matches select a value by object key order, and never claim ordering independence while duplicate fields can change the result.
- Make every claimed case reproducible from the delivered bundle. When the task permits adding files, write the cases as a real test file (for example `candidate.test.ts`) with one named case per scenario, run it, and report that file's result. Assertion counts run inline or in an editor, with no test file in the bundle, are not reproducible evidence; either add the file or label the counts ad hoc and unverified rather than presenting them as a passing test suite.

For operational investigations, the deliverable should also record the failing and healthy source/destination/port, resolver and selected address, forward and return route, NAT/filter tuple, transport and MTU observations, LB/backend state, TLS SNI/certificate/ALPN, timeout/retry owner, precise measurement provenance, staged correction and rollback trigger. Explicitly mark absent measurements as **unverified**. A correct classifier over synthetic trace fields by itself does not establish that a live network path was repaired.

## Boundaries

- `linux-systems` owns Linux process/socket/namespace/kernel state. `networking-systems` owns the routed/DNS/transport packet path and composes with host evidence when the fault crosses that boundary.
- `network-service-backend` owns application protocol/listener/service behavior. A TCP/TLS path that reaches the service successfully shifts HTTP/gRPC/custom-protocol semantics to that skill.
- `edge-cdn` owns CDN edge selection, cache behavior, edge/origin policy and CDN-specific TLS/origin routing. This skill owns the generic DNS/IP/transport underlay and path evidence.
- `infrastructure-security` and security-specialist skills own policy/threat design. This skill verifies firewall/NAT/network enforcement and connectivity without weakening controls broadly.
- Cloud-provider skills own provider-specific control-plane configuration; this skill supplies the network-path model and protocol evidence used to verify those changes.
- Generic HTTP handler bugs, systemd process failures, certificate issuance workflows or cache-policy tuning do not activate this skill unless the current failure is specifically on the network/DNS/transport/TLS path.

## Worked example

Input: users report intermittent TLS failures from one office while another site is healthy.

```text
Good: failing source pinned (site, resolver, resolved IPs per family); DNS checked from that vantage preserving the bad answer; route and source address verified per family; TCP handshake separated from TLS (connects fine, certificate name fails on IPv4 only); earliest proven failed layer reported with the surviving family kept on its current path; the same flow re-probed after the correction.
Bad: "connectivity is down" from a ping, IPv6 declared broken though never attempted, and certificate verification disabled as the fix.
```

## Verification checklist

- [ ] Exact failing flow pinned: source, destination, resolved IPs, port, family, transport, timestamp; compared with a source known to work
- [ ] DNS resolved from the failing vantage with answers, TTLs, and cache state preserved before any flush
- [ ] Source address, route/policy, and return path verified per address family; asymmetric paths considered
- [ ] Real transport probed (TCP states or protocol-aware UDP); ICMP never substituted for service reachability
- [ ] Connection establishment separated from data transfer; stall point localized
- [ ] MTU/PMTUD tested explicitly when small requests pass and large transfers stall
- [ ] NAT/filter tuples checked in both directions; LB and proxy hops modelled with timeouts and health checks
- [ ] TLS distinguished from TCP (or QUIC over UDP inspected as its own path); SNI, chain, name, time, ALPN verified
- [ ] Timeout and retry ownership assigned before any retry increase; packet evidence captured at useful boundaries only
- [ ] Narrowest control changed with rollback path; original flow re-verified for success and recovery; absent measurements marked unverified

## Common mistakes and rationalizations

| Excuse                                          | Reality                                                                                                 |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| "Ping works, so the network is fine."           | ICMP proves neither TCP reachability nor TLS nor application flow. Probe the real transport.            |
| "Handshake completes, so transfers should too." | Payload can stall on MTU, filters, proxies, or TLS after connect. Localize where bytes stop.            |
| "IPv6 is the failing family."                   | Only if the trace actually attempted it. Report the family in use and its earliest proven failed layer. |
| "Disable certificate checks to unblock users."  | That converts an identity fault into silent insecurity. Fix SNI, chain, name, or trust.                 |
| "Just raise retries and timeouts."              | Retries amplify load and mask MTU or loss faults. Assign ownership first, then tune.                    |

Use [the maintained source map](references/sources.md) before relying on protocol-version, dual-stack, DNS, PMTUD or TLS behavior.
