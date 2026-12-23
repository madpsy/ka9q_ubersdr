// Where each VFO being heard sits round the listener when they are in 3D.
//
// One answer for the two that need it: the engine, which makes the sound come
// from there (radio/subReceivers.js), and the view in the VFOs panel, which
// draws it (components/PlaceView.jsx).
//
// Left alone, a VFO stands where lib/vfoPan.js puts it, the same order and
// spread as the plain pan: hard left is directly left, the middle is straight
// ahead. Two, three and four VFOs come out at ±90°, ±90° and 0°, and ±90° and
// ±30°, which are layouts Brungart and Simpson tested ("Cocktail party
// listening in a dynamic multitalker environment", Perception & Psychophysics
// 69(1), 2007). One that has been dragged stands where it was left.
//
// CW is different, because a tone is not a voice:
//
//   No echo.  The room fills the gaps between the elements — at 25 wpm it is
//             only 2 to 5 dB below them — and moves the tone to the wrong side
//             as often as not.
//   ±45°.     Further round, a tone reaches the far ear about half a cycle late,
//             which is as much early as late. To 45° it is clear up to 900 Hz.
//             Its distance says nothing either, with no echo to say it.

import { HOME_M, NEAR_M } from './dsp/spatial.js';

export { HOME_M, NEAR_M };

/** Half the measured room's echoes: enough to be outside the head, and still clear. */
export const VOICE_ECHO = 0.5;
export const CW_LIMIT_DEG = 45;

const RAD = Math.PI / 180;
const round = (v) => Math.round(v * 1000) / 1000 || 0;
const at = (deg, m) => ({ x: round(m * Math.sin(deg * RAD)), y: round(m * Math.cos(deg * RAD)) });

/** Whether `mode` is placed as a tone. */
export function isTone(mode) {
    return mode === 'cwu' || mode === 'cwl';
}

/** `{x, y}` in metres brought within reach, or null for anything that is not one. */
export function cleanPlace(p) {
    if (!p || typeof p !== 'object' || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
    const d = Math.hypot(p.x, p.y);
    if (d < 0.01) return at(0, NEAR_M);
    const k = Math.max(NEAR_M, Math.min(HOME_M, d)) / d;
    return { x: round(p.x * k), y: round(p.y * k) };
}

/** Degrees from straight ahead, right positive. */
export function placeBearing({ x, y }) {
    return Math.atan2(x, y) / RAD;
}

/**
 * Where a VFO in `mode` is heard from: `{x, y, echo}`. `pan` is its place in
 * the spread, `place` where it has been dragged, if it has.
 */
export function placeFor({ pan = 0, place = null, mode }) {
    const own = cleanPlace(place);
    if (!isTone(mode)) return { ...(own || at(pan * 90, HOME_M)), echo: VOICE_ECHO };
    const deg = own ? placeBearing(own) : pan * CW_LIMIT_DEG;
    return { ...at(Math.max(-CW_LIMIT_DEG, Math.min(CW_LIMIT_DEG, deg)), HOME_M), echo: 0 };
}

/** A place in words: "45° left, 1.2 m". */
export function placeWords(p, mode) {
    const deg = Math.round(placeBearing(p));
    const side = Math.abs(deg) < 3 ? 'straight ahead' : Math.abs(deg) > 177 ? 'directly behind'
        : `${Math.abs(deg)}° ${deg < 0 ? 'left' : 'right'}${Math.abs(deg) > 95 ? ', behind' : ''}`;
    return isTone(mode) ? side : `${side}, ${Math.hypot(p.x, p.y).toFixed(1)} m`;
}
