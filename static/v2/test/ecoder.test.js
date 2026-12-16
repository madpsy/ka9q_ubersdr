// Expert Electronics E-Coder: its reports, the dial's feel, the LEDs, and the
// driver — tap and hold, Shift, a knob's second function, picking — plus the
// surface plumbing that makes it a choice beside the RC-28 and the TM-2.
//
// The reports are the HL2 transceiver's test vectors (ecoder.vectors.json,
// copied from hermeslite2's transceiver/web/src/engine), which its page and its
// server both read, from a real panel. The device here is a stand-in for
// WebHID's HIDDevice and the clock is moved by hand.

const assert = require('assert');
const E = require('./.build/ecoder.cjs');
const snapshots = require('./.build/bridgesnapshots.cjs');
const VECTORS = require('./ecoder.vectors.json');

let pass = 0;
const t = (name, fn) => {
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + (e.stack || e.message)); process.exitCode = 1; }
};
const async_t = [];
const at = (name, fn) => async_t.push([name, fn]);

const bytes = (hex) => hex.match(/../g).map((h) => parseInt(h, 16));

// An input report as the panel sends it.
function rep({ b1 = 0, b2 = 0, b3 = 0, dial = 0, knobs = [0, 0, 0] } = {}) {
    const b = new Array(17).fill(0);
    b[0] = 0xff;
    b[1] = b1;
    b[2] = b2;
    b[3] = b3;
    b[13] = dial & 0xff;
    knobs.forEach((k, i) => { b[14 + i] = k & 0xff; });
    return b;
}
// The report for a set of switches held (the word's bytes).
const held = (word) => ({ b1: word & 0xff, b2: (word >> 8) & 0xff, b3: (word >> 16) & 0xff });

// --- reports -----------------------------------------------------------------

t('reads every HL2 test vector as that project does', () => {
    assert.ok(VECTORS.length >= 10);
    for (const v of VECTORS) {
        assert.deepStrictEqual(E.parseReport(bytes(v.hex)), { word: v.word, dial: v.dial, knobs: v.knobs }, v.name);
    }
});

t('refuses what is not one of its reports', () => {
    assert.strictEqual(E.parseReport(new Array(16).fill(0)), null);
    assert.strictEqual(E.parseReport(null), null);
});

t('turns reports into events: each control, signed, several at once', () => {
    const ev = (o, was = 0) => E.reportEvents(E.parseReport(rep(o)), was);
    assert.deepStrictEqual(ev({}), []);
    assert.deepStrictEqual(ev({ dial: 13 }), [{ c: 'dial', delta: 13 }]);
    assert.deepStrictEqual(ev({ dial: -20 }), [{ c: 'dial', delta: -20 }]);
    assert.deepStrictEqual(ev({ knobs: [1, -1, 0] }), [{ c: 'knob', i: 0, delta: 1 }, { c: 'knob', i: 1, delta: -1 }]);
    assert.deepStrictEqual(ev({ b1: 0x02 }), [{ c: 'key', n: 1, down: true }]);
    assert.deepStrictEqual(ev({ b1: 0x02 }, 0x02), [], 'held: nothing new');
    assert.deepStrictEqual(ev({}, 0x02), [{ c: 'key', n: 1, down: false }]);
    assert.deepStrictEqual(ev({ b3: 0x08 }), [{ c: 'foot', down: true }]);
    assert.deepStrictEqual(ev({ b3: 0x20 }), [{ c: 'paddle', p: 'dot', down: true }]);
    assert.deepStrictEqual(ev({ b3: 0x10 }), [{ c: 'paddle', p: 'dash', down: true }]);
    assert.deepStrictEqual(ev({ b3: 0x02 }), [{ c: 'push', i: 1, down: true }]);
    assert.deepStrictEqual(ev({ b2: 0x40, b3: 0x21, dial: 3 }), [
        { c: 'dial', delta: 3 },
        { c: 'key', n: 14, down: true },
        { c: 'push', i: 0, down: true },
        { c: 'paddle', p: 'dot', down: true },
    ]);
});

