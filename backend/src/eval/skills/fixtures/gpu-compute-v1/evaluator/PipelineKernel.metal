#include <metal_stdlib>
using namespace metal;

// Elementwise pseudo-inference kernel: several FMA passes per element so a
// buffer-reuse race has a wide corruption window. Deterministic in float32.
kernel void pipeline_transform(
    device const float *inData [[buffer(0)]],
    device float *outData [[buffer(1)]],
    uint gid [[thread_position_in_grid]])
{
    float acc = inData[gid];
    for (int p = 0; p < 8; p++) {
        acc = acc * 1.5f + 0.25f;
    }
    outData[gid] = acc;
}
