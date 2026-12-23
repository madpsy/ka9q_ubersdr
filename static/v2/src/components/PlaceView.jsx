// The VFOs being heard in 3D, seen from above, each one draggable round the
// listener's head. The VFOs panel shows it under its 3D switch.
//
// Straight ahead is up. A VFO nobody has moved stands on the rim, where
// lib/vfoPlace.js puts it; bringing one in towards the head leaves less of the
// room in it, not more volume. The lines ahead are as far round as CW goes, and
// are only there while a VFO is on CW.
//
// Dots rather than sliders because direction and distance are one gesture, and
// each is a control of its own: Tab reaches it and the arrow keys move it.

import React, { useEffect, useRef, useState } from '../react.js';
import { CW_LIMIT_DEG, HOME_M, cleanPlace, isTone, placeFor, placeWords } from '../lib/vfoPlace.js';

const REACH = 2.3;              // metres from the middle to the edge of the drawing
const STEP_M = 0.15;
// A move makes each ear a new filter, so not one per pointer event.
const SEND_MS = 70;
const KEYS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };

const edge = Math.sin((CW_LIMIT_DEG * Math.PI) / 180) * HOME_M;

/** Where a point of the drawing's box is, in metres round the head. Exported for the tests. */
export function pointAt(box, clientX, clientY) {
    const size = Math.min(box.width, box.height) || 1;
    return {
        x: ((clientX - box.left - box.width / 2) / size) * 2 * REACH,
        y: -((clientY - box.top - box.height / 2) / size) * 2 * REACH,
    };
}

/** Where a VFO in `mode` dropped at `p` is kept: within reach, and for CW within its limit. */
export function keptPlace(p, mode) {
    const { x, y } = placeFor({ place: cleanPlace(p), mode });
    return { x, y };
}

/**
 * @param vfos    [{id, colour, mode, place: {x, y}, moved}] — place as heard,
 *                `moved` when it was put there by hand.
 * @param onMove  (id, {x, y}, {lazy}) — lazy until the move is finished.
 * @param onReset () — every VFO back where the spread puts it.
 */
export default function PlaceView({ vfos, onMove, onReset }) {
    const svg = useRef(null);
    const drag = useRef(null);      // {id, mode, off, at, sent, timer}
    const [held, setHeld] = useState(null);     // {id, x, y} while dragging

    const send = (d, lazy) => {
        clearTimeout(d.timer);
        d.timer = null;
        d.sent = Date.now();
        onMove(d.id, d.at, { lazy });
    };
    // The panel can close mid-drag; the last place still counts.
    const finish = useRef(null);
    finish.current = () => {
        const d = drag.current;
        drag.current = null;
        if (d && d.at) send(d, false);
        else if (d) clearTimeout(d.timer);
    };
    useEffect(() => () => finish.current(), []);

    const down = (e, v) => {
        if (e.button) return;
        e.preventDefault();
        e.stopPropagation();
        const p = pointAt(svg.current.getBoundingClientRect(), e.clientX, e.clientY);
        drag.current = { id: v.id, mode: v.mode, off: { x: v.place.x - p.x, y: v.place.y - p.y }, at: null, sent: 0, timer: null };
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* it is gone already */ }
        if (e.currentTarget.focus) e.currentTarget.focus({ preventScroll: true });
    };
    const move = (e) => {
        const d = drag.current;
        if (!d) return;
        const p = pointAt(svg.current.getBoundingClientRect(), e.clientX, e.clientY);
        d.at = keptPlace({ x: p.x + d.off.x, y: p.y + d.off.y }, d.mode);
        setHeld({ id: d.id, ...d.at });
        const wait = d.sent + SEND_MS - Date.now();
        if (wait <= 0) send(d, true);
        else if (!d.timer) d.timer = setTimeout(() => send(d, true), wait);
    };
    const up = () => { finish.current(); setHeld(null); };
    const key = (e, v) => {
        const by = KEYS[e.key];
        if (!by) return;
        e.preventDefault();
        e.stopPropagation();
        // CW only goes round, so either pair of keys has to turn it.
        const to = isTone(v.mode)
            ? { x: v.place.x + STEP_M * (by[0] || Math.sign(-v.place.x) * by[1]), y: v.place.y }
            : { x: v.place.x + STEP_M * by[0], y: v.place.y + STEP_M * by[1] };
        onMove(v.id, keptPlace(to, v.mode), { lazy: false });
    };

    const tone = vfos.some((v) => isTone(v.mode));
    return (
        <div className="place">
            <svg
                ref={svg}
                className="place__view"
                viewBox={`${-REACH} ${-REACH} ${2 * REACH} ${2 * REACH}`}
                role="group"
                aria-label="Where each VFO is heard, from above"
            >
                <circle className="place__floor" r={HOME_M} />
                <circle className="place__ring" r={HOME_M / 2} />
                {tone && (
                    <path className="place__limit" d={`M ${-edge} ${-edge} L 0 0 L ${edge} ${-edge}`}>
                        <title>{'CW is kept between these lines: further round, a tone could be on either side'}</title>
                    </path>
                )}
                <text className="place__front" y={-1.32}>front</text>
                <path className="place__head" d="M -0.09 -0.27 L 0 -0.4 L 0.09 -0.27" />
                <ellipse className="place__head" cx={-0.29} rx={0.05} ry={0.09} />
                <ellipse className="place__head" cx={0.29} rx={0.05} ry={0.09} />
                <circle className="place__head" r={0.28} />
                {vfos.map((v) => {
                    const p = held && held.id === v.id ? held : v.place;
                    const words = placeWords(p, v.mode);
                    return (
                        <g
                            key={v.id}
                            className={`place__vfo${held && held.id === v.id ? ' is-held' : ''}`}
                            style={{ '--vfo-colour': v.colour, '--vfo-ink': v.ink || '#111' }}
                            transform={`translate(${p.x} ${-p.y})`}
                            tabIndex={0}
                            role="button"
                            aria-label={`VFO ${v.id}: ${words}. Arrow keys move it`}
                            onPointerDown={(e) => down(e, v)}
                            onPointerMove={move}
                            onPointerUp={up}
                            onPointerCancel={up}
                            onKeyDown={(e) => key(e, v)}
                        >
                            <title>{`VFO ${v.id}: ${words}`}</title>
                            <circle className="place__grab" r={0.4} />
                            <circle className="place__dot" r={0.23} />
                            <text className="place__id">{v.id}</text>
                        </g>
                    );
                })}
            </svg>
            <div className="place__foot">
                <span>{'Drag a VFO round your head. Headphones only.'}</span>
                {vfos.some((v) => v.moved) && (
                    <button
                        type="button"
                        className="place__reset"
                        title="Back to left to right by frequency"
                        onClick={onReset}
                    >
                        Put back
                    </button>
                )}
            </div>
        </div>
    );
}
