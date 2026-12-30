import {
    analyzeAcousticFrame,
    analyzeFrameSpectrum,
    analysisCadenceForPrecision,
    analyzeFormantFrames,
    analyzeFormantsAtTimes,
    formantThreshold,
    prepareFormantChunk,
    analyzePitchAndIntensityFrame,
    AnalysisOptions,
    PitchAlgorithm,
    resampleForFormants,
} from '../src/analysis';
import { assessRecording, stages } from '../src/recording-quality';
import { visibleFormant } from '../src/formant-display';
import { translate } from '../src/i18n';
import { Circular2DBuffer, frequencyToScale, scaleToFrequency } from '../src/math-util';
import { detectPulseTimes } from '../src/pulse-analysis';
import {
    accumulateBinPeaks, displayWeights, recordingPeak, restoreSpectrogramDisplay,
    scanRecordingBins, SpectrogramPeaks,
} from '../src/spectrogram-display';
import { fullScaleAmplitude, generateSpectrogram, Scale, SpectrogramWindowFunction } from '../src/spectrogram';
import { liveFrameBatch, liveViewport, recordingTail } from '../src/live-spectrogram';
import {
    amplitudeToDbfs,
    amplitudeToDbspl,
    compressAmplitude,
    dbToLinear,
    expandAmplitude,
    WaveformRenderer,
} from '../src/waveform-render';

const SAMPLE_RATE = 48000;
const FORMANT_SAMPLE_RATE = 11000;
const DEFAULT_OPTIONS: AnalysisOptions = {
    pitchAlgorithm: 'yin',
    minPitchHz: 75,
    maxPitchHz: 500,
    voicingThreshold: 0.6,
    formantCeilingHz: 5500,
    maximumFormants: 5,
    formantWindowLengthSeconds: 0.025,
    preEmphasisFromHz: 50,
    intensityPitchFloorHz: 75,
    splCalibrationDb: 0,
};

function assertNear(name: string, actual: number | null, expected: number, tolerance: number) {
    if (actual === null || !Number.isFinite(actual) || Math.abs(actual - expected) > tolerance) {
        throw new Error(`${name}: expected ${expected} ± ${tolerance}, received ${actual}`);
    }
}

function deterministicNoise(length: number) {
    const result = new Float64Array(length);
    let state = 0x12345678;
    for (let i = 0; i < length; i += 1) {
        state = (1664525 * state + 1013904223) >>> 0;
        result[i] = (state / 0xffffffff) * 2 - 1;
    }
    return result;
}

function testPitchSynchronousPulses() {
    const frequencyHz = 120;
    const durationSeconds = 1;
    const samples = new Float32Array(SAMPLE_RATE * durationSeconds);
    for (let index = 0; index < samples.length; index += 1) {
        const time = index / SAMPLE_RATE;
        samples[index] =
            0.65 * Math.sin(2 * Math.PI * frequencyHz * time) +
            0.18 * Math.sin(4 * Math.PI * frequencyHz * time + 0.2);
    }
    const pitchPoints = new Array(97).fill(0).map((_, index) => ({
        timeSeconds: 0.02 + index * 0.01,
        pitchHz: frequencyHz,
        pitchConfidence: 0.95,
    }));
    const pulses = detectPulseTimes(samples, SAMPLE_RATE, pitchPoints);
    if (pulses.length < 110 || pulses.length > 125) {
        throw new Error(`pulse count: expected about 120, received ${pulses.length}`);
    }
    const periods = pulses.slice(1).map((time, index) => time - pulses[index]);
    const meanPeriod = periods.reduce((sum, period) => sum + period, 0) / periods.length;
    assertNear('pulse period', 1 / meanPeriod, frequencyHz, 0.5);

    const noPulses = detectPulseTimes(samples, SAMPLE_RATE, [
        { timeSeconds: 0.5, pitchHz: null, pitchConfidence: 0 },
    ]);
    if (noPulses.length !== 0) {
        throw new Error(`unvoiced pulse suppression: expected 0, received ${noPulses.length}`);
    }
}

function applyResonator(
    input: Float64Array,
    frequencyHz: number,
    bandwidthHz: number,
    sampleRate: number
) {
    const output = new Float64Array(input.length);
    const radius = Math.exp((-Math.PI * bandwidthHz) / sampleRate);
    const coefficient = 2 * radius * Math.cos((2 * Math.PI * frequencyHz) / sampleRate);
    const radiusSquared = radius * radius;
    for (let i = 0; i < input.length; i += 1) {
        output[i] =
            input[i] +
            coefficient * (i > 0 ? output[i - 1] : 0) -
            radiusSquared * (i > 1 ? output[i - 2] : 0);
    }
    return output;
}

