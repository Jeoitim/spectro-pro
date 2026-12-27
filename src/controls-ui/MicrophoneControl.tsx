import React, { useCallback, useEffect, useRef, useState } from 'react';
import ExpandMoreIcon from '@material-ui/icons/ExpandMore';

import { listMicrophones, microphoneError, openMicrophone } from '../microphone';

const storageKey = 'spectro-pro.microphone.deviceId';
const defaultLabel = '跟随浏览器默认设置';
const unsupported = '请使用支持麦克风的浏览器并通过 HTTPS 或 localhost 打开';

function savedDevice() {
    try {
        return localStorage.getItem(storageKey) || '';
    } catch {
        return '';
    }
}

export function useMicrophones(recording: boolean) {
    const [deviceId, setDeviceId] = useState(savedDevice);
    const [inputs, setInputs] = useState<MediaDeviceInfo[] | null>(null);
    const [error, setError] = useState('');
    const [requesting, setRequesting] = useState(false);
    const revision = useRef(0);
    const refresh = useCallback(async () => {
        const request = ++revision.current;
        if (!navigator.mediaDevices?.enumerateDevices) {
            setError(unsupported);
            return;
        }
        try {
            const devices = await listMicrophones();
            if (request !== revision.current) return;
            setInputs(devices);
            setError('');
        } catch {
            if (request === revision.current) setError('无法获取设备列表，请重试');
        }
    }, []);

    useEffect(() => {
        if (recording) return;
        const devices = navigator.mediaDevices;
        refresh();
        devices?.addEventListener('devicechange', refresh);
        return () => {
            revision.current += 1;
            devices?.removeEventListener('devicechange', refresh);
        };
    }, [refresh, recording]);

    const requestAccess = async () => {
        setRequesting(true);
        try {
            // Keep the permission stream alive only while resolving device names.
            const stream = await openMicrophone('');
            try {
                await refresh();
            } finally {
                stream.getTracks().forEach((track) => track.stop());
            }
        } catch (err) {
            setError(microphoneError(err));
        } finally {
            setRequesting(false);
        }
    };

    const select = (id: string) => {
        setDeviceId(id);
        try {
            if (id) localStorage.setItem(storageKey, id);
            else localStorage.removeItem(storageKey);
        } catch {
            // Private browsing can limit persistence to this tab.
        }
    };
    const choices = (inputs || []).filter((input) => input.deviceId && input.deviceId !== 'default');
    const selected = choices.find((input) => input.deviceId === deviceId);
    const needsAccess = !inputs?.some((input) => input.deviceId && input.label);
    // A permission-filtered list can hide a connected device.
    const missing = !!deviceId && !selected && (!needsAccess || inputs?.length === 0) && !error;
    return {
        deviceId,
        choices,
        selected,
        missing,
        needsAccess,
        error,
        requesting,
        requestAccess,
        select,
        refresh,
    };
}

interface Props {
    mic: ReturnType<typeof useMicrophones>;
    tr: (text: string) => string;
    disabled: boolean;
    start: () => void;
    onSelect: () => void;
}

export function MicrophoneControl({ mic, tr, disabled, start, onSelect }: Props) {
    const [open, setOpen] = useState(false);
    const root = useRef<HTMLDivElement>(null);
    const toggle = useRef<HTMLButtonElement>(null);
    const locked = disabled || mic.requesting;
    useEffect(() => {
        if (!open) return;
        const closeOutside = (event: Event) => {
            if (event.target instanceof Node && !root.current?.contains(event.target))
                setOpen(false);
        };
        const escape = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setOpen(false);
                toggle.current?.focus();
            }
        };
        document.addEventListener('pointerdown', closeOutside);
        document.addEventListener('focusin', closeOutside);
        document.addEventListener('keydown', escape);
        return () => {
            document.removeEventListener('pointerdown', closeOutside);
            document.removeEventListener('focusin', closeOutside);
            document.removeEventListener('keydown', escape);
        };
    }, [open]);

    const choice = (id: string, label: string) => (
        <button
            key={id}
            className={mic.deviceId === id ? 'active' : ''}
            aria-pressed={mic.deviceId === id}
            disabled={locked}
            onClick={() => {
                mic.select(id);
                onSelect();
                setOpen(false);
                toggle.current?.focus();
            }}
        >
            <span>{label}</span>
        </button>
    );
    const current = mic.deviceId ? mic.selected?.label || tr('上次选择的麦克风') : tr(defaultLabel);
    return (
        <div className="mic-control" ref={root}>
            <button
                className="button primary mic-start"
                title={current}
                aria-label={tr('麦克风') + ' · ' + current}
                disabled={locked}
                onClick={() => {
                    setOpen(false);
                    start();
                }}
            >
                <span className="record-icon" />
                <span className="button-label">{tr('麦克风')}</span>
            </button>
            <button
                className="button primary mic-toggle"
                ref={toggle}
                disabled={disabled}
                title={tr('选择麦克风')}
                aria-label={tr('选择麦克风')}
                aria-expanded={open}
                aria-controls={open ? 'mic-options' : undefined}
                onClick={() => {
                    if (!open) mic.refresh();
                    setOpen(!open);
                }}
            >
                <ExpandMoreIcon aria-hidden="true" />
            </button>
            {open && !disabled && (
                <div
                    id="mic-options"
                    className="language-menu mic-options"
                    role="group"
                    aria-label={tr('输入设备')}
                >
                    <strong>{tr('输入设备')}</strong>
                    {choice('', tr(defaultLabel))}
                    {mic.choices.map((input, i) =>
                        choice(input.deviceId, input.label || tr('麦克风') + ' ' + (i + 1))
                    )}
                    {mic.missing && (
                        <small>{tr('所选麦克风已断开，请重新连接或选择其他设备')}</small>
                    )}
                    {mic.error && <small role="alert">{tr(mic.error)}</small>}
                    {mic.needsAccess && typeof navigator.mediaDevices?.getUserMedia === 'function' && (
                        <button
                            className="mic-access"
                            disabled={locked}
                            onClick={mic.requestAccess}
                        >
                            {tr(mic.requesting ? '正在请求麦克风权限…' : '授权并查看麦克风列表')}
                        </button>
                    )}
                </div>
            )}
        </div>
    );
}
