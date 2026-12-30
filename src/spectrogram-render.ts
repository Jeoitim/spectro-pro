import { colorRamp, Gradient, HEATED_METAL_GRADIENT } from './color-util';
import { Circular2DBuffer, frequencyToScale, lerp, scaleToFrequency } from './math-util';
import { liveViewport } from './live-spectrogram';
import FragmentShader from './shaders/fragment.glsl';
import VertexShader from './shaders/vertex.glsl';
import { Scale } from './spectrogram';
import {
    DEFAULT_SPECTROGRAM_DISPLAY,
    SpectrogramDisplay,
    SpectrogramPeaks,
    recordingPeak,
} from './spectrogram-display';

export interface RenderParameters extends SpectrogramDisplay {
    // Negative for offline data. Live counts continue beyond one ring revolution.
    liveFrameCount: number;
    fullScale: number;
    zoom: number;
    timeOffset: number;
    minFrequencyHz: number;
    maxFrequencyHz: number;
    sampleRate: number;
    windowSize: number;
    spectrogramDataStart: number;
    spectrogramDataEnd: number;
    scale: Scale;
    gradient: Gradient;
}

function merge<T>(
    newValue: T | undefined | null,
    oldValue: T | undefined | null,
    defaultValue: T
): T {
    if (newValue !== undefined && newValue !== null) {
        return newValue;
    }
    if (oldValue !== undefined && oldValue !== null) {
        return oldValue;
    }
    return defaultValue;
}

function stepTowards(x: number, y: number, amount: number): number {
    if (Math.abs(x - y) < 1e-9) {
        return y;
    }
    return lerp(x, y, amount);
}

export class SpectrogramGPURenderer {
    private readonly canvas: HTMLCanvasElement;

    private readonly ctx: WebGLRenderingContext;

    private readonly vertexBuffer: WebGLBuffer;

    private readonly indexBuffer: WebGLBuffer;

    private spectrogramTexture: WebGLTexture;

    private scaleTexture: WebGLTexture | null = null;

    private gradientTexture: WebGLTexture | null = null;

    public readonly maxTextureSize: number;

    private framesPerRow = 1;

    private spectrogramWidth: number;

    private spectrogramHeight: number;

    private spectrogramLength: number = 0;

    private spectrogramOffset: number = 0;

    private lastSpectrogramStart: number | null = null;

    private lastSpectrogramLength: number = 0;

    private parameters: RenderParameters | null = null;

    private scaleRange: [number, number] = [0, 0];

    private currentScaleRange: [number, number] = [0, 0];

    private recordingBins: Float32Array | null = null;

    private framePeaks: SpectrogramPeaks | null = null;

    private readonly peakTexture: WebGLTexture;

    private buffer?: Circular2DBuffer<Float32Array>;

    private currentZoom: number = 4;

    private currentTimeOffset: number = 0;

    private resizeHandlerLastRealWidth: number = 0;

    private resizeHandlerZoomOverride: number = 1;

    private dirty = true;

    private readonly program: {
        program: WebGLProgram;
        positionAttribute: number;
        texCoordAttribute: number;
        spectrogramSamplerUniform: WebGLUniformLocation;
        scaleSamplerUniform: WebGLUniformLocation;
        gradientSamplerUniform: WebGLUniformLocation;
        spectrogramOffsetUniform: WebGLUniformLocation;
        frameLayoutUniform: WebGLUniformLocation;
        spectrogramLengthUniform: WebGLUniformLocation;
        spectrogramDataStartUniform: WebGLUniformLocation;
        spectrogramDataEndUniform: WebGLUniformLocation;
        scaleRangeUniform: WebGLUniformLocation;
        peaksUniform: WebGLUniformLocation;
        displayUniform: WebGLUniformLocation;
        referenceUniform: WebGLUniformLocation;
        liveFramesPerPixelUniform: WebGLUniformLocation;
        zoomUniform: WebGLUniformLocation;
        timeOffsetUniform: WebGLUniformLocation;
    };