function syntheticAllPoleVowel(sampleRate = FORMANT_SAMPLE_RATE, quantizeToPcm16 = false) {
    const resonances = [500, 1500, 2500, 3500, 4500];
    let workingSignal = deterministicNoise(Math.round(sampleRate * 0.5));
    resonances.forEach((frequency, index) => {
        workingSignal = applyResonator(workingSignal, frequency, 70 + index * 20, sampleRate);
    });
    let peak = 0;
    for (let i = 0; i < workingSignal.length; i += 1) {
        peak = Math.max(peak, Math.abs(workingSignal[i]));
    }
    const signal = new Float32Array(workingSignal.length);
    for (let i = 0; i < workingSignal.length; i += 1) {
        const sample = (0.35 * workingSignal[i]) / peak;
        signal[i] = quantizeToPcm16 ? Math.round(sample * 32767) / 32768 : sample;
    }
    return signal;
}

function syntheticTone(frequencyHz: number, rmsPascals: number, seconds = 0.1) {
    const result = new Float32Array(Math.round(SAMPLE_RATE * seconds));
    const peakPascals = rmsPascals * Math.sqrt(2);
    for (let i = 0; i < result.length; i += 1) {
        result[i] = peakPascals * Math.sin((2 * Math.PI * frequencyHz * i) / SAMPLE_RATE);
    }
    return result;
}

function testPitch(algorithm: PitchAlgorithm) {
    for (const frequency of [80, 120, 200, 440]) {
        const result = analyzeAcousticFrame(syntheticTone(frequency, 0.00002), SAMPLE_RATE, {
            ...DEFAULT_OPTIONS,
            pitchAlgorithm: algorithm,
        });
        assertNear(`${algorithm} ${frequency} Hz pitch`, result.pitchHz, frequency, 1.2);
    }

    const missingFundamental = new Float32Array(Math.round(SAMPLE_RATE * 0.1));
    for (let index = 0; index < missingFundamental.length; index += 1) {
        missingFundamental[index] =
            0.03 *
            (0.65 * Math.sin((2 * Math.PI * 2 * 120 * index) / SAMPLE_RATE) +
                0.5 * Math.sin((2 * Math.PI * 3 * 120 * index) / SAMPLE_RATE) +
                0.3 * Math.sin((2 * Math.PI * 4 * 120 * index) / SAMPLE_RATE) +
                1.2 * Math.sin((2 * Math.PI * 10000 * index) / SAMPLE_RATE));
    }
    const harmonicResult = analyzeAcousticFrame(missingFundamental, SAMPLE_RATE, {
        ...DEFAULT_OPTIONS,
        pitchAlgorithm: algorithm,
    });
    assertNear(
        `${algorithm} missing fundamental with high-frequency contaminant`,
        harmonicResult.pitchHz,
        120,
        1
    );

    const noise = new Float32Array(deterministicNoise(Math.round(SAMPLE_RATE * 0.1)));
    const noiseResult = analyzeAcousticFrame(noise, SAMPLE_RATE, {
        ...DEFAULT_OPTIONS,
        pitchAlgorithm: algorithm,
    });
    if (noiseResult.pitchHz !== null) {
        throw new Error(
            `${algorithm} white noise: expected unvoiced, received ${noiseResult.pitchHz}`
        );
    }
}

function testIntensity() {
    const result = analyzeAcousticFrame(syntheticTone(200, 0.00002), SAMPLE_RATE, DEFAULT_OPTIONS);
    assertNear('0 dB SPL reference tone', result.intensityDbSpl, 0, 0.0005);

    const praatReferenceTone = syntheticTone(200, 0.00002, 0.2);
    const praatReferenceResult = analyzePitchAndIntensityFrame(
        praatReferenceTone,
        SAMPLE_RATE,
        DEFAULT_OPTIONS,
        0.1 * SAMPLE_RATE
    );
    assertNear(
        'Praat 6.6.30 intensity reference',
        praatReferenceResult.intensityDbSpl,
        0.000000002641,
        0.000001
    );

    const silence = new Float32Array(Math.round(SAMPLE_RATE * 0.1));
    const silentResult = analyzePitchAndIntensityFrame(silence, SAMPLE_RATE, DEFAULT_OPTIONS);
    assertNear('Praat silence floor', silentResult.intensityDbSpl, -300, 1e-12);

    const toneWithDc = syntheticTone(200, 0.00002, 0.2);
    for (let index = 0; index < toneWithDc.length; index += 1) {
        toneWithDc[index] += 0.1;
    }
    const dcResult = analyzePitchAndIntensityFrame(
        toneWithDc,
        SAMPLE_RATE,
        DEFAULT_OPTIONS,
        0.1 * SAMPLE_RATE
    );
    assertNear(
        'intensity subtract mean pressure',
        dcResult.intensityDbSpl,
        0,
        // A large DC offset quantizes the much smaller pressure waveform in
        // Float32 audio, so validate mean subtraction at Float32 precision.
        0.0001
    );

    const disabledLayers = analyzePitchAndIntensityFrame(
        praatReferenceTone,
        SAMPLE_RATE,
        DEFAULT_OPTIONS,
        0.1 * SAMPLE_RATE,
        { pitch: false, intensity: false }
    );
    if (disabledLayers.pitchHz !== null) {
        throw new Error(`disabled pitch layer: expected null, received ${disabledLayers.pitchHz}`);
    }
    assertNear('disabled intensity layer', disabledLayers.intensityDbSpl, 0, 0);
}

