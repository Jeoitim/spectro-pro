export function microphoneError(error: unknown): string {
    switch (error instanceof Error ? error.name : '') {
        case 'NotAllowedError':
        case 'SecurityError':
            return '请在浏览器中允许本站使用麦克风';
        case 'NotFoundError':
        case 'OverconstrainedError':
            return '找不到麦克风，请连接设备或重新选择';
        case 'NotReadableError':
            return '无法读取麦克风，请检查设备是否被占用';
        default:
            return '无法打开麦克风';
    }
}

export function openMicrophone(deviceId: string, format: MediaTrackConstraints = {}) {
    return navigator.mediaDevices.getUserMedia({
        audio: {
            ...format,
            ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
        },
        video: false,
    });
}

export async function listMicrophones() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((device) => device.kind === 'audioinput');
}

// Some browsers report a device change before (or instead of) ending the track.
export function watchMicrophone(track: MediaStreamTrack, disconnect: () => void) {
    const { deviceId, groupId } = track.getSettings();
    let revision = 0;
    const checkDevice = async () => {
        if (!deviceId) return;
        const request = ++revision;
        // Enumeration can be unavailable. The track's ended event still works.
        const inputs = await listMicrophones().catch(() => null);
        if (!inputs || request !== revision) return;
        if (inputs.length && !inputs.some((input) => input.deviceId)) return;
        const current = inputs.find((input) => input.deviceId === deviceId);
        if (!current || (groupId && current.groupId && current.groupId !== groupId)) {
            disconnect();
        }
    };
    track.addEventListener('ended', disconnect);
    navigator.mediaDevices.addEventListener('devicechange', checkDevice);
    return () => {
        revision += 1;
        track.removeEventListener('ended', disconnect);
        navigator.mediaDevices.removeEventListener('devicechange', checkDevice);
    };
}
