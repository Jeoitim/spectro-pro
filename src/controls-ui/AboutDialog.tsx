import React, { useLayoutEffect, useRef, useState } from 'react';
import ArrowBackIcon from '@material-ui/icons/ArrowBack';
import ArrowForwardIcon from '@material-ui/icons/ArrowForward';
import CloseIcon from '@material-ui/icons/Close';
import GitHubIcon from '@material-ui/icons/GitHub';
import MicNoneIcon from '@material-ui/icons/MicNone';
import OpenInNewIcon from '@material-ui/icons/OpenInNew';
import { t } from '../i18n';
import { CaptureInfo, Progress, startQualityCheck } from '../quality-capture';
import { QualityReport, Spectrum, stages } from '../recording-quality';
import ScrollArea from './ScrollArea';

export function BrandMark() {
    return (
        <span className="brand-mark" aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
            <i />
        </span>
    );
}

function About({ open }: { open: () => void }) {
    return (
        <>
            <div className="about-hero">
                <svg viewBox="0 0 420 100" preserveAspectRatio="none" aria-hidden="true">
                    {Array.from({ length: 105 }, (_, i) => {
                        const wave = Math.sin(i / 9) ** 2 * Math.cos(i / 17) ** 2;
                        const height = 2 + wave * (17 + 27 * Math.sin(i * 1.9) ** 2);
                        return <path key={i} d={`M${i * 4} ${50 - height} v${2 * height}`} />;
                    })}
                </svg>
                <BrandMark />
                <strong>Spectro Pro</strong>
                <span>{t('实时声学显示器')}</span>
            </div>
            <div className="about-authors">
                <span>
                    {t('作者')} <strong>Jeoitim</strong>
                </span>
                <span>{t('基于 Caleb Joseph 的 Spectro 开发')}</span>
            </div>
            <a
                className="about-link"
                href="https://github.com/Jeoitim/spectro-pro"
                target="_blank"
                rel="noopener noreferrer"
            >
                <GitHubIcon /> Jeoitim / spectro-pro <OpenInNewIcon />
            </a>
            <button className="quality-entry" onClick={open}>
                <MicNoneIcon />
                <span>
                    <strong>{t('录音质量检测')}</strong>
                    <small>{t('检查底噪、信噪比和削波 · 36 秒')}</small>
                </span>
                <ArrowForwardIcon />
            </button>
        </>
    );
}

const format = (value: number | null, suffix = '') =>
    value === null ? '—' : (Number.isFinite(value) ? value.toFixed(1) : '−∞') + suffix;

function CaptureSettings({ info }: { info: CaptureInfo }) {
    const { settings, rate } = info;
    const state = (flag?: boolean) =>
        flag === undefined ? t('未报告') : t(flag ? '开启' : '已关闭');
    return (
        <section className="quality-section">
            <h3>{t('实际采集参数')}</h3>
            <dl>
                <dt>{t('音轨采样率')}</dt>
                <dd>{settings.sampleRate ? settings.sampleRate + ' Hz' : t('未报告')}</dd>
                <dt>{t('分析采样率')}</dt>
                <dd>{rate} Hz</dd>
                <dt>{t('音轨声道数')}</dt>
                <dd>{settings.channelCount ?? t('未报告')}</dd>
                <dt>{t('回声消除')}</dt>
                <dd>{state(settings.echoCancellation)}</dd>
                <dt>{t('噪声抑制')}</dt>
                <dd>{state(settings.noiseSuppression)}</dd>
                <dt>{t('自动增益')}</dt>
                <dd>{state(settings.autoGainControl)}</dd>
            </dl>
            <p>{t('已请求关闭浏览器语音增强。操作系统或麦克风仍可能处理音频。')}</p>
        </section>
    );
}