function testRealtimeAnalysisPrecision() {
    const accurate = analysisCadenceForPrecision('accurate');
    const balanced = analysisCadenceForPrecision('balanced');
    const smooth = analysisCadenceForPrecision('smooth');
    if (
        accurate.pitchStride !== 1 ||
        accurate.formantStride !== 1 ||
        balanced.pitchStride !== 2 ||
        balanced.formantStride !== 4 ||
        smooth.pitchStride !== 4 ||
        smooth.formantStride !== 8
    ) {
        throw new Error('unexpected real-time analysis cadence');
    }
}

function testFormants() {
    const resampledTone = resampleForFormants(syntheticTone(1500, 0.1, 0.2), SAMPLE_RATE, 11000);
    let crossings = 0;
    for (let i = 1; i < resampledTone.length; i += 1) {
        if (resampledTone[i - 1] <= 0 && resampledTone[i] > 0) {
            crossings += 1;
        }
    }
    assertNear('resampler frequency', crossings / (resampledTone.length / 11000), 1500, 10);
    const signal = syntheticAllPoleVowel(FORMANT_SAMPLE_RATE, true);
    const frames = analyzeFormantFrames(signal, FORMANT_SAMPLE_RATE, DEFAULT_OPTIONS);
    if (frames.length !== 72) {
        throw new Error(`Praat frame count: expected 72, received ${frames.length}`);
    }

    // Generated with official Praat 6.6.30, Sound: To Formant (burg), using the
    // same deterministic PCM16 signal and the options above. Tight tolerances
    // catch frame-centre, Gaussian-window, Burg-sign and root-solver regressions.
    const praatReference = [
        [513.937191648, 1509.492099167, 2589.004347864, 3476.164739598, 4528.605165554],
        [528.347458685, 1522.659629405, 2574.712531792, 3488.181198395, 4507.934004596],
        [567.717734392, 1506.942436441, 2489.491837332, 3507.174331971, 4510.796682795],
        [651.972547928, 1524.645321546, 2519.066970126, 3538.61751964, 4556.710100399],
        [576.501617674, 1496.834428503, 2570.068198232, 3549.254298302, 4569.31263075],
        [1497.002437715, 2497.292007516, 3536.117926418, 4505.039454271],
    ];
    const selectedFrames = analyzeFormantsAtTimes(
        signal,
        FORMANT_SAMPLE_RATE,
        praatReference.map((_, index) => 0.234375 + index * 0.00625),
        DEFAULT_OPTIONS
    );
    praatReference.forEach((expectedFormants, referenceIndex) => {
        const frame = frames[33 + referenceIndex];
        const selectedFrame = selectedFrames[referenceIndex];
        assertNear(
            `Praat frame ${34 + referenceIndex} time`,
            frame.timeSeconds,
            0.234375 + referenceIndex * 0.00625,
            1e-12
        );
        expectedFormants.forEach((frequency, formantIndex) => {
            assertNear(
                `Praat frame ${34 + referenceIndex} F${formantIndex + 1}`,
                frame.formantsHz[formantIndex],
                frequency,
                1e-4
            );
            assertNear(
                `selected frame ${34 + referenceIndex} F${formantIndex + 1}`,
                selectedFrame.formantsHz[formantIndex],
                frequency,
                1e-4
            );
        });
        if (!(frame.formantIntensity > 0) || !Number.isFinite(frame.formantIntensity)) {
            throw new Error(`invalid formant intensity at frame ${34 + referenceIndex}`);
        }
    });

    const result = analyzeAcousticFrame(signal, FORMANT_SAMPLE_RATE, DEFAULT_OPTIONS);
    praatReference[3].forEach((frequency, index) => {
        assertNear(`single-frame F${index + 1}`, result.formantsHz[index], frequency, 1e-4);
    });

    // This second official reference also exercises Praat's FFT anti-alias
    // filter and depth-50 sinc interpolation from 48 kHz down to 11 kHz.
    const signal48k = syntheticAllPoleVowel(SAMPLE_RATE, true);
    const frames48k = analyzeFormantFrames(signal48k, SAMPLE_RATE, DEFAULT_OPTIONS);
    const praat48kReference = [
        [586.546153579, 1482.158913686, 2447.601353887, 3254.000812287, 3844.864007288],
        [550.74608772, 1464.077431281, 2492.77680705, 3482.188099078, 3623.306282571],
        [546.842152855, 1468.52212046, 2494.621071871, 3415.15275582, 3764.868958721],
        [547.531588546, 1438.977280498, 2469.686189493, 3287.187260666, 3988.875012931],
        [584.919579633, 1462.029100359, 2459.488323077, 3560.81236373, 3617.712278197],
        [575.795762459, 1516.19076174, 2446.235166158, 3530.58508219, 3888.590985637],
    ];
    praat48kReference.forEach((expectedFormants, referenceIndex) => {
        const frame = frames48k[33 + referenceIndex];
        expectedFormants.forEach((frequency, formantIndex) => {
            assertNear(
                `Praat 48 kHz frame ${34 + referenceIndex} F${formantIndex + 1}`,
                frame.formantsHz[formantIndex],
                frequency,
                0.004
            );
        });
    });
}

