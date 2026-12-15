// Spectrum tiles: a spectrum and waterfall per VFO — lib/spectrumTiles.js (the
// rules), radio/spectrumTiles.js (the engine) and the store's half in
// lib/vfos.js.
//
// The sockets and the clock are faked, so what each connection was asked to do
// can be read back and the stagger and the hold are measured rather than
// waited out. The VFO store is the real one: the engine's whole job is to make
// the tiles match it.

const assert = require('assert');

const disk = new Map();
global.window = global;
global.localStorage = {
    getItem: (k) => (disk.has(k) ? disk.get(k) : null),
    setItem: (k, v) => { disk.set(k, String(v)); },
    removeItem: (k) => { disk.delete(k); },
};
global.sessionStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
global.location = { protocol: 'https:', host: 'sdr.test', search: '' };
if (!global.crypto) global.crypto = require('crypto').webcrypto;
let reply = {};
global.fetch = () => Promise.resolve({ status: 200, json: () => Promise.resolve(reply) });

const {
    SpectrumTiles, TileFeed, STAGGER_MS, FIRST_DELAY_MS, GATE_MS, FOLLOW_MS,
    MIN_TILE_W, MIN_TILE_H, assignKeys, gateOpens, gridLayout, needsGate, sameView, startView,
    spectrumToggle, tileTuning, viewOf,
    VFO_IDS, cleanSpectra, getVfos, loadVfos, selectFromTile, selectVfo, setViewOwner,
    setVfoSpectrum, setVfos, spectrumOn, tileVfos, withSpectrum,
    connectionCheck, getSpectrumVfoLimit, getVfoLimit, newSessionId, parseSpectrumVfoLimit,
} = require('./.build/spectrumtiles.cjs');

let pass = 0;
const t = (name, fn) => {
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n      ') : e)); process.exitCode = 1; }
};

// --- fakes -------------------------------------------------------------------

class FakeConn {
    constructor(vfo) {
        this.vfo = vfo;
        this.state = 'idle';
        this.ws = null;
        this.opening = false;
        this.reconnectTimer = null;
        this.centerFreq = 0;
        this.binBandwidth = 0;
        this.binCount = 0;
        this.defaultBinCount = 1024;
        this.defaultBinBandwidth = 29296.875;
        this.rateDivisor = 1;
        this.connects = [];
        this.views = [];
        this.rates = [];
        this.disconnects = 0;
        this.handlers = {};
    }

    on(ev, fn) {
        (this.handlers[ev] ||= new Set()).add(fn);
        return () => this.handlers[ev].delete(fn);
    }

    emit(ev, p) { for (const fn of Array.from(this.handlers[ev] || [])) fn(p); }

    get connected() { return this.state === 'open'; }

    get span() { return this.binCount * this.binBandwidth; }

    _config() {
        return {
            centerFreq: this.centerFreq,
            binCount: this.binCount,
            binBandwidth: this.binBandwidth,
            span: this.span,
            defaultBinCount: this.defaultBinCount,
            defaultBinBandwidth: this.defaultBinBandwidth,
            rateDivisor: this.rateDivisor,
        };
    }

    _state(s) { this.state = s; this.emit('state', s); }

    connect(initial) {
        this.connects.push(initial ? { ...initial } : null);
        this.ws = {};
        this._state('connecting');
        return Promise.resolve(true);
    }

    // The server accepting the socket, and its first config: the view the
    // connect asked for, as the real server applies the initial parameters.
    open(view) {
        this._state('open');
        const last = this.connects[this.connects.length - 1];
        const v = view || (last ? { centerFreq: last.frequency, binBandwidth: last.binBandwidth } : null);
        if (v) this.config(v);
    }

    config({ centerFreq, binBandwidth, binCount = 1024 }) {
        if (centerFreq) this.centerFreq = centerFreq;
        if (binBandwidth) this.binBandwidth = binBandwidth;
        this.binCount = binCount;
        this.emit('config', this._config());
    }

    frame(tag) { this.emit('frame', { bins: tag, frequency: this.centerFreq }); }

    setView(c, bw) {
        this.views.push({ c, bw });
        return this.connected;
    }

    // The server carrying out the last setView.
    applyLastView() {
        const v = this.views[this.views.length - 1];
        this.config({ centerFreq: v.c != null ? v.c : this.centerFreq, binBandwidth: v.bw != null ? v.bw : this.binBandwidth });
    }

    setRate(d) {
        this.rateDivisor = d;
        this.rates.push(d);
        this.emit('config', this._config());
    }

    disconnect() {
        this.disconnects++;
        this.ws = null;
        this.opening = false;
        this._state('idle');
    }
}

function clock() {
    let now = 0;
    let seq = 0;
    const q = [];
    return {
        now: () => now,
        timers: {
            set: (fn, ms) => { const id = ++seq; q.push({ id, at: now + ms, fn }); return id; },
            clear: (id) => { const i = q.findIndex((x) => x.id === id); if (i >= 0) q.splice(i, 1); },
        },
        advance(ms) {
            const end = now + ms;
            for (;;) {
                q.sort((a, b) => a.at - b.at || a.id - b.id);
                const n = q[0];
                if (!n || n.at > end) break;
                q.shift();
                now = n.at;
                n.fn();
            }
            now = end;
        },
    };
}

const slot = (frequency, mode = 'usb', binBandwidth = 10) => ({
    frequency, mode, bandwidthLow: mode === 'lsb' ? -2800 : 50, bandwidthHigh: mode === 'lsb' ? -50 : 2800, binBandwidth,
});

const base = (spectra = {}, extra = {}) => ({
    active: 'A',
    slots: { A: slot(7.1e6), B: slot(14.2e6), C: slot(3.7e6, 'lsb', 5), D: slot(10.1e6, 'cw') },
    listen: {},
    spectra: cleanSpectra(spectra),
    ...extra,
});

const MAIN_TUNING = { frequency: 7.1e6, mode: 'usb', bandwidthLow: 50, bandwidthHigh: 2800 };

