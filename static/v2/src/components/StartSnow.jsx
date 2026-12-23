// Christmas on the start overlay: snow falling behind the card and gathering along the
// top of it, and a hat on its corner. 23rd to 26th December only — see isSnowDay.
//
// Mounted by StartOverlay and gone with it, so nothing here outlives the front door:
// once the receiver is running there is no canvas and no animation frame.

import React, { useEffect, useRef } from '../react.js';
import { COLUMN, CRYSTAL_FROM, DESIGNS, flakeCount, makeDrift, makeFlake, settleFlake, snowfall } from '../lib/snow.js';

// Longest step taken at once: a tab brought back after an hour carries on snowing
// rather than dropping an hour of it.
const MAX_STEP = 0.05;

// How much of the card's top edge the hat's fur covers.
const HAT = 58;

// One arm of each crystal, pointing up from the middle, in units of its length: lines as
// [x1, y1, x2, y2]. Each is mirrored and then repeated six times round.
const branch = (at, len) => [0, at, len * 0.87, at + len * 0.5];
const ARMS = [
    [branch(0.55, 0.34)],
    [branch(0.34, 0.26), branch(0.62, 0.3)],
    [branch(0.3, 0.42), branch(0.7, 0.2)],
    // A hexagon in the middle, and forked ends.
    [[0, 0.36, 0.312, 0.18], branch(0.72, 0.28)],
    // A star of short arms between the long ones.
    [[0, 0, 0.26, 0.45], branch(0.6, 0.32)],
];

/** A crystal drawn once, to be stamped wherever it is wanted. */
function crystal(design, r, dpr, colour) {
    const size = Math.ceil((r + 1.5) * 2);
    const el = document.createElement('canvas');
    el.width = el.height = Math.ceil(size * dpr);
    const c = el.getContext('2d');
    c.scale(dpr, dpr);
    c.translate(size / 2, size / 2);
    c.strokeStyle = colour;
    c.lineCap = 'round';
    c.lineWidth = Math.max(0.8, r * 0.12);
    c.beginPath();
    for (let i = 0; i < 6; i++) {
        c.moveTo(0, 0);
        c.lineTo(0, -r);
        for (const [x1, y1, x2, y2] of ARMS[design % ARMS.length]) {
            for (const side of [1, -1]) {
                c.moveTo(x1 * r * side, -y1 * r);
                c.lineTo(x2 * r * side, -y2 * r);
            }
        }
        c.rotate(Math.PI / 3);
    }
    c.stroke();
    return { el, size };
}

// Every crystal there can be, made as it is first needed: a design at a whole number of
// pixels, so its lines are drawn at the size they are seen.
function makeStamps(dpr) {
    const made = new Map();
    return (f, light) => {
        const r = Math.round(f.r);
        const key = (r * DESIGNS + f.design) * 2 + (light ? 1 : 0);
        // White on the light theme's pale overlay would not be seen at all.
        if (!made.has(key)) made.set(key, crystal(f.design, r, dpr, light ? '#7c9cc4' : '#ffffff'));
        return made.get(key);
    };
}

function draw(ctx, w, h, flakes, drift, card, light, stamp) {
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    if (card) {
        // Everywhere but the card, so a flake at its edge goes behind it.
        ctx.beginPath();
        ctx.rect(0, 0, w, h);
        ctx.rect(card.left, card.top, card.right - card.left, card.bottom - card.top);
        ctx.clip('evenodd');
    }
    ctx.fillStyle = '#ffffff';
    ctx.lineWidth = 1;
    for (const f of flakes) {
        ctx.globalAlpha = f.alpha;
        if (f.r >= CRYSTAL_FROM) {
            const { el, size } = stamp(f, light);
            ctx.save();
            ctx.translate(f.x, f.y);
            ctx.rotate(f.angle);
            ctx.drawImage(el, -size / 2, -size / 2, size, size);
            ctx.restore();
            continue;
        }
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fill();
        if (light) { ctx.strokeStyle = '#9db6d3'; ctx.stroke(); }
    }
    ctx.restore();
    if (!card) return;
    const { depth } = drift;
    const last = depth.length - 1;
    // Only as far as there is any: the ends are bare.
    let from = depth.findIndex((d) => d > 0.2);
    if (from < 0) return;
    let to = last;
    while (depth[to] <= 0.2) to--;
    from = Math.max(0, from - 1);
    to = Math.min(last, to + 1);
    // Stretched to the card exactly: a column is only about COLUMN wide.
    const dx = (card.right - card.left) / last;
    const top = (i) => card.top + 1 - depth[i];
    ctx.beginPath();
    ctx.moveTo(card.left + from * dx, card.top + 1);
    for (let i = from + 1; i <= to; i++) {
        const x = card.left + i * dx;
        ctx.quadraticCurveTo(x - dx, top(i - 1), x - dx / 2, (top(i - 1) + top(i)) / 2);
    }
    ctx.lineTo(card.left + to * dx, card.top + 1);
    ctx.closePath();
    const shade = ctx.createLinearGradient(0, card.top - 20, 0, card.top + 1);
    shade.addColorStop(0, '#ffffff');
    shade.addColorStop(1, light ? '#cfdded' : '#d5e3f3');
    ctx.fillStyle = shade;
    ctx.fill();
    if (light) { ctx.strokeStyle = 'rgba(110, 140, 180, 0.55)'; ctx.stroke(); }
}

