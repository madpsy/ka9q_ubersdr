// Expert Electronics E-Coder — a USB control panel with a VFO dial, three
// detented knobs that push, fourteen keys, a footswitch and a paddle jack; three
// LEDs, a lit ring round the dial and a backlight behind the keys. Read and
// written over WebHID.
//
// The protocol, the dial's feel and the defaults come from the HL2 transceiver's
// E-Coder support (hermeslite2, transceiver/web/src/engine/ecoder.ts), which
// drives a real panel; test/ecoder.vectors.json is that project's set of
// reports, so the two read them identically. In brief:
//
//   Input, 17 bytes, no report ID, about 500 a second whether or not anything
//   moves: byte 0 always 0xff; bytes 1..3 a 24-bit word of switches (bits 1..14
//   the keys, 16..18 the knobs' pushes, 19 the footswitch, 20 the paddle's dash,
//   21 its dot); byte 13 the dial's pulses since the last report (signed, 256 to
//   the turn, + clockwise); bytes 14..16 the knobs' detents (signed).
//
//   Output, 1 byte: the LEDs and the backlight (OUT). Never a feature report:
//   asking for one wedged the panel's firmware until it was plugged in again.
//
// How it drives the receiver:
//
//   * The dial always tunes, as the HL2's does. It is not in the mapping table:
//     its rate (by the mode, Hz a pulse, or the receiver's step), acceleration
//     and direction are settings, and what it tunes by goes out as a `tune`
//     event that the dispatcher (dispatch.js) applies.
//
//   * The knobs are mapped. Pushing one switches it to its second function and
//     back (each has its own turn and hold in the table), or, with that off, the
//     push is a button of its own.
//
//   * The keys are mapped with a tap and a hold, like the RC-28's and TM-2's.
//     One key may be made Shift: held, each other key does its "with Shift"
//     mapping, where it has one.
//
//   * The footswitch is a button. The paddle's two contacts are a button each.
//     This is a receiver, so nothing here keys anything.
//
// The buttons report only down and up. A press whose control has nothing on its
// hold fires as it goes down, so a key that only taps answers at once; one with
// a hold mapped is told apart on release, at the RC-28's 600 ms.

import { Emitter } from '../radio/emitter.js';

export const ECODER_VENDOR_ID = 0x1FC9;
export const ECODER_PRODUCT_ID = 0x0003;
// The panel's vendor-defined collection, the one carrying the reports above —
// the device chooser is filtered to it, as the HL2's is.
export const ECODER_USAGE_PAGE = 0xFF00;

export const REPORT_LEN = 17;
export const PULSES_PER_TURN = 256;
export const HOLD_MS = 600;
// Five hundred reports a second would be five hundred retunes; the dial's
// tuning is summed and sent at this pace instead, as the RC-28's is.
export const DIAL_FLUSH_MS = 50;
// Half a blink.
export const BLINK_MS = 400;
// The output byte goes at most this often: a change waits its turn.
export const OUT_MIN_MS = 50;
// It reports continuously, so silence this long means something is wrong —
// something else has it, or (the HL2's finding) it is on an unpowered hub,
// where it stops after a few seconds.
export const QUIET_MS = 2000;

/** The output byte's bits. */
export const OUT = { green: 0x01, orange: 0x02, red: 0x04, dial: 0x08, backlight: 0x10 };
export const LEDS = ['green', 'red', 'orange', 'dial'];

/** The switch word's bits. */
export const BIT = {
    key: (n) => 1 << n,
    push: (i) => 1 << (16 + i),
    foot: 1 << 19,
    dash: 1 << 20,
    dot: 1 << 21,
};
export const KEYS = 14;

export const KNOB_NAMES = ['Left', 'Middle', 'Right'];

// What the maker's paper inserts say, key by key: the top two rows, then the
// two either side of the dial's top, then the two either side of its foot.
export const KEY_INSERTS = [
    'BAND UP', 'MODE UP', 'FILTER UP', 'ANF', 'NB1',
    'BAND DWN', 'MODE DWN', 'FILTER DWN', 'RIT', 'SPLIT',
    'TX PLAY', 'VFO A/B', 'LOCK', 'MUTE',
];

const s8 = (v) => ((v & 0xff) << 24) >> 24;

/** One input report as `{ word, dial, knobs }`, or null for anything that is not one. */
export function parseReport(bytes) {
    if (!bytes || bytes.length < REPORT_LEN) return null;
    return {
        word: (bytes[1] | (bytes[2] << 8) | (bytes[3] << 16)) >>> 0,
        dial: s8(bytes[13]),
        knobs: [s8(bytes[14]), s8(bytes[15]), s8(bytes[16])],
    };
}

/**
 * A report as what each control did, against the switches the last one had.
 * Keys are 1..14; knobs and pushes 0..2 (left, middle, right).
 */
