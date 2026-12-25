import { closeTrack, decodeTrack, openTrack } from '@mgz-dev/alac';

interface MonoAudio {
    samples: Float32Array;
    sampleRate: number;
}

// Convert a block directly into the destination, without allocating a full
// multichannel AudioBuffer. WAVE extensible valid bits are left-aligned.
function mixPcm(data: DataView, channels: number, bytes: number, out: Float32Array, first: number) {
    const scale = 1 / (channels * 2 ** (bytes * 8 - 1));
    let offset = 0;
    for (let frame = first; offset < data.byteLength; frame++) {
        let sum = 0;
        for (let channel = 0; channel < channels; channel++, offset += bytes) {
            if (bytes === 3) {
                sum += data.getUint16(offset, true) + data.getInt8(offset + 2) * 65536;
            } else {
                sum += bytes === 2 ? data.getInt16(offset, true) : data.getInt32(offset, true);
            }
        }
        out[frame] = sum * scale;
    }
}

async function read(file: Blob, offset: number, count: number) {
    return new DataView(await file.slice(offset, offset + count).arrayBuffer());
}

const pcmGuid = [1, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113];

export async function readPcmWave(file: Blob): Promise<MonoAudio | null> {
    if (file.size < 44) return null;
    const header = await read(file, 0, 12);
    if (header.getUint32(0) !== 0x52494646 || header.getUint32(8) !== 0x57415645) return null;
    let channels = 0;
    let sampleRate = 0;
    let frameBytes = 0;
    for (let pos = 12; pos + 8 <= file.size; ) {
        const chunk = await read(file, pos, 8);
        const id = chunk.getUint32(0);
        const size = chunk.getUint32(4, true);
        pos += 8;
        if (size > file.size - pos) return null;
        if (id === 0x666d7420) {
            // fmt
            if (size < 16) return null;
            const fmt = await read(file, pos, Math.min(size, 40));
            const tag = fmt.getUint16(0, true);
            if (tag === 0xfffe) {
                if (
                    size < 40 ||
                    fmt.getUint16(16, true) < 22 ||
                    !pcmGuid.every((byte, i) => fmt.getUint8(24 + i) === byte)
                )
                    return null;
            } else if (tag !== 1) return null;
            channels = fmt.getUint16(2, true);
            sampleRate = fmt.getUint32(4, true);
            frameBytes = fmt.getUint16(12, true);
            const bits = fmt.getUint16(14, true);
            if (
                !channels ||
                channels > 32 ||
                sampleRate < 8000 ||
                sampleRate > 96000 ||
                ![16, 24, 32].includes(bits) ||
                frameBytes !== channels * (bits / 8)
            )
                return null;
        } else if (id === 0x64617461 && frameBytes) {
            // data
            if (!size || size % frameBytes) return null;
            const samples = new Float32Array(size / frameBytes);
            const block = Math.floor((4 * 1024 * 1024) / frameBytes) * frameBytes;
            for (let i = 0; i < size; i += block) {
                const data = await read(file, pos + i, Math.min(block, size - i));
                mixPcm(data, channels, frameBytes / channels, samples, i / frameBytes);
            }
            return { samples, sampleRate };
        }
        pos += size + (size & 1);
    }
    return null;
}

export async function readAlac(file: Blob): Promise<MonoAudio | null> {
    const track = openTrack(new Uint8Array(await file.arrayBuffer()));
    if (!track) return null;
    try {
        const { channels, sampleRate, bits, samples: frames, bytesPerSample } = track;
        if (
            ![16, 24].includes(bits) ||
            ![1, 2].includes(channels) ||
            !frames ||
            sampleRate < 8000 ||
            sampleRate > 96000 ||
            bytesPerSample !== (channels * bits) / 8
        ) {
            return null;
        }
        const samples = new Float32Array(frames);
        const block = 262144;
        for (let i = 0; i < frames; i += block) {
            const count = Math.min(block, frames - i);
            const pcm = decodeTrack(track, i, count);
            if (pcm.byteLength !== count * bytesPerSample) return null;
            mixPcm(
                new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength),
                channels,
                bits / 8,
                samples,
                i
            );
            if (i + count < frames) await new Promise((resolve) => setTimeout(resolve, 0));
        }
        return { samples, sampleRate };
    } finally {
        closeTrack(track);
    }
}

export async function decodeFile(
    file: File,
    createContext: () => AudioContext
): Promise<MonoAudio> {
    const wave = await readPcmWave(file);
    if (wave) return wave;
    const input = await file.arrayBuffer();
    const isMp4 = input.byteLength >= 12 && new DataView(input).getUint32(4) === 0x66747970;
    const context = createContext();
    let audio: AudioBuffer;
    try {
        audio = await context.decodeAudioData(input);
    } catch (error) {
        // decodeAudioData detaches its input. Only re-read MP4 on failure.
        if (isMp4 || /\.(m4a|mp4)$/i.test(file.name)) {
            const lossless = await readAlac(file);
            if (lossless) return lossless;
        }
        throw error;
    } finally {
        await context.close();
    }
    const samples = new Float32Array(audio.length);
    for (let channel = 0; channel < audio.numberOfChannels; channel++) {
        const data = audio.getChannelData(channel);
        for (let i = 0; i < samples.length; i++) samples[i] += data[i] / audio.numberOfChannels;
    }
    return { samples, sampleRate: audio.sampleRate };
}
