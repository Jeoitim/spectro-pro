import React, { useLayoutEffect, useRef } from 'react';

interface Props {
    children: React.ReactNode;
    label: string;
    className?: string;
    contentClassName?: string;
    contentRef?: React.Ref<HTMLDivElement>;
}

// Keep scrolling native (including touch inertia and keyboard navigation).
// Only the visual thumb and pointer hit area live outside the viewport.
export default function ScrollArea({
    children,
    label,
    className = '',
    contentClassName = '',
    contentRef,
}: Props) {
    const viewport = useRef<HTMLDivElement>(null);
    const rail = useRef<HTMLDivElement>(null);
    const thumb = useRef<HTMLDivElement>(null);
    const grabOffset = useRef(0);

    useLayoutEffect(() => {
        const view = viewport.current!;
        const track = rail.current!;
        const handle = thumb.current!;
        let timer: number;
        const update = () => {
            const height = view.clientHeight;
            const range = view.scrollHeight - height;
            track.hidden = range <= 1;
            view.tabIndex = track.hidden ? -1 : 0;
            if (track.hidden) return;
            const length = Math.min(height, Math.max(30, (height * height) / view.scrollHeight));
            const offset = Math.max(0, Math.min(1, view.scrollTop / range)) * (height - length);
            handle.style.height = length + 'px';
            handle.style.transform = 'translateY(' + offset + 'px)';
            track.classList.add('visible');
            window.clearTimeout(timer);
            timer = window.setTimeout(() => track.classList.remove('visible'), 1000);
        };
        const observer = new ResizeObserver(update);
        observer.observe(view);
        observer.observe(view.firstElementChild!);
        view.addEventListener('scroll', update);
        update();
        return () => {
            observer.disconnect();
            view.removeEventListener('scroll', update);
            window.clearTimeout(timer);
        };
    }, []);

    const move = (y: number) => {
        const view = viewport.current!;
        const travel = view.clientHeight - thumb.current!.offsetHeight;
        const offset = y - rail.current!.getBoundingClientRect().top - grabOffset.current;
        if (travel > 0)
            view.scrollTop = (offset / travel) * (view.scrollHeight - view.clientHeight);
    };

    return (
        <div className={'scroll-area ' + className}>
            <div className="scroll-view" ref={viewport} role="region" aria-label={label}>
                <div className={'scroll-content ' + contentClassName} ref={contentRef}>
                    {children}
                </div>
            </div>
            <div
                ref={rail}
                className="scroll-rail"
                aria-hidden="true"
                onPointerDown={(event) => {
                    if (event.button !== 0) return;
                    event.currentTarget.setPointerCapture(event.pointerId);
                    const rect = thumb.current!.getBoundingClientRect();
                    grabOffset.current =
                        event.target === thumb.current ? event.clientY - rect.top : rect.height / 2;
                    move(event.clientY);
                }}
                onPointerMove={(event) => {
                    if (event.currentTarget.hasPointerCapture(event.pointerId)) move(event.clientY);
                }}
                onWheel={(event) => {
                    viewport.current!.scrollTop += event.deltaY;
                }}
            >
                <div ref={thumb} />
            </div>
        </div>
    );
}
