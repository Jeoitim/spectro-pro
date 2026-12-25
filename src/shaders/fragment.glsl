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
uniform float uContrast;
uniform float uSensitivity;
uniform float uZoom;
uniform float uTimeOffset;
varying vec2 vVertexTexCoord;

float frameValue(float frame, float frequency) {
    float columns = uFrameLayout.x;
    float rows = ceil(uFrameLayout.y / columns);
    float halfBin = 0.5 / uFrameLayout.z;
    float x = (mod(frame, columns) + clamp(frequency, halfBin, 1.0 - halfBin)) / columns;
    float y = (floor(frame / columns) + 0.5) / rows;
    return texture2D(uSpectrogramSampler, vec2(x, y)).r;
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

    float value;
    if (uFrameLayout.x > 1.0) {
        float frame = clamp(sampleY * uFrameLayout.y - 0.5, 0.0, uFrameLayout.y - 1.0);
        value = mix(frameValue(floor(frame), sampleX), frameValue(ceil(frame), sampleX), fract(frame));
    } else {
        value = texture2D(uSpectrogramSampler, vec2(sampleX, sampleY)).r;
    }
    float intensity = clamp(value * uSensitivity, 0.0, 1.0);
    if (uContrast > 0.0) {
        intensity = log(1.0 + intensity * uContrast) / log(1.0 + uContrast);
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
