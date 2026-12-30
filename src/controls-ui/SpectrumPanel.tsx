import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ExpandMoreIcon from '@material-ui/icons/ExpandMore';
import { FrameSpectrum, SpectrumOptions } from '../analysis';
import { Locale, translate } from '../i18n';
import { clamp } from '../math-util';

interface Reading {
    spectrum: FrameSpectrum | null;
    timeSeconds: number;
    sampleRate: number;
}

export type SpectrumReader = (options: SpectrumOptions) => Promise<Reading | null>;

export const spectrumDefaults: SpectrumOptions = {
    windowMs: 30,
    order: 10,
    ceilingHz: 5500,
    preEmphasisHz: 50,
    reference: 'relative',
    preEmphasis: true,
    includeLpc: true,
};

// Keep one request in flight. During scrubbing, the next read takes the newest
// playhead directly from the engine instead of queueing intermediate positions.
function useFrameSpectrum(
    enabled: boolean,
    read: SpectrumReader,
    sourceKey: string,
    time: number,
    settings: SpectrumOptions
) {
    const [result, setResult] = useState<Reading | null | 'error'>();
    const request = useRef<() => void>();
    const latest = useRef(settings);
    latest.current = settings;
    useEffect(() => {
        setResult(undefined);
        if (!enabled) return;
        let disposed = false;
        let pending = false;
        let dirty = false;
        let timer: number;
        let lastStart = 0;
        const schedule = () => {
            if (pending) {
                dirty = true;
                return;
            }
            pending = true;
            timer = window.setTimeout(async () => {
                lastStart = performance.now();
                dirty = false;
                try {
                    const options = latest.current;
                    const frame = await read(options);
                    if (!disposed && options === latest.current) setResult(frame);
                } catch {
                    if (!disposed) setResult('error');
                } finally {
                    pending = false;
                    if (!disposed && dirty) schedule();
                }
            }, Math.max(0, lastStart + 70 - performance.now()));
        };
        request.current = schedule;
        schedule();
        return () => {
            disposed = true;
            request.current = undefined;
            window.clearTimeout(timer);
        };
    }, [enabled, read, sourceKey]);
    useEffect(() => setResult(undefined), [settings]);
    useEffect(() => request.current?.(), [time, settings]);
    return result;
}

type Layers = { fft: boolean; lpc: boolean; peaks: boolean };
const layerNames = { fft: 'FFT 频谱', lpc: 'LPC 包络', peaks: '共振峰' };
const layers = Object.keys(layerNames) as (keyof Layers)[];
const left = 36;
const right = 344;
const top = 24;
const bottom = 184;
const width = right - left;

const hzLabel = (hz: number) =>
    hz >= 1000 && hz % 100 === 0 ? hz / 1000 + 'k' : String(Math.round(hz));

function dbAt(values: Float32Array, bin: number) {
    const index = clamp(Math.floor(bin), 0, values.length - 1);
    const next = Math.min(index + 1, values.length - 1);
    return values[index] + (values[next] - values[index]) * (bin - index);
}

interface FrequencyView {
    zoom: number;
    centre: number;
}

interface PlotProps {
    view: FrequencyView;
    setView: (view: FrequencyView) => void;
    frame: FrameSpectrum;
    locale: Locale;
    visible: Layers;
    maxFrequencyHz: number;
}