// --- settings ----------------------------------------------------------------

t('settings: the defaults, and anything missing or wrong put back to them', () => {
    const d = E.defaultEcoderSettings();
    assert.deepStrictEqual(E.ecoderSettings(null), d);
    assert.deepStrictEqual(E.ecoderSettings('junk'), d);
    const s = E.ecoderSettings({
        dial: { rate: 'warp', hz: 99999, pulses: 0, accel: 'high', invert: true },
        knobs: [{ switches: false }, 'x'],
        shift: 40,
        labels: ['band +', 7, 'a very long label indeed'],
        leds: { green: { what: 'tx', blink: true }, dial: { what: 'mute' } },
        backlight: 'connected',
    });
    assert.deepStrictEqual(s.dial, { rate: 'auto', hz: 1000, pulses: 1, accel: 'high', invert: true });
    assert.deepStrictEqual(s.knobs, [{ switches: false, invert: false }, d.knobs[1], d.knobs[2]]);
    assert.strictEqual(s.shift, 14, 'clamped to a key');
    assert.deepStrictEqual(s.labels.slice(0, 3), ['BAND +', '', 'A VERY LONG ']);
    assert.strictEqual(s.labels.length, 14);
    assert.deepStrictEqual(s.leds.green, { what: 'second1', blink: true }, 'a transmit state is not one here');
    assert.deepStrictEqual(s.leds.dial, { what: 'mute', blink: false });
    assert.strictEqual(s.backlight, 'receiving');
});

t('every default mapping names a function this build has', () => {
    for (const [key, m] of Object.entries(E.ECODER_DEFAULT_MAPPINGS)) {
        assert.ok(E.findFunction(m.function, [], {}), `${key} → ${m.function}`);
        assert.ok(E.ecoderKeyRank(key), `${key} is one of the panel's controls`);
        assert.deepStrictEqual([m.throttleMs, m.mode], [0, 'none'], 'the driver paces itself');
    }
});

t('the maker\'s inserts are the defaults: band, mode, filter, lock and mute where they are printed', () => {
    const fn = (k) => E.ECODER_DEFAULT_MAPPINGS[k].function;
    assert.strictEqual(fn('key1_tap'), 'band_next');
    assert.strictEqual(fn('key6_tap'), 'band_prev');
    assert.strictEqual(fn('key2_tap'), 'mode_next');
    assert.strictEqual(fn('key8_tap'), 'bw_narrow');
    assert.strictEqual(fn('key13_tap'), 'tune_lock_toggle');
    assert.strictEqual(fn('key14_tap'), 'mute_toggle');
});

t('controls are named in the table by key number and insert, or the operator\'s own label', () => {
    E.setEcoderKeyNames([]);
    assert.strictEqual(E.ecoderKeyLabel('key4_tap'), 'Key 4 (ANF) — tap');
    assert.strictEqual(E.ecoderKeyLabel('key13_hold'), 'Key 13 (LOCK) — hold');
    assert.strictEqual(E.ecoderKeyLabel('key2_shift'), 'Key 2 (MODE UP) with Shift');
    assert.strictEqual(E.ecoderKeyLabel('knob2b_up'), 'Middle knob, second function — clockwise');
    assert.strictEqual(E.ecoderKeyLabel('foot_hold'), 'Footswitch — hold');
    E.setEcoderKeyNames(['', '', '', 'NR']);
    assert.strictEqual(E.ecoderKeyLabel('key4_tap'), 'Key 4 (NR) — tap');
    E.setEcoderKeyNames([]);
    // Laid out as the panel is: knobs, keys in number order (10 after 9, not
    // after 1), the jacks last.
    const r = (k) => E.ecoderKeyRank(k)[0];
    assert.ok(r('knob3b_hold') < r('key1_tap'));
    assert.ok(r('key9_shift') < r('key10_tap'));
    assert.ok(r('key14_shift') < r('foot_tap'));
    assert.strictEqual(E.ecoderKeyRank('nonsense'), null);
});

