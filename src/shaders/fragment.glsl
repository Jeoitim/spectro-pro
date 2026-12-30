precision highp float;

uniform highp sampler2D uSpectrogramSampler;
uniform sampler2D uScaleSampler;
uniform sampler2D uGradientSampler;
uniform vec3 uFrameLayout;
uniform float uSpectrogramOffset;
uniform float uSpectrogramLength;
uniform float uSpectrogramDataStart;
uniform float uSpectrogramDataEnd;
uniform vec2 uScaleRange;
uniform highp sampler2D uPeaks;
// Display gain (dB), dynamic range (dB), pre-emphasis (dB/oct), compression.
uniform vec4 uDisplay;
// Fixed full scale or visible peak amplitude and highest FFT frequency (Hz).
uniform vec2 uReference;
uniform float uZoom;
uniform float uTimeOffset;
uniform float uLiveFramesPerPixel;
varying vec2 vVertexTexCoord;

vec2 frameValue(float frame, float frequency) {
    float columns = uFrameLayout.x;
    float rows = ceil(uFrameLayout.y / columns);
    float halfBin = 0.5 / uFrameLayout.z;
    float x = (mod(frame, columns) + clamp(frequency, halfBin, 1.0 - halfBin)) / columns;
    float y = (floor(frame / columns) + 0.5) / rows;
    float peakX = (mod(frame, columns) + 0.5) / columns;
    return vec2(texture2D(uSpectrogramSampler, vec2(x, y)).r,
                uDisplay.w > 0.0 ? texture2D(uPeaks, vec2(peakX, y)).r : 1.0);
}

// Index logical frames before wrapping to avoid interpolating the oldest
// sample with the newest one. The ring may span several packed columns.
vec2 liveValue(float index, float frequency) {
    float capacity = uFrameLayout.y;
    float physical = mod(index + floor(uSpectrogramOffset * capacity + 0.5), capacity);
    return frameValue(physical, frequency);
}

vec2 sampleLive(float centre, float frequency, float last) {
    if (uLiveFramesPerPixel <= 1.0) {
        float frame = clamp(centre, 0.0, last);
        return mix(liveValue(floor(frame), frequency), liveValue(ceil(frame), frequency), fract(frame));
    }
    // Average power over the pixel footprint. Bound the work on small displays.
    float taps = min(8.0, ceil(uLiveFramesPerPixel));
    vec2 power = vec2(0.0);
    for (int i = 0; i < 8; i++) {
        if (float(i) >= taps) break;
        float dx = ((float(i) + 0.5) / taps - 0.5) * uLiveFramesPerPixel;
        float index = clamp(floor(centre + dx + 0.5), 0.0, last);
        vec2 value = liveValue(index, frequency);
        power += value * value;
    }
    return sqrt(power / taps);
}

void main() {
    float scalePosition = mix(uScaleRange.y, uScaleRange.x, vVertexTexCoord.y);
    float sampleX = texture2D(uScaleSampler, vec2(0.0, scalePosition)).r;

    float globalSampleY = clamp(
        (vVertexTexCoord.x - 1.0) / uZoom + uSpectrogramLength - uTimeOffset,
        0.0,
        1.0
    );
    float sampleY = mod(
        (globalSampleY - uSpectrogramDataStart) /
            max(0.000001, uSpectrogramDataEnd - uSpectrogramDataStart) *
            uSpectrogramLength +
            uSpectrogramOffset,
        1.0
    );

    float hz = sampleX * uReference.y;
    sampleX = (sampleX * (uFrameLayout.z - 1.0) + 0.5) / uFrameLayout.z;
    vec2 sampleAndPeak;
    if (uLiveFramesPerPixel > 0.0) {
        float lengthFrames = floor(uSpectrogramLength * uFrameLayout.y + 1.0);
        float frame = lengthFrames + ((vVertexTexCoord.x - 1.0) / uZoom - uTimeOffset) * uFrameLayout.y;
        sampleAndPeak = vec2(0.0);
        if (frame >= 0.0 && frame <= lengthFrames && lengthFrames > 0.0) {
            sampleAndPeak = sampleLive(frame - 0.5, sampleX, lengthFrames - 1.0);
        }
    } else if (uFrameLayout.x > 1.0) {
        float frame = clamp(sampleY * uFrameLayout.y - 0.5, 0.0, uFrameLayout.y - 1.0);
        sampleAndPeak = mix(frameValue(floor(frame), sampleX), frameValue(ceil(frame), sampleX), fract(frame));
    } else {
        sampleAndPeak = vec2(texture2D(uSpectrogramSampler, vec2(sampleX, sampleY)).r,
                             uDisplay.w > 0.0 ? texture2D(uPeaks, vec2(0.5, sampleY)).r : 1.0);
    }

    float intensity = 0.0;
    if (sampleAndPeak.x > 0.0 && sampleAndPeak.y > 0.0 && uReference.x > 0.0) {
        // Interpolate between the display reference and each frame's peak in dB.
        float referenceDb = mix(log2(uReference.x), log2(sampleAndPeak.y), uDisplay.w);
        float relativeDb = 6.020599913 * (log2(sampleAndPeak.x) - referenceDb);
        float emphasisDb = uDisplay.z * log2(max(hz / 1000.0, 1.0e-20));
        intensity = clamp(1.0 + (relativeDb + emphasisDb + uDisplay.x) / uDisplay.y, 0.0, 1.0);
    }

    // Prevent wrapping issues when the spectrogram is smaller than the screen
    if (
        uLiveFramesPerPixel == 0.0 &&
        (globalSampleY < uSpectrogramDataStart || globalSampleY > uSpectrogramDataEnd)
    ) {
        intensity = 0.0;
    }

    // A display range above the available FFT bandwidth contains no data.
    // Clamping the sampler would otherwise repeat the final bin.
    if (scalePosition > 1.0) intensity = 0.0;
    vec3 color = texture2D(uGradientSampler, vec2(0.0, intensity)).rgb;
    gl_FragColor = vec4(color.r, color.g, color.b, 1.0);
}