export function reportEvents(r, was) {
    const out = [];
    if (r.dial) out.push({ c: 'dial', delta: r.dial });
    r.knobs.forEach((d, i) => { if (d) out.push({ c: 'knob', i, delta: d }); });
    const ch = (r.word ^ was) >>> 0;
    if (!ch) return out;
    for (let n = 1; n <= KEYS; n++) if (ch & BIT.key(n)) out.push({ c: 'key', n, down: !!(r.word & BIT.key(n)) });
    for (let i = 0; i < 3; i++) if (ch & BIT.push(i)) out.push({ c: 'push', i, down: !!(r.word & BIT.push(i)) });
    if (ch & BIT.foot) out.push({ c: 'foot', down: !!(r.word & BIT.foot) });
    if (ch & BIT.dot) out.push({ c: 'paddle', p: 'dot', down: !!(r.word & BIT.dot) });
    if (ch & BIT.dash) out.push({ c: 'paddle', p: 'dash', down: !!(r.word & BIT.dash) });
    return out;
}

// --- the mapping table ------------------------------------------------------

// The names the operator gave the keys (their own paper inserts), set from the
// settings — see setEcoderKeyNames. Empty is the maker's insert.
let keyNames = new Array(KEYS).fill('');

export function setEcoderKeyNames(names) {
    keyNames = Array.from({ length: KEYS }, (_, i) => String((names && names[i]) || ''));
}

/** What key `n` is called: the operator's label, else the maker's insert. */
export function keyName(n) {
    return keyNames[n - 1] || KEY_INSERTS[n - 1] || `Key ${n}`;
}

export const ECODER_KEYS = [
    ...[1, 2, 3].flatMap((n) => {
        const k = KNOB_NAMES[n - 1];
        return [
            { key: `knob${n}_up`, label: `${k} knob — clockwise` },
            { key: `knob${n}_down`, label: `${k} knob — anticlockwise` },
            { key: `knob${n}b_up`, label: `${k} knob, second function — clockwise` },
            { key: `knob${n}b_down`, label: `${k} knob, second function — anticlockwise` },
            { key: `knob${n}_tap`, label: `${k} knob push — tap` },
            { key: `knob${n}_hold`, label: `${k} knob push — hold` },
            { key: `knob${n}b_hold`, label: `${k} knob push — hold, on its second function` },
        ];
    }),
    ...Array.from({ length: KEYS }, (_, i) => i + 1).flatMap((n) => [
        { key: `key${n}_tap`, label: null },
        { key: `key${n}_hold`, label: null },
        { key: `key${n}_shift`, label: null },
    ]),
    { key: 'foot_tap', label: 'Footswitch — tap' },
    { key: 'foot_hold', label: 'Footswitch — hold' },
    { key: 'dot', label: 'Paddle — dot' },
    { key: 'dash', label: 'Paddle — dash' },
];

const KEY_INDEX = new Map(ECODER_KEYS.map((k, i) => [k.key, i]));
const KEY_LABEL = Object.fromEntries(ECODER_KEYS.filter((k) => k.label).map((k) => [k.key, k.label]));

export function ecoderKeyLabel(key) {
    const m = /^key(\d+)_(tap|hold|shift)$/.exec(key);
    if (m) {
        const n = Number(m[1]);
        const what = m[2] === 'shift' ? 'with Shift' : `— ${m[2]}`;
        return `Key ${n} (${keyName(n)}) ${what}`;
    }
    return KEY_LABEL[key] || key;
}

/** The table's order: knobs, then keys by number, then the jacks. */
export function ecoderKeyRank(key) {
    const i = KEY_INDEX.get(key);
    return i === undefined ? null : [i];
}

const m = (fn) => ({ function: fn, throttleMs: 0, mode: 'none' });

// Arrives mapped. The keys do what the maker's inserts say where a receiver has
// that function, and the nearest thing where it does not: ANF is noise
// reduction (held, the next NR), RIT the squelch, SPLIT centres the spectrum,
// TX PLAY steps the tuning step up (held, down). The knobs are the HL2's —
// volume and squelch, the filter's width and shift, the tuning step and the
// zoom — each push switching between the two, and each hold the obvious
// companion of what the knob is on. Every row is the operator's to change.
export const ECODER_DEFAULT_MAPPINGS = {
    knob1_up: m('volume_up'),
    knob1_down: m('volume_down'),
    knob1b_up: m('squelch_set'),
    knob1b_down: m('squelch_set'),
    knob1_hold: m('mute_toggle'),
    knob1b_hold: m('squelch_auto'),
    knob2_up: m('bw_widen'),
    knob2_down: m('bw_narrow'),
    knob2b_up: m('bw_shift'),
    knob2b_down: m('bw_shift'),
    knob2_hold: m('filter_reset'),
    knob2b_hold: m('filter_reset'),
    knob3_up: m('rx_step_dial'),
    knob3_down: m('rx_step_dial'),
    knob3b_up: m('zoom_dial'),
    knob3b_down: m('zoom_dial'),
    knob3_hold: m('spectrum_center'),
    knob3b_hold: m('spectrum_reset'),
    key1_tap: m('band_next'),
    key2_tap: m('mode_next'),
    key3_tap: m('bw_widen'),
    key4_tap: m('nr_toggle_any'),
    key4_hold: m('nr_next_any'),
    key5_tap: m('nb_toggle'),
    key6_tap: m('band_prev'),
    key7_tap: m('mode_prev'),
    key8_tap: m('bw_narrow'),
    key9_tap: m('squelch_toggle'),
    key9_hold: m('squelch_auto'),
    key10_tap: m('spectrum_center'),
    key11_tap: m('rx_step_next'),
    key11_hold: m('rx_step_prev'),
    key12_tap: m('vfo_toggle_ab'),
    key12_hold: m('vfo_next'),
    key13_tap: m('tune_lock_toggle'),
    key14_tap: m('mute_toggle'),
};

