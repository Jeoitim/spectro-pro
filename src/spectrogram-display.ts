import { Circular2DBuffer, clamp } from './math-util';

export const DEFAULT_SPECTROGRAM_DISPLAY = {
    fileAutoScale: true,
    gainDb: 0,
    dynamicRangeDb: 70,
    preEmphasisDbPerOctave: 6,
    dynamicCompression: 0,
};

export type SpectrogramDisplay = typeof DEFAULT_SPECTROGRAM_DISPLAY;

export function displayWeights(bins: number, peakHz: number, slope: number) {
    const weights = new Float32Array(bins);
    for (let i = 0; i < bins; i++) {
        const hz = (i * peakHz) / (bins - 1);
        weights[i] = slope === 0 ? 1 : 10 ** ((slope * Math.log2(hz / 1000)) / 20);
    }
    return weights;
}

// One pre-emphasized peak per time frame, in the same physical order as the FFT texture.
// Scan only new columns of the live ring. Zooming and panning reuse the frame peaks.
export class SpectrogramPeaks {
    values = new Float32Array(0);
    private weights = new Float32Array(0);
    private source?: Float32Array;
    private firstBin = 0;
    private lastBin = 0;
    private peakHz = 0;
    private slope = 0;
    private start = 0;
    private length = 0;

    update(
        buffer: Circular2DBuffer<Float32Array>,
        columns: number,
        peakHz: number,
        minHz: number,
        maxHz: number,
        slope: number
    ) {
        const { width, height, data, start, length } = buffer;
        const binsPerHz = (height - 1) / peakHz;
        const first = clamp(Math.ceil(minHz * binsPerHz), 0, height - 1);
        const last = clamp(Math.floor(maxHz * binsPerHz), first, height - 1);
        const size = Math.ceil(width / columns) * columns;
        const reset =
            this.source !== data ||
            this.values.length !== size ||
            this.peakHz !== peakHz ||
            this.slope !== slope ||
            this.firstBin !== first ||
            this.lastBin !== last ||
            length < this.length;
        if (reset) {
            this.source = data;
            this.peakHz = peakHz;
            this.slope = slope;
            this.firstBin = first;
            this.lastBin = last;
            this.weights = displayWeights(height, peakHz, slope);
            this.values = new Float32Array(size);
        }
        const added = reset
            ? length
            : length - this.length + ((start - this.start + width) % width);
        this.start = start;
        this.length = length;
        for (let i = Math.max(0, length - added); i < length; i++) {
            const frame = (start + i) % width;
            const offset = frame * height;
            let peak = 0;
            for (let j = first; j <= last; j++) {
                peak = Math.max(peak, data[offset + j] * this.weights[j]);
            }
            this.values[frame] = peak;
        }
        return reset || added > 0;
    }

    visiblePeak(zoom: number, offset: number, dataStart: number, dataEnd: number) {
        if (!this.source || !this.length || dataEnd <= dataStart) return 0;
        const width = this.source.length / this.weights.length;
        const right = (this.length - 0.5) / width - offset;
        const frameAt = (time: number) =>
            clamp(
                Math.floor(((time - dataStart) / (dataEnd - dataStart)) * (this.length - 0.5)),
                0,
                this.length - 1
            );
        const first = frameAt(right - 1 / zoom);
        const last = frameAt(right);
        let peak = 0;
        for (let i = first; i <= last; i++) {
            peak = Math.max(peak, this.values[(this.start + i) % width]);
        }
        return peak;
    }
}