// --- the dial ----------------------------------------------------------------

const DIAL = { rate: 'auto', hz: 4, pulses: 8, accel: 'off', invert: false };

t('the dial by the mode: SSB about 1 kHz a turn, CW about 250 Hz, AM and FM faster', () => {
    const turn = (family) => new E.EcoderDial().turn(256, 0, DIAL, family).hz;
    assert.strictEqual(turn('ssb'), 1024);
    assert.strictEqual(turn('cw'), 256);
    assert.strictEqual(turn('am'), 5120);
    assert.strictEqual(turn('fm'), 12800);
    assert.strictEqual(E.modeFamily('cwl'), 'cw');
    assert.strictEqual(E.modeFamily('sam'), 'am');
    assert.strictEqual(E.modeFamily('nfm'), 'fm');
    assert.strictEqual(E.modeFamily('usb'), 'ssb');
    assert.strictEqual(E.modeFamily('iq'), 'ssb');
});

t('the dial: Hz a pulse, the receiver\'s step every few pulses, the other way round', () => {
    assert.deepStrictEqual(new E.EcoderDial().turn(10, 0, { ...DIAL, rate: 'hz', hz: 25 }, 'ssb'), { hz: 250 });
    const d = new E.EcoderDial();
    const step = { ...DIAL, rate: 'step', pulses: 8 };
    assert.deepStrictEqual(d.turn(5, 0, step, 'ssb'), { steps: 0 });
    assert.deepStrictEqual(d.turn(5, 200, step, 'ssb'), { steps: 1 }, 'the fraction is kept between reports');
    assert.deepStrictEqual(new E.EcoderDial().turn(4, 0, { ...DIAL, invert: true }, 'ssb'), { hz: -16 });
});

t('acceleration: a slow turn tunes as set, a fast spin further, never past the limit', () => {
    assert.strictEqual(E.accelFactor(1000, 'off'), 1);
    assert.strictEqual(E.accelFactor(100, 'low'), 1);
    assert.strictEqual(E.accelFactor(400, 'low'), 2);
    assert.strictEqual(E.accelFactor(10000, 'low'), 4);
    assert.strictEqual(E.accelFactor(10000, 'high'), 10);
    // A spin of 10 pulses every 5 ms (2000 a second) goes further than the
    // same pulses turned slowly.
    const slow = new E.EcoderDial();
    const fast = new E.EcoderDial();
    let s = 0;
    let f = 0;
    for (let i = 0; i < 20; i++) {
        s += slow.turn(10, i * 200, { ...DIAL, accel: 'low' }, 'ssb').hz;
        f += fast.turn(10, i * 5, { ...DIAL, accel: 'low' }, 'ssb').hz;
    }
    assert.strictEqual(s, 800);
    assert.ok(f > 2 * s, `${f} against ${s}`);
});

// --- the LEDs ----------------------------------------------------------------

t('out of the box each knob\'s LED says it is on its second function, and the ring that it is receiving', () => {
    const cfg = E.defaultEcoderSettings();
    assert.strictEqual(E.outBits(cfg, E.UNLIT, true), 0);
    assert.strictEqual(E.outBits(cfg, { ...E.UNLIT, receiving: true }, true), E.OUT.dial | E.OUT.backlight);
    assert.strictEqual(E.outBits(cfg, { ...E.UNLIT, second: [true, false, true] }, true), E.OUT.green | E.OUT.orange);
    assert.strictEqual(E.outBits(cfg, { ...E.UNLIT, second: [false, true, false] }, true), E.OUT.red);
});