    constructor(canvas: HTMLCanvasElement, spectrogramWidth: number, spectrogramHeight: number) {
        this.canvas = canvas;
        const ctx = this.canvas.getContext('webgl');

        if (ctx === null) {
            throw new Error('Unable to create WebGL context');
        }
        this.ctx = ctx;
        this.maxTextureSize = ctx.getParameter(ctx.MAX_TEXTURE_SIZE);

        if (this.ctx.getExtension('OES_texture_float') === null) {
            throw new Error('OES_texture_float extension is not supported');
        }

        if (this.ctx.getExtension('OES_texture_float_linear') === null) {
            throw new Error('OES_texture_float_linear extension is not supported');
        }

        const program = this.loadProgram(VertexShader.sourceCode, FragmentShader.sourceCode);
        this.program = {
            program,
            positionAttribute: this.ctx.getAttribLocation(program, 'aVertexPos'),
            texCoordAttribute: this.ctx.getAttribLocation(program, 'aVertexTexCoord'),
            spectrogramSamplerUniform: this.getUniformLocation(
                program,
                FragmentShader.uniforms.uSpectrogramSampler.variableName
            ),
            scaleSamplerUniform: this.getUniformLocation(
                program,
                FragmentShader.uniforms.uScaleSampler.variableName
            ),
            gradientSamplerUniform: this.getUniformLocation(
                program,
                FragmentShader.uniforms.uGradientSampler.variableName
            ),
            spectrogramOffsetUniform: this.getUniformLocation(
                program,
                FragmentShader.uniforms.uSpectrogramOffset.variableName
            ),
            frameLayoutUniform: this.getUniformLocation(
                program,
                FragmentShader.uniforms.uFrameLayout.variableName
            ),
            spectrogramLengthUniform: this.getUniformLocation(
                program,
                FragmentShader.uniforms.uSpectrogramLength.variableName
            ),
            spectrogramDataStartUniform: this.getUniformLocation(
                program,
                FragmentShader.uniforms.uSpectrogramDataStart.variableName
            ),
            spectrogramDataEndUniform: this.getUniformLocation(
                program,
                FragmentShader.uniforms.uSpectrogramDataEnd.variableName
            ),
            scaleRangeUniform: this.getUniformLocation(
                program,
                FragmentShader.uniforms.uScaleRange.variableName
            ),
            peaksUniform: this.getUniformLocation(
                program,
                FragmentShader.uniforms.uPeaks.variableName
            ),
            displayUniform: this.getUniformLocation(
                program,
                FragmentShader.uniforms.uDisplay.variableName
            ),
            liveFramesPerPixelUniform: this.getUniformLocation(
                program,
                FragmentShader.uniforms.uLiveFramesPerPixel.variableName
            ),
            referenceUniform: this.getUniformLocation(
                program,
                FragmentShader.uniforms.uReference.variableName
            ),
            zoomUniform: this.getUniformLocation(
                program,
                FragmentShader.uniforms.uZoom.variableName
            ),
            timeOffsetUniform: this.getUniformLocation(
                program,
                FragmentShader.uniforms.uTimeOffset.variableName
            ),
        };

        const [vertexBuffer, indexBuffer] = this.createFullscreenQuad();
        this.vertexBuffer = vertexBuffer;
        this.indexBuffer = indexBuffer;

        this.ctx.pixelStorei(this.ctx.UNPACK_ALIGNMENT, 1);

        this.spectrogramWidth = spectrogramWidth;
        this.spectrogramHeight = spectrogramHeight;
        // Store the spectrogram in the reverse orientation for faster updates
        this.spectrogramTexture = this.createSpectrogramTexture(
            spectrogramHeight,
            spectrogramWidth
        );

        this.peakTexture = this.createSpectrogramTexture(1, 1);
        this.updateParameters({});
    }