// An engine on the real store, with everything else faked. Always destroyed:
// a live engine stays subscribed to the store and would answer the next test.
function withEngine({ limit = 4, state = base(), enabled = true } = {}, fn) {
    setVfos(state);
    const c = clock();
    const main = new FakeConn(0);
    const made = [];
    let owner = null;
    let lim = limit;
    const limListeners = new Set();
    const eng = new SpectrumTiles(main, {
        makeConnection: (i) => { const k = new FakeConn(i); made.push(k); return k; },
        limit: { get: () => lim, on: (f) => { limListeners.add(f); return () => limListeners.delete(f); } },
        audioLimit: { get: () => lim, on: (f) => { limListeners.add(f); return () => limListeners.delete(f); } },
        timers: c.timers,
        now: c.now,
        viewOwner: (f) => { owner = f; setViewOwner(f); },
    });
    eng.update({ tuning: MAIN_TUNING });
    if (enabled) eng.setEnabled(true);
    const env = {
        eng, main, made, c,
        owner: () => owner,
        setLimit: (n) => { lim = n; for (const f of Array.from(limListeners)) f(n); },
        laneOf: (id) => { const tl = eng.tiles.get(id); return tl && tl.lane > 0 ? eng.lanes.get(tl.lane).conn : null; },
        feedOf: (id) => eng.tiles.get(id).feed,
        ids: () => eng.snapshot().tiles.map((x) => x.id),
        keys: () => Object.fromEntries(eng.snapshot().tiles.map((x) => [x.id, x.key])),
        openMain: (v = { centerFreq: 7.1e6, binBandwidth: 10 }) => { main.connect(); main.open(v); },
        // Every queued lane connected and answered by the server.
        settle: () => {
            c.advance(FIRST_DELAY_MS + 4 * STAGGER_MS + 10);
            for (const k of made) if (k.state === 'connecting') k.open();
        },
    };
    try {
        fn(env);
    } finally {
        eng.destroy();
        setViewOwner(null);
    }
}

const radioFor = (env, calls, tuning = MAIN_TUNING) => ({
    tuning,
    view: {
        binBandwidth: env.main.binBandwidth,
        binCount: env.main.binCount || 1024,
        defaultBinBandwidth: env.main.defaultBinBandwidth,
    },
    actions: {
        tuneTo: (x) => calls.push(['tuneTo', x]),
        setSpectrumView: (...a) => calls.push(['setSpectrumView', ...a]),
        resetSpectrum: () => calls.push(['resetSpectrum']),
        setSquelch: () => {},
    },
});

const v = (centerFreq, binBandwidth = 10) => ({ centerFreq, binBandwidth, binCount: 1024 });

// === the store ===============================================================

t('every VFO\'s spectrum is off by default, and a store from before tiles loads with them off', () => {
    disk.clear();
    assert.deepStrictEqual(loadVfos().spectra, { A: false, B: false, C: false, D: false });
    disk.set('ubersdr.v2.vfos', JSON.stringify({ active: 'B', slots: { B: slot(14e6) } }));
    const s = loadVfos();
    assert.strictEqual(s.active, 'B');
    assert.deepStrictEqual(s.spectra, { A: false, B: false, C: false, D: false });
});

t('a spectrum switch survives a reload, and only a literal true turns one on', () => {
    disk.clear();
    setVfos(base({ B: true }));
    setVfoSpectrum('D', true);
    assert.deepStrictEqual(loadVfos().spectra, { A: false, B: true, C: false, D: true });
    assert.deepStrictEqual(cleanSpectra({ A: 'yes', B: 1, C: true }), { A: false, B: false, C: true, D: false });
});

t('withSpectrum returns the same state when nothing changes, and refuses a VFO that does not exist', () => {
    const s = base({ B: true });
    assert.strictEqual(withSpectrum(s, 'B', true), s);
    assert.strictEqual(withSpectrum(s, 'E', true), s);
    assert.strictEqual(spectrumOn(withSpectrum(s, 'C', true), 'C'), true);
});

t('the active VFO always has a tile, the others only with their switch on', () => {
    assert.deepStrictEqual(tileVfos(base(), 4), ['A']);
    assert.deepStrictEqual(tileVfos(base({ C: true }), 4), ['A', 'C']);
    assert.deepStrictEqual(tileVfos(base({ A: false, B: true, D: true }), 4), ['A', 'B', 'D']);
});

t('tiles are in A–D order whichever is active, so clicking one does not shuffle the grid', () => {
    assert.deepStrictEqual(tileVfos({ ...base({ A: true, B: true }), active: 'C' }, 4), ['A', 'B', 'C']);
});

t('the server\'s VFO count caps the tiles, main included, and 1 is the single spectrum', () => {
    const s = base({ B: true, C: true, D: true });
    assert.deepStrictEqual(tileVfos(s, 1), ['A']);
    assert.deepStrictEqual(tileVfos(s, 2), ['A', 'B']);
    assert.deepStrictEqual(tileVfos(s, 3), ['A', 'B', 'C']);
    assert.deepStrictEqual(tileVfos(s, 4), ['A', 'B', 'C', 'D']);
});

t('a VFO with nothing in it gets no tile, whatever its switch says', () => {
    const s = base({ B: true });
    s.slots = { ...s.slots, B: null };
    assert.deepStrictEqual(tileVfos(s, 4), ['A']);
});

t('a tile press switches VFO without tuning, and keeps the tile it left', () => {
    withEngine({ state: base({ B: true }) }, (env) => {
        env.openMain();
        env.settle();
        const calls = [];
        selectFromTile(radioFor(env, calls), 'B', { limit: 4 });
        const s = getVfos();
        assert.strictEqual(s.active, 'B');
        assert.strictEqual(spectrumOn(s, 'A'), true, 'A\'s switch should have been turned on');
        assert.deepStrictEqual(env.ids(), ['A', 'B']);
        // The recall goes to B's slot — that is a VFO switch — but nothing is
        // tuned to where the pointer landed.
        const tunes = calls.filter((c) => c[0] === 'tuneTo');
        assert.strictEqual(tunes.length, 1);
        assert.strictEqual(tunes[0][1].frequency, 14.2e6);
    });
});

