import { assessRecording, level, QualityReport, stages } from './recording-quality';
import { t } from './i18n';

export interface CaptureInfo {
    settings: MediaTrackSettings;
    rate: number;
}

export interface Progress {
    stage: number;
    remaining: number;
    rms: number;
}

export function startQualityCheck(
    ready: (info: CaptureInfo) => void,
    progress: (value: Progress) => void,
    complete: (report: QualityReport) => void,
    error: (message: string) => void
) {
    let closed = false;
    let stream: MediaStream | undefined;
    let context: AudioContext | undefined;
    let processor: ScriptProcessorNode | undefined;
    let timeout: number;

    function stop() {
        if (closed) return;
        closed = true;
        window.clearTimeout(timeout);
        document.removeEventListener('visibilitychange', visibility);
        window.removeEventListener('pagehide', interrupted);
        if (processor) {
            processor.onaudioprocess = null;
            processor.disconnect();
        }
        stream?.getTracks().forEach((track) => {
            track.onended = null;
            track.stop();
        });
        void context?.close();
        processor = undefined;
        stream = undefined;
        context = undefined;
    }

    function interrupted() {
        if (closed) return;
        stop();
        error(t('采集中断，请保持页面可见并检查麦克风。'));
    }

    function visibility() {
        if (document.hidden) interrupted();
    }

    async function start() {
        if (!navigator.mediaDevices?.getUserMedia) {
            error(t('请使用 HTTPS 或 localhost，并检查浏览器的麦克风支持。'));
            return;
        }
        document.addEventListener('visibilitychange', visibility);
        window.addEventListener('pagehide', interrupted);
        context = new (window.AudioContext || window.webkitAudioContext)();
        await context.resume();
        if (closed) return;
        stream = await navigator.mediaDevices.getUserMedia({
            video: false,
            audio: {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
                channelCount: 1,
                sampleRate: 48000,
            },
        });
        // Permission can resolve after the dialog has already been dismissed.
        if (closed) {
            stream.getTracks().forEach((track) => track.stop());
            return;
        }

        const [track] = stream.getAudioTracks();
        track.onended = interrupted;
        const rate = context.sampleRate;
        ready({ rate, settings: track.getSettings?.() ?? {} });
        const source = context.createMediaStreamSource(stream);
        // Use the same mono Web Audio capture path as the live visualizer.
        processor = context.createScriptProcessor(2048, 1, 1);
        const samples = stages.map(({ duration }) => new Float32Array(duration * rate));
        let stage = 0;
        let offset = -3 * rate;
        let nextUpdate = 0;
        timeout = window.setTimeout(interrupted, 5000);
        processor.onaudioprocess = (event) => {
            if (closed) return;
            window.clearTimeout(timeout);
            timeout = window.setTimeout(interrupted, 5000);
            const chunk = event.inputBuffer.getChannelData(0);
            let read = 0;
            if (offset < 0) {
                read = Math.min(-offset, chunk.length);
                offset += read;
            }
            while (read < chunk.length) {
                const count = Math.min(samples[stage].length - offset, chunk.length - read);
                samples[stage].set(chunk.subarray(read, read + count), offset);
                read += count;
                offset += count;
                if (offset === samples[stage].length) {
                    offset = 0;
                    stage++;
                    nextUpdate = 0;
                    if (stage === stages.length) {
                        stop();
                        complete(assessRecording(samples, rate));
                        return;
                    }
                }
            }
            if (event.playbackTime >= nextUpdate) {
                nextUpdate = event.playbackTime + 0.08;
                progress({
                    stage: offset < 0 ? -1 : stage,
                    remaining: ((offset < 0 ? 0 : samples[stage].length) - offset) / rate,
                    rms: level(chunk).rms,
                });
            }
        };
        source.connect(processor);
        processor.connect(context.destination);
    }

    start().catch((cause) => {
        if (closed) return;
        stop();
        error(
            cause.name === 'NotAllowedError'
                ? t('未获得麦克风权限，请在浏览器中允许后重试。')
                : t('无法打开麦克风，请检查设备是否可用。')
        );
    });
    return stop;
}
