// The pure half of the spectrum tiles: the rules radio/spectrumTiles.js and
// components/SpectrumGrid.jsx follow, kept here where they can be tested
// without a socket or a canvas. Each one is a place where getting it subtly
// wrong would cost the operator something they can see — a waterfall wiped, a
// tile jumping across the grid, a picture of one band labelled as another.

import { MAX_FREQ, MIN_FREQ } from '../radio/constants.js';
import { clamp } from './format.js';
import {
    cleanSlot, isListening, listenEdges, listenOf, listenTuning, spectrumOn, tileVfos,
} from './vfos.js';

// --- which component draws which VFO ------------------------------------------
//
// Every tile is a SpectrumView, and a SpectrumView's waterfall is its history:
// unmount one and the last few minutes of that band are gone. React keeps a
// component for as long as its key holds, so the keys decide what survives.
//
// Keyed by VFO letter alone would be wrong in the commonest case of all — one
// tile, and the operator switching VFOs — where today's single spectrum simply
// carries on and lets the history slide to the new view. So a key is an opaque
// name handed out once, and:
//
//   * a VFO that had a tile keeps its key, whichever role it has now — so a
//     click that swaps two tiles' roles leaves both pictures where they were;
//   * a newly active VFO with no tile of its own inherits the key of the
//     active VFO it replaced, when that one's tile has gone — the single
//     spectrum carrying across a switch, exactly as it does without tiles;
//   * anything else is a new tile, with a new key.

/**
 * @param {{keys?: Object<string,string>, active?: string, next?: number}} prev
 * @param {string[]} tiles  the VFOs with a tile now (tileVfos)
 * @param {string} active   the active VFO now
 * @returns {{keys: Object<string,string>, active: string, next: number}}
 */
export function assignKeys(prev, tiles, active) {
    const was = (prev && prev.keys) || {};
    const prevActive = prev && prev.active;
    let next = (prev && Number.isInteger(prev.next)) ? prev.next : 0;
    const keys = {};
    const taken = new Set();
    for (const id of tiles) {
        if (was[id] && !taken.has(was[id])) {
            keys[id] = was[id];
            taken.add(was[id]);
        }
    }
    for (const id of tiles) {
        if (keys[id]) continue;
        const inherit = id === active && prevActive && prevActive !== id
            && !tiles.includes(prevActive) && was[prevActive] && !taken.has(was[prevActive]);
        if (inherit) {
            keys[id] = was[prevActive];
        } else {
            keys[id] = `t${next}`;
            next += 1;
        }
        taken.add(keys[id]);
    }
    return { keys, active, next };
}

// --- the grid -------------------------------------------------------------------
//
// One column until there is a reason for two: three tiles stack, four make a
// square, and either goes to two columns only when there is width for it. The
// other reason is height — a stack whose tiles would each be too short to read
// goes to two columns sooner, if the width allows. What "too short" means
// depends on what each tile shows: a split view needs a spectrum and a
// waterfall, either alone needs much less.

/** Narrowest a tile may be, in CSS px, before two columns are refused. */
export const MIN_TILE_W = 420;

/** Shortest a tile should be for each view mode, in CSS px. */
export const MIN_TILE_H = { split: 220, spectrum: 120, waterfall: 120 };

/**
 * @returns {{cols: number, rows: number, spanLast: boolean}} — spanLast when the
 *          last tile of an odd count should take both columns of its row.
 */
export function gridLayout(count, width, height, viewMode = 'split') {
    const n = Math.max(1, Math.floor(Number(count) || 1));
    if (n === 1) return { cols: 1, rows: 1, spanLast: false };
    const wide = Number(width) >= 2 * MIN_TILE_W;
    const minH = MIN_TILE_H[viewMode] || MIN_TILE_H.split;
    const tallEnough = Number(height) / n >= minH;
    const cols = wide && (n >= 4 || !tallEnough) ? 2 : 1;
    const rows = Math.ceil(n / cols);
    return { cols, rows, spanLast: cols === 2 && n % 2 === 1 };
}

// --- what a tile marks --------------------------------------------------------
//
// The tuning a tile draws its passband from. The active VFO's is the live
// receiver's. A listening VFO's is what it is being heard as — its own mode
// where that shares main's rate, main's otherwise, and its own filter — so the
// passband on its tile is the one in your ears. A parked VFO's is simply what
// its slot holds.

/** The tuning tile `id` marks, or null when the VFO holds nothing. */
export function tileTuning(state, id, mainTuning, limit) {
    if (!state) return null;
    if (id === state.active) return mainTuning || null;
    const slot = cleanSlot(state.slots && state.slots[id]);
    if (!slot) return null;
    if (mainTuning && isListening(state, id, limit)) {
        const heard = listenTuning(state, id, mainTuning);
        const edges = listenEdges(listenOf(state, id), heard);
        // heardTuning says how it is heard, not where: the frequency is the
        // slot's, which a listening VFO keeps live as it is tuned.
        return {
            frequency: slot.frequency,
            mode: heard.mode,
            bandwidthLow: edges.low,
            bandwidthHigh: edges.high,
        };
    }
    return {
        frequency: slot.frequency,
        mode: slot.mode,
        bandwidthLow: slot.bandwidthLow,
        bandwidthHigh: slot.bandwidthHigh,
    };
}