t('a tile press with the tuning locked switches nothing and turns nothing on', () => {
    withEngine({ state: base({ B: true }) }, (env) => {
        env.openMain();
        env.settle();
        const calls = [];
        const radio = radioFor(env, calls);
        radio.actions.tuneRefused = () => true;
        assert.strictEqual(selectFromTile(radio, 'B', { limit: 4, audioLimit: 4 }), false);
        assert.strictEqual(getVfos().active, 'A');
        assert.strictEqual(spectrumOn(getVfos(), 'A'), false);
        assert.strictEqual(calls.length, 0);
        assert.strictEqual(env.feedOf('A').conn, env.main);
    });
});

t('a tile press the switch refuses leaves the old VFO\'s spectrum switch as it was', () => {
    const s = base({ B: true });
    s.slots = { ...s.slots, B: slot(9e9) };       // stored above the receiver's range
    withEngine({ state: s }, (env) => {
        const calls = [];
        assert.strictEqual(selectFromTile(radioFor(env, calls), 'B', { limit: 4, audioLimit: 4 }), false);
        assert.strictEqual(getVfos().active, 'A');
        assert.strictEqual(spectrumOn(getVfos(), 'A'), false);
    });
});

t('a tile press on the active tile does nothing', () => {
    withEngine({ state: base({ B: true }) }, (env) => {
        const calls = [];
        assert.strictEqual(selectFromTile(radioFor(env, calls), 'A', { limit: 4 }), false);
        assert.strictEqual(calls.length, 0);
        assert.strictEqual(spectrumOn(getVfos(), 'A'), false);
    });
});

t('switching to a VFO whose tile has a view leaves the view to the tile, not the slot', () => {
    withEngine({ state: base({ B: true }) }, (env) => {
        env.openMain();
        env.settle();
        const calls = [];
        selectVfo(radioFor(env, calls), 'B', { limit: 4 });
        assert.ok(!calls.some((c) => c[0] === 'setSpectrumView' || c[0] === 'resetSpectrum'),
            `the slot's zoom was recalled on top of the tile's view: ${JSON.stringify(calls)}`);
    });
});

t('switching to a VFO with no tile still recalls its stored zoom, as it always did', () => {
    withEngine({ state: base({ B: true }) }, (env) => {
        env.openMain();
        env.settle();
        const calls = [];
        selectVfo(radioFor(env, calls), 'C', { limit: 4 });
        assert.ok(calls.some((c) => c[0] === 'setSpectrumView'), JSON.stringify(calls));
    });
});

t('with no grid on screen the engine claims no views, so selectVfo is exactly as before', () => {
    withEngine({ state: base({ B: true }), enabled: false }, (env) => {
        env.openMain();
        const calls = [];
        selectVfo(radioFor(env, calls), 'B', { limit: 4 });
        assert.ok(calls.some((c) => c[0] === 'setSpectrumView'));
        assert.strictEqual(env.owner(), null);
    });
});

// === the rules ===============================================================

t('keys: a VFO keeps its key whatever its role', () => {
    let k = assignKeys(null, ['A', 'B'], 'A');
    const a = k.keys.A;
    const b = k.keys.B;
    k = assignKeys(k, ['A', 'B'], 'B');
    assert.strictEqual(k.keys.A, a);
    assert.strictEqual(k.keys.B, b);
});

t('keys: a single spectrum carries across a switch, as it does without tiles', () => {
    let k = assignKeys(null, ['A'], 'A');
    const a = k.keys.A;
    k = assignKeys(k, ['C'], 'C');
    assert.strictEqual(k.keys.C, a);
});

t('keys: a new active VFO inherits only when the one it replaced has lost its tile', () => {
    let k = assignKeys(null, ['A'], 'A');
    const a = k.keys.A;
    k = assignKeys(k, ['A', 'C'], 'C');
    assert.strictEqual(k.keys.A, a);
    assert.notStrictEqual(k.keys.C, a);
});

t('keys: a VFO shown again later is a new tile, and no two tiles ever share a key', () => {
    let k = assignKeys(null, ['A', 'B'], 'A');
    const b = k.keys.B;
    k = assignKeys(k, ['A'], 'A');
    k = assignKeys(k, ['A', 'B'], 'A');
    assert.notStrictEqual(k.keys.B, b);
    for (const ids of [['A', 'B', 'C', 'D'], ['B', 'D'], ['A', 'C', 'D']]) {
        k = assignKeys(k, ids, ids[0]);
        assert.strictEqual(new Set(Object.values(k.keys)).size, ids.length);
    }
});

t('grid: one tile is the whole area', () => {
    assert.deepStrictEqual(gridLayout(1, 2000, 2000, 'split'), { cols: 1, rows: 1, spanLast: false });
});

t('grid: two and three stack in one column when there is height for them', () => {
    assert.strictEqual(gridLayout(2, 1600, 900, 'split').cols, 1);
    assert.strictEqual(gridLayout(3, 1600, 900, 'split').cols, 1);
    assert.strictEqual(gridLayout(3, 1600, 900, 'split').rows, 3);
});

t('grid: four make a square where the width allows, and stack where it does not', () => {
    assert.deepStrictEqual(gridLayout(4, 2 * MIN_TILE_W, 900, 'split'), { cols: 2, rows: 2, spanLast: false });
    assert.strictEqual(gridLayout(4, 2 * MIN_TILE_W - 1, 900, 'split').cols, 1);
});

t('grid: a stack too short to read goes to two columns if it can, and the odd one out spans the row', () => {
    const h = 3 * MIN_TILE_H.split - 1;
    assert.deepStrictEqual(gridLayout(3, 1600, h, 'split'), { cols: 2, rows: 2, spanLast: true });
    // Spectrum-only tiles need much less height, so the same area still stacks.
    assert.strictEqual(gridLayout(3, 1600, h, 'spectrum').cols, 1);
    // And a narrow area stacks however short, since two columns would be worse.
    assert.strictEqual(gridLayout(3, 2 * MIN_TILE_W - 1, 100, 'split').cols, 1);
});

t('sameView: the same centre and zoom off the server, and nothing else', () => {
    assert.ok(sameView(v(7.1e6), v(7.1e6)));
    assert.ok(sameView(v(7.1e6), { ...v(7.1e6 + 0.4), binCount: 512 }));
    assert.ok(!sameView(v(7.1e6), v(7.1e6 + 5)));
    assert.ok(!sameView(v(7.1e6, 10), v(7.1e6, 20)));
    assert.ok(!sameView(null, v(7.1e6)));
});

