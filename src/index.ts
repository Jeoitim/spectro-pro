import debounce from 'lodash.debounce';

import {
    AcousticAnalysis,
    formantThreshold,
    analysisCadenceForPrecision,
    AnalysisOptions,
    PitchAlgorithm,
    RealtimeAnalysisPrecision,
    SpectrumOptions,
} from './analysis';
import { decodeFile } from './audio-import';
import { AURORA_GRADIENT } from './color-util';
import initialiseControlsUi from './controls-ui';
import {
    AnalysisTaskSnapshot,
    CursorSnapshot,
    EditAvailability,
    LayerDisplayOptions,
    LiveSnapshot,
    MediaListItem,
    PerformanceSettings,
    SelectionSnapshot,
    SpectrogramAnalysisSettings,
    SpectrogramMode,
    TransportSnapshot,
    UiController,
} from './controls-ui/App';
import { FormantDisplay, visibleFormant } from './formant-display';
import { t } from './i18n';
import { Circular2DBuffer, clamp, frequencyToScale, scaleToFrequency } from './math-util';
import { microphoneError, openMicrophone, watchMicrophone } from './microphone';
import { analysisLimitSeconds } from './offline-limit';
import { getPlotSelectionTheme } from './plot-theme';
import { liveFrameBatch, liveViewport, recordingTail } from './live-spectrogram';
import { fullScaleAmplitude, SpectrogramWindowFunction } from './spectrogram';
import { accumulateBinPeaks, scanRecordingBins } from './spectrogram-display';
import { RenderParameters, SpectrogramGPURenderer } from './spectrogram-render';
import {
    offThreadAnalyzeAcoustics,
    offThreadFormantLevels,
    offThreadFormantFit,
    offThreadFrameSpectrum,
    offThreadGenerateEntireSpectrogram,
    offThreadGenerateSpectrogram,
    prepareAcousticWorkers,
} from './worker-util';
import { WaveformDisplayOptions, WaveformRenderer, WaveformThemeName } from './waveform-render';

const AUDIO_CHUNK_SIZE = 1024;
const SPECTROGRAM_HEIGHT = 512;
const HISTORY_SECONDS = 8;
const PITCH_FLOOR_HZ = 75;
const PITCH_CEILING_HZ = 500;
const INTENSITY_FLOOR_DB_SPL = 50;
const INTENSITY_CEILING_DB_SPL = 100;

interface ModeConfiguration {
    windowSize: number;
    fftSize: number;
    hopSize: number;
    historyCapacity: number;
}

interface AnalysisPoint extends AcousticAnalysis {
    timeSeconds: number;
}

interface ProcessRequest {
    sampleRate: number;
    received: number;
}

interface OfflineModeCache {
    spectrogram: Float32Array;
    analyses: AnalysisPoint[];
    pulseTimes: number[];
    windowCount: number;
    windowSize: number;
    windowStepSize: number;
    fullScale: number;
    windowFunction: SpectrogramWindowFunction;
    fftSize: number;
    analysisRevision: number;
    dataStartSeconds: number;
    dataEndSeconds: number;
    complete: boolean;
    pitchAnalysisRevision: number;
    formantAnalysisRevision: number;
    acousticAnalysisPending: boolean;
    fillingFormants?: boolean;
    acousticFormantsRequested: boolean;
    acousticRetryCount: number;
    acousticRetryTimer: number | null;
}

interface MediaViewState {
    zoom: number;
    timeOffset: number;
}

interface MediaItem {
    id: string;
    name: string;
    type: 'file' | 'recording';
    state: 'ready' | 'analyzing' | 'error';
    durationSeconds: number;
    sampleRate: number;
    samples: Float32Array;
    modes: Partial<Record<SpectrogramMode, OfflineModeCache>>;
    views: Partial<Record<SpectrogramMode, MediaViewState>>;
    edited: boolean;
    wavBlob?: Blob;
}

// Keep chunk boundaries identical when a quieter region is opened later.
// Resampling and pre-emphasis need the same surrounding audio on both passes.
function formantChunks(item: MediaItem, cache: OfflineModeCache, options: AnalysisOptions) {
    const rate = item.sampleRate;
    const padding = Math.max(
        cache.windowSize,
        Math.ceil(Math.max(0.08, options.formantWindowLengthSeconds * 2) * rate)
    );
    const centre = (i: number) =>
        Math.round(cache.dataStartSeconds * rate) + i * cache.windowStepSize + cache.windowSize / 2;
    const count = Math.ceil(cache.windowCount / 750);
    return Array.from({ length: count }, (_, i) => {
        const firstIndex = Math.floor((i * cache.windowCount) / count);
        const endIndex = Math.floor(((i + 1) * cache.windowCount) / count);
        const start = Math.max(0, Math.floor(centre(firstIndex)) - padding);
        const end = Math.ceil(centre(endIndex - 1)) + padding;
        return {
            firstIndex,
            endIndex,
            samples: item.samples.subarray(start, end),
            time: (index: number) => (centre(index) - start) / rate,
        };
    });
}

interface AudioClipboard {
    samples: Float32Array;
    sampleRate: number;
    sourceName: string;
}

interface SessionStatistics {
    pitchFrames: number;
    intensityFrames: number;
    voicedFrames: number;
    pitchSum: number;
    pitchMin: number;
    pitchMax: number;
    intensityPowerSum: number;
}

function nextPowerOfTwo(value: number) {
    return 2 ** Math.ceil(Math.log2(value));
}

function modeConfiguration(
    mode: SpectrogramMode,
    sampleRate: number,
    customWindowLengthMs: number
): ModeConfiguration {
    const durationSeconds =
        mode === 'broadband' ? 0.005 : mode === 'narrowband' ? 0.03 : customWindowLengthMs / 1000;
    const windowSize = Math.max(32, Math.round(sampleRate * durationSeconds));
    // Praat keeps the time step tied to the analysis window (roughly four
    // frames per window), never to the duration of the sound.
    const hopSize = Math.max(1, Math.round(windowSize / 4));
    return {
        windowSize,
        fftSize: nextPowerOfTwo(windowSize),
        hopSize,
        historyCapacity: Math.ceil((HISTORY_SECONDS * sampleRate) / hopSize),
    };
}

function emptyStatistics(): SessionStatistics {
    return {
        pitchFrames: 0,
        intensityFrames: 0,
        voicedFrames: 0,
        pitchSum: 0,
        pitchMin: Number.POSITIVE_INFINITY,
        pitchMax: Number.NEGATIVE_INFINITY,
        intensityPowerSum: 0,
    };
}

function resampleSamples(samples: Float32Array, sourceRate: number, targetRate: number) {
    if (samples.length === 0) {
        return new Float32Array();
    }
    if (sourceRate === targetRate) {
        return new Float32Array(samples);
    }
    const targetLength = Math.max(1, Math.round((samples.length * targetRate) / sourceRate));
    const result = new Float32Array(targetLength);
    const scale = sourceRate / targetRate;
    for (let index = 0; index < targetLength; index += 1) {
        const sourcePosition = index * scale;
        const left = Math.min(samples.length - 1, Math.floor(sourcePosition));
        const right = Math.min(samples.length - 1, left + 1);
        const fraction = sourcePosition - left;
        result[index] = samples[left] + (samples[right] - samples[left]) * fraction;
    }
    return result;
}

class SpectroEngine {
    private readonly ui: UiController;

    private readonly canvas: HTMLCanvasElement;

    private readonly overlay: HTMLCanvasElement;

    private readonly staticOverlay = document.createElement('canvas');

    private staticOverlayKey = '';

    private staticOverlayHistory: AnalysisPoint[] | null = null;

    private staticOverlayLastPoint: AnalysisPoint | undefined;

    private readonly stage: HTMLElement;

    private readonly waveformStage: HTMLElement;

    private readonly waveformRenderer: WaveformRenderer;

    private renderer: SpectrogramGPURenderer;

    private spectrogramBuffer: Circular2DBuffer<Float32Array>;

    private analysisHistory: AnalysisPoint[] = [];

    private mode: SpectrogramMode = 'broadband';

    private customWindowLengthMs = 15;

    private windowFunction: SpectrogramWindowFunction = 'gaussian';

    private spectrogramAnalysisRevision: Record<SpectrogramMode, number> = {
        broadband: 0,
        narrowband: 0,
        custom: 0,
    };

    private acousticAnalysisRevision = 0;

    private sampleRate = 48000;

    private renderParameters: Partial<RenderParameters> = {
        zoom: 1,
        timeOffset: 0,
        minFrequencyHz: 0,
        maxFrequencyHz: 5500,
        scale: 'linear',
        gradient: AURORA_GRADIENT,
    };