function SpectrumPlot({ frame, locale, visible, view, setView, maxFrequencyHz }: PlotProps) {
    const tr = (s: string) => translate(s, locale);
    const { zoom, centre } = view;
    const [cursor, setCursor] = useState<number | null>(null);
    const { fftDb, envelopeDb, binHz } = frame;
    const absolute = frame.reference === 'dbfs';
    const unit = absolute ? 'dBFS' : 'dB';
    const floor = absolute ? -120 : -80;
    const y = (db: number) => top - (clamp(db, floor, 0) * (bottom - top)) / -floor;
    const ceiling = Math.min(maxFrequencyHz, (fftDb.length - 1) * binHz);
    const span = ceiling / zoom;
    const start = clamp(centre * ceiling - span / 2, 0, ceiling - span);
    const end = start + span;
    const x = (hz: number) => left + ((hz - start) / span) * width;
    const curves = useMemo(() => {
        function path(values: Float32Array) {
            const points = [`${left},${y(dbAt(values, start / binHz)).toFixed(2)}`];
            for (let i = Math.floor(start / binHz) + 1; i * binHz < end; i++) {
                const px = left + ((i * binHz - start) * width) / span;
                points.push(`${px.toFixed(2)},${y(values[i]).toFixed(2)}`);
            }
            points.push(`${right},${y(dbAt(values, end / binHz)).toFixed(2)}`);
            return points.join(' ');
        }
        return {
            fft: visible.fft && path(fftDb),
            lpc: visible.lpc && envelopeDb && path(envelopeDb),
        };
    }, [fftDb, envelopeDb, binHz, start, end, span, visible.fft, visible.lpc, floor]);

    const peaks = frame.formantsHz.flatMap((hz, i) => {
        if (hz === null || hz > ceiling || !envelopeDb) return [];
        return [
            {
                label: 'F' + (i + 1),
                hz,
                bandwidth: frame.formantBandwidthsHz[i],
                px: x(hz),
                py: y(dbAt(envelopeDb, hz / binHz)),
            },
        ];
    });
    const marked = visible.peaks ? peaks.filter((p) => p.hz >= start && p.hz <= end) : [];
    const nearest =
        cursor === null
            ? undefined
            : marked
                  .filter((p) => Math.abs(p.px - x(cursor)) < 11)
                  .sort((a, b) => Math.abs(a.hz - cursor) - Math.abs(b.hz - cursor))[0];
    const selected = nearest?.hz ?? (cursor === null ? null : clamp(cursor, start, end));
    const step =
        [100, 200, 250, 500, 1000, 1500, 2000, 5000, 10000, 20000].find((n) => n >= span / 6) ??
        20000;
    const ticks = [];
    for (let f = Math.ceil(start / step) * step; f <= end; f += step) ticks.push(f);
    const inspect = (event: React.PointerEvent<SVGSVGElement>) => {
        const rect = event.currentTarget.getBoundingClientRect();
        const px = (360 * (event.clientX - rect.left)) / rect.width;
        setCursor(clamp(start + ((px - left) / width) * span, start, end));
    };
    const changeZoom = (factor: number) => {
        setView({ centre: (selected ?? (start + end) / 2) / ceiling, zoom: factor });
        setCursor(null);
    };
    return (
        <>
            <svg
                className="spectrum-plot"
                viewBox="0 0 360 212"
                role="slider"
                tabIndex={0}
                aria-label={tr('频谱取值')}
                aria-valuemin={Math.round(start)}
                aria-valuemax={Math.round(end)}
                aria-valuenow={Math.round(selected ?? start)}
                onPointerDown={inspect}
                onPointerMove={inspect}
                onPointerLeave={(e) => {
                    if (e.pointerType === 'mouse') setCursor(null);
                }}
                onKeyDown={(event) => {
                    if (event.key === 'Escape') setCursor(null);
                    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                    event.stopPropagation();
                    event.preventDefault();
                    setCursor(
                        clamp(
                            (cursor ?? start) + (event.key === 'ArrowLeft' ? -1 : 1) * binHz,
                            start,
                            end
                        )
                    );
                }}
            >
                <text x="4" y="12">
                    {unit}
                </text>
                <text x="358" y="203" textAnchor="end">
                    Hz
                </text>
                {Array.from({ length: 1 - floor / 20 }, (_, i) => -20 * i).map((db) => (
                    <g key={db}>
                        <text x="29" y={y(db) + 4} textAnchor="end">
                            {db}
                        </text>
                        <line x1={left} x2={right} y1={y(db)} y2={y(db)} />
                    </g>
                ))}
                {ticks.map((hz) => (
                    <g key={hz}>
                        <line x1={x(hz)} x2={x(hz)} y1={top} y2={bottom} />
                        <text x={Math.min(326, x(hz))} y="203" textAnchor="middle">
                            {hzLabel(hz)}
                        </text>
                    </g>
                ))}
                {curves.fft && <polyline className="fft" points={curves.fft} />}
                {curves.lpc && <polyline className="lpc" points={curves.lpc} />}
                {marked.map((p, i) => {
                    const crowded = i > 0 && p.px - marked[i - 1].px < 24;
                    return (
                        <g key={p.label} className="peaks">
                            <line x1={p.px} x2={p.px} y1={p.py} y2={bottom} />
                            <circle cx={p.px} cy={p.py} r={p === nearest ? 5.5 : 3.6} />
                            <text
                                x={p.px}
                                y={Math.max(10, p.py - (crowded && i % 2 ? 23 : 9))}
                                textAnchor="middle"
                            >
                                {p.label}
                            </text>
                        </g>
                    );
                })}
                {selected !== null && (
                    <line
                        className="spectrum-cursor"
                        x1={x(selected)}
                        x2={x(selected)}
                        y1={top}
                        y2={bottom}
                    />
                )}
            </svg>
            <div className="spectrum-readout">
                {selected === null ? (
                    <span>{tr('悬停或轻触图表取值')}</span>
                ) : (
                    <>
                        <strong>
                            {nearest?.label} {Math.round(selected)} Hz
                        </strong>
                        {visible.fft && (
                            <span className="fft">
                                FFT {dbAt(fftDb, selected / binHz).toFixed(1)} {unit}
                            </span>
                        )}
                        {visible.lpc && envelopeDb && (
                            <span className="lpc">
                                LPC {dbAt(envelopeDb, selected / binHz).toFixed(1)} {unit}
                            </span>
                        )}
                        {nearest && nearest.bandwidth !== null && (
                            <span className="peaks">
                                {tr('带宽')} {Math.round(nearest.bandwidth)} Hz
                            </span>
                        )}
                    </>
                )}
            </div>
            <div className="spectrum-range">
                <button
                    disabled={zoom === 1}
                    onClick={() => changeZoom(zoom / 2)}
                    aria-label={tr('缩小频谱')}
                >
                    −
                </button>
                <button onClick={() => changeZoom(1)} title={tr('完整频段')}>
                    {Math.round(start)} – {Math.round(end)} Hz
                </button>
                <button
                    disabled={zoom === 8}
                    onClick={() => changeZoom(zoom * 2)}
                    aria-label={tr('放大频谱')}
                >
                    +
                </button>
            </div>
            {zoom > 1 && (
                <input
                    type="range"
                    min={0}
                    max={ceiling - span}
                    value={start}
                    step={1}
                    aria-label={tr('平移频段')}
                    onChange={(e) => {
                        setView({ centre: (Number(e.target.value) + span / 2) / ceiling, zoom });
                        setCursor(null);
                    }}
                />
            )}
            {visible.peaks && peaks.length > 0 && (
                <div className="spectrum-values">
                    {peaks.map((p) => (
                        <button
                            key={p.label}
                            aria-pressed={nearest === p}
                            onClick={() => {
                                setView({ centre: p.hz / ceiling, zoom });
                                setCursor(p.hz);
                            }}
                        >
                            <b>{p.label}</b>
                            <strong>{Math.round(p.hz)}</strong>
                            <small>Hz</small>
                        </button>
                    ))}
                </div>
            )}
        </>
    );
}

