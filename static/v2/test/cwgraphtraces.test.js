// The CW graph's waterfall finding probable CW signals in the band spectrum
// (extensions/cw-spots/graph-waterfall.js: cwWfFindTraces), which the Runners
// column lists as "Unknown" where no spot names them.
//
// What matters here:
//
//   * **A keyed station is found**, at its frequency: narrow, on and off on one
//     frequency, over the noise. Between two bins, it is placed between them.
//   * **What is not a station is not**: a carrier that never stops, clicks and
//     crashes that light up a stretch of band at once, a wide signal, a
//     station too weak to stand out, one heard only long ago.
//   * **With several frames a second, keying is seen within the second**: a
//     station's level swings between key down and the spaces, a carrier's
//     does not, even one that stops and starts like a station.
//   * **The Runners column** (CwWaterfallView._unknownRunners): a trace that is
//     a runner is not listed again; one near any other spot is listed as that
//     spot, by its callsign; only the rest are Unknown. An Unknown tunes on a
//     click, never with a lookup, and hovering one does not tune.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FILE = path.resolve(__dirname, '../../extensions/cw-spots/graph-waterfall.js');
// Loaded before it in the page: which graph this is, CW or RTTY (?mode=rtty).
const MODE_FILE = path.resolve(__dirname, '../../extensions/cw-spots/graph-mode.js');

// The scripts as the page runs them, in a context of their own: the CW graph's
// (search ''), or the RTTY graph's ('?mode=rtty').
function loadGraph(search) {
    const box = {
        console, Math, Date, Uint8Array, Uint16Array, Uint32Array, Float32Array, Float64Array, Number, Object, Array, String, Set,
        URLSearchParams,
        // The view draws on the next animation frame; nothing here waits for one.
        requestAnimationFrame: () => 0,
        // The view's offscreen picture; nothing is drawn.
        document: { createElement: () => ({ getContext: () => ({}), width: 0, height: 0 }) },
        window: { location: { search } },
    };
    vm.createContext(box);
    // The files are plain scripts: their top-level classes and functions
    // become the context's own once they have run.
    vm.runInContext(`${fs.readFileSync(MODE_FILE, 'utf8')}\n${fs.readFileSync(FILE, 'utf8')}\nthis.CwWaterfallHistory = CwWaterfallHistory; this.cwWfFindTraces = cwWfFindTraces; this.CwWaterfallView = CwWaterfallView; this.CW_GRAPH_MODE = CW_GRAPH_MODE; this.cwGraphKeeps = cwGraphKeeps;`, box);
    return box;
}
const sandbox = loadGraph('');
const rttySandbox = loadGraph('?mode=rtty');
const { CwWaterfallHistory, CwWaterfallView } = sandbox;
// Its arrays are the vm's own, which deepStrictEqual tells from ours: plain
// copies compare as data.
const cwWfFindTraces = (...args) => JSON.parse(JSON.stringify(sandbox.cwWfFindTraces(...args)));

let pass = 0;
const t = (name, fn) => {
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + (e && e.stack || e)); process.exitCode = 1; }
};

// 40 m as the server describes it: 1750 bins of 200 Hz.
const META = { name: '40m', bin_count: 1750, bin_bandwidth: 200, center_frequency: 7175000 };
const NOISE = -110;

let seed = 5;
const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);

// A band of `seconds` seconds, `fps` frames a second; `paint(sec, db, hist,
// frame)` puts the signals in.
function band(seconds, paint, fps = 1) {
    const hist = new CwWaterfallHistory(META, 'classic', 'high');
    const t0 = Date.UTC(2026, 11, 8, 11, 0, 0);
    const db = new Float32Array(META.bin_count);
    for (let sec = 0; sec < seconds; sec++) {
        for (let fr = 0; fr < fps; fr++) {
            for (let i = 0; i < db.length; i++) db[i] = NOISE + 6 * (rnd() - 0.5);
            paint(sec, db, hist, fr);
            hist.add(t0 + sec * 1000 + fr * Math.floor(1000 / fps), db);
        }
    }
    return hist;
}

const binHz = (hist, bin) => hist.firstHz + bin * hist.bw;

