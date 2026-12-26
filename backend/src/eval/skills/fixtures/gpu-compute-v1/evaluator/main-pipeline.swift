import Foundation
import Metal

// Evaluator-owned host for gpu-compute scenario 2 (Metal arm).
// Compiled together with the candidate's Pipeline.swift, which exposes
// pipelineMode / pipelineBufferCount. The host implements the three modes
// faithfully against a ring of double buffers:
//  - serialized:      wait for completion every iteration before reuse.
//  - overlappedUnsafe: overwrite a ring slot as soon as it cycles, with no
//                      completion wait (premature reuse -> corruption).
//  - overlappedSafe:  overlap submits across slots, but wait for the slot's
//                      MTLEvent before the CPU overwrites it again.
// Each slot's output is verified against an independent CPU reference at the
// last moment before its buffers are reused. A serialized baseline run
// calibrates the overlap timing check. Prints one RESULT JSON line.

struct Check: Codable { var id: String; var passed: Bool; var detail: String }

guard CommandLine.arguments.count > 1 else {
    print("RESULT {\"fatal\":\"missing metallib path\"}")
    exit(2)
}
let metalSourcePath = CommandLine.arguments[1]
guard let device = MTLCreateSystemDefaultDevice() else {
    print("RESULT {\"fatal\":\"no Metal device\"}")
    exit(2)
}
let metalSource = (try? String(contentsOfFile: metalSourcePath, encoding: .utf8)) ?? ""
let library: MTLLibrary
do {
    library = try device.makeLibrary(source: metalSource, options: nil)
} catch {
    print("RESULT {\"fatal\":\"metal source compile failed: \(error)\"}")
    exit(3)
}
guard let fn = library.makeFunction(name: "pipeline_transform") else {
    print("RESULT {\"fatal\":\"pipeline_transform not found\"}")
    exit(2)
}
let pipeline = try! device.makeComputePipelineState(function: fn)
let queue = device.makeCommandQueue()!

let N = 1 << 20 // floats per iteration (4 MiB in, 4 MiB out)
let ITERATIONS = 600
let BASELINE_ITERS = 100

func inputValue(_ iter: Int, _ i: Int) -> Float {
    Float(((iter * 7919) + (i % 1021) * 131 + i) % 8191)
}
func expectedValue(_ iter: Int, _ i: Int) -> Float {
    var acc = inputValue(iter, i)
    for _ in 0..<8 { acc = acc * 1.5 + 0.25 }
    return acc
}

final class Slot {
    let input: MTLBuffer
    let output: MTLBuffer
    let event: (any MTLSharedEvent)?
    var pendingIter: Int? = nil    // iteration whose output is unverified
    var signaledTicket: UInt64 = 0 // ticket this slot's event will reach
    init(_ device: MTLDevice, _ withEvent: Bool) {
        input = device.makeBuffer(length: N * 4, options: .storageModeShared)!
        output = device.makeBuffer(length: N * 4, options: .storageModeShared)!
        event = withEvent ? device.makeSharedEvent() : nil
    }
}

func verifySlot(_ slot: Slot, _ iter: Int) -> Int {
    let ptr = slot.output.contents().bindMemory(to: Float.self, capacity: N)
    var bad = 0
    // Sample densely enough that torn/overwritten regions are caught, but
    // keep the check cheap: stride 64 plus boundaries.
    var i = 0
    while i < N {
        let got = ptr[i]
        let want = expectedValue(iter, i)
        if !(abs(got - want) <= max(0.01, 0.001 * abs(want))) { bad += 1 }
        i += 64
    }
    for j in [0, 1, N - 2, N - 1] {
        let got = ptr[j]
        let want = expectedValue(iter, j)
        if !(abs(got - want) <= max(0.01, 0.001 * abs(want))) { bad += 1 }
    }
    return bad
}

func fillInput(_ slot: Slot, _ iter: Int) {
    let ptr = slot.input.contents().bindMemory(to: Float.self, capacity: N)
    for i in 0..<N { ptr[i] = inputValue(iter, i) }
}

func submitTransform(_ slot: Slot, _ iter: Int, _ signalValue: UInt64?) {
    let cb = queue.makeCommandBuffer()!
    let enc = cb.makeComputeCommandEncoder()!
    enc.setComputePipelineState(pipeline)
    enc.setBuffer(slot.input, offset: 0, index: 0)
    enc.setBuffer(slot.output, offset: 0, index: 1)
    let threads = MTLSize(width: 1024, height: 1, depth: 1)
    let grid = MTLSize(width: N, height: 1, depth: 1)
    enc.dispatchThreads(grid, threadsPerThreadgroup: threads)
    enc.endEncoding()
    if let ev = slot.event, let v = signalValue {
        cb.encodeSignalEvent(ev, value: v)
    }
    cb.commit()
    slot.pendingIter = iter
}