    render(force: boolean = false) {
        if (!force && !this.dirty) {
            return false;
        }
        this.ctx.clearColor(0.0, 0.0, 0.0, 1.0);
        this.ctx.clear(this.ctx.COLOR_BUFFER_BIT);

        this.ctx.bindBuffer(this.ctx.ARRAY_BUFFER, this.vertexBuffer);
        this.ctx.bindBuffer(this.ctx.ELEMENT_ARRAY_BUFFER, this.indexBuffer);

        this.ctx.vertexAttribPointer(
            this.program.positionAttribute,
            2,
            this.ctx.FLOAT,
            false,
            16,
            0
        );
        this.ctx.enableVertexAttribArray(this.program.positionAttribute);
        this.ctx.vertexAttribPointer(
            this.program.texCoordAttribute,
            2,
            this.ctx.FLOAT,
            false,
            16,
            8
        );
        this.ctx.enableVertexAttribArray(this.program.texCoordAttribute);

        this.ctx.useProgram(this.program.program);
        this.ctx.uniform1f(this.program.spectrogramOffsetUniform, this.spectrogramOffset);
        this.ctx.uniform1f(this.program.spectrogramLengthUniform, this.spectrogramLength);
        this.ctx.uniform3f(
            this.program.frameLayoutUniform,
            this.framesPerRow,
            this.spectrogramWidth,
            this.spectrogramHeight
        );
        this.ctx.uniform1f(
            this.program.spectrogramDataStartUniform,
            this.parameters!.spectrogramDataStart
        );
        this.ctx.uniform1f(
            this.program.spectrogramDataEndUniform,
            this.parameters!.spectrogramDataEnd
        );

        // Smoothing factor to make render parameter changes gradually interpolate to their new
        // value
        const LERP_AMOUNT = 0.5;
        this.currentScaleRange = [
            stepTowards(this.currentScaleRange[0], this.scaleRange[0], LERP_AMOUNT),
            stepTowards(this.currentScaleRange[1], this.scaleRange[1], LERP_AMOUNT),
        ];
        this.currentZoom = stepTowards(this.currentZoom, this.parameters!.zoom, LERP_AMOUNT);
        this.currentTimeOffset = stepTowards(
            this.currentTimeOffset,
            this.parameters!.timeOffset,
            LERP_AMOUNT
        );
        this.ctx.uniform2fv(this.program.scaleRangeUniform, this.currentScaleRange);
        this.updateDisplayUniforms();
        this.ctx.uniform1f(
            this.program.zoomUniform,
            this.resizeHandlerZoomOverride * this.currentZoom
        );
        const count = this.parameters!.liveFrameCount;
        const view =
            count < 0
                ? null
                : liveViewport(
                      count,
                      this.spectrogramWidth,
                      this.canvas.width,
                      this.resizeHandlerZoomOverride * this.currentZoom,
                      this.currentTimeOffset
                  );
        this.ctx.uniform1f(this.program.liveFramesPerPixelUniform, view?.framesPerPixel ?? 0);
        this.ctx.uniform1f(this.program.timeOffsetUniform, view?.offset ?? this.currentTimeOffset);

        this.ctx.activeTexture(this.ctx.TEXTURE0);
        this.ctx.bindTexture(this.ctx.TEXTURE_2D, this.spectrogramTexture);
        this.ctx.uniform1i(this.program.spectrogramSamplerUniform, 0);

        this.ctx.activeTexture(this.ctx.TEXTURE1);
        this.ctx.bindTexture(this.ctx.TEXTURE_2D, this.scaleTexture);
        this.ctx.uniform1i(this.program.scaleSamplerUniform, 1);

        this.ctx.activeTexture(this.ctx.TEXTURE2);
        this.ctx.bindTexture(this.ctx.TEXTURE_2D, this.gradientTexture);
        this.ctx.uniform1i(this.program.gradientSamplerUniform, 2);

        this.ctx.drawElements(this.ctx.TRIANGLES, 6, this.ctx.UNSIGNED_SHORT, 0);

        this.dirty =
            Math.abs(this.currentScaleRange[0] - this.scaleRange[0]) > 1e-9 ||
            Math.abs(this.currentScaleRange[1] - this.scaleRange[1]) > 1e-9 ||
            Math.abs(this.currentZoom - this.parameters!.zoom) > 1e-9 ||
            Math.abs(this.currentTimeOffset - this.parameters!.timeOffset) > 1e-9;
        return true;
    }

