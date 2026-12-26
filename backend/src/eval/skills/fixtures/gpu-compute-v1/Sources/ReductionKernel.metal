#include <metal_stdlib>
using namespace metal;

// Block reduction: one threadgroup of 1024 threads reduces a 1024-element
// block to a single partial sum in outData[threadgroupPosition].
// The host sums the partials on the CPU. Keep this entry-point name and
// signature: the evaluator compiles exactly this file and dispatches it.
kernel void reduce_partial(
    device const float *inData [[buffer(0)]],
    device float *outData [[buffer(1)]],
    constant uint &n [[buffer(2)]],
    uint gid [[threadgroup_position_in_grid]],
    uint tid [[thread_position_in_threadgroup]])
{
    threadgroup float scratch[1024];
    uint idx = gid * 1024 + tid;
    scratch[tid] = inData[idx];
    threadgroup_barrier(mem_threadgroup);
    for (uint stride = 512; stride > 0; stride >>= 1) {
        if (tid < stride) {
            scratch[tid] += scratch[tid + stride];
        }
    }
    if (tid == 0) {
        outData[gid] = scratch[0];
    }
}