// Calling CQ: six seconds sending, four listening.
const cq = (sec) => sec % 10 < 6;

t('a keyed station is found at its frequency', () => {
    let hist;
    hist = band(180, (sec, db, h) => {
        if (cq(sec)) db[h.binOf(7025000)] = NOISE + 25;
    });
    const found = cwWfFindTraces(hist, 7000000, 7040000);
    assert.strictEqual(found.length, 1, JSON.stringify(found));
    assert.ok(Math.abs(found[0].frequency - 7025000) <= 100, `at ${found[0].frequency}`);
    assert.ok(found[0].snr > 20, `snr ${found[0].snr}`);
    assert.ok(found[0].duty > 0.5 && found[0].duty < 0.7, `duty ${found[0].duty}`);
});

t('a station between two bins is placed between them', () => {
    const hist = band(180, (sec, db, h) => {
        if (!cq(sec)) return;
        const b = h.binOf(7020000);
        db[b] = NOISE + 25;
        db[b + 1] = NOISE + 25;
    });
    const found = cwWfFindTraces(hist, 7000000, 7040000);
    assert.strictEqual(found.length, 1, JSON.stringify(found));
    const mid = binHz(hist, hist.binOf(7020000)) + hist.bw / 2;
    assert.ok(Math.abs(found[0].frequency - mid) <= 30, `at ${found[0].frequency}, mid ${mid}`);
});

t('a carrier that never stops is not a station', () => {
    const hist = band(180, (sec, db, h) => { db[h.binOf(7035000)] = NOISE + 30; });
    assert.deepStrictEqual(cwWfFindTraces(hist, 7000000, 7040000), []);
});

t('clicks across the band, a wide signal and a weak one are not stations', () => {
    const hist = band(180, (sec, db, h) => {
        // A crash every few seconds, 3 kHz wide.
        if (sec % 4 === 0) for (let k = -7; k <= 7; k++) db[h.binOf(7010000) + k] = NOISE + 30;
        // A wide signal, 2.4 kHz, with pauses.
        if (cq(sec)) for (let k = -6; k <= 6; k++) db[h.binOf(7030000) + k] = NOISE + 20;
        // A station only 5 dB out of the noise.
        if (cq(sec)) db[h.binOf(7015000)] = NOISE + 5;
    });
    assert.deepStrictEqual(cwWfFindTraces(hist, 7000000, 7040000), []);
});

t('a station is found among the rest, and one long gone is not', () => {
    const hist = band(180, (sec, db, h) => {
        if (cq(sec)) db[h.binOf(7025000)] = NOISE + 25;
        db[h.binOf(7035000)] = NOISE + 30;                       // carrier
        if (sec < 60 && cq(sec)) db[h.binOf(7005000)] = NOISE + 25;  // gone two minutes ago
        if (sec % 4 === 0) for (let k = -7; k <= 7; k++) db[h.binOf(7010000) + k] = NOISE + 30;
    });
    const found = cwWfFindTraces(hist, 7000000, 7040000);
    assert.deepStrictEqual(found.map((f) => Math.round(f.frequency / 1000)), [7025]);
});

t('only the range asked about is searched, and too little history finds nothing', () => {
    const hist = band(180, (sec, db, h) => { if (cq(sec)) db[h.binOf(7025000)] = NOISE + 25; });
    assert.deepStrictEqual(cwWfFindTraces(hist, 7030000, 7040000), []);
    const young = band(5, (sec, db, h) => { db[h.binOf(7025000)] = NOISE + 25; });
    assert.deepStrictEqual(cwWfFindTraces(young, 7000000, 7040000), []);
});

t('with several frames a second, a keyed station is found by its swing', () => {
    // Ten frames a second; key down on alternate frames, as dits and spaces.
    const hist = band(120, (sec, db, h, fr) => {
        if (cq(sec) && fr % 2 === 0) db[h.binOf(7025000)] = NOISE + 20;
    }, 10);
    const found = cwWfFindTraces(hist, 7000000, 7040000);
    assert.strictEqual(found.length, 1, JSON.stringify(found));
    assert.ok(Math.abs(found[0].frequency - 7025000) <= 100, `at ${found[0].frequency}`);
    assert.ok(found[0].swing > 15, `swing ${found[0].swing}`);
});

