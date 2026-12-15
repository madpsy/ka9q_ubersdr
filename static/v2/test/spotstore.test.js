// The spot store (lib/spotStore.js): one list per feed, and the CW and RTTY
// feeds from one stream.
//
// The skimmer's stream carries CW, RTTY and JTTY, and the server replays its
// buffer only when the stream is first subscribed. So the RTTY feed must fill
// from the same subscription as the CW feed — or an RTTY graph opened while
// the CW tab is showing would start empty, and stay so until the next RTTY
// spot — and neither list may hold the other's spots.

const assert = require('assert');

globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.location = { search: '', href: 'http://localhost/', protocol: 'http:', host: 'localhost' };
globalThis.WebSocket = function WebSocketStub() {
    return { close() {}, send() {}, addEventListener() {}, removeEventListener() {}, readyState: 0 };
};

const { dxcluster, subscribeSpots, spotsFor, _resetSpotStore } = require('./.build/spotstore.cjs');

// The socket, stood in for: who listens to which event, and which streams are held.
const handlers = new Map();
const held = new Map();
dxcluster.on = (event, fn) => {
    if (!handlers.has(event)) handlers.set(event, new Set());
    handlers.get(event).add(fn);
    return () => handlers.get(event).delete(fn);
};
dxcluster.acquire = (stream) => {
    held.set(stream, (held.get(stream) || 0) + 1);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        held.set(stream, held.get(stream) - 1);
    };
};
const send = (event, data) => { for (const fn of handlers.get(event) || []) fn(data); };
const listeners = (event) => (handlers.get(event) || new Set()).size;

let pass = 0;
const t = (name, fn) => {
    _resetSpotStore();
    handlers.clear();
    held.clear();
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + (e.stack || e.message)); process.exitCode = 1; }
};

let n = 0;
const spot = (mode, call) => ({
    frequency: 14000000 + (++n) * 100, dx_call: call, mode, comment: `CQ ${mode === 'CW' ? '' : mode}`.trim(),
    time: new Date(Date.UTC(2026, 11, 15, 12, 0, n)).toISOString(), band: '20m', wpm: mode === 'CW' ? 25 : 45,
});
const calls = (list) => list.map((s) => s.callsign).sort();

t('CW and RTTY share one subscription to the skimmer stream', () => {
    const offCw = subscribeSpots('cw', () => {});
    const offRtty = subscribeSpots('rtty', () => {});
    assert.strictEqual(held.get('cw_spots'), 1, 'subscribed once');
    assert.strictEqual(listeners('cw_spot'), 1, 'one listener');
    offCw();
    assert.strictEqual(held.get('cw_spots'), 1, 'still held for RTTY');
    offRtty();
    assert.strictEqual(held.get('cw_spots'), 0, 'released with the last');
    assert.strictEqual(listeners('cw_spot'), 0);
});

t('each feed keeps its own mode, and neither keeps JTTY', () => {
    const got = {};
    const offCw = subscribeSpots('cw', (l) => { got.cw = l; });
    const offRtty = subscribeSpots('rtty', (l) => { got.rtty = l; });
    send('cw_spot', spot('CW', 'G4CW'));
    send('cw_spot', spot('RTTY', 'G4RY'));
    send('cw_spot', spot('JTTY', 'G4JT'));
    assert.deepStrictEqual(calls(got.cw), ['G4CW']);
    assert.deepStrictEqual(calls(got.rtty), ['G4RY']);
    assert.strictEqual(got.rtty[0].kind, 'rtty');
    assert.strictEqual(got.rtty[0].baud, 45);
    offCw();
    offRtty();
});

t('the RTTY list is filled while only the CW tab holds the stream', () => {
    // The CW tab is showing; the RTTY graph is not open yet.
    const offCw = subscribeSpots('cw', () => {});
    send('cw_spot', spot('RTTY', 'DL1RY'));
    send('cw_spot', spot('CW', 'DL1CW'));
    // Opened now: no replay comes (the stream is already held), and it does
    // not need one.
    let first = null;
    const offRtty = subscribeSpots('rtty', (l) => { if (first === null) first = l; });
    assert.deepStrictEqual(calls(first), ['DL1RY'], 'the RTTY heard so far, at once');
    assert.strictEqual(held.get('cw_spots'), 1);
    offRtty();
    offCw();
});

t('a replayed buffer adds nothing already held, and tells nobody', () => {
    let emits = 0;
    const off = subscribeSpots('rtty', () => { emits++; });
    const s = spot('RTTY', 'OH2BH');
    send('cw_spot', s);
    const before = emits;
    send('cw_spot', { ...s });
    assert.strictEqual(emits, before);
    assert.strictEqual(spotsFor('rtty').length, 1);
    off();
});

console.log(`\nall ${pass} spot store tests ${process.exitCode ? 'run, some failed' : 'passed'}`);