// --- views ----------------------------------------------------------------------

/** A connection's view as {centerFreq, binBandwidth, binCount, span}, or null before its first config. */
export function viewOf(c) {
    if (!c || !(c.centerFreq > 0) || !(c.binBandwidth > 0)) return null;
    const binCount = c.binCount || 0;
    return {
        centerFreq: c.centerFreq,
        binBandwidth: c.binBandwidth,
        binCount,
        span: c.span != null ? c.span : binCount * c.binBandwidth,
        defaultBinCount: c.defaultBinCount || 0,
        defaultBinBandwidth: c.defaultBinBandwidth || 0,
        rateDivisor: c.rateDivisor || 1,
    };
}

/**
 * Whether two views show the same thing: the same centre to the hertz and the
 * same zoom. Both come off the server, which rounds the centre and snaps the
 * zoom to its ladder, so anything finer than that is the same answer.
 */
export function sameView(a, b) {
    if (!a || !b) return false;
    const bw = Math.max(a.binBandwidth, b.binBandwidth);
    return Math.abs(a.centerFreq - b.centerFreq) < 1
        && Math.abs(a.binBandwidth - b.binBandwidth) <= bw * 1e-6;
}

// --- holding a tile's frames across a swap --------------------------------------
//
// When a click swaps two tiles' roles, each tile's picture moves to the other's
// connection — the main spectrum is always connection 0, and connection 0
// always shows the active VFO. Each connection is told to show its new tile's
// view, but until the server answers it is still sending the old one's, and a
// frame of band X landing on band Y's waterfall does not just leave a stripe:
// the waterfall re-aligns its whole history to the view each frame came from,
// and moving it to a band miles away and back throws all of it off the edge.
//
// So a tile holds its frames from the moment of the swap until its connection
// reports a view that is no longer the one it was showing — the server has
// moved — or is exactly the one asked for. A status the server sends for some
// other reason meanwhile (a poll-rate change) still names the old view, and
// keeps the hold. A view something else then moves on (the auto-recentre
// following the dial) still opens it: the history follows that like any pan.

/**
 * @param {{from: object|null, to: object|null}} gate  the view the connection
 *        was showing and the one asked of it
 * @param {object} cfg  a view the connection now reports
 */
export function gateOpens(gate, cfg) {
    if (!gate) return true;
    if (!cfg || !(cfg.centerFreq > 0) || !(cfg.binBandwidth > 0)) return false;
    if (gate.to && sameView(cfg, gate.to)) return true;
    return !gate.from || !sameView(cfg, gate.from);
}

/** Whether a swap needs a hold at all: not when the two views are already the same. */
export function needsGate(from, to) {
    return !!(from && to) && !sameView(from, to);
}

// --- where a new tile starts ---------------------------------------------------

/**
 * The view a tile connects at: the last view this tile had, if it has had one,
 * else centred on its VFO at the zoom its slot remembers — or the main
 * spectrum's zoom where the slot has none, so a new tile is as close as the
 * main one is rather than at full span.
 *
 * @returns {{frequency: number, binBandwidth: number}|null}
 */
export function startView(tuning, remembered, slotBinBandwidth, mainView) {
    if (remembered && remembered.centerFreq > 0 && remembered.binBandwidth > 0) {
        return { frequency: remembered.centerFreq, binBandwidth: remembered.binBandwidth };
    }
    if (!tuning || !(tuning.frequency > 0)) return null;
    const bw = slotBinBandwidth > 0
        ? slotBinBandwidth
        : (mainView && mainView.binBandwidth > 0 ? mainView.binBandwidth : 0);
    return {
        frequency: Math.round(clamp(tuning.frequency, MIN_FREQ, MAX_FREQ)),
        binBandwidth: bw,
    };
}

/**
 * What the VFOs panel's spectrum toggle says and allows on its row for `v`
 * ({id, active, empty}), with `limit` the server's spectrum feed count.
 *
 * Blocked for an unused VFO, which has nothing to show, and for one that
 * would go past the server's count while it is off — never while it is on, so
 * it can always be switched off again.
 */
export function spectrumToggle(vfos, v, limit) {
    const on = spectrumOn(vfos, v.id);
    const extras = tileVfos(vfos, limit).filter((id) => id !== vfos.active).length;
    const spare = Math.max(0, limit - 1);
    let blocked = null;
    if (v.empty) blocked = `VFO ${v.id} is unused — there is nothing to show yet`;
    else if (!on && !v.active && extras >= spare) blocked = `${extras} of ${spare} extra spectra in use on this receiver`;
    const title = blocked || (v.active
        ? (on
            ? `VFO ${v.id} keeps its spectrum when you switch to another VFO — click to let it go`
            : `Keep VFO ${v.id}'s spectrum on screen when you switch to another VFO`)
        : (on
            ? `Hide VFO ${v.id}'s spectrum`
            : `Show VFO ${v.id}'s spectrum beside the main one — click it there to switch to ${v.id}`));
    return { on, blocked, title };
}