    public setRecordingBins(bins: Float32Array | null) {
        if (this.recordingBins === bins) return;
        this.recordingBins = bins;
        this.dirty = true;
    }

    private updateDisplayUniforms() {
        const p = this.parameters!;
        const gl = this.ctx;
        const peakHz = (p.sampleRate * (p.windowSize - 2)) / (2 * p.windowSize);
        gl.activeTexture(gl.TEXTURE3);
        gl.bindTexture(gl.TEXTURE_2D, this.peakTexture);
        gl.uniform1i(this.program.peaksUniform, 3);
        const reference = p.liveFrameCount < 0 ? p.fileReference : 'full-scale';
        const autoScale = reference === 'visible';
        const needsPeaks = autoScale || p.dynamicCompression > 0;
        if (!needsPeaks) this.framePeaks = null;
        else if (!this.framePeaks) this.framePeaks = new SpectrogramPeaks();
        if (
            this.buffer &&
            this.framePeaks?.update(
                this.buffer,
                this.framesPerRow,
                peakHz,
                p.minFrequencyHz,
                p.maxFrequencyHz,
                p.preEmphasisDbPerOctave
            )
        ) {
            gl.texImage2D(
                gl.TEXTURE_2D,
                0,
                gl.LUMINANCE,
                this.framesPerRow,
                this.framePeaks.values.length / this.framesPerRow,
                0,
                gl.LUMINANCE,
                gl.FLOAT,
                this.framePeaks.values
            );
        }
        const peak =
            autoScale && this.framePeaks
                ? this.framePeaks.visiblePeak(
                      this.resizeHandlerZoomOverride * this.currentZoom,
                      this.currentTimeOffset,
                      p.spectrogramDataStart,
                      p.spectrogramDataEnd
                  )
                : reference === 'recording'
                ? this.recordingBins
                    ? recordingPeak(
                          this.recordingBins,
                          peakHz,
                          p.minFrequencyHz,
                          p.maxFrequencyHz,
                          p.preEmphasisDbPerOctave
                      )
                    : 0
                : p.fullScale;
        gl.uniform2f(this.program.referenceUniform, peak, peakHz);
        gl.uniform4f(
            this.program.displayUniform,
            p.gainDb,
            p.dynamicRangeDb,
            p.preEmphasisDbPerOctave,
            p.dynamicCompression
        );
    }

    public resizeCanvas(width: number, height: number) {
        this.lastSpectrogramStart = null;
        this.resizeHandlerZoomOverride = 1;
        this.resizeHandlerLastRealWidth = width;
        this.canvas.width = width;
        this.canvas.height = height;
        this.ctx.viewport(0, 0, width, height);
        this.dirty = true;
    }

    public fastResizeCanvas(width: number, height: number) {
        this.resizeHandlerZoomOverride = this.resizeHandlerLastRealWidth / width;
        this.canvas.width = width;
        this.canvas.height = height;
        this.ctx.viewport(0, 0, width, height);
        this.dirty = true;
    }

