// The spectra behind the tile grid.
//
// With a VFO's spectrum switched on in the VFOs panel, it gets a tile of its
// own beside the main spectrum (components/SpectrumGrid.jsx). Each tile needs
// its own view of the band, so each needs its own spectrum socket: the main one
// (vfo 0, RadioContext's SpectrumConnection, unchanged) and up to N-1 more —
// the same N that says how many VFOs may be heard, the `vfos` of /connection.
// The server admits the extras only beside a live main spectrum; see
// session_secondary_spectrum.go.
//
// THE ONE RULE everything here follows: connection 0 always shows the active
// VFO. RadioContext, the zoom actions, the idle throttle, the hidden-tab pause,
// timeshift and every panel that reads "the spectrum" mean connection 0 and
// carry on meaning it — none of them had to learn about tiles. What moves is
// which tile draws it.
//
// So a press on another tile — which makes that VFO the active one — is a swap.
// The tile being left takes over the connection the clicked tile was using, and
// the clicked tile takes connection 0; each connection is told to show the view
// its new tile was already showing, so neither picture changes. In between, a
// connection is still sending the old view, and a tile holds its frames until
// the server has answered (see gateOpens in lib/spectrumTiles.js for why a
// stray frame would cost the whole waterfall, not one row).
//
// Lanes are connections 1..N-1, made once per index and kept: a connection
// registers itself with the wake watcher for the life of the page
// (socket-health.js reviveOnWake never lets go), so one per tile would leak a
// connection per toggle.
//
// What it follows:
//
//   enabled     whether a grid is on screen at all. Off — the phone layout, or
//               nothing mounted yet — there is one tile and no extra socket.
//   main state  extras connect only while connection 0 is open, one at a time
//               STAGGER_MS apart behind it (the server's connection rate limit
//               allows a burst of four a second per IP, and the main sockets
//               and any listening VFOs have spent some of it). When connection
//               0 is closed on purpose — paused, idle, a hidden tab, the
//               receiver off — the extras close too, and reopen behind it.
//   main tuning what the active tile marks, and what a listening VFO is heard
//               as, so its tile's passband is the one in your ears.
//   the store   which VFOs have tiles, and which is active (lib/vfos.js).
//   the limit   how many tiles there may be.
//   main rate   the idle throttle's poll divisor, mirrored onto every extra.
//
// A tile's VFO moving — a listening VFO tuned from a control surface, a slot
// edited in the panel — moves its view the way the main spectrum's follows the
// dial: only when the passband would leave the picture.
//
// Errors stay here, per tile, like the listening VFOs': a refused tile must
// not end the session the operator is using. "This receiver allows N VFOs" is
// the one refusal worth stopping for; anything else is retried by the
// connection's own backoff.

import { Emitter } from './emitter.js';
import { SpectrumConnection } from './spectrum-connection.js';
import { getSpectrumVfoLimit, getVfoLimit, onSpectrumVfoLimit, onVfoLimit } from './session.js';
import {
    cleanSlot, getVfos, onVfosChanged, setViewOwner, tileVfos,
} from '../lib/vfos.js';
import {
    assignKeys, gateOpens, needsGate, sameView, startView, tileTuning, viewOf,
} from '../lib/spectrumTiles.js';
import { needsRecenter } from '../lib/zoom.js';

/** Gap between one extra connection and the next. */
export const STAGGER_MS = 400;

/** How long after connection 0 opens the first extra may follow it. */
export const FIRST_DELAY_MS = 600;

/** Longest a tile holds its frames waiting for the server to move its view. */
export const GATE_MS = 2500;

/** Pacing of a tile's view following its VFO — the main spectrum's own pan pace. */
export const FOLLOW_MS = 120;

const LIMIT_RE = /allows \d+ vfo/i;
const PREFIX_RE = /^failed to create spectrum session:\s*/i;

const sameTuning = (a, b) => (!a && !b) || (!!a && !!b
    && a.frequency === b.frequency && a.mode === b.mode
    && a.bandwidthLow === b.bandwidthLow && a.bandwidthHigh === b.bandwidthHigh);

/**
 * What one tile draws from: a connection's frames and view, held back across a
 * swap, plus the tuning the tile marks. Stable for the life of the tile, so a
 * component subscribes once and the engine moves the connection under it.
 *
 * Events: 'frame' (as the connection's), 'view' (its settled view), 'tuning',
 * 'state' (the connection's), 'open' (a hold released).
 */