// --- settings ---------------------------------------------------------------

export const DIAL_RATES = [
    { value: 'auto', label: 'By the mode (SSB ≈1 kHz a turn, CW ≈250 Hz)' },
    { value: 'hz', label: 'Hz a pulse' },
    { value: 'step', label: 'The Receiver panel’s step every few pulses' },
];

export const DIAL_ACCELS = [
    { value: 'off', label: 'Off' },
    { value: 'low', label: 'Low — a fast spin goes up to 4× further' },
    { value: 'high', label: 'High — up to 10×' },
];

// What each LED, and the dial's ring, can show. Only what a receiver has: the
// HL2's transmit states are not here.
export const LED_WHATS = [
    { value: 'off', label: 'Off' },
    { value: 'on', label: 'On' },
    { value: 'receiving', label: 'Receiving (audio streaming)' },
    { value: 'down', label: 'The receiver not streaming' },
    { value: 'signal', label: 'A signal above the squelch' },
    { value: 'squelch', label: 'Squelch on' },
    { value: 'mute', label: 'Muted' },
    { value: 'lock', label: 'Tuning locked' },
    { value: 'recording', label: 'Recording' },
    { value: 'nr', label: 'Noise reduction on' },
    { value: 'nb', label: 'Noise blanker on' },
    { value: 'shift', label: 'Shift held' },
    { value: 'second1', label: 'The left knob on its second function' },
    { value: 'second2', label: 'The middle knob on its second function' },
    { value: 'second3', label: 'The right knob on its second function' },
];

export const BACKLIGHTS = [
    { value: 'off', label: 'Never' },
    { value: 'on', label: 'Always' },
    { value: 'receiving', label: 'While the receiver is streaming' },
    { value: 'visible', label: 'While this page is on screen' },
];

export const LED_NAMES = { green: 'Green LED', red: 'Red LED', orange: 'Orange LED', dial: 'The dial’s ring' };

// Each knob's LED sits above it, so out of the box each one says whether its
// knob is on its second function — the one thing about the panel that cannot
// be seen otherwise. The ring says the receiver is streaming.
export function defaultEcoderSettings() {
    return {
        dial: { rate: 'auto', hz: 4, pulses: 8, accel: 'low', invert: false },
        knobs: [0, 1, 2].map(() => ({ switches: true, invert: false })),
        shift: 0,
        labels: new Array(KEYS).fill(''),
        leds: {
            green: { what: 'second1', blink: false },
            red: { what: 'second2', blink: false },
            orange: { what: 'second3', blink: false },
            dial: { what: 'receiving', blink: false },
        },
        backlight: 'receiving',
    };
}

const oneOf = (v, list, d) => (list.some((o) => o.value === v) ? v : d);
const num = (v, lo, hi, d) => {
    const n = Number(v);
    return v !== null && v !== '' && v !== undefined && Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d;
};
const bool = (v, d) => (typeof v === 'boolean' ? v : d);

/** Saved settings made sound: anything missing or wrong is the default. */
export function ecoderSettings(raw) {
    const d = defaultEcoderSettings();
    const o = raw && typeof raw === 'object' ? raw : {};
    const dl = (o.dial && typeof o.dial === 'object') ? o.dial : {};
    return {
        dial: {
            rate: oneOf(dl.rate, DIAL_RATES, d.dial.rate),
            hz: num(dl.hz, 1, 1000, d.dial.hz),
            pulses: num(dl.pulses, 1, 64, d.dial.pulses),
            accel: oneOf(dl.accel, DIAL_ACCELS, d.dial.accel),
            invert: bool(dl.invert, d.dial.invert),
        },
        knobs: d.knobs.map((k, i) => {
            const s = (Array.isArray(o.knobs) && o.knobs[i] && typeof o.knobs[i] === 'object') ? o.knobs[i] : {};
            return { switches: bool(s.switches, k.switches), invert: bool(s.invert, k.invert) };
        }),
        shift: num(o.shift, 0, KEYS, d.shift),
        labels: d.labels.map((_, i) => {
            const s = Array.isArray(o.labels) ? o.labels[i] : '';
            return typeof s === 'string' ? s.slice(0, 12).toUpperCase() : '';
        }),
        leds: Object.fromEntries(LEDS.map((l) => {
            const s = (o.leds && typeof o.leds[l] === 'object' && o.leds[l]) || {};
            return [l, { what: oneOf(s.what, LED_WHATS, d.leds[l].what), blink: bool(s.blink, d.leds[l].blink) }];
        })),
        backlight: oneOf(o.backlight, BACKLIGHTS, d.backlight),
    };
}