t('an LED can show any of the receiver\'s states, blink, and the backlight follow the page', () => {
    const cfg = E.ecoderSettings({
        leds: { green: { what: 'down', blink: true }, red: { what: 'mute' }, orange: { what: 'signal' }, dial: { what: 'off' } },
        backlight: 'visible',
    });
    assert.strictEqual(E.outBits(cfg, E.UNLIT, true), E.OUT.green, 'not streaming: green, in its on half');
    assert.strictEqual(E.outBits(cfg, E.UNLIT, false), 0, 'and dark in its off half');
    assert.ok(E.blinking(cfg, E.UNLIT));
    assert.ok(!E.blinking(cfg, { ...E.UNLIT, receiving: true }), 'nothing blinks once it is streaming');
    assert.strictEqual(E.outBits(cfg, { ...E.UNLIT, receiving: true, mute: true, signal: true, visible: true }, true),
        E.OUT.red | E.OUT.orange | E.OUT.backlight);
});

t('output reports: only a change goes, at most one each 50 ms, the last one waiting its turn', () => {
    const q = new E.OutQueue(50);
    assert.strictEqual(q.offer(1, 0), 1);
    assert.strictEqual(q.offer(1, 10), null, 'the same again: nothing');
    assert.strictEqual(q.offer(2, 20), null, 'too soon');
    assert.strictEqual(q.offer(3, 30), null, 'too soon, and it replaces 2');
    assert.strictEqual(q.wait(30), 20);
    assert.strictEqual(q.due(50), 3);
    assert.strictEqual(q.wait(50), null);
    q.reset();
    assert.strictEqual(q.offer(3, 51), 3, 'after a reset, whatever was sent before');
});

// --- the surface -------------------------------------------------------------

t('a surface beside the RC-28 and the TM-2, mapped out of the box, with its settings cleaned on load', () => {
    assert.ok(E.SURFACES.includes('ecoder'));
    assert.ok(E.isMappedSurface('ecoder'));
    assert.ok(E.getSurface('ecoder') instanceof E.ECoderControl);
    assert.strictEqual(E.getSurface('ecoder'), E.getEcoder(), 'one panel, whoever asks');
    assert.strictEqual(E.surfaceKeyLabel('ecoder')('key1_tap'), 'Key 1 (BAND UP) — tap');
    assert.deepStrictEqual(E.DEFAULT_STATE.ecoder.mappings, E.ECODER_DEFAULT_MAPPINGS);
    globalThis.localStorage = {
        getItem: () => JSON.stringify({ surface: 'ecoder', ecoder: { settings: { shift: 11, dial: { rate: 'nope' } } } }),
        setItem() {},
        removeItem() {},
    };
    const st = E.loadState();
    delete globalThis.localStorage;
    assert.strictEqual(st.ecoder.settings.shift, 11);
    assert.strictEqual(st.ecoder.settings.dial.rate, 'auto');
    assert.deepStrictEqual(st.ecoder.mappings, E.ECODER_DEFAULT_MAPPINGS, 'a saved blob with no table keeps the defaults');
    assert.strictEqual(st.ecoder.autoConnect, false);
});

t('the bridge counts it as one of the page\'s own surfaces', () => {
    const snap = snapshots.sdrControlSnapshot({ controlSettings: { surface: 'ecoder' } });
    assert.strictEqual(snap.running, false);
});

t('a tune event: Hz through nudge, steps by the Receiver panel\'s step', () => {
    const calls = [];
    const ctx = {
        state: () => ({ tuneStep: 1000 }),
        actions: {
            nudge: (hz) => calls.push(['nudge', hz]),
            stepBy: (step, dir, times) => calls.push(['stepBy', step, dir, times]),
        },
    };
    E.applyTune({ hz: -37 }, ctx);
    E.applyTune({ steps: 3 }, ctx);
    E.applyTune({ steps: -1 }, ctx);
    E.applyTune({ hz: 0 }, ctx);
    assert.deepStrictEqual(calls, [['nudge', -37], ['stepBy', 1000, 1, 3], ['stepBy', 1000, -1, 1]]);
});

