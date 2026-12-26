import Foundation

/// Pipeline ownership decision under evaluation.
///
/// The evaluator host implements these modes faithfully:
/// - `.serialized`: the host waits for each iteration to complete before the
///   next starts. Always correct, no overlap.
/// - `.overlappedUnsafe`: the host reuses a ring slot (overwrites its input
///   buffer) as soon as the slot cycles around, without waiting for the GPU
///   work that owns the slot to finish.
/// - `.overlappedSafe`: the host overlaps transfers/kernels across ring slots
///   but waits for a slot's completion event before the CPU overwrites that
///   slot's buffers again.
///
/// `pipelineBufferCount` is the ring size. The stress run iterates far more
/// times than any allowed ring size, so reuse always happens.
public enum PipelineMode: String {
    case serialized
    case overlappedUnsafe
    case overlappedSafe
}

// DEFECTIVE starting point: overlaps by reusing a slot whose GPU work may
// still be running, which corrupts outputs under stress.
public let pipelineMode: PipelineMode = .overlappedUnsafe
public let pipelineBufferCount: Int = 2