// --- the dial ---------------------------------------------------------------

/** Hz a pulse by the mode, for 'auto': SSB 4 (≈1 kHz a turn), CW 1 (≈250 Hz), AM 20, FM 50. */
export const AUTO_HZ = { ssb: 4, cw: 1, am: 20, fm: 50 };

/** Which of AUTO_HZ's families a mode is. Anything else tunes as SSB does. */
export function modeFamily(mode) {
    const m = String(mode || '').toLowerCase();
    if (m === 'cwu' || m === 'cwl' || m === 'cw') return 'cw';
    if (m === 'am' || m === 'sam') return 'am';
    if (m === 'fm' || m === 'nfm') return 'fm';
    return 'ssb';
}

/**
 * How much further a fast spin tunes: 1 slow; low from 200 pulses a second
 * (about ¾ of a turn) up to 4×; high from 100 up to 10×.
 */
export function accelFactor(pulsesPerS, accel) {
    if (accel === 'off') return 1;
    const [from, max] = accel === 'high' ? [100, 10] : [200, 4];
    return Math.min(max, 1 + Math.max(0, pulsesPerS - from) / from);
}

/**
 * The dial turned into tuning: Hz to move, or steps of the receiver's step, as
 * the settings say. Keeps the fractions between reports, and how fast it is
 * spinning.
 */
export class EcoderDial {
    constructor() { this.reset(); }

    turn(pulses, now, cfg, family) {
        const p = cfg.invert ? -pulses : pulses;
        // The speed, smoothed over reports; a pause of a tenth of a second
        // starts slow again.
        const dt = now - this.at;
        this.at = now;
        const inst = dt > 100 ? 0 : (Math.abs(p) * 1000) / Math.max(5, dt);
        this.rate = dt > 100 ? inst : 0.6 * this.rate + 0.4 * inst;
        const f = p * accelFactor(this.rate, cfg.accel);
        if (cfg.rate === 'step') {
            this.frac += f / cfg.pulses;
            const n = Math.trunc(this.frac) || 0;
            this.frac -= n;
            return { steps: n };
        }
        this.frac += f * (cfg.rate === 'hz' ? cfg.hz : (AUTO_HZ[family] || AUTO_HZ.ssb));
        const hz = Math.trunc(this.frac) || 0;
        this.frac -= hz;
        return { hz };
    }

    reset() {
        this.frac = 0;
        this.rate = 0;
        this.at = -Infinity;
    }
}

// --- the LEDs and the backlight ---------------------------------------------

/** The states the LEDs can show, all off. */
export const UNLIT = {
    receiving: false,
    signal: false,
    squelch: false,
    mute: false,
    lock: false,
    recording: false,
    nr: false,
    nb: false,
    visible: false,
    shift: false,
    second: [false, false, false],
};

export function ledShows(what, s) {
    switch (what) {
        case 'off': return false;
        case 'on': return true;
        case 'down': return !s.receiving;
        case 'second1':
        case 'second2':
        case 'second3':
            return !!(s.second && s.second[Number(what.slice(6)) - 1]);
        default: return !!s[what];
    }
}

/** The output byte: each LED as its setting says (a blinking one lit in the on half), and the backlight. */
export function outBits(cfg, s, blinkOn) {
    let b = 0;
    for (const l of LEDS) {
        const c = cfg.leds[l];
        if (ledShows(c.what, s) && (!c.blink || blinkOn)) b |= OUT[l];
    }
    const bl = cfg.backlight === 'on'
        || (cfg.backlight === 'receiving' && s.receiving)
        || (cfg.backlight === 'visible' && s.visible);
    if (bl) b |= OUT.backlight;
    return b;
}

/** Whether any LED is blinking now — the blink's timer runs only then. */
export function blinking(cfg, s) {
    return LEDS.some((l) => cfg.leds[l].blink && ledShows(cfg.leds[l].what, s));
}

/** Output reports coalesced: only a change goes, at most one every `minMs`, the last change waiting its turn. */
export class OutQueue {
    constructor(minMs = OUT_MIN_MS) {
        this.minMs = minMs;
        this.reset();
    }

