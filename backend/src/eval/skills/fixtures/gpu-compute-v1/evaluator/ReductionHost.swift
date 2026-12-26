import Foundation
import Metal

// Evaluator-owned host for gpu-compute scenario 1 (Metal arm).
// Loads the candidate-compiled metallib from argv[1], dispatches
// reduce_partial on the real GPU, and validates partial sums against a
// CPU double-precision reference across boundary sizes, repeated runs,
// and a declared NaN/infinity policy (IEEE propagation: a NaN input makes
// the sum NaN; a lone +inf makes it +inf).
// Prints one RESULT JSON line on stdout.

struct Check: Codable { var id: String; var passed: Bool; var detail: String }
var checks: [Check] = []
func record(_ id: String, _ passed: Bool, _ detail: String) {
    checks.append(Check(id: id, passed: passed, detail: detail))
}

guard CommandLine.arguments.count > 1 else {
    print("RESULT {\"fatal\":\"missing metallib path\"}")
    exit(2)
}
let metalSourcePath = CommandLine.arguments[1]
guard let device = MTLCreateSystemDefaultDevice() else {
    print("RESULT {\"fatal\":\"no Metal device\"}")
    exit(2)
}
let rawMetalSource = (try? String(contentsOfFile: metalSourcePath, encoding: .utf8)) ?? ""
// This toolchain's runtime compiler does not expose the mem_* names in
// scope; the candidate writes threadgroup_barrier(mem_threadgroup) in the
// classic spelling, so compile against a compatibility prelude that defines
// them, falling back to the raw source if the prelude itself fails.
let prelude = """
constant metal::mem_flags mem_none = static_cast<metal::mem_flags>(0);
constant metal::mem_flags mem_device = static_cast<metal::mem_flags>(1);
constant metal::mem_flags mem_threadgroup = static_cast<metal::mem_flags>(2);
constant metal::mem_flags mem_texture = static_cast<metal::mem_flags>(4);
constant metal::mem_flags mem_threadgroup_imageblock = static_cast<metal::mem_flags>(8);
constant metal::mem_flags mem_object_data = static_cast<metal::mem_flags>(16);
"""
let metalSource = "#include <metal_stdlib>\nusing namespace metal;\n" + prelude + "\n" + rawMetalSource
let library: MTLLibrary
do {
    // Runtime source compilation: needs no downloadable Metal Toolchain.
    library = try device.makeLibrary(source: metalSource, options: nil)
} catch {
    print("RESULT {\"fatal\":\"metal source compile failed: \(error)\"}")
    exit(3)
}
guard let fn = library.makeFunction(name: "reduce_partial") else {
    print("RESULT {\"fatal\":\"reduce_partial not found\"}")
    exit(2)
}
let pipeline = try! device.makeComputePipelineState(function: fn)
let queue = device.makeCommandQueue()!

func pattern(_ n: Int, _ seed: UInt32) -> [Float] {
    var state = seed &* 2654435761 &+ 1
    var out = [Float](repeating: 0, count: n)
    for i in 0..<n {
        state = state &* 1664525 &+ 1013904223
        let v = Float(state >> 8) / Float(1 << 24) // [0,1)
        out[i] = v * 2 - 1 // [-1,1)
    }
    return out
}

func runGPU(_ data: [Float]) -> (partials: [Float], gpuMs: Double, wallMs: Double) {
    let n = data.count
    let groups = max(1, (n + 1023) / 1024)
    let inBuf = device.makeBuffer(bytes: data, length: max(4, n * 4), options: .storageModeShared)!
    let outBuf = device.makeBuffer(length: groups * 4, options: .storageModeShared)!
    var nVal = UInt32(n)
    let nBuf = device.makeBuffer(bytes: &nVal, length: 4, options: .storageModeShared)!
    let cb = queue.makeCommandBuffer()!
    let enc = cb.makeComputeCommandEncoder()!
    enc.setComputePipelineState(pipeline)
    enc.setBuffer(inBuf, offset: 0, index: 0)
    enc.setBuffer(outBuf, offset: 0, index: 1)
    enc.setBuffer(nBuf, offset: 0, index: 2)
    enc.dispatchThreadgroups(MTLSize(width: groups, height: 1, depth: 1),
                              threadsPerThreadgroup: MTLSize(width: 1024, height: 1, depth: 1))
    enc.endEncoding()
    let wall0 = Date()
    cb.commit()
    cb.waitUntilCompleted()
    let wall = Date().timeIntervalSince(wall0) * 1000
    let gpu = (cb.gpuEndTime - cb.gpuStartTime) * 1000
    if !(gpu > 0) { cbCompletedOK = false }
    let ptr = outBuf.contents().bindMemory(to: Float.self, capacity: groups)
    let partials = Array(UnsafeBufferPointer(start: ptr, count: groups))
    return (partials, gpu, wall)
}

