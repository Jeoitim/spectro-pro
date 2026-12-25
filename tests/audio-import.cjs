const assert = require('node:assert/strict');
const { readPcmWave, decodeFile, readAlac } = require('../.test-dist/src/audio-import');
const { analysisLimitSeconds } = require('../.test-dist/src/offline-limit');
const { spawnSync } = require('node:child_process');

function chunk(id, value) {
    const result = Buffer.alloc(8 + value.length + (value.length % 2));
    result.write(id);
    result.writeUInt32LE(value.length, 4);
    value.copy(result, 8);
    return result;
}

function wave(bits, valid = bits, channels = 2) {
    const extensible = valid !== bits;
    const fmt = Buffer.alloc(extensible ? 40 : 16);
    const bytes = bits / 8;
    fmt.writeUInt16LE(extensible ? 0xfffe : 1);
    fmt.writeUInt16LE(channels, 2);
    fmt.writeUInt32LE(48000, 4);
    fmt.writeUInt32LE(48000 * channels * bytes, 8);
    fmt.writeUInt16LE(channels * bytes, 12);
    fmt.writeUInt16LE(bits, 14);
    if (extensible) {
        fmt.writeUInt16LE(22, 16);
        fmt.writeUInt16LE(valid, 18);
        Buffer.from('0100000000001000800000aa00389b71', 'hex').copy(fmt, 24);
    }
    const values = [-1, 0.5, 0, -0.5, 0.75, 0.25];
    const data = Buffer.alloc(bytes * values.length);
    values.forEach((v, i) => data.writeIntLE(v * 2 ** (bits - 1), i * bytes, bytes));
    return chunk(
        'RIFF',
        Buffer.concat([
            Buffer.from('WAVE'),
            chunk('JUNK', Buffer.from([1])),
            chunk('fmt ', fmt),
            chunk('data', data),
        ])
    );
}

(async () => {
    for (const [bits, valid] of [
        [16, 16],
        [24, 24],
        [32, 24],
        [32, 32],
    ]) {
        const audio = await readPcmWave(new Blob([wave(bits, valid)]));
        assert.equal(audio.sampleRate, 48000);
        assert.deepEqual([...audio.samples], [-0.25, -0.25, 0.5]);
    }
    const lowBits = wave(24, 24, 1);
    lowBits.writeIntLE(-1, lowBits.length - 3, 3);
    assert.equal((await readPcmWave(new Blob([lowBits]))).samples[5], -(2 ** -23));
    assert.equal(await readPcmWave(new Blob([lowBits.subarray(0, -1)])), null);
    let closed = false;
    await assert.rejects(
        decodeFile(new File(['bad'], 'broken.m4a'), () => ({
            decodeAudioData: async () => {
                throw new Error('decode failed');
            },
            close: async () => {
                closed = true;
            },
        }))
    );
    assert.ok(closed);

    assert.equal(analysisLimitSeconds(48000, 240, 60, 512, 16384), 61);
    assert.equal(analysisLimitSeconds(48000, 1440, 360, 512, 16384), 180);
    assert.equal(analysisLimitSeconds(48000, 240, 60, 512, 4096), 40);

    // FFmpeg is optional. Compare every decoded frame across multiple WASM blocks.
    if (spawnSync('ffmpeg', ['-version']).status === 0) {
        const fs = require('node:fs');
        const os = require('node:os');
        const path = require('node:path');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spectro-alac-'));
        try {
            const file = path.join(dir, 'test.m4a');
            const raw = Buffer.alloc(300000 * 6);
            for (let i = 0; i < 300000; i++) {
                const sample = Math.round(Math.sin(i * 0.023) * 8000000);
                raw.writeIntLE(sample, i * 6, 3);
                raw.writeIntLE(sample, i * 6 + 3, 3);
            }
            const result = spawnSync(
                'ffmpeg',
                [
                    '-v',
                    'error',
                    '-f',
                    's24le',
                    '-ar',
                    '48000',
                    '-ac',
                    '2',
                    '-i',
                    'pipe:0',
                    '-c:a',
                    'alac',
                    file,
                ],
                { input: raw }
            );
            assert.equal(result.status, 0, result.stderr.toString());
            const decoded = await readAlac(new Blob([fs.readFileSync(file)]));
            assert.equal(decoded.sampleRate, 48000);
            assert.equal(decoded.samples.length, 300000);
            for (let i = 0; i < decoded.samples.length; i++) {
                assert.equal(decoded.samples[i], raw.readIntLE(i * 6, 3) / 8388608);
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
    console.log('Audio import and offline analysis limits passed.');
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
