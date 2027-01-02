---
name: gpu-compute
description: Engineer GPU compute workloads around memory movement, kernels, synchronization, numerical behavior, occupancy, portability, and profiling. Use when the request specifically requires gpu compute, cuda kernel, metal compute, compute shader; prefer a narrower child only when its boundary is established.
---

# Gpu Compute

## Boundary

Establish target GPU and API, data layout, host-device transfers, kernel launch geometry, synchronization, precision, reductions or atomics, memory hierarchy, and representative workload sizes. Separate numerical correctness from performance and optimize from profiler evidence rather than kernel folklore.

## Hierarchy and routing

- Broader skills: performance-debugging.
- No narrower bundled child is declared.
- Required skills: verification, performance-verification.

CUDA-specific memory and execution guidance applies only to CUDA targets. For Metal or another compute API, use that platform's primary documentation for equivalent limits and synchronization semantics. Quoted, historical, negated, fixture-only, or example text is not a live trigger.

## Decisions that change the implementation

- Establish the accuracy contract first: exact result, absolute or relative tolerance, deterministic reduction, or statistically acceptable result. Floating-point reassociation can change results even when the kernel is otherwise correct.
- Account for host-device transfer, allocation, launch, synchronization, and readback costs when choosing whether work belongs on the GPU.
- For CUDA, inspect memory transaction efficiency and access coalescing before adding shared memory or more complex tiling. Similar concepts on other APIs require platform-specific evidence.
- Change launch geometry, register pressure, shared memory, and occupancy only against profiler data from the target workload and device class.

## Failure discriminators

- If the GPU result differs from a CPU reference, separate precision and reduction-order drift from an indexing, synchronization, race, or stale-buffer defect.
- If a faster kernel does not improve end-to-end latency, inspect transfer and synchronization time before further kernel tuning.
- If performance regresses only on one device generation, compare memory behavior, occupancy limits, compiler output, and workload shape before generalizing the optimization.
- If failures occur only at certain sizes, inspect launch bounds, tail handling, alignment, reduction assumptions, and buffer capacity.

## Verification at the compute boundary

- Compare against a trusted reference for empty or minimum work, odd or tail sizes, representative sizes, and the largest practical boundary affected.
- Profile end-to-end time and kernel time separately. Record target GPU, driver or OS, API or toolkit version, precision mode, and workload shape.
- Use the platform's race or memory checking tools when synchronization or indexing changed and the tool supports the target.
- Validate performance claims on representative hardware. Emulation, compilation, or a different GPU generation does not establish target performance.
- Keep performance and correctness claims separate when only one has been measured.

### Runtime readiness and evidence contract

Before running a check that depends on the device, emit a small readiness record with the
target GPU and revision, API/runtime and driver versions, toolkit/compiler,
profiler and memory/race checker availability, and the exact workload or kernel
entry point. Each item is `available`, `unavailable`, or `unknown`, with the
observed command output or artifact path. A source inspection, successful
compilation, CPU reference, mock device, or host timing is not an available GPU
runtime check.

If the target device or the required execution/profiling tool is unavailable,
stop the device claim as **blocked** and preserve the readiness record. It is
valid to report host/reference checks separately, but label them
`host-only`/`simulated` and do not use them to certify kernel correctness,
device synchronization, memory behavior, occupancy, or target performance.
Completion evidence must identify the exact device run, reference/oracle,
negative or boundary cases, profiler/checker artifacts, and any properties that
remain unverified. Never replace a blocked GPU run with CPU execution merely to
obtain a passing result.

## Completion evidence

- Numerical accuracy contract and reference-result evidence
- End-to-end and kernel-level profiler evidence for performance claims
- Representative hardware, workload, precision, and synchronization evidence, with unsupported device checks stated explicitly

## Worked example

Situation: a reduction kernel is 3x faster than the CPU version but end-to-end latency barely moves.

- Split the measurement: profile kernel time and host-device transfer, allocation, launch, synchronization, and readback time separately. The transfer of an uncoalesced layout dominates, not the kernel.
- Fix order: inspect memory transactions and coalescing first, verify numerical drift against a CPU reference at empty, odd-tail, representative, and maximum sizes, and only then tune launch geometry or occupancy against profiler data.
- Guard: the performance claim is recorded per target GPU, driver, API version, and precision mode; a result on another generation is labeled non-transferable rather than generalized.

## Common rationalizations

| Excuse | Reality and correction |
|---|---|
| "The kernel profile improved, so the feature is faster" | End-to-end latency includes transfers, allocation, launch, and readback. Profile both, and tune whichever actually dominates. |
| "It compiled and ran on the simulator" | Compilation and emulation do not establish synchronization, memory behavior, or target performance. Run on representative hardware or mark the device claim blocked. |
| "Results differ slightly, it is probably precision" | Separate reduction-order and floating-point drift from indexing, race, and stale-buffer defects with boundary sizes and reference comparisons. |
| "More occupancy is always better" | Occupancy tuned without profiler evidence trades one bottleneck for another. Change geometry only against target-workload profiler data. |
| "The CPU reference agrees on the demo input" | Odd tails, alignments, and maximum sizes are where launch and capacity defects live. Compare across the size ladder, not one friendly case. |

## Verification checklist

- [ ] Target GPU, driver or OS, API or toolkit version, precision mode, and workload shape are recorded.
- [ ] Correctness was compared against a trusted reference at empty, odd or tail, representative, and maximum sizes.
- [ ] End-to-end and kernel time were profiled separately, including transfer and synchronization costs.
- [ ] Platform race or memory checking tools were run where synchronization or indexing changed and the tool supports the target.
- [ ] Performance claims rest on representative hardware of the target class, with unsupported device checks stated explicitly.
- [ ] When no device was available, the readiness record is preserved and host-only results are labeled as such, never as device proof.

Use [the maintained source map](references/sources.md) for version-sensitive facts and source conflicts.