// --- the driver --------------------------------------------------------------

function fakeDevice({ collections = [{ usagePage: 0xff00 }], productId = E.ECODER_PRODUCT_ID, fails = false } = {}) {
    const listeners = new Set();
    const dev = {
        vendorId: E.ECODER_VENDOR_ID,
        productId,
        productName: 'E-Coder',
        collections,
        opened: false,
        sent: [],
        async open() { dev.opened = true; },
        async close() { dev.opened = false; },
        async sendReport(id, data) {
            if (fails) throw new Error('Failed to write the report.');
            dev.sent.push([id, Array.from(data)]);
        },
        async receiveFeatureReport() { throw new Error('a feature report wedges the panel'); },
        addEventListener(type, fn) { if (type === 'inputreport') listeners.add(fn); },
        removeEventListener(type, fn) { if (type === 'inputreport') listeners.delete(fn); },
        fire(o) {
            const data = new DataView(Uint8Array.from(rep(o)).buffer);
            for (const fn of Array.from(listeners)) fn({ reportId: 0, data, device: dev });
        },
    };
    return dev;
}

function fakeHid({ granted = [], chosen = [] } = {}) {
    const listeners = { connect: new Set(), disconnect: new Set() };
    const hid = {
        requests: [],
        async getDevices() { return granted; },
        async requestDevice(opts) { hid.requests.push(opts); return chosen; },
        addEventListener(type, fn) { listeners[type].add(fn); },
        removeEventListener(type, fn) { listeners[type].delete(fn); },
        fire(type, device) { for (const fn of Array.from(listeners[type])) fn({ device }); },
    };
    globalThis.navigator = { hid };
    return hid;
}

function fakeClock() {
    let now = 1000;
    let seq = 0;
    const timers = new Map();
    return {
        now: () => now,
        setTimeout: (fn, ms) => { seq += 1; timers.set(seq, { fn, at: now + ms }); return seq; },
        clearTimeout: (id) => { timers.delete(id); },
        advance(ms) {
            const end = now + ms;
            for (;;) {
                const due = Array.from(timers).filter(([, tm]) => tm.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) break;
                timers.delete(due[0]);
                now = Math.max(now, due[1].at);
                due[1].fn();
            }
            now = end;
        },
    };
}

// A connected panel, its first (idle) report read, recording what it does.
async function connected({ settings, mapped } = {}) {
    const dev = fakeDevice();
    const hid = fakeHid({ chosen: [dev] });
    const clock = fakeClock();
    const ec = new E.ECoderControl(clock);
    if (settings) ec.setSettings(settings);
    if (mapped) ec.setMapped(mapped);
    const input = [];
    const tunes = [];
    const parts = [];
    const messages = [];
    ec.on('input', (e) => input.push(e.event.kind === 'relative' ? [e.key, e.event.delta] : e.key));
    ec.on('tune', (x) => tunes.push(x));
    ec.on('part', (p) => parts.push(p));
    ec.on('message', (m) => messages.push(m));
    assert.strictEqual(await ec.connect(), true);
    dev.fire({});
    await Promise.resolve();
    return { dev, hid, clock, ec, input, tunes, parts, messages };
}

const KEY = (n) => held(E.BIT.key(n));
const PUSH = (i) => held(E.BIT.push(i));

at('the chooser is asked for the panel\'s vendor collection, and the one with it is opened', async () => {
    const other = fakeDevice({ collections: [{ usagePage: 0x0001 }] });
    const right = fakeDevice();
    const hid = fakeHid({ chosen: [other, right] });
    const ec = new E.ECoderControl(fakeClock());
    assert.strictEqual(await ec.connect(), true);
    assert.deepStrictEqual(hid.requests[0].filters, [{ vendorId: 0x1fc9, productId: 0x0003, usagePage: 0xff00 }]);
    assert.strictEqual(ec.device, right);
    assert.ok(right.opened && !other.opened);
});