t('gate: held for the view it was showing, opened by the view asked for or any other', () => {
    const g = { from: v(7.1e6), to: v(14.2e6) };
    assert.strictEqual(gateOpens(g, v(7.1e6)), false, 'a status naming the old view (a rate change) must keep it held');
    assert.strictEqual(gateOpens(g, v(14.2e6)), true);
    assert.strictEqual(gateOpens(g, v(14.25e6)), true, 'moved on by the auto-recentre is still moved');
    assert.strictEqual(gateOpens(g, { centerFreq: 0, binBandwidth: 0 }), false);
    assert.strictEqual(needsGate(v(7.1e6), v(7.1e6)), false);
    assert.strictEqual(needsGate(null, v(7.1e6)), false);
});

t('startView: the tile\'s own last view first, then its VFO at the slot\'s zoom, then main\'s zoom', () => {
    const tuning = { frequency: 14.2e6 };
    assert.deepStrictEqual(startView(tuning, v(14.1e6, 20), 5, v(7e6, 50)), { frequency: 14.1e6, binBandwidth: 20 });
    assert.deepStrictEqual(startView(tuning, null, 5, v(7e6, 50)), { frequency: 14.2e6, binBandwidth: 5 });
    assert.deepStrictEqual(startView(tuning, null, null, v(7e6, 50)), { frequency: 14.2e6, binBandwidth: 50 });
    assert.strictEqual(startView({ frequency: 0 }, null, 5, null), null);
});

t('tileTuning: the active tile marks the live receiver, a parked one its slot', () => {
    const s = base({ B: true });
    assert.strictEqual(tileTuning(s, 'A', MAIN_TUNING, 4), MAIN_TUNING);
    assert.deepStrictEqual(tileTuning(s, 'B', MAIN_TUNING, 4),
        { frequency: 14.2e6, mode: 'usb', bandwidthLow: 50, bandwidthHigh: 2800 });
    assert.strictEqual(tileTuning({ ...s, slots: { ...s.slots, B: null } }, 'B', MAIN_TUNING, 4), null);
});

t('tileTuning: a listening VFO marks what it is heard as, its own filter included', () => {
    const s = base({ C: true }, { listen: { C: { on: true, bw: { ssb: [-2400, -100] } } } });
    const heard = tileTuning(s, 'C', MAIN_TUNING, 4);
    assert.strictEqual(heard.frequency, 3.7e6);
    assert.strictEqual(heard.mode, 'lsb', 'LSB shares USB\'s rate, so it is heard in its own mode');
    // At a limit of 1 nothing is heard, so the slot is what it marks.
    assert.strictEqual(tileTuning(s, 'C', MAIN_TUNING, 1).mode, 'lsb');
});

t('panel toggle: off by default on every row, and blocked for an unused VFO with the reason', () => {
    const s = base();
    for (const id of VFO_IDS) assert.strictEqual(spectrumToggle(s, { id, active: id === 'A' }, 4).on, false);
    const r = spectrumToggle(s, { id: 'B', empty: true }, 4);
    assert.ok(r.blocked && /unused/.test(r.blocked));
    assert.strictEqual(r.title, r.blocked);
});

t('panel toggle: blocked once the extra tiles are all taken, but never while on', () => {
    const s = base({ B: true, C: true });
    const d = spectrumToggle(s, { id: 'D' }, 3);
    assert.ok(d.blocked && /2 of 2/.test(d.blocked), d.blocked);
    assert.strictEqual(spectrumToggle(s, { id: 'B' }, 3).blocked, null, 'an on toggle could not be switched off');
    assert.strictEqual(spectrumToggle(s, { id: 'D' }, 4).blocked, null);
    // The active row is not a tile beside main, so it never counts or blocks.
    assert.strictEqual(spectrumToggle(s, { id: 'A', active: true }, 3).blocked, null);
});

t('panel toggle: the active row says what it means there', () => {
    assert.ok(/switch to another VFO/.test(spectrumToggle(base(), { id: 'A', active: true }, 4).title));
    assert.ok(/beside the main one/.test(spectrumToggle(base(), { id: 'B' }, 4).title));
    assert.ok(/Hide/.test(spectrumToggle(base({ B: true }), { id: 'B' }, 4).title));
});

// === the engine ==============================================================

t('engine: off, it is one tile and no socket, whatever the switches say', () => {
    withEngine({ state: base({ B: true, C: true }), enabled: false }, (env) => {
        env.openMain();
        env.c.advance(5000);
        assert.deepStrictEqual(env.ids(), ['A']);
        assert.strictEqual(env.made.length, 0);
    });
});

t('engine: at a VFO count of 1 the switches are ignored and nothing extra connects', () => {
    withEngine({ limit: 1, state: base({ B: true }) }, (env) => {
        env.openMain();
        env.c.advance(5000);
        assert.deepStrictEqual(env.ids(), ['A']);
        assert.strictEqual(env.made.length, 0);
    });
});

t('engine: a tile connects only behind an open main spectrum, as vfo 1, at its VFO', () => {
    withEngine({ state: base({ B: true }) }, (env) => {
        assert.deepStrictEqual(env.ids(), ['A', 'B']);
        const b = env.laneOf('B');
        assert.strictEqual(b.vfo, 1);
        env.c.advance(10000);
        assert.strictEqual(b.connects.length, 0, 'connected with no main spectrum to stand beside');
        env.openMain();
        env.c.advance(FIRST_DELAY_MS - 1);
        assert.strictEqual(b.connects.length, 0, 'connected before the main spectrum had settled');
        env.c.advance(1);
        assert.deepStrictEqual(b.connects, [{ frequency: 14.2e6, binBandwidth: 10 }]);
    });
});

t('engine: tiles connect one at a time, a stagger apart, on indexes 1..N-1', () => {
    withEngine({ state: base({ B: true, C: true, D: true }) }, (env) => {
        env.openMain();
        const at = {};
        for (let ms = 0; ms <= FIRST_DELAY_MS + 3 * STAGGER_MS; ms += 10) {
            for (const k of env.made) if (k.connects.length && at[k.vfo] == null) at[k.vfo] = ms;
            env.c.advance(10);
        }
        assert.deepStrictEqual(env.made.map((k) => k.vfo).sort(), [1, 2, 3]);
        const times = Object.values(at).sort((a, b) => a - b);
        assert.strictEqual(times.length, 3);
        assert.ok(times[1] - times[0] >= STAGGER_MS && times[2] - times[1] >= STAGGER_MS, JSON.stringify(at));
    });
});