function testFormantReadouts() {
    const view = { count: 3, minimumIntensity: 0.01, minHz: 400, maxHz: 3000 };
    const frame = {
        formantsHz: [300, 1500, 3500, 4000],
        formantIntensity: 0.01,
        drawFormants: true,
    };
    assertNear('At visibility threshold', visibleFormant(frame, 1, view), 1500, 0);
    if (
        visibleFormant(frame, 0, view) !== null ||
        visibleFormant(frame, 2, view) !== null ||
        visibleFormant(frame, 3, { ...view, maxHz: 5500 }) !== null ||
        visibleFormant({ ...frame, drawFormants: false }, 1, view) !== null ||
        visibleFormant({ ...frame, formantIntensity: 0.009 }, 1, view) !== null ||
        visibleFormant(frame, 1, { ...view, count: 0 }) !== null
    ) {
        throw new Error('Hidden formant leaked into the readout');
    }
}

function testFormantLevelSelection() {
    const samples = new Float32Array(SAMPLE_RATE * 0.6);
    for (let i = 0; i < SAMPLE_RATE * 0.4; i++) {
        const amplitude = i < SAMPLE_RATE * 0.2 ? 0.6 : 0.006;
        samples[i] = amplitude * Math.sin((2 * Math.PI * 400 * i) / SAMPLE_RATE);
    }
    const times = [0, 0.1, 0.3, 0.5, 0.6];
    const { levels } = prepareFormantChunk(samples, SAMPLE_RATE, times, DEFAULT_OPTIONS);
    const full = analyzeFormantsAtTimes(samples, SAMPLE_RATE, times, DEFAULT_OPTIONS);
    full.forEach((frame, i) => {
        assertNear('Prepass matches Burg window', levels[i], frame.formantIntensity, 0);
    });
    const selected = (range: number) => {
        const minimum = formantThreshold(Math.max(...levels), range);
        return levels.slice(1, 4).filter((level) => level > 0 && level >= minimum).length;
    };
    assertNear('Only loud frame at 30 dB', selected(30), 1, 0);
    assertNear('Include weak frame at 60 dB', selected(60), 2, 0);
}

function testLiveSpectrogram() {
    for (const sampleRate of [44100, 48000]) {
        for (const duration of [0.005, 0.03, 0.1]) {
            const windowSize = Math.round(duration * sampleRate);
            const hop = Math.round(windowSize / 4);
            const fftSize = 2 ** Math.ceil(Math.log2(windowSize));
            const lookahead = Math.ceil(0.025 * sampleRate);
            const samples = new Float32Array(deterministicNoise(24576));
            const options = { sampleRate, windowSize, fftSize, windowStepSize: hop, scaleSize: 32 };
            const offline = generateSpectrogram(samples, 0, samples.length - lookahead, options);
            let cursor = 0;
            let received = 0;
            let frames = 0;
            const chunks: Float32Array[] = [];
            // Include callbacks that produce no frame and a backlog longer than 180 ms.
            for (const blocks of [1, 1, 4, 1, 12, 2, 3]) {
                for (let i = 0; i < blocks; i++) {
                    chunks.push(samples.slice(received, received + 1024));
                    received += 1024;
                }
                const batch = liveFrameBatch(cursor, received, windowSize, hop, lookahead);
                if (!batch) continue;
                const start = Math.max(0, batch.start - 1024);
                const input = recordingTail(chunks, received - start);
                const result = generateSpectrogram(input, batch.start - start, batch.length, options);
                const offset = frames * options.scaleSize;
                if (result.spectrogram.some((v, i) => v !== offline.spectrogram[offset + i])) {
                    throw new Error('Live spectrum diverged from contiguous PCM');
                }
                frames += result.windowCount;
                cursor = batch.nextStart;
            }
            assertNear('Live frame count', frames, offline.windowCount, 0);
            assertNear('No lost hop remainder', cursor, frames * hop, 0);
        }
    }
    for (const [windowSize, fftSize] of [[240, 256], [1440, 2048]]) {
        const bin = fftSize / 8;
        for (const shape of ['gaussian', 'hanning', 'rectangular'] as const) {
            const ref = fullScaleAmplitude(windowSize, fftSize, shape);
            for (const gain of [1, 0.1, 0.001]) {
                const pcm = Float32Array.from({ length: windowSize }, (_, i) =>
                    gain * Math.sin(2 * Math.PI * bin * i / fftSize)
                );
                const { spectrogram } = generateSpectrogram(pcm, 0, windowSize, {
                    windowSize, fftSize, sampleRate: SAMPLE_RATE, windowFunction: shape,
                });
                assertNear('Fixed dBFS tone', 20 * Math.log10(spectrogram[bin] / ref),
                    20 * Math.log10(gain), 0.01);
            }
        }
    }
    for (const capacity of [1067, 6400]) {
        for (const width of [1080, 1280, 1600]) {
            for (const count of [5, capacity - 3, capacity + 14, 10000001]) {
                const view = liveViewport(count, capacity, width, 1.5, 0.1);
                const position = (count - view.offset * capacity) / view.framesPerPixel;
                assertNear('Stable pixel grid', position, Math.round(position), 1e-7);
                assertNear('Bounded scroll error', position, (count - 0.1 * capacity) /
                    view.framesPerPixel, 0.500001);
            }
        }
    }
}