    public updateParameters(parameters: Partial<RenderParameters>) {
        const newParameters: RenderParameters = {
            liveFrameCount: parameters.liveFrameCount ?? this.parameters?.liveFrameCount ?? -1,
            fullScale: parameters.fullScale ?? this.parameters?.fullScale ?? 1,
            fileReference:
                parameters.fileReference ??
                this.parameters?.fileReference ??
                DEFAULT_SPECTROGRAM_DISPLAY.fileReference,
            gainDb:
                parameters.gainDb ?? this.parameters?.gainDb ?? DEFAULT_SPECTROGRAM_DISPLAY.gainDb,
            dynamicRangeDb:
                parameters.dynamicRangeDb ??
                this.parameters?.dynamicRangeDb ??
                DEFAULT_SPECTROGRAM_DISPLAY.dynamicRangeDb,
            preEmphasisDbPerOctave:
                parameters.preEmphasisDbPerOctave ??
                this.parameters?.preEmphasisDbPerOctave ??
                DEFAULT_SPECTROGRAM_DISPLAY.preEmphasisDbPerOctave,
            dynamicCompression:
                parameters.dynamicCompression ??
                this.parameters?.dynamicCompression ??
                DEFAULT_SPECTROGRAM_DISPLAY.dynamicCompression,
            zoom: merge(parameters.zoom, this.parameters?.zoom, 4),
            timeOffset: merge(parameters.timeOffset, this.parameters?.timeOffset, 0),
            minFrequencyHz: merge(parameters.minFrequencyHz, this.parameters?.minFrequencyHz, 10),
            maxFrequencyHz: merge(
                parameters.maxFrequencyHz,
                this.parameters?.maxFrequencyHz,
                12000
            ),
            sampleRate: merge(parameters.sampleRate, this.parameters?.sampleRate, 48000),
            windowSize: merge(parameters.windowSize, this.parameters?.windowSize, 4096),
            spectrogramDataStart: merge(
                parameters.spectrogramDataStart,
                this.parameters?.spectrogramDataStart,
                0
            ),
            spectrogramDataEnd: merge(
                parameters.spectrogramDataEnd,
                this.parameters?.spectrogramDataEnd,
                1
            ),
            scale: merge(parameters.scale, this.parameters?.scale, 'mel'),
            gradient: merge(parameters.gradient, this.parameters?.gradient, HEATED_METAL_GRADIENT),
        };

        if (this.parameters === null || this.parameters.gradient !== newParameters.gradient) {
            this.updateGradientTexture(newParameters.gradient);
        }

        if (
            this.parameters === null ||
            this.parameters.scale !== newParameters.scale ||
            this.parameters.minFrequencyHz !== newParameters.minFrequencyHz ||
            this.parameters.maxFrequencyHz !== newParameters.maxFrequencyHz ||
            this.parameters.sampleRate !== newParameters.sampleRate ||
            this.parameters.windowSize !== newParameters.windowSize
        ) {
            this.updateScaleRange(
                newParameters.scale,
                newParameters.minFrequencyHz,
                newParameters.maxFrequencyHz,
                newParameters.sampleRate,
                newParameters.windowSize
            );
        }

        if (
            this.parameters === null ||
            this.parameters.scale !== newParameters.scale ||
            this.parameters.sampleRate !== newParameters.sampleRate ||
            this.parameters.windowSize !== newParameters.windowSize
        ) {
            this.updateScaleTexture(
                newParameters.scale,
                newParameters.sampleRate,
                newParameters.windowSize
            );
            this.currentScaleRange = this.scaleRange;
        }

        if (
            this.parameters === null ||
            Object.entries(parameters).some(
                ([key, value]) => this.parameters![key as keyof RenderParameters] !== value
            )
        ) {
            this.dirty = true;
        }
        this.parameters = newParameters;
    }

