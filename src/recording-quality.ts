import { FFT } from 'jsfft';
import { CLIPPING_THRESHOLD } from './math-util';
import { analyzePitchAndIntensityFrame } from './analysis';

export const stages = [
    { title: '保持安静', duration: 10 },
    { title: '平稳持续发 /a/ 音', duration: 5 },
    { title: '从轻声逐渐增大音量', duration: 6 },
    { title: '持续发 /s/ 音', duration: 4 },
    { title: '说话和停顿交替，每两秒切换', duration: 8 },
];

export function level(samples: Float32Array) {
    let peak = 0;
    let power = 0;
    let clipped = 0;
    for (const sample of samples) {
        const amplitude = Math.abs(sample);
        peak = Math.max(peak, amplitude);
        power += amplitude * amplitude;
        if (amplitude >= CLIPPING_THRESHOLD) clipped++;
    }
    return {
        peak: 20 * Math.log10(peak),
        rms: 10 * Math.log10(power / samples.length),
        clipped,
    };
}

// Average one-sided, Hann-windowed periodograms in linear power units.
function spectrum(samples: Float32Array, rate: number) {
    const size = 2 ** Math.ceil(Math.log2(rate / 4));
    const window = Float32Array.from(
        { length: size },
        (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size)
    );
    const power = new Float64Array(size / 2);
    const frame = new Float32Array(size);
    let count = 0;
    for (let start = 0; start + size <= samples.length; start += size / 2) {
        for (let i = 0; i < size; i++) frame[i] = samples[start + i] * window[i];
        const { real, imag } = FFT(frame);
        for (let i = 1; i < power.length; i++) power[i] += real[i] ** 2 + imag[i] ** 2;
        count++;
    }
    // jsfft already scales amplitudes by 1/sqrt(size). Hann mean square is 3/8.
    const scale = 2 / (rate * 0.375 * count);
    return { db: power.map((p) => 10 * Math.log10(p * scale)), binHz: rate / size };
}

export type Spectrum = ReturnType<typeof spectrum>;

function mainsPeak({ db, binHz }: Spectrum) {
    // Compare local peaks with the median of the nearby low-frequency bins.
    const low = db.slice(Math.ceil(25 / binHz), Math.ceil(90 / binHz)).sort();
    const median = low[Math.floor(low.length / 2)];
    const peaks = [50, 60].map((hz) => {
        const i = Math.round(hz / binHz);
        return { hz, value: db[i] };
    });
    const peak = peaks[0].value > peaks[1].value ? peaks[0] : peaks[1];
    return peak.value > -100 && peak.value > median + 12 ? peak.hz : null;
}

function highFrequencyShare({ db, binHz }: Spectrum) {
    if (db.length * binHz < 8000) return null;
    let high = 0;
    let total = 0;
    db.forEach((value, index) => {
        const power = 10 ** (value / 10);
        if (index * binHz >= 4000) high += power;
        total += power;
    });
    return total > 0 ? (100 * high) / total : null;
}

function pitchSpread(vowel: Float32Array, rate: number) {
    const pitches: number[] = [];
    for (let i = 1; i < 50; i++) {
        const { pitchHz } = analyzePitchAndIntensityFrame(
            vowel,
            rate,
            {},
            Math.round((i * rate) / 10),
            { pitch: true, intensity: false }
        );
        if (pitchHz !== null) pitches.push(pitchHz);
    }
    if (pitches.length < 20) return null;
    const mean = pitches.reduce((a, b) => a + b) / pitches.length;
    return Math.sqrt(pitches.reduce((sum, hz) => sum + (hz - mean) ** 2, 0) / pitches.length);
}

export function assessRecording(samples: Float32Array[], rate: number) {
    const [quiet, vowel, rising, hiss, alternating] = samples;
    const levels = samples.map(level);
    const noise = levels[0].rms;
    const powerRatio = 10 ** ((levels[1].rms - noise) / 10);
    const snr =
        Number.isFinite(powerRatio) && powerRatio > 1 ? 10 * Math.log10(powerRatio - 1) : null;
    const background = spectrum(quiet, rate);
    const rampChange = level(rising.subarray(-rate)).rms - level(rising.subarray(0, rate)).rms;
    // Sample the middle of each two-second interval to avoid speech onsets.
    const intervals = [1, 3, 5, 7].map(
        (sec) =>
            level(
                alternating.subarray(Math.round((sec - 0.5) * rate), Math.round((sec + 0.5) * rate))
            ).rms
    );
    const validPauses = intervals[0] > noise + 6 && intervals[2] > noise + 6;
    const clipped = levels.reduce((sum, part) => sum + part.clipped, 0);
    const length = samples.reduce((sum, part) => sum + part.length, 0);
    return {
        noise,
        snr,
        peak: Math.max(...levels.map((part) => part.peak)),
        clipping: (100 * clipped) / length,
        background,
        mains: mainsPeak(background),
        pitchSpread: snr !== null && snr > 6 ? pitchSpread(vowel, rate) : null,
        rampChange: Number.isFinite(rampChange) && levels[2].rms > noise + 6 ? rampChange : null,
        highShare: levels[3].rms > noise + 6 ? highFrequencyShare(spectrum(hiss, rate)) : null,
        gated:
            validPauses && Number.isFinite(noise)
                ? Math.max(intervals[1], intervals[3]) < noise - 12
                : null,
    };
}

export type QualityReport = ReturnType<typeof assessRecording>;