async function testRecordingPeak() {
    if (restoreSpectrogramDisplay().fileReference !== 'visible' ||
        restoreSpectrogramDisplay({ fileAutoScale: false }).fileReference !== 'full-scale' ||
        restoreSpectrogramDisplay({ fileReference: 'recording' }).fileReference !== 'recording') {
        throw new Error('Spectrogram reference migration failed');
    }
    const bins = new Float32Array(3);
    assertNear('Silent recording', recordingPeak(bins, 2000, 0, 2000, 6), 0, 0);
    accumulateBinPeaks(bins, new Float32Array([0, 8, 1, 0, 1, 5, 0, 1, 2]));
    assertNear('Peak outside the zoomed view', recordingPeak(bins, 2000, 0, 2000, 0), 8, 0);
    assertNear('Weighted maximum over time', recordingPeak(bins, 2000, 0, 2000, 6),
        5 * 10 ** (6 / 20), 1e-5);
    assertNear('Restrict peak to display band', recordingPeak(bins, 2000, 0, 1000, 6), 8, 0);

    const options = { sampleRate: 48000, windowSize: 240, fftSize: 256,
        windowStepSize: 60, scaleSize: 64 };
    const samples = new Float32Array(2050 * 60 + 240 + 17);
    samples[1024 * 60 + 1] = 0.8;
    samples[2050 * 60 + 120] = 1;
    const expected = new Float32Array(options.scaleSize);
    accumulateBinPeaks(expected, generateSpectrogram(samples, 0, samples.length, options).spectrogram);
    const compute = async (start: number, length: number) =>
        generateSpectrogram(samples, start, length, options).spectrogram;
    const progress: number[] = [];
    const actual = await scanRecordingBins(samples.length, 240, 60, 64, compute, (value) => {
        progress.push(value);
        return true;
    });
    if (!actual || actual.some((v, i) => v !== expected[i]) ||
        progress.length !== 3 || progress[2] !== 1) {
        throw new Error('Chunked spectral peak diverged from whole recording');
    }
    const aborted = await scanRecordingBins(samples.length, 240, 60, 64, compute, () => false);
    if (aborted !== null) throw new Error('Cancelled scan returned a partial peak');
}

function testSpectrogramDisplayPreEmphasis() {
    // The FFT cache should not bake in a second pre-emphasis filter.
    const peakForTone = (frequencyHz: number) => {
        const samples = syntheticTone(frequencyHz, 0.05, 0.1);
        const { spectrogram } = generateSpectrogram(samples, 0, samples.length, {
            windowSize: 4096,
            fftSize: 4096,
            windowStepSize: 4096,
            sampleRate: SAMPLE_RATE,
            windowFunction: 'rectangular',
        });
        return Math.max(...spectrogram);
    };
    assertNear('unweighted FFT', peakForTone(375), peakForTone(3000), 1e-6);
    const weights = displayWeights(5, 2000, 6);
    assertNear('pre-emphasis at 500 Hz', 20 * Math.log10(weights[1]), -6, 1e-5);
    assertNear('pre-emphasis at 1 kHz', weights[2], 1, 0);
    assertNear('pre-emphasis at 2 kHz', 20 * Math.log10(weights[4]), 6, 1e-5);
    assertNear('DC with emphasis', weights[0], 0, 0);
    assertNear('DC without emphasis', displayWeights(5, 2000, 0)[0], 1, 0);

    const buffer = new Circular2DBuffer(Float32Array, 5, 3, 1);
    const peaks = new SpectrogramPeaks();
    const update = (slope = 0, maxHz = 2000) => peaks.update(buffer, 2, 2000, 0, maxHz, slope);
    buffer.enqueue(new Float32Array([0, 8, 0, 0, 0, 4, 0, 0, 0, 0, 1, 0, 0, 0, 2]));
    update();
    assertNear('packed peak texture length', peaks.values.length, 6, 0);
    assertNear('silent frame', peaks.values[2], 0, 0);
    assertNear('whole viewport', peaks.visiblePeak(1, 0, 0, 1), 8, 0);
    assertNear('zoomed viewport', peaks.visiblePeak(4, 0, 0, 1), 2, 0);
    assertNear('panned viewport', peaks.visiblePeak(4, 0.7, 0, 1), 8, 0);
    buffer.enqueue(new Float32Array([0, 1, 0]));
    update();
    assertNear('wrapped live peak', peaks.visiblePeak(1, 0, 0, 0.9), 4, 0);
    update(6);
    assertNear('weighted peak', peaks.visiblePeak(1, 0, 0, 1), 4 * weights[4], 1e-5);
    update(6, 1000);
    assertNear('exclude out-of-band peak', peaks.visiblePeak(1, 0, 0, 1), 1, 0);
    buffer.clear();
    update();
    assertNear('empty spectrum', peaks.visiblePeak(1, 0, 0, 1), 0, 0);
}