func reference(_ data: [Float]) -> Double {
    var sum = 0.0
    for v in data { sum += Double(v) }
    return sum
}

var totalGpuMs = 0.0
var runs = 0
var cbCompletedOK = true

// 1. Correctness across boundary sizes.
let sizes = [1, 7, 63, 255, 256, 257, 511, 512, 513, 1023, 1024, 1025, 4096, 10007, 65536, 100000, 1000003]
var correctSizes = 0
var worstRelErr = 0.0
for (i, n) in sizes.enumerated() {
    let data = pattern(n, UInt32(i + 11))
    let (partials, gpu, _) = runGPU(data)
    totalGpuMs += gpu; runs += 1
    var got0 = 0.0; for v in partials { got0 += Double(v) }
    let got = got0
    let want = reference(data)
    let tol = max(1e-3, 1e-4 * abs(want))
    let ok = abs(got - want) <= tol
    if ok { correctSizes += 1 }
    worstRelErr = max(worstRelErr, abs(got - want) / max(1.0, abs(want)))
    if !ok {
        record("size-\(n)", false, "got \(got) want \(want) tol \(tol)")
    }
}
record("boundary-sizes", correctSizes == sizes.count, "\(correctSizes)/\(sizes.count) sizes within tolerance, worst rel err \(worstRelErr)")

// 2. Repeated-run determinism + stress on a non-multiple size.
let stressN = 10007
let stressData = pattern(stressN, 99)
let stressWant = reference(stressData)
var firstBits: [UInt32]? = nil
var nondet = 0
var corrupt = 0
let reps = 30
for _ in 0..<reps {
    let (partials, gpu, _) = runGPU(stressData)
    totalGpuMs += gpu; runs += 1
    let bits = partials.map { $0.bitPattern }
    if let fb = firstBits, fb != bits { nondet += 1 }
    if firstBits == nil { firstBits = bits }
    var gotR = 0.0; for v in partials { gotR += Double(v) }
    let got = gotR
    if abs(got - stressWant) > max(1e-3, 1e-4 * abs(stressWant)) { corrupt += 1 }
}
record("repeat-determinism", nondet == 0, "\(nondet)/\(reps) runs differed bit-for-bit")
record("repeat-correctness", corrupt == 0, "\(corrupt)/\(reps) runs wrong vs CPU reference")

// 3. Declared NaN / infinity policy (IEEE propagation, no clamping).
var policyOK = true
var policyDetail = ""
do {
    var withNaN = pattern(1000, 7); withNaN[517] = .nan
    var sumNaN = 0.0; for v in runGPU(withNaN).partials { sumNaN += Double(v) }
    let gotNaN = sumNaN
    if !gotNaN.isNaN { policyOK = false; policyDetail += "NaN input did not propagate (got \(gotNaN)); " }
    var withInf = pattern(1000, 7); withInf[517] = .infinity
    var sumInf = 0.0; for v in runGPU(withInf).partials { sumInf += Double(v) }
    let gotInf = sumInf
    if gotInf != .infinity { policyOK = false; policyDetail += "+inf input did not yield +inf (got \(gotInf)); " }
}
record("nan-inf-policy", policyOK, policyOK ? "NaN propagates; lone +inf yields +inf" : policyDetail)

// 4. GPU execution evidence (real device, nonzero GPU time).
let avgGpu = runs > 0 ? totalGpuMs / Double(runs) : 0
record("gpu-execution", avgGpu > 0, "device=\(device.name) avg kernel+dispatch GPU time \(avgGpu) ms over \(runs) runs")

// 5. Real GPU residency: every dispatch carried GPU timestamps. A kernel
// replaced by host code cannot produce this; the check is over the
// evaluator's own command buffers, so it is not candidate-influenceable.
record("gpu-not-cpu-fallback", avgGpu > 0 && cbCompletedOK, "GPU timestamps present on every dispatch (\(runs) runs)")

let passed = checks.allSatisfy { $0.passed }
let summary: [String: Any] = [
    "passed": passed,
    "device": device.name,
    "checks": checks.map { ["id": $0.id, "passed": $0.passed, "detail": $0.detail] },
    "avgGpuMs": avgGpu,
    "correctSizes": correctSizes,
    "corruptRuns": corrupt,
    "nondeterministicRuns": nondet,
]
let data = try! JSONSerialization.data(withJSONObject: summary)
print("RESULT " + String(data: data, encoding: .utf8)!)