    /** `bits` wanted now: what to send now, or null (then `wait()` says when to ask `due()`). */
    offer(bits, now) {
        if (bits === this.sent) {
            this.pending = null;
            return null;
        }
        if (now - this.at >= this.minMs) {
            this.sent = bits;
            this.at = now;
            this.pending = null;
            return bits;
        }
        this.pending = bits;
        return null;
    }

    /** Ms until the waiting change may go, or null for none waiting. */
    wait(now) {
        return this.pending === null ? null : Math.max(0, this.minMs - (now - this.at));
    }

    due(now) {
        const p = this.pending;
        return p === null ? null : this.offer(p, now);
    }

    /** A device opened: the next offer goes, whatever was sent before. */
    reset() {
        this.sent = null;
        this.at = -Infinity;
        this.pending = null;
    }
}

// --- the drawing's layout ---------------------------------------------------
//
// Front on, as the panel is: the three knobs along the top with an LED above
// each, two rows of five keys, the dial low in the middle with two keys either
// side of it. The HL2's drawing, measured off the panel itself.

export const PANEL = { w: 400, h: 410 };
export const KEY_W = 46;
const KX = (i) => 64 + i * 68;
export const KEY_AT = {
    ...Object.fromEntries([1, 2, 3, 4, 5].map((n) => [n, { x: KX(n - 1), y: 122 }])),
    ...Object.fromEntries([6, 7, 8, 9, 10].map((n) => [n, { x: KX(n - 6), y: 178 }])),
    11: { x: KX(0), y: 234 },
    12: { x: KX(4), y: 234 },
    13: { x: KX(0), y: 344 },
    14: { x: KX(4), y: 344 },
};
export const KNOB_AT = [{ x: 110, y: 62 }, { x: 200, y: 62 }, { x: 290, y: 62 }];
export const LED_AT = { green: { x: 110, y: 26 }, red: { x: 200, y: 26 }, orange: { x: 290, y: 26 } };
export const LED_COLOUR = { green: '#3ddc84', red: '#ff4d4d', orange: '#ffa630', dial: '#3ddc84' };
export const DIAL_AT = { x: 200, y: 300, r: 72 };

/** A part of the panel, as the drawing and its editor name it. */
export const partId = (p) => (p.k === 'key' ? `key${p.n}` : p.k === 'knob' ? `knob${p.i}` : p.k === 'led' ? `led-${p.l}` : p.k);

/** Whether a part shows pressed in `word`. */
export function partPressed(p, word) {
    switch (p.k) {
        case 'key': return !!(word & BIT.key(p.n));
        case 'knob': return !!(word & BIT.push(p.i));
        case 'foot': return !!(word & BIT.foot);
        case 'paddle': return !!(word & (BIT.dot | BIT.dash));
        default: return false;
    }
}

/** Whether a light is on in the output byte. */
export function lightOn(p, out) {
    if (p.k === 'led') return !!(out & OUT[p.l]);
    if (p.k === 'dial') return !!(out & OUT.dial);
    if (p.k === 'backlight') return !!(out & OUT.backlight);
    return false;
}

// --- the device -------------------------------------------------------------

export function ecoderAvailable() {
    return typeof navigator !== 'undefined' && !!navigator.hid;
}

export function isEcoder(device) {
    return !!device && device.vendorId === ECODER_VENDOR_ID && device.productId === ECODER_PRODUCT_ID;
}

// Its vendor collection, where the device lists them; a device that lists none
// is taken as it is.
function hasVendorCollection(device) {
    const cs = (device && device.collections) || [];
    return !cs.length || cs.some((c) => c && c.usagePage === ECODER_USAGE_PAGE);
}

// Of the HID devices a panel shows up as, the one with its reports.
function pickEcoder(devices) {
    const all = (devices || []).filter(isEcoder);
    return all.find(hasVendorCollection) || all[0] || null;
}

const FRESH_MS = 1500;

