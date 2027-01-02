import Foundation

/// Repaired pipeline decision: overlap across ring slots, but a slot is only
/// overwritten by the CPU after its completion event signals that the GPU is
/// done reading/writing it.
public enum PipelineMode: String {
    case serialized
    case overlappedUnsafe
    case overlappedSafe
}

public let pipelineMode: PipelineMode = .overlappedSafe
public let pipelineBufferCount: Int = 3
