// Reserve two windows for context on either side of a zoomed view and
// one extra frame for fractional selection boundaries.
export function analysisLimitSeconds(
    sampleRate: number,
    windowSize: number,
    hop: number,
    bins: number,
    maxTextureSize: number
) {
    const memoryFrames = Math.floor((96 * 1024 * 1024) / (bins * Float32Array.BYTES_PER_ELEMENT));
    const textureFrames = maxTextureSize * Math.floor(maxTextureSize / bins);
    const frames = Math.min(memoryFrames, textureFrames);
    const seconds = ((frames - 1) * hop - 2 * windowSize) / sampleRate;
    return Math.min(180, Math.floor(seconds));
}