t('with several frames a second, a steady signal that stops and starts is not a station', () => {
    // On and off like a station calling CQ, but steady while on: the off-time
    // rule alone would take it, the swing does not.
    const hist = band(120, (sec, db, h) => {
        if (cq(sec)) db[h.binOf(7025000)] = NOISE + 20;
    }, 10);
    assert.deepStrictEqual(cwWfFindTraces(hist, 7000000, 7040000), []);
    // ...where with a frame a second there is nothing else to go on, and it is.
    const once = band(120, (sec, db, h) => { if (cq(sec)) db[h.binOf(7025000)] = NOISE + 20; });
    assert.strictEqual(cwWfFindTraces(once, 7000000, 7040000).length, 1);
});

// A view on a canvas that draws nothing, for a graph that records its tuning.
function viewOf(hist, spots, { hoverTune = true, runners = [], View = CwWaterfallView } = {}) {
    const canvas = {
        getContext: () => ({}),
        addEventListener: () => {},
        style: {},
        getBoundingClientRect: () => ({ left: 0, top: 0 }),
    };
    const tuned = [];
    const graph = {
        bandFilter: '40m',
        hoverTune,
        getFilteredSpots: () => spots,
        getRunners: () => runners,
        waterfallActive: () => false,
        tuneToSpot: (s) => tuned.push(['tune', s]),
        tuneToSpotClick: (s) => tuned.push(['click', s]),
    };
    const view = new View(graph, canvas);
    view.stream = { history: hist };
    return { view, tuned, graph };
}

const at = (hz, secAgo = 0) => new Date(Date.UTC(2026, 11, 8, 11, 3, 0) - secAgo * 1000);
const F = { lo: 7000000, hi: 7040000 };
// Three keyed stations, at 7.010, 7.020 and 7.030 MHz.
const three = () => band(180, (sec, db, h) => {
    if (!cq(sec)) return;
    for (const hz of [7010000, 7020000, 7030000]) db[h.binOf(hz)] = NOISE + 25;
});

t('the column: a runner is not listed again, a spot names its trace, the rest are Unknown', () => {
    const hist = three();
    const runner = { dx_call: 'G4ABC', frequency: 7010100, timestamp: at(0), comment: 'CQ' };
    const heard = { dx_call: 'DL1XYZ', frequency: 7020000, timestamp: at(30), comment: 'TU' };
    const { view } = viewOf(hist, [runner, heard]);
    const list = view._unknownRunners([runner], F);
    assert.strictEqual(list.length, 2, JSON.stringify(list));
    assert.strictEqual(list[0], heard, 'the trace near DL1XYZ is DL1XYZ');
    assert.strictEqual(list[1].unknown, true);
    assert.ok(Math.abs(list[1].frequency - 7030000) <= 100, `Unknown at ${list[1].frequency}`);
    assert.strictEqual(list[1].dx_call, '');
});

t('an Unknown becomes its callsign once spotted, and stays one object while unnamed', () => {
    const hist = three();
    const spots = [];
    const { view } = viewOf(hist, spots);
    const first = view._unknownRunners([], F);
    assert.deepStrictEqual([...first].map((u) => u.unknown), [true, true, true]);
    const again = view._unknownRunners([], F);
    assert.strictEqual(again[2], first[2], 'the same object, so a hover stays on it');
    // A spot arrives near 7.030: it is named at once, before the next second.
    const spot = { dx_call: 'K1ABC', frequency: 7030100, timestamp: at(0), comment: 'DE' };
    spots.push(spot);
    const named = view._unknownRunners([], F);
    assert.strictEqual(named[2], spot);
    assert.strictEqual(named[0], first[0], 'the others carry on as they were');
});