function testFrequencyScales() {
    const scales: Scale[] = ['linear', 'log', 'mel', 'bark', 'erb'];
    const frequencies = [0, 75, 250, 1000, 5500, 10000];
    for (const scale of scales) {
        let previous = -1;
        for (const frequency of frequencies) {
            const scaled = frequencyToScale(frequency, scale);
            if (scaled < previous) {
                throw new Error(`${scale} scale is not monotonic at ${frequency} Hz`);
            }
            assertNear(
                `${scale} scale round trip`,
                scaleToFrequency(scaled, scale),
                frequency,
                Math.max(1e-6, frequency * 1e-9)
            );
            previous = scaled;
        }
    }
}

function testWaveformDisplayMath() {
    assertNear('−6 dB linear gain', dbToLinear(-6), 0.501187, 0.000001);
    assertNear('half-scale dBFS', amplitudeToDbfs(0.5), -6.0206, 0.0001);
    assertNear('one pascal dB SPL', amplitudeToDbspl(1), 93.9794, 0.0001);
    assertNear('log enhancement sign', compressAmplitude(-0.1), -0.407125, 0.000001);
    assertNear('log enhancement full scale', compressAmplitude(1), 1, 1e-12);
    assertNear('log enhancement inverse', expandAmplitude(compressAmplitude(-0.1)), -0.1, 1e-12);
}

function testLiveMeter() {
    const canvas = { getContext: () => ({}) } as unknown as HTMLCanvasElement;
    const levels = { classList: { remove: () => {} } } as unknown as HTMLElement;
    const renderer = new WaveformRenderer(canvas, levels);
    renderer.startLive(1000, 2);
    if (renderer.readLiveLevels() !== null) throw new Error('Empty meter should have no readings');
    const quiet = new Float32Array(400).fill(0.125);
    renderer.appendLive(quiet, 0.4);
    renderer.updateDisplay({ gainDb: 24, autoFitView: true });
    assertNear('Raw input ignores display gain', renderer.readLiveLevels()!.peak, 0.125, 0);
    renderer.appendLive(new Float32Array([-1]), 0.401);
    renderer.appendLive(quiet, 0.801);
    const recent = renderer.readLiveLevels()!;
    assertNear('300 ms RMS', recent.rms, 0.125, 1e-9);
    assertNear('300 ms peak', recent.peak, 0.125, 0);
    assertNear('Single negative overload held between reads', recent.hold, 1, 0);
    renderer.appendLive(new Float32Array(1050).fill(0.75), 1.851);
    assertNear('Peak remains after 1.45 s', renderer.readLiveLevels()!.hold, 1, 0);
    renderer.appendLive(quiet, 2.251);
    const wrapped = renderer.readLiveLevels()!;
    assertNear('Expired overload and retained lower peak', wrapped.hold, 0.75, 0);
    assertNear('RMS across ring-buffer wrap', wrapped.rms, 0.125, 1e-9);
    renderer.startLive(1000, 2);
    renderer.appendLive(new Float32Array(10), 0.01);
    assertNear('New recording clears held peak', renderer.readLiveLevels()!.hold, 0, 0);
}

function testSpectrogramWindowFunctions() {
    const functions: SpectrogramWindowFunction[] = [
        'rectangular',
        'hamming',
        'bartlett',
        'welch',
        'hanning',
        'gaussian',
    ];
    const samples = syntheticTone(440, 0.05, 0.02);
    const defaultResult = generateSpectrogram(samples, 0, samples.length, {
        windowSize: 240,
        fftSize: 512,
        windowStepSize: 240,
        sampleRate: SAMPLE_RATE,
        scaleSize: 128,
    });
    if (defaultResult.options.windowFunction !== 'gaussian') {
        throw new Error('Gaussian must be the default spectrogram window');
    }
    for (const windowFunction of functions) {
        const result = generateSpectrogram(samples, 0, samples.length, {
            windowSize: 240,
            fftSize: 512,
            windowStepSize: 240,
            sampleRate: SAMPLE_RATE,
            scaleSize: 128,
            windowFunction,
        });
        if (
            result.options.windowFunction !== windowFunction ||
            result.spectrogram.some((value) => !Number.isFinite(value))
        ) {
            throw new Error(`invalid ${windowFunction} spectrogram window result`);
        }
    }
}

function testLocalization() {
    if (translate('导入音频', 'en') !== 'Import audio') {
        throw new Error('English localization did not translate a known label');
    }
    if (translate('导入音频', 'zh') !== '导入音频') {
        throw new Error('Chinese localization did not preserve its source label');
    }
    if (translate('实时分析精度', 'en') !== 'Real-time analysis precision') {
        throw new Error('Performance settings localization is incomplete');
    }
    if (translate('扩选', 'en') !== 'Expand' || translate('返回', 'en') !== 'Back') {
        throw new Error('Spectrogram view controls localization is incomplete');
    }
    if (
        translate('线性振幅', 'en') !== 'Linear amplitude' ||
        translate('自动适配当前视图', 'en') !== 'Auto-fit current view' ||
        translate('整段录音峰值基准', 'en') !== 'Whole-recording peak reference'
    ) {
        throw new Error('Waveform settings localization is incomplete');
    }
    if (
        !translate(
            '自定义语音建议：较短窗口突出时间变化与共振峰，较长窗口突出基频与谐波；可从 15 ms 开始按目标调节。',
            'en'
        ).startsWith('Custom speech tip:')
    ) {
        throw new Error('Mode-specific spectrogram guidance localization is incomplete');
    }
    if (translate('user-audio.wav', 'en') !== 'user-audio.wav') {
        throw new Error('Localization changed an unknown user-provided label');
    }
}