t('engine: a tile switched off releases its socket, and on again starts where it was', () => {
    withEngine({ state: base({ B: true }) }, (env) => {
        env.openMain();
        env.settle();
        const b = env.laneOf('B');
        b.config({ centerFreq: 14.25e6, binBandwidth: 20 });
        setVfoSpectrum('B', false);
        assert.deepStrictEqual(env.ids(), ['A']);
        assert.strictEqual(b.disconnects, 1);
        setVfoSpectrum('B', true);
        env.settle();
        assert.deepStrictEqual(env.laneOf('B').connects.slice(-1)[0], { frequency: 14.25e6, binBandwidth: 20 });
    });
});

t('engine: a click swaps the two tiles\' connections and each keeps its picture', () => {
    withEngine({ state: base({ A: true, B: true }) }, (env) => {
        env.openMain(v(7.1e6, 10));
        env.settle();
        const lane = env.laneOf('B');
        lane.config({ centerFreq: 14.21e6, binBandwidth: 5 });
        const before = env.keys();
        const fa = env.feedOf('A');
        const fb = env.feedOf('B');

        selectVfo(radioFor(env, []), 'B', { limit: 4 });

        assert.deepStrictEqual(env.keys(), before, 'a swap remounted a tile');
        assert.strictEqual(fb.conn, env.main, 'B did not take the main spectrum');
        assert.strictEqual(fa.conn, lane, 'A did not take B\'s old connection');
        assert.deepStrictEqual(env.main.views.slice(-1)[0], { c: 14.21e6, bw: 5 }, 'main was not told B\'s view');
        assert.deepStrictEqual(lane.views.slice(-1)[0], { c: 7.1e6, bw: 10 }, 'the lane was not told A\'s view');
        assert.ok(fa.holding && fb.holding, 'both tiles should hold until the server answers');
    });
});

t('engine: across a swap a tile drops the other band\'s frames until its own view arrives', () => {
    withEngine({ state: base({ A: true, B: true }) }, (env) => {
        env.openMain(v(7.1e6, 10));
        env.settle();
        const lane = env.laneOf('B');
        lane.config({ centerFreq: 14.21e6, binBandwidth: 5 });
        const fb = env.feedOf('B');
        const fa = env.feedOf('A');
        const gotB = [];
        const gotA = [];
        fb.on('frame', (f) => gotB.push(f.bins));
        fa.on('frame', (f) => gotA.push(f.bins));

        selectVfo(radioFor(env, []), 'B', { limit: 4 });
        env.main.frame('A-band');           // still the old view
        lane.frame('B-band');               // likewise
        env.main.setRate(2);                // a status naming the old view
        env.main.frame('A-band-2');
        assert.deepStrictEqual(gotB, [], 'B\'s tile took a frame of A\'s band');
        assert.deepStrictEqual(gotA, [], 'A\'s tile took a frame of B\'s band');

        env.main.applyLastView();
        lane.applyLastView();
        env.main.frame('B-band-new');
        lane.frame('A-band-new');
        assert.deepStrictEqual(gotB, ['B-band-new']);
        assert.deepStrictEqual(gotA, ['A-band-new']);
        assert.strictEqual(fb.view.centerFreq, 14.21e6);
        assert.strictEqual(fa.view.centerFreq, 7.1e6);
    });
});

t('engine: a swap tells connection 0 the view it was sent, until the server confirms it', () => {
    withEngine({ state: base({ A: true, B: true }) }, (env) => {
        env.openMain(v(7.1e6, 10));
        env.settle();
        env.laneOf('B').config({ centerFreq: 14.21e6, binBandwidth: 5 });
        selectVfo(radioFor(env, []), 'B', { limit: 4 });
        const st = env.main.steered;
        assert.ok(st, 'no steer left for the follow-the-dial to read');
        assert.strictEqual(st.centerFreq, 14.21e6);
        assert.strictEqual(st.span, 5 * 1024);
        env.main.setRate(2);                       // names the old view
        assert.ok(env.main.steered, 'a status repeat of the old view cleared it');
        env.main.applyLastView();
        assert.strictEqual(env.main.steered, null);
    });
});

t('engine: an unanswered steer lapses with the hold', () => {
    withEngine({ state: base({ A: true, B: true }) }, (env) => {
        env.openMain(v(7.1e6, 10));
        env.settle();
        env.laneOf('B').config({ centerFreq: 14.21e6, binBandwidth: 5 });
        selectVfo(radioFor(env, []), 'B', { limit: 4 });
        assert.strictEqual(env.main.steered.until, env.c.now() + GATE_MS);
        env.c.advance(GATE_MS);
        env.main.setRate(3);
        assert.strictEqual(env.main.steered, null);
    });
});

t('engine: a lane handed to another tile forgets the last tile\'s view, so an echo of it cannot open the hold', () => {
    withEngine({ state: base({ B: true }) }, (env) => {
        env.openMain(v(7.1e6, 10));
        env.settle();
        const lane = env.laneOf('B');
        lane.config({ centerFreq: 14.2e6, binBandwidth: 10 });
        setVfoSpectrum('B', false);
        assert.strictEqual(lane.centerFreq, 0, 'the released connection kept its tile\'s centre');
        setVfoSpectrum('C', true);                  // index 1 again, for C
        assert.strictEqual(env.laneOf('C'), lane);
        const fc = env.feedOf('C');
        const got = [];
        fc.on('frame', (f) => got.push(f.bins));
        env.settle();                               // connects; open() answers with C's view
        assert.strictEqual(fc.view.centerFreq, 3.7e6);
        // Now the same, with a rate change landing between the socket opening
        // and its first config: it must not be taken for C's view.
        setVfoSpectrum('C', false);
        setVfoSpectrum('D', true);
        const fd = env.feedOf('D');
        env.c.advance(FIRST_DELAY_MS + 4 * STAGGER_MS);
        lane._state('open');                        // up, no config yet
        env.main.setRate(2);                        // mirrored onto the lane
        assert.ok(fd.holding, 'a rate echo opened the hold');
        assert.strictEqual(fd.view, null);
        lane.config({ centerFreq: 10.1e6, binBandwidth: 10 });
        assert.ok(!fd.holding);
        assert.strictEqual(fd.view.centerFreq, 10.1e6);
    });
});

