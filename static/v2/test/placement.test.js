// 3D placement: what the ears are given, where each VFO is put, the switching
// between it and the plain pan, and the view it is moved about in.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const store = new Map();
globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
};
globalThis.window = globalThis.window || {};

const m = require('./.build/placement.cjs');
const { spatial, vfoPlace, headData } = m;

let pass = 0;
const queue = [];
const t = (name, fn) => queue.push([name, fn]);
const dB = (x) => 20 * Math.log10(x);
const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what || ''} ${a} is not ${b} ±${tol}`);
const RATES = [12000, 24000, 48000];

const file = fs.readFileSync(path.join(__dirname, '../hrtf/kemar.bin'));
const bytes = () => file.buffer.slice(file.byteOffset, file.byteOffset + file.length);
const head = spatial.parseHead(bytes());
const from = (deg, metres = 1.9, echo = 0) => ({
    x: metres * Math.sin((deg * Math.PI) / 180), y: metres * Math.cos((deg * Math.PI) / 180), echo,
});
const heard = (deg, { metres, echo, rate = 12000 } = {}) => spatial.placeResponse(head, from(deg, metres, echo), rate);

function response(h, hz, rate = 12000) {
    let re = 0;
    let im = 0;
    h.forEach((v, n) => {
        re += v * Math.cos((2 * Math.PI * hz * n) / rate);
        im -= v * Math.sin((2 * Math.PI * hz * n) / rate);
    });
    return { mag: Math.hypot(re, im), phase: Math.atan2(im, re) };
}
const wrap = (p) => Math.atan2(Math.sin(p), Math.cos(p));
const energy = (h) => h.reduce((s, v) => s + v * v, 0);
const band = (h, lo, hi, rate) => {
    let sum = 0;
    for (let hz = lo; hz < hi; hz += 50) sum += response(h, hz, rate).mag ** 2;
    return 10 * Math.log10(sum);
};

// --- the head and the room ----------------------------------------------------

t('the head data is the file its README describes, and anything else is refused', () => {
    const readme = fs.readFileSync(path.join(__dirname, '../hrtf/README.md'), 'utf8');
    assert.ok(readme.includes(crypto.createHash('sha256').update(file).digest('hex')));
    assert.ok(/Bill Gardner and Keith Martin/.test(readme), 'the citation the data asks for');
    assert.strictEqual(head.rings.length, 14);
    assert.throws(() => spatial.parseHead(new ArrayBuffer(10)), /not head data/);
    assert.throws(() => spatial.parseHead(new TextEncoder().encode('<!doctype html><title>404</title>').buffer), /not head data/);
    assert.throws(() => spatial.parseHead(bytes().slice(0, 5000)), /incomplete/);
});

t('the near ear is first and louder, by what a head this size makes it', () => {
    for (const rate of RATES) {
        // Low down, sound bends round a head: 3a/c·sin θ, a = 8.75 cm.
        for (const [deg, us] of [[30, 383], [90, 765]]) {
            const { left, right } = heard(deg, { rate });
            const lag = wrap(response(right, 500, rate).phase - response(left, 500, rate).phase) / (2 * Math.PI * 500);
            near(lag * 1e6, us, 60, `${rate} ${deg}°`);
            assert.ok(band(right, 1500, 4500, rate) - band(left, 1500, 4500, rate) > 6);
        }
    }
});

t('every rate gets the same place', () => {
    for (const deg of [-90, 0, 40, 180]) {
        const want = heard(deg);
        for (const rate of [24000, 48000]) {
            const got = heard(deg, { rate });
            for (const hz of [300, 1000, 2500, 4500]) {
                for (const ear of ['left', 'right']) {
                    near(dB(response(got[ear], hz, rate).mag / response(want[ear], hz).mag), 0, 0.5, `${rate} ${deg}° ${hz} Hz ${ear}`);
                }
            }
        }
    }
});

t('left and right mirror', () => {
    const [l, r] = [heard(-35), heard(35)];
    l.left.forEach((v, n) => near(v, r.right[n], 1e-6));
    l.right.forEach((v, n) => near(v, r.left[n], 1e-6));
});

t('in front and behind do not sound the same', () => {
    const tone = (deg, lo, hi) => band(heard(deg).right, lo, hi);
    assert.ok(tone(180, 800, 1400) - tone(0, 800, 1400) > 1.5, 'fuller round 1 kHz from behind');
    assert.ok(tone(0, 3500, 4500) - tone(180, 3500, 4500) > 2, 'brighter round 4 kHz from in front');
});

// Speech, near enough: noise falling away above 500 Hz.
function speech(n) {
    let seed = 7;
    let y = 0;
    return Float32Array.from({ length: n }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        y += 0.23 * (seed / 2 ** 31 - 1 - y);
        return y;
    });
}

t('no place is louder than another, near or far, with echo or without', () => {
    const x = speech(3000);
    const through = (h) => {
        let sum = 0;
        for (let n = h.length; n < x.length; n++) {
            let y = 0;
            for (let k = 0; k < h.length; k++) y += h[k] * x[n - k];
            sum += y * y;
        }
        return sum / (x.length - h.length);
    };
    const want = energy(x) / x.length;
    for (const echo of [0, 0.5]) {
        for (const [deg, metres] of [[0, 1.9], [90, 1.9], [-30, 0.5], [180, 1.2]]) {
            const h = heard(deg, { metres, echo });
            near(10 * Math.log10((through(h.left) + through(h.right)) / want), 0, 1.5, `${deg}° ${metres} m echo ${echo}`);
        }
    }
});

t('the echoes die away by a tenth of a second, and are more of what is heard further off', () => {
    const share = (metres) => {
        const h = heard(0, { metres, echo: 0.5 }).left;
        return energy(h.slice(60)) / energy(h);
    };
    assert.ok(share(1.9) > 2 * share(0.6), `${share(1.9)} against ${share(0.6)}`);
    const { left } = heard(40, { echo: 0.5 });
    assert.ok(left.length < 0.12 * 12000);
    assert.ok(energy(left.slice(840)) < 0.02 * energy(left));
});

t('a small move is a small change, wherever it is made', () => {
    // The echoes keep their unevenness as a voice moves. Dealt out afresh at
    // some places and not others, they jumped there.
    const steps = [];
    let was = null;
    for (let i = 0; i <= 60; i++) {
        const h = spatial.placeResponse(head, { x: 0.3, y: 0.6 + i * 0.005, echo: 1 }, 12000).left;
        if (was) steps.push(Math.sqrt(energy(h.map((v, n) => v - was[n])) / energy(h)));
        was = h;
    }
    const typical = [...steps].sort((a, b) => a - b)[30];
    assert.ok(Math.max(...steps) < 1.6 * typical, `${Math.max(...steps)} against ${typical}`);
});

// --- where a VFO goes ---------------------------------------------------------

const degrees = (p) => Math.round(vfoPlace.placeBearing(p));

t('two, three and four VFOs on speech get the layouts that were tested, and CW half as wide', () => {
    const at = (n, mode) => m.panPositions(n).map((pan) => degrees(vfoPlace.placeFor({ pan, mode })));
    assert.deepStrictEqual(at(2, 'usb'), [-90, 90]);
    assert.deepStrictEqual(at(3, 'lsb'), [-90, 0, 90]);
    assert.deepStrictEqual(at(4, 'am'), [-90, -30, 30, 90]);
    assert.deepStrictEqual(at(2, 'cwu'), [-45, 45]);
    assert.deepStrictEqual(at(4, 'cwl'), [-45, -15, 15, 45]);
    near(Math.hypot(...Object.values(vfoPlace.placeFor({ pan: 1, mode: 'usb' })).slice(0, 2)), 1.9, 0.01);
});

t('speech has half the room round it, and CW none', () => {
    assert.strictEqual(vfoPlace.placeFor({ pan: 0, mode: 'usb' }).echo, 0.5);
    assert.strictEqual(vfoPlace.placeFor({ pan: 0, mode: 'cwu' }).echo, 0);
});

t('one that has been moved stays there, and in CW comes no further round than 45°', () => {
    const place = { x: -0.8, y: -0.8 };
    assert.deepStrictEqual(vfoPlace.placeFor({ pan: 1, place, mode: 'usb' }), { ...place, echo: 0.5 });
    assert.strictEqual(degrees(vfoPlace.placeFor({ pan: 1, place, mode: 'cwu' })), -45);
    assert.strictEqual(degrees(vfoPlace.placeFor({ place: { x: 0.2, y: 1 }, mode: 'cwu' })), 11);
});

t('a place is kept within reach, and nonsense is no place', () => {
    assert.deepStrictEqual(vfoPlace.cleanPlace({ x: 9, y: 0 }), { x: 1.9, y: 0 });
    assert.deepStrictEqual(vfoPlace.cleanPlace({ x: 0, y: -0.1 }), { x: 0, y: -0.5 });
    assert.deepStrictEqual(vfoPlace.cleanPlace({ x: 0, y: 0 }), { x: 0, y: 0.5 });
    for (const p of [null, 5, {}, { x: 'a', y: 1 }, { x: NaN, y: 1 }]) assert.strictEqual(vfoPlace.cleanPlace(p), null);
});

t('a tone at the CW limit is still early in the near ear at every pitch', () => {
    const { left, right } = heard(45);
    for (let hz = 400; hz <= 900; hz += 50) {
        const lead = wrap(response(right, hz).phase - response(left, hz).phase);
        assert.ok(lead > 0.5 && lead < 3, `${hz} Hz: ${lead}`);
    }
});

// --- the node -----------------------------------------------------------------

function param(value) {
    return {
        value,
        ramps: [],
        setTargetAtTime(v) { this.value = v; },
        cancelScheduledValues() {},
        setValueAtTime(v) { this.value = v; },
        linearRampToValueAtTime(v, at) { this.ramps.push([v, at]); this.value = v; },
    };
}

function fakeContext(extra = {}) {
    const made = [];
    const node = (kind) => {
        const n = {
            kind,
            out: new Set(),
            gain: param(1),
            pan: param(0),
            connect(to) { this.out.add(to); return to; },
            disconnect(from) { if (from) this.out.delete(from); else this.out.clear(); },
        };
        made.push(n);
        return n;
    };
    const ctx = { made, sampleRate: 12000, currentTime: 0, state: 'running', destination: node('destination') };
    for (const [fn, kind] of Object.entries({
        createGain: 'gain', createStereoPanner: 'panner', createConvolver: 'conv', createChannelSplitter: 'splitter',
        createChannelMerger: 'merger', createIIRFilter: 'iir', createDelay: 'delay', createDynamicsCompressor: 'comp',
        createScriptProcessor: 'script', createBufferSource: 'source',
    })) {
        ctx[fn] = () => node(kind);
    }
    ctx.createDelay = () => ({ ...node('delay'), delayTime: param(0) });
    ctx.createDynamicsCompressor = () => ({
        ...node('comp'), threshold: param(0), knee: param(0), ratio: param(1), attack: param(0), release: param(0),
    });
    ctx.createAnalyser = () => ({ ...node('analyser'), fftSize: 2048, getFloatTimeDomainData() {} });
    ctx.createBuffer = (ch, n) => ({ ch, n, copyToChannel() {} });
    ctx.resume = () => Promise.resolve();
    ctx.close = () => Promise.resolve();
    ctx.addEventListener = () => {};
    ctx.removeEventListener = () => {};
    return Object.assign(ctx, extra);
}

// The convolver paths a node feeds.
const convs = (node) => [...node.out].flatMap((n) => [...n.out]).filter((n) => n.kind === 'conv');
const LEFT = from(-90);
const RIGHT = from(90);
const later = (ms) => new Promise((r) => setTimeout(r, ms));

t('until the head data is here a stream stays panned; a failure is told and tried again', async () => {
    const { flat, input, p } = placed();
    p.set(RIGHT);
    assert.strictEqual(convs(input).length, 0);
    assert.strictEqual(flat.gain.value, 1);
    const said = [];
    const off = headData.onHead((s) => said.push(s));
    const warn = console.warn;
    console.warn = () => {};
    await headData.loadHead(async () => ({ ok: false, status: 404 }));
    await headData.loadHead(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(99) }));
    console.warn = warn;
    assert.strictEqual(headData.getHead(), null);
    const asked = [];
    await headData.loadHead(async (url) => { asked.push(url); return { ok: true, arrayBuffer: async () => bytes() }; });
    await headData.loadHead(async (url) => { asked.push(url); });
    assert.deepStrictEqual(asked, ['hrtf/kemar.bin'], 'once it is here it is not fetched again');
    assert.deepStrictEqual(said, ['loading', 'failed', 'loading', 'failed', 'loading', 'ready']);
    off();
});

function placed(ctx = fakeContext()) {
    const input = ctx.createGain();
    const flat = ctx.createGain();
    const out = ctx.createGain();
    flat.connect(out);
    return { ctx, input, flat, out, p: new m.Placement(ctx, { input, flat, out }) };
}

t('off, there is no convolver and the flat path is left alone', () => {
    const { input, flat, p } = placed();
    p.set(null);
    assert.strictEqual(convs(input).length, 0);
    assert.strictEqual(flat.gain.value, 1);
    assert.strictEqual(flat.gain.ramps.length, 0);
});

t('on, off and moving crossfade, and the old path goes once it has rung out', async () => {
    const { input, flat, out, p } = placed();
    p.set(RIGHT);
    assert.strictEqual(convs(input).length, 1);
    assert.strictEqual(convs(input)[0].normalize, false);
    assert.ok(convs(input)[0].out.has(out));
    assert.strictEqual(flat.gain.value, 0);
    p.set(LEFT);
    assert.strictEqual(convs(input).length, 2, 'both while it fades');
    assert.deepStrictEqual([...input.out].map((n) => n.gain.value), [0, 1], 'the old one is fed no more, and not cut off');
    p.set({ ...LEFT });
    assert.strictEqual(convs(input).length, 2, 'nothing for the same place again');
    await later(200);
    assert.strictEqual(convs(input).length, 1);
    p.set(null);
    assert.strictEqual(flat.gain.value, 1);
    await later(200);
    assert.strictEqual(convs(input).length, 0);
});

t('a path with echoes is kept until they are over', async () => {
    const { input, p } = placed();
    p.set({ ...RIGHT, echo: 0.5 });
    p.set(null);
    await later(110);
    assert.strictEqual(convs(input).length, 1);
    await later(200);
    assert.strictEqual(convs(input).length, 0);
});

t('a browser without a convolver stays panned', () => {
    const { flat, p } = placed(fakeContext({ createConvolver: undefined }));
    p.set(RIGHT);
    assert.strictEqual(flat.gain.value, 1);
});

// --- the main receiver --------------------------------------------------------

function player(ctx) {
    window.AudioContext = function () { return ctx; };
    const p = new m.AudioPlayer();
    p._createContext(12000);
    return p;
}

t('the main receiver is placed, panned again, and follows a new context', () => {
    const p = player(fakeContext());
    p.setPan(1);
    assert.strictEqual(convs(p.gain).length, 0, 'only panned');
    p.setPan(1, { place: RIGHT });
    assert.strictEqual(p.place, RIGHT);
    assert.strictEqual(convs(p.gain).length, 1);
    assert.strictEqual(p.sides.gain.value, 0);
    window.AudioContext = function () { return fakeContext(); };
    p._createContext(24000);
    assert.strictEqual(convs(p.gain).length, 1, 'placed in the new one from the start');
    assert.strictEqual(p.sides.gain.value, 0);
    p.setPan(null);
    assert.strictEqual(p.place, null);
    assert.strictEqual(p.sides.gain.value, 1);
    p.placement.release();
});

t('binaural and the widener stand aside while placed, and the settings are kept', () => {
    const spec = { ...m.FILTER_DEFAULTS, binaural: { enabled: true }, stereo: { ...m.FILTER_DEFAULTS.stereo, enabled: true } };
    assert.strictEqual(m.withImage(spec, 1).binaural.enabled, true);
    const held = m.withImage(spec, 1, true);
    assert.strictEqual(held.binaural.enabled, false);
    assert.strictEqual(held.stereo.enabled, false);
    const p = player(fakeContext());
    p.setBinauralSign(1);
    p.setFilters(spec);
    assert.ok(p.chain && p.chain.parts.binaural);
    p.setPan(-1, { place: LEFT });
    assert.ok(!(p.chain && p.chain.parts.binaural), 'out while placed');
    assert.strictEqual(p.filterSpec.binaural.enabled, true);
    p.setPan(-1);
    assert.ok(p.chain && p.chain.parts.binaural, 'and back');
    p.placement.release();
    p._dropFading();
});

// --- the extra VFOs -----------------------------------------------------------

const slot = (frequency, mode = 'lsb') => ({ frequency, mode, bandwidthLow: -2700, bandwidthHigh: -50, binBandwidth: null });

// A receiver on A with the others listening, and what its main stream was told.
function listening(slots, deps = {}) {
    let state = { active: 'A', slots: { A: null, B: null, C: null, D: null, ...slots } };
    for (const id of ['B', 'C', 'D']) if (slots[id]) state = m.setListen(state, id, true, { limit: 4 });
    m.setVfos(state);
    const ctx = fakeContext();
    const told = [];
    const subs = new m.SubReceivers({
        ctx, subOutput: ctx.createGain(), on: () => () => {}, setPan: (p, o) => told.push([p, (o && o.place) || null]),
    }, {
        makeConnection: () => new Proxy({ on: () => () => {}, state: 'idle' }, {
            get: (o, k) => (k in o ? o[k] : () => {}),
        }),
        decoderClass: () => null,
        limit: { get: () => 4, on: () => () => {} },
        now: () => 0,
        timers: { set: () => 1, clear() {} },
        ...deps,
    });
    subs.update({ running: true, open: true, tuning: { ...slots.A }, threshold: null });
    const voice = (id) => subs._voice([...subs.lanes.values()].find((l) => l.slotId === id));
    return { subs, told, voice, main: () => told[told.length - 1] };
}

t('the extra VFOs are placed with the main one, each by its own mode, and plain IQ never is', () => {
    const { subs, voice, main } = listening({ A: slot(7100000), B: slot(7110000), C: slot(7120000, 'iq'), D: slot(7030000, 'cwu') });
    const [b, c, d] = ['B', 'C', 'D'].map(voice);
    assert.strictEqual(b.placement.place, null);
    m.setPlaced3d(true);
    assert.strictEqual(degrees(main()[1]), 0, 'the main one is told: between the other two');
    assert.strictEqual(degrees(b.placement.place), 90);
    assert.strictEqual(b.placement.place.echo, 0.5);
    assert.strictEqual(c.placement.place, null, 'I and Q are not two ears');
    assert.strictEqual(degrees(d.placement.place), -45);
    assert.strictEqual(d.placement.place.echo, 0);
    m.setPlaced3d(false);
    assert.strictEqual(b.placement.place, null);
    assert.deepStrictEqual(main(), [0, null]);
    subs.dispose();
});

t('moving one moves only it, the main one too, and choosing a side takes it back', () => {
    const { subs, told, voice, main } = listening({ A: slot(7100000), B: slot(7110000), C: slot(7120000) });
    m.setPlaced3d(true);
    const [b, c] = [voice('B'), voice('C')];
    const [wasC, tells] = [c.placement.place, told.length];
    subs.setPlace('B', { x: 0.3, y: -1 }, { lazy: true });
    assert.deepStrictEqual(b.placement.place, { x: 0.3, y: -1, echo: 0.5 });
    assert.strictEqual(c.placement.path && c.placement.place, wasC);
    assert.strictEqual(told.length, tells, 'the main one has not moved');
    subs.setPlace('A', { x: -1, y: 0 });
    assert.deepStrictEqual(main()[1], { x: -1, y: 0, echo: 0.5 });
    m.setVfos({ ...m.getVfos(), slots: { ...m.getVfos().slots, B: slot(7000000) } });
    assert.strictEqual(b.placement.place.y, -1, 'retuned past the others, it stays put');
    subs.setOutput('B', 'right');
    assert.strictEqual(degrees(b.placement.place), 90);
    assert.ok(!m.listenOf(m.getVfos(), 'B').place);
    m.setVfos(m.withoutPlaces(m.getVfos()));
    assert.ok(!m.listenOf(m.getVfos(), 'A').place);
    subs.dispose();
});

t('the head data is asked for once a switch-on, and the VFOs move when it comes', () => {
    let here = null;
    let asked = 0;
    let arrive = null;
    const { subs, main } = listening({ A: slot(7100000), B: slot(7110000) }, {
        head: { get: () => here, load: () => { asked++; }, on: (fn) => { arrive = fn; return () => {}; } },
    });
    assert.strictEqual(asked, 0, 'not before 3D is on');
    m.setPlaced3d(true);
    subs.setVolume('B', 0.4);
    assert.strictEqual(asked, 1);
    assert.deepStrictEqual(main(), [-1, null], 'panned meanwhile');
    here = head;
    arrive('ready');
    assert.strictEqual(degrees(main()[1]), -90);
    here = null;
    m.setPlaced3d(false);
    m.setPlaced3d(true);
    assert.strictEqual(asked, 2);
    subs.dispose();
});

// --- the setting --------------------------------------------------------------

t('the switch is off by default, survives a reload, and leaves no trace when off', () => {
    store.clear();
    assert.strictEqual(m.placedIn3d(m.loadVfos()), false);
    m.saveVfos(m.withPlaced3d(m.loadVfos(), true));
    assert.strictEqual(m.placedIn3d(m.loadVfos()), true);
    m.saveVfos(m.withPlaced3d(m.loadVfos(), false));
    assert.ok(!('place3d' in m.loadVfos()));
});

t('so does where a VFO was put', () => {
    store.clear();
    m.setVfos(m.loadVfos());
    m.setVfoListen('C', { place: { x: 1, y: 0.5 } });
    assert.deepStrictEqual(m.listenOf(m.loadVfos(), 'C').place, { x: 1, y: 0.5 });
    assert.ok(!('place' in m.listenOf(m.loadVfos(), 'B')));
    assert.strictEqual(m.withoutPlaces(m.withoutPlaces(m.getVfos())).listen.C.place, undefined);
});

// --- the view -----------------------------------------------------------------

const BOX = { left: 100, top: 50, width: 230, height: 230 };    // 50 px to the metre
const vfo = (id, mode, place, moved = false) => ({ id, mode, place, moved, colour: '#fc0' });

function view(vfos) {
    m.reset();
    const moves = [];
    let resets = 0;
    const props = { vfos, onMove: (...a) => moves.push(a), onReset: () => { resets++; } };
    const draw = () => m.render(m.PlaceView, props);
    let r = draw();
    m.walk(r.tree).find((n) => n.type === 'svg').props.ref.current = { getBoundingClientRect: () => BOX };
    const dot = (id) => m.walk(r.tree).filter((n) => n.type === 'g').find((n) => n.props['aria-label'].startsWith(`VFO ${id}:`));
    const event = (x, y, more) => ({
        clientX: x, clientY: y, button: 0, pointerId: 1, currentTarget: { setPointerCapture() {}, focus() {} },
        preventDefault() {}, stopPropagation() {}, ...more,
    });
    return { moves, dot, event, resets: () => resets, tree: () => r.tree, again: () => { r = draw(); return r; }, first: r };
}

t('up is ahead and right is right, whatever shape the box', () => {
    const p = m.pointAt(BOX, 100 + 115 + 50, 50 + 115 - 50);
    near(p.x, 1, 1e-9);
    near(p.y, 1, 1e-9);
    near(m.pointAt({ ...BOX, width: 330 }, 100 + 165 + 50, 165).x, 1, 1e-9);
    assert.strictEqual(degrees(m.keptPlace({ x: 1, y: -1 }, 'usb')), 135);
    assert.strictEqual(degrees(m.keptPlace({ x: 1, y: -1 }, 'cwl')), 45);
});

t('a dot follows the pointer from where it was taken hold of, and the last place is saved', () => {
    const v = view([vfo('A', 'usb', { x: -1.9, y: 0 }), vfo('B', 'usb', { x: 1, y: 0 })]);
    const [x, y] = [100 + 115 + 50 + 6, 50 + 115];       // 6 px off its middle
    v.dot('B').props.onPointerDown(v.event(x, y));
    v.dot('B').props.onPointerMove(v.event(x - 25, y - 50));
    v.again();
    assert.strictEqual(v.dot('B').props.transform, 'translate(0.5 -1)');
    assert.deepStrictEqual(v.moves, [['B', { x: 0.5, y: 1 }, { lazy: true }]]);
    v.dot('B').props.onPointerMove(v.event(x - 50, y - 50));
    assert.strictEqual(v.moves.length, 1, 'not one per event');
    v.dot('B').props.onPointerUp(v.event(x - 50, y - 50));
    assert.deepStrictEqual(v.moves[1], ['B', { x: 0, y: 1 }, { lazy: false }]);
    v.dot('A').props.onPointerMove(v.event(0, 0));
    assert.strictEqual(v.moves.length, 2, 'a pointer passing over moves nothing');
});

t('a press alone moves nothing, and closing the panel mid-drag keeps the last place', () => {
    const v = view([vfo('B', 'usb', { x: 1, y: 0 })]);
    v.dot('B').props.onPointerDown(v.event(265, 165));
    v.dot('B').props.onPointerUp(v.event(265, 165));
    assert.strictEqual(v.moves.length, 0);
    v.dot('B').props.onPointerDown(v.event(265, 165));
    v.dot('B').props.onPointerMove(v.event(265, 115));
    v.first.cleanups.forEach((off) => off());
    assert.deepStrictEqual(v.moves[v.moves.length - 1], ['B', { x: 1, y: 1 }, { lazy: false }]);
});

t('the arrow keys move a VFO, and only turn one on CW', () => {
    const v = view([vfo('A', 'usb', { x: 1, y: 0 }), vfo('B', 'cwu', vfoPlace.placeFor({ pan: 1, mode: 'cwu' }))]);
    const press = (id, k) => { v.dot(id).props.onKeyDown(v.event(0, 0, { key: k })); return v.moves[v.moves.length - 1][1]; };
    assert.deepStrictEqual(press('A', 'ArrowUp'), { x: 1, y: 0.15 });
    assert.deepStrictEqual(press('A', 'ArrowLeft'), { x: 0.85, y: 0 });
    assert.ok(degrees(press('B', 'ArrowLeft')) < 45);
    assert.strictEqual(degrees(press('B', 'ArrowRight')), 45);
    assert.ok(degrees(press('B', 'ArrowUp')) < 45);
    const n = v.moves.length;
    v.dot('A').props.onKeyDown(v.event(0, 0, { key: 'Tab' }));
    assert.strictEqual(v.moves.length, n);
});

t('the CW lines and Put back are there only when they mean something', () => {
    const has = (v, cls) => m.walk(v.tree()).some((n) => n.props && n.props.className === cls);
    const plain = view([vfo('A', 'usb', { x: 1, y: 0 })]);
    assert.ok(!has(plain, 'place__limit') && !has(plain, 'place__reset'));
    const both = view([vfo('A', 'usb', { x: 1, y: 0 }, true), vfo('B', 'cwl', { x: 0, y: 1.9 })]);
    assert.ok(has(both, 'place__limit'));
    m.walk(both.tree()).find((n) => n.props && n.props.className === 'place__reset').props.onClick();
    assert.strictEqual(both.resets(), 1);
});

(async () => {
    for (const [name, fn] of queue) {
        try { await fn(); console.log('ok    ' + name); pass++; }
        catch (e) { console.log('FAIL  ' + name + '\n      ' + (e && e.stack)); process.exitCode = 1; }
    }
    if (!process.exitCode) console.log(`\n${pass} passed`);
    process.exit(process.exitCode || 0);
})();