export class TileFeed extends Emitter {
    constructor(id, { timers, now } = {}) {
        super();
        this.id = id;
        this.conn = null;
        this.view = null;
        this.gate = null;
        this.tuning = null;
        this.connState = 'idle';
        this.refused = null;
        this.timers = timers || { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t) };
        this.now = now || (() => Date.now());
        this._offs = [];
        this._gateTimer = null;
    }

    /**
     * Draw from `conn` from now on. With `gate` ({from, to}), hold its frames
     * until it reports a view that is not `from` or is `to`, or GATE_MS passes.
     */
    attach(conn, gate = null) {
        this.detach();
        this.conn = conn;
        if (!conn) return;
        this.connState = conn.state || 'idle';
        if (gate && needsGate(gate.from, gate.to)) {
            this.gate = { from: gate.from, to: gate.to };
            this._gateTimer = this.timers.set(() => {
                this._gateTimer = null;
                if (this.conn === conn && this.gate) this._open(viewOf(conn));
            }, GATE_MS);
        } else if (gate && gate.to && !gate.from) {
            // A connection that has not reported a view for this tile yet — a
            // fresh one, or one reused from another tile and still carrying
            // that tile's numbers. Its first config is this tile's.
            this.gate = { from: null, to: gate.to, fresh: true };
            this._gateTimer = this.timers.set(() => {
                this._gateTimer = null;
                if (this.conn === conn && this.gate) this._open(viewOf(conn));
            }, GATE_MS);
        } else {
            this.gate = null;
            const v = viewOf(conn);
            if (v) this._setView(v);
        }
        this._offs.push(
            conn.on('config', (cfg) => this._onConfig(cfg)),
            conn.on('frame', (f) => { if (!this.gate) this.emit('frame', f); }),
            conn.on('state', (s) => { this.connState = s; this.emit('state', s); }),
        );
    }

    detach() {
        for (const off of this._offs) { try { off(); } catch (e) { /* ignore */ } }
        this._offs = [];
        if (this._gateTimer) { this.timers.clear(this._gateTimer); this._gateTimer = null; }
        this.gate = null;
        this.conn = null;
    }

    /** Whether frames are being held just now. */
    get holding() { return !!this.gate; }

    /** The view the frames now arriving were taken in, for the waterfall's alignment. */
    binsView() {
        const c = this.conn;
        return c ? { centre: c.centerFreq, span: c.span } : null;
    }

    /** Why the server will not stream this tile, or null. Announced as a state change. */
    setRefused(message) {
        const m = message || null;
        if (m === this.refused) return;
        this.refused = m;
        this.emit('state', this.connState);
    }

    setTuning(t) {
        if (sameTuning(this.tuning, t)) return;
        this.tuning = t;
        this.emit('tuning', t);
    }

    _onConfig(cfg) {
        const v = viewOf(cfg);
        if (this.gate) {
            if (this.gate.fresh ? !!v : gateOpens(this.gate, v)) this._open(v);
            return;
        }
        if (v) this._setView(v);
    }

    _open(v) {
        if (this._gateTimer) { this.timers.clear(this._gateTimer); this._gateTimer = null; }
        this.gate = null;
        if (v) this._setView(v);
        this.emit('open');
    }

    _setView(v) {
        const was = this.view;
        if (was && sameView(was, v) && was.binCount === v.binCount
            && was.rateDivisor === v.rateDivisor
            && was.defaultBinBandwidth === v.defaultBinBandwidth) return;
        this.view = v;
        this.emit('view', v);
    }
}