function testFrameSpectrum() {
    const settings = { windowMs: 30, order: 10, ceilingHz: 5500, preEmphasisHz: 50 };
    const samples = syntheticAllPoleVowel();
    const frame = analyzeFrameSpectrum(samples, FORMANT_SAMPLE_RATE, settings);
    if (!frame?.envelopeDb) throw new Error('Expected a Burg envelope for voiced input');
    const [reference] = analyzeFormantsAtTimes(samples, FORMANT_SAMPLE_RATE, [0.25], {
        formantWindowLengthSeconds: 0.03,
    });
    if (frame.formantsHz.length !== 5) throw new Error('Unexpected pole count');
    frame.formantsHz.forEach((hz, i) => {
        const frequency = reference.formantsHz[i];
        const bandwidth = reference.formantBandwidthsHz[i];
        if (frequency === null || bandwidth === null) throw new Error('Missing reference pole');
        assertNear('Spectrum pole frequency', hz, frequency, 1e-6);
        assertNear('Spectrum bandwidth', frame.formantBandwidthsHz[i], bandwidth, 1e-6);
    });
    // Independently reconstruct the all-pole response from conjugate roots.
    // Take differences so the common gain and 0 dB reference cancel.
    const response = (bin: number) => {
        let db = 0;
        for (let i = 0; i < reference.formantsHz.length; i++) {
            const hz = reference.formantsHz[i]!;
            const radius = Math.exp(-Math.PI * reference.formantBandwidthsHz[i]! / FORMANT_SAMPLE_RATE);
            for (const sign of [-1, 1]) {
                const angle = 2 * Math.PI * (bin * frame.binHz + sign * hz) / FORMANT_SAMPLE_RATE;
                db -= 10 * Math.log10(1 + radius ** 2 - 2 * radius * Math.cos(angle));
            }
        }
        return db;
    };
    for (const bin of [70, 185, 509, 801]) {
        assertNear('Burg envelope shape', frame.envelopeDb[bin] - frame.envelopeDb[300],
            response(bin) - response(300), 0.02);
    }
    const peak = Math.max(...frame.fftDb);
    const lpcPeak = Math.max(...frame.envelopeDb);
    assertNear('Shared spectrum peak', Math.max(peak, lpcPeak), 0, 1e-6);
    if (Math.abs(peak - lpcPeak) < 0.1) throw new Error('Spectra appear independently normalized');
    assertNear('Spectrum ceiling', frame.binHz * (frame.fftDb.length - 1), 5500, 1e-6);
    const quiet = analyzeFrameSpectrum(samples.map((x) => x * 0.25), FORMANT_SAMPLE_RATE, settings);
    if (!quiet?.envelopeDb) throw new Error('Missing envelope after scaling input');
    assertNear('Relative spectrum', Math.max(...quiet.fftDb), peak, 1e-5);
    assertNear('Relative envelope', Math.max(...quiet.envelopeDb), lpcPeak, 1e-5);
    const lowRate = analyzeFrameSpectrum(samples, 8000, { ...settings, order: 8 });
    if (!lowRate || lowRate.formantsHz.length !== 4) throw new Error('LPC order ignored');
    assertNear('Nyquist limit', lowRate.binHz * (lowRate.fftDb.length - 1), 4000, 1e-6);
    if (analyzeFrameSpectrum(new Float32Array(4800), 48000, settings) !== null) {
        throw new Error('Silence must not yield a normalized spectrum');
    }
}