interface Props {
    locale: Locale;
    live: boolean;
    expanded: boolean;
    toggle: () => void;
    read: SpectrumReader;
    sourceKey: string;
    time: number;
    viewStart: number;
    viewEnd: number;
    beginScrub: () => void;
    seek: (time: number) => void;
    maxFrequencyHz: number;
    settings: SpectrumOptions;
    change: (value: SpectrumOptions) => void;
}

export default function SpectrumPanel({
    locale,
    live,
    expanded,
    toggle,
    read,
    sourceKey,
    time,
    viewStart,
    viewEnd,
    beginScrub,
    seek,
    maxFrequencyHz,
    settings,
    change,
}: Props) {
    const tr = (s: string) => translate(s, locale);
    const panel = useRef<HTMLElement>(null);
    const [view, setView] = useState({ zoom: 1, centre: 0.5 });
    const [visible, setVisible] = useState<Layers>({ fft: true, lpc: true, peaks: true });
    const reading = useFrameSpectrum(expanded, read, sourceKey, time, settings);
    const frame = reading && reading !== 'error' ? reading.spectrum : null;
    const frameTime = reading && reading !== 'error' ? reading.timeSeconds : null;
    const ready = expanded && reading !== undefined;
    const hasScrolled = useRef(false);
    useLayoutEffect(() => {
        if (!expanded) hasScrolled.current = false;
        if (ready && !hasScrolled.current) {
            hasScrolled.current = true;
            panel.current?.scrollIntoView({ block: 'start' });
        }
    }, [expanded, ready]);
    const absolute = settings.reference === 'dbfs';
    const includeLpc = settings.includeLpc ?? !absolute;
    const preEmphasis = settings.preEmphasis ?? !absolute;
    const switchMode = (reference: 'relative' | 'dbfs') => {
        const relative = reference === 'relative';
        change({ ...settings, reference, includeLpc: relative, preEmphasis: relative });
        setVisible({ fft: true, lpc: true, peaks: true });
        setView({ zoom: 1, centre: 0.5 });
    };
    const controls: [
        'windowMs' | 'order' | 'ceilingHz' | 'preEmphasisHz',
        string,
        number,
        number,
        number,
        string
    ][] = [
        ['windowMs', '有效分析窗', 15, 50, 1, 'ms'],
        ['order', 'LPC 阶数', 6, 16, 1, ''],
        ['ceilingHz', '共振峰上限', 3500, 9000, 100, 'Hz'],
        ['preEmphasisHz', '预加重起点', 0, 1000, 10, 'Hz'],
    ];
    return (
        <section ref={panel} className="spectrum-panel">
            <button className="spectrum-heading" aria-expanded={expanded} onClick={toggle}>
                <strong>{tr('频谱与共振峰')}</strong>
                <span>{live ? tr('实时') : tr('时刻线位置')}</span>
                <ExpandMoreIcon />
            </button>
            {expanded && (
                <>
                    {!live && viewEnd > viewStart && (
                        <label className="spectrum-time">
                            <span>{time.toFixed(3)} s</span>
                            <input
                                type="range"
                                aria-label={tr('时刻线位置')}
                                min={viewStart}
                                max={viewEnd}
                                step={Math.min(0.001, (viewEnd - viewStart) / 1000)}
                                value={time}
                                onPointerDown={beginScrub}
                                onKeyDown={(event) => {
                                    if (event.key.startsWith('Arrow')) beginScrub();
                                }}
                                onChange={(event) => seek(Number(event.target.value))}
                            />
                        </label>
                    )}
                    <div
                        className="spectrum-reference"
                        role="group"
                        aria-label={tr('幅度参考基准')}
                    >
                        <button
                            aria-pressed={!absolute}
                            onClick={() => switchMode('relative')}
                            disabled={!absolute}
                        >
                            {tr('相对峰值')}
                        </button>
                        <button
                            aria-pressed={absolute}
                            onClick={() => switchMode('dbfs')}
                            disabled={absolute}
                        >
                            {tr('数字满刻度')} (dBFS)
                        </button>
                    </div>
                    <div className="spectrum-layers">
                        {layers
                            .filter((key) => includeLpc || key === 'fft')
                            .map((key) => (
                                <button
                                    key={key}
                                    className={key}
                                    aria-pressed={visible[key]}
                                    onClick={() => setVisible({ ...visible, [key]: !visible[key] })}
                                >
                                    <i />
                                    {tr(layerNames[key])}
                                </button>
                            ))}
                    </div>
                    {frame ? (
                        <SpectrumPlot
                            frame={frame}
                            maxFrequencyHz={maxFrequencyHz}
                            locale={locale}
                            visible={
                                includeLpc ? visible : { ...visible, lpc: false, peaks: false }
                            }
                            view={view}
                            setView={setView}
                        />
                    ) : (
                        <div className="spectrum-empty" role="status">
                            {tr(
                                reading === undefined
                                    ? '正在计算频谱…'
                                    : reading === 'error'
                                    ? '频谱计算失败'
                                    : reading === null
                                    ? '请导入音频或打开麦克风'
                                    : '当前帧无有效信号'
                            )}
                        </div>
                    )}
                    {frame && (
                        <div className="spectrum-level">
                            <span>RMS {frame.rmsDbfs.toFixed(1)} dBFS</span>
                            {includeLpc && frame.lowEnergy && (
                                <span className="spectrum-warning" role="status">
                                    {tr('低能量帧：共振峰可能来自底噪，结果可靠性较低。')}
                                </span>
                            )}
                        </div>
                    )}
                    <div className="spectrum-method">
                        <span>
                            FFT{includeLpc ? ' / Burg LPC' : ''} · {settings.windowMs} ms
                        </span>
                        {frameTime !== null && (
                            <time>
                                {tr('帧中心')} {frameTime.toFixed(3)} s
                            </time>
                        )}
                    </div>
                    <details className="spectrum-settings">
                        <summary>
                            {tr('分析参数')}
                            <span>
                                {settings.windowMs} ms{includeLpc ? ` · LPC ${settings.order}` : ''}
                            </span>
                        </summary>
                        {absolute && (
                            <label className="spectrum-option">
                                <input
                                    type="checkbox"
                                    checked={includeLpc}
                                    onChange={(e) => {
                                        change({ ...settings, includeLpc: e.target.checked });
                                        setView({ zoom: 1, centre: 0.5 });
                                    }}
                                />
                                {tr('启用 LPC 分析（限制频率范围）')}
                            </label>
                        )}
                        <label className="spectrum-option">
                            <input
                                type="checkbox"
                                checked={preEmphasis}
                                onChange={(e) =>
                                    change({ ...settings, preEmphasis: e.target.checked })
                                }
                            />
                            {tr('启用预加重')}
                        </label>
                        {controls
                            .filter(
                                ([key]) =>
                                    (includeLpc || (key !== 'order' && key !== 'ceilingHz')) &&
                                    (preEmphasis || key !== 'preEmphasisHz')
                            )
                            .map(([key, name, min, max, step, unit]) => (
                                <label className="setting" key={key}>
                                    <span>
                                        {tr(name)}
                                        <em>
                                            {settings[key]} {unit}
                                        </em>
                                    </span>
                                    <input
                                        aria-label={tr(name)}
                                        type="range"
                                        min={min}
                                        max={max}
                                        step={step}
                                        value={settings[key]}
                                        onChange={(e) =>
                                            change({ ...settings, [key]: Number(e.target.value) })
                                        }
                                    />
                                </label>
                            ))}
                        <button
                            onClick={() => {
                                change({
                                    ...spectrumDefaults,
                                    reference: absolute ? 'dbfs' : 'relative',
                                    includeLpc: !absolute,
                                    preEmphasis: !absolute,
                                });
                                setView({ zoom: 1, centre: 0.5 });
                            }}
                        >
                            {tr('恢复默认参数')}
                        </button>
                    </details>
                    <p>
                        {tr('频谱上限跟随语谱显示频率上限。')} {tr('同帧高斯窗')} ·{' '}
                        {preEmphasis
                            ? `${tr('预加重起点')} ${settings.preEmphasisHz} Hz`
                            : tr('预加重已关闭')}
                        {frame && (frame.fftDb.length - 1) * frame.binHz < maxFrequencyHz && (
                            <span>
                                {' '}
                                · {tr('实际频率上限')}{' '}
                                {Math.round((frame.fftDb.length - 1) * frame.binHz)} Hz
                            </span>
                        )}
                        <br />
                        {tr(
                            absolute
                                ? '以数字满刻度为参考；FFT 单边峰值幅度，适合相同分析参数下跨帧比较。开启预加重后显示滤波后的幅度。'
                                : '两条曲线共用帧内峰值作为 0 dB。参数仅影响本模块。'
                        )}
                        {absolute && includeLpc && (
                            <span> {tr('LPC 启用时，FFT 与包络共用降采样后的分析帧。')}</span>
                        )}
                    </p>
                </>
            )}
        </section>
    );
}