t('engine: a swap onto a lane still opening holds until the server reports the new view', () => {
    withEngine({ state: base({ A: true, B: true }) }, (env) => {
        env.openMain(v(7.1e6, 10));
        env.c.advance(FIRST_DELAY_MS + 1);
        const lane = env.laneOf('B');
        assert.strictEqual(lane.connects.length, 1);   // opening at B's view, no answer yet
        env.feedOf('B').view = v(14.2e6);               // as if B had a view to bring
        selectVfo(radioFor(env, []), 'B', { limit: 4 });
        const fa = env.feedOf('A');
        assert.strictEqual(fa.conn, lane);
        assert.ok(fa.holding);
        lane.open();                                     // first config: B's view, as it was opened at
        assert.ok(fa.holding, 'took the view the socket was opened at for A\'s');
        lane.applyLastView();                            // then the zoom to A's
        assert.ok(!fa.holding);
        assert.strictEqual(fa.view.centerFreq, 7.1e6);
    });
});

t('engine: a click on a tile during a timeshift replay goes back to live first', () => {
    withEngine({ state: base({ A: true, B: true }) }, (env) => {
        env.openMain(v(7.1e6, 10));
        env.settle();
        env.laneOf('B').config({ centerFreq: 14.21e6, binBandwidth: 5 });
        let live = 0;
        env.main.timeshift = { replaying: true, goLive() { live++; this.replaying = false; } };
        selectVfo(radioFor(env, []), 'B', { limit: 4 });
        assert.strictEqual(live, 1);
    });
});

t('engine: a refused lane stays refused for the tile it is handed to, and the tile leaving it is cleared', () => {
    withEngine({ state: base({ A: true, B: true }) }, (env) => {
        env.openMain(v(7.1e6, 10));
        env.settle();
        const lane = env.laneOf('B');
        lane.config({ centerFreq: 14.2e6, binBandwidth: 10 });
        lane.emit('error', { kind: 'server', message: 'This receiver allows 1 VFOs' });
        selectVfo(radioFor(env, []), 'B', { limit: 4 });
        assert.strictEqual(env.feedOf('B').refused, null);
        assert.strictEqual(env.feedOf('A').refused, 'This receiver allows 1 VFOs');
    });
});

t('engine: a hold the server never answers lets go after GATE_MS', () => {
    withEngine({ state: base({ A: true, B: true }) }, (env) => {
        env.openMain(v(7.1e6, 10));
        env.settle();
        env.laneOf('B').config({ centerFreq: 14.21e6, binBandwidth: 5 });
        const fb = env.feedOf('B');
        selectVfo(radioFor(env, []), 'B', { limit: 4 });
        env.c.advance(GATE_MS - 1);
        assert.ok(fb.holding);
        env.c.advance(1);
        assert.ok(!fb.holding);
        const got = [];
        fb.on('frame', (f) => got.push(f.bins));
        env.main.frame('x');
        assert.deepStrictEqual(got, ['x']);
    });
});

t('engine: swapping two tiles already on the same view holds nothing', () => {
    withEngine({ state: base({ A: true, B: true }) }, (env) => {
        env.openMain(v(7.1e6, 10));
        env.settle();
        env.laneOf('B').config({ centerFreq: 7.1e6, binBandwidth: 10 });
        selectVfo(radioFor(env, []), 'B', { limit: 4 });
        assert.ok(!env.feedOf('A').holding && !env.feedOf('B').holding);
        assert.strictEqual(env.main.views.length, 0, 'asked the server to move to where it already was');
    });
});

t('engine: a click on a tile whose VFO is listening swaps the same way', () => {
    const s = base({ A: true, B: true }, { listen: { B: { on: true } } });
    withEngine({ state: s }, (env) => {
        env.openMain(v(7.1e6, 10));
        env.settle();
        env.laneOf('B').config({ centerFreq: 14.2e6, binBandwidth: 10 });
        const lane = env.laneOf('B');
        selectVfo(radioFor(env, []), 'B', { limit: 4 });
        assert.strictEqual(getVfos().active, 'B');
        assert.strictEqual(env.feedOf('B').conn, env.main);
        assert.strictEqual(env.feedOf('A').conn, lane);
    });
});

t('engine: switching away from a VFO without a switch drops its tile and frees the lane', () => {
    withEngine({ state: base({ B: true }) }, (env) => {
        env.openMain(v(7.1e6, 10));
        env.settle();
        const lane = env.laneOf('B');
        lane.config({ centerFreq: 14.2e6, binBandwidth: 10 });
        // From the panel, not a tile: A's switch is off and stays off.
        selectVfo(radioFor(env, []), 'B', { limit: 4 });
        assert.deepStrictEqual(env.ids(), ['B']);
        assert.strictEqual(env.feedOf('B').conn, env.main);
        assert.strictEqual(lane.disconnects, 1);
    });
});

t('engine: switching to a VFO with no tile gives the one left behind a lane at its last view', () => {
    withEngine({ state: base({ A: true }) }, (env) => {
        env.openMain(v(7.12e6, 20));
        env.settle();
        const keyA = env.keys().A;
        selectVfo(radioFor(env, []), 'C', { limit: 4 });
        assert.deepStrictEqual(env.ids(), ['A', 'C']);
        assert.strictEqual(env.keys().A, keyA, 'A\'s picture was remounted');
        assert.strictEqual(env.feedOf('C').conn, env.main);
        env.settle();
        assert.deepStrictEqual(env.laneOf('A').connects.slice(-1)[0], { frequency: 7.12e6, binBandwidth: 20 });
    });
});

t('engine: with one tile a VFO switch keeps the same picture, exactly as without tiles', () => {
    withEngine({ state: base() }, (env) => {
        env.openMain();
        const key = env.keys().A;
        selectVfo(radioFor(env, []), 'C', { limit: 4 });
        assert.deepStrictEqual(env.ids(), ['C']);
        assert.strictEqual(env.keys().C, key);
        assert.strictEqual(env.made.length, 0);
        assert.ok(!env.feedOf('C').holding);
    });
});