at('something else with NXP\'s vendor ID is not taken for it', async () => {
    fakeHid({ granted: [fakeDevice({ productId: 0x0004 })] });
    const ec = new E.ECoderControl(fakeClock());
    assert.strictEqual(await ec.autoConnect(), false);
});

at('a key with nothing on its hold fires as it goes down', async () => {
    const { dev, input } = await connected({ mapped: ['key1_tap'] });
    dev.fire(KEY(1));
    assert.deepStrictEqual(input, ['key1_tap']);
    dev.fire({});
    assert.deepStrictEqual(input, ['key1_tap'], 'and nothing on release');
});

at('a key with a hold mapped is told apart on release, at 600 ms', async () => {
    const { dev, clock, input } = await connected({ mapped: ['key4_tap', 'key4_hold'] });
    dev.fire(KEY(4));
    assert.deepStrictEqual(input, [], 'nothing yet');
    clock.advance(200);
    dev.fire({});
    dev.fire(KEY(4));
    clock.advance(700);
    dev.fire({});
    assert.deepStrictEqual(input, ['key4_tap', 'key4_hold']);
});

at('anything held as it connects does nothing until let go and pressed again', async () => {
    const dev = fakeDevice();
    fakeHid({ chosen: [dev] });
    const ec = new E.ECoderControl(fakeClock());
    ec.setMapped(['foot_tap']);
    const input = [];
    ec.on('input', (e) => input.push(e.key));
    await ec.connect();
    dev.fire(held(E.BIT.foot));
    dev.fire({});
    assert.deepStrictEqual(input, []);
    dev.fire(held(E.BIT.foot));
    assert.deepStrictEqual(input, ['foot_tap']);
});

at('Shift: held, a key does its Shift mapping, at once; a key without one does what it always does', async () => {
    const { dev, ec, input } = await connected({ settings: { shift: 11 }, mapped: ['key1_tap', 'key1_shift', 'key2_tap'] });
    dev.fire(KEY(11));
    assert.strictEqual(ec.shiftHeld, true);
    dev.fire(held(E.BIT.key(11) | E.BIT.key(1)));
    dev.fire(KEY(11));
    dev.fire(held(E.BIT.key(11) | E.BIT.key(2)));
    dev.fire({});
    assert.strictEqual(ec.shiftHeld, false);
    dev.fire(KEY(1));
    assert.deepStrictEqual(input, ['key1_shift', 'key2_tap', 'key1_tap'], 'and Shift itself fires nothing');
});

at('a knob: a detent at a time, the push switching it to its second function and back', async () => {
    const { dev, ec, input } = await connected({ mapped: Object.keys(E.ECODER_DEFAULT_MAPPINGS) });
    dev.fire({ knobs: [2, 0, -1] });
    assert.deepStrictEqual(input, [['knob1_up', 1], ['knob1_up', 1], ['knob3_down', -1]]);
    input.length = 0;
    dev.fire(PUSH(0));
    dev.fire({});
    assert.strictEqual(ec.secondOn(0), true, 'a short push switches');
    dev.fire({ knobs: [-1, 0, 0] });
    assert.deepStrictEqual(input, [['knob1b_down', -1]]);
    dev.fire(PUSH(0));
    dev.fire({});
    assert.strictEqual(ec.secondOn(0), false);
});

at('a knob\'s hold belongs to the function it is on; a long push does not switch it', async () => {
    const { dev, clock, ec, input } = await connected({ mapped: ['knob1_hold', 'knob1b_hold'] });
    dev.fire(PUSH(0));
    clock.advance(700);
    dev.fire({});
    assert.deepStrictEqual(input, ['knob1_hold']);
    assert.strictEqual(ec.secondOn(0), false);
    dev.fire(PUSH(0));
    dev.fire({});
    dev.fire(PUSH(0));
    clock.advance(700);
    dev.fire({});
    assert.deepStrictEqual(input, ['knob1_hold', 'knob1b_hold']);
});