function NoisePlot({ spectrum }: { spectrum: Spectrum }) {
    const { db, binHz } = spectrum;
    const max = Math.min(20000, (db.length - 1) * binHz);
    const x = (hz: number) => 38 + (346 * Math.log(hz / 20)) / Math.log(max / 20);
    const y = (power: number) => 12 + Math.min(120, Math.max(0, -power - 20));
    const points: string[] = [];
    // Preserve narrow peaks when many FFT bins map onto one screen pixel.
    let last = -1;
    let peak = -Infinity;
    for (let i = Math.ceil(20 / binHz); i * binHz <= max; i++) {
        const pixel = Math.round(x(i * binHz));
        if (pixel !== last) {
            if (last >= 0) points.push(last + ',' + y(peak));
            last = pixel;
            peak = -Infinity;
        }
        peak = Math.max(peak, db[i]);
    }
    points.push(last + ',' + y(peak));
    return (
        <section className="quality-section">
            <h3>
                {t('背景噪声功率谱')} <small>dBFS/Hz</small>
            </h3>
            <svg
                className="noise-plot"
                viewBox="0 0 400 156"
                role="img"
                aria-label={t('背景噪声功率谱')}
            >
                {[-20, -60, -100, -140].map((v) => (
                    <g key={v}>
                        <text x="30" y={y(v) + 4} textAnchor="end">
                            {v}
                        </text>
                        <path d={`M38 ${y(v)} H384`} stroke="currentColor" opacity=".22" />
                    </g>
                ))}
                <polyline
                    points={points.join(' ')}
                    fill="none"
                    stroke="var(--positive)"
                    strokeWidth="1.6"
                />
                {[20, 100, 1000, 10000]
                    .filter((hz) => hz <= max)
                    .map((hz) => (
                        <text key={hz} x={x(hz)} y="151" textAnchor="middle">
                            {hz >= 1000 ? hz / 1000 + 'k' : hz}
                        </text>
                    ))}
                <text x="398" y="151" textAnchor="end">
                    Hz
                </text>
            </svg>
        </section>
    );
}

function Results({ report }: { report: QualityReport }) {
    const { noise, snr, peak, clipping, mains, gated, pitchSpread, rampChange, highShare } = report;
    const suggestion =
        clipping > 0
            ? '检测到近满幅样本，请调低输入增益或远离麦克风。'
            : snr === null
            ? '安静段或发声段信号不足，请检查麦克风后重测。'
            : snr < 20
            ? '背景噪声偏高，请换到安静环境或靠近麦克风。'
            : '未发现明显削波，发声与底噪区分清晰。';
    return (
        <>
            <p role="status" className="quality-advice">
                {t(suggestion)}
            </p>
            <div className="quality-metrics">
                <div>
                    {t('背景噪声 RMS')}
                    <strong>
                        {format(noise)} <small>dBFS</small>
                    </strong>
                </div>
                <div>
                    {t('估计信噪比')}
                    <strong>
                        {format(snr)} <small>dB</small>
                    </strong>
                </div>
                <div>
                    {t('峰值电平')}
                    <strong>
                        {format(peak)} <small>dBFS</small>
                    </strong>
                </div>
                <div>
                    {t('削波比例')}
                    <strong style={{ color: clipping ? 'var(--warning)' : 'var(--positive)' }}>
                        {clipping > 0 && clipping < 0.01 ? '<0.01' : clipping.toFixed(2)}{' '}
                        <small>%</small>
                    </strong>
                </div>
            </div>
            {Number.isFinite(noise) && <NoisePlot spectrum={report.background} />}
            <section className="quality-section">
                <h3>{t('分段分析')}</h3>
                <dl>
                    <dt>{t('工频干扰')}</dt>
                    <dd>
                        {!Number.isFinite(noise)
                            ? '—'
                            : mains
                            ? t('疑似') + ' ' + mains + ' Hz'
                            : t('未发现')}
                    </dd>
                    <dt>{t('元音基频标准差')}</dt>
                    <dd>{format(pitchSpread, ' Hz')}</dd>
                    <dt>{t('渐强首尾电平差')}</dt>
                    <dd>{format(rampChange, ' dB')}</dd>
                    <dt>{t('/s/ 高频能量占比（≥4 kHz）')}</dt>
                    <dd>{format(highShare, '%')}</dd>
                    <dt>{t('停顿时噪声门迹象')}</dt>
                    <dd>{gated === null ? '—' : t(gated ? '疑似' : '未发现')}</dd>
                </dl>
                <p>{t('信噪比由元音和安静段估算。削波按幅度 ≥0.999 统计。破折号表示数据不足。')}</p>
                <p>{t('结果仅供参考。频响平坦度需参考声源，无法仅凭人声确认压缩或自动增益。')}</p>
            </section>
        </>
    );
}

interface AssessmentProps {
    busy: boolean;
    deviceId: string;
}