    public updateSpectrogram(
        circular2dQueue: Circular2DBuffer<Float32Array>,
        forceFullRender: boolean = false
    ) {
        if (forceFullRender && this.parameters!.liveFrameCount >= 0) this.framePeaks = null;
        this.buffer = circular2dQueue;
        const previousStart = this.lastSpectrogramStart;
        const previousLength = this.lastSpectrogramLength;
        this.ctx.bindTexture(this.ctx.TEXTURE_2D, this.spectrogramTexture);

        this.spectrogramWidth = circular2dQueue.width;
        this.spectrogramHeight = circular2dQueue.height;
        this.framesPerRow = Math.ceil(circular2dQueue.width / this.maxTextureSize);
        if (this.framesPerRow > 1) {
            // Pack consecutive frequency frames side by side. Upload the tail
            // separately to avoid a second, padded copy of the entire cache.
            const gl = this.ctx;
            const rowSize = this.framesPerRow * circular2dQueue.height;
            const data = circular2dQueue.data;
            const rows = Math.floor(data.length / rowSize);
            const tail = data.length - rows * rowSize;
            gl.texImage2D(
                gl.TEXTURE_2D,
                0,
                gl.LUMINANCE,
                rowSize,
                rows + (tail ? 1 : 0),
                0,
                gl.LUMINANCE,
                gl.FLOAT,
                null
            );
            gl.texSubImage2D(
                gl.TEXTURE_2D,
                0,
                0,
                0,
                rowSize,
                rows,
                gl.LUMINANCE,
                gl.FLOAT,
                data.subarray(0, rows * rowSize)
            );
            if (tail) {
                gl.texSubImage2D(
                    gl.TEXTURE_2D,
                    0,
                    0,
                    rows,
                    tail,
                    1,
                    gl.LUMINANCE,
                    gl.FLOAT,
                    data.subarray(rows * rowSize)
                );
            }
        } else if (forceFullRender || this.lastSpectrogramStart === null) {
            this.ctx.texImage2D(
                this.ctx.TEXTURE_2D,
                0,
                this.ctx.LUMINANCE,
                circular2dQueue.height,
                circular2dQueue.width,
                0,
                this.ctx.LUMINANCE,
                this.ctx.FLOAT,
                circular2dQueue.data
            );
        } else {
            // The first wrap can both fill the tail AND advance the ring start.
            const { width, height, start, length, data } = circular2dQueue;
            const added =
                length - previousLength + ((start - this.lastSpectrogramStart + width) % width);
            const first = (this.lastSpectrogramStart + previousLength) % width;
            const tail = Math.min(added, width - first);
            if (tail > 0) this.updateSpectrogramPartial(height, tail, first, data);
            if (added > tail) this.updateSpectrogramPartial(height, added - tail, 0, data);
        }

        // Only expose the decorative backdrop before a spectrum is available.
        // All recorded frames, including silence, retain the exact palette.
        if (previousLength === 0 || circular2dQueue.length === 0) {
            this.canvas.classList.toggle('has-frames', circular2dQueue.length > 0);
        }
        this.lastSpectrogramLength = circular2dQueue.length;
        this.lastSpectrogramStart = circular2dQueue.start;
        this.spectrogramOffset = circular2dQueue.start / circular2dQueue.width;
        this.spectrogramLength =
            -0.5 / circular2dQueue.width + circular2dQueue.length / circular2dQueue.width;
        if (
            forceFullRender ||
            previousStart !== circular2dQueue.start ||
            previousLength !== circular2dQueue.length
        ) {
            this.dirty = true;
        }
    }

    private updateSpectrogramPartial(
        width: number,
        height: number,
        dataStart: number,
        data: Float32Array
    ) {
        this.ctx.texSubImage2D(
            this.ctx.TEXTURE_2D,
            0,
            0,
            dataStart,
            width,
            height,
            this.ctx.LUMINANCE,
            this.ctx.FLOAT,
            data.subarray(dataStart * width, (dataStart + height) * width)
        );
    }

    private getUniformLocation(program: WebGLProgram, name: string): WebGLUniformLocation {
        const location = this.ctx.getUniformLocation(program, name);

        if (location === null) {
            throw new Error(`Could not get uniform location for ${name}`);
        }

        return location;
    }