export class SpectrumTiles extends Emitter {
    /**
     * `main` is connection 0. Everything else is injectable for the tests; the
     * defaults are the page's own.
     */
    constructor(main, {
        makeConnection = (vfo) => new SpectrumConnection({ vfo }),
        store = { get: getVfos, on: onVfosChanged },
        // How many tiles there may be: the server's spectrum feed count, which
        // is 1 on a server that cannot carry more (session.js).
        limit = { get: getSpectrumVfoLimit, on: onSpectrumVfoLimit },
        // How many VFOs may be heard, which decides what a listening VFO's
        // tile marks (tileTuning). The same figure on a server with tiles.
        audioLimit = { get: getVfoLimit, on: onVfoLimit },
        timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id) },
        now = () => Date.now(),
        viewOwner = setViewOwner,
    } = {}) {
        super();
        this.main = main;
        this.makeConnection = makeConnection;
        this.store = store;
        this.limitSource = limit;
        this.audioLimit = audioLimit;
        this.timers = timers;
        this.now = now;
        this.viewOwner = viewOwner;
        this.enabled = false;
        this.mainTuning = null;
        // id -> {id, feed, lane}. lane 0 is `main`.
        this.tiles = new Map();
        // index (1..N-1) -> {index, conn, tileId, startView, refused, offs}
        this.lanes = new Map();
        this.keyState = { keys: {}, active: null, next: 0 };
        // The last view each VFO's tile showed, for a tile shown again.
        this.views = new Map();
        this.queue = [];
        this.queueTimer = null;
        this.mainOpenAt = -Infinity;
        this.lastConnectAt = -Infinity;
        this.follow = new Map(); // index -> {at, timer}
        const state = store.get();
        this.active = state.active;
        this._addTile(state.active, 0);
        this._offs = [
            store.on(() => this._sync()),
            limit.on(() => { this._clearRefusals(); this._sync(); }),
            audioLimit.on(() => this._refreshTuning()),
            main.on('state', (s) => this._onMainState(s)),
            main.on('config', (cfg) => this._onMainConfig(cfg)),
        ];
        this._sync();
    }

    destroy() {
        for (const off of this._offs) { try { off(); } catch (e) { /* ignore */ } }
        this.setEnabled(false);
        for (const t of this.tiles.values()) t.feed.detach();
    }

    // ---- inputs -------------------------------------------------------------

    /** Whether a grid is on screen. Off, there is one tile and no extra socket. */
    setEnabled(on) {
        const next = !!on;
        if (next === this.enabled) return;
        this.enabled = next;
        this.viewOwner(next ? (id) => this._ownsView(id) : null);
        this._sync();
    }

    /** The main receiver's tuning, as RadioContext has it. */
    update({ tuning } = {}) {
        if (tuning && !sameTuning(this.mainTuning, tuning)) {
            this.mainTuning = {
                frequency: tuning.frequency,
                mode: tuning.mode,
                bandwidthLow: tuning.bandwidthLow,
                bandwidthHigh: tuning.bandwidthHigh,
            };
            this._refreshTuning();
        }
    }

    // ---- outputs ------------------------------------------------------------

    /** The tiles in grid order (A–D), each {id, key, active, feed}. */
    snapshot() {
        const out = [];
        const order = ['A', 'B', 'C', 'D'];
        for (const id of order) {
            const t = this.tiles.get(id);
            if (!t) continue;
            out.push({
                id,
                key: this.keyState.keys[id] || id,
                active: id === this.active,
                feed: t.feed,
            });
        }
        return { enabled: this.enabled, active: this.active, tiles: out };
    }

    // ---- the reconcile ------------------------------------------------------

    _limit() {
        const n = Number(this.limitSource.get());
        return Number.isInteger(n) && n >= 1 ? n : 1;
    }

    _audioLimit() {
        const n = Number(this.audioLimit.get());
        return Number.isInteger(n) && n >= 1 ? n : 1;
    }

    _sync() {
        const state = this.store.get();
        const limit = this._limit();
        const active = state.active;
        const ids = this.enabled ? tileVfos(state, limit) : [active];

        if (this.active !== active) {
            this._switchActive(this.active, active, ids);
            this.active = active;
        }

        // Gone: switched off, past the limit, or the slot cleared.
        for (const id of Array.from(this.tiles.keys())) {
            if (id === active || ids.includes(id)) continue;
            this._removeTile(id);
        }
        // A lane past a lowered limit has an index the server will refuse.
        for (const t of this.tiles.values()) {
            if (t.lane > 0 && t.lane >= limit) {
                this._releaseLane(t.lane);
                t.lane = null;
            }
        }
        for (const id of ids) {
            const t = this.tiles.get(id);
            if (!t) this._addTile(id, id === active ? 0 : null);
            else if (id !== active && t.lane == null) this._giveLane(t);
        }

        this.keyState = assignKeys(this.keyState, ids, active);
        this._refreshTuning();
        this._pump();
        this.emit('change', this.snapshot());
    }

    /**
     * The active VFO moved from `from` to `to`. Connection 0 goes to `to`'s
     * tile; `from`'s tile, if it stays, takes the connection `to` had (or a
     * new one), each showing the view its tile already had.
     */
    _switchActive(from, to, ids) {
        const tFrom = this.tiles.get(from);
        const tTo = this.tiles.get(to);
        const vFrom = viewOf(this.main);
        if (vFrom) this.views.set(from, vFrom);
        const keepFrom = !!tFrom && ids.includes(from);

        if (tTo && tTo.lane > 0) {
            // A switch is a retune, and TimeshiftWatch takes a retune back to
            // live — but a render later, and not at all where the two VFOs are
            // tuned alike. Connection 0 is about to become this tile's, and a
            // replay carrying on would paint the recorded band of the VFO
            // being left into its waterfall.
            const ts = this.main.timeshift;
            if (ts && ts.replaying && typeof ts.goLive === 'function') ts.goLive();
            const k = tTo.lane;
            const lane = this.lanes.get(k);
            // What the lane is showing, or about to: its last config, or the
            // view its socket is opening at while it has not reported one.
            const laneView = lane ? (viewOf(lane.conn) || lane.connectView || null) : null;
            const vTo = tTo.feed.view || laneView;
            tTo.lane = 0;
            tTo.feed.attach(this.main, vTo ? { from: vFrom, to: vTo } : null);
            tTo.feed.setRefused(null);
            if (vTo && !sameView(vFrom, vTo)) {
                this.main.setView(vTo.centerFreq, vTo.binBandwidth);
                this._steer(vTo);
            }
            if (keepFrom) {
                tFrom.lane = k;
                if (lane) {
                    lane.tileId = from;
                    lane.startView = vFrom
                        ? { frequency: vFrom.centerFreq, binBandwidth: vFrom.binBandwidth }
                        : lane.startView;
                    // Held against what the lane shows now, so the first
                    // config of a socket still opening — at the other tile's
                    // view — is not taken for this one's.
                    tFrom.feed.attach(lane.conn, vFrom ? { from: laneView, to: vFrom } : null);
                    // A lane the server refused stays refused for its new tile.
                    tFrom.feed.setRefused(lane.refused);
                    if (vFrom && !sameView(vFrom, laneView)) {
                        // Queued rather than lost while the lane is down: setView
                        // replays on the next open.
                        lane.conn.setView(vFrom.centerFreq, vFrom.binBandwidth);
                    }
                }
            } else {
                this._releaseLane(k);
            }
            return;
        }

        // `to` had no tile of its own, so there is no view to bring: selectVfo
        // recalls the slot's onto connection 0 as it always has.
        if (tTo) tTo.lane = 0;
        else this._addTile(to, 0);
        this.tiles.get(to).feed.attach(this.main, null);
        if (keepFrom) {
            tFrom.lane = null;
            this._giveLane(tFrom, vFrom);
        }
    }

    _addTile(id, lane) {
        const feed = new TileFeed(id, { timers: this.timers, now: this.now });
        feed.on('view', (v) => this.views.set(id, v));
        const t = { id, feed, lane: null };
        this.tiles.set(id, t);
        if (lane === 0) {
            t.lane = 0;
            feed.attach(this.main, null);
        } else {
            this._giveLane(t);
        }
        return t;
    }

    _removeTile(id) {
        const t = this.tiles.get(id);
        if (!t) return;
        if (t.feed.view) this.views.set(id, t.feed.view);
        if (t.lane > 0) this._releaseLane(t.lane);
        t.feed.detach();
        this.tiles.delete(id);
    }

    /** Give tile `t` a free extra connection, at `view` if given. */
    _giveLane(t, view = null) {
        const limit = this._limit();
        let k = 0;
        for (let i = 1; i < limit; i++) {
            const lane = this.lanes.get(i);
            if (!lane || lane.tileId == null) { k = i; break; }
        }
        if (!k) {
            // None free yet — the reconcile frees lanes after it has moved the
            // active one, and comes back for this tile. Until then it draws
            // nothing rather than whatever it was attached to before.
            t.feed.detach();
            return;
        }
        let lane = this.lanes.get(k);
        if (!lane) {
            lane = {
                index: k, conn: this.makeConnection(k), tileId: null, startView: null, refused: null, connectView: null,
            };
            lane.offs = [
                lane.conn.on('error', (e) => this._onLaneError(lane, e)),
                lane.conn.on('state', () => this.emit('change', this.snapshot())),
            ];
            this.lanes.set(k, lane);
        }
        lane.tileId = t.id;
        lane.refused = null;
        t.lane = k;
        t.feed.setRefused(null);
        const state = this.store.get();
        const sv = view
            ? { frequency: view.centerFreq, binBandwidth: view.binBandwidth }
            : startView(
                tileTuning(state, t.id, this.mainTuning, this._audioLimit()),
                this.views.get(t.id),
                (cleanSlot(state.slots && state.slots[t.id]) || {}).binBandwidth,
                viewOf(this.main),
            );
        lane.startView = sv;
        const to = sv ? { centerFreq: sv.frequency, binBandwidth: sv.binBandwidth } : null;
        if (lane.conn.connected) {
            // Reused while still open — only after a lowered limit freed one
            // mid-flight. Move it rather than reconnect.
            t.feed.attach(lane.conn, to ? { from: viewOf(lane.conn), to } : null);
            if (sv && sv.binBandwidth > 0) lane.conn.setView(sv.frequency, sv.binBandwidth);
        } else {
            t.feed.attach(lane.conn, to ? { from: null, to } : null);
            this._enqueue(lane);
        }
    }

    _releaseLane(k) {
        const lane = this.lanes.get(k);
        if (!lane) return;
        lane.tileId = null;
        lane.connectView = null;
        this.queue = this.queue.filter((l) => l !== lane);
        const f = this.follow.get(k);
        if (f && f.timer) this.timers.clear(f.timer);
        this.follow.delete(k);
        lane.conn.disconnect();
        // The connection is kept for the next tile to use this index, and it
        // would carry this tile's view into it: the next tile's first config
        // must be one the server sends, not a rate change echoing these
        // numbers. Zero is "no view" to viewOf.
        lane.conn.centerFreq = 0;
        lane.conn.binBandwidth = 0;
        lane.conn.pendingView = null;
    }

    // ---- connecting ---------------------------------------------------------

    _mainOpen() {
        return this.main.state === 'open';
    }

    _enqueue(lane) {
        if (!this.queue.includes(lane)) this.queue.push(lane);
    }

    _onMainState(s) {
        if (s === 'open') {
            this.mainOpenAt = this.now();
            for (const t of this.tiles.values()) {
                if (t.lane > 0) {
                    const lane = this.lanes.get(t.lane);
                    if (lane && !lane.conn.ws && !lane.conn.opening && !lane.refused) this._enqueue(lane);
                }
            }
            this._pump();
        } else if (s === 'idle' || s === 'rejected') {
            // Closed on purpose, or refused outright: the extras have nothing
            // to stand beside. A blip — connecting, reconnecting — is left
            // alone: the server keeps them through a primary reconnect.
            this.queue = [];
            if (this.queueTimer) { this.timers.clear(this.queueTimer); this.queueTimer = null; }
            for (const lane of this.lanes.values()) {
                if (lane.conn.ws || lane.conn.opening || lane.conn.reconnectTimer) lane.conn.disconnect();
            }
        }
        this.emit('change', this.snapshot());
    }

    _pump() {
        if (this.queueTimer || !this.queue.length) return;
        if (!this.enabled || !this._mainOpen()) return;
        const now = this.now();
        const wait = Math.max(0,
            this.mainOpenAt + FIRST_DELAY_MS - now,
            this.lastConnectAt + STAGGER_MS - now);
        if (wait > 0) {
            this.queueTimer = this.timers.set(() => { this.queueTimer = null; this._pump(); }, wait);
            return;
        }
        const lane = this.queue.shift();
        if (lane && lane.tileId != null && !lane.conn.ws && !lane.conn.opening) {
            this.lastConnectAt = now;
            // The idle throttle's divisor goes up front: a fresh socket starts
            // at full rate and re-sends whatever it was last asked for on open.
            lane.conn.rateDivisor = this.main.rateDivisor || 1;
            // Where the tile is now, if it has been anywhere: a tile that
            // followed its VFO and was then paused comes back where it was,
            // not where it started.
            const t = this.tiles.get(lane.tileId);
            const v = t && t.lane === lane.index ? t.feed.view : null;
            const sv = v ? { frequency: v.centerFreq, binBandwidth: v.binBandwidth } : lane.startView;
            const asked = sv && sv.frequency > 0 ? sv : undefined;
            // The view this socket opens at, until it reports one (_switchActive).
            lane.connectView = asked && asked.binBandwidth > 0
                ? { centerFreq: asked.frequency, binBandwidth: asked.binBandwidth }
                : null;
            lane.conn.connect(asked);
        }
        if (this.queue.length) this._pump();
    }

    _onLaneError(lane, e) {
        // The server's wording is "Failed to create spectrum session: This
        // receiver allows N VFOs"; the tile and the notice say only the reason.
        const message = e && e.message ? String(e.message).replace(PREFIX_RE, '') : '';
        if (e && e.kind === 'server' && LIMIT_RE.test(message)) {
            lane.refused = message;
            const t = lane.tileId != null ? this.tiles.get(lane.tileId) : null;
            if (t) t.feed.setRefused(message);
            this.queue = this.queue.filter((l) => l !== lane);
            lane.conn.disconnect();
            this.emit('refused', { id: lane.tileId, message });
            this.emit('change', this.snapshot());
        }
    }

    _clearRefusals() {
        for (const lane of this.lanes.values()) lane.refused = null;
        for (const t of this.tiles.values()) t.feed.setRefused(null);
    }

    /**
     * Say on connection 0 which view it has just been asked for, until the
     * server confirms it. selectVfo tunes the receiver straight after the
     * swap, and RadioContext's follow-the-dial would otherwise judge the new
     * frequency against the view the connection still reports — the band
     * being left, where it is always off screen — and send a recentre on top
     * of the tile's own view. `steered` is read there in place of the
     * connection's centre and span while it lasts; nothing else sets it, so
     * without tiles the follow is exactly what it was.
     */
    _steer(v) {
        const count = this.main.binCount || 0;
        this.main.steered = {
            centerFreq: v.centerFreq,
            span: count > 0 ? v.binBandwidth * count : 0,
            binBandwidth: v.binBandwidth,
            until: this.now() + GATE_MS,
        };
    }

    _onMainConfig(cfg) {
        // The view asked for has arrived — or something else has, which is the
        // server's answer either way. Only a config naming the old view (a rate
        // change, a status repeat) leaves it standing, and the deadline ends it.
        const st = this.main.steered;
        if (st) {
            const v = viewOf(cfg);
            if (this.now() >= st.until || (v && sameView(v, st))) this.main.steered = null;
        }
        const d = (cfg && cfg.rateDivisor) || 1;
        for (const lane of this.lanes.values()) {
            if (lane.tileId == null || lane.conn.rateDivisor === d) continue;
            if (lane.conn.connected) lane.conn.setRate(d);
            else lane.conn.rateDivisor = d;
        }
    }

    // ---- what each tile marks, and following it -----------------------------

    _refreshTuning() {
        const state = this.store.get();
        const limit = this._audioLimit();
        for (const t of this.tiles.values()) {
            const tuning = tileTuning(state, t.id, this.mainTuning, limit);
            t.feed.setTuning(tuning);
            if (t.lane > 0) this._follow(t, tuning);
        }
    }

    _follow(t, tuning) {
        const lane = this.lanes.get(t.lane);
        const v = t.feed.view;
        if (!lane || !tuning || !v || t.feed.holding || !lane.conn.connected) return;
        if (!needsRecenter(tuning, v.centerFreq, v.span)) return;
        const k = t.lane;
        const f = this.follow.get(k) || { at: -Infinity, timer: null };
        this.follow.set(k, f);
        const send = () => {
            f.timer = null;
            f.at = this.now();
            const cur = this.tiles.get(lane.tileId);
            const tt = cur && cur.feed.tuning;
            const vv = cur && cur.feed.view;
            if (!tt || !vv || !lane.conn.connected) return;
            if (needsRecenter(tt, vv.centerFreq, vv.span)) lane.conn.setView(tt.frequency, null);
        };
        if (f.timer) return;
        const wait = f.at + FOLLOW_MS - this.now();
        if (wait <= 0) send();
        else f.timer = this.timers.set(send, wait);
    }

    _ownsView(id) {
        const t = this.tiles.get(id);
        return !!(this.enabled && t && t.lane > 0 && t.feed.view);
    }
}

let instance = null;

/** The page's one engine, on RadioContext's spectrum connection. */
export function getSpectrumTiles(main) {
    if (!instance && main) instance = new SpectrumTiles(main);
    return instance;
}