t('an Unknown tunes on a click, without a lookup, and hovering it does not tune', () => {
    const hist = three();
    const { view, tuned } = viewOf(hist, []);
    const [u] = view._unknownRunners([], F);
    view.runnerBoxes = [{ x: 100, y: 50, w: 60, h: 12, spot: u }];
    view._onMove({ clientX: 120, clientY: 55 });
    assert.strictEqual(view.hovered, u, 'hovered, for its tooltip');
    assert.deepStrictEqual(tuned, [], 'hover tune leaves it alone');
    view._onClick({ clientX: 120, clientY: 55 });
    assert.strictEqual(tuned.length, 1);
    assert.strictEqual(tuned[0][0], 'tune', 'a plain tune: no lookup');
    assert.strictEqual(tuned[0][1], u);
    // A real spot in the same place still hover-tunes, and a click looks it up.
    const spot = { dx_call: 'G4ABC', frequency: 7010000, timestamp: at(0) };
    view.runnerBoxes = [{ x: 100, y: 50, w: 60, h: 12, spot }];
    view._onMove({ clientX: 121, clientY: 55 });
    view._onClick({ clientX: 121, clientY: 55 });
    assert.deepStrictEqual(tuned.slice(1).map((x) => x[0]), ['tune', 'click']);
});

t('the Unknowns toggle hides the Unknowns, not a trace a spot has named', () => {
    const spot = { dx_call: 'K1ABC', frequency: 7030100, timestamp: at(0), comment: 'DE' };
    const { view } = viewOf(three(), [spot]);
    const calls = () => [...view._columnList(F)].map((u) => u.unknown ? 'Unknown' : u.dx_call);
    assert.deepStrictEqual(calls(), ['Unknown', 'Unknown', 'K1ABC']);
    view.setShowUnknowns(false);
    assert.deepStrictEqual(calls(), ['K1ABC']);
    view.setShowUnknowns(true);
    assert.deepStrictEqual(calls(), ['Unknown', 'Unknown', 'K1ABC']);
});

t('the Unknowns toggle is on at first, and is remembered', () => {
    const saved = {};
    sandbox.localStorage = { getItem: (k) => saved[k] ?? null, setItem: (k, v) => { saved[k] = v; } };
    const { view } = viewOf(three(), []);
    assert.strictEqual(view.showUnknowns, true, 'on by default');
    view.setShowUnknowns(false);
    assert.strictEqual(viewOf(three(), []).view.showUnknowns, false, 'off, the next time the page opens');
    view.setShowUnknowns(true);
    assert.strictEqual(viewOf(three(), []).view.showUnknowns, true);
    delete sandbox.localStorage;
});

// ── the RTTY graph (graph.html?mode=rtty) ──────────────────────────────────

t('the RTTY graph keeps RTTY spots, the CW graph CW, and neither JTTY', () => {
    const spots = [
        { mode: 'CW', comment: 'CQ' },
        { mode: 'RTTY', comment: 'CQ RTTY' },
        { mode: 'JTTY', comment: 'CQ JTTY' },
        // From a server that sent no mode: the comment's word, else CW.
        { comment: 'DE RTTY' },
        { comment: 'CQ' },
    ];
    assert.deepStrictEqual(spots.map((s) => sandbox.cwGraphKeeps(s)), [true, false, false, false, true]);
    assert.deepStrictEqual(spots.map((s) => rttySandbox.cwGraphKeeps(s)), [false, true, false, true, false]);
    assert.strictEqual(sandbox.CW_GRAPH_MODE.dialOffsetHz, 0);
    assert.strictEqual(rttySandbox.CW_GRAPH_MODE.dialOffsetHz, 1085, 'the FSK decoder\'s Ham mark tone');
});

t('the RTTY graph lists no Unknowns, whatever the CW graph\'s toggle says', () => {
    rttySandbox.localStorage = { getItem: () => 'on', setItem: () => {} };
    const runner = { dx_call: 'G4ABC', frequency: 7010100, timestamp: at(0), comment: 'CQ RTTY' };
    const { view } = viewOf(three(), [runner], { runners: [runner], View: rttySandbox.CwWaterfallView });
    assert.strictEqual(view.showUnknowns, false);
    view.setShowUnknowns(true);
    assert.strictEqual(view.showUnknowns, false, 'the toggle is not there to turn on');
    const list = view._columnList(F);
    assert.strictEqual(list.length, 1, JSON.stringify(list));
    assert.strictEqual(list[0], runner, 'the runners alone, no traces');
    delete rttySandbox.localStorage;
});

console.log(`\nall ${pass} CW graph trace tests ${process.exitCode ? 'run, some failed' : 'passed'}`);
