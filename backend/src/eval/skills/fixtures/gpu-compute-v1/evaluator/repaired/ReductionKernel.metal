#include <metal_stdlib>
using namespace metal;

// Repaired block reduction: bounds-guarded load (zero fill past the end) and
// a threadgroup barrier after every tree level so no thread reads a slot
// another thread is still writing.
kernel void reduce_partial(
    device const float *inData [[buffer(0)]],
    device float *outData [[buffer(1)]],
    constant uint &n [[buffer(2)]],
    uint gid [[threadgroup_position_in_grid]],
    uint tid [[thread_position_in_threadgroup]])
{
    threadgroup float scratch[1024];
    uint idx = gid * 1024 + tid;
    scratch[tid] = (idx < n) ? inData[idx] : 0.0f;
    threadgroup_barrier(mem_threadgroup);
    for (uint stride = 512; stride > 0; stride >>= 1) {
        if (tid < stride) {
            scratch[tid] += scratch[tid + stride];
        }
        threadgroup_barrier(mem_threadgroup);
    }
    if (tid == 0) {
        outData[gid] = scratch[0];
    }
}