t('engine: a paused main spectrum closes the tiles, and resuming brings them back where they were', () => {
    withEngine({ state: base({ B: true }) }, (env) => {
        env.openMain();
        env.settle();
        const b = env.laneOf('B');
        b.config({ centerFreq: 14.3e6, binBandwidth: 10 });
        env.main.disconnect();
        assert.strictEqual(b.disconnects, 1);
        assert.strictEqual(b.state, 'idle');
        env.c.advance(10000);
        assert.strictEqual(b.connects.length, 1, 'a tile reconnected with the main spectrum paused');
        env.openMain();
        env.settle();
        assert.strictEqual(b.connects.length, 2);
        assert.deepStrictEqual(b.connects[1], { frequency: 14.3e6, binBandwidth: 10 });
    });
});

t('engine: a main spectrum reconnecting is left to it — the tiles are not torn down for a blip', () => {
    withEngine({ state: base({ B: true }) }, (env) => {
        env.openMain();
        env.settle();
        const b = env.laneOf('B');
        env.main._state('reconnecting');
        env.main._state('connecting');
        assert.strictEqual(b.disconnects, 0);
        assert.strictEqual(b.state, 'open');
    });
});

t('engine: "allows N VFOs" stops a tile rather than retrying it, until the limit changes', () => {
    withEngine({ state: base({ B: true }) }, (env) => {
        env.openMain();
        env.settle();
        const b = env.laneOf('B');
        const refused = [];
        env.eng.on('refused', (r) => refused.push(r));
        b.emit('error', { kind: 'server', message: 'This receiver allows 1 VFOs' });
        assert.strictEqual(b.disconnects, 1);
        assert.strictEqual(env.feedOf('B').refused, 'This receiver allows 1 VFOs');
        assert.deepStrictEqual(refused, [{ id: 'B', message: 'This receiver allows 1 VFOs' }]);
        env.main.disconnect();
        env.openMain();
        env.settle();
        assert.strictEqual(b.connects.length, 1, 'a refused tile was tried again');
        env.setLimit(4);
        assert.strictEqual(env.feedOf('B').refused, null);
    });
});

t('engine: the server\'s own wording is recognised, and shown as just the reason', () => {
    withEngine({ state: base({ B: true }) }, (env) => {
        env.openMain();
        env.settle();
        const b = env.laneOf('B');
        const refused = [];
        env.eng.on('refused', (r) => refused.push(r));
        // What user_spectrum_websocket.go actually sends.
        b.emit('error', {
            kind: 'server',
            failure: 'retry',
            message: 'Failed to create spectrum session: This receiver allows 2 VFOs',
        });
        assert.strictEqual(b.disconnects, 1);
        assert.strictEqual(env.feedOf('B').refused, 'This receiver allows 2 VFOs');
        assert.deepStrictEqual(refused, [{ id: 'B', message: 'This receiver allows 2 VFOs' }]);
    });
    withEngine({ state: base({ B: true }) }, (env) => {
        env.openMain();
        env.settle();
        const b = env.laneOf('B');
        b.emit('error', {
            kind: 'server',
            message: 'Failed to create spectrum session: No primary spectrum session for this user; connect the main spectrum first',
        });
        assert.strictEqual(b.disconnects, 0, 'a refusal worth retrying was stopped');
        assert.strictEqual(env.feedOf('B').refused, null);
    });
});

t('engine: any other refusal is left to the connection\'s own retry', () => {
    withEngine({ state: base({ B: true }) }, (env) => {
        env.openMain();
        env.settle();
        const b = env.laneOf('B');
        b.emit('error', { kind: 'server', message: 'No primary spectrum session for this user; connect the main spectrum first' });
        assert.strictEqual(b.disconnects, 0);
        assert.strictEqual(env.feedOf('B').refused, null);
    });
});

t('engine: the idle throttle\'s poll rate is mirrored onto every tile', () => {
    withEngine({ state: base({ B: true, C: true }) }, (env) => {
        env.openMain();
        env.c.advance(FIRST_DELAY_MS + 1);
        env.laneOf('B').open();
        env.main.setRate(4);
        assert.deepStrictEqual(env.laneOf('B').rates, [4]);
        // Not yet connected: carried into the connect instead.
        assert.strictEqual(env.laneOf('C').rates.length, 0);
        assert.strictEqual(env.laneOf('C').rateDivisor, 4);
    });
});

t('engine: a tile follows its VFO only when the passband would leave the picture', () => {
    withEngine({ state: base({ B: true }) }, (env) => {
        env.openMain();
        env.settle();
        const b = env.laneOf('B');                  // 14.2 MHz ± 5.12 kHz at 10 Hz/bin
        const s = getVfos();
        setVfos({ ...s, slots: { ...s.slots, B: { ...s.slots.B, frequency: 14.201e6 } } });
        assert.strictEqual(b.views.length, 0, 'moved for a retune that was still on screen');
        setVfos({ ...getVfos(), slots: { ...getVfos().slots, B: { ...getVfos().slots.B, frequency: 14.3e6 } } });
        assert.deepStrictEqual(b.views, [{ c: 14.3e6, bw: null }]);
        // A second move inside the pacing interval waits for it, and sends the latest.
        b.applyLastView();
        setVfos({ ...getVfos(), slots: { ...getVfos().slots, B: { ...getVfos().slots.B, frequency: 14.4e6 } } });
        assert.strictEqual(b.views.length, 1);
        env.c.advance(FOLLOW_MS);
        assert.deepStrictEqual(b.views[1], { c: 14.4e6, bw: null });
    });
});

t('engine: a lowered VFO count trims the tiles and frees the sockets it no longer allows', () => {
    withEngine({ state: base({ B: true, C: true, D: true }) }, (env) => {
        env.openMain();
        env.settle();
        const lanes = env.made.slice();
        env.setLimit(2);
        assert.deepStrictEqual(env.ids(), ['A', 'B']);
        for (const k of lanes) {
            if (k.vfo >= 2) assert.strictEqual(k.state, 'idle', `vfo ${k.vfo} still open past the limit`);
        }
        assert.strictEqual(env.laneOf('B').vfo, 1);
    });
});