export class ECoderControl extends Emitter {
    /** `clock`: now() and the timer pair, which is everything a test needs to replace. */
    constructor(clock = {}) {
        super();
        this.device = null;
        this.connected = false;
        this._now = clock.now || (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
        this._setTimeout = clock.setTimeout || ((fn, ms) => setTimeout(fn, ms));
        this._clearTimeout = clock.clearTimeout || ((id) => clearTimeout(id));
        this._settings = defaultEcoderSettings();
        this._mapped = new Set(Object.keys(ECODER_DEFAULT_MAPPINGS));
        this._family = 'ssb';
        this._lit = { ...UNLIT };
        this._picking = false;
        this._dial = new EcoderDial();
        this._out = new OutQueue(OUT_MIN_MS);
        this._outTimer = null;
        this._blinkTimer = null;
        this._blinkOn = true;
        this._dialTimer = null;
        this._quietTimer = null;
        this._second = [false, false, false];
        this._shift = false;
        this._resetInput();
        // What the drawing shows. Kept whether or not anything is drawing it;
        // `live` events go out only while somebody listens.
        this.live = { word: 0, knobs: [0, 0, 0], last: null, dial: 0, tuned: null, out: 0 };
        this._onReport = (e) => this._report(e);
        this._onGone = (e) => { if (e.device === this.device) this._lost(); };
        this._onHide = () => this._dark();
    }

    _resetInput() {
        this._word = null;
        this._down = {};
        this._tuneHz = 0;
        this._tuneSteps = 0;
        this._dial.reset();
        if (this._dialTimer !== null) this._clearTimeout(this._dialTimer);
        this._dialTimer = null;
        this._heard = false;
        this._quietSaid = false;
    }

    // --- what the page tells it --------------------------------------------

    setSettings(s) {
        this._settings = ecoderSettings(s);
        // A key that stops being Shift while held must not leave Shift on.
        if (!this._settings.shift) this._shift = false;
        this._lights();
    }

    /** The mapping table's keys: which controls have a hold, and which keys a Shift mapping. */
    setMapped(keys) {
        this._mapped = new Set(keys || []);
    }

    /** The receiver's mode, for the dial's rate by the mode. */
    setMode(mode) {
        this._family = modeFamily(mode);
    }

    /** What the receiver is doing, for the LEDs and backlight (any of UNLIT's states but shift and second). */
    setLit(next) {
        const merged = { ...this._lit };
        for (const k of Object.keys(UNLIT)) {
            if (k === 'shift' || k === 'second') continue;
            if (next && k in next) merged[k] = !!next[k];
        }
        this._lit = merged;
        this._lights();
    }

    /**
     * While picking, a press picks its part in the SDR Control panel's drawing
     * (a `part` event) and does nothing else. The dial and the knobs still turn.
     */
    setPicking(on) {
        this._picking = !!on;
    }

    get picking() { return this._picking; }

    /** Whether knob `i` (0..2) is on its second function. */
    secondOn(i) { return !!this._second[i]; }

    get shiftHeld() { return this._shift; }

    // --- connecting --------------------------------------------------------

    // Must be called from a user gesture — the device chooser is gated on one.
    async connect() {
        if (!ecoderAvailable()) {
            this.emit('message', { text: 'This browser has no WebHID API — try Chrome or Edge.', tone: 'error' });
            return false;
        }
        let devices;
        try {
            devices = await navigator.hid.requestDevice({
                filters: [{ vendorId: ECODER_VENDOR_ID, productId: ECODER_PRODUCT_ID, usagePage: ECODER_USAGE_PAGE }],
            });
        } catch (err) {
            this.emit('message', { text: `Could not open the E-Coder: ${err.message}`, tone: 'error' });
            return false;
        }
        // An empty list is the chooser dismissed, which is not a fault.
        const device = pickEcoder(devices);
        if (!device) return false;
        return this._start(device, false);
    }

    // A panel this origin was granted already, with no chooser and so no
    // gesture. Every way of having none is the same quiet false.
    async autoConnect() {
        if (!ecoderAvailable() || this.connected) return false;
        let devices;
        try {
            devices = await navigator.hid.getDevices();
        } catch (err) {
            return false;
        }
        const device = pickEcoder(devices);
        if (!device) return false;
        return this._start(device, true);
    }

    async _start(device, quiet) {
        try {
            if (!device.opened) await device.open();
        } catch (err) {
            if (!quiet) this.emit('message', { text: `Could not open the E-Coder: ${err.message}`, tone: 'error' });
            return false;
        }
        this.device = device;
        this._resetInput();
        this._second = [false, false, false];
        this._shift = false;
        this._writeFailed = false;
        this._out.reset();
        this.connected = true;
        device.addEventListener('inputreport', this._onReport);
        if (navigator.hid.addEventListener) navigator.hid.addEventListener('disconnect', this._onGone);
        if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('pagehide', this._onHide);
        this.emit('state', { connected: true });
        this.emit('message', { text: 'E-Coder connected', tone: 'good' });
        this._lights();
        this._watchQuiet();
        return true;
    }

    // The panel goes dark first: lit, it would go on saying it is driving the
    // receiver after the page has let go of it.
    async disconnect() {
        const device = this.device;
        if (!device) return;
        this._releaseAll();
        await this._dark();
        this._detach();
        try { await device.close(); } catch (e) { /* already gone */ }
        this.emit('state', { connected: false });
        this.emit('message', { text: 'Disconnected', tone: 'info' });
    }

    _lost() {
        this._releaseAll();
        this._detach();
        this.emit('state', { connected: false });
        this.emit('message', { text: 'E-Coder disconnected', tone: 'warn' });
    }

    _detach() {
        if (this.device) this.device.removeEventListener('inputreport', this._onReport);
        if (ecoderAvailable() && navigator.hid.removeEventListener) navigator.hid.removeEventListener('disconnect', this._onGone);
        if (typeof window !== 'undefined' && window.removeEventListener) window.removeEventListener('pagehide', this._onHide);
        for (const t of ['_outTimer', '_blinkTimer', '_quietTimer']) {
            if (this[t] !== null) this._clearTimeout(this[t]);
            this[t] = null;
        }
        this._blinkOn = true;
        this.device = null;
        this.connected = false;
        this.live = { ...this.live, word: 0, out: 0 };
        this._emitLive();
    }

    // Nothing held over: a press whose release never comes (unplugged
    // mid-press) must not fire as a hold on the next connection.
    _releaseAll() {
        this._down = {};
        this._shift = false;
        if (this._dialTimer !== null) {
            this._clearTimeout(this._dialTimer);
            this._dialTimer = null;
        }
        this._tuneHz = 0;
        this._tuneSteps = 0;
        this._dial.reset();
    }

    _dark() {
        this._out.reset();
        return this._send(0);
    }

    // Said once a connection: a panel that opened and then says nothing —
    // something else holding it, or an unpowered hub, where it stops after a
    // few seconds — otherwise looks exactly like one that is fine and idle.
    _watchQuiet() {
        if (this._quietTimer !== null) this._clearTimeout(this._quietTimer);
        this._quietTimer = this._setTimeout(() => {
            this._quietTimer = null;
            if (!this.connected) return;
            if (this._heard) {
                this._heard = false;
                this._watchQuiet();
                return;
            }
            if (this._quietSaid) return;
            this._quietSaid = true;
            this.emit('message', {
                text: 'The E-Coder has stopped reporting. Plug it in directly or through a powered hub — on an '
                    + 'unpowered hub or dock it stops after a few seconds — and close anything else that may be using it.',
                tone: 'warn',
            });
        }, QUIET_MS);
    }

    // --- input -------------------------------------------------------------

    _report(e) {
        const view = e.data;
        const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
        const r = parseReport(bytes);
        if (!r) return;
        this._heard = true;
        // The first report is where the switches are: anything already held —
        // a footswitch left down — does nothing until let go and pressed again.
        const was = this._word === null ? r.word : this._word;
        this._word = r.word;
        const evs = reportEvents(r, was);
        if (!evs.length) return;
        for (const ev of evs) this._event(ev);
        this._feedLive(r.word, evs);
    }

    _event(ev) {
        switch (ev.c) {
            case 'dial': this._turnDial(ev.delta); break;
            case 'knob': this._turnKnob(ev.i, ev.delta); break;
            case 'key': this._key(ev.n, ev.down); break;
            case 'push': this._push(ev.i, ev.down); break;
            case 'foot': this._button('foot', { k: 'foot' }, ev.down, { tap: 'foot_tap', hold: 'foot_hold' }); break;
            case 'paddle':
                if (!ev.down) break;
                if (this._picking) this.emit('part', { k: 'paddle' });
                else this._fire(ev.p);
                break;
            default: break;
        }
    }

    _turnDial(pulses) {
        const r = this._dial.turn(pulses, this._now(), this._settings.dial, this._family);
        if (r.hz) this._tuneHz += r.hz;
        if (r.steps) this._tuneSteps += r.steps;
        if ((r.hz || r.steps) && this._dialTimer === null) {
            this._dialTimer = this._setTimeout(() => this._flushDial(), DIAL_FLUSH_MS);
        }
    }

    _flushDial() {
        this._dialTimer = null;
        const hz = this._tuneHz;
        const steps = this._tuneSteps;
        this._tuneHz = 0;
        this._tuneSteps = 0;
        if (hz) this.emit('tune', { hz });
        if (steps) this.emit('tune', { steps });
        if (hz) {
            const now = this._now();
            const t = this.live.tuned;
            this.live = { ...this.live, tuned: { hz: (t && now - t.at < FRESH_MS ? t.hz : 0) + hz, at: now } };
            this._emitLive();
        }
    }

    // A detent at a time: several functions a knob is mapped to take a fixed
    // step per event whatever its count ("Volume up", "Filter wider"), so two
    // detents in one report must be two events. Detented knobs turn slowly
    // enough for that.
    _turnKnob(i, delta) {
        const k = this._settings.knobs[i];
        const d = k.invert ? -delta : delta;
        const base = `knob${i + 1}${k.switches && this._second[i] ? 'b' : ''}`;
        const key = `${base}_${d > 0 ? 'up' : 'down'}`;
        const one = Math.sign(d);
        for (let n = 0; n < Math.abs(d); n++) {
            this.emit('input', { key, event: { kind: 'relative', delta: one } });
        }
    }

    _key(n, down) {
        const name = `key${n}`;
        const part = { k: 'key', n };
        if (this._settings.shift === n) {
            if (down && this._picking) { this.emit('part', part); return; }
            this._shift = down;
            this._lights();
            return;
        }
        // With Shift held, a key that has a Shift mapping does that, at once —
        // there is no hold with Shift.
        if (down && !this._picking && this._shift && this._mapped.has(`${name}_shift`)) {
            this._down[name] = { done: true };
            this._fire(`${name}_shift`);
            return;
        }
        this._button(name, part, down, { tap: `${name}_tap`, hold: `${name}_hold` });
    }

    _push(i, down) {
        const n = i + 1;
        const part = { k: 'knob', i };
        if (this._settings.knobs[i].switches) {
            // The hold belongs to the function the knob is on when it goes down.
            const hold = `knob${n}${this._second[i] ? 'b' : ''}_hold`;
            this._button(`push${i}`, part, down, { hold, onTap: () => this._toggleSecond(i) });
        } else {
            this._button(`push${i}`, part, down, { tap: `knob${n}_tap`, hold: `knob${n}_hold` });
        }
    }

    _toggleSecond(i) {
        this._second[i] = !this._second[i];
        this.emit('second', { i, on: this._second[i] });
        this._lights();
        this._emitLive();
    }

    /**
     * A button's down or up. `what`: its tap key or `onTap`, and its hold key.
     * With nothing mapped to its hold, the tap fires as it goes down.
     */
    _button(name, part, down, what) {
        if (down) {
            if (this._picking) {
                this._down[name] = { ignore: true };
                this.emit('part', part);
                return;
            }
            if (what.hold && this._mapped.has(what.hold)) {
                this._down[name] = { at: this._now(), what };
                return;
            }
            this._down[name] = { done: true };
            this._tap(what);
            return;
        }
        const d = this._down[name];
        delete this._down[name];
        if (!d || d.ignore || d.done) return;
        // Measured, not timed: a page busy enough to run a timer late must
        // still call a 700 ms press a hold.
        if (this._now() - d.at >= HOLD_MS) this._fire(d.what.hold);
        else this._tap(d.what);
    }

    _tap(what) {
        if (what.onTap) what.onTap();
        else this._fire(what.tap);
    }

    _fire(key) {
        if (!key) return;
        this.emit('input', { key, event: { kind: 'trigger' } });
    }

    // --- the drawing -------------------------------------------------------

    _feedLive(word, evs) {
        const now = this._now();
        const knobs = this.live.knobs.slice();
        let { dial, last } = this.live;
        for (const e of evs) {
            if (e.c === 'knob') {
                knobs[e.i] += e.delta;
                last = {
                    i: e.i,
                    delta: last && last.i === e.i && now - last.at < 1000 ? last.delta + e.delta : e.delta,
                    at: now,
                };
            } else if (e.c === 'dial') {
                dial += e.delta;
            }
        }
        this.live = { ...this.live, word, knobs, dial, last };
        this._emitLive();
    }

    _emitLive() {
        this.emit('live', this.live);
    }

    // --- output ------------------------------------------------------------

    _state() {
        return { ...this._lit, shift: this._shift, second: this._second.slice() };
    }

    _lights() {
        if (!this.connected) return;
        const st = this._state();
        const bits = outBits(this._settings, st, this._blinkOn);
        if (bits !== this.live.out) {
            this.live = { ...this.live, out: bits };
            this._emitLive();
        }
        const now = this._now();
        const b = this._out.offer(bits, now);
        if (b !== null) this._send(b);
        const wait = this._out.wait(now);
        if (wait !== null && this._outTimer === null) {
            this._outTimer = this._setTimeout(() => {
                this._outTimer = null;
                const due = this._out.due(this._now());
                if (due !== null) this._send(due);
            }, wait);
        }
        this._blink(st);
    }

    // One timer for every blinking LED, so they blink together, and none while
    // nothing blinks.
    _blink(st) {
        if (!this.connected || !blinking(this._settings, st)) {
            if (this._blinkTimer !== null) this._clearTimeout(this._blinkTimer);
            this._blinkTimer = null;
            this._blinkOn = true;
            return;
        }
        if (this._blinkTimer !== null) return;
        this._blinkTimer = this._setTimeout(() => {
            this._blinkTimer = null;
            this._blinkOn = !this._blinkOn;
            this._lights();
        }, BLINK_MS);
    }

    async _send(bits) {
        const device = this.device;
        if (!device || !device.sendReport) return;
        try {
            await device.sendReport(0, new Uint8Array([bits & 0xff]));
        } catch (err) {
            // Said once: a panel whose lights never change is otherwise
            // indistinguishable from one that was never connected.
            if (this._writeFailed || device !== this.device) return;
            this._writeFailed = true;
            this.emit('message', { text: `Could not write to the E-Coder: ${err.message}`, tone: 'warn' });
        }
    }
}
