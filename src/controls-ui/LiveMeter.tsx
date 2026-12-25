import React, { useEffect, useState } from 'react';
import ExpandMoreIcon from '@material-ui/icons/ExpandMore';
import { t } from '../i18n';
import { clamp, CLIPPING_THRESHOLD } from '../math-util';
import { amplitudeToDbfs } from '../waveform-render';

export type LevelReader = () => { rms: number; peak: number; hold: number } | null;
const format = (db: number) => (Number.isFinite(db) ? db.toFixed(1) : '−∞');
const position = (db: number) => `${clamp(1 + db / 60, 0, 1) * 100}%`;

export default function LiveMeter({ read }: { read: LevelReader }) {
    const [levels, setLevels] = useState(read);
    const [expanded, setExpanded] = useState(false);
    useEffect(() => {
        // Refresh only the meter. Peak detection covers the samples between ticks.
        const timer = window.setInterval(() => setLevels(read()), 80);
        return () => window.clearInterval(timer);
    }, [read]);

    const rms = amplitudeToDbfs(levels?.rms ?? 0);
    const peak = amplitudeToDbfs(levels?.peak ?? 0);
    const hold = amplitudeToDbfs(levels?.hold ?? 0);
    const status =
        levels && levels.hold >= CLIPPING_THRESHOLD
            ? 'clip'
            : hold >= -3
            ? 'warn'
            : Number.isFinite(rms)
            ? 'ok'
            : 'silent';
    const labels = { clip: '削波', warn: '接近削波', ok: '正常', silent: '无信号' };

    return (
        <button
            type="button"
            className={`live-meter ${status}`}
            aria-expanded={expanded}
            title={t(expanded ? '隐藏峰值' : '查看峰值')}
            onClick={() => setExpanded(!expanded)}
        >
            <span className="meter-title">{t('录音电平')}</span>
            <span className="meter-status">{t(labels[status])}</span>
            <span className="meter-rms">
                RMS <strong>{format(rms)}</strong> dBFS
            </span>
            <span className="meter-peak">
                Peak {expanded && <b>{format(peak)}</b>}
                {expanded && (
                    <>
                        Hold <b>{format(hold)}</b>
                    </>
                )}
                <ExpandMoreIcon aria-hidden="true" />
            </span>
            <span className="meter-gauge" aria-hidden="true">
                <span className="meter-track">
                    <span style={{ width: position(rms) }} />
                    {Number.isFinite(hold) && <i style={{ left: position(hold) }} />}
                </span>
                <span className="meter-ticks">
                    {[-60, -45, -30, -15, 0].map((mark) => (
                        <span key={mark}>{mark}</span>
                    ))}
                </span>
            </span>
        </button>
    );
}