    private loadProgram(vertexShaderSrc: string, fragmentShaderSrc: string): WebGLProgram {
        const vertexShader = this.loadShader(this.ctx.VERTEX_SHADER, vertexShaderSrc);
        const fragmentShader = this.loadShader(this.ctx.FRAGMENT_SHADER, fragmentShaderSrc);

        const program = this.ctx.createProgram();
        if (program === null) {
            throw new Error('Failed to create program');
        }

        this.ctx.attachShader(program, vertexShader);
        this.ctx.attachShader(program, fragmentShader);
        this.ctx.linkProgram(program);

        if (!this.ctx.getProgramParameter(program, this.ctx.LINK_STATUS)) {
            const error = this.ctx.getProgramInfoLog(program);
            this.ctx.deleteProgram(program);
            throw new Error(`Failed to link program:\n${error}`);
        }

        return program;
    }

    private loadShader(type: number, src: string): WebGLShader {
        const shader = this.ctx.createShader(type);

        if (shader === null) {
            throw new Error('Could not create shader');
        }

        this.ctx.shaderSource(shader, src);
        this.ctx.compileShader(shader);

        if (!this.ctx.getShaderParameter(shader, this.ctx.COMPILE_STATUS)) {
            const error = this.ctx.getShaderInfoLog(shader);
            this.ctx.deleteShader(shader);
            throw new Error(`Failed to compile shader:\n${error}`);
        }

        return shader;
    }

    private createFullscreenQuad(): [WebGLBuffer, WebGLBuffer] {
        const vertexBuffer = this.ctx.createBuffer();
        const indexBuffer = this.ctx.createBuffer();

        if (vertexBuffer === null || indexBuffer === null) {
            throw new Error('Could not create buffer');
        }

        this.ctx.bindBuffer(this.ctx.ARRAY_BUFFER, vertexBuffer);
        this.ctx.bufferData(
            this.ctx.ARRAY_BUFFER,
            // (x, y, u, v) tuples for each vertex
            new Float32Array([
                // v0
                -1.0,
                1.0,
                0.0,
                0.0,
                // v1
                -1.0,
                -1.0,
                0.0,
                1.0,
                // v2
                1.0,
                -1.0,
                1.0,
                1.0,
                // v3
                1.0,
                1.0,
                1.0,
                0.0,
            ]),
            this.ctx.STATIC_DRAW
        );

        this.ctx.bindBuffer(this.ctx.ELEMENT_ARRAY_BUFFER, indexBuffer);
        this.ctx.bufferData(
            this.ctx.ELEMENT_ARRAY_BUFFER,
            new Uint16Array([0, 1, 3, 2, 3, 1]),
            this.ctx.STATIC_DRAW
        );

        return [vertexBuffer, indexBuffer];
    }

    private createSpectrogramTexture(width: number, height: number): WebGLTexture {
        const texture = this.ctx.createTexture();

        if (texture === null) {
            throw new Error('Could not create texture');
        }

        this.ctx.bindTexture(this.ctx.TEXTURE_2D, texture);
        this.ctx.texImage2D(
            this.ctx.TEXTURE_2D,
            0,
            this.ctx.LUMINANCE,
            width,
            height,
            0,
            this.ctx.LUMINANCE,
            this.ctx.FLOAT,
            new Float32Array(width * height)
        );
        this.ctx.texParameteri(
            this.ctx.TEXTURE_2D,
            this.ctx.TEXTURE_WRAP_S,
            this.ctx.CLAMP_TO_EDGE
        );
        this.ctx.texParameteri(
            this.ctx.TEXTURE_2D,
            this.ctx.TEXTURE_WRAP_T,
            this.ctx.CLAMP_TO_EDGE
        );
        this.ctx.texParameteri(this.ctx.TEXTURE_2D, this.ctx.TEXTURE_MIN_FILTER, this.ctx.LINEAR);
        this.ctx.texParameteri(this.ctx.TEXTURE_2D, this.ctx.TEXTURE_MAG_FILTER, this.ctx.LINEAR);

        return texture;
    }

