const assert = require('node:assert/strict');
const { setImmediate: flush } = require('node:timers/promises');
const {
    listMicrophones,
    openMicrophone,
    watchMicrophone,
} = require('../.test-dist/src/microphone.js');

const media = new EventTarget();
Object.defineProperty(globalThis, 'navigator', { value: { mediaDevices: media } });
const usb = { kind: 'audioinput', deviceId: 'usb', groupId: 'external' };
const builtIn = { kind: 'audioinput', deviceId: 'built-in' };
const speaker = { kind: 'audiooutput', deviceId: 'out' };
const track = new EventTarget();
track.getSettings = () => usb;
const change = (...devices) => {
    media.enumerateDevices = async () => devices;
    media.dispatchEvent(new Event('devicechange'));
};

async function test() {
    media.getUserMedia = async (constraints) => constraints;
    const defaults = await openMicrophone('');
    assert.equal(defaults.audio.deviceId, undefined);
    const selected = await openMicrophone('usb');
    assert.deepEqual(selected.audio, {
        deviceId: { exact: 'usb' },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
    });
    change(usb, speaker);
    assert.deepEqual(await listMicrophones(), [usb]);

    let disconnected = 0;
    const stop = watchMicrophone(track, () => { disconnected += 1; });
    change(usb, builtIn);
    await flush();
    change({ kind: 'audioinput', deviceId: '' });
    await flush();
    assert.equal(disconnected, 0, 'An unrelated or anonymous device should not stop recording');
    change(builtIn);
    await flush();
    assert.equal(disconnected, 1, 'The active device was removed');
    change();
    stop();
    track.dispatchEvent(new Event('ended'));
    await flush();
    assert.equal(disconnected, 1, 'Ignore late events after cleanup');

    const unwatch = watchMicrophone(track, () => { disconnected += 1; });
    track.dispatchEvent(new Event('ended'));
    unwatch();
    assert.equal(disconnected, 2, 'Track ended without a devicechange event');
    console.log('Microphone selection and disconnection checks passed.');
}

test().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