function Assessment({ busy, deviceId }: AssessmentProps) {
    const [running, setRunning] = useState(false);
    const [progress, setProgress] = useState<Progress>();
    const [info, setInfo] = useState<CaptureInfo>();
    const [report, setReport] = useState<QualityReport>();
    const [error, setError] = useState('');
    const cancel = useRef<() => void>();
    useLayoutEffect(() => () => cancel.current?.(), []);

    function start() {
        setInfo(undefined);
        setProgress(undefined);
        setReport(undefined);
        setError('');
        setRunning(true);
        cancel.current = startQualityCheck(
            deviceId,
            setInfo,
            setProgress,
            (result) => {
                setReport(result);
                setRunning(false);
            },
            (message) => {
                setError(message);
                setRunning(false);
            }
        );
    }

    const current = progress && stages[progress.stage];
    const next = progress && stages[progress.stage + 1];
    const instruction =
        progress && !next
            ? t(Math.ceil(progress.remaining / 2) % 2 === 0 ? '请说话' : '请停顿')
            : t(current?.title ?? '准备开始');
    return (
        <>
            <ScrollArea
                label={t('录音质量检测')}
                key={running ? 'run' : report ? 'result' : 'intro'}
            >
                {running ? (
                    <div className="quality-live">
                        {progress ? (
                            <>
                                <span>
                                    {progress.stage + 1} / {stages.length}
                                </span>
                                <h3 aria-live="polite">{instruction}</h3>
                                <strong>{Math.ceil(progress.remaining)} s</strong>
                                <progress
                                    value={(current?.duration ?? 3) - progress.remaining}
                                    max={current?.duration ?? 3}
                                />
                                <p>
                                    {next
                                        ? t('接下来') + ' · ' + t(next.title)
                                        : t(stages[progress.stage].title)}
                                </p>
                                <div className="input-level" aria-hidden="true">
                                    <div
                                        style={{
                                            width: Math.max(0, 100 + progress.rms / 0.9) + '%',
                                        }}
                                    />
                                </div>
                                <small>RMS · {format(progress.rms, ' dBFS')}</small>
                            </>
                        ) : (
                            <p role="status">{t('正在请求麦克风权限…')}</p>
                        )}
                    </div>
                ) : report ? (
                    <Results report={report} />
                ) : (
                    <>
                        <p>
                            {t('请固定麦克风距离，关闭外放。准备 3 秒后按提示连续完成以下动作。')}
                        </p>
                        <ol className="quality-steps">
                            {stages.map(({ title, duration }) => (
                                <li key={title}>
                                    {t(title)} <span>{duration} s</span>
                                </li>
                            ))}
                        </ol>
                        <p>{t('音频仅在本机分析，完成后丢弃，不会加入播放列表。')}</p>
                    </>
                )}
                {info && <CaptureSettings info={info} />}
            </ScrollArea>
            {(busy || error) && (
                <p className="quality-warning" role="alert">
                    {busy ? t('请先停止录音或播放，等待音频加载完成。') : error}
                </p>
            )}
            {running ? (
                <button
                    className="button danger"
                    onClick={() => {
                        cancel.current?.();
                        setRunning(false);
                        setInfo(undefined);
                    }}
                >
                    {t('取消检测')}
                </button>
            ) : (
                <button className="button primary" disabled={busy} onClick={start}>
                    <MicNoneIcon />
                    {t(report || error ? '重新检测' : '开始检测')}
                </button>
            )}
        </>
    );
}

export default function AboutDialog({
    busy,
    deviceId,
    onClose,
}: AssessmentProps & { onClose: () => void }) {
    const dialog = useRef<HTMLDialogElement>(null);
    const [testing, setTesting] = useState(false);
    const title = t(testing ? '录音质量检测' : '关于 Spectro Pro');
    useLayoutEffect(() => {
        const node = dialog.current!;
        node.showModal();
        node.addEventListener('cancel', onClose);
        return () => {
            node.removeEventListener('cancel', onClose);
            node.close();
        };
    }, [onClose]);
    return (
        <dialog
            ref={dialog}
            className="about-dialog"
            aria-labelledby="about-title"
            onClick={(event) => {
                if (event.target === event.currentTarget) onClose();
            }}
        >
            <div className="about-body">
                <header>
                    {testing && (
                        <button aria-label={t('返回关于页')} onClick={() => setTesting(false)}>
                            <ArrowBackIcon />
                        </button>
                    )}
                    <h2 id="about-title">{title}</h2>
                    <button aria-label={t('关闭')} onClick={onClose}>
                        <CloseIcon />
                    </button>
                </header>
                {testing ? (
                    <Assessment busy={busy} deviceId={deviceId} />
                ) : (
                    <ScrollArea label={title}>
                        <About open={() => setTesting(true)} />
                    </ScrollArea>
                )}
            </div>
        </dialog>
    );
}