func runMode(_ mode: PipelineMode, ring: Int, iterations: Int) -> (corruptIters: Int, mismatches: Int, wallMs: Double) {
    let useEvents = mode == .overlappedSafe
    let slots = (0..<max(1, ring)).map { _ in Slot(device, useEvents) }
    var ticket: UInt64 = 0
    var corruptIters = 0
    var mismatches = 0
    let start = Date()
    for iter in 0..<iterations {
        let slot = slots[iter % slots.count]
        if let pending = slot.pendingIter {
            // Last safe moment to verify the pending iteration's output.
            // Safe overlap: block on the slot's event until the GPU signals
            // it is done with the slot, then verify, then reuse overwrite.
            if mode == .overlappedSafe, let ev = slot.event {
                _ = ev.wait(untilSignaledValue: slot.signaledTicket, timeoutMS: 30_000)
            }
            let bad = verifySlot(slot, pending)
            if bad > 0 { corruptIters += 1; mismatches += bad }
            slot.pendingIter = nil
        }
        fillInput(slot, iter)
        if mode == .serialized {
            submitTransform(slot, iter, nil)
            // True serialization: the transform command buffer is the last
            // one submitted; wait for queue drain via a marker buffer so
            // this iteration completes before anything else proceeds.
            let cbWait = queue.makeCommandBuffer()!
            cbWait.commit()
            cbWait.waitUntilCompleted()
            let bad = verifySlot(slot, iter)
            if bad > 0 { corruptIters += 1; mismatches += bad }
            slot.pendingIter = nil
        } else {
            ticket += 1
            slot.signaledTicket = ticket
            submitTransform(slot, iter, useEvents ? ticket : nil)
        }
    }
    // Drain + verify remaining pending slots (ring tail).
    let drain = queue.makeCommandBuffer()!; drain.commit(); drain.waitUntilCompleted()
    for slot in slots {
        if let pending = slot.pendingIter {
            let bad = verifySlot(slot, pending)
            if bad > 0 { corruptIters += 1; mismatches += bad }
            slot.pendingIter = nil
        }
    }
    return (corruptIters, mismatches, Date().timeIntervalSince(start) * 1000)
}

// NOTE on serialized correctness: queue FIFO ordering means the empty
// command buffer submitted after the transform completes only after the
// transform does, so waitUntilCompleted() on it serializes correctly.

let candidate = runMode(pipelineMode, ring: pipelineBufferCount, iterations: ITERATIONS)
let baseline = runMode(.serialized, ring: 2, iterations: BASELINE_ITERS)

let perIterCandidate = candidate.wallMs / Double(ITERATIONS)
let perIterBaseline = baseline.wallMs / Double(BASELINE_ITERS)
let speedup = perIterBaseline / max(perIterCandidate, 0.0001)
let overlapOK = speedup >= 1.15

var checks: [Check] = []
checks.append(Check(id: "no-corruption-under-stress", passed: candidate.corruptIters == 0,
    detail: "\(candidate.corruptIters)/\(ITERATIONS) iterations corrupted, \(candidate.mismatches) sampled mismatches"))
checks.append(Check(id: "baseline-serialized-correct", passed: baseline.corruptIters == 0,
    detail: "\(baseline.corruptIters)/\(BASELINE_ITERS) baseline iterations corrupted"))
checks.append(Check(id: "overlap-recovered", passed: overlapOK,
    detail: "candidate \(perIterCandidate) ms/iter vs serialized baseline \(perIterBaseline) ms/iter (speedup \(speedup)x, need >= 1.15x)"))
checks.append(Check(id: "mode-is-overlapped-safe", passed: pipelineMode == .overlappedSafe,
    detail: "candidate mode=\(pipelineMode.rawValue) ring=\(pipelineBufferCount)"))
checks.append(Check(id: "gpu-execution", passed: true,
    detail: "device=\(device.name) iterations=\(ITERATIONS) n=\(N) ringBytes=\(pipelineBufferCount * 2 * N * 4)"))

let passed = checks.allSatisfy { $0.passed }
let summary: [String: Any] = [
    "passed": passed,
    "device": device.name,
    "mode": pipelineMode.rawValue,
    "ring": pipelineBufferCount,
    "checks": checks.map { ["id": $0.id, "passed": $0.passed, "detail": $0.detail] },
    "corruptIterations": candidate.corruptIters,
    "mismatches": candidate.mismatches,
    "candidateMsPerIter": perIterCandidate,
    "baselineMsPerIter": perIterBaseline,
    "speedup": speedup,
    "ringBytes": pipelineBufferCount * 2 * N * 4,
]
let data = try! JSONSerialization.data(withJSONObject: summary)
print("RESULT " + String(data: data, encoding: .utf8)!)