/** The falling snow. `cardRef` is the card it lands on. */
export function StartSnow({ cardRef }) {
    const ref = useRef(null);
    useEffect(() => {
        const canvas = ref.current;
        const ctx = canvas && canvas.getContext('2d');
        if (!ctx) return undefined;
        const still = window.matchMedia('(prefers-reduced-motion: reduce)');
        let w = 0;
        let h = 0;
        let flakes = [];
        let drift = makeDrift(0);
        let driftW = 0;
        let stamp = null;
        let raf = 0;
        let last = 0;

        const frame = (now) => {
            raf = 0;
            // Asked every frame rather than on resize: the card also moves when the
            // overlay scrolls, and grows when the operator's description arrives.
            const el = cardRef.current;
            const card = el ? el.getBoundingClientRect() : null;
            if (canvas.clientWidth !== w || canvas.clientHeight !== h) {
                w = canvas.clientWidth;
                h = canvas.clientHeight;
                const dpr = Math.min(2, window.devicePixelRatio || 1);
                canvas.width = Math.round(w * dpr);
                canvas.height = Math.round(h * dpr);
                ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
                stamp = makeStamps(dpr);
                flakes = Array.from({ length: flakeCount(w, h) }, () => makeFlake(w, h, true));
            }
            if (card && Math.abs(card.width - driftW) > COLUMN) {
                driftW = card.width;
                drift = makeDrift(driftW, HAT);
            }
            const light = document.documentElement.dataset.theme === 'light';
            if (still.matches) {
                // No movement wanted: the scene without the falling.
                for (let i = 0; i < 1500; i++) settleFlake(drift, Math.random() * driftW, 2);
                draw(ctx, w, h, [], drift, card, light, stamp);
                return;
            }
            const dt = last ? Math.min(MAX_STEP, (now - last) / 1000) : 0;
            last = now;
            snowfall(flakes, drift, card, w, h, dt);
            draw(ctx, w, h, flakes, drift, card, light, stamp);
            raf = requestAnimationFrame(frame);
        };
        const kick = () => { if (!raf) raf = requestAnimationFrame(frame); };
        kick();

        // While it is animating these do nothing. With the motion off they are what
        // keeps the drift on the card.
        const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(kick);
        if (ro) { ro.observe(canvas); if (cardRef.current) ro.observe(cardRef.current); }
        window.addEventListener('scroll', kick, true);
        still.addEventListener('change', kick);
        return () => {
            cancelAnimationFrame(raf);
            if (ro) ro.disconnect();
            window.removeEventListener('scroll', kick, true);
            still.removeEventListener('change', kick);
        };
    }, [cardRef]);
    return <canvas ref={ref} className="startsnow" aria-hidden="true" />;
}

/** The hat, on the card's top right corner. */
export function SantaHat() {
    return (
        <svg className="starthat" viewBox="0 0 120 92" aria-hidden="true">
            <defs>
                <linearGradient id="starthat-red" x1="0" y1="0" x2="1" y2="1">
                    <stop offset="0" stopColor="#f0423f" />
                    <stop offset="1" stopColor="#a80f1c" />
                </linearGradient>
            </defs>
            {/* The cap, its point flopped over to the right. */}
            <path d="M14 70C18 40 36 10 64 8c22-1 36 14 43 36-11-9-19-11-25-9 8 10 12 22 13 35z" fill="url(#starthat-red)" />
            <path d="M82 35c-7-6-15-8-23-6M88 48c-6-5-12-7-18-7" fill="none" stroke="#7d0a15" strokeOpacity="0.45" strokeWidth="2.5" strokeLinecap="round" />
            <circle cx="107" cy="49" r="10" fill="#fff" />
            <path d="M100 55a10 10 0 0 0 15 0" fill="none" stroke="#c4d3e4" strokeWidth="2" strokeLinecap="round" />
            {/* The fur, over the cap's bottom edge. */}
            <path d="M12 64c6-5 11-1 15-3s9-4 14-1 10-2 15 0 10-3 15 0 11-1 15 1 11-1 14 4 2 13-3 16-9 2-14 4-10-1-15 1-10-1-15 0-10 1-15-1-11 1-16-2-13-2-15-8 0-8 5-11z" fill="#fff" />
            <path d="M12 80c5 4 10 2 15 4s10 0 15 1 10-1 15 0 10-2 15-1 10-1 14-2 9-1 13-4" fill="none" stroke="#c4d3e4" strokeWidth="2" strokeLinecap="round" />
        </svg>
    );
}
