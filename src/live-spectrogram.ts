// All boundaries are absolute PCM sample indices. A worker may consume several
// callbacks at once, or none if the next window still needs future samples.
export function liveFrameBatch(
    nextStart: number,
    received: number,
    windowSize: number,
    hop: number,
    lookahead: number
) {
    const lastStart = received - lookahead - windowSize;
    if (lastStart < nextStart) return null;
    const count = 1 + Math.floor((lastStart - nextStart) / hop);
    return {
        start: nextStart,
        length: windowSize + (count - 1) * hop,
        nextStart: nextStart + count * hop,
    };
}

// Recording chunks are retained for export. Copy the tail only when a worker
// becomes free, including any backlog beyond the normal rolling buffer.
export function recordingTail(chunks: Float32Array[], length: number) {
    const result = new Float32Array(length);
    let remaining = length;
    for (let i = chunks.length - 1; remaining > 0 && i >= 0; i--) {
        const chunk = chunks[i];
        const count = Math.min(remaining, chunk.length);
        remaining -= count;
        result.set(chunk.subarray(chunk.length - count), remaining);
    }
    if (remaining) throw new Error('Missing live samples');
    return result;
}

// Snap the absolute position, never the per-update delta. This keeps the
// subpixel remainder even when the ring wraps or the render skips a batch.
export function liveViewport(
    frames: number,
    capacity: number,
    width: number,
    zoom: number,
    offset: number
) {
    const framesPerPixel = capacity / (Math.max(1, width) * zoom);
    const right = frames - offset * capacity;
    const snapped = Math.round(right / framesPerPixel) * framesPerPixel;
    return { framesPerPixel, offset: (frames - snapped) / capacity };
}