at('a knob whose push does not switch: the push is a button, and it can turn the other way', async () => {
    const settings = { knobs: [{ switches: false, invert: true }, {}, {}] };
    const { dev, ec, input } = await connected({ settings, mapped: ['knob1_tap'] });
    dev.fire(PUSH(0));
    dev.fire({ knobs: [1, 0, 0] });
    assert.deepStrictEqual(input, ['knob1_tap', ['knob1_down', -1]]);
    assert.strictEqual(ec.secondOn(0), false);
});

at('the dial: summed and sent every 50 ms, by the mode', async () => {
    const { dev, clock, ec, tunes } = await connected({ settings: { dial: { accel: 'off' } } });
    ec.setMode('cwu');
    dev.fire({ dial: 10 });
    dev.fire({ dial: 6 });
    assert.deepStrictEqual(tunes, []);
    clock.advance(50);
    assert.deepStrictEqual(tunes, [{ hz: 16 }]);
    ec.setMode('usb');
    dev.fire({ dial: -5 });
    clock.advance(50);
    assert.deepStrictEqual(tunes, [{ hz: 16 }, { hz: -20 }]);
    assert.strictEqual(ec.live.dial, 11, 'the drawing turns with it');
});

at('the dial by the receiver\'s step', async () => {
    const { dev, clock, tunes } = await connected({ settings: { dial: { rate: 'step', pulses: 4, accel: 'off' } } });
    dev.fire({ dial: 9 });
    clock.advance(50);
    assert.deepStrictEqual(tunes, [{ steps: 2 }]);
});

at('the paddle\'s contacts are two buttons', async () => {
    const { dev, input } = await connected();
    dev.fire(held(E.BIT.dot));
    dev.fire({});
    dev.fire(held(E.BIT.dash));
    assert.deepStrictEqual(input, ['dot', 'dash']);
});

at('picking: a press picks its part and does nothing else; the dial and knobs still work', async () => {
    const { dev, clock, ec, input, parts, tunes } = await connected({ settings: { shift: 12 }, mapped: ['key3_tap'] });
    ec.setPicking(true);
    dev.fire(KEY(3));
    dev.fire({});
    dev.fire(PUSH(2));
    dev.fire({});
    dev.fire(KEY(12));
    dev.fire({});
    dev.fire(held(E.BIT.foot));
    dev.fire({});
    dev.fire(held(E.BIT.dash));
    dev.fire({ knobs: [0, 1, 0], dial: 4 });
    clock.advance(50);
    assert.deepStrictEqual(parts, [{ k: 'key', n: 3 }, { k: 'knob', i: 2 }, { k: 'key', n: 12 }, { k: 'foot' }, { k: 'paddle' }]);
    assert.deepStrictEqual(input, [['knob2_up', 1]]);
    assert.strictEqual(ec.secondOn(2), false, 'the push did not switch the knob');
    assert.strictEqual(ec.shiftHeld, false, 'nor Shift engage');
    assert.strictEqual(tunes.length, 1);
    ec.setPicking(false);
    dev.fire(KEY(3));
    assert.deepStrictEqual(input, [['knob2_up', 1], 'key3_tap']);
});

const lastOut = (dev) => {
    const out = dev.sent.filter(([id, d]) => id === 0 && d.length === 1);
    return out.length ? out[out.length - 1][1][0] : null;
};

