import {
    AcousticAnalysis,
    AnalysisComputationCadence,
    AnalysisLayerSelection,
    AnalysisOptions,
    FrameSpectrum,
    PreparedFormantSignal,
    FormantFrameAnalysis,
    SpectrumOptions,
    TimedAcousticAnalysis,
} from './analysis';
import { SpectrogramOptions, SpectrogramResult } from './spectrogram';

export const ACTION_COMPUTE_SPECTROGRAM = 'spectrogram-compute';
export const ACTION_COMPUTE_SPECTROGRAM_ONLY = 'spectrogram-only-compute';
export const ACTION_FORMANT_LEVELS = 'formant-levels';
export const ACTION_FORMANT_FIT = 'formant-fit';
export const ACTION_FRAME_SPECTRUM = 'frame-spectrum';
export const ACTION_ANALYZE_OFFLINE = 'offline-analyze';
export const ACTION_ANALYZE_ACOUSTICS = 'acoustics-analyze';
export const ACTION_PREPARE_ACOUSTIC_WASM = 'acoustic-wasm-prepare';

export interface PrepareAcousticWasmRequest {
    action: typeof ACTION_PREPARE_ACOUSTIC_WASM;
    payload: {
        module: WebAssembly.Module;
        responsePort?: MessagePort;
    };
}

interface MessageBase<T, U, V> {
    request: {
        action: T;
        payload: U;
    };
    response: {
        payload?: V;
        error?: Error;
    };
}

export type ComputeSpectrogramMessage = MessageBase<
    typeof ACTION_COMPUTE_SPECTROGRAM,
    {
        samplesBuffer: ArrayBufferLike;
        samplesStart: number;
        samplesLength: number;
        options: SpectrogramOptions;
        analysisOptions: AnalysisOptions;
        analysisLayers: AnalysisLayerSelection;
        analysisCadence: AnalysisComputationCadence;
    },
    {
        spectrogramWindowCount: number;
        spectrogramOptions: Required<SpectrogramOptions>;
        spectrogramBuffer: ArrayBufferLike;
        inputBuffer: ArrayBufferLike;
        analyses: AcousticAnalysis[];
        pulseTimes: number[];
    }
>;

export type AnalyzeOfflineMessage = MessageBase<
    typeof ACTION_ANALYZE_OFFLINE,
    {
        samplesBuffer: ArrayBufferLike;
        samplesStart: number;
        samplesLength: number;
        sampleOffset: number;
        options: SpectrogramOptions;
        analysisOptions: AnalysisOptions;
    },
    {
        spectrogramWindowCount: number;
        spectrogramOptions: Required<SpectrogramOptions>;
        spectrogramBuffer: ArrayBufferLike;
        inputBuffer: ArrayBufferLike;
        analyses: TimedAcousticAnalysis[];
        pulseTimes: number[];
    }
>;

export type ComputeSpectrogramOnlyMessage = MessageBase<
    typeof ACTION_COMPUTE_SPECTROGRAM_ONLY,
    {
        samplesBuffer: ArrayBufferLike;
        samplesStart: number;
        samplesLength: number;
        options: SpectrogramOptions;
    },
    {
        spectrogramWindowCount: number;
        spectrogramOptions: Required<SpectrogramOptions>;
        spectrogramBuffer: ArrayBufferLike;
    }
>;

export type AnalyzeAcousticsMessage = MessageBase<
    typeof ACTION_ANALYZE_ACOUSTICS,
    {
        samplesBuffer: ArrayBufferLike;
        sampleRate: number;
        centreSamples: number[];
        analysisOptions: AnalysisOptions;
        includeFormants: boolean;
        analysisLayers?: AnalysisLayerSelection;
    },
    {
        inputBuffer: ArrayBufferLike;
        analyses: AcousticAnalysis[];
        pulseTimes: number[];
    }
>;

export type FrameSpectrumMessage = MessageBase<
    typeof ACTION_FRAME_SPECTRUM,
    { samples: Float32Array; sampleRate: number; settings: SpectrumOptions },
    { spectrum: FrameSpectrum | null }
>;

export type FormantLevelsMessage = MessageBase<
    typeof ACTION_FORMANT_LEVELS,
    { samples: Float32Array; sampleRate: number; times: number[]; options: AnalysisOptions },
    { prepared: PreparedFormantSignal; levels: Float64Array }
>;

export type FormantFitMessage = MessageBase<
    typeof ACTION_FORMANT_FIT,
    { prepared: PreparedFormantSignal; times: number[]; options: AnalysisOptions },
    { frames: FormantFrameAnalysis[] }
>;

export type Message =
    | FormantLevelsMessage
    | FormantFitMessage
    | FrameSpectrumMessage
    | ComputeSpectrogramMessage
    | ComputeSpectrogramOnlyMessage
    | AnalyzeOfflineMessage
    | AnalyzeAcousticsMessage;