    private analysisOptions: AnalysisOptions = {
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

    private layerDisplayOptions: LayerDisplayOptions = {
        pitchFloorHz: PITCH_FLOOR_HZ,
        pitchCeilingHz: PITCH_CEILING_HZ,
        pitchLineWidth: 2.5,
        pitchFrequencyAligned: false,
        formantsToDisplay: 5,
        formantDynamicRangeDb: 30,
        formantDotSize: 2.4,
        intensityFloorDbSpl: INTENSITY_FLOOR_DB_SPL,
        intensityCeilingDbSpl: INTENSITY_CEILING_DB_SPL,
        intensityLineWidth: 2.5,
    };

    private showPitch = true;

    private showFormants = true;

    private showIntensity = true;

    private timeOffset = 0;

    private returnView: MediaViewState | null = null;

    private overlayDirty = true;

    private waveformVisible = true;

    private spectrogramVisible = true;

    private spectrogramThemeName = 'Aurora';

    private processing = false;

    private pendingRequest: ProcessRequest | null = null;

    private stopActiveSource: (() => void) | null = null;

    private microphoneSession = 0;

    private statistics: SessionStatistics = emptyStatistics();

    private sessionElapsedSeconds = 0;

    private lastUiUpdate = 0;

    private lastRenderTime = 0;

    private lastWaveformAxisUpdate = 0;

    private lastWaveformAxisGain = Number.NaN;

    private lastWaveformAmplitudeReference = Number.NaN;

    private renderFramesPerSecond = 30;

    private renderPixelRatio = 1.5;

    private realtimeAnalysisPrecision: RealtimeAnalysisPrecision = 'accurate';

    private liveAnalysisBatchSequence = 0;

    private inspector: { x: number; y: number } | null = null;

    private selection: SelectionSnapshot | null = null;

    private playbackRange: { startSeconds: number; endSeconds: number } | null = null;

    private mediaItems: MediaItem[] = [];

    private activeMediaId: string | null = null;

    private mediaSequence = 0;

    private playbackContext: AudioContext | null = null;

    private playbackSource: AudioBufferSourceNode | null = null;

    private playbackTimer: number | null = null;

    private playbackStartedAt = 0;

    private playbackRate = 1;

    private playbackDirection: -1 | 1 = 1;

    private playbackOffsetSeconds = 0;

    private audioClipboard: AudioClipboard | null = null;

    private lastEditAvailability: EditAvailability | null = null;

    private playbackIsPlaying = false;

    private recordingChunks: Float32Array[] = [];

    private recordingSampleRate = 48000;

    // Reference the existing rolling input without copying samples while collapsed.
    private liveSpectrumInput: Float32Array | null = null;
    private liveSpectrumEnd = 0;

    private nextLiveFrameStart = 0;

    private liveFrameCount = 0;

    private isRecordingMicrophone = false;

    private readonly pendingSpectrograms = new WeakMap<MediaItem, {
        mode: SpectrogramMode;
        revision: number;
        displayWhenReady: boolean;
    }>();

    private visibleMediaAnalysisTimer: number | null = null;

    // Edits replace the PCM array. A different window requires a fresh scan,
    // but a different time range can share both a completed and a pending scan.
    private recordingPeaks = new WeakMap<Float32Array, Map<string, Float32Array>>();
    private peakScan?: { samples: Float32Array; key: string; id: string };

    private analysisTasks = new Map<string, AnalysisTaskSnapshot>();

    private acousticWasmState: AnalysisTaskSnapshot['status'] = 'pending';

    constructor(ui: UiController) {
        const canvas = document.querySelector('#spectrogramCanvas');
        const overlay = document.querySelector('#analysisOverlay');
        const stage = document.querySelector('#spectrogramStage');
        const waveformCanvas = document.querySelector('#waveformCanvas');
        const waveformStage = document.querySelector('#waveformStage');
        const waveformLevels = document.querySelector('#waveformLevels');
        if (
            !(canvas instanceof HTMLCanvasElement) ||
            !(overlay instanceof HTMLCanvasElement) ||
            !(stage instanceof HTMLElement) ||
            !(waveformCanvas instanceof HTMLCanvasElement) ||
            !(waveformLevels instanceof HTMLElement) ||
            !(waveformStage instanceof HTMLElement)
        ) {
            throw new Error('Unable to initialise the Spectro Pro display');
        }
        this.ui = ui;
        this.canvas = canvas;
        this.overlay = overlay;
        this.stage = stage;
        this.waveformStage = waveformStage;
        this.waveformRenderer = new WaveformRenderer(waveformCanvas, waveformLevels);

        const config = modeConfiguration(this.mode, this.sampleRate, this.customWindowLengthMs);
        this.spectrogramBuffer = new Circular2DBuffer(
            Float32Array,
            config.historyCapacity,
            SPECTROGRAM_HEIGHT,
            1
        );
        this.renderer = new SpectrogramGPURenderer(
            this.canvas,
            this.spectrogramBuffer.width,
            this.spectrogramBuffer.height
        );
        this.renderer.updateParameters({
            ...this.renderParameters,
            sampleRate: this.sampleRate,
            windowSize: config.fftSize,
        });

        this.resize();
        const resize = debounce(() => this.resize(), 150);
        window.addEventListener('resize', resize);
        const stageResizeObserver = new ResizeObserver(resize);
        stageResizeObserver.observe(this.stage);
        stageResizeObserver.observe(this.waveformStage);
        requestAnimationFrame(() => this.renderLoop());
        this.notifyMediaLibrary();
        this.notifyTransport();
        this.notifyEditAvailability();
        this.ui.updateReturnViewAvailable(false);
        if (window.requestIdleCallback !== undefined) {
            window.requestIdleCallback(() => this.prepareAcousticAcceleration(), {
                timeout: 3000,
            });
        } else {
            window.setTimeout(() => this.prepareAcousticAcceleration(), 1200);
        }
    }

    private updateAnalysisTask(task: AnalysisTaskSnapshot) {
        const startsNewBatch =
            task.status === 'pending' || task.status === 'running' || task.status === 'retrying';
        const hasActiveTask = Array.from(this.analysisTasks.values()).some(
            (current) =>
                current.status === 'pending' ||
                current.status === 'running' ||
                current.status === 'retrying'
        );
        if (startsNewBatch && !hasActiveTask) {
            for (const [taskId, current] of this.analysisTasks) {
                if (current.status === 'complete' || current.status === 'error') {
                    this.analysisTasks.delete(taskId);
                }
            }
        }
        this.analysisTasks.set(task.id, task);
        this.ui.updateAnalysisTasks(Array.from(this.analysisTasks.values()));
    }

    private removeAnalysisTasksForMedia(mediaId: string) {
        for (const taskId of this.analysisTasks.keys()) {
            if (taskId.startsWith(`${mediaId}:`)) {
                this.analysisTasks.delete(taskId);
            }
        }
        this.ui.updateAnalysisTasks(Array.from(this.analysisTasks.values()));
    }

    private async prepareAcousticAcceleration() {
        if (this.acousticWasmState === 'running' || this.acousticWasmState === 'complete') {
            return;
        }
        if (
            Array.from(this.analysisTasks.values()).some(
                (task) =>
                    !task.id.startsWith('system:') &&
                    (task.status === 'pending' ||
                        task.status === 'running' ||
                        task.status === 'retrying')
            )
        ) {
            window.setTimeout(() => this.prepareAcousticAcceleration(), 500);
            return;
        }
        this.acousticWasmState = 'running';
        const ready = await prepareAcousticWorkers().catch(() => false);
        this.acousticWasmState = 'complete';
        if (!ready) {
            this.updateAnalysisTask({
                id: 'system:wasm',
                label: '加速引擎',
                sourceName: 'WebAssembly SIMD',
                status: 'error',
                progress: 1,
                detail: '加速引擎加载失败，已切换兼容模式',
            });
        }
    }

    updateDisplay(parameters: Partial<RenderParameters>) {
        if (parameters.zoom !== undefined) {
            this.clearReturnView();
        }
        this.renderParameters = { ...this.renderParameters, ...parameters };
        if (parameters.timeOffset !== undefined) {
            this.timeOffset = parameters.timeOffset;
        }
        if (parameters.zoom !== undefined) {
            const maximumOffset = Math.max(0, 1 - 1 / Math.max(1, parameters.zoom));
            this.timeOffset = clamp(this.timeOffset, 0, maximumOffset);
            this.renderParameters.timeOffset = this.timeOffset;
            this.ui.updateTimeOffset(this.timeOffset);
        }
        this.renderer.updateParameters({
            ...parameters,
            timeOffset: this.timeOffset,
        });
        if (parameters.fileReference !== undefined) this.refreshRecordingPeak();
        if (parameters.zoom !== undefined || parameters.timeOffset !== undefined) {
            const activeMedia = this.activeMedia();
            if (activeMedia !== null && this.shouldDeferLongRecording(activeMedia)) {
                this.saveActiveView();
                this.scheduleVisibleMediaAnalysis();
            }
        }
        this.saveActiveView();
        this.notifyTransport();
        this.overlayDirty = true;
    }

    setMode(mode: SpectrogramMode) {
        if (this.mode === mode) return;
        this.clearReturnView();
        this.saveActiveView();
        this.cancelPeakScan();
        this.mode = mode;
        const activeMedia = this.activeMedia();
        if (activeMedia !== null) {
            this.stopMediaPlayback();
            this.showOrAnalyzeMedia(activeMedia);
            return;
        }
        const config = modeConfiguration(mode, this.sampleRate, this.customWindowLengthMs);
        this.spectrogramBuffer.resizeWidth(config.historyCapacity);
        this.renderer.updateParameters({
            sampleRate: this.sampleRate,
            windowSize: config.fftSize,
            timeOffset: 0,
        });
        this.timeOffset = 0;
        this.clearVisualHistory();
    }

    setSpectrogramAnalysis(settings: SpectrogramAnalysisSettings) {
        const customWindowChanged = this.customWindowLengthMs !== settings.customWindowLengthMs;
        const windowFunctionChanged = this.windowFunction !== settings.windowFunction;
        if (!customWindowChanged && !windowFunctionChanged) {
            return;
        }

        this.customWindowLengthMs = settings.customWindowLengthMs;
        this.windowFunction = settings.windowFunction;
        // Live and file profiles are independent. Only edits to the file profile
        // invalidate offline work, including a recording being prepared in the background.
        if (this.activeMediaId !== null) {
            if (windowFunctionChanged) {
                this.spectrogramAnalysisRevision.broadband += 1;
                this.spectrogramAnalysisRevision.narrowband += 1;
                this.spectrogramAnalysisRevision.custom += 1;
            } else {
                this.spectrogramAnalysisRevision.custom += 1;
            }
            for (const item of this.mediaItems) {
                if (windowFunctionChanged) {
                    item.modes = {};
                } else {
                    delete item.modes.custom;
                }
            }
        }

        const affectsCurrentMode = windowFunctionChanged || this.mode === 'custom';
        if (!affectsCurrentMode) {
            return;
        }
        this.cancelPeakScan();
        const activeMedia = this.activeMedia();
        if (activeMedia !== null) {
            this.stopMediaPlayback(false);
            this.showOrAnalyzeMedia(activeMedia);
            return;
        }

        const config = modeConfiguration(this.mode, this.sampleRate, this.customWindowLengthMs);
        this.spectrogramBuffer.resizeWidth(config.historyCapacity);
        this.renderer.updateParameters({
            sampleRate: this.sampleRate,
            windowSize: config.fftSize,
        });
        this.clearVisualHistory();
    }

    setPitchAlgorithm(algorithm: PitchAlgorithm) {
        this.updateAnalysis({ pitchAlgorithm: algorithm });
    }

    updateAnalysis(parameters: Partial<AnalysisOptions>) {
        const changed = Object.entries(parameters).some(
            ([key, value]) => this.analysisOptions[key as keyof AnalysisOptions] !== value
        );
        if (!changed) {
            return;
        }
        const formantParametersChanged = ([
            'formantCeilingHz',
            'maximumFormants',
            'formantWindowLengthSeconds',
            'preEmphasisFromHz',
        ] as (keyof AnalysisOptions)[]).some(
            (key) => parameters[key] !== undefined && this.analysisOptions[key] !== parameters[key]
        );
        this.analysisOptions = { ...this.analysisOptions, ...parameters };
        if (this.activeMediaId === null) return;
        this.acousticAnalysisRevision += 1;
        const activeMedia = this.activeMedia();
        if (activeMedia !== null) {
            const cache = activeMedia.modes[this.mode];
            if (
                cache !== undefined &&
                (cache.complete || this.shouldLoadLongRecordingView(activeMedia))
            ) {
                this.reanalyzeMediaCache(activeMedia, this.mode, cache, formantParametersChanged);
            }
        }
    }

    updateLayerDisplay(parameters: Partial<LayerDisplayOptions>) {
        this.layerDisplayOptions = {
            ...this.layerDisplayOptions,
            ...parameters,
        };
        this.overlayDirty = true;
    }

    updatePerformance(settings: PerformanceSettings) {
        this.renderFramesPerSecond =
            settings.framesPerSecond <= 0 ? 0 : clamp(Math.round(settings.framesPerSecond), 15, 60);
        this.realtimeAnalysisPrecision = settings.analysisPrecision;
        const nextPixelRatio = clamp(settings.renderPixelRatio, 0.5, 2);
        if (this.renderPixelRatio !== nextPixelRatio) {
            this.renderPixelRatio = nextPixelRatio;
            this.resize();
        }
    }

    setOverlays(pitch: boolean, formants: boolean, intensity: boolean) {
        this.showPitch = pitch;
        this.showFormants = formants;
        this.showIntensity = intensity;
        this.overlayDirty = true;
    }

    setPlotVisibility(waveform: boolean, spectrogram: boolean) {
        this.waveformVisible = waveform;
        const changed = this.spectrogramVisible !== spectrogram;
        this.spectrogramVisible = spectrogram;
        if (changed) {
            this.staticOverlayKey = '';
            if (!spectrogram) this.refreshReadouts();
        }
        requestAnimationFrame(() => this.resize());
    }

    setPlotThemes(spectrogramThemeName: string, waveformThemeName: WaveformThemeName) {
        this.spectrogramThemeName = spectrogramThemeName;
        this.waveformRenderer.setTheme(waveformThemeName);
        this.overlayDirty = true;
    }

    updateWaveformDisplay(parameters: Partial<WaveformDisplayOptions>) {
        this.waveformRenderer.updateDisplay(parameters);
        this.overlayDirty = true;
    }

    readLiveLevels() {
        return this.waveformRenderer.readLiveLevels();
    }

    fitWaveformView() {
        return this.waveformRenderer.recommendedGainDb();
    }

    async startMicrophone(deviceId: string) {
        this.saveActiveView();
        this.stop();
        const session = this.microphoneSession;
        this.activeMediaId = null;
        this.restoreView();
        this.notifyMediaLibrary();
        this.notifyTransport();
        this.resetSession();
        this.ui.setPlayState('loading-mic', '麦克风', '正在请求麦克风权限…');

        try {
            if (!navigator.mediaDevices?.getUserMedia) {
                this.ui.setPlayState(
                    'stopped',
                    '麦克风不可用',
                    '请使用支持麦克风的浏览器并通过 HTTPS 或 localhost 打开'
                );
                return;
            }
            const stream = await openMicrophone(deviceId);
            const releaseStream = () => stream.getTracks().forEach((track) => track.stop());
            if (session !== this.microphoneSession) {
                releaseStream();
                return;
            }
            this.stopActiveSource = releaseStream;
            const [track] = stream.getAudioTracks();
            if (
                !track ||
                track.readyState === 'ended' ||
                (deviceId && track.getSettings().deviceId !== deviceId)
            ) {
                throw new DOMException('Microphone unavailable', 'NotFoundError');
            }
            const audioCtx = this.createAudioContext();
            this.stopActiveSource = () => {
                releaseStream();
                void audioCtx.close();
            };
            const source = audioCtx.createMediaStreamSource(stream);
            const processor = audioCtx.createScriptProcessor(
                AUDIO_CHUNK_SIZE,
                Math.min(2, source.channelCount || 1),
                1
            );
            this.setSampleRate(audioCtx.sampleRate);
            this.recordingChunks = [];
            this.recordingSampleRate = audioCtx.sampleRate;
            this.waveformRenderer.startLive(audioCtx.sampleRate, HISTORY_SECONDS);

            const rollingCapacity = Math.ceil(audioCtx.sampleRate * 0.18);
            const rolling = new Float32Array(rollingCapacity);
            let rollingLength = 0;
            let receivedSamples = 0;

            processor.addEventListener('audioprocess', (event) => {
                if (session !== this.microphoneSession) return;
                const input = event.inputBuffer;
                const chunk = new Float32Array(input.length);
                for (let channel = 0; channel < input.numberOfChannels; channel += 1) {
                    const channelData = input.getChannelData(channel);
                    for (let i = 0; i < chunk.length; i += 1) {
                        chunk[i] += channelData[i] / input.numberOfChannels;
                    }
                }

                if (rollingLength + chunk.length > rolling.length) {
                    const discard = rollingLength + chunk.length - rolling.length;
                    rolling.copyWithin(0, discard, rollingLength);
                    rollingLength -= discard;
                }
                rolling.set(chunk, rollingLength);
                rollingLength += chunk.length;
                receivedSamples += chunk.length;
                this.liveSpectrumInput = rolling;
                this.liveSpectrumEnd = receivedSamples;
                this.recordingChunks.push(chunk);
                this.sessionElapsedSeconds = receivedSamples / audioCtx.sampleRate;
                this.waveformRenderer.appendLive(chunk, this.sessionElapsedSeconds);

                if (rollingLength >= Math.round(audioCtx.sampleRate * 0.085)) {
                    this.queueProcessing({
                        sampleRate: audioCtx.sampleRate,
                        received: receivedSamples,
                    });
                }
            });

            source.connect(processor);
            processor.connect(audioCtx.destination);
            const unwatch = watchMicrophone(track, () => {
                if (session !== this.microphoneSession) return;
                this.stop();
                this.ui.setPlayState(
                    'stopped',
                    '麦克风不可用',
                    '麦克风已断开，录音已停止。请检查设备或重新选择'
                );
            });
            this.stopActiveSource = () => {
                unwatch();
                processor.disconnect();
                source.disconnect();
                releaseStream();
                void audioCtx.close();
            };
            await audioCtx.resume();
            if (session !== this.microphoneSession) return;
            this.isRecordingMicrophone = true;
            this.ui.setPlayState('playing', track.label || '麦克风', '实时分析中');
        } catch (error) {
            if (session !== this.microphoneSession) return;
            this.stop();
            this.ui.setPlayState('stopped', '麦克风不可用', microphoneError(error));
        }
    }

    async startFile(file: File) {
        const { name } = file;
        const id = `media-${Date.now()}-${(this.mediaSequence += 1)}`;
        this.ui.setPlayState('loading-file', name, '正在解码音频…');
        const task = { id: id + ':decode', label: '音频导入', sourceName: name, progress: null };
        this.updateAnalysisTask({ ...task, status: 'running', detail: '正在解码音频…' });
        let audio;
        try {
            audio = await decodeFile(file, () => this.createAudioContext());
            if (!audio.samples.length) throw new Error('Empty audio');
        } catch (error) {
            console.warn('Audio import failed', error);
            const detail = '解码失败，请检查文件或转为 PCM WAV';
            this.updateAnalysisTask({ ...task, label: detail, status: 'error', detail: '' });
            this.ui.setPlayState('stopped', name, detail);
            return;
        }
        this.removeAnalysisTasksForMedia(id);
        const item: MediaItem = {
            id,
            name,
            type: 'file',
            state: 'analyzing',
            durationSeconds: audio.samples.length / audio.sampleRate,
            ...audio,
            modes: {},
            views: {},
            edited: false,
        };
        this.mediaItems.push(item);
        await this.selectMedia(item.id);
    }

    stop() {
        this.microphoneSession += 1;
        this.stopMediaPlayback();
        if (this.stopActiveSource !== null) {
            const stop = this.stopActiveSource;
            this.stopActiveSource = null;
            stop();
        }
        this.pendingRequest = null;
        if (this.isRecordingMicrophone) {
            this.isRecordingMicrophone = false;
            this.finalizeRecording();
        }
    }

    clear() {
        const received = this.liveSpectrumEnd;
        this.resetSession();
        if (this.isRecordingMicrophone) this.nextLiveFrameStart = received;
    }

    async selectMedia(id: string | null) {
        this.clearReturnView();
        this.saveActiveView();
        this.stop();
        if (this.activeMediaId !== id) {
            this.selection = null;
            this.playbackRange = null;
            this.ui.updateSelection(null);
            this.playbackOffsetSeconds = 0;
            this.sessionElapsedSeconds = 0;
        }
        if (this.visibleMediaAnalysisTimer !== null) {
            window.clearTimeout(this.visibleMediaAnalysisTimer);
            this.visibleMediaAnalysisTimer = null;
        }
        this.liveSpectrumInput = null;
        if (id !== null && this.activeMediaId === null) {
            // Apply the file profile atomically before the first cache lookup.
            const file = this.ui.fileAnalysisSettings();
            this.mode = file.mode;
            this.customWindowLengthMs = file.customWindowLengthMs;
            this.windowFunction = file.windowFunction;
            this.analysisOptions = file.options;
        }
        this.cancelPeakScan();
        this.activeMediaId = id;
        const view = this.activeMedia()?.views[this.mode] || { zoom: 1, timeOffset: 0 };
        this.timeOffset = view.timeOffset;
        this.renderParameters = { ...this.renderParameters, ...view };
        this.ui.updateZoom(view.zoom);
        this.ui.updateTimeOffset(view.timeOffset);
        this.notifyMediaLibrary();
        this.notifyTransport();
        if (id === null) {
            const config = modeConfiguration(this.mode, this.sampleRate, this.customWindowLengthMs);
            this.spectrogramBuffer = new Circular2DBuffer(
                Float32Array,
                config.historyCapacity,
                SPECTROGRAM_HEIGHT,
                1
            );
            this.renderer.updateParameters({ zoom: 1 });
            this.clearVisualHistory();
            this.ui.setPlayState('stopped', '麦克风', '点击麦克风开始新的录音分段');
            return;
        }
        const item = this.activeMedia();
        if (item !== null) {
            await this.showOrAnalyzeMedia(item);
        }
    }

    toggleMediaPlayback() {
        const item = this.activeMedia();
        if (item === null || item.state !== 'ready') {
            return;
        }
        if (this.playbackIsPlaying) {
            this.pauseMediaPlayback();
        } else {
            this.startMediaPlayback(item);
        }
    }

    startMediaAudition(playbackRate: number, direction: -1 | 1) {
        const item = this.activeMedia();
        if (item === null || item.state !== 'ready' || this.playbackIsPlaying) {
            return;
        }
        this.startMediaPlayback(item, clamp(playbackRate, 1, 3), direction);
    }

    seekMedia(seconds: number) {
        const item = this.activeMedia();
        if (item === null) {
            return;
        }
        const wasPlaying = this.playbackIsPlaying;
        const playbackRate = this.playbackRate;
        const playbackDirection = this.playbackDirection;
        this.stopMediaPlayback(false);
        const minimum = this.playbackRange?.startSeconds ?? 0;
        const maximum = this.playbackRange?.endSeconds ?? item.durationSeconds;
        this.playbackOffsetSeconds = clamp(seconds, minimum, maximum);
        this.sessionElapsedSeconds = this.playbackOffsetSeconds;
        this.updateSnapshotAtPlaybackOffset(true);
        this.notifyTransport();
        this.overlayDirty = true;
        if (wasPlaying && this.playbackOffsetSeconds < item.durationSeconds) {
            this.startMediaPlayback(item, playbackRate, playbackDirection);
        }
    }

    playMediaAt(xRatio: number) {
        const item = this.activeMedia();
        if (item === null || item.state !== 'ready') {
            return;
        }
        const visible = this.visibleTimeRange();
        const targetSeconds =
            visible.startSeconds +
            clamp(xRatio, 0, 1) * (visible.endSeconds - visible.startSeconds);
        const minimum = this.playbackRange?.startSeconds ?? 0;
        const maximum = this.playbackRange?.endSeconds ?? item.durationSeconds;
        const continuePlayback = this.playbackIsPlaying;
        const playbackRate = this.playbackRate;
        const playbackDirection = this.playbackDirection;
        this.stopMediaPlayback(false);
        this.playbackOffsetSeconds = clamp(targetSeconds, minimum, maximum);
        this.sessionElapsedSeconds = this.playbackOffsetSeconds;
        this.updateSnapshotAtPlaybackOffset(true);
        this.notifyTransport();
        if (continuePlayback) {
            this.startMediaPlayback(item, playbackRate, playbackDirection);
        } else {
            this.ui.setPlayState('stopped', item.name, '已定位，按绿色播放按钮开始');
        }
        this.overlayDirty = true;
    }

    renameMedia(id: string, name: string) {
        const item = this.mediaItems.find((candidate) => candidate.id === id);
        if (item === undefined) {
            return;
        }
        item.name = name;
        this.notifyMediaLibrary();
        if (this.activeMediaId === id) {
            this.ui.setPlayState('stopped', name, '分析缓存已就绪');
        }
    }

    saveMedia(id: string) {
        const item = this.mediaItems.find((candidate) => candidate.id === id);
        if (item === undefined || (item.type !== 'recording' && !item.edited)) {
            return;
        }
        const blob = encodeWav(item.samples, item.sampleRate);
        item.wavBlob = blob;
        const link = document.createElement('a');
        link.download = `${item.name.replace(/[<>:"/\\|?*]/g, '_')}.wav`;
        link.href = URL.createObjectURL(blob);
        link.click();
        URL.revokeObjectURL(link.href);
    }

    clearPlaylist() {
        this.stop();
        this.mediaItems = [];
        for (const taskId of this.analysisTasks.keys()) {
            if (!taskId.startsWith('system:')) {
                this.analysisTasks.delete(taskId);
            }
        }
        this.ui.updateAnalysisTasks(Array.from(this.analysisTasks.values()));
        this.activeMediaId = null;
        this.playbackOffsetSeconds = 0;
        this.resetSession();
        this.notifyMediaLibrary();
        this.notifyTransport();
        this.ui.setPlayState('stopped', '麦克风', '播放列表已清空，可开始新的会话');
    }

    removeMedia(id: string) {
        const index = this.mediaItems.findIndex((item) => item.id === id);
        if (index < 0) {
            return;
        }
        const wasActive = this.activeMediaId === id;
        if (wasActive) {
            this.stopMediaPlayback();
            this.activeMediaId = null;
            this.playbackOffsetSeconds = 0;
            this.resetSession();
            this.ui.setPlayState('stopped', '麦克风', '音频已移除，可开始新的会话');
        }
        this.mediaItems.splice(index, 1);
        this.removeAnalysisTasksForMedia(id);
        this.notifyMediaLibrary();
        if (wasActive) {
            this.notifyTransport();
        }
    }

    reorderMedia(id: string, targetId: string | null) {
        const sourceIndex = this.mediaItems.findIndex((item) => item.id === id);
        if (sourceIndex < 0) {
            return;
        }
        const [item] = this.mediaItems.splice(sourceIndex, 1);
        const targetIndex =
            targetId === null
                ? this.mediaItems.length
                : this.mediaItems.findIndex((candidate) => candidate.id === targetId);
        if (targetIndex < 0) {
            this.mediaItems.splice(sourceIndex, 0, item);
            return;
        }
        this.mediaItems.splice(targetIndex, 0, item);
        this.notifyMediaLibrary();
    }

    navigate(amount: number) {
        const zoom = this.renderParameters.zoom || 1;
        const maximumOffset = Math.max(0, 1 - 1 / Math.max(1, zoom));
        const nextOffset = clamp(this.timeOffset + amount, 0, maximumOffset);
        this.timeOffset = nextOffset;
        this.renderer.updateParameters({ timeOffset: nextOffset });
        this.renderParameters.timeOffset = nextOffset;
        this.ui.updateTimeOffset(nextOffset);
        this.saveActiveView();
        this.notifyTransport();
        this.overlayDirty = true;
        this.scheduleVisibleMediaAnalysis();
    }

    inspect(x: number, y: number) {
        if (x < 0 || y < 0) {
            this.inspector = null;
            this.ui.updateCursor(null);
            this.overlayDirty = true;
            return;
        }
        this.inspector = { x, y };
        const visibleTime = this.visibleTimeRange();
        const timeSeconds =
            visibleTime.startSeconds + x * (visibleTime.endSeconds - visibleTime.startSeconds);
        const index = this.analysisIndexAtTime(timeSeconds);
        const point = this.analysisHistory[index];
        if (!point) {
            this.ui.updateCursor(null);
            return;
        }
        const minFrequency = this.renderParameters.minFrequencyHz || 0;
        const maxFrequency = this.renderParameters.maxFrequencyHz || 5500;
        const scale = this.renderParameters.scale || 'linear';
        const frequency = scaleToFrequency(
            frequencyToScale(minFrequency, scale) +
                (1 - y) *
                    (frequencyToScale(maxFrequency, scale) - frequencyToScale(minFrequency, scale)),
            scale
        );
        const snapshot: CursorSnapshot = {
            x,
            y,
            timeSeconds: point.timeSeconds,
            frequencyHz: frequency,
            pitchHz: point.pitchHz,
            intensityDbSpl: point.intensityDbSpl,
            formantsHz: this.formantReadout(index),
        };
        this.ui.updateCursor(snapshot);
        this.overlayDirty = true;
    }

    selectRange(xStart: number, xEnd: number) {
        if (
            xStart < 0 ||
            xEnd < 0 ||
            (this.activeMedia() === null && this.analysisHistory.length === 0)
        ) {
            this.selection = null;
            this.playbackRange = null;
            this.ui.updateSelection(null);
            this.notifyEditAvailability();
            this.overlayDirty = true;
            return;
        }
        const visible = this.visibleTimeRange();
        const ratioStart = clamp(Math.min(xStart, xEnd), 0, 1);
        const ratioEnd = clamp(Math.max(xStart, xEnd), 0, 1);
        const visibleDuration = visible.endSeconds - visible.startSeconds;
        const activeMedia = this.activeMedia();
        const minimumTime = 0;
        const maximumTime = activeMedia?.durationSeconds ?? this.sessionElapsedSeconds;
        const startSeconds = clamp(
            visible.startSeconds + ratioStart * visibleDuration,
            minimumTime,
            maximumTime
        );
        const endSeconds = clamp(
            visible.startSeconds + ratioEnd * visibleDuration,
            minimumTime,
            maximumTime
        );
        this.selection = {
            xStart: ratioStart,
            xEnd: ratioEnd,
            startSeconds,
            endSeconds,
            durationSeconds: Math.max(0, endSeconds - startSeconds),
        };
        this.playbackRange = {
            startSeconds: this.selection.startSeconds,
            endSeconds: this.selection.endSeconds,
        };
        this.ui.updateSelection(this.selection);
        this.notifyEditAvailability();
        this.overlayDirty = true;
    }

    copySelection() {
        const item = this.activeMedia();
        const range = this.selectedSampleRange(item);
        if (item === null || range === null) {
            return;
        }
        this.audioClipboard = {
            samples: new Float32Array(item.samples.subarray(range.start, range.end)),
            sampleRate: item.sampleRate,
            sourceName: item.name,
        };
        this.ui.setPlayState('stopped', item.name, '已复制选中的音频片段');
        this.notifyEditAvailability();
    }

    cutSelection() {
        const item = this.activeMedia();
        const range = this.selectedSampleRange(item);
        if (item === null || range === null || (range.start === 0 && range.end === item.samples.length)) {
            if (item !== null && range !== null && range.start === 0 && range.end === item.samples.length) {
                this.ui.setPlayState('stopped', item.name, '不能剪切全部音频');
            }
            return;
        }
        this.audioClipboard = {
            samples: new Float32Array(item.samples.subarray(range.start, range.end)),
            sampleRate: item.sampleRate,
            sourceName: item.name,
        };
        const nextSamples = new Float32Array(item.samples.length - (range.end - range.start));
        nextSamples.set(item.samples.subarray(0, range.start));
        nextSamples.set(item.samples.subarray(range.end), range.start);
        this.replaceEditedSamples(item, nextSamples, range.start / item.sampleRate);
    }

    pasteAtPlayhead() {
        const item = this.activeMedia();
        const clipboard = this.audioClipboard;
        if (item === null || item.state !== 'ready' || clipboard === null) {
            return;
        }
        const pastedSamples = resampleSamples(clipboard.samples, clipboard.sampleRate, item.sampleRate);
        if (pastedSamples.length === 0) {
            return;
        }
        const insertAt = clamp(
            Math.round(this.playbackOffsetSeconds * item.sampleRate),
            0,
            item.samples.length
        );
        const nextSamples = new Float32Array(item.samples.length + pastedSamples.length);
        nextSamples.set(item.samples.subarray(0, insertAt));
        nextSamples.set(pastedSamples, insertAt);
        nextSamples.set(item.samples.subarray(insertAt), insertAt + pastedSamples.length);
        const nextPosition = (insertAt + pastedSamples.length) / item.sampleRate;
        this.replaceEditedSamples(item, nextSamples, nextPosition);
    }

    private selectedSampleRange(item: MediaItem | null) {
        if (
            item === null ||
            this.selection === null ||
            this.selection.durationSeconds <= 0 ||
            !Number.isFinite(this.selection.startSeconds) ||
            !Number.isFinite(this.selection.endSeconds)
        ) {
            return null;
        }
        const start = clamp(
            Math.round(this.selection.startSeconds * item.sampleRate),
            0,
            item.samples.length
        );
        const end = clamp(
            Math.round(this.selection.endSeconds * item.sampleRate),
            start,
            item.samples.length
        );
        return end > start ? { start, end } : null;
    }

    private replaceEditedSamples(item: MediaItem, samples: Float32Array, playbackSeconds: number) {
        this.stopMediaPlayback(false);
        this.pendingSpectrograms.delete(item);
        this.removeAnalysisTasksForMedia(item.id);
        for (const cache of Object.values(item.modes)) {
            if (cache?.acousticRetryTimer !== null && cache?.acousticRetryTimer !== undefined) {
                window.clearTimeout(cache.acousticRetryTimer);
            }
        }
        item.samples = samples;
        item.durationSeconds = samples.length / item.sampleRate;
        item.edited = true;
        item.wavBlob = undefined;
        item.modes = {};
        item.state = 'analyzing';
        this.selection = null;
        this.playbackRange = null;
        this.playbackOffsetSeconds = clamp(playbackSeconds, 0, item.durationSeconds);
        this.sessionElapsedSeconds = this.playbackOffsetSeconds;
        this.ui.updateSelection(null);
        this.notifyMediaLibrary();
        this.notifyTransport();
        this.notifyEditAvailability();
        void this.showOrAnalyzeMedia(item);
    }

    fitSelection() {
        const item = this.activeMedia();
        if (!item || !this.selection || this.selection.durationSeconds <= 0) return;
        // Both the waveform and a partial cache use absolute file coordinates.
        const config = modeConfiguration(this.mode, item.sampleRate, this.customWindowLengthMs);
        const hop = config.hopSize / item.sampleRate;
        const cache = item.modes[this.mode];
        const fullDuration = cache?.complete ? cache.windowCount * hop : item.durationSeconds;
        const fullEnd = cache?.complete
            ? fullDuration + (cache.windowSize / item.sampleRate - hop) / 2
            : fullDuration;
        const selectedDuration = Math.max(2 * hop, this.selection.durationSeconds);
        const zoom = Math.max(1, fullDuration / selectedDuration);
        const selectionEnd = this.selection.endSeconds;
        const maximumOffset = Math.max(0, 1 - 1 / zoom);
        const offset = clamp((fullEnd - selectionEnd) / fullDuration, 0, maximumOffset);
        const currentZoom = Math.max(1, this.renderParameters.zoom || 1);
        if (Math.abs(currentZoom - zoom) < 1e-9 && Math.abs(this.timeOffset - offset) < 1e-9) {
            return;
        }
        this.returnView = {
            zoom: currentZoom,
            timeOffset: this.timeOffset,
        };
        this.ui.updateReturnViewAvailable(true);
        this.renderParameters = {
            ...this.renderParameters,
            zoom,
            timeOffset: offset,
        };
        this.timeOffset = offset;
        this.renderer.updateParameters({ zoom, timeOffset: offset });
        this.ui.updateZoom(zoom);
        this.ui.updateTimeOffset(offset);
        this.saveActiveView();
        this.notifyTransport();
        this.overlayDirty = true;
        this.scheduleVisibleMediaAnalysis();
    }

    returnToPreviousView() {
        if (this.returnView === null) {
            return;
        }
        const view = this.returnView;
        this.clearReturnView();
        const zoom = Math.max(1, view.zoom);
        const maximumOffset = Math.max(0, 1 - 1 / zoom);
        const timeOffset = clamp(view.timeOffset, 0, maximumOffset);
        this.renderParameters = {
            ...this.renderParameters,
            zoom,
            timeOffset,
        };
        this.timeOffset = timeOffset;
        this.renderer.updateParameters({ zoom, timeOffset });
        this.ui.updateZoom(zoom);
        this.ui.updateTimeOffset(timeOffset);
        this.saveActiveView();
        this.notifyTransport();
        this.overlayDirty = true;
        this.scheduleVisibleMediaAnalysis();
    }

    restoreView() {
        this.clearReturnView();
        this.renderParameters = {
            ...this.renderParameters,
            zoom: 1,
            timeOffset: 0,
        };
        this.timeOffset = 0;
        this.renderer.updateParameters({ zoom: 1, timeOffset: 0 });
        this.ui.updateZoom(1);
        this.ui.updateTimeOffset(0);
        this.saveActiveView();
        this.notifyTransport();
        this.overlayDirty = true;
        this.scheduleVisibleMediaAnalysis();
    }

    exportImage() {
        this.renderer.render(true);
        this.drawOverlay();
        const waveformCanvas = document.querySelector('#waveformCanvas');
        const waveformHeight =
            this.waveformVisible && waveformCanvas instanceof HTMLCanvasElement
                ? waveformCanvas.height
                : 0;
        const spectrogramHeight = this.spectrogramVisible ? this.canvas.height : 0;
        const dividerHeight = waveformHeight > 0 && spectrogramHeight > 0 ? 2 : 0;
        const width = Math.max(
            this.spectrogramVisible ? this.canvas.width : 0,
            this.waveformVisible && waveformCanvas instanceof HTMLCanvasElement
                ? waveformCanvas.width
                : 0
        );
        const height = waveformHeight + dividerHeight + spectrogramHeight;
        const exportCanvas = document.createElement('canvas');
        exportCanvas.width = width;
        exportCanvas.height = height;
        const ctx = exportCanvas.getContext('2d');
        if (!ctx) {
            return;
        }
        let y = 0;
        if (waveformHeight > 0 && waveformCanvas instanceof HTMLCanvasElement) {
            this.waveformRenderer.drawExportWaveform(ctx);
            y += waveformHeight;
        }
        if (dividerHeight > 0) {
            ctx.fillStyle = '#526177';
            ctx.fillRect(0, y, width, dividerHeight);
            y += dividerHeight;
        }
        if (spectrogramHeight > 0) {
            ctx.drawImage(this.canvas, 0, y, width, spectrogramHeight);
            ctx.drawImage(this.overlay, 0, y, width, spectrogramHeight);
        }
        const activeMedia = this.activeMedia();
        const visibleTime = this.visibleTimeRange();
        if (
            activeMedia !== null &&
            this.playbackOffsetSeconds >= visibleTime.startSeconds &&
            this.playbackOffsetSeconds <= visibleTime.endSeconds
        ) {
            const playheadX =
                ((this.playbackOffsetSeconds - visibleTime.startSeconds) /
                    Math.max(1e-9, visibleTime.endSeconds - visibleTime.startSeconds)) *
                width;
            ctx.save();
            ctx.globalCompositeOperation = 'difference';
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(playheadX - 1.5, 0, 3, height);
            ctx.restore();
        }
        ctx.fillStyle = 'rgba(4, 7, 18, 0.72)';
        ctx.fillRect(18, 18, 280, 90);
        ctx.fillStyle = '#ffffff';
        ctx.font = '600 22px Arial, sans-serif';
        ctx.fillText('SPECTRO PRO', 32, 50);
        ctx.strokeStyle = 'rgba(154, 167, 188, 0.28)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(32, 64);
        ctx.lineTo(284, 64);
        ctx.stroke();
        ctx.fillStyle = '#9aa7bc';
        ctx.font = '12px Arial, sans-serif';
        ctx.fillText(
            this.mode === 'broadband'
                ? `${t('宽带')} · 5 ms`
                : this.mode === 'narrowband'
                ? `${t('窄带')} · 30 ms`
                : `${t('自定义')} · ${this.customWindowLengthMs} ms`,
            32,
            88
        );
        exportCanvas.toBlob((blob) => {
            if (!blob) {
                return;
            }
            const link = document.createElement('a');
            link.download = `spectro-pro-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
            link.href = URL.createObjectURL(blob);
            link.click();
            URL.revokeObjectURL(link.href);
        }, 'image/png');
    }

    async readSpectrum(settings: SpectrumOptions) {
        const item = this.activeMedia();
        const samples = item?.samples ?? this.liveSpectrumInput;
        if (!samples) return null;

        const rate = item?.sampleRate ?? this.recordingSampleRate;
        const length = item ? samples.length : Math.min(samples.length, this.liveSpectrumEnd);
        // Include context for resampling and pre-emphasis, also at file boundaries.
        const half = Math.ceil(rate * (settings.windowMs / 1000 + 0.01));
        const centre = item
            ? Math.round(this.playbackOffsetSeconds * rate)
            : Math.max(0, length - half);
        const start = Math.max(0, centre - half);
        const end = Math.min(length, centre + half);
        const slice = new Float32Array(2 * half);
        slice.set(samples.subarray(start, end), start - (centre - half));
        const timeSeconds = (item ? centre : this.liveSpectrumEnd - length + centre) / rate;
        const spectrum = await offThreadFrameSpectrum(slice, rate, settings);
        return { timeSeconds, spectrum, sampleRate: rate };
    }

    private activeMedia() {
        return this.mediaItems.find((item) => item.id === this.activeMediaId) || null;
    }

    private async showOrAnalyzeMedia(item: MediaItem) {
        const cache = item.modes[this.mode];
        if (this.shouldDeferLongRecording(item) && !this.shouldLoadLongRecordingView(item)) {
            this.displayDeferredLongRecording(item);
            return;
        }
        if (cache !== undefined) {
            if (
                this.shouldLoadLongRecordingView(item) &&
                !this.cacheCoversVisibleView(item, cache)
            ) {
                await this.analyzeMedia(item, this.mode);
                return;
            }
            if (cache.analysisRevision !== this.acousticAnalysisRevision) {
                this.displayMediaCache(item, cache);
                await this.reanalyzeMediaCache(item, this.mode, cache);
                return;
            }
            this.displayMediaCache(item, cache);
            return;
        }
        await this.analyzeMedia(item, this.mode);
    }

    private scheduleVisibleMediaAnalysis() {
        if (this.visibleMediaAnalysisTimer !== null) {
            window.clearTimeout(this.visibleMediaAnalysisTimer);
        }
        this.visibleMediaAnalysisTimer = window.setTimeout(() => {
            this.visibleMediaAnalysisTimer = null;
            const activeMedia = this.activeMedia();
            if (activeMedia !== null && this.shouldDeferLongRecording(activeMedia)) {
                void this.showOrAnalyzeMedia(activeMedia);
            }
        }, 80);
    }

    private analysisLimit(item: MediaItem, mode = this.mode, windowMs = this.customWindowLengthMs) {
        const config = modeConfiguration(mode, item.sampleRate, windowMs);
        return analysisLimitSeconds(
            item.sampleRate,
            config.windowSize,
            config.hopSize,
            SPECTROGRAM_HEIGHT,
            this.renderer.maxTextureSize
        );
    }

    private shouldDeferLongRecording(item: MediaItem) {
        return item.durationSeconds > this.analysisLimit(item);
    }

    private shouldLoadLongRecordingView(item: MediaItem) {
        const zoom = Math.max(1, this.renderParameters.zoom || 1);
        return (
            this.shouldDeferLongRecording(item) &&
            item.durationSeconds / zoom <= this.analysisLimit(item) + 1e-8
        );
    }

    private visibleAudioRange(item: MediaItem) {
        const zoom = Math.max(1, this.renderParameters.zoom || 1);
        const visibleDuration = item.durationSeconds / zoom;
        const endSeconds = item.durationSeconds - this.timeOffset * item.durationSeconds;
        const startSeconds = Math.max(0, endSeconds - visibleDuration);
        return {
            startSeconds,
            endSeconds: Math.min(item.durationSeconds, startSeconds + visibleDuration),
        };
    }

    private cacheCoversVisibleView(item: MediaItem, cache: OfflineModeCache) {
        const visible = this.visibleAudioRange(item);
        const margin = Math.max(
            cache.windowSize / item.sampleRate,
            cache.windowStepSize / item.sampleRate
        );
        return (
            cache.dataStartSeconds <= visible.startSeconds + margin &&
            cache.dataEndSeconds >= visible.endSeconds - margin
        );
    }

    private displayDeferredLongRecording(item: MediaItem) {
        this.cancelPeakScan();
        this.renderer.setRecordingBins(null);
        item.state = 'ready';
        this.notifyMediaLibrary();
        this.sampleRate = item.sampleRate;
        this.analysisHistory = [];
        this.statistics = emptyStatistics();
        this.showEmptySnapshot();
        this.ui.updateCursor(null);
        this.spectrogramBuffer = new Circular2DBuffer(Float32Array, 2, SPECTROGRAM_HEIGHT, 1);
        this.waveformRenderer.setOfflineSamples(item.samples, item.sampleRate);
        this.waveformRenderer.setOfflinePulseTimes([]);
        this.renderer.updateParameters({
            sampleRate: item.sampleRate,
            liveFrameCount: -1,
            spectrogramDataStart: 0,
            spectrogramDataEnd: 0,
            zoom: this.renderParameters.zoom,
            timeOffset: this.timeOffset,
        });
        this.renderer.updateSpectrogram(this.spectrogramBuffer, true);
        this.ui.setPlayState('stopped', item.name, '当前录音过长，请拖选片段后点击「扩选」');
        this.notifyTransport();
        this.overlayDirty = true;
    }

    private async analyzeMedia(
        item: MediaItem,
        mode: SpectrogramMode,
        file?: ReturnType<UiController['fileAnalysisSettings']>
    ) {
        const displayWhenReady = !file;
        const windowMs = file?.customWindowLengthMs ?? this.customWindowLengthMs;
        const isLongRecording = item.durationSeconds > this.analysisLimit(item, mode, windowMs);
        if (
            isLongRecording &&
            (!displayWhenReady || !this.shouldLoadLongRecordingView(item))
        ) {
            item.state = 'ready';
            this.notifyMediaLibrary();
            if (displayWhenReady && this.activeMediaId === item.id) {
                this.displayDeferredLongRecording(item);
            }
            return;
        }
        const analysisRevision = this.spectrogramAnalysisRevision[mode];
        const pending = this.pendingSpectrograms.get(item);
        if (!isLongRecording && pending?.mode === mode && pending.revision === analysisRevision) {
            pending.displayWhenReady ||= displayWhenReady;
            return;
        }
        const request = { mode, revision: analysisRevision, displayWhenReady };
        this.pendingSpectrograms.set(item, request);
        const isCurrent = () => this.pendingSpectrograms.get(item) === request &&
            this.mediaItems.includes(item) && analysisRevision === this.spectrogramAnalysisRevision[mode];
        item.state = 'analyzing';
        this.notifyMediaLibrary();
        this.removeAnalysisTasksForMedia(item.id);
        const taskPrefix = `${item.id}:${mode}`;
        this.updateAnalysisTask({
            id: `${taskPrefix}:spectrogram`,
            label: '语谱渲染',
            sourceName: item.name,
            status: 'running',
            progress: 0,
            detail: '正在渲染',
        });
        for (const [id, label] of [
            ['pitch', '基频与音强'],
            ['formants', '共振峰分析'],
        ]) {
            this.updateAnalysisTask({
                id: `${taskPrefix}:${id}`,
                label,
                sourceName: item.name,
                status: 'pending',
                progress: 0,
                detail: '等待语谱',
            });
        }
        if (request.displayWhenReady && this.activeMediaId === item.id) {
            this.ui.setPlayState(
                'loading-file',
                item.name,
                isLongRecording
                    ? '正在渲染当前视野…'
                    : mode === 'broadband'
                    ? '正在分析整段宽带语谱…'
                    : mode === 'narrowband'
                    ? '正在分析整段窄带语谱…'
                    : '正在分析自定义语谱…'
            );
        }
        try {
            const config = modeConfiguration(mode, item.sampleRate, windowMs);
            const visible = this.visibleAudioRange(item);
            const startSeconds = isLongRecording ? visible.startSeconds : 0;
            const endSeconds = isLongRecording ? visible.endSeconds : item.durationSeconds;
            // Align partial caches with the whole-recording FFT grid.
            const samplesStart = Math.max(0, Math.floor(
                (startSeconds * item.sampleRate - config.windowSize) / config.hopSize
            ) * config.hopSize);
            const samplesEnd = Math.min(
                item.samples.length,
                Math.ceil(endSeconds * item.sampleRate) + config.windowSize
            );
            const samplesLength = Math.max(0, samplesEnd - samplesStart);
            const result = await offThreadGenerateEntireSpectrogram(
                item.samples,
                {
                    windowSize: config.windowSize,
                    fftSize: config.fftSize,
                    windowStepSize: config.hopSize,
                    sampleRate: item.sampleRate,
                    scaleSize: SPECTROGRAM_HEIGHT,
                    windowFunction: file?.windowFunction ?? this.windowFunction,
                },
                samplesStart,
                samplesLength,
                (completed, total) => {
                    if (isCurrent()) {
                        this.updateAnalysisTask({
                            id: `${taskPrefix}:spectrogram`,
                            label: '语谱渲染',
                            sourceName: item.name,
                            status: 'running',
                            progress: completed / Math.max(1, total),
                            detail: '正在渲染',
                        });
                    }
                }
            );
            if (!isCurrent()) {
                return;
            }
            const cache: OfflineModeCache = {
                spectrogram: result.spectrogram,
                analyses: this.emptyOfflineAnalyses(
                    result.windowCount,
                    result.options.windowStepSize,
                    result.options.windowSize,
                    item.sampleRate,
                    samplesStart
                ),
                pulseTimes: [],
                windowCount: result.windowCount,
                windowSize: result.options.windowSize,
                windowStepSize: result.options.windowStepSize,
                fftSize: config.fftSize,
                windowFunction: result.options.windowFunction,
                fullScale: fullScaleAmplitude(
                    result.options.windowSize, config.fftSize, result.options.windowFunction
                ),
                analysisRevision: -1,
                dataStartSeconds: samplesStart / item.sampleRate,
                dataEndSeconds: samplesEnd / item.sampleRate,
                complete: !isLongRecording,
                pitchAnalysisRevision: -1,
                formantAnalysisRevision: -1,
                acousticAnalysisPending: false,
                acousticFormantsRequested: false,
                acousticRetryCount: 0,
                acousticRetryTimer: null,
            };
            item.modes[mode] = cache;
            item.state = 'ready';
            this.updateAnalysisTask({
                id: `${taskPrefix}:spectrogram`,
                label: '语谱渲染',
                sourceName: item.name,
                status: 'complete',
                progress: 1,
                detail: '完成',
            });
            this.notifyMediaLibrary();
            if (request.displayWhenReady && this.activeMediaId === item.id && this.mode === mode) {
                if (isLongRecording && !this.shouldLoadLongRecordingView(item)) {
                    this.removeAnalysisTasksForMedia(item.id);
                    this.displayDeferredLongRecording(item);
                    return;
                }
                this.displayMediaCache(item, cache);
            }
            void this.reanalyzeMediaCache(item, mode, cache);
        } catch (error) {
            if (!isCurrent()) {
                return;
            }
            item.state = 'error';
            for (const [id, label] of [
                ['spectrogram', '语谱渲染'],
                ['pitch', '基频与音强'],
                ['formants', '共振峰分析'],
            ]) {
                this.updateAnalysisTask({
                    id: `${taskPrefix}:${id}`,
                    label,
                    sourceName: item.name,
                    status: 'error',
                    progress: 1,
                    detail: '失败',
                });
            }
            this.notifyMediaLibrary();
            if (request.displayWhenReady && this.activeMediaId === item.id) {
                this.ui.setPlayState(
                    'stopped',
                    item.name,
                    error instanceof Error ? error.message : '无法分析此音频'
                );
            }
        } finally {
            if (this.pendingSpectrograms.get(item) === request) this.pendingSpectrograms.delete(item);
        }
    }

    private emptyOfflineAnalyses(
        windowCount: number,
        windowStepSize: number,
        windowSize: number,
        sampleRate: number,
        sampleOffset: number
    ): AnalysisPoint[] {
        const emptyFormants = new Array(Math.ceil(this.analysisOptions.maximumFormants)).fill(null);
        return new Array(windowCount).fill(null).map((_, index) => ({
            pitchHz: null,
            pitchConfidence: 0,
            intensityDbSpl: 0,
            formantsHz: emptyFormants,
            formantBandwidthsHz: emptyFormants,
            formantIntensity: 0,
            drawFormants: false,
            timeSeconds: (sampleOffset + index * windowStepSize + windowSize / 2) / sampleRate,
        }));
    }

    private async reanalyzeMediaCache(
        item: MediaItem,
        mode: SpectrogramMode,
        cache: OfflineModeCache,
        includeFormants = true
    ) {
        cache.acousticFormantsRequested = cache.acousticFormantsRequested || includeFormants;
        if (cache.acousticAnalysisPending) {
            return;
        }
        cache.acousticAnalysisPending = true;
        const analyzeFormants = cache.acousticFormantsRequested;
        cache.acousticFormantsRequested = false;
        if (cache.acousticRetryTimer !== null) {
            window.clearTimeout(cache.acousticRetryTimer);
            cache.acousticRetryTimer = null;
        }
        const analysisRevision = this.acousticAnalysisRevision;
        const file = this.activeMediaId === null ? this.ui.fileAnalysisSettings() : undefined;
        const options = file?.options ?? this.analysisOptions;
        const rangeDb =
            file?.formantDynamicRangeDb ?? this.layerDisplayOptions.formantDynamicRangeDb;
        const absoluteCentreSamples = new Array(cache.windowCount)
            .fill(0)
            .map(
                (_, index) =>
                    Math.round(cache.dataStartSeconds * item.sampleRate) +
                    index * cache.windowStepSize +
                    cache.windowSize / 2
            );
        const analysisPadding = Math.max(
            cache.windowSize,
            Math.ceil(Math.max(0.08, options.formantWindowLengthSeconds * 2) * item.sampleRate)
        );
        const retryTask = async <T>(task: () => Promise<T>, maximumAttempts = 3): Promise<T> => {
            let lastError: unknown;
            for (let attempt = 0; attempt < maximumAttempts; attempt += 1) {
                try {
                    return await task();
                } catch (error) {
                    lastError = error;
                    if (attempt + 1 < maximumAttempts) {
                        await new Promise((resolve) =>
                            window.setTimeout(resolve, 100 * 2 ** attempt)
                        );
                    }
                }
            }
            throw lastError;
        };
        let retryIncompleteLayers = false;
        try {
            const taskPrefix = `${item.id}:${mode}`;
            type AcousticJob = {
                layer: 'pitch' | 'formant';
                firstIndex: number;
                endIndex: number;
                sampleOffset: number;
                task: () => Promise<{ analyses: AcousticAnalysis[]; pulseTimes: number[] }>;
            };
            const pitchJobCount =
                cache.pitchAnalysisRevision === analysisRevision
                    ? 0
                    : Math.max(1, Math.ceil(absoluteCentreSamples.length / 1500));
            const pitchJobs: AcousticJob[] = new Array(pitchJobCount)
                .fill(null)
                .map((_, taskIndex) => {
                    const firstIndex = Math.floor(
                        (taskIndex * absoluteCentreSamples.length) / pitchJobCount
                    );
                    const endIndex = Math.floor(
                        ((taskIndex + 1) * absoluteCentreSamples.length) / pitchJobCount
                    );
                    const chunkStart = Math.max(
                        0,
                        Math.floor(absoluteCentreSamples[firstIndex]) - analysisPadding
                    );
                    const chunkEnd = Math.min(
                        item.samples.length,
                        Math.ceil(absoluteCentreSamples[endIndex - 1]) + analysisPadding
                    );
                    return {
                        layer: 'pitch' as const,
                        firstIndex,
                        endIndex,
                        sampleOffset: chunkStart,
                        task: () =>
                            offThreadAnalyzeAcoustics(
                                new Float32Array(item.samples.subarray(chunkStart, chunkEnd)),
                                item.sampleRate,
                                absoluteCentreSamples
                                    .slice(firstIndex, endIndex)
                                    .map((centre) => centre - chunkStart),
                                options,
                                false,
                                { pitch: true, formants: false, intensity: true }
                            ),
                    };
                });
            const blocks =
                analyzeFormants && cache.formantAnalysisRevision !== analysisRevision
                    ? formantChunks(item, cache, options)
                    : [];
            // All chunks share one level reference. Otherwise a quiet chunk would
            // cause as many Burg fits as a loud one, including in long pauses.
            const prepared = blocks.map((block) =>
                offThreadFormantLevels({
                    samples: block.samples,
                    sampleRate: item.sampleRate,
                    options,
                    times: Array.from({ length: block.endIndex - block.firstIndex }, (_, i) =>
                        block.time(block.firstIndex + i)
                    ),
                })
            );
            const threshold = Promise.all(prepared).then((chunks) => {
                let peak = 0;
                for (const chunk of chunks) {
                    for (const level of chunk.levels) peak = Math.max(peak, level);
                }
                return formantThreshold(peak, rangeDb);
            });
            const formantJobs: AcousticJob[] = blocks.map((block, i) => ({
                layer: 'formant',
                firstIndex: block.firstIndex,
                endIndex: block.endIndex,
                sampleOffset: 0,
                task: async () => {
                    const minimum = await threshold;
                    const { prepared: signal, levels } = await prepared[i];
                    const times: number[] = [];
                    for (let j = 0; j < levels.length; j++) {
                        if (levels[j] > 0 && levels[j] >= minimum)
                            times.push(block.time(block.firstIndex + j));
                    }
                    const { frames } = times.length
                        ? await offThreadFormantFit({ prepared: signal, times, options })
                        : { frames: [] };
                    let next = 0;
                    const empty = new Array(Math.ceil(options.maximumFormants)).fill(null);
                    const analyses = Array.from(levels, (level) => {
                        const frame = level > 0 && level >= minimum ? frames[next++] : undefined;
                        return {
                            pitchHz: null,
                            pitchConfidence: 0,
                            intensityDbSpl: 0,
                            formantsHz: frame?.formantsHz ?? empty,
                            formantBandwidthsHz: frame?.formantBandwidthsHz ?? empty,
                            formantIntensity: level,
                            drawFormants: !!frame,
                        };
                    });
                    return { analyses, pulseTimes: [] };
                },
            }));
            const jobs: AcousticJob[] = [];
            const maximumJobCount = Math.max(pitchJobs.length, formantJobs.length);
            for (let jobIndex = 0; jobIndex < maximumJobCount; jobIndex += 1) {
                if (pitchJobs[jobIndex] !== undefined) {
                    jobs.push(pitchJobs[jobIndex]);
                }
                if (formantJobs[jobIndex] !== undefined) {
                    jobs.push(formantJobs[jobIndex]);
                }
            }
            const totalJobs = {
                pitch: pitchJobs.length,
                formant: formantJobs.length,
            };
            const completedJobs = { pitch: 0, formant: 0 };
            if (pitchJobs.length > 0) {
                this.updateAnalysisTask({
                    id: `${taskPrefix}:pitch`,
                    label: '基频与音强',
                    sourceName: item.name,
                    status: cache.acousticRetryCount > 0 ? 'retrying' : 'running',
                    progress: 0,
                    detail: cache.acousticRetryCount > 0 ? '正在重试' : '正在分析',
                });
            }
            if (formantJobs.length > 0) {
                this.updateAnalysisTask({
                    id: `${taskPrefix}:formants`,
                    label: '共振峰分析',
                    sourceName: item.name,
                    status: cache.acousticRetryCount > 0 ? 'retrying' : 'running',
                    progress: 0,
                    detail: cache.acousticRetryCount > 0 ? '正在重试' : '正在分析',
                });
            }
            const results = await Promise.allSettled(
                jobs.map((job) =>
                    retryTask(job.task).finally(() => {
                        if (
                            item.modes[mode] !== cache ||
                            analysisRevision !== this.acousticAnalysisRevision
                        )
                            return;
                        completedJobs[job.layer] += 1;
                        this.updateAnalysisTask({
                            id: `${taskPrefix}:${job.layer === 'pitch' ? 'pitch' : 'formants'}`,
                            label: job.layer === 'pitch' ? '基频与音强' : '共振峰分析',
                            sourceName: item.name,
                            status: cache.acousticRetryCount > 0 ? 'retrying' : 'running',
                            progress: completedJobs[job.layer] / Math.max(1, totalJobs[job.layer]),
                            detail: cache.acousticRetryCount > 0 ? '正在重试' : '正在分析',
                        });
                    })
                )
            );
            if (analysisRevision !== this.acousticAnalysisRevision || item.modes[mode] !== cache) {
                return;
            }

            let allPitchJobsSucceeded = true;
            let allFormantJobsSucceeded = true;
            const pulseTimes: number[] = [];
            results.forEach((result, jobIndex) => {
                const job = jobs[jobIndex];
                if (result.status === 'rejected') {
                    if (job.layer === 'pitch') {
                        allPitchJobsSucceeded = false;
                        console.warn(
                            'Pitch analysis chunk failed and will be retried',
                            result.reason
                        );
                    } else {
                        allFormantJobsSucceeded = false;
                        console.warn(
                            'Formant analysis chunk failed and will be retried',
                            result.reason
                        );
                    }
                    return;
                }
                result.value.analyses.forEach((analysis, localIndex) => {
                    const index = job.firstIndex + localIndex;
                    const previous = cache.analyses[index];
                    if (previous !== undefined && index < job.endIndex) {
                        cache.analyses[index] =
                            job.layer === 'pitch'
                                ? {
                                      ...previous,
                                      pitchHz: analysis.pitchHz,
                                      pitchConfidence: analysis.pitchConfidence,
                                      intensityDbSpl: analysis.intensityDbSpl,
                                      timeSeconds: absoluteCentreSamples[index] / item.sampleRate,
                                  }
                                : {
                                      ...previous,
                                      formantsHz: analysis.formantsHz,
                                      formantBandwidthsHz: analysis.formantBandwidthsHz,
                                      formantIntensity: analysis.formantIntensity,
                                      drawFormants: analysis.drawFormants,
                                      timeSeconds: absoluteCentreSamples[index] / item.sampleRate,
                                  };
                    }
                });
                if (job.layer === 'pitch') {
                    result.value.pulseTimes.forEach((time) =>
                        pulseTimes.push(time + job.sampleOffset / item.sampleRate)
                    );
                }
            });
            if (pitchJobs.length > 0 && allPitchJobsSucceeded) {
                cache.pitchAnalysisRevision = analysisRevision;
            }
            if (pitchJobs.length > 0) {
                pulseTimes.sort((left, right) => left - right);
                cache.pulseTimes = pulseTimes.filter(
                    (time, index) =>
                        index === 0 || time - pulseTimes[index - 1] > 1 / item.sampleRate
                );
            }
            if (analyzeFormants && allFormantJobsSucceeded) {
                cache.formantAnalysisRevision = analysisRevision;
            }
            const pitchReady = cache.pitchAnalysisRevision === analysisRevision;
            const formantsReady =
                !analyzeFormants || cache.formantAnalysisRevision === analysisRevision;
            retryIncompleteLayers = !pitchReady || !formantsReady;
            this.updateAnalysisTask({
                id: `${taskPrefix}:pitch`,
                label: '基频与音强',
                sourceName: item.name,
                status: pitchReady ? 'complete' : 'retrying',
                progress: pitchReady ? 1 : 0,
                detail: pitchReady ? '完成' : '正在重试',
            });
            this.updateAnalysisTask({
                id: `${taskPrefix}:formants`,
                label: '共振峰分析',
                sourceName: item.name,
                status: formantsReady ? 'complete' : 'retrying',
                progress: formantsReady ? 1 : 0,
                detail: formantsReady ? '完成' : '正在重试',
            });
            cache.analysisRevision = retryIncompleteLayers ? -1 : analysisRevision;
            cache.acousticRetryCount = retryIncompleteLayers ? cache.acousticRetryCount + 1 : 0;
            if (
                this.activeMediaId === item.id &&
                this.mode === mode &&
                (cache.complete || this.shouldLoadLongRecordingView(item))
            ) {
                this.analysisHistory = cache.analyses;
                this.waveformRenderer.setOfflinePulseTimes(cache.pulseTimes);
                this.rebuildStatisticsFromHistory();
                this.updateSnapshotAtPlaybackOffset(true);
                this.overlayDirty = true;
                this.ui.setPlayState(
                    'stopped',
                    item.name,
                    retryIncompleteLayers
                        ? '部分声学轨迹加载失败，正在自动重试…'
                        : cache.complete
                        ? '整段分析完成，可自由拖动播放'
                        : '当前视野已渲染，可继续放大查看细节'
                );
            }
        } catch (error) {
            console.warn('Unable to update acoustic overlays', error);
            retryIncompleteLayers = true;
            cache.acousticRetryCount += 1;
        } finally {
            cache.acousticAnalysisPending = false;
            const analysisChanged = analysisRevision !== this.acousticAnalysisRevision;
            if ((retryIncompleteLayers || analysisChanged) && item.modes[mode] === cache) {
                const retryDelay = analysisChanged
                    ? 50
                    : Math.min(15_000, 500 * 2 ** Math.min(5, cache.acousticRetryCount));
                cache.acousticRetryTimer = window.setTimeout(() => {
                    cache.acousticRetryTimer = null;
                    if (item.modes[mode] === cache) {
                        void this.reanalyzeMediaCache(
                            item,
                            mode,
                            cache,
                            analyzeFormants || cache.acousticFormantsRequested
                        );
                    }
                }, retryDelay);
            }
        }
    }

    private cancelPeakScan() {
        if (!this.peakScan) return;
        this.analysisTasks.delete(this.peakScan.id);
        this.peakScan = undefined;
        this.ui.updateAnalysisTasks(Array.from(this.analysisTasks.values()));
    }

    private refreshRecordingPeak() {
        const item = this.activeMedia();
        const cache = item?.modes[this.mode];
        if (!item || !cache || this.analysisHistory !== cache.analyses ||
            this.renderParameters.fileReference !== 'recording') {
            this.cancelPeakScan();
            this.renderer.setRecordingBins(null);
            return;
        }
        const { samples, sampleRate } = item;
        const { windowSize, fftSize, windowStepSize, windowFunction } = cache;
        const key = [sampleRate, windowSize, fftSize, windowStepSize, windowFunction].join('/');
        if (this.peakScan?.samples === samples && this.peakScan.key === key) return;
        this.cancelPeakScan();
        let peaks = this.recordingPeaks.get(samples);
        if (!peaks) {
            peaks = new Map();
            this.recordingPeaks.set(samples, peaks);
        }
        const saved = peaks.get(key);
        if (saved) {
            this.renderer.setRecordingBins(saved);
            return;
        }
        if (cache.complete) {
            const bins = new Float32Array(SPECTROGRAM_HEIGHT);
            accumulateBinPeaks(bins, cache.spectrogram);
            peaks.set(key, bins);
            this.renderer.setRecordingBins(bins);
            return;
        }

        // A long recording only has a viewport cache. Never present its local
        // peak as the result of a whole-recording scan.
        this.renderer.setRecordingBins(null);
        const scan = { samples, key, id: item.id + ':recording-peak' };
        this.peakScan = scan;
        const current = () => this.peakScan === scan && item.samples === samples &&
            this.activeMedia() === item && this.renderParameters.fileReference === 'recording';
        const task = { id: scan.id, sourceName: item.name, label: '整段录音频谱峰值' };
        const report = (progress: number) => {
            if (!current()) return false;
            this.updateAnalysisTask({ ...task, status: 'running', progress,
                detail: '正在计算整段录音频谱峰值' });
            return true;
        };
        report(0);
        const options = { sampleRate, windowSize, fftSize, windowStepSize,
            windowFunction, scaleSize: SPECTROGRAM_HEIGHT };
        void scanRecordingBins(
            samples.length, windowSize, windowStepSize, SPECTROGRAM_HEIGHT,
            async (start, length) =>
                (await offThreadGenerateEntireSpectrogram(samples, options, start, length)).spectrogram,
            report
        ).then((bins) => {
            if (!bins || !current()) return;
            peaks.set(key, bins);
            this.renderer.setRecordingBins(bins);
            this.updateAnalysisTask({ ...task, status: 'complete', progress: 1, detail: '完成' });
        }).catch(() => {
            if (!current()) return;
            this.updateAnalysisTask({ ...task, status: 'error', progress: 1,
                detail: '整段峰值计算失败，请切换颜色基准后重试' });
        }).finally(() => {
            if (this.peakScan === scan) {
                if (current()) this.peakScan = undefined;
                else this.cancelPeakScan();
            }
        });
    }

    private displayMediaCache(item: MediaItem, cache: OfflineModeCache) {
        const savedView =
            this.shouldDeferLongRecording(item) && !cache.complete
                ? {
                      zoom: Math.max(1, this.renderParameters.zoom || 1),
                      timeOffset: this.timeOffset,
                  }
                : item.views[this.mode] || { zoom: 1, timeOffset: 0 };
        const zoom = Math.max(1, savedView.zoom);
        const maximumOffset = Math.max(0, 1 - 1 / zoom);
        const timeOffset = clamp(savedView.timeOffset, 0, maximumOffset);
        this.sampleRate = item.sampleRate;
        this.analysisHistory = cache.analyses;
        this.refreshRecordingPeak();
        this.waveformRenderer.setOfflineSamples(item.samples, item.sampleRate);
        this.waveformRenderer.setOfflinePulseTimes(cache.pulseTimes);
        // Offline caches are immutable. Avoid copying the full spectrogram on every pan.
        this.spectrogramBuffer = new Circular2DBuffer(
            cache.windowCount >= 2 ? cache.spectrogram : Float32Array,
            Math.max(2, cache.windowCount),
            SPECTROGRAM_HEIGHT,
            1,
            0,
            cache.windowCount
        );
        if (cache.windowCount === 1) this.spectrogramBuffer.data.set(cache.spectrogram);
        this.renderer.updateParameters({
            sampleRate: item.sampleRate,
            windowSize: cache.fftSize,
            liveFrameCount: -1,
            fullScale: cache.fullScale,
            spectrogramDataStart: cache.complete
                ? 0
                : cache.dataStartSeconds / Math.max(0.001, item.durationSeconds),
            spectrogramDataEnd: cache.complete
                ? 1
                : cache.dataEndSeconds / Math.max(0.001, item.durationSeconds),
            zoom,
            timeOffset,
        });
        this.renderer.updateSpectrogram(this.spectrogramBuffer, true);
        this.renderParameters = {
            ...this.renderParameters,
            zoom,
            timeOffset,
        };
        this.timeOffset = timeOffset;
        this.playbackOffsetSeconds = clamp(this.playbackOffsetSeconds, 0, item.durationSeconds);
        this.rebuildStatisticsFromHistory();
        this.sessionElapsedSeconds = this.playbackOffsetSeconds;
        this.updateSnapshotAtPlaybackOffset(true);
        this.ui.updateZoom(zoom);
        this.ui.updateTimeOffset(timeOffset);
        this.ui.setPlayState(
            'stopped',
            item.name,
            cache.analysisRevision < 0
                ? '语谱图已就绪，声学轨迹后台加载中…'
                : cache.complete
                ? '整段分析完成，可自由拖动播放'
                : '当前视野已渲染，可继续放大查看细节'
        );
        this.notifyTransport();
        this.overlayDirty = true;
    }

    private rebuildStatisticsFromHistory() {
        this.statistics = emptyStatistics();
        for (const point of this.analysisHistory) {
            this.statistics.pitchFrames += 1;
            this.statistics.intensityFrames += 1;
            this.statistics.intensityPowerSum += 10 ** (point.intensityDbSpl / 10);
            if (point.pitchHz !== null) {
                this.statistics.voicedFrames += 1;
                this.statistics.pitchSum += point.pitchHz;
                this.statistics.pitchMin = Math.min(this.statistics.pitchMin, point.pitchHz);
                this.statistics.pitchMax = Math.max(this.statistics.pitchMax, point.pitchHz);
            }
        }
    }

    private startMediaPlayback(
        item: MediaItem,
        playbackRate: number = 1,
        playbackDirection: -1 | 1 = 1
    ) {
        const rangeStart = this.playbackRange?.startSeconds ?? 0;
        const rangeEnd = this.playbackRange?.endSeconds ?? item.durationSeconds;
        if (
            this.playbackOffsetSeconds < rangeStart ||
            this.playbackOffsetSeconds > rangeEnd ||
            (playbackDirection > 0 && this.playbackOffsetSeconds >= rangeEnd) ||
            (playbackDirection < 0 && this.playbackOffsetSeconds <= rangeStart)
        ) {
            this.playbackOffsetSeconds = playbackDirection > 0 ? rangeStart : rangeEnd;
        }
        this.stopMediaPlayback(false);
        this.playbackRate = clamp(playbackRate, 1, 3);
        this.playbackDirection = playbackDirection;
        const audioCtx = this.createAudioContext();
        // Auditioning a short selection must not duplicate the whole recording.
        const first = Math.floor(rangeStart * item.sampleRate);
        const last = Math.min(item.samples.length, Math.ceil(rangeEnd * item.sampleRate));
        const buffer = audioCtx.createBuffer(1, Math.max(1, last - first), item.sampleRate);
        const channel = buffer.getChannelData(0);
        channel.set(item.samples.subarray(first, last));
        if (this.playbackDirection < 0) channel.reverse();
        const source = audioCtx.createBufferSource();
        source.buffer = buffer;
        source.playbackRate.value = this.playbackRate;
        source.connect(audioCtx.destination);
        this.playbackContext = audioCtx;
        this.playbackSource = source;
        this.playbackStartedAt = audioCtx.currentTime;
        this.playbackIsPlaying = true;
        source.addEventListener('ended', () => {
            if (this.playbackSource !== source) {
                return;
            }
            const terminalSeconds = this.playbackDirection > 0 ? rangeEnd : rangeStart;
            this.playbackOffsetSeconds = terminalSeconds;
            this.sessionElapsedSeconds = terminalSeconds;
            this.stopMediaPlayback(false);
            this.updateSnapshotAtPlaybackOffset(true);
            this.overlayDirty = true;
            this.ui.setPlayState(
                'stopped',
                item.name,
                this.playbackRange === null ? '播放完成' : '选区播放完成'
            );
        });
        const sourceOffsetSeconds =
            this.playbackDirection > 0
                ? this.playbackOffsetSeconds - first / item.sampleRate
                : last / item.sampleRate - this.playbackOffsetSeconds;
        const sourceDurationSeconds =
            this.playbackDirection > 0
                ? rangeEnd - this.playbackOffsetSeconds
                : this.playbackOffsetSeconds - rangeStart;
        source.start(0, sourceOffsetSeconds);
        source.stop(
            audioCtx.currentTime + Math.max(0.001, sourceDurationSeconds) / this.playbackRate
        );
        audioCtx.resume();
        this.playbackTimer = window.setInterval(() => this.updatePlaybackPosition(), 33);
        this.ui.setPlayState('playing', item.name, '播放中 · 分析图保持完整');
        this.notifyTransport();
    }

    private updatePlaybackPosition() {
        const item = this.activeMedia();
        if (item === null || this.playbackContext === null || !this.playbackIsPlaying) {
            return;
        }
        const rangeEnd = this.playbackRange?.endSeconds ?? item.durationSeconds;
        this.playbackOffsetSeconds = clamp(
            this.playbackOffsetSeconds +
                (this.playbackContext.currentTime - this.playbackStartedAt) *
                    this.playbackRate *
                    this.playbackDirection,
            this.playbackRange?.startSeconds ?? 0,
            rangeEnd
        );
        this.playbackStartedAt = this.playbackContext.currentTime;
        this.sessionElapsedSeconds = this.playbackOffsetSeconds;
        this.updateSnapshotAtPlaybackOffset();
        this.notifyTransport();
        this.overlayDirty = true;
    }

    pauseMediaPlayback() {
        const item = this.activeMedia();
        this.updatePlaybackPosition();
        this.stopMediaPlayback(false);
        if (item !== null) {
            this.ui.setPlayState('stopped', item.name, '已暂停，可拖动定位');
        }
    }

    private stopMediaPlayback(resetPosition: boolean = false) {
        if (this.playbackTimer !== null) {
            window.clearInterval(this.playbackTimer);
            this.playbackTimer = null;
        }
        const source = this.playbackSource;
        this.playbackSource = null;
        if (source !== null) {
            try {
                source.stop();
            } catch {
                // The source may already have ended.
            }
            source.disconnect();
        }
        if (this.playbackContext !== null) {
            this.playbackContext.close();
            this.playbackContext = null;
        }
        this.playbackIsPlaying = false;
        this.playbackRate = 1;
        this.playbackDirection = 1;
        if (resetPosition) {
            this.playbackOffsetSeconds = 0;
        }
        this.notifyTransport();
    }

    private finalizeRecording() {
        const totalLength = this.recordingChunks.reduce((total, chunk) => total + chunk.length, 0);
        if (totalLength === 0) {
            this.recordingChunks = [];
            return;
        }
        const samples = new Float32Array(totalLength);
        let offset = 0;
        for (const chunk of this.recordingChunks) {
            samples.set(chunk, offset);
            offset += chunk.length;
        }
        this.recordingChunks = [];
        const sequence = this.mediaItems.filter((item) => item.type === 'recording').length;
        const item: MediaItem = {
            id: `recording-${Date.now()}-${(this.mediaSequence += 1)}`,
            name: `${t('录音')} ${sequence + 1}`,
            type: 'recording',
            state: 'analyzing',
            durationSeconds: samples.length / this.recordingSampleRate,
            sampleRate: this.recordingSampleRate,
            samples,
            modes: {},
            views: {},
            edited: false,
        };
        this.mediaItems.unshift(item);
        this.notifyMediaLibrary();
        const file = this.ui.fileAnalysisSettings();
        void this.analyzeMedia(item, file.mode, file);
    }

    private notifyMediaLibrary() {
        const items: MediaListItem[] = this.mediaItems.map((item) => ({
            id: item.id,
            name: item.name,
            durationSeconds: item.durationSeconds,
            type: item.type,
            state: item.state,
            edited: item.edited,
        }));
        this.ui.updateMediaLibrary(items, this.activeMediaId);
        this.notifyEditAvailability();
    }

    private notifyEditAvailability() {
        const item = this.activeMedia();
        const range = this.selectedSampleRange(item);
        const canCopy = range !== null && item?.state === 'ready';
        const availability: EditAvailability = {
            canCopy,
            canCut:
                canCopy &&
                range !== null &&
                item !== null &&
                (range.start > 0 || range.end < item.samples.length),
            canPaste: item !== null && item.state === 'ready' && this.audioClipboard !== null,
        };
        if (
            this.lastEditAvailability !== null &&
            this.lastEditAvailability.canCopy === availability.canCopy &&
            this.lastEditAvailability.canCut === availability.canCut &&
            this.lastEditAvailability.canPaste === availability.canPaste
        ) {
            return;
        }
        this.lastEditAvailability = availability;
        this.ui.updateEditAvailability(availability);
    }

    private saveActiveView() {
        const item = this.activeMedia();
        if (item === null) {
            return;
        }
        const view = {
            zoom: Math.max(1, this.renderParameters.zoom || 1),
            timeOffset: this.timeOffset,
        };
        item.views.broadband = view;
        item.views.narrowband = view;
        item.views.custom = view;
    }

    private notifyTransport() {
        const item = this.activeMedia();
        const visible = this.visibleTimeRange();
        const viewStartSeconds =
            item === null ? Math.max(0, visible.startSeconds) : visible.startSeconds;
        const viewEndSeconds = item === null ? Math.max(0, visible.endSeconds) : visible.endSeconds;
        const snapshot: TransportSnapshot = {
            activeId: item?.id || null,
            currentSeconds: item === null ? 0 : this.playbackOffsetSeconds,
            durationSeconds: item?.durationSeconds || 0,
            viewStartSeconds,
            viewEndSeconds: Math.max(viewStartSeconds, viewEndSeconds),
            deferredLimit:
                item &&
                this.shouldDeferLongRecording(item) &&
                !this.shouldLoadLongRecordingView(item)
                    ? this.analysisLimit(item)
                    : null,
            isPlaying: this.playbackIsPlaying,
        };
        this.ui.updateTransport(snapshot);
        this.notifyEditAvailability();
    }

    private createAudioContext() {
        return new (window.AudioContext || window.webkitAudioContext)();
    }

    private setSampleRate(sampleRate: number) {
        if (this.sampleRate === sampleRate) {
            return;
        }
        this.sampleRate = sampleRate;
        const config = modeConfiguration(this.mode, sampleRate, this.customWindowLengthMs);
        this.spectrogramBuffer.resizeWidth(config.historyCapacity);
        this.renderer.updateParameters({
            sampleRate,
            windowSize: config.fftSize,
        });
        this.clearVisualHistory();
    }

    private queueProcessing(request: ProcessRequest) {
        if (this.processing) {
            this.pendingRequest = request;
            return;
        }
        this.processRequest(request);
    }

    private async processRequest(request: ProcessRequest) {
        this.processing = true;
        try {
            const config = modeConfiguration(
                this.mode,
                request.sampleRate,
                this.customWindowLengthMs
            );
            const session = this.microphoneSession;
            const buffer = this.spectrogramBuffer;
            const batch = liveFrameBatch(
                this.nextLiveFrameStart,
                request.received,
                config.windowSize,
                config.hopSize,
                Math.ceil(this.analysisOptions.formantWindowLengthSeconds * request.sampleRate)
            );
            if (!batch) return;
            // Include context for pitch, formants and pulses even if the worker fell behind.
            const inputStart = Math.max(0, batch.start - Math.ceil(0.09 * request.sampleRate));
            const samples = recordingTail(this.recordingChunks, request.received - inputStart);
            const analysisBatchSequence = this.liveAnalysisBatchSequence;
            this.liveAnalysisBatchSequence += 1;
            const smoothPrecision = this.realtimeAnalysisPrecision === 'smooth';
            const calculatePitch =
                this.showPitch && (!smoothPrecision || analysisBatchSequence % 2 === 0);
            const calculateFormants =
                this.showFormants && (!smoothPrecision || analysisBatchSequence % 4 === 0);
            const result = await offThreadGenerateSpectrogram(
                samples,
                batch.start - inputStart,
                batch.length,
                {
                    windowSize: config.windowSize,
                    fftSize: config.fftSize,
                    windowStepSize: config.hopSize,
                    sampleRate: request.sampleRate,
                    scaleSize: SPECTROGRAM_HEIGHT,
                    windowFunction: this.windowFunction,
                },
                this.analysisOptions,
                {
                    pitch: calculatePitch,
                    formants: calculateFormants,
                    intensity: this.showIntensity,
                },
                analysisCadenceForPrecision(this.realtimeAnalysisPrecision)
            );
            // A stopped session or a new window configuration invalidates in-flight work.
            if (session !== this.microphoneSession || buffer !== this.spectrogramBuffer) return;
            this.nextLiveFrameStart = batch.nextStart;
            this.liveFrameCount += result.windowCount;
            const previousAnalysis = this.analysisHistory[this.analysisHistory.length - 1];
            if (previousAnalysis !== undefined) {
                for (const analysis of result.analyses) {
                    if (this.showPitch && !calculatePitch) {
                        analysis.pitchHz = previousAnalysis.pitchHz;
                        analysis.pitchConfidence = previousAnalysis.pitchConfidence;
                    }
                    if (this.showFormants && !calculateFormants) {
                        analysis.formantsHz = previousAnalysis.formantsHz;
                        analysis.formantBandwidthsHz = previousAnalysis.formantBandwidthsHz;
                        analysis.formantIntensity = previousAnalysis.formantIntensity;
                        analysis.drawFormants = false;
                    }
                }
            }

            this.renderer.updateParameters({
                sampleRate: request.sampleRate,
                windowSize: config.fftSize,
            });
            this.spectrogramBuffer.enqueue(result.spectrogram);
            this.renderer.updateSpectrogram(buffer, result.windowCount >= buffer.width);
            this.updateLiveSpectrogramDataRange();
            // The worker owns the transferred array. Use original PCM indices for timing.
            this.waveformRenderer.appendLivePulseTimes(
                result.pulseTimes.map((time) => inputStart / request.sampleRate + time)
            );
            const firstTimeSeconds = (batch.start + config.windowSize / 2) / request.sampleRate;
            this.pushAnalyses(
                result.analyses,
                firstTimeSeconds,
                config.hopSize,
                request.sampleRate
            );
        } catch (error) {
            // Keep the live stream running if a single analysis frame fails.
            console.warn('Unable to analyse audio frame', error);
        } finally {
            this.processing = false;
            const next = this.pendingRequest;
            this.pendingRequest = null;
            if (next !== null) {
                this.processRequest(next);
            }
        }
    }

    private pushAnalyses(
        analyses: AcousticAnalysis[],
        firstTime: number,
        hopSize: number,
        sampleRate: number
    ) {
        for (let index = 0; index < analyses.length; index += 1) {
            this.analysisHistory.push({
                ...analyses[index],
                timeSeconds: firstTime + (index * hopSize) / sampleRate,
            });
        }
        if (this.analysisHistory.length > this.spectrogramBuffer.width) {
            this.analysisHistory.splice(
                0,
                this.analysisHistory.length - this.spectrogramBuffer.width
            );
        }

        const latestAnalysis = analyses[analyses.length - 1];
        if (latestAnalysis === undefined) {
            return;
        }
        for (const analysis of analyses) {
            if (this.showIntensity) {
                this.statistics.intensityFrames += 1;
                this.statistics.intensityPowerSum += 10 ** (analysis.intensityDbSpl / 10);
            }
            if (this.showPitch) {
                this.statistics.pitchFrames += 1;
            }
            if (this.showPitch && analysis.pitchHz !== null) {
                this.statistics.voicedFrames += 1;
                this.statistics.pitchSum += analysis.pitchHz;
                this.statistics.pitchMin = Math.min(this.statistics.pitchMin, analysis.pitchHz);
                this.statistics.pitchMax = Math.max(this.statistics.pitchMax, analysis.pitchHz);
            }
        }
        this.sessionElapsedSeconds = firstTime + ((analyses.length - 1) * hopSize) / sampleRate;
        this.overlayDirty = true;
        this.updateUiSnapshot(this.analysisHistory.length - 1);
    }

    private updateUiSnapshot(index: number, force: boolean = false) {
        const analysis = this.analysisHistory[index];
        if (!analysis) return;
        const now = performance.now();
        if (!force && now - this.lastUiUpdate < 90) {
            return;
        }
        this.lastUiUpdate = now;
        const voiced = this.statistics.voicedFrames;
        const pitchFrames = this.statistics.pitchFrames;
        const intensityFrames = this.statistics.intensityFrames;
        // The last live sample can fall between two LPC steps. Read the actual
        // dot for this step, without borrowing one from an earlier quiet frame.
        let formantIndex = index;
        if (this.activeMediaId === null && !analysis.drawFormants) {
            const { formantStride } = analysisCadenceForPrecision(this.realtimeAnalysisPrecision);
            while (
                formantIndex > Math.max(0, index - formantStride + 1) &&
                !this.analysisHistory[formantIndex].drawFormants &&
                this.analysisHistory[formantIndex - 1].formantsHz === analysis.formantsHz
            ) {
                formantIndex--;
            }
        }
        const snapshot: LiveSnapshot = {
            elapsedSeconds: this.sessionElapsedSeconds,
            pitchHz: analysis.pitchHz,
            intensityDbSpl: analysis.intensityDbSpl,
            formantsHz: this.formantReadout(formantIndex),
            meanPitchHz: voiced ? this.statistics.pitchSum / voiced : null,
            minPitchHz: voiced ? this.statistics.pitchMin : null,
            maxPitchHz: voiced ? this.statistics.pitchMax : null,
            meanIntensityDbSpl: intensityFrames
                ? 10 * Math.log10(this.statistics.intensityPowerSum / intensityFrames)
                : null,
            voicedPercent: pitchFrames ? (100 * voiced) / pitchFrames : 0,
            sampleRate: this.sampleRate,
        };
        this.ui.updateSnapshot(snapshot);
    }

    private updateSnapshotAtPlaybackOffset(force: boolean = false) {
        const item = this.activeMedia();
        if (item === null) return;
        const cache = item.modes[this.mode];
        if (
            this.analysisHistory.length === 0 ||
            (cache &&
                !cache.complete &&
                (this.playbackOffsetSeconds < cache.dataStartSeconds ||
                    this.playbackOffsetSeconds > cache.dataEndSeconds))
        ) {
            this.sessionElapsedSeconds = this.playbackOffsetSeconds;
            this.showEmptySnapshot();
            return;
        }
        const snapshotIndex = this.analysisIndexAtTime(this.playbackOffsetSeconds);
        this.sessionElapsedSeconds = this.playbackOffsetSeconds;
        this.updateUiSnapshot(snapshotIndex, force);
    }

    private resetSession() {
        this.liveSpectrumInput = null;
        this.liveSpectrumEnd = 0;
        this.clearReturnView();
        this.statistics = emptyStatistics();
        this.liveAnalysisBatchSequence = 0;
        this.sessionElapsedSeconds = 0;
        this.lastUiUpdate = 0;
        this.clearVisualHistory();
        this.showEmptySnapshot();
    }

    private showEmptySnapshot() {
        this.ui.updateSnapshot({
            elapsedSeconds: this.sessionElapsedSeconds,
            pitchHz: null,
            intensityDbSpl: 0,
            formantsHz: [null, null, null, null, null],
            meanPitchHz: null,
            minPitchHz: null,
            maxPitchHz: null,
            meanIntensityDbSpl: null,
            voicedPercent: 0,
            sampleRate: this.sampleRate,
        });
    }

    private clearVisualHistory() {
        this.cancelPeakScan();
        this.renderer.setRecordingBins(null);
        this.nextLiveFrameStart = this.liveSpectrumEnd;
        this.liveFrameCount = 0;
        this.pendingRequest = null;
        this.analysisHistory = [];
        this.selection = null;
        this.playbackRange = null;
        this.ui.updateSelection(null);
        const config = modeConfiguration(this.mode, this.sampleRate, this.customWindowLengthMs);
        this.spectrogramBuffer = new Circular2DBuffer(
            Float32Array,
            config.historyCapacity,
            SPECTROGRAM_HEIGHT,
            1
        );
        if (!this.isRecordingMicrophone) {
            this.waveformRenderer.clear();
        }
        this.renderer.updateSpectrogram(this.spectrogramBuffer, true);
        this.timeOffset = 0;
        this.renderer.updateParameters({
            timeOffset: 0,
            liveFrameCount: 0,
            fullScale: fullScaleAmplitude(config.windowSize, config.fftSize, this.windowFunction),
            spectrogramDataStart: 0,
            spectrogramDataEnd: 1,
        });
        this.ui.updateTimeOffset(0);
        this.overlayDirty = true;
    }

    private updateLiveSpectrogramDataRange() {
        const width = Math.max(1, this.spectrogramBuffer.width);
        const dataEnd =
            this.spectrogramBuffer.length > 0
                ? Math.max(0, (this.spectrogramBuffer.length - 0.5) / width)
                : 1;
        this.renderer.updateParameters({
            spectrogramDataStart: 0,
            spectrogramDataEnd: dataEnd,
            liveFrameCount: this.liveFrameCount,
        });
    }

    private clearReturnView() {
        if (this.returnView === null) {
            return;
        }
        this.returnView = null;
        this.ui.updateReturnViewAvailable(false);
    }

    private resize() {
        const width = Math.max(1, this.stage.clientWidth);
        const height = Math.max(1, this.stage.clientHeight);
        const waveformWidth = Math.max(1, this.waveformStage.clientWidth);
        const waveformHeight = Math.max(1, this.waveformStage.clientHeight);
        const pixelRatio = this.renderPixelRatio;
        this.renderer.resizeCanvas(Math.round(width * pixelRatio), Math.round(height * pixelRatio));
        this.overlay.width = Math.round(width * pixelRatio);
        this.overlay.height = Math.round(height * pixelRatio);
        this.overlay.style.width = `${width}px`;
        this.overlay.style.height = `${height}px`;
        this.staticOverlay.width = this.overlay.width;
        this.staticOverlay.height = this.overlay.height;
        this.staticOverlayKey = '';
        this.waveformRenderer.resize(
            Math.round(waveformWidth * pixelRatio),
            Math.round(waveformHeight * pixelRatio)
        );
        this.renderer.updateSpectrogram(this.spectrogramBuffer, true);
        this.overlayDirty = true;
    }

    private renderLoop(timestamp: number = performance.now()) {
        const frameInterval =
            this.renderFramesPerSecond === 0 ? 0 : 1000 / this.renderFramesPerSecond;
        if (timestamp - this.lastRenderTime >= frameInterval) {
            this.lastRenderTime =
                frameInterval === 0
                    ? timestamp
                    : timestamp - ((timestamp - this.lastRenderTime) % frameInterval);
            if (this.spectrogramVisible) {
                this.renderer.render();
            }
            if (this.spectrogramVisible && this.overlayDirty) {
                this.drawOverlay();
                this.overlayDirty = false;
            }
            if (this.waveformVisible) {
                const visible = this.visibleTimeRange();
                const waveformAxisState = this.waveformRenderer.render({
                    viewStartSeconds: visible.startSeconds,
                    viewEndSeconds: visible.endSeconds,
                    selection: this.selection,
                });
                const axisGainChanged =
                    !Number.isFinite(this.lastWaveformAxisGain) ||
                    Math.abs(
                        Math.log(
                            waveformAxisState.effectiveGain /
                                Math.max(1e-9, this.lastWaveformAxisGain)
                        )
                    ) > 0.0005;
                const amplitudeReferenceChanged =
                    !Number.isFinite(this.lastWaveformAmplitudeReference) ||
                    Math.abs(
                        waveformAxisState.amplitudeReference - this.lastWaveformAmplitudeReference
                    ) > 1e-9;
                if (
                    (axisGainChanged || amplitudeReferenceChanged) &&
                    timestamp - this.lastWaveformAxisUpdate >= 50
                ) {
                    this.lastWaveformAxisUpdate = timestamp;
                    this.lastWaveformAxisGain = waveformAxisState.effectiveGain;
                    this.lastWaveformAmplitudeReference = waveformAxisState.amplitudeReference;
                    this.ui.updateWaveformAxis(waveformAxisState);
                }
            }
        }
        requestAnimationFrame((nextTimestamp) => this.renderLoop(nextTimestamp));
    }

    private visibleHistoryRange() {
        const item = this.activeMedia();
        const cache = item?.modes[this.mode];
        if (item !== null && item !== undefined && cache !== undefined && !cache.complete) {
            const visible = this.visibleAudioRange(item);
            const first = this.analysisHistory.findIndex(
                (point) => point.timeSeconds >= visible.startSeconds
            );
            const start = first < 0 ? this.analysisHistory.length : first;
            let end = start;
            while (
                end < this.analysisHistory.length &&
                this.analysisHistory[end].timeSeconds <= visible.endSeconds
            ) {
                end += 1;
            }
            return { start, end, span: Math.max(0, end - start) };
        }
        const zoom = Math.max(1, this.renderParameters.zoom || 1);
        const span = Math.max(2, Math.floor(this.spectrogramBuffer.width / zoom));
        const offset = Math.floor(this.timeOffset * this.spectrogramBuffer.width);
        const end = Math.max(0, this.analysisHistory.length - offset);
        return {
            start: Math.max(0, end - span),
            end,
            span,
        };
    }

    private visibleTimeRange() {
        const item = this.activeMedia();
        const cache = item?.modes[this.mode];
        if (item !== null && item !== undefined && (cache === undefined || !cache.complete)) {
            return this.visibleAudioRange(item);
        }
        const visible = this.visibleHistoryRange();
        const config = modeConfiguration(this.mode, this.sampleRate, this.customWindowLengthMs);
        const hopSeconds =
            cache === undefined || item === null
                ? config.hopSize / this.sampleRate
                : cache.windowStepSize / item.sampleRate;
        if (!item && this.liveFrameCount) {
            const width = this.spectrogramBuffer.width;
            const zoom = Math.max(1, this.renderParameters.zoom || 1);
            const view = liveViewport(this.liveFrameCount, width, this.canvas.width, zoom, this.timeOffset);
            const last = this.analysisHistory[this.analysisHistory.length - 1];
            const endSeconds = last.timeSeconds + (0.5 - width * view.offset) * hopSeconds;
            return { startSeconds: endSeconds - (width / zoom) * hopSeconds, endSeconds };
        }
        const lastVisiblePoint = this.analysisHistory[Math.max(0, visible.end - 1)];
        const endSeconds =
            lastVisiblePoint === undefined
                ? this.sessionElapsedSeconds
                : lastVisiblePoint.timeSeconds + hopSeconds / 2;
        return {
            startSeconds: endSeconds - visible.span * hopSeconds,
            endSeconds,
        };
    }

    private analysisIndexAtTime(timeSeconds: number) {
        if (this.analysisHistory.length === 0) {
            return 0;
        }
        let low = 0;
        let high = this.analysisHistory.length - 1;
        while (low < high) {
            const middle = Math.floor((low + high) / 2);
            if (this.analysisHistory[middle].timeSeconds < timeSeconds) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        if (
            low > 0 &&
            Math.abs(this.analysisHistory[low - 1].timeSeconds - timeSeconds) <
                Math.abs(this.analysisHistory[low].timeSeconds - timeSeconds)
        ) {
            return low - 1;
        }
        return low;
    }

    private formantDisplay(visible: { start: number; end: number }): FormantDisplay {
        let peak = 0;
        for (let i = visible.start; i < visible.end; i++) {
            const point = this.analysisHistory[i];
            if (point.drawFormants || this.activeMediaId !== null) {
                peak = Math.max(peak, point.formantIntensity);
            }
        }
        return {
            count: this.layerDisplayOptions.formantsToDisplay,
            minimumIntensity: formantThreshold(peak, this.layerDisplayOptions.formantDynamicRangeDb),
            minHz: this.renderParameters.minFrequencyHz || 0,
            maxHz: this.renderParameters.maxFrequencyHz || 5500,
        };
    }

    private formantReadout(index: number) {
        const point = this.analysisHistory[index];
        const visible = this.visibleHistoryRange();
        if (
            !this.showFormants ||
            !this.spectrogramVisible ||
            index < visible.start ||
            index >= visible.end ||
            !point.drawFormants
        ) {
            return point.formantsHz.map(() => null);
        }
        const display = this.formantDisplay(visible);
        return point.formantsHz.map((_, i) => visibleFormant(point, i, display));
    }

    private refreshReadouts() {
        if (this.activeMediaId !== null) {
            this.updateSnapshotAtPlaybackOffset(true);
        } else if (this.analysisHistory.length) {
            this.updateUiSnapshot(this.analysisHistory.length - 1, true);
        }
        if (this.inspector) this.inspect(this.inspector.x, this.inspector.y);
    }

    private async fillVisibleFormants(start: number, end: number, minimum: number) {
        const item = this.activeMedia();
        const mode = this.mode;
        const cache = item?.modes[mode];
        if (
            !item ||
            !cache ||
            cache.fillingFormants ||
            cache.acousticAnalysisPending ||
            cache.analysisRevision !== this.acousticAnalysisRevision ||
            cache.analyses !== this.analysisHistory
        )
            return;
        const revision = cache.analysisRevision;
        const options = this.analysisOptions;
        const chunks = formantChunks(item, cache, options);
        const jobs = [];
        for (const block of chunks) {
            const indices: number[] = [];
            for (
                let i = Math.max(start, block.firstIndex);
                i < Math.min(end, block.endIndex);
                i++
            ) {
                const point = cache.analyses[i];
                if (
                    !point.drawFormants &&
                    point.formantIntensity > 0 &&
                    point.formantIntensity >= minimum
                )
                    indices.push(i);
            }
            if (!indices.length) continue;
            const times = indices.map(block.time);
            jobs.push(
                offThreadFormantLevels({
                    samples: block.samples,
                    sampleRate: item.sampleRate,
                    times,
                    options,
                })
                    .then(({ prepared }) => offThreadFormantFit({ prepared, times, options }))
                    .then(({ frames }) => {
                        if (
                            item.modes[mode] !== cache ||
                            this.acousticAnalysisRevision !== revision
                        )
                            return;
                        indices.forEach((index, i) => {
                            const { formantsHz, formantBandwidthsHz } = frames[i];
                            Object.assign(cache.analyses[index], {
                                formantsHz,
                                formantBandwidthsHz,
                                drawFormants: true,
                            });
                        });
                    })
            );
        }
        if (!jobs.length) return;
        cache.fillingFormants = true;
        const results = await Promise.allSettled(jobs);
        cache.fillingFormants = false;
        if (cache.analyses !== this.analysisHistory) return;
        if (results.some((r) => r.status === 'rejected')) {
            console.warn('Could not fill all visible formant frames');
        }
        if (results.some((r) => r.status === 'fulfilled')) {
            this.staticOverlayKey = '';
        }
        this.overlayDirty = true;
    }

    private drawOverlay() {
        const outputContext = this.overlay.getContext('2d');
        const staticContext = this.staticOverlay.getContext('2d');
        if (!outputContext || !staticContext) {
            return;
        }
        const width = this.overlay.width;
        const height = this.overlay.height;
        const selectionTheme = getPlotSelectionTheme(this.spectrogramThemeName);
        outputContext.clearRect(0, 0, width, height);
        const visible = this.visibleHistoryRange();
        if (visible.end <= visible.start && !this.activeMedia()) {
            return;
        }

        const visibleTime = this.visibleTimeRange();
        const xForTime = (seconds: number) =>
            ((seconds - visibleTime.startSeconds) /
                Math.max(0.001, visibleTime.endSeconds - visibleTime.startSeconds)) *
            width;
        const xForIndex = (index: number) => xForTime(this.analysisHistory[index].timeSeconds);
        const frequencyY = (frequency: number) => {
            const min = this.renderParameters.minFrequencyHz || 0;
            const max = this.renderParameters.maxFrequencyHz || 5500;
            const scale = this.renderParameters.scale || 'linear';
            return (
                height *
                (1 -
                    (frequencyToScale(frequency, scale) - frequencyToScale(min, scale)) /
                        Math.max(1e-9, frequencyToScale(max, scale) - frequencyToScale(min, scale)))
            );
        };
        const pitchY = (pitch: number) =>
            height *
            (1 -
                (pitch - this.layerDisplayOptions.pitchFloorHz) /
                    Math.max(
                        1e-9,
                        this.layerDisplayOptions.pitchCeilingHz -
                            this.layerDisplayOptions.pitchFloorHz
                    ));

        const lastPoint = this.analysisHistory[visible.end - 1];
        const staticKey = [
            width,
            height,
            visible.start,
            visible.end,
            visibleTime.startSeconds,
            visibleTime.endSeconds,
            this.mode,
            this.activeMediaId || 'live',
            this.showPitch ? 1 : 0,
            this.showFormants ? 1 : 0,
            this.showIntensity ? 1 : 0,
            this.spectrogramThemeName,
            this.renderParameters.minFrequencyHz,
            this.renderParameters.maxFrequencyHz,
            this.renderParameters.scale,
            JSON.stringify(this.layerDisplayOptions),
        ].join(':');
        const staticChanged =
            staticKey !== this.staticOverlayKey ||
            this.staticOverlayHistory !== this.analysisHistory ||
            this.staticOverlayLastPoint !== lastPoint;

        if (staticChanged) {
            staticContext.clearRect(0, 0, width, height);
            if (this.showFormants) {
                const colors = ['#ff4f72', '#ff755e', '#ff9e61', '#ffc86b', '#ffe39a', '#fff0c7'];
                const display = this.formantDisplay(visible);
                void this.fillVisibleFormants(visible.start, visible.end, display.minimumIntensity);
                for (let formantIndex = 0; formantIndex < display.count; formantIndex += 1) {
                    staticContext.fillStyle = colors[formantIndex % colors.length];
                    for (let index = visible.start; index < visible.end; index += 1) {
                        const formant = visibleFormant(
                            this.analysisHistory[index],
                            formantIndex,
                            display
                        );
                        if (formant === null) continue;
                        staticContext.beginPath();
                        staticContext.arc(
                            xForIndex(index),
                            frequencyY(formant),
                            this.layerDisplayOptions.formantDotSize,
                            0,
                            Math.PI * 2
                        );
                        staticContext.fill();
                    }
                }
            }

            if (this.showPitch) {
                this.strokeSeries(
                    staticContext,
                    visible.start,
                    visible.end,
                    xForIndex,
                    (point) => point.pitchHz,
                    (pitch) =>
                        this.layerDisplayOptions.pitchFrequencyAligned
                            ? frequencyY(pitch)
                            : pitchY(pitch),
                    '#2588ff',
                    this.layerDisplayOptions.pitchLineWidth
                );
            }

            if (this.showIntensity) {
                this.strokeSeries(
                    staticContext,
                    visible.start,
                    visible.end,
                    xForIndex,
                    (point) => point.intensityDbSpl,
                    (intensity) =>
                        height *
                        (1 -
                            (intensity - this.layerDisplayOptions.intensityFloorDbSpl) /
                                (this.layerDisplayOptions.intensityCeilingDbSpl -
                                    this.layerDisplayOptions.intensityFloorDbSpl)),
                    '#f4df22',
                    this.layerDisplayOptions.intensityLineWidth
                );
            }
            this.staticOverlayKey = staticKey;
            this.staticOverlayHistory = this.analysisHistory;
            this.staticOverlayLastPoint = lastPoint;
            // While paused, a view or layer change has no playback tick to refresh the UI.
            if (!this.isRecordingMicrophone && !this.playbackIsPlaying) this.refreshReadouts();
        }

        outputContext.drawImage(this.staticOverlay, 0, 0);

        if (this.selection !== null) {
            const rawSelectionLeft = xForTime(this.selection.startSeconds);
            const rawSelectionRight = xForTime(this.selection.endSeconds);
            const selectionLeft = clamp(rawSelectionLeft, 0, width);
            const selectionRight = clamp(rawSelectionRight, 0, width);
            if (rawSelectionRight >= 0 && rawSelectionLeft <= width) {
                outputContext.save();
                outputContext.fillStyle = selectionTheme.fill;
                outputContext.fillRect(
                    selectionLeft,
                    0,
                    Math.max(1, selectionRight - selectionLeft),
                    height
                );
                outputContext.strokeStyle = selectionTheme.stroke;
                outputContext.lineWidth = 1;
                outputContext.setLineDash([4, 4]);
                outputContext.beginPath();
                outputContext.moveTo(selectionLeft, 0);
                outputContext.lineTo(selectionLeft, height);
                outputContext.moveTo(selectionRight, 0);
                outputContext.lineTo(selectionRight, height);
                outputContext.stroke();
                outputContext.restore();
            }
        }

        if (this.inspector !== null) {
            outputContext.save();
            const inspectorIndex = clamp(
                Math.floor(
                    visible.start + this.inspector.x * Math.max(1, visible.end - visible.start)
                ),
                visible.start,
                Math.max(visible.start, visible.end - 1)
            );
            const inspectorPitch = this.analysisHistory[inspectorIndex]?.pitchHz;
            if (this.showPitch && inspectorPitch !== null && inspectorPitch !== undefined) {
                const inspectorPitchY = this.layerDisplayOptions.pitchFrequencyAligned
                    ? frequencyY(inspectorPitch)
                    : pitchY(inspectorPitch);
                if (inspectorPitchY >= 0 && inspectorPitchY <= height) {
                    outputContext.strokeStyle = 'rgba(61, 151, 255, 0.72)';
                    outputContext.lineWidth = 0.75;
                    outputContext.setLineDash([2, 3]);
                    outputContext.beginPath();
                    outputContext.moveTo(this.inspector.x * width, this.inspector.y * height);
                    outputContext.lineTo(this.inspector.x * width, inspectorPitchY);
                    outputContext.stroke();
                }
            }
            outputContext.strokeStyle = 'rgba(255, 77, 98, 0.9)';
            outputContext.lineWidth = 1;
            outputContext.setLineDash([5, 5]);
            outputContext.beginPath();
            outputContext.moveTo(this.inspector.x * width, 0);
            outputContext.lineTo(this.inspector.x * width, height);
            outputContext.moveTo(0, this.inspector.y * height);
            outputContext.lineTo(width, this.inspector.y * height);
            outputContext.stroke();
            outputContext.restore();
        }
    }

    private strokeSeries(
        ctx: CanvasRenderingContext2D,
        start: number,
        end: number,
        xForIndex: (index: number) => number,
        valueForPoint: (point: AnalysisPoint) => number | null,
        yForValue: (value: number) => number,
        color: string,
        lineWidth: number
    ) {
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = lineWidth;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.shadowColor = color;
        ctx.shadowBlur = 4;
        let drawing = false;
        ctx.beginPath();
        for (let index = start; index < end; index += 1) {
            const value = valueForPoint(this.analysisHistory[index]);
            if (value === null) {
                drawing = false;
                continue;
            }
            const x = xForIndex(index);
            const y = yForValue(value);
            if (y < 0 || y > ctx.canvas.height) {
                drawing = false;
                continue;
            }
            if (drawing) {
                ctx.lineTo(x, y);
            } else {
                ctx.moveTo(x, y);
                drawing = true;
            }
        }
        ctx.stroke();
        ctx.restore();
    }
}

function encodeWav(samples: Float32Array, sampleRate: number) {
    const bytesPerSample = 2;
    const buffer = new ArrayBuffer(44 + samples.length * bytesPerSample);
    const view = new DataView(buffer);
    const writeText = (offset: number, value: string) => {
        for (let index = 0; index < value.length; index += 1) {
            view.setUint8(offset + index, value.charCodeAt(index));
        }
    };
    writeText(0, 'RIFF');
    view.setUint32(4, 36 + samples.length * bytesPerSample, true);
    writeText(8, 'WAVE');
    writeText(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * bytesPerSample, true);
    view.setUint16(32, bytesPerSample, true);
    view.setUint16(34, bytesPerSample * 8, true);
    writeText(36, 'data');
    view.setUint32(40, samples.length * bytesPerSample, true);
    for (let index = 0; index < samples.length; index += 1) {
        const sample = clamp(samples[index], -1, 1);
        view.setInt16(
            44 + index * bytesPerSample,
            sample < 0 ? sample * 32768 : sample * 32767,
            true
        );
    }
    return new Blob([buffer], { type: 'audio/wav' });
}

const appContainer = document.querySelector('#app');
if (appContainer === null) {
    throw new Error('Missing Spectro Pro application container');
}

let engine: SpectroEngine | null = null;
const ui = initialiseControlsUi(appContainer, {
    onReadLevels: () => engine?.readLiveLevels() ?? null,
    onReadSpectrum: (settings) => engine?.readSpectrum(settings) ?? Promise.resolve(null),
    onStartMicrophone: (deviceId) => engine?.startMicrophone(deviceId),
    onStartFile: (file) => engine?.startFile(file),
    onStop: () => engine?.stop(),
    onClear: () => engine?.clear(),
    onExport: () => engine?.exportImage(),
    onCopySelection: () => engine?.copySelection(),
    onCutSelection: () => engine?.cutSelection(),
    onPasteAtPlayhead: () => engine?.pasteAtPlayhead(),
    onModeChange: (mode) => engine?.setMode(mode),
    onSpectrogramAnalysisChange: (settings) => engine?.setSpectrogramAnalysis(settings),
    onPitchAlgorithmChange: (algorithm) => engine?.setPitchAlgorithm(algorithm),
    onAnalysisChange: (parameters) => engine?.updateAnalysis(parameters),
    onLayerDisplayChange: (parameters) => engine?.updateLayerDisplay(parameters),
    onDisplayChange: (parameters) => engine?.updateDisplay(parameters),
    onPerformanceChange: (settings) => engine?.updatePerformance(settings),
    onOverlayChange: (pitch, formants, intensity) =>
        engine?.setOverlays(pitch, formants, intensity),
    onPlotVisibilityChange: (waveform, spectrogram) =>
        engine?.setPlotVisibility(waveform, spectrogram),
    onPlotThemeChange: (spectrogramThemeName, waveformThemeName) =>
        engine?.setPlotThemes(spectrogramThemeName, waveformThemeName),
    onWaveformDisplayChange: (parameters) => engine?.updateWaveformDisplay(parameters),
    onFitWaveformView: () => engine?.fitWaveformView() ?? 0,
    onInspect: (x, y) => engine?.inspect(x, y),
    onSelectRange: (xStart, xEnd) => engine?.selectRange(xStart, xEnd),
    onNavigate: (amount) => engine?.navigate(amount),
    onSelectMedia: (id) => engine?.selectMedia(id),
    onToggleMediaPlayback: () => engine?.toggleMediaPlayback(),
    onStartMediaAudition: (playbackRate, direction) =>
        engine?.startMediaAudition(playbackRate, direction),
    onPauseMediaPlayback: () => engine?.pauseMediaPlayback(),
    onPlayMediaAt: (xRatio) => engine?.playMediaAt(xRatio),
    onFitSelection: () => engine?.fitSelection(),
    onReturnView: () => engine?.returnToPreviousView(),
    onRestoreView: () => engine?.restoreView(),
    onSeekMedia: (seconds) => engine?.seekMedia(seconds),
    onRenameMedia: (id, name) => engine?.renameMedia(id, name),
    onSaveMedia: (id) => engine?.saveMedia(id),
    onRemoveMedia: (id) => engine?.removeMedia(id),
    onReorderMedia: (id, targetId) => engine?.reorderMedia(id, targetId),
    onClearPlaylist: () => engine?.clearPlaylist(),
});
engine = new SpectroEngine(ui);