t('engine: each tile\'s feed carries the tuning it marks, and the active one follows the receiver', () => {
    withEngine({ state: base({ B: true }) }, (env) => {
        assert.strictEqual(env.feedOf('A').tuning.frequency, 7.1e6);
        assert.strictEqual(env.feedOf('B').tuning.frequency, 14.2e6);
        let n = 0;
        env.feedOf('A').on('tuning', () => n++);
        env.eng.update({ tuning: { ...MAIN_TUNING, frequency: 7.15e6 } });
        assert.strictEqual(env.feedOf('A').tuning.frequency, 7.15e6);
        env.eng.update({ tuning: { ...MAIN_TUNING, frequency: 7.15e6 } });
        assert.strictEqual(n, 1, 'an unchanged tuning was announced again');
    });
});

t('engine: the view claim is registered only while enabled, and answers only for tiles with a view', () => {
    withEngine({ state: base({ B: true }) }, (env) => {
        const own = env.owner();
        assert.strictEqual(typeof own, 'function');
        assert.strictEqual(own('B'), false, 'claimed a view before the tile had one');
        env.openMain();
        env.settle();
        assert.strictEqual(own('B'), true);
        assert.strictEqual(own('C'), false);
        env.eng.setEnabled(false);
        assert.strictEqual(env.owner(), null);
        assert.deepStrictEqual(env.ids(), ['A']);
    });
});

t('feed: a fresh connection\'s first config is the tile\'s, whatever numbers it still carries', () => {
    const c = clock();
    const conn = new FakeConn(1);
    conn.centerFreq = 3.5e6;
    conn.binBandwidth = 50;
    conn.binCount = 1024;
    const f = new TileFeed('B', { timers: c.timers, now: c.now });
    f.attach(conn, { from: null, to: v(14.2e6) });
    assert.ok(f.holding);
    const got = [];
    f.on('frame', (x) => got.push(x.bins));
    conn.frame('stale');
    conn.config({ centerFreq: 14.2e6, binBandwidth: 10 });
    conn.frame('fresh');
    assert.deepStrictEqual(got, ['fresh']);
    assert.strictEqual(f.view.centerFreq, 14.2e6);
});

t('feed: detaching stops everything, and re-attaching moves cleanly to the new connection', () => {
    const c = clock();
    const one = new FakeConn(0);
    const two = new FakeConn(1);
    const f = new TileFeed('A', { timers: c.timers, now: c.now });
    const got = [];
    f.on('frame', (x) => got.push(x.bins));
    f.attach(one, null);
    one.frame(1);
    f.attach(two, null);
    one.frame(2);
    two.frame(3);
    f.detach();
    two.frame(4);
    assert.deepStrictEqual(got, [1, 3]);
});

// === which servers get tiles ==================================================

t('spectrum_vfos: a count, and anything else is the single spectrum', () => {
    assert.strictEqual(parseSpectrumVfoLimit({ spectrum_vfos: 4 }), 4);
    assert.strictEqual(parseSpectrumVfoLimit({ vfos: 4 }), 1, 'read the audio count as permission for tiles');
    for (const bad of [null, {}, { spectrum_vfos: 0 }, { spectrum_vfos: -2 }, { spectrum_vfos: 2.5 }, { spectrum_vfos: 'x' }]) {
        assert.strictEqual(parseSpectrumVfoLimit(bad), 1, JSON.stringify(bad));
    }
});

// The ones that need the page's own session module, so after the synchronous
// tests: each awaits a /connection reply.
const asyncTests = [];
const ta = (name, fn) => asyncTests.push([name, fn]);

ta('a server that plays several VFOs but cannot feed several spectra gets no tile socket', async () => {
    newSessionId();
    reply = { allowed: true, vfos: 4 };
    await connectionCheck();
    assert.strictEqual(getVfoLimit(), 4);
    assert.strictEqual(getSpectrumVfoLimit(), 1);
    setVfos(base({ B: true, C: true }));
    const main = new FakeConn(0);
    const made = [];
    const c = clock();
    // The page's own limit sources, which are what an older server would meet.
    const eng = new SpectrumTiles(main, {
        makeConnection: (i) => { const k = new FakeConn(i); made.push(k); return k; },
        timers: c.timers,
        now: c.now,
        viewOwner: () => {},
    });
    try {
        eng.update({ tuning: MAIN_TUNING });
        eng.setEnabled(true);
        main.connect();
        main.open(v(7.1e6));
        c.advance(10000);
        assert.deepStrictEqual(eng.snapshot().tiles.map((x) => x.id), ['A']);
        assert.strictEqual(made.length, 0, 'opened a spectrum socket an older server would take as a reconnect');
    } finally {
        eng.destroy();
    }
});

ta('a server that sends spectrum_vfos gets its tiles, and they go again if a later reply drops it', async () => {
    newSessionId();
    reply = { allowed: true, vfos: 4, spectrum_vfos: 4 };
    await connectionCheck();
    assert.strictEqual(getSpectrumVfoLimit(), 4);
    setVfos(base({ B: true }));
    const main = new FakeConn(0);
    const made = [];
    const c = clock();
    const eng = new SpectrumTiles(main, {
        makeConnection: (i) => { const k = new FakeConn(i); made.push(k); return k; },
        timers: c.timers,
        now: c.now,
        viewOwner: () => {},
    });
    try {
        eng.update({ tuning: MAIN_TUNING });
        eng.setEnabled(true);
        main.connect();
        main.open(v(7.1e6));
        c.advance(FIRST_DELAY_MS + 1);
        assert.strictEqual(made.length, 1);
        assert.strictEqual(made[0].connects.length, 1);
        made[0].open();
        // The same tab on a receiver downgraded underneath it.
        newSessionId();
        reply = { allowed: true, vfos: 4 };
        await connectionCheck();
        assert.deepStrictEqual(eng.snapshot().tiles.map((x) => x.id), ['A']);
        assert.strictEqual(made[0].state, 'idle');
    } finally {
        eng.destroy();
    }
});

(async () => {
    for (const [name, fn] of asyncTests) {
        try { await fn(); console.log('ok    ' + name); pass++; }
        catch (e) { console.log('FAIL  ' + name + '\n      ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n      ') : e)); process.exitCode = 1; }
    }
    console.log(`\n${pass} passed`);
})();