    private updateScaleRange(
        scale: Scale,
        minFrequencyHz: number,
        maxFrequencyHz: number,
        sampleRate: number,
        windowSize: number
    ) {
        const peakHz = (sampleRate * (windowSize - 2)) / (2 * windowSize);
        const peakScale = Math.max(1e-9, frequencyToScale(peakHz, scale));
        this.scaleRange = [
            frequencyToScale(minFrequencyHz, scale) / peakScale,
            frequencyToScale(maxFrequencyHz, scale) / peakScale,
        ];
    }

    private updateScaleTexture(scale: Scale, sampleRate: number, windowSize: number) {
        const buffer = new Float32Array(this.spectrogramHeight);
        const peakHz = (sampleRate * (windowSize - 2)) / (2 * windowSize);
        const peakScale = frequencyToScale(peakHz, scale);
        for (let i = 0; i < this.spectrogramHeight; i += 1) {
            const amount = i / (this.spectrogramHeight - 1);
            buffer[i] = scaleToFrequency(peakScale * amount, scale) / peakHz;
        }

        if (this.scaleTexture === null) {
            this.scaleTexture = this.ctx.createTexture();

            if (this.scaleTexture === null) {
                throw new Error('Could not create texture');
            }
        }

        this.ctx.bindTexture(this.ctx.TEXTURE_2D, this.scaleTexture);
        this.ctx.texImage2D(
            this.ctx.TEXTURE_2D,
            0,
            this.ctx.LUMINANCE,
            1,
            this.spectrogramHeight,
            0,
            this.ctx.LUMINANCE,
            this.ctx.FLOAT,
            buffer
        );
        this.ctx.texParameteri(
            this.ctx.TEXTURE_2D,
            this.ctx.TEXTURE_WRAP_S,
            this.ctx.CLAMP_TO_EDGE
        );
        this.ctx.texParameteri(
            this.ctx.TEXTURE_2D,
            this.ctx.TEXTURE_WRAP_T,
            this.ctx.CLAMP_TO_EDGE
        );
        this.ctx.texParameteri(this.ctx.TEXTURE_2D, this.ctx.TEXTURE_MIN_FILTER, this.ctx.LINEAR);
        this.ctx.texParameteri(this.ctx.TEXTURE_2D, this.ctx.TEXTURE_MAG_FILTER, this.ctx.LINEAR);
    }

    private updateGradientTexture(gradient: Gradient) {
        const buffer = new Uint8Array(128 * 3);
        for (let i = 0; i < 128; i += 1) {
            const [r, g, b] = colorRamp(i / 127, gradient);
            buffer[i * 3] = r;
            buffer[i * 3 + 1] = g;
            buffer[i * 3 + 2] = b;
        }

        if (this.gradientTexture === null) {
            this.gradientTexture = this.ctx.createTexture();

            if (this.gradientTexture === null) {
                throw new Error('Could not create texture');
            }
        }

        this.ctx.bindTexture(this.ctx.TEXTURE_2D, this.gradientTexture);
        this.ctx.texImage2D(
            this.ctx.TEXTURE_2D,
            0,
            this.ctx.RGB,
            1,
            128,
            0,
            this.ctx.RGB,
            this.ctx.UNSIGNED_BYTE,
            buffer
        );
        this.ctx.texParameteri(
            this.ctx.TEXTURE_2D,
            this.ctx.TEXTURE_WRAP_S,
            this.ctx.CLAMP_TO_EDGE
        );
        this.ctx.texParameteri(
            this.ctx.TEXTURE_2D,
            this.ctx.TEXTURE_WRAP_T,
            this.ctx.CLAMP_TO_EDGE
        );
        this.ctx.texParameteri(this.ctx.TEXTURE_2D, this.ctx.TEXTURE_MIN_FILTER, this.ctx.LINEAR);
        this.ctx.texParameteri(this.ctx.TEXTURE_2D, this.ctx.TEXTURE_MAG_FILTER, this.ctx.LINEAR);
    }
}