at('the lights: written on connect, a change at most every 50 ms, a knob\'s LED following its push', async () => {
    const { dev, clock, ec } = await connected();
    assert.strictEqual(lastOut(dev), 0, 'nothing to show yet');
    clock.advance(60);
    ec.setLit({ receiving: true });
    assert.strictEqual(lastOut(dev), E.OUT.dial | E.OUT.backlight);
    dev.fire(PUSH(1));
    dev.fire({});
    assert.strictEqual(lastOut(dev), E.OUT.dial | E.OUT.backlight, 'too soon after the last');
    clock.advance(50);
    assert.strictEqual(lastOut(dev), E.OUT.dial | E.OUT.backlight | E.OUT.red);
    const n = dev.sent.length;
    ec.setLit({ receiving: true });
    clock.advance(100);
    assert.strictEqual(dev.sent.length, n, 'nothing changed: nothing sent');
});

at('a blinking LED blinks while what it shows is so, and stops after', async () => {
    const { dev, clock, ec } = await connected({ settings: { leds: { green: { what: 'mute', blink: true } }, backlight: 'off' } });
    clock.advance(60);
    ec.setLit({ mute: true });
    const seen = [];
    for (let i = 0; i < 4; i++) { seen.push(lastOut(dev) & E.OUT.green); clock.advance(400); }
    assert.deepStrictEqual(seen, [1, 0, 1, 0]);
    ec.setLit({ mute: false });
    clock.advance(60);
    assert.strictEqual(lastOut(dev) & E.OUT.green, 0);
});

at('disconnecting darkens the panel and lets go of everything', async () => {
    const { dev, clock, ec, input } = await connected({ mapped: ['key5_tap', 'key5_hold'] });
    clock.advance(60);
    ec.setLit({ receiving: true });
    dev.fire(KEY(5));
    await ec.disconnect();
    assert.strictEqual(lastOut(dev), 0);
    assert.strictEqual(ec.connected, false);
    assert.ok(!dev.opened);
    dev.fire({});
    assert.deepStrictEqual(input, [], 'the press it was in the middle of never fires');
});

at('unplugged: says so, and nothing fires from a press left half done', async () => {
    const { dev, hid, ec, messages } = await connected({ mapped: ['key5_tap', 'key5_hold'] });
    dev.fire(KEY(5));
    hid.fire('disconnect', dev);
    assert.strictEqual(ec.connected, false);
    assert.strictEqual(messages[messages.length - 1].text, 'E-Coder disconnected');
});

at('a panel that goes quiet is said once — an unpowered hub stops it after a few seconds', async () => {
    const { dev, clock, messages } = await connected();
    clock.advance(1500);
    dev.fire({});
    clock.advance(2000);
    assert.ok(!messages.some((m) => /stopped reporting/.test(m.text)), 'still reporting');
    clock.advance(2500);
    assert.strictEqual(messages.filter((m) => /stopped reporting/.test(m.text)).length, 1);
    clock.advance(10000);
    assert.strictEqual(messages.filter((m) => /stopped reporting/.test(m.text)).length, 1, 'once');
});

at('it never asks for a feature report', async () => {
    // The fake throws if asked; the whole connect-and-use path must not.
    const { dev, clock, ec } = await connected();
    ec.setLit({ receiving: true });
    dev.fire({ dial: 3, knobs: [1, 1, 1] });
    clock.advance(500);
    await ec.disconnect();
});

at('the surface switch releases it', async () => {
    const dev = fakeDevice();
    fakeHid({ chosen: [dev] });
    const ec = E.getEcoder();
    ec._setTimeout = () => 0;
    ec._clearTimeout = () => {};
    await ec.connect();
    assert.ok(ec.connected);
    E.releaseSurfaceExcept('rc28');
    await Promise.resolve();
    await Promise.resolve();
    assert.strictEqual(ec.connected, false);
});

(async () => {
    for (const [name, fn] of async_t) {
        try { await fn(); console.log('ok    ' + name); pass++; }
        catch (e) { console.log('FAIL  ' + name + '\n      ' + (e.stack || e.message)); process.exitCode = 1; }
    }
    console.log(`\nall ${pass} E-Coder tests passed`);
})();
