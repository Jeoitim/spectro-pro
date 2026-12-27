precision highp float;

uniform sampler2D uSpectrogramSampler;
uniform sampler2D uScaleSampler;
uniform sampler2D uGradientSampler;
uniform vec3 uFrameLayout;
uniform float uSpectrogramOffset;
uniform float uSpectrogramLength;
uniform float uSpectrogramDataStart;
uniform float uSpectrogramDataEnd;
uniform vec2 uScaleRange;
uniform sampler2D uPeaks;
// Display gain (dB), dynamic range (dB), pre-emphasis (dB/oct), compression.
uniform vec4 uDisplay;
// Visible peak amplitude and highest FFT frequency (Hz).
uniform vec2 uReference;
uniform float uZoom;
uniform float uTimeOffset;
varying vec2 vVertexTexCoord;

vec2 frameValue(float frame, float frequency) {
    float columns = uFrameLayout.x;
    float rows = ceil(uFrameLayout.y / columns);
    float halfBin = 0.5 / uFrameLayout.z;
    float x = (mod(frame, columns) + clamp(frequency, halfBin, 1.0 - halfBin)) / columns;
    float y = (floor(frame / columns) + 0.5) / rows;
    float peakX = (mod(frame, columns) + 0.5) / columns;
    return vec2(texture2D(uSpectrogramSampler, vec2(x, y)).r,
                texture2D(uPeaks, vec2(peakX, y)).r);
}

void main() {
    float sampleX = texture2D(
        uScaleSampler,
        vec2(
            0.0,
            uScaleRange.y - uScaleRange.y * vVertexTexCoord.y + uScaleRange.x * vVertexTexCoord.y
        )
    ).r;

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
    if (uFrameLayout.x > 1.0) {
        float frame = clamp(sampleY * uFrameLayout.y - 0.5, 0.0, uFrameLayout.y - 1.0);
        sampleAndPeak = mix(frameValue(floor(frame), sampleX), frameValue(ceil(frame), sampleX), fract(frame));
    } else {
        sampleAndPeak = vec2(texture2D(uSpectrogramSampler, vec2(sampleX, sampleY)).r,
                             texture2D(uPeaks, vec2(0.5, sampleY)).r);
    }

    float intensity = 0.0;
    if (sampleAndPeak.x > 0.0 && sampleAndPeak.y > 0.0 && uReference.x > 0.0) {
        // Interpolate between the visible reference and each frame's peak in dB.
        float referenceDb = mix(log2(uReference.x), log2(sampleAndPeak.y), uDisplay.w);
        float relativeDb = 6.020599913 * (log2(sampleAndPeak.x) - referenceDb);
        float emphasisDb = uDisplay.z * log2(max(hz / 1000.0, 1.0e-20));
        intensity = clamp(1.0 + (relativeDb + emphasisDb + uDisplay.x) / uDisplay.y, 0.0, 1.0);
    }

    // Prevent wrapping issues when the spectrogram is smaller than the screen
    if (
        globalSampleY < uSpectrogramDataStart || globalSampleY > uSpectrogramDataEnd
    ) {
        intensity = 0.0;
    }

    vec3 color = texture2D(uGradientSampler, vec2(0.0, intensity)).rgb;
    gl_FragColor = vec4(color.r, color.g, color.b, 1.0);
}