function testAbsoluteFrameSpectrum() {
    const rate = 48000;
    const settings = { windowMs: 30, order: 10, ceilingHz: 5500, preEmphasisHz: 50, reference: 'dbfs' as const };
    const bin = 3072; // 18 kHz at FFT size 8192: above the old 10 kHz display limit.
    const tone = Float32Array.from({ length: 4800 }, (_, i) =>
        Math.sin(2 * Math.PI * bin * i / 8192)
    );
    const frame = analyzeFrameSpectrum(tone, rate, settings)!;
    if (frame.envelopeDb || frame.formantsHz.length || frame.reference !== 'dbfs') {
        throw new Error('Full scale mode should bypass LPC by default');
    }
    assertNear('Absolute spectrum Nyquist', frame.binHz * (frame.fftDb.length - 1), rate / 2, 1e-6);
    assertNear('Full scale sinusoid', frame.fftDb[bin], 0, 0.01);
    assertNear('Full scale sinusoid RMS', frame.rmsDbfs, -3.0103, 0.01);
    const quiet = analyzeFrameSpectrum(tone.map(x => x * 0.001), rate, settings)!;
    assertNear('Cross-frame amplitude difference', quiet.fftDb[bin] - frame.fftDb[bin], -60, 0.01);
    if (!quiet.lowEnergy || frame.lowEnergy) throw new Error('Incorrect low energy warning');
    const boosted = analyzeFrameSpectrum(tone.map(x => x * 0.001), rate, { ...settings, preEmphasis: true })!;
    const a = Math.exp(-2 * Math.PI * 50 / rate);
    const gain = 10 * Math.log10(1 + a*a - 2*a*Math.cos(2*Math.PI*bin/8192));
    assertNear('Pre-emphasis response', boosted.fftDb[bin] - quiet.fftDb[bin], gain, 0.01);
    assertNear('RMS independent of pre-emphasis', boosted.rmsDbfs, quiet.rmsDbfs, 1e-6);
    const dc = analyzeFrameSpectrum(new Float32Array(4800).fill(0.5), rate, settings)!;
    assertNear('DC not doubled', dc.fftDb[0], -6.0206, 0.01);
    const nyquist = analyzeFrameSpectrum(Float32Array.from({length: 4800}, (_, i) => i % 2 ? -0.5 : 0.5), rate, settings)!;
    assertNear('Nyquist not doubled', nyquist.fftDb[nyquist.fftDb.length - 1], -6.0206, 0.01);
    const silence = analyzeFrameSpectrum(new Float32Array(4800), rate, settings)!;
    if (!silence.lowEnergy || silence.fftDb.some(db => db !== -150)) throw new Error('Invalid absolute silence');
    const vowel = syntheticAllPoleVowel();
    const lpc = analyzeFrameSpectrum(vowel, FORMANT_SAMPLE_RATE, { ...settings, includeLpc: true, preEmphasis: true });
    const quietLpc = analyzeFrameSpectrum(vowel.map(x => x * 0.0001), FORMANT_SAMPLE_RATE, { ...settings, includeLpc: true, preEmphasis: true });
    if (!lpc?.envelopeDb || !quietLpc?.envelopeDb || !quietLpc.lowEnergy) {
        throw new Error('Optional absolute LPC or its low-energy warning missing');
    }
    assertNear('Absolute LPC gain tracks input', quietLpc.envelopeDb[300] - lpc.envelopeDb[300], -80, 0.03);
    const relative = analyzeFrameSpectrum(vowel.map(x => x * 0.0001), FORMANT_SAMPLE_RATE, { ...settings, reference: 'relative' });
    if (!relative?.lowEnergy) throw new Error('Relative peak normalization must not conceal low energy');
}

function testRecordingQuality() {
    const rate = 48000;
    const samples = stages.map(({ duration }) => new Float32Array(duration * rate));
    const silent = assessRecording(samples, rate);
    if (silent.snr !== null || silent.mains || silent.gated !== null || silent.highShare !== null) {
        throw new Error('Digital silence should not yield a quality estimate');
    }
    const [quiet, vowel, ramp, hiss, alternating] = samples;
    const tone = (hz: number, i: number) => Math.sin((2 * Math.PI * hz * i) / rate);
    quiet.forEach((_, i) => (quiet[i] = 0.001 * tone(50, i)));
    vowel.forEach((_, i) => (vowel[i] = 0.1 * tone(200, i)));
    ramp.forEach((_, i) => (ramp[i] = (i < rate ? 0.01 : 0.1) * tone(200, i)));
    hiss.forEach((_, i) => (hiss[i] = 0.1 * tone(6000, i)));
    alternating.forEach((_, i) => {
        if (Math.floor(i / (rate * 2)) % 2 === 0) alternating[i] = 0.1 * tone(200, i);
    });
    alternating[0] = -1;
    const report = assessRecording(samples, rate);
    assertNear('Background RMS', report.noise, -63.01, 0.01);
    assertNear('Voice SNR', report.snr, 40, 0.01);
    assertNear('Peak', report.peak, 0, 0);
    assertNear('Clipped samples', report.clipping, 100 / (33 * rate), 1e-10);
    assertNear('Steady pitch spread', report.pitchSpread, 0, 0.1);
    assertNear('Crescendo', report.rampChange, 20, 0.01);
    assertNear('High-frequency energy', report.highShare, 100, 0.01);
    const { db, binHz } = report.background;
    const power = db.reduce((sum, value) => sum + 10 ** (value / 10) * binHz, 0);
    assertNear('Integrated PSD', 10 * Math.log10(power), report.noise, 0.01);
    if (report.mains !== 50 || !report.gated || !Number.isFinite(power)) {
        throw new Error('Expected mains peak and silent pauses');
    }
}

testFrameSpectrum();
testAbsoluteFrameSpectrum();
testRecordingQuality();
testPitch('yin');
testPitch('autocorrelation');
testPitchSynchronousPulses();
testIntensity();
testRealtimeAnalysisPrecision();
testFormants();
testFormantReadouts();
testFormantLevelSelection();
testLiveSpectrogram();
testSpectrogramDisplayPreEmphasis();
testFrequencyScales();
testWaveformDisplayMath();
testLiveMeter();
testSpectrogramWindowFunctions();
testLocalization();

testRecordingPeak().then(() => {
    console.log('Synthetic pitch, SPL, formant and spectrogram checks passed.');
});
