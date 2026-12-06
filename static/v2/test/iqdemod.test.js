// The browser-side demodulator: does it actually demodulate, and does the panel
// that drives it render?
//
// The first half is the part no render test could reach and no reviewer could
// eyeball. A demodulator that is subtly wrong — the sideband on the wrong side,
// the CW pitch landing somewhere other than the pitch, the LSB spectrum not
// inverted — builds cleanly, runs at full speed, and produces confident noise.
// So the signals here are synthesised with known content and the output is
// measured at the frequency it is supposed to have arrived at, which is the only
// question that matters about a demodulator.
//
// The second half is the ordinary panel render check (see hookStub.js) plus the
// two facts about where the panel lives that the user asked for and that nothing
// else in the tree asserts: the left dock, collapsed by default, and in the Decode
// group.

const assert = require('assert');

// Before the bundle: the panel registry reaches every panel in the build, and
// several of them read the browser at import time.
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.document = {
    documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
    createElement: () => ({ getContext: () => null }),
};
globalThis.navigator = { userAgent: 'node' };
globalThis.performance = globalThis.performance || { now: () => 0 };
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};
globalThis.fetch = () => Promise.reject(new Error('no network in a test'));
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.TextDecoder = globalThis.TextDecoder || require('util').TextDecoder;

const {
    IQDemodWatch, formatFreqExact, RangeSlider,
    deep, render, reset, walk, words,
    DRAG_SLOP_PX, IQ_FFT_SIZE, IQSpectrum, MARKER_GRAB_PX, aimCancel, aimDown, aimMove, aimUp,
    binsToPixels, fftInPlace, fractionOffset, hannWindow, markerAt, newAim, offsetFraction,
    squelchLineDb, scaleTicks, SCALE_GAP_PX, audioTicks, AUDIO_GAP_PX,
    IQPanel, ListeningCard, OffsetBox, OffsetEntry, parseOffset, VFO_FALLBACK, ecssReport, holdReading, vfoSummary, PANEL_BY_ID, GROUPS,
    DEMOD_MODES, IQ_HALF_SPAN, MAX_VFOS, PANS, SIGNAL_FLOOR_DB, SQUELCH_MAX, SQUELCH_OFF,
    TRACK_DEFAULT, TRACK_MAX, TRACK_MIN, clampTrack,
    VFO_LABELS, DemodChain, addVfo, clampOffset, clampWidth, collapseVfos, demodSettings,
    designLowpass, expandActiveVfo, getIQDemod, iqHalfSpan, offsetLimits, passbandFor, planFor,
    planForVfo, removeVfo,
    resetDemodSettings, saveDemodSettings, selectVfo, signalMeter, tapsFor, toggleVfo, updateVfo,
    vfoPassband, vfoWidth, setIQSpan, workingRate, decimationFor, WORK_RATE_MIN, modeMax, modeWidths, reachOf, audioBandOf, AUDIO_FFT_SIZE, LOW_CUT_DEFAULT, LOW_CUT_MAX, SSB_MIN_SPAN, clampLowCut,
} = require('./.build/iqdemod.cjs');

// Storage that actually remembers, so the settings tests exercise the real path
// rather than a stub that forgets between calls.
const store = {};
globalThis.localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = v; },
    removeItem: (k) => { delete store[k]; },
};

/**
 * Start from the defaults: one demodulator, in USB, on the dial.
 *
 * Always ends in a publish, even with nothing to patch. resetDemodSettings only
 * drops the cached copy — it does not notify — and the engine holds a copy of
 * its own that it keeps in step by subscribing. Without the publish, a test that
 * reset the settings and then rendered the panel would be looking at the
 * previous test's demodulators.
 */
function fresh(patch) {
    delete store['ubersdr.v2.iqdemod'];
    resetDemodSettings();
    return patch ? updateVfo(0, patch) : saveDemodSettings({});
}

const vfo0 = () => demodSettings().vfos[0];

// The panel's controls live inside components it does not export, so a plain
// walk() stops above them. deep() expands those; this is the text of the whole
// rendered tree.
const deepWords = (tree) => deep(tree).map((n) => words(n)).join(' ');

/** An element's class name, or '' — several assertions below key off it. */
/**
 * The first element of a named component in a tree, looking inside the
 * components on the way down — which walk() does not — but not inside the one
 * being looked for, so its props are the ones its parent gave it.
 */
function findComponent(node, name) {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
        for (const n of node) {
            const hit = findComponent(n, name);
            if (hit) return hit;
        }
        return null;
    }
    if (typeof node.type === 'function') {
        if (node.type.name === name) return node;
        return findComponent(node.type(node.props || {}), name);
    }
    const kids = node.children && node.children.length ? node.children
        : (node.props && node.props.children != null ? [node.props.children] : []);
    return findComponent(kids, name);
}

const cls = (n) => (n && n.props && typeof n.props.className === 'string' ? n.props.className : '');

let pass = 0;
const t = (name, fn) => {
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + (e.stack || e.message)); process.exitCode = 1; }
};

const RATE = 12000;

// ── measuring what came out ─────────────────────────────────────────────────

/**
 * The peak amplitude of one frequency component, by correlation.
 *
 * A whole FFT would answer more than is asked. Every question below is "is the
 * signal at *this* frequency, and not at that one", which is two correlations
 * and no bin-width argument about which one the energy landed in.
 */
function amplitudeAt(signal, freq, rate = RATE) {
    let re = 0;
    let im = 0;
    for (let i = 0; i < signal.length; i++) {
        const th = (2 * Math.PI * freq * i) / rate;
        re += signal[i] * Math.cos(th);
        im -= signal[i] * Math.sin(th);
    }
    return (2 * Math.sqrt(re * re + im * im)) / signal.length;
}

/**
 * Run a generated quadrature stream through one demodulator.
 *
 * The head of the output is discarded: the FIR is up to 511 taps and the DC
 * blocker has its own settling time, so the first few hundred samples are the
 * filter filling up rather than anything the demodulator is claiming.
 */
function demodulate(plan, gen, { frames = 12000, skip = 3000 } = {}) {
    const chain = new DemodChain();
    chain.configure(plan, RATE);
    const I = new Float32Array(frames);
    const Q = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
        const s = gen(i / RATE);
        I[i] = s.i;
        Q[i] = s.q;
    }
    // AGC off throughout: it is a listening aid, and leaving it on would make
    // every amplitude below a statement about the AGC instead of the demodulator.
    const out = chain.process(I, Q, frames, { agc: false, gain: 1 });
    assert.ok(out, 'the chain produced nothing');
    return Array.from(out.subarray(skip, frames));
}

/** A unit complex exponential at an offset within the stream. */
const tone = (offsetHz, amp = 1) => (tSec) => ({
    i: amp * Math.cos(2 * Math.PI * offsetHz * tSec),
    q: amp * Math.sin(2 * Math.PI * offsetHz * tSec),
});

/** Two of them at once, which is how a sideband gets something to reject. */
const both = (a, b) => (tSec) => {
    const x = a(tSec);
    const y = b(tSec);
    return { i: x.i + y.i, q: x.q + y.q };
};

// ── the filter ───────────────────────────────────────────────────────────────

t('the low-pass is symmetric, odd and unity-gain', () => {
    for (const cutoff of [250, 1350, 3000, 6000]) {
        const h = designLowpass(cutoff, RATE);
        assert.strictEqual(h.length % 2, 1, `${cutoff} Hz gave an even tap count`);
        let sum = 0;
        for (let i = 0; i < h.length; i++) sum += h[i];
        // Unity at DC, or changing the bandwidth would change the volume.
        assert.ok(Math.abs(sum - 1) < 1e-5, `${cutoff} Hz sums to ${sum}`);
        for (let i = 0; i < h.length; i++) {
            assert.ok(Math.abs(h[i] - h[h.length - 1 - i]) < 1e-9,
                `${cutoff} Hz is not symmetric at tap ${i}`);
        }
    }
});

t('a narrower filter costs more taps, within the cap', () => {
    assert.ok(tapsFor(250, RATE) > tapsFor(3000, RATE),
        'a 250 Hz cutoff should need a longer filter than a 3 kHz one');
    assert.ok(tapsFor(10, RATE) <= 511, 'the tap count has to stay under the cost cap');
    assert.ok(tapsFor(6000, RATE) >= 31, 'even a wide filter needs some skirt');
});

// ── the demodulators ────────────────────────────────────────────────────────

t('USB puts a signal above the offset at its distance from it', () => {
    // 1 kHz above the offset should be heard at 1 kHz, wherever in the stream
    // the offset happens to be — which is the whole claim of the panel.
    for (const off of [0, 2000, -3500]) {
        const plan = planFor({ mode: 'usb', offsetHz: off, widthHz: 2700 });
        const out = demodulate(plan, tone(off + 1000));
        assert.ok(amplitudeAt(out, 1000) > 0.8,
            `offset ${off}: expected a 1 kHz tone, got ${amplitudeAt(out, 1000).toFixed(3)}`);
        assert.ok(amplitudeAt(out, 2000) < 0.02,
            `offset ${off}: something arrived at 2 kHz that should not have`);
    }
});

t('USB rejects the sideband below the offset', () => {
    const plan = planFor({ mode: 'usb', offsetHz: 0, widthHz: 2700 });
    // On its own first: a signal in the discarded sideband must produce nothing
    // anywhere in the audio range, not merely nothing at one frequency.
    const alone = demodulate(plan, tone(-1000));
    let peak = 0;
    for (let f = 50; f <= 3000; f += 50) peak = Math.max(peak, amplitudeAt(alone, f));
    assert.ok(peak < 0.01,
        `a signal in the rejected sideband came through at ${peak.toFixed(4)} (want < 0.01)`);

    // And with both present, which is the case that matters: the rejection has
    // to hold while the wanted signal is being received, not only in isolation.
    // This is the check that would fail if the filter were running on the real
    // part alone — there the two would fold together and be inseparable.
    const together = demodulate(plan, both(tone(1000), tone(-1000)));
    assert.ok(amplitudeAt(together, 1000) > 0.8,
        `the wanted sideband came through at ${amplitudeAt(together, 1000).toFixed(3)}`);
    let spur = 0;
    for (let f = 50; f <= 3000; f += 50) {
        if (Math.abs(f - 1000) < 150) continue;
        spur = Math.max(spur, amplitudeAt(together, f));
    }
    assert.ok(spur < 0.01, `the rejected tone left ${spur.toFixed(4)} somewhere in the audio`);
});

t('LSB puts a signal below the offset at its distance, spectrum inverted', () => {
    const plan = planFor({ mode: 'lsb', offsetHz: 0, widthHz: 2700 });
    // 1800 Hz below the offset is 1800 Hz of audio; 500 Hz below is 500 Hz. If
    // the inversion were missing these two would swap.
    for (const d of [500, 1800]) {
        const out = demodulate(plan, tone(-d));
        assert.ok(amplitudeAt(out, d) > 0.8,
            `${d} Hz below the offset came out at ${amplitudeAt(out, d).toFixed(3)}`);
    }
    // And the upper sideband is the one thrown away this time.
    const alone = demodulate(plan, tone(1000));
    let peak = 0;
    for (let f = 100; f <= 3000; f += 100) peak = Math.max(peak, amplitudeAt(alone, f));
    assert.ok(peak < 0.01, `LSB passed an upper-sideband signal at ${peak.toFixed(4)}`);
});

t('CW puts the carrier at the pitch, and moves with it', () => {
    for (const pitch of [400, 700, 1000]) {
        const plan = planFor({ mode: 'cwu', offsetHz: 1500, widthHz: 500, pitchHz: pitch });
        const out = demodulate(plan, tone(1500));
        assert.ok(amplitudeAt(out, pitch) > 0.8,
            `pitch ${pitch}: got ${amplitudeAt(out, pitch).toFixed(3)}`);
        assert.ok(amplitudeAt(out, pitch + 400) < 0.05,
            `pitch ${pitch}: energy 400 Hz away from the pitch`);
    }
});

t('CW-L runs the pitch the other way, and is not an image', () => {
    // The carrier is at the pitch in both; a signal 200 Hz above it is 200 Hz
    // higher in CW-U and 200 Hz lower in CW-L.
    for (const [mode, above] of [['cwu', 900], ['cwl', 500]]) {
        const plan = planFor({ mode, offsetHz: 1000, widthHz: 500, pitchHz: 700 });
        const carrier = demodulate(plan, tone(1000));
        assert.ok(amplitudeAt(carrier, 700) > 0.8, `${mode}: the carrier is not at the pitch`);
        const up = demodulate(plan, tone(1200));
        assert.ok(amplitudeAt(up, above) > 0.8, `${mode}: 200 Hz up should be heard at ${above} Hz`);
        // And the other side lands somewhere else entirely: two signals, two
        // tones, nothing folded onto anything.
        const down = demodulate(plan, tone(800));
        assert.ok(amplitudeAt(down, above) < 0.02, `${mode}: 200 Hz down landed on 200 Hz up`);
    }
});

t('a demodulator saved in the old CW comes back as CW-U, widths and all', () => {
    delete store['ubersdr.v2.iqdemod'];
    store['ubersdr.v2.iqdemod'] = JSON.stringify({ vfos: [{ mode: 'cw', widths: { cw: 250 }, pitchHz: 650 }] });
    resetDemodSettings();
    const v = demodSettings().vfos[0];
    assert.strictEqual(v.mode, 'cwu', 'plain CW was CW-U by definition');
    assert.strictEqual(v.widths.cwu, 250);
    assert.strictEqual(v.widths.cwl, 250, 'the width should carry to both halves');
    assert.strictEqual(v.pitchHz, 650);
    fresh();
});

t('CW at 500 Hz rejects a signal a kilohertz off', () => {
    const plan = planFor({ mode: 'cwu', offsetHz: 0, widthHz: 500, pitchHz: 700 });
    const out = demodulate(plan, tone(1000));
    let peak = 0;
    for (let f = 100; f <= 2000; f += 50) peak = Math.max(peak, amplitudeAt(out, f));
    assert.ok(peak < 0.02, `a 500 Hz filter passed a signal 1 kHz away at ${peak.toFixed(4)}`);
});

t('AM recovers the modulation and drops the carrier', () => {
    const plan = planFor({ mode: 'am', offsetHz: 2000, widthHz: 6000 });
    const depth = 0.5;
    const out = demodulate(plan, (tSec) => {
        const a = 1 + depth * Math.cos(2 * Math.PI * 1000 * tSec);
        const ph = 2 * Math.PI * 2000 * tSec;
        return { i: a * Math.cos(ph), q: a * Math.sin(ph) };
    });
    const got = amplitudeAt(out, 1000);
    assert.ok(got > 0.35 && got < 0.65, `expected about ${depth}, got ${got.toFixed(3)}`);
    // The carrier is a constant after the envelope detector, so what proves it
    // has gone is that the output has no standing offset.
    const mean = out.reduce((a, b) => a + b, 0) / out.length;
    assert.ok(Math.abs(mean) < 0.02, `the carrier survived as a DC offset of ${mean.toFixed(4)}`);
});

t('NFM recovers the modulating tone', () => {
    const plan = planFor({ mode: 'nfm', offsetHz: 0, widthHz: 8000 });
    const dev = 1500;
    const fm = 1000;
    const out = demodulate(plan, (tSec) => {
        const ph = (dev / fm) * Math.sin(2 * Math.PI * fm * tSec);
        return { i: Math.cos(ph), q: Math.sin(ph) };
    });
    const got = amplitudeAt(out, fm);
    // De-emphasis takes most of a kilohertz tone down, so the figure to hold is
    // that the modulating frequency dominates rather than what it measures.
    assert.ok(got > 0.01, `no modulation recovered (${got.toFixed(4)})`);
    assert.ok(got > 4 * amplitudeAt(out, 2 * fm),
        'the second harmonic is comparable to the tone — the discriminator is distorting');
    assert.ok(got > 4 * amplitudeAt(out, fm / 2), 'energy where there is no modulation');
});

t('a packet boundary is not audible', () => {
    // The same signal, once in one block and once in sixty, must give the same
    // audio: the phase of both oscillators and the filter history all have to
    // survive the call boundary or every 20 ms packet starts with a click.
    const plan = planFor({ mode: 'usb', offsetHz: 0, widthHz: 2700 });
    const frames = 6000;
    const I = new Float32Array(frames);
    const Q = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
        const th = (2 * Math.PI * 1000 * i) / RATE;
        I[i] = Math.cos(th);
        Q[i] = Math.sin(th);
    }

    const whole = new DemodChain();
    whole.configure(plan, RATE);
    const a = Array.from(whole.process(I, Q, frames, { agc: false, gain: 1 }).subarray(0, frames));

    const split = new DemodChain();
    split.configure(plan, RATE);
    const b = [];
    const step = 100;
    for (let at = 0; at < frames; at += step) {
        const out = split.process(I.subarray(at, at + step), Q.subarray(at, at + step), step,
            { agc: false, gain: 1 });
        for (let i = 0; i < step; i++) b.push(out[i]);
    }

    let worst = 0;
    for (let i = 0; i < frames; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
    assert.ok(worst < 1e-4, `blocking changed the output by ${worst}`);
});

// ── ECSS ────────────────────────────────────────────────────────────────────
//
// The one mode with state that decides things — where the carrier is, whether
// it is still there, which sideband to use — and so the one where a test has to
// run long enough for those decisions to be made. Each signal below is built
// from a carrier and a real programme so the carrier can be faded, moved or
// taken away on its own, which is what the tracker exists to cope with.

/**
 * Run ECSS for a while, a packet at a time, logging what the tracker said at
 * the end of each packet. `planAt(t)` may return a new plan, which is how an
 * offset being dragged is simulated.
 */
function runEcss(plan, gen, secs, { block = 240, planAt, agc = false, lockMute = false } = {}) {
    const chain = new DemodChain();
    chain.configure(plan, RATE);
    const total = Math.round(secs * RATE);
    const out = new Float32Array(total);
    const log = [];
    const I = new Float32Array(block);
    const Q = new Float32Array(block);
    for (let at = 0; at < total; at += block) {
        if (planAt) {
            const p = planAt(at / RATE);
            if (p) chain.configure(p, RATE);
        }
        const len = Math.min(block, total - at);
        for (let i = 0; i < len; i++) {
            const s = gen((at + i) / RATE);
            I[i] = s.i;
            Q[i] = s.q;
        }
        const o = chain.process(I.subarray(0, len), Q.subarray(0, len), len, { agc, gain: 1, lockMute });
        out.set(o.subarray(0, len), at);
        const st = chain.ecssStatus;
        log.push({ t: at / RATE, state: st.state, hz: st.carrierHz, side: st.side, muted: st.muted });
    }
    return { out, log, chain };
}

/** The log from `fromSec` on. */
const after = (log, fromSec) => log.filter((l) => l.t >= fromSec);
/** The samples from `fromSec` on. */
const tailOf = (out, fromSec) => Array.from(out.subarray(Math.round(fromSec * RATE)));

// A deterministic noise source, so a failure reproduces.
let noiseSeed = 1;
function gaussian() {
    noiseSeed = (noiseSeed * 1103515245 + 12345) & 0x7fffffff;
    const u = (noiseSeed / 0x7fffffff) || 1e-9;
    noiseSeed = (noiseSeed * 1103515245 + 12345) & 0x7fffffff;
    const v = noiseSeed / 0x7fffffff;
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// A programme with some breadth to it: many tones across a broadcast's audio
// band, each swelling and fading, so there is no single line for a search to
// mistake for a carrier and the sidebands have content everywhere.
const PROGRAMME = [];
{
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (let i = 0; i < 40; i++) PROGRAMME.push([150 + rnd() * 4200, rnd() * 2 * Math.PI, 0.03 * (0.5 + rnd())]);
}
const programme = (tSec) => {
    let v = 0;
    for (const [f, p, a] of PROGRAMME) {
        v += a * Math.cos(2 * Math.PI * f * tSec + p) * (0.6 + 0.4 * Math.sin(2 * Math.PI * 0.7 * tSec + p));
    }
    return v;
};

/** A phasor of magnitude `m` at angle `ph`. */
const phasor = (m, ph) => ({ i: m * Math.cos(ph), q: m * Math.sin(ph) });

/**
 * An AM station: carrier at `carrierHz` from the dial, drifting at `driftHz`
 * a second, with the carrier's own strength `carrierGain(t)` so it can fade
 * independently of the sidebands. `modulation(t)` defaults to the programme.
 */
function station({
    carrierHz = 0, amp = 0.3, driftHz = 0, carrierGain = () => 1,
    modulation = programme, plus, noise = 0,
} = {}) {
    return (tSec) => {
        const ph = 2 * Math.PI * (carrierHz * tSec + 0.5 * driftHz * tSec * tSec) + 0.7;
        const c = phasor(amp * carrierGain(tSec), ph);
        const m = phasor(amp * modulation(tSec), ph);
        let i = c.i + m.i;
        let q = c.q + m.q;
        if (plus) {
            const e = plus(tSec);
            i += e.i;
            q += e.q;
        }
        if (noise) {
            i += noise * gaussian();
            q += noise * gaussian();
        }
        return { i, q };
    };
}

/**
 * One sideband of somebody else's programme, carrier-free and band-limited,
 * landing on ours: `sign` +1 puts it on our upper sideband, -1 on our lower.
 * What a neighbour's splatter looks like once radiod's filter has cut the rest
 * of that station off.
 */
const splatter = (sign, amp = 0.25) => (tSec) => {
    let i = 0;
    let q = 0;
    for (const [f, p, a] of PROGRAMME) {
        const g = amp * a * (0.6 + 0.4 * Math.sin(2 * Math.PI * 0.7 * tSec + p));
        const ph = sign * 2 * Math.PI * (5500 - f) * tSec + p;
        i += g * Math.cos(ph);
        q += g * Math.sin(ph);
    }
    return { i, q };
};

const ecssPlan = (over = {}) => planFor({
    mode: 'ecss', offsetHz: 0, widthHz: 4500, sideband: 'auto', trackHz: 300, ...over,
});

const LOCKED = (l) => l.state === 'locked' || l.state === 'hold';

t('mute until locked: silent while ECSS and SAM search, the programme once locked, and the noise never', () => {
    const rms = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / Math.max(1, a.length));
    for (const mode of ['ecss', 'sam']) {
        const plan = planFor({ mode, offsetHz: 0, widthHz: 4500, sideband: 'auto', trackHz: 300 });
        const { out, log } = runEcss(plan, station({ carrierHz: 137 }), 3, { agc: true, lockMute: true });
        const first = log.findIndex(LOCKED);
        assert.ok(first > 0, `${mode}: locked at once, so nothing was muted`);
        // Every sample before the lock is silence — not quiet, silence.
        const before = out.subarray(0, Math.round(log[first].t * RATE));
        assert.ok(before.every((v) => v === 0), `${mode}: heard something while searching`);
        assert.ok(log.slice(0, first).every((l) => l.muted), `${mode}: the readout did not say muted`);
        assert.ok(!log[log.length - 1].muted);
        // Off: the search is heard — and loud, louder than the programme,
        // which is what the mute is for.
        const open = runEcss(plan, station({ carrierHz: 137 }), 3, { agc: true });
        const searching = rms(Array.from(open.out.subarray(0, before.length)));
        // Faded in over tens of milliseconds, and from then on exactly what
        // is heard without the mute: it takes nothing from a locked signal.
        // (Settled to exactly 1 takes about fourteen time constants.)
        const from = Math.round((log[first].t + 0.6) * RATE);
        const a = out.subarray(from);
        const b = open.out.subarray(from);
        assert.ok(a.every((v, k) => v === b[k]), `${mode}: the mute changed the locked audio`);
        assert.ok(rms(Array.from(a)) > 0.02, `${mode}: silent after locking`);
        assert.ok(searching > rms(Array.from(a)), `${mode}: the search was not the loud part (${searching} vs ${rms(Array.from(a))})`);
    }
    // Nothing to lock to: nothing heard at all.
    const noise = () => ({ i: 0.05 * gaussian(), q: 0.05 * gaussian() });
    const shut = runEcss(ecssPlan(), noise, 3, { agc: true, lockMute: true });
    assert.ok(!shut.log.some(LOCKED), 'locked to noise');
    assert.ok(shut.out.every((v) => v === 0), 'noise came through the mute');
    assert.ok(rms(Array.from(runEcss(ecssPlan(), noise, 3, { agc: true }).out)) > 0.01, 'and without it, the noise is heard');
});

t('mute until locked is on unless turned off, and the readout says why it is quiet', () => {
    saveDemodSettings({ vfos: [{ mode: 'ecss' }] });
    assert.strictEqual(demodSettings().vfos[0].lockMute, true);
    saveDemodSettings({ vfos: [{ mode: 'ecss', lockMute: false }] });
    assert.strictEqual(demodSettings().vfos[0].lockMute, false);
    resetDemodSettings();
    const vfo = { offsetHz: 0 };
    assert.strictEqual(ecssReport({ state: 'search', muted: true, side: 'both' }, vfo, 0).text, 'Searching · muted');
    assert.strictEqual(ecssReport({ state: 'acquire', muted: true, side: 'both', carrierHz: 5 }, vfo, 0).text, 'Locking · muted');
    assert.strictEqual(ecssReport({ state: 'search', muted: false, side: 'both' }, vfo, 0).text, 'Searching');
});

t('ECSS finds a carrier off the offset and hears the programme at its true pitch', () => {
    // The whole reason for the mode. A carrier 137 Hz from where the operator
    // clicked: plain USB puts a 1 kHz tone at 1137 Hz, ECSS at 1000.
    const tone1k = (tSec) => 0.5 * Math.cos(2 * Math.PI * 1000 * tSec);
    const signal = station({ carrierHz: 1137, modulation: tone1k });
    for (const sideband of ['usb', 'lsb', 'auto']) {
        const { out, log } = runEcss(ecssPlan({ offsetHz: 1000, sideband }), signal, 3);
        const first = log.find(LOCKED);
        assert.ok(first && first.t < 1, `${sideband}: no lock within a second (${first && first.t})`);
        assert.ok(after(log, 1).every(LOCKED), `${sideband}: the lock did not hold`);
        const last = log[log.length - 1];
        assert.ok(Math.abs(last.hz - 137) < 0.5, `${sideband}: carrier read as ${last.hz} Hz`);
        const tail = tailOf(out, 1.5);
        // 0.3 of carrier at 50% depth is 0.075 of each sideband tone.
        assert.ok(amplitudeAt(tail, 1000) > 0.07,
            `${sideband}: the tone came out at ${amplitudeAt(tail, 1000).toFixed(4)}, not at 1 kHz`);
        assert.ok(amplitudeAt(tail, 1137) < 1e-3 && amplitudeAt(tail, 863) < 1e-3,
            `${sideband}: the tone is still offset by the mistuning`);
    }
    const usb = demodulate(planFor({ mode: 'usb', offsetHz: 1000, widthHz: 4500 }), signal);
    assert.ok(amplitudeAt(usb, 1137) > 0.05, 'control: plain USB should hear the mistuning');
});

t('ECSS keeps its carrier out of the audio', () => {
    const { out } = runEcss(ecssPlan({ sideband: 'usb' }), station({ carrierHz: 60 }), 3);
    const tail = tailOf(out, 1.5);
    const mean = tail.reduce((a, b) => a + b, 0) / tail.length;
    assert.ok(Math.abs(mean) < 1e-3, `the carrier survived as ${mean.toFixed(4)} of DC`);
    for (const f of [20, 60, 120]) {
        assert.ok(amplitudeAt(tail, f) < 2e-3, `energy at ${f} Hz: ${amplitudeAt(tail, f).toFixed(4)}`);
    }
});

t('a fixed sideband throws the other one away, heterodyne and all', () => {
    // A whistle 1.5 kHz into the lower sideband, louder than the programme.
    const het = (tSec) => phasor(0.1, 2 * Math.PI * (60 - 1500) * tSec);
    const { out } = runEcss(ecssPlan({ sideband: 'usb' }), station({ carrierHz: 60, plus: het }), 3);
    const tail = tailOf(out, 1.5);
    assert.ok(amplitudeAt(tail, 1500) < 1e-3,
        `the lower-sideband heterodyne reached the audio at ${amplitudeAt(tail, 1500).toFixed(4)}`);
});

t('Auto moves off a sideband with interference on it, and not off a clean one', () => {
    // Splatter on the upper sideband: Auto starts there and has to leave.
    const onUpper = runEcss(ecssPlan(), station({ plus: splatter(+1) }), 8);
    assert.strictEqual(onUpper.log[onUpper.log.length - 1].side, 'lsb',
        'Auto stayed on the sideband with the splatter on it');
    const switchedAt = onUpper.log.find((l) => l.side === 'lsb').t;
    assert.ok(switchedAt < 5, `took ${switchedAt} s to move`);

    // The same splatter on the lower sideband: nothing to do.
    const onLower = runEcss(ecssPlan(), station({ plus: splatter(-1) }), 8);
    assert.ok(onLower.log.every((l) => l.side === 'usb'), 'Auto moved onto the splattered sideband');

    // And a heterodyne, which is the other shape interference takes.
    const het = (tSec) => phasor(0.1, 2 * Math.PI * (60 + 1500) * tSec);
    const whistle = runEcss(ecssPlan(), station({ carrierHz: 60, plus: het }), 8);
    assert.strictEqual(whistle.log[whistle.log.length - 1].side, 'lsb', 'Auto kept the whistle');
    assert.ok(amplitudeAt(tailOf(whistle.out, 6), 1500) < 1e-3, 'the whistle is still in the audio');
});

t('Auto does not flap on noise, and does not chase selective fading', () => {
    // Noise the same on both sides.
    const noisy = runEcss(ecssPlan(), station({ carrierHz: -120, amp: 0.1, noise: 0.01 }), 20);
    assert.ok(noisy.log.every((l) => l.side === 'usb'), 'Auto switched on symmetric noise');

    // Two-path propagation: a second ray a millisecond late, nine tenths as
    // strong, its phase turning at 0.3 Hz. That sweeps notches through both
    // sidebands in turn and takes the carrier down every few seconds — the
    // textbook case ECSS is for, and exactly the asymmetry that is *not*
    // interference.
    const s = station({ carrierHz: 80 });
    const multipath = (tSec) => {
        const a = s(tSec);
        const b = s(tSec - 0.001);
        const ps = 2 * Math.PI * 0.3 * tSec;
        const c = Math.cos(ps);
        const d = Math.sin(ps);
        return {
            i: a.i + 0.9 * (b.i * c - b.q * d) + 0.003 * gaussian(),
            q: a.q + 0.9 * (b.i * d + b.q * c) + 0.003 * gaussian(),
        };
    };
    const faded = runEcss(ecssPlan(), multipath, 30);
    assert.ok(faded.log.every((l) => l.side === 'usb'), 'Auto switched on fading');
    assert.ok(after(faded.log, 1).every(LOCKED), 'the fading cost the lock');
    assert.ok(faded.log.some((l) => l.state === 'hold'), 'the carrier fades should have been ridden in hold');
});

t('a carrier fade is ridden on the frequency the loop had', () => {
    // 25 dB down for 400 ms every two seconds; the sidebands untouched.
    const gain = (tSec) => ((tSec % 2) > 1 && (tSec % 2) < 1.4 ? 0.056 : 1);
    const { log } = runEcss(ecssPlan({ sideband: 'usb' }), station({ carrierHz: -45, carrierGain: gain }), 8);
    const later = after(log, 1);
    assert.ok(later.every(LOCKED), 'a fade cost the lock');
    assert.ok(later.some((l) => l.state === 'hold'), 'the fades were never noticed');
    for (const l of later) {
        assert.ok(Math.abs(l.hz - -45) < 1, `the carrier wandered to ${l.hz.toFixed(2)} Hz at ${l.t}s`);
    }
});

t('a drifting carrier is followed', () => {
    const { log } = runEcss(ecssPlan(), station({ carrierHz: 100, driftHz: 3 }), 15);
    assert.ok(after(log, 1).every(LOCKED), 'the drift cost the lock');
    const last = log[log.length - 1];
    assert.ok(Math.abs(last.hz - (100 + 3 * last.t)) < 1,
        `at ${last.t.toFixed(2)} s the carrier read ${last.hz.toFixed(1)}, not ${(100 + 3 * last.t).toFixed(1)}`);
});

t('a weak carrier in noise still locks', () => {
    // -3 dB carrier to noise across the whole 12 kHz.
    const { log } = runEcss(ecssPlan({ sideband: 'usb' }),
        station({ carrierHz: -200, amp: 0.01, noise: 0.01 }), 8);
    assert.ok(after(log, 2).every(LOCKED), 'lost a weak carrier');
    assert.ok(Math.abs(log[log.length - 1].hz - -200) < 2, 'locked somewhere other than the carrier');
});

t('noise alone never locks', () => {
    const { log } = runEcss(ecssPlan(), () => ({ i: 0.01 * gaussian(), q: 0.01 * gaussian() }), 10);
    assert.ok(log.every((l) => l.state === 'search'), 'something was locked to in pure noise');
});

t('only a carrier inside the tracking window is taken', () => {
    const outside = runEcss(ecssPlan(), station({ carrierHz: 450 }), 5);
    assert.ok(!outside.log.some(LOCKED), 'a carrier 450 Hz off was taken with a 300 Hz window');
    const wider = runEcss(ecssPlan({ trackHz: 600 }), station({ carrierHz: 450 }), 3);
    assert.ok(LOCKED(wider.log[wider.log.length - 1]), 'a 600 Hz window should reach it');

    // And with two carriers about, the one in the window.
    const two = runEcss(ecssPlan(), station({ carrierHz: 250, plus: (tSec) => phasor(0.3, 2 * Math.PI * 700 * tSec) }), 3);
    assert.ok(Math.abs(two.log[two.log.length - 1].hz - 250) < 1, 'locked to the wrong carrier');
});

t('without a carrier it is plain sideband at the offset, and the pitch never slides', () => {
    // An SSB station: no carrier to find, and steady tones for the search to be
    // tempted by. The audio has to stay put throughout — a failed acquisition
    // must never be heard as the pitch wandering.
    const ssb = (tSec) => {
        let i = 0;
        let q = 0;
        for (const [f, a] of [[400, 0.2], [1000, 0.1], [2300, 0.05]]) {
            const e = phasor(a, 2 * Math.PI * f * tSec);
            i += e.i;
            q += e.q;
        }
        return { i, q };
    };
    const { out, log } = runEcss(ecssPlan({ sideband: 'usb' }), ssb, 6);
    assert.ok(!log.some(LOCKED), 'an SSB tone was taken for a carrier');
    for (let from = 0.5; from < 5.5; from += 0.5) {
        const chunk = Array.from(out.subarray(Math.round(from * RATE), Math.round((from + 0.5) * RATE)));
        assert.ok(amplitudeAt(chunk, 400) > 0.18, `at ${from}s the 400 Hz tone was ${amplitudeAt(chunk, 400).toFixed(3)}`);
    }
});

t('a drag keeps the station until it leaves the window', () => {
    // Offset walked 0 -> 200 Hz over two seconds, carrier at +50: the carrier
    // stays put in absolute terms, so relative to the offset it runs to -150.
    const slow = runEcss(ecssPlan(), station({ carrierHz: 50 }), 6, {
        planAt: (tSec) => (tSec > 2 && tSec < 4 ? ecssPlan({ offsetHz: Math.round((tSec - 2) * 100) }) : null),
    });
    assert.ok(after(slow.log, 1).every(LOCKED), 'a slow drag lost the lock');
    const end = slow.log[slow.log.length - 1];
    assert.ok(Math.abs(end.hz - (50 - 198)) < 3, `ended at ${end.hz.toFixed(1)}`);

    // Dragged well away, it lets go.
    const far = runEcss(ecssPlan(), station({ carrierHz: 50 }), 6, {
        planAt: (tSec) => (tSec > 2 && tSec < 4 ? ecssPlan({ offsetHz: Math.round((tSec - 2) * 750) }) : null),
    });
    assert.ok(!LOCKED(far.log[far.log.length - 1]), 'held a carrier 1.5 kHz outside a 300 Hz window');
});

t('a carrier that goes away is held, then let go', () => {
    // The station goes off the air at 3 s, leaving the band's noise. (Not the
    // carrier alone: this programme is steady tones, and a steady tone with no
    // carrier beside it is, to any tracker, a carrier.)
    const on = station({ carrierHz: 20 });
    const { log } = runEcss(ecssPlan(), (tSec) => {
        const n = { i: 0.003 * gaussian(), q: 0.003 * gaussian() };
        if (tSec >= 3) return n;
        const s = on(tSec);
        return { i: s.i + n.i, q: s.q + n.q };
    }, 10);
    const locks = log.filter((l) => l.t > 3 && LOCKED(l));
    assert.ok(locks.some((l) => l.state === 'hold'), 'the loss was not ridden as a fade first');
    for (const l of locks) {
        assert.ok(Math.abs(l.hz - 20) < 2, `claimed a carrier at ${l.hz.toFixed(1)} Hz after it went`);
    }
    assert.strictEqual(log[log.length - 1].state, 'search', 'still claiming a carrier that is gone');
});

t('ECSS blocking does not change the output', () => {
    const plan = ecssPlan();
    const sig = station({ carrierHz: 90, plus: splatter(+1) });
    const a = runEcss(plan, sig, 5, { block: 240 }).out;
    const b = runEcss(plan, sig, 5, { block: 97 }).out;
    let worst = 0;
    for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
    assert.ok(worst < 1e-4, `blocking changed the output by ${worst}`);
});

t('a wide ECSS sideband stops at the stream\'s edge, wherever the carrier is found', () => {
    // 6 kHz of USB on a carrier found 250 Hz above the offset would reach
    // +6.25 kHz, and in a complex stream +6.2 kHz *is* -5.8 kHz: a tone at the
    // far edge would come out as a 5.95 kHz whistle. The filter has to be
    // trimmed to the room there actually is.
    const tone1k = (tSec) => 0.5 * Math.cos(2 * Math.PI * 1000 * tSec);
    const farEdge = (tSec) => phasor(0.2, 2 * Math.PI * -5800 * tSec);
    const plan = ecssPlan({ sideband: 'usb', widthHz: 6000 });
    const { out, log } = runEcss(plan, station({ carrierHz: 250, modulation: tone1k, plus: farEdge }), 3);
    assert.ok(LOCKED(log[log.length - 1]), 'did not lock');
    const tail = tailOf(out, 1.5);
    assert.ok(amplitudeAt(tail, 1000) > 0.07, 'the programme was lost');
    assert.ok(amplitudeAt(tail, 5950) < 2e-3,
        `the far edge wrapped into the audio at ${amplitudeAt(tail, 5950).toFixed(4)}`);

    // And 6 kHz is on offer, since it is the whole of one side of the stream.
    assert.ok(DEMOD_MODES.find((m) => m.id === 'ecss').widths.includes(6000), 'no 6 kHz preset');
});

// ── both sidebands, and the carrier's level ─────────────────────────────────
//
// Measured the way they were tuned: per-tone SNR (every programme tone's power
// over the noise floor between the tones, in half-second windows, averaged in
// dB) for the diversity gain, because it charges a fade exactly what it costs a
// listener and an echo nothing; and what is left once the programme's tones are
// taken out, for interference.

// A programme of steady tones on a grid, with room between them for a floor.
const GRID = [];
{
    let seed = 11;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (let i = 0; i < 24; i++) GRID.push([300 + i * 170 + (rnd() * 20 - 10), rnd() * 2 * Math.PI]);
}
const grid = (tSec) => {
    let v = 0;
    for (const [f, p] of GRID) v += 0.04 * Math.cos(2 * Math.PI * f * tSec + p);
    return v;
};

/** Per-tone SNR of an output, from `fromSec` on. */
function toneSnrDb(out, fromSec) {
    const W = 8192;
    const bin = RATE / W;
    const win = hannWindow(W);
    const isTone = (k) => GRID.some(([f]) => Math.abs(k * bin - f) < 12);
    let sum = 0;
    let count = 0;
    for (let at = Math.round(fromSec * RATE); at + W <= out.length; at += W / 2) {
        const re = new Float64Array(W);
        const im = new Float64Array(W);
        for (let i = 0; i < W; i++) re[i] = out[at + i] * win[i];
        fftInPlace(re, im);
        const P = (k) => re[k] * re[k] + im[k] * im[k];
        let floor = 0;
        let n = 0;
        for (let k = Math.round(300 / bin); k < Math.round(4300 / bin); k++) {
            if (!isTone(k)) { floor += P(k); n++; }
        }
        floor /= n;
        for (const [f] of GRID) {
            const k0 = Math.round(f / bin);
            let p = 0;
            for (let k = k0 - 3; k <= k0 + 3; k++) p += P(k);
            sum += 10 * Math.log10(p / (7 * floor) + 1e-12);
            count++;
        }
    }
    return sum / count;
}

/** The grid programme on a carrier, through an optional two-ray channel, in noise. */
function gridStation({ cnrDb, echo = null, seed = 3 }) {
    const A = 0.1;
    const sigma = Math.sqrt((A * A) / (2 * 10 ** (cnrDb / 10)));
    noiseSeed = seed;
    const s = (tSec) => phasor(A * (1 + grid(tSec)), 2 * Math.PI * 40 * tSec);
    return (tSec) => {
        let x = s(tSec);
        if (echo) {
            const y = s(tSec - echo.delay);
            const e = phasor(echo.gain, 2 * Math.PI * echo.doppler * tSec);
            x = { i: x.i + y.i * e.i - y.q * e.q, q: x.q + y.i * e.q + y.q * e.i };
        }
        return { i: x.i + sigma * gaussian(), q: x.q + sigma * gaussian() };
    };
}

t('Both sidebands gain about 3 dB over one, and more through fading', () => {
    const one = ecssPlan({ sideband: 'usb' });
    const two = ecssPlan({ sideband: 'both' });
    const flat = gridStation({ cnrDb: 20 });
    const a = toneSnrDb(runEcss(one, flat, 10).out, 4);
    const b = toneSnrDb(runEcss(two, gridStation({ cnrDb: 20 }), 10).out, 4);
    // Theory is 3 dB: the programme adds in amplitude, the noise in power.
    assert.ok(b - a > 2.5, `flat: one sideband ${a.toFixed(2)} dB, both ${b.toFixed(2)} dB`);

    const echo = { delay: 0.001, gain: 0.9, doppler: 0.3 };
    const c = toneSnrDb(runEcss(one, gridStation({ cnrDb: 20, echo }), 12).out, 4);
    const d = toneSnrDb(runEcss(two, gridStation({ cnrDb: 20, echo }), 12).out, 4);
    assert.ok(d - c > 3, `multipath: one sideband ${c.toFixed(2)} dB, both ${d.toFixed(2)} dB`);
});

/** Programme over interference, in dB, once the grid's tones are taken out. */
function programmeOverRest(out, fromSec) {
    const tail = Array.from(out.subarray(Math.round(fromSec * RATE)));
    let prog = 0;
    for (const [f] of GRID) prog += amplitudeAt(tail, f) ** 2 / 2;
    let total = 0;
    for (const v of tail) total += v * v;
    total /= tail.length;
    return 10 * Math.log10(prog / Math.max(total - prog, 1e-15));
}

t('Both takes interference off one side as completely as Auto does', () => {
    const A = 0.1;
    const carrierOnly = (tSec) => phasor(A * (1 + grid(tSec)), 0);
    const plus = (extra) => (tSec) => {
        const s = carrierOnly(tSec);
        const e = extra(tSec);
        return { i: s.i + e.i, q: s.q + e.q };
    };
    // A heterodyne as loud as the carrier, on the upper side; and a
    // neighbour's splatter, band-limited, across the top of it.
    let seed = 5;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const lines = [];
    for (let i = 0; i < 60; i++) lines.push([2000 + rnd() * 2500, rnd() * 2 * Math.PI]);
    const cases = {
        heterodyne: plus((tSec) => phasor(A, 2 * Math.PI * 1537 * tSec)),
        splatter: plus((tSec) => {
            let i = 0;
            let q = 0;
            for (const [f, p] of lines) {
                i += 0.01 * Math.cos(2 * Math.PI * f * tSec + p);
                q += 0.01 * Math.sin(2 * Math.PI * f * tSec + p);
            }
            return { i, q };
        }),
    };
    for (const [name, sig] of Object.entries(cases)) {
        const usb = programmeOverRest(runEcss(ecssPlan({ sideband: 'usb' }), sig, 10).out, 6);
        const both = programmeOverRest(runEcss(ecssPlan({ sideband: 'both' }), sig, 10).out, 6);
        if (name === 'heterodyne') {
            // A steady line on one side only is notched wherever it is heard —
            // a notch locked onto it, so as deep as Both's combiner: the upper
            // sideband alone, which it swamped, is as clear of it.
            assert.ok(usb > 60, `${name}: the notch left the upper sideband at ${usb.toFixed(1)} dB`);
        } else {
            assert.ok(usb < 0, `${name}: control — the upper sideband should be swamped (${usb.toFixed(1)} dB)`);
        }
        assert.ok(both > 60, `${name}: Both left the programme only ${both.toFixed(1)} dB above it`);
    }
});

t('the carrier sets the level: no pumping, and a quiet programme stays quiet', () => {
    // Speech-like: the programme gated on and off. An AGC that follows the
    // audio rides up in every gap and down on every burst; one that follows
    // the carrier does neither.
    const gated = (depth) => (tSec) => {
        const on = ((tSec * 1.3) % 1) < 0.6 ? 1 : 0.05;
        return phasor(0.1 * (1 + depth * grid(tSec) * on), 2 * Math.PI * 40 * tSec);
    };
    const plan = ecssPlan({ sideband: 'usb' });
    const clean = runEcss(plan, gated(3), 10).out;
    const levelled = runEcss(plan, gated(3), 10, { agc: true }).out;
    // How much of the levelled output is *not* a scaled copy of the clean one.
    let lc = 0;
    let cc = 0;
    for (let i = 4 * RATE; i < clean.length; i++) { lc += levelled[i] * clean[i]; cc += clean[i] * clean[i]; }
    const g = lc / cc;
    let err = 0;
    for (let i = 4 * RATE; i < clean.length; i++) err += (levelled[i] - g * clean[i]) ** 2;
    const fidelity = 10 * Math.log10((g * g * cc) / err);
    assert.ok(fidelity > 35, `the gain rode the programme: only ${fidelity.toFixed(1)} dB clean`);

    // And the level says how modulated the station is, as it should: a
    // quarter of the modulation is a quarter of the audio.
    const rms = (x) => Math.sqrt(x.slice(4 * RATE).reduce((a, v) => a + v * v, 0) / (x.length - 4 * RATE));
    const loud = rms(Array.from(runEcss(plan, gated(4), 8, { agc: true }).out));
    const quiet = rms(Array.from(runEcss(plan, gated(1), 8, { agc: true }).out));
    assert.ok(Math.abs(loud / quiet - 4) < 0.4, `level ratio ${(loud / quiet).toFixed(2)}, want 4`);
});

t('the level holds through a carrier fade', () => {
    // The carrier alone 20 dB down for 400 ms: the level must not be taken
    // from it while it is gone, or the programme would jump by 20 dB.
    const sig = station({
        carrierHz: 30, carrierGain: (tSec) => (tSec > 5 && tSec < 5.4 ? 0.1 : 1),
        modulation: (tSec) => 0.5 * Math.cos(2 * Math.PI * 1000 * tSec),
    });
    const { out } = runEcss(ecssPlan({ sideband: 'usb' }), sig, 7, { agc: true });
    const level = (a, b) => amplitudeAt(Array.from(out.subarray(Math.round(a * RATE), Math.round(b * RATE))), 1000);
    const before = level(4, 4.9);
    const during = level(5.1, 5.35);
    assert.ok(Math.abs(20 * Math.log10(during / before)) < 1,
        `the programme moved ${(20 * Math.log10(during / before)).toFixed(1)} dB through the fade`);
});

t('Both: blocking does not change the output, and no carrier is sideband at the offset', () => {
    const plan = ecssPlan({ sideband: 'both' });
    const sig = station({ carrierHz: 90, noise: 0.003 });
    noiseSeed = 1;
    const a = runEcss(plan, sig, 5, { block: 240 }).out;
    noiseSeed = 1;
    const b = runEcss(plan, sig, 5, { block: 97 }).out;
    let worst = 0;
    for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
    assert.ok(worst < 1e-4, `blocking changed the output by ${worst}`);

    const ssb = (tSec) => phasor(0.2, 2 * Math.PI * 400 * tSec);
    const { out, log } = runEcss(plan, ssb, 4);
    assert.ok(!log.some(LOCKED), 'a lone tone was taken for a carrier');
    assert.ok(amplitudeAt(tailOf(out, 1), 400) > 0.18, 'no carrier should mean upper sideband at the offset');
});

// ── SAM ─────────────────────────────────────────────────────────────────────

const samPlan = (over = {}) => planFor({ mode: 'sam', offsetHz: 0, widthHz: 6000, trackHz: 300, ...over });

t('SAM hears both sidebands at the true pitch, whatever the mistuning', () => {
    const tone1k = (tSec) => 0.5 * Math.cos(2 * Math.PI * 1000 * tSec);
    const { out, log } = runEcss(samPlan({ offsetHz: 1000 }), station({ carrierHz: 1137, modulation: tone1k }), 3);
    assert.ok(after(log, 1).every(LOCKED), 'SAM did not hold a lock');
    const tail = tailOf(out, 1.5);
    // Both sidebands in phase: 0.3 of carrier at 50% is 0.15, twice ECSS's.
    assert.ok(Math.abs(amplitudeAt(tail, 1000) - 0.15) < 0.005,
        `the tone came out at ${amplitudeAt(tail, 1000).toFixed(4)}, want 0.15`);
    assert.ok(amplitudeAt(tail, 1137) < 1e-3, 'the mistuning is still in the audio');
    assert.ok(amplitudeAt(tail, 137) < 1e-3, 'the carrier beat is in the audio');
});

t('without a lock SAM is envelope AM, and a lock arriving is not a jump', () => {
    // Out of the window: never locked, so it is AM's envelope throughout.
    const tone1k = (tSec) => 0.5 * Math.cos(2 * Math.PI * 1000 * tSec);
    const far = runEcss(samPlan(), station({ carrierHz: 450, modulation: tone1k }), 3);
    assert.ok(!far.log.some(LOCKED), 'locked to a carrier outside the window');
    assert.ok(Math.abs(amplitudeAt(tailOf(far.out, 1.5), 1000) - 0.15) < 0.005, 'the envelope lost the programme');

    // And locking part-way through changes nothing a listener would hear: the
    // envelope and the synchronous detector agree on a clean signal.
    const near = runEcss(samPlan(), station({ carrierHz: 40, modulation: tone1k }), 2);
    const lockAt = near.log.find(LOCKED).t;
    const level = (a, b) => amplitudeAt(Array.from(near.out.subarray(Math.round(a * RATE), Math.round(b * RATE))), 1000);
    const before = level(lockAt - 0.2, lockAt);
    const afterLock = level(lockAt + 0.1, lockAt + 0.3);
    assert.ok(Math.abs(20 * Math.log10(afterLock / before)) < 0.5,
        `the level moved ${(20 * Math.log10(afterLock / before)).toFixed(2)} dB at the lock`);
});

t('SAM keeps its phase through a long carrier fade on a drifting transmitter', () => {
    // SAM's output is the programme times the cosine of the phase error, so a
    // hold that only kept the frequency let a 0.1 Hz/s drift turn a 2.5 s fade
    // into 117 degrees: the programme inverted and 7 dB down. The sidebands
    // (a Costas detector) and the drift carry the phase now. Once with the
    // programme going on through the fade, and once with it silent, when only
    // the drift has anything to go on.
    const tone1k = (tSec) => 0.5 * Math.cos(2 * Math.PI * 1000 * tSec);
    for (const silent of [false, true]) {
        const inFade = (tSec) => tSec > 4 && tSec < 6.5;
        const sig = station({
            carrierHz: 60, driftHz: 0.1,
            carrierGain: (tSec) => (inFade(tSec) ? 0.03 : 1),
            modulation: (tSec) => (silent && inFade(tSec) ? 0 : tone1k(tSec)),
        });
        const { out, log } = runEcss(samPlan(), sig, 7.5);
        assert.ok(log.some((l) => l.state === 'hold'), 'the fade was not ridden as a hold');
        assert.ok(after(log, 1).every(LOCKED), 'the fade cost the lock');
        const level = (a, b) => amplitudeAt(Array.from(out.subarray(Math.round(a * RATE), Math.round(b * RATE))), 1000);
        const before = level(3, 3.9);
        // At the end of the fade if the programme was there, and just after
        // it if not — where a phase lost in the hold would show.
        const late = silent ? level(6.52, 6.8) : level(6, 6.45);
        const db = 20 * Math.log10(late / before);
        assert.ok(Math.abs(db) < 0.5, `${silent ? 'silent' : 'speaking'}: the programme moved ${db.toFixed(2)} dB`);
    }
});

// ── wide streams ────────────────────────────────────────────────────────────
//
// On a wide IQ preset each chain mixes its passband to zero, filters, and keeps
// one sample in D before the demodulator proper — see decimationFor. These hold
// it to the three things that could go wrong: the audio landing at the wrong
// pitch or level, something from elsewhere in the stream folding into it, and
// the carrier tracker losing its place.

/**
 * Run a stream at `rate` through one chain, a packet at a time, and collect what
 * came out — at the chain's own rate, which on a wide stream is not `rate`.
 */
function runWide(plan, gen, rate, secs, { block = rate / 50, planAt } = {}) {
    const chain = new DemodChain();
    chain.configure(plan, rate);
    const total = Math.round(secs * rate);
    const parts = [];
    const log = [];
    const I = new Float32Array(block);
    const Q = new Float32Array(block);
    for (let at = 0; at < total; at += block) {
        if (planAt) {
            const p = planAt(at / rate);
            if (p) chain.configure(p, rate);
        }
        const len = Math.min(block, total - at);
        for (let i = 0; i < len; i++) {
            const s = gen((at + i) / rate);
            I[i] = s.i;
            Q[i] = s.q;
        }
        const o = chain.process(I.subarray(0, len), Q.subarray(0, len), len, { agc: false, gain: 1 });
        if (o) parts.push(Float32Array.from(o.subarray(0, chain.outFrames)));
        const st = chain.ecssStatus;
        if (st) log.push({ t: at / rate, state: st.state, hz: st.carrierHz });
    }
    const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let k = 0;
    for (const p of parts) { out.set(p, k); k += p.length; }
    return { out, outRate: chain.rate, log, chain };
}

/** The steady part of a run: from `fromSec` on, at the rate it came out at. */
const steady = (r, fromSec) => Array.from(r.out.subarray(Math.round(fromSec * r.outRate)));

t('a wide stream is demodulated at a working rate of its own', () => {
    assert.strictEqual(decimationFor(12000), 1);
    assert.strictEqual(workingRate(12000), 12000);
    for (const rate of [48000, 96000, 192000, 384000]) {
        assert.strictEqual(workingRate(rate), WORK_RATE_MIN, `${rate}`);
        assert.strictEqual(rate % decimationFor(rate), 0, `${rate} does not divide`);
    }
});

t('on a wide stream a tone comes out at the same pitch and level as on plain IQ', () => {
    try {
        setIQSpan(192000);
        // USB at +2 kHz with a tone at +3 kHz is 1 kHz of audio, wherever in the
        // stream the pair sits.
        const plain = runWide(planFor({ mode: 'usb', offsetHz: 2000, widthHz: 2700 }), tone(3000, 0.5), 12000, 1);
        const ref = amplitudeAt(steady(plain, 0.4), 1000, plain.outRate);
        assert.ok(ref > 0.2, `no tone on plain IQ: ${ref}`);
        for (const [rate, at] of [[48000, 2000], [192000, 2000], [192000, 40000], [192000, -60000]]) {
            const r = runWide(planFor({ mode: 'usb', offsetHz: at, widthHz: 2700 }), tone(at + 1000, 0.5), rate, 1);
            assert.strictEqual(r.outRate, workingRate(rate));
            const a = amplitudeAt(steady(r, 0.4), 1000, r.outRate);
            const db = 20 * Math.log10(a / ref);
            assert.ok(Math.abs(db) < 0.5, `${rate} Hz at ${at}: the tone moved ${db.toFixed(2)} dB`);
            // And it is a tone at 1 kHz, not near it.
            const off = amplitudeAt(steady(r, 0.4), 1100, r.outRate);
            assert.ok(off < a / 30, `${rate} Hz at ${at}: not at 1 kHz`);
        }
    } finally {
        fresh();
    }
});

t('nothing elsewhere in a wide stream folds into the passband', () => {
    // USB at the dial on IQ 192: the working rate is 24 kHz, so a signal 24 kHz
    // above the passband would land exactly on it if the front filter let it
    // through. It sits at 1 kHz of audio, where the wanted tone does.
    try {
        setIQSpan(192000);
        const plan = planFor({ mode: 'usb', offsetHz: 0, widthHz: 2700 });
        const wanted = amplitudeAt(steady(runWide(plan, tone(1000, 0.5), 192000, 1), 0.4), 1000, WORK_RATE_MIN);
        for (const f of [1000 + WORK_RATE_MIN, 1000 - WORK_RATE_MIN, 1000 + 2 * WORK_RATE_MIN]) {
            const leak = amplitudeAt(steady(runWide(plan, tone(f, 0.5), 192000, 1), 0.4), 1000, WORK_RATE_MIN);
            const db = 20 * Math.log10(leak / wanted);
            assert.ok(db < -60, `a signal at ${f} Hz came through at ${db.toFixed(1)} dB`);
        }
    } finally {
        fresh();
    }
});

t('SAM locks on a wide stream, and keeps the lock as the offset moves', () => {
    // A station 30 kHz up an IQ 192 stream, its carrier 70 Hz off the offset.
    // Moving the offset 200 Hz has to carry the loop with it, as it does at
    // 12 kHz — the front end shifts the stream, and the tracker has to know.
    try {
        setIQSpan(192000);
        const base = station({ carrierHz: 70 });
        const sig = (t) => {
            const s = base(t);
            const p = 2 * Math.PI * 30000 * t;
            const c = Math.cos(p);
            const n = Math.sin(p);
            return { i: s.i * c - s.q * n, q: s.i * n + s.q * c };
        };
        const r = runWide(samPlan({ offsetHz: 30000 }), sig, 192000, 4, {
            planAt: (t) => (t >= 2.5 ? samPlan({ offsetHz: 30200 }) : null),
        });
        const before = r.log.filter((l) => l.t > 1.5 && l.t < 2.5);
        assert.ok(before.length && before.every(LOCKED), 'SAM did not lock on IQ 192');
        assert.ok(before.every((l) => Math.abs(l.hz - 70) < 2), `carrier read as ${before[before.length - 1].hz}`);
        const later = r.log.filter((l) => l.t >= 2.5);
        assert.ok(later.every(LOCKED), 'moving the offset cost the lock');
        assert.ok(Math.abs(later[later.length - 1].hz - (-130)) < 2, `after the move the carrier read ${later[later.length - 1].hz}`);
    } finally {
        fresh();
    }
});

t('the AM family gets 8 and 10 kHz a side on a wide stream, and only there', () => {
    try {
        fresh();
        // Plain IQ: the limits as they always were.
        assert.deepStrictEqual(modeWidths('am'), [9000, 10000, 12000]);
        assert.strictEqual(modeMax('am'), 12000);
        assert.strictEqual(modeMax('ecss'), 6000);
        assert.strictEqual(clampWidth('sam', 20000), 12000);
        // IQ 48 and up: totals of 16 and 20 for AM and SAM, 8 and 10 a side for ECSS.
        setIQSpan(48000);
        assert.deepStrictEqual(modeWidths('am'), [9000, 10000, 12000, 16000, 20000]);
        assert.deepStrictEqual(modeWidths('sam').slice(-2), [16000, 20000]);
        assert.deepStrictEqual(modeWidths('ecss').slice(-2), [8000, 10000]);
        assert.strictEqual(clampWidth('ecss', 10000), 10000);
        // Nothing else moves.
        assert.strictEqual(modeMax('usb'), 6000);
        assert.strictEqual(modeMax('nfm'), 12000);
        // Back to plain IQ, a 20 kHz filter is brought in to what fits.
        updateVfo(0, { mode: 'am', widths: { am: 20000 } });
        assert.strictEqual(vfoWidth(vfo0()), 20000);
        setIQSpan(12000);
        assert.strictEqual(vfoWidth(vfo0()), 12000);
    } finally {
        fresh();
    }
});

t('the row shows the wide widths as buttons on a wide stream', () => {
    const buttons = () => {
        reset();
        const { tree, cleanups } = render(IQPanel, {}, context());
        for (const off of cleanups) off();
        return deep(tree).filter((n) => n.type === 'button').map((n) => words(n)).filter((w) => /^[\d.]+k$/.test(w));
    };
    // The width slider: the one whose range is the bandwidth's.
    const slider = () => {
        reset();
        const { tree, cleanups } = render(IQPanel, {}, context());
        for (const off of cleanups) off();
        const s = deep(tree).find((n) => n.type === 'input' && n.props.type === 'range' && n.props.step === 50
            && n.props.min >= 1000 && n.props.max >= 6000);
        return s && { min: s.props.min, max: s.props.max, value: s.props.value };
    };
    try {
        // In the audio each sideband carries, so all three read the same.
        const plain = ['4.5k', '5k', '6k'];
        for (const mode of ['am', 'sam', 'ecss']) {
            fresh({ mode });
            assert.deepStrictEqual(buttons(), plain, `${mode} on plain IQ`);
            const sl = slider();
            assert.deepStrictEqual([sl.min, sl.max, sl.value], [1000, 6000, 4500], `${mode} slider`);
            setIQSpan(48000);
            assert.deepStrictEqual(buttons(), [...plain, '8k', '10k'], `${mode} on IQ 48`);
            assert.strictEqual(slider().max, 10000, `${mode} slider on IQ 48`);
        }
        // And a press on AM's 4.5k is 9 kHz of filter across the carrier.
        fresh({ mode: 'am' });
        assert.strictEqual(vfoWidth(vfo0()), 9000);
        assert.deepStrictEqual(vfoPassband(vfo0()), { lo: -4500, hi: 4500 });
    } finally {
        fresh();
    }
});

t('a wide filter raises the working rate only as far as it needs', () => {
    // Up to plain IQ's widths every plan works at 24 kHz, as before.
    for (const plan of [
        planFor({ mode: 'am', widthHz: 12000 }),
        planFor({ mode: 'sam', widthHz: 12000, trackHz: 1000 }),
        planFor({ mode: 'ecss', widthHz: 6000, trackHz: 1000 }),
    ]) assert.strictEqual(workingRate(192000, plan), WORK_RATE_MIN, plan.kind);
    try {
        setIQSpan(192000);
        // 10 kHz a side needs more room than 24 kHz has, and gets it.
        for (const plan of [
            planFor({ mode: 'am', widthHz: 20000 }),
            planFor({ mode: 'sam', widthHz: 20000, trackHz: 1000 }),
            planFor({ mode: 'ecss', widthHz: 10000, trackHz: 1000 }),
        ]) {
            const work = workingRate(192000, plan);
            assert.ok(work >= 2 * reachOf(plan) + 8000, `${plan.kind}: ${work} Hz for a reach of ${reachOf(plan)}`);
            assert.ok(work < 48000, `${plan.kind}: ${work} Hz is more than it needs`);
            assert.strictEqual(192000 % decimationFor(192000, plan), 0);
        }
    } finally {
        fresh();
    }
});

t('20 kHz of AM on IQ 192 hears 9 kHz of audio that 12 kHz cannot', () => {
    try {
        setIQSpan(192000);
        // A carrier 30 kHz up the stream, modulated by a 9 kHz tone.
        const am = (t) => {
            const env = 0.4 * (1 + 0.5 * Math.cos(2 * Math.PI * 9000 * t));
            const p = 2 * Math.PI * 30000 * t;
            return { i: env * Math.cos(p), q: env * Math.sin(p) };
        };
        const level = (w) => {
            const r = runWide(planFor({ mode: 'am', offsetHz: 30000, widthHz: w }), am, 192000, 0.6);
            return amplitudeAt(steady(r, 0.3), 9000, r.outRate);
        };
        const wide = level(20000);
        const narrow = level(12000);
        // The modulation is 0.2 of full scale; 20 kHz carries it within a dB.
        assert.ok(Math.abs(20 * Math.log10(wide / 0.2)) < 1, `9 kHz at 20 kHz wide: ${wide}`);
        assert.ok(narrow < wide / 100, `12 kHz let 9 kHz through: ${narrow}`);
    } finally {
        fresh();
    }
});

t('SAM gains the same 3 dB as Both on a clean channel', () => {
    const one = toneSnrDb(runEcss(ecssPlan({ sideband: 'usb' }), gridStation({ cnrDb: 20 }), 10).out, 4);
    const sam = toneSnrDb(runEcss(samPlan({ widthHz: 9000 }), gridStation({ cnrDb: 20 }), 10).out, 4);
    assert.ok(sam - one > 2.5, `one sideband ${one.toFixed(2)} dB, SAM ${sam.toFixed(2)} dB`);
});

t('SAM and ECSS share the carrier: moving between them keeps the lock', () => {
    const sig = station({ carrierHz: 70 });
    const { chain } = runEcss(ecssPlan(), sig, 2);
    assert.ok(LOCKED(chain.ecssStatus), 'ECSS did not lock');
    chain.configure(samPlan(), RATE);
    const I = new Float32Array(240);
    const Q = new Float32Array(240);
    for (let i = 0; i < 240; i++) {
        const s = sig(2 + i / RATE);
        I[i] = s.i;
        Q[i] = s.q;
    }
    chain.process(I, Q, 240, { agc: false, gain: 1 });
    assert.ok(LOCKED(chain.ecssStatus), 'switching to SAM dropped the carrier');
    assert.ok(Math.abs(chain.ecssStatus.carrierHz - 70) < 1, 'switching to SAM moved the carrier');
    assert.strictEqual(chain.ecssStatus.side, null, 'SAM has no sideband to report');
});

t('the modes are in the order asked for, and the row can wrap', () => {
    assert.deepStrictEqual(DEMOD_MODES.map((m) => m.id), ['lsb', 'usb', 'cwl', 'cwu', 'am', 'sam', 'dsb', 'ecss', 'nfm']);
    fresh({ mode: 'sam' });
    reset();
    const { tree, cleanups } = render(IQPanel, {}, context());
    // The rendered row: a segmented group holding SAM, laid out to auto-fit —
    // which is what lets it wrap — rather than a fixed seven columns.
    const rows = deep(tree).filter((n) => cls(n).split(' ').includes('segmented')
        && words(n).includes('SAM') && words(n).includes('ECSS'));
    assert.strictEqual(rows.length, 1, 'expected one mode row');
    const cols = (rows[0].props.style || {}).gridTemplateColumns || '';
    assert.ok(cols.includes('auto-fit'), `the mode row does not wrap: ${cols}`);
    const text = deepWords(tree);
    assert.ok(text.includes('Carrier') && text.includes('Tracking range'), 'SAM shows the tracker');
    assert.ok(!text.includes('Sideband'), 'SAM has no sideband to choose');
    for (const off of cleanups) off();
    fresh();
});

t('ECSS settings: sideband, window and offset limits', () => {
    fresh({ mode: 'ecss' });
    assert.strictEqual(vfo0().sideband, 'both', 'Both sidebands is the default');
    assert.strictEqual(vfo0().trackHz, TRACK_DEFAULT);
    updateVfo(0, { sideband: 'nonsense', trackHz: 99999 });
    assert.strictEqual(vfo0().sideband, 'both');
    assert.strictEqual(vfo0().trackHz, TRACK_MAX);
    assert.strictEqual(clampTrack(1), TRACK_MIN);

    // Both and Auto need both sidebands inside the stream; a fixed one only
    // its own.
    for (const sb of ['both', 'auto']) {
        const lim = offsetLimits('ecss', 4500, sb);
        assert.deepStrictEqual([lim.min, lim.max], [-IQ_HALF_SPAN + 4500, IQ_HALF_SPAN - 4500], sb);
    }
    const usb = offsetLimits('ecss', 4500, 'usb');
    assert.deepStrictEqual([usb.min, usb.max], [-IQ_HALF_SPAN, IQ_HALF_SPAN - 4500]);
    assert.deepStrictEqual(passbandFor('ecss', 100, 4500, 'lsb'), { lo: -4400, hi: 100 });

    // Every mode has a width preset per its own table, ECSS included.
    const ecss = DEMOD_MODES.find((m) => m.id === 'ecss');
    assert.ok(ecss && ecss.widths.includes(ecss.fallback), 'ECSS needs a default width among its presets');
    fresh();
});

t('the ECSS report says what the tracker is doing', () => {
    const vfo = { offsetHz: 1000 };
    assert.strictEqual(ecssReport(null, vfo, 7_100_000).text, '—');
    const locked = ecssReport({ state: 'locked', locked: true, carrierHz: 37, side: 'lsb' }, vfo, 7_100_000);
    assert.strictEqual(locked.text, 'Locked');
    assert.strictEqual(locked.side, 'LSB');
    assert.strictEqual(locked.carrier, 7_101_037);
    const searching = ecssReport({ state: 'search', locked: false, carrierHz: null, side: 'usb' }, vfo, 7_100_000);
    assert.strictEqual(searching.text, 'Searching');
    assert.strictEqual(searching.carrier, null);
});

t('the carrier reading does not flicker on a half-hertz boundary', () => {
    // What was reported: a carrier near 881 999.5 Hz reading 881.999 and
    // 882.000 in turn. The measurement wobbling by a tenth either side of the
    // half must leave one figure on screen.
    let shown = null;
    const seen = new Set();
    for (let i = 0; i < 200; i++) {
        shown = holdReading(shown, 881_999.5 + 0.1 * Math.sin(i));
        seen.add(shown);
    }
    assert.strictEqual(seen.size, 1, `the reading flickered between ${[...seen].join(' and ')}`);
    // A real move still shows, and no carrier is no reading.
    assert.strictEqual(holdReading(882_000, 882_001.2), 882_001);
    assert.strictEqual(holdReading(882_000, null), null);

    // And the tracker's own figure is steady to well under the hysteresis
    // once locked, so the reading only moves when the carrier does.
    const { chain } = runEcss(ecssPlan(), station({ carrierHz: 137.5, noise: 0.003 }), 1);
    const readings = [];
    const I = new Float32Array(240);
    const Q = new Float32Array(240);
    const sig = station({ carrierHz: 137.5, noise: 0.003 });
    for (let at = RATE; at < 4 * RATE; at += 240) {
        for (let i = 0; i < 240; i++) {
            const s = sig((at + i) / RATE);
            I[i] = s.i;
            Q[i] = s.q;
        }
        chain.process(I, Q, 240, { agc: false, gain: 1 });
        if (at > 2 * RATE) readings.push(chain.ecssStatus.carrierHz);
    }
    const spread = Math.max(...readings) - Math.min(...readings);
    assert.ok(spread < 0.2, `the smoothed carrier wandered over ${spread.toFixed(3)} Hz`);
});

t('ECSS offers its sideband, and its window only outside minimal', () => {
    fresh({ mode: 'ecss' });
    reset();
    const full = render(IQPanel, {}, context());
    const text = deepWords(full.tree);
    for (const w of ['Sideband', 'Auto', 'Carrier', 'Tracking range']) {
        assert.ok(text.includes(w), `the ECSS row is missing "${w}"`);
    }
    for (const off of full.cleanups) off();

    reset();
    const min = render(IQPanel, { minimal: true }, context());
    // Minimal shuts the rows; open the one to look inside it.
    expandActiveVfo();
    reset();
    const again = render(IQPanel, { minimal: true }, context());
    const minText = deepWords(again.tree);
    assert.ok(minText.includes('Sideband'), 'the sideband is operated while listening');
    assert.ok(!minText.includes('Tracking range'), 'the window is set once and belongs out of minimal');
    for (const off of min.cleanups) off();
    for (const off of again.cleanups) off();

    fresh({ mode: 'usb' });
    reset();
    const usb = render(IQPanel, {}, context());
    assert.ok(!deepWords(usb.tree).includes('Tracking range'), 'only ECSS has a tracking window');
    for (const off of usb.cleanups) off();
    fresh();
});

// ── the squelch ─────────────────────────────────────────────────────────────
//
// The one part of the chain whose failure is silence, which is the failure an
// operator is least able to diagnose from the outside: a squelch that never
// opens and a demodulator that has stopped look exactly alike. So each of these
// asks the same question in two directions — it must let the signal through,
// and it must not let the noise through.

/** Run one demodulator with a threshold set, and report what it did. */
function withSquelch(plan, gen, squelchDb, { frames = 12000, skip = 3000 } = {}) {
    const chain = new DemodChain();
    chain.configure(plan, RATE);
    const I = new Float32Array(frames);
    const Q = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
        const s = gen(i / RATE);
        I[i] = s.i;
        Q[i] = s.q;
    }
    // AGC off, as everywhere else here: with it on, a gated output would be
    // wound back up to the target the moment it fell and the test would be
    // measuring the AGC.
    const out = chain.process(I, Q, frames, { agc: false, gain: 1, squelchDb });
    assert.ok(out, 'the chain produced nothing');
    let sum = 0;
    for (let i = skip; i < frames; i++) sum += out[i] * out[i];
    return { rms: Math.sqrt(sum / (frames - skip)), chain };
}

// Silence, which is what a squelch is set against.
const quiet = () => ({ i: 0, q: 0 });

t('the gate opens above the threshold and shuts below it', () => {
    const plan = planFor({ mode: 'usb', offsetHz: 0, widthHz: 2700 });

    // A tone at half full scale is -6 dBFS in the passband, so a threshold at
    // -20 is one it clears and a threshold at -3 is one it does not.
    const loud = withSquelch(plan, tone(1000, 0.5), -20);
    assert.ok(loud.chain.gateOpen, 'a signal 14 dB over the threshold left the gate shut');
    assert.ok(loud.rms > 0.3, `expected to hear the tone, got ${loud.rms.toFixed(4)}`);

    const under = withSquelch(plan, tone(1000, 0.5), -3);
    assert.ok(!under.chain.gateOpen, 'a signal 3 dB under the threshold opened the gate');
    // Not merely quieter — inaudible. The comparison is against the same
    // signal with no squelch, which is what the gate is subtracting.
    const open = withSquelch(plan, tone(1000, 0.5), SQUELCH_OFF);
    assert.ok(under.rms < open.rms / 1000,
        `the gate only attenuated by ${(open.rms / under.rms).toFixed(1)}x`);
});

t('the level it measures is the level in the passband', () => {
    const plan = planFor({ mode: 'usb', offsetHz: 0, widthHz: 2700 });
    for (const [amp, db] of [[1, 0], [0.5, -6.02], [0.05, -26.02]]) {
        const { chain } = withSquelch(plan, tone(1000, amp), SQUELCH_OFF);
        assert.ok(Math.abs(chain.sigDb - db) < 0.5,
            `amplitude ${amp} should read ${db} dBFS, read ${chain.sigDb.toFixed(2)}`);
    }
    // And a signal outside the filter is not in the passband, however loud.
    const { chain } = withSquelch(plan, tone(-2000, 1), SQUELCH_OFF);
    assert.ok(chain.sigDb < -60,
        `a rejected signal read ${chain.sigDb.toFixed(1)} dBFS in the passband`);
});

t('one threshold means the same thing in every mode', () => {
    // The reason the measurement is taken before the mode's own step. An AM
    // envelope of a steady carrier is a constant, and an FM discriminator is
    // loudest with no carrier at all — so a squelch reading either mode's
    // *output* would be backwards. Read in the passband, every mode agrees.
    // ECSS's passband is the sideband, with the carrier at the offset outside
    // its filter, so its in-band signal is a tone up in the (default) USB.
    const inBand = { usb: 1000, lsb: -1000, cwl: 0, cwu: 0, am: 0, sam: 0, dsb: 0, nfm: 0, ecss: 1000 };
    for (const m of DEMOD_MODES) {
        const plan = planFor({ mode: m.id, offsetHz: 0, widthHz: m.fallback, pitchHz: 700 });
        const heard = withSquelch(plan, tone(inBand[m.id], 0.5), -20);
        assert.ok(heard.chain.gateOpen, `${m.id}: a -6 dBFS signal did not open a -20 dB gate`);
        assert.ok(Math.abs(heard.chain.sigDb - -6.02) < 1,
            `${m.id}: read ${heard.chain.sigDb.toFixed(1)} dBFS for a -6 dBFS signal`);

        const silence = withSquelch(plan, quiet, -20);
        assert.ok(!silence.chain.gateOpen, `${m.id}: the gate stayed open on silence`);
        assert.ok(silence.rms < 1e-6, `${m.id}: silence came out at ${silence.rms}`);
    }
});

/**
 * A chain to feed by hand, a block at a time.
 *
 * The timing tests are about what happens *between* blocks — a gap in the
 * signal, and the state the gate is left in — so they cannot use the
 * single-shot helper above.
 */
function running(squelchDb, plan = planFor({ mode: 'usb', offsetHz: 0, widthHz: 2700 })) {
    const chain = new DemodChain();
    chain.configure(plan, RATE);
    const feed = (gen, ms) => {
        const frames = Math.round((RATE * ms) / 1000);
        const I = new Float32Array(frames);
        const Q = new Float32Array(frames);
        for (let i = 0; i < frames; i++) {
            const s = gen(i / RATE);
            I[i] = s.i;
            Q[i] = s.q;
        }
        // Copied: the chain reuses its output array between calls.
        return Float32Array.from(chain.process(I, Q, frames, { agc: false, gain: 1, squelchDb }));
    };
    return { chain, feed };
}

const rmsOf = (a, from = 0, to = a.length) => {
    let sum = 0;
    for (let i = from; i < to; i++) sum += a[i] * a[i];
    return Math.sqrt(sum / (to - from));
};

t('the gate hangs on for half a second after the signal goes', () => {
    // Both halves matter and they pull opposite ways: without the hang a CW
    // signal is chopped into its own elements, and with too much of it the tail
    // is the thing you hear. Half a second, so a gap between words must not
    // shut it and a station that has stopped must.
    const { chain, feed } = running(-20);

    feed(tone(1000, 0.5), 500);
    assert.ok(chain.gateOpen, 'half a second of signal left the gate shut');
    feed(quiet, 300);
    assert.ok(chain.gateOpen, 'a 300 ms gap shut the gate — the hang is too short');
    feed(quiet, 800);
    assert.ok(!chain.gateOpen, 'the gate never shut after the signal stopped');
});

t('the gate opens the instant the signal arrives', () => {
    // The other side of the hang, and the one with no tolerance in it: what a
    // late gate is late for is the start of a transmission. Half a second is a
    // reasonable thing to be wrong about on the way down and an unreasonable
    // one on the way up.
    // Two things have to be held apart here. A filter whose delay line is full
    // of silence takes a dozen milliseconds to fill whatever the squelch is
    // doing, and that lag belongs to the filter. So the gate is shut on a
    // signal that is *present but under the threshold* — the filter is then
    // already full — and what is timed is the step up over it. The same chain
    // with no squelch on it is fed exactly the same samples, and the ratio
    // between the two is the gate and nothing else.
    const weak = tone(1000, 0.002);
    const loud = tone(1000, 0.5);
    const gated = running(-20);
    const ungated = running(SQUELCH_OFF);
    gated.feed(weak, 1500);
    ungated.feed(weak, 1500);
    assert.ok(!gated.chain.gateOpen, 'a signal 40 dB under the threshold left the gate open');

    const on = gated.feed(loud, 30);
    const free = ungated.feed(loud, 30);
    assert.ok(gated.chain.gateOpen, 'a signal 14 dB over the threshold did not open the gate');

    // How late the gate is, in milliseconds, and against the right reference:
    // the ungated chain does not produce the signal at the instant it arrives
    // either — the filter has a group delay of its own — so the question is how
    // far behind *that* the gate is, and not how far behind the sample where
    // the amplitude changed.
    const half = rmsOf(free, Math.round(RATE * 0.02)) / 2;
    const ms = Math.round(RATE / 1000);
    const arrives = (a) => {
        for (let i = 0; i + ms <= a.length; i += ms) if (rmsOf(a, i, i + ms) > half) return i / ms;
        return Infinity;
    };
    const late = arrives(on) - arrives(free);
    assert.ok(late <= 2, `the gate opened ${late} ms behind the audio it is gating`);

    const from = Math.round(RATE * 0.015);
    const held = rmsOf(on, from) / rmsOf(free, from);
    assert.ok(held > 0.99,
        `15 ms in, the gate was still holding back ${((1 - held) * 100).toFixed(1)}%`);
});

t('a threshold a signal is sitting on does not chatter', () => {
    // The hysteresis. A level wandering either side of the threshold must not
    // take the gate with it, or the audio arrives in fragments — which is worse
    // than no squelch, because it is unlistenable rather than merely noisy.
    const { chain, feed } = running(-20);
    const at = (amp, ms) => {
        feed(tone(1000, amp), ms);
        return chain.gateOpen;
    };

    // Open it, then drop the signal to a decibel under the threshold: inside
    // the hysteresis, so it stays open.
    assert.ok(at(0.5, 500), 'a loud signal left the gate shut');
    assert.ok(at(10 ** (-21 / 20), 500), 'a decibel under the threshold shut the gate');
    // Well under it, and it shuts — once the hang has run out, which is the
    // half second the test above is about.
    assert.ok(!at(10 ** (-40 / 20), 800), 'the gate stayed open 20 dB under the threshold');
});

t('the threshold draws below the trace by the filter\'s bandwidth', () => {
    // The correction that makes the red line on the picture mean something. The
    // detector hears the whole passband; a bin of the picture hears about
    // 17 Hz of it, so the line has to come down by the ratio or an operator
    // placing it just clear of the noise would get a squelch that never shut.
    const line = squelchLineDb(-50, 2700, 12000, 1024);
    assert.ok(Math.abs(line - (-50 - 10 * Math.log10(2700 / ((12000 / 1024) * 1.5)))) < 1e-9,
        `2.7 kHz at -50 dB drew at ${line.toFixed(2)}`);
    assert.ok(line < -50, 'the line must sit below the threshold, never above it');

    // A wider filter collects more noise for the same threshold, so its line is
    // lower — which is the whole reason this is per demodulator.
    assert.ok(squelchLineDb(-50, 6000, 12000) < squelchLineDb(-50, 500, 12000),
        'a wider filter should draw a lower line');
    // And a filter narrower than a bin cannot draw above the threshold.
    assert.ok(squelchLineDb(-50, 1, 12000) <= -50, 'a sub-bin filter drew above its threshold');
});

t('the squelch is off by default, and is remembered per demodulator', () => {
    fresh();
    assert.strictEqual(vfo0().squelchDb, SQUELCH_OFF,
        'a demodulator must arrive with its squelch out of the way');
    addVfo();
    updateVfo(1, { squelchDb: -42 });
    assert.strictEqual(demodSettings().vfos[0].squelchDb, SQUELCH_OFF,
        'setting one demodulator\'s squelch changed another\'s');
    assert.strictEqual(demodSettings().vfos[1].squelchDb, -42);

    // Off the end in either direction, and not a number at all: a stored
    // setting is whatever was in storage last time, including a older build's.
    for (const [stored, want] of [[-999, SQUELCH_OFF], [50, SQUELCH_MAX], ['loud', SQUELCH_OFF]]) {
        updateVfo(0, { squelchDb: stored });
        assert.strictEqual(vfo0().squelchDb, want, `${stored} was read as ${vfo0().squelchDb}`);
    }
});

// ── the passband arithmetic the controls are built on ───────────────────────

t('the passband hangs off the offset the way each mode says', () => {
    assert.deepStrictEqual(passbandFor('usb', 1000, 2700), { lo: 1000, hi: 3700 });
    assert.deepStrictEqual(passbandFor('lsb', 1000, 2700), { lo: -1700, hi: 1000 });
    assert.deepStrictEqual(passbandFor('am', 1000, 6000), { lo: -2000, hi: 4000 });
    assert.deepStrictEqual(passbandFor('cwu', -500, 500), { lo: -750, hi: -250 });
});

t('the offset cannot push the passband off the end of the stream', () => {
    // The claim the panel makes is that the filter is always inside the 12 kHz,
    // so this is checked by construction over every mode and every preset width
    // rather than at a few chosen points.
    for (const m of DEMOD_MODES) {
        for (const w of m.widths) {
            const { min, max } = offsetLimits(m.id, w);
            for (const off of [min, max, (min + max) / 2]) {
                const band = passbandFor(m.id, off, w);
                assert.ok(band.lo >= -IQ_HALF_SPAN - 1e-6 && band.hi <= IQ_HALF_SPAN + 1e-6,
                    `${m.id} at ${w} Hz, offset ${off}: passband ${band.lo}..${band.hi}`);
            }
            // And a request from outside is brought back rather than honoured.
            assert.strictEqual(clampOffset(m.id, 99999, w), Math.round(max));
            assert.strictEqual(clampOffset(m.id, -99999, w), Math.round(min));
        }
    }
});

t('a width too wide for the span leaves the offset with nowhere to go', () => {
    // 12 kHz of NFM fills the stream exactly: there is one place it can sit.
    const { min, max } = offsetLimits('nfm', 12000);
    assert.strictEqual(min, 0);
    assert.strictEqual(max, 0);
});

// The widest any demodulator's filter may be, whatever the stream: the 12 kHz
// of plain IQ, which is already more than any listening mode needs.
const IQ_SPAN_CAP = 12000;

t('the reach follows the stream rate, and a narrower stream pulls offsets back in', () => {
    fresh({ mode: 'usb', widths: { usb: 2700 } });
    assert.strictEqual(iqHalfSpan(), IQ_HALF_SPAN);
    // A 48 kHz stream reaches ±24 kHz, so a demodulator can go out to +20.
    assert.strictEqual(setIQSpan(48000), true);
    assert.strictEqual(iqHalfSpan(), 24000);
    assert.deepStrictEqual(offsetLimits('usb', 2700), { min: -24000, max: 24000 - 2700 });
    updateVfo(0, { offsetHz: 20000 });
    assert.strictEqual(vfo0().offsetHz, 20000);
    // The same rate again is not a change, and republishes nothing.
    assert.strictEqual(setIQSpan(48000), false);
    // Back to plain IQ: the offset it can no longer reach comes in to the edge.
    assert.strictEqual(setIQSpan(12000), true);
    assert.strictEqual(vfo0().offsetHz, IQ_HALF_SPAN - 2700);
    // Only the reach widens: the filter widths keep their listening-sized caps,
    // so a 48 kHz stream does not offer a 48 kHz USB filter.
    for (const m of DEMOD_MODES) {
        assert.strictEqual(clampWidth(m.id, 1e6), m.max, m.id);
        assert.ok(m.max <= IQ_SPAN_CAP, m.id);
    }
    // And forgetting the settings forgets the span with them.
    setIQSpan(96000);
    resetDemodSettings();
    assert.strictEqual(iqHalfSpan(), IQ_HALF_SPAN);
});

t('on IQ 192 each voice is handed 20 ms buffers, not one per packet', () => {
    // 550 packets a second of 1.8 ms, decimated to 44 samples each: a source
    // node per one of those, per voice, was what stopped the audio after half
    // a minute. Two AM voices, a second of stream.
    fresh({ mode: 'am', widths: { am: 6000 } });
    addVfo();
    setIQSpan(192000);
    const started = [];
    const ctx = {
        state: 'running', currentTime: 0, destination: {},
        createGain: () => ({ gain: { value: 1, setTargetAtTime() {} }, connect() {}, disconnect() {} }),
        createStereoPanner: () => ({ pan: { setTargetAtTime() {} }, connect() {}, disconnect() {} }),
        createBuffer: (ch, n, rate) => ({ length: n, sampleRate: rate, duration: n / rate, copyToChannel() {} }),
        createBufferSource: () => {
            const n = { connect() {}, start() { started.push(n.buffer); } };
            return n;
        },
    };
    let tap = null;
    const player = { ctx, ducked: false, setDucked(v) { this.ducked = v; }, onAudio(fn) { tap = fn; return () => { tap = null; }; } };
    const { IQDemod } = require('./.build/iqdemod.cjs');
    const engine = new IQDemod(player);
    try {
        engine.setQuadrature(true);
        engine.start();
        const n = 349;
        const I = new Float32Array(n).map((_, i) => Math.cos(i));
        const Q = new Float32Array(n).map((_, i) => Math.sin(i));
        for (let k = 0; k < 550; k++) {
            tap([I, Q], n, 192000);
            ctx.currentTime += n / 192000;
        }
        assert.ok(started.length > 80 && started.length <= 104, `${started.length} buffers for two voices over one second`);
        assert.ok(started.every((b) => b.duration >= 0.02 && b.sampleRate === WORK_RATE_MIN), 'a short buffer, or one at the stream rate');
    } finally {
        engine.destroy();
        fresh();
    }
});

t('a demodulator’s output device is saved, and anything odd is read as the receiver’s', () => {
    fresh();
    assert.strictEqual(vfo0().sinkId, '', 'a new demodulator follows the receiver');
    updateVfo(0, { sinkId: 'headset-1' });
    saveDemodSettings({});                // through sanitise again, as a load is
    assert.strictEqual(vfo0().sinkId, 'headset-1');
    saveDemodSettings({ vfos: [{ mode: 'usb', sinkId: 42 }] });
    assert.strictEqual(vfo0().sinkId, '', 'a number is not a device');
    fresh();
});

// Promises that settle on the spot, so a synchronous test can see what a device
// accepting or refusing leads to without waiting on the microtask queue.
const settled = (v) => ({
    then(ok) { try { return settled(ok ? ok(v) : v); } catch (e) { return refused(e); } },
    catch() { return this; },
});
const refused = (e) => ({
    then(ok, bad) { return bad ? settled(bad(e)) : this; },
    catch(bad) { return settled(bad(e)); },
});

t('each demodulator plays to its own device, panned, or to the receiver’s output', () => {
    // Two voices: the first follows the receiver, the second has a device of
    // its own. Pan is set on both, because one device can still carry two
    // demodulators, one per ear.
    fresh({ mode: 'am', widths: { am: 6000 }, pan: 'left' });
    addVfo();
    updateVfo(1, { sinkId: 'headset-1', pan: 'right' });

    const node = (kind, extra = {}) => ({
        kind, out: new Set(), connect(to) { this.out.add(to); return to; }, disconnect() { this.out.clear(); }, ...extra,
    });
    const gainNode = () => node('gain', { gain: { value: 1, setTargetAtTime(v) { this.value = v; } } });
    const ctx = {
        state: 'running', currentTime: 0, destination: node('destination'),
        createGain: gainNode,
        createStereoPanner: () => node('panner', { pan: { value: 0, setTargetAtTime(v) { this.value = v; } } }),
        createMediaStreamDestination: () => node('stream', { stream: { id: 's' } }),
        createBuffer: (ch, n, rate) => ({ duration: n / rate, copyToChannel() {} }),
        createBufferSource: () => node('source', { start() {} }),
    };
    const bus = node('bus', { context: ctx });
    const elements = [];
    let refuse = null;
    const doc = globalThis.document;
    globalThis.document = {
        ...doc,
        body: { appendChild(el) { el.parentNode = this; }, removeChild(el) { el.parentNode = null; } },
        createElement: (tag) => {
            const el = {
                tag, style: {}, parentNode: null, srcObject: null, sinkId: null, playing: false,
                setAttribute() {},
                setSinkId(id) { return refuse ? refused(new Error(refuse)) : settled((el.sinkId = id)); },
                play() { el.playing = true; return settled(); },
                pause() { el.playing = false; },
            };
            elements.push(el);
            return el;
        },
    };
    let tap = null;
    const player = {
        ctx, outputBus: bus, ducked: false, setDucked(v) { this.ducked = v; },
        onAudio(fn) { tap = fn; return () => { tap = null; }; },
    };
    const { IQDemod } = require('./.build/iqdemod.cjs');
    const engine = new IQDemod(player);
    const packet = () => tap([new Float32Array(240), new Float32Array(240)], 240, 12000);
    try {
        engine.setQuadrature(true);
        engine.start();
        packet();
        const [a, b] = engine.voices;
        // Pan ahead of the output, on both.
        assert.ok(a.panner && a.gain.out.has(a.panner) && b.gain.out.has(b.panner), 'mute → pan');
        // The first into the receiver's master, and that into the receiver's
        // own output bus — not the context's default destination.
        const master = [...a.panner.out][0];
        assert.ok(master && master.out.has(bus), 'the receiver’s master is not on its output bus');
        // The second into an output of its own: a gain, a stream, an element on
        // the device.
        const own = [...b.panner.out][0];
        assert.ok(own && own !== master, 'the second demodulator shares the receiver’s output');
        const stream = [...own.out][0];
        assert.strictEqual(stream.kind, 'stream');
        assert.strictEqual(elements.length, 1);
        assert.strictEqual(elements[0].srcObject, stream.stream);
        assert.strictEqual(elements[0].sinkId, 'headset-1');
        assert.ok(elements[0].playing, 'the element was never played');
        assert.strictEqual(engine.sinkErrorOf(1), null);

        // Volume and mute reach both outputs.
        engine.setOutput(0.5, false);
        assert.strictEqual(master.gain.value, 0.5);
        assert.strictEqual(own.gain.value, 0.5);
        engine.setOutput(0.5, true);
        assert.strictEqual(own.gain.value, 0, 'mute missed the device of its own');

        // Back to the receiver's output: the element is given back.
        updateVfo(1, { sinkId: '' });
        packet();
        assert.ok(b.panner.out.has(master), 'not back on the receiver’s output');
        assert.strictEqual(elements[0].parentNode, null, 'the element was left in the page');

        // A device that refuses: back on the receiver's output, and said so.
        refuse = 'NotFoundError';
        updateVfo(1, { sinkId: 'gone-2' });
        packet();
        const fallen = [...b.panner.out][0];
        assert.ok(fallen.out.has(master), 'a refused device left the demodulator silent');
        assert.ok(/NotFoundError/.test(engine.sinkErrorOf(1) || ''), `error: ${engine.sinkErrorOf(1)}`);
    } finally {
        engine.destroy();
        globalThis.document = doc;
        fresh();
    }
});

t('the engine takes its reach from the rate the packets arrive at', () => {
    fresh();
    const gain = () => ({ gain: { value: 1, setTargetAtTime() {} }, connect() {}, disconnect() {} });
    const ctx = {
        state: 'running', currentTime: 0, destination: {},
        createGain: gain,
        createStereoPanner: () => ({ pan: { setTargetAtTime() {} }, connect() {}, disconnect() {} }),
        createBuffer: (ch, n, rate) => ({ duration: n / rate, copyToChannel() {} }),
        createBufferSource: () => ({ connect() {}, start() {} }),
    };
    let tap = null;
    const player = { ctx, ducked: false, setDucked(v) { this.ducked = v; }, onAudio(fn) { tap = fn; return () => { tap = null; }; } };
    const { IQDemod } = require('./.build/iqdemod.cjs');
    const engine = new IQDemod(player);
    engine.setQuadrature(true);
    engine.start();
    const n = 960;
    tap([new Float32Array(n), new Float32Array(n)], n, 48000);
    assert.strictEqual(iqHalfSpan(), 24000);
    engine.destroy();
    resetDemodSettings();
});

t('USB and LSB start 50 Hz off the carrier by default, and the cut moves the filter', () => {
    fresh({ mode: 'usb', offsetHz: 1000, widths: { usb: 2700 } });
    assert.strictEqual(vfo0().lowCutHz, LOW_CUT_DEFAULT);
    assert.strictEqual(LOW_CUT_DEFAULT, 50);
    assert.deepStrictEqual(vfoPassband(vfo0()), { lo: 1050, hi: 3700 });
    // The filter sits between the cut and the width, and the audio is shifted
    // by the same midpoint, so the carrier still lands on 0 Hz.
    let plan = planForVfo(vfo0());
    assert.strictEqual(plan.cutoffHz, (2700 - 50) / 2);
    assert.strictEqual(plan.centreHz, 1000 + (2700 + 50) / 2);
    assert.strictEqual(plan.shiftHz, (2700 + 50) / 2);
    // LSB, mirrored.
    updateVfo(0, { mode: 'lsb', widths: { lsb: 2400 }, lowCutHz: 300 });
    assert.deepStrictEqual(vfoPassband(vfo0()), { lo: 1000 - 2400, hi: 1000 - 300 });
    plan = planForVfo(vfo0());
    assert.strictEqual(plan.centreHz, 1000 - (2400 + 300) / 2);
    assert.strictEqual(plan.shiftHz, -(2400 + 300) / 2);
    // Never closer to the top than SSB_MIN_SPAN, never past LOW_CUT_MAX.
    assert.strictEqual(clampLowCut(900, 800), 800 - SSB_MIN_SPAN);
    assert.strictEqual(clampLowCut(5000, 6000), LOW_CUT_MAX);
    assert.strictEqual(clampLowCut(-20, 2700), 0);
    // Other modes have no cut: CW's filter still straddles its note.
    assert.deepStrictEqual(passbandFor('cwu', 0, 500, 'both', 300), { lo: -250, hi: 250 });
    // A stored cut is read back, and nonsense is the default.
    saveDemodSettings({ vfos: [{ mode: 'usb', lowCutHz: 200 }] });
    assert.strictEqual(vfo0().lowCutHz, 200);
    saveDemodSettings({ vfos: [{ mode: 'usb', lowCutHz: 'x' }] });
    assert.strictEqual(vfo0().lowCutHz, LOW_CUT_DEFAULT);
    fresh();
});

t('a press on the double-ended slider is the slider’s, not the browser’s', () => {
    // Left to the browser, a mouse press also starts its own gesture —
    // selecting text, or dragging a selection off as a ghost image — and the
    // thumb stays where it was. The press has to be claimed.
    const changes = [];
    reset();
    const { tree } = render(RangeSlider, {
        low: 50, high: 2700, min: 0, max: 6000, step: 10, gap: 100, onChange: (v) => changes.push(v),
    }, {});
    tree.props.ref.current = { getBoundingClientRect: () => ({ left: 0, width: 600 }) };
    let claimed = false;
    tree.props.onPointerDown({
        clientX: 30, pointerId: 1, pointerType: 'mouse',
        preventDefault() { claimed = true; },
        currentTarget: { setPointerCapture() {} },
    });
    assert.ok(claimed, 'the browser was left to start its own drag');
    // And the press still did its job: the nearer thumb, the low one, moved.
    assert.deepStrictEqual(changes, [{ low: 300, high: 2700 }]);
    // The stylesheet agrees there is nothing in it to select or pick up.
    const css = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'styles.css'), 'utf8');
    const rule = (css.match(/\n\.range\s*\{([^}]*)\}/) || [])[1] || '';
    assert.ok(/user-select:\s*none/.test(rule) && /-webkit-user-drag:\s*none/.test(rule), `.range: ${rule}`);
});

t('the low cut takes out what is under it, and leaves the rest of the voice', () => {
    // USB at the dial, 2.7 kHz wide. A tone 150 Hz up is under a 300 Hz cut,
    // one 1 kHz up is well inside it.
    const level = (lowCutHz, hz) => amplitudeAt(
        demodulate(planFor({ mode: 'usb', offsetHz: 0, widthHz: 2700, lowCutHz }), tone(hz, 0.5)), hz,
    );
    assert.ok(level(300, 150) < level(300, 1000) / 30, 'a 300 Hz cut let 150 Hz through');
    assert.ok(Math.abs(20 * Math.log10(level(300, 1000) / level(50, 1000))) < 0.5, 'the cut moved the voice');
    assert.ok(level(50, 150) > level(300, 150) * 10, 'a 50 Hz cut took 150 Hz out as well');
});

t('USB and LSB get a double-ended bandwidth slider; the other modes keep one thumb', () => {
    const sliders = () => {
        reset();
        const { tree, cleanups } = render(IQPanel, {}, context());
        for (const off of cleanups) off();
        return { range: findComponent(tree, 'RangeSlider') };
    };
    try {
        for (const mode of ['usb', 'lsb']) {
            fresh({ mode, widths: { [mode]: 2700 } });
            const { range } = sliders();
            assert.ok(range, `${mode} has no double-ended slider`);
            assert.deepStrictEqual([range.props.low, range.props.high, range.props.min], [50, 2700, 0], mode);
            assert.strictEqual(range.props.gap, SSB_MIN_SPAN);
            // Dragging the low thumb sets the cut and leaves the width alone.
            range.props.onChange({ low: 300, high: 2700 });
            assert.strictEqual(vfo0().lowCutHz, 300);
            assert.strictEqual(vfoWidth(vfo0()), 2700);
            // The top edge cannot go under the mode's narrowest filter.
            range.props.onChange({ low: 50, high: 150 });
            assert.strictEqual(vfoWidth(vfo0()), DEMOD_MODES.find((m) => m.id === mode).min);
        }
        for (const mode of ['am', 'cwu', 'ecss', 'nfm']) {
            fresh({ mode });
            assert.ok(!sliders().range, `${mode} grew a double-ended slider`);
        }
    } finally {
        fresh();
    }
});

t('each mode keeps its own width', () => {
    fresh();
    updateVfo(0, { mode: 'usb', widths: { usb: 2400 } });
    updateVfo(0, { mode: 'cwu', widths: { cwu: 250 } });
    // Going back to USB must not find CW's 250 Hz filter — a single shared
    // figure would be wrong on one side of every mode change.
    updateVfo(0, { mode: 'usb' });
    assert.strictEqual(vfoWidth(vfo0()), 2400);
    assert.strictEqual(vfo0().widths.cwu, 250);
    updateVfo(0, { mode: 'cwu' });
    assert.strictEqual(vfoWidth(vfo0()), 250);
});

t('a stored width the mode will not take is brought into range', () => {
    // CW tops out well below a voice filter, so a settings file written by hand
    // or by an older build cannot ask for one.
    assert.strictEqual(clampWidth('cwu', 6000), 2000);
    assert.strictEqual(clampWidth('usb', 10), 300);
    assert.strictEqual(clampWidth('usb', 'nonsense'), 2700);
});

// ── the mini spectrum ───────────────────────────────────────────────────────

t('the transform puts a tone in the bin it belongs to', () => {
    const n = 64;
    const re = new Float32Array(n);
    const im = new Float32Array(n);
    // A complex exponential at exactly bin 7 — the one input whose transform is
    // a single non-zero output, so anything wrong with the butterflies shows.
    for (let i = 0; i < n; i++) {
        const th = (2 * Math.PI * 7 * i) / n;
        re[i] = Math.cos(th);
        im[i] = Math.sin(th);
    }
    fftInPlace(re, im);
    for (let k = 0; k < n; k++) {
        const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
        if (k === 7) assert.ok(Math.abs(mag - n) < 1e-3, `bin 7 read ${mag}, want ${n}`);
        else assert.ok(mag < 1e-3, `bin ${k} should be empty, read ${mag}`);
    }
    // And a negative frequency lands in the top half, which is the fact the
    // display order below exists to undo.
    const re2 = new Float32Array(n);
    const im2 = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const th = (-2 * Math.PI * 7 * i) / n;
        re2[i] = Math.cos(th);
        im2[i] = Math.sin(th);
    }
    fftInPlace(re2, im2);
    const mag = (k) => Math.sqrt(re2[k] * re2[k] + im2[k] * im2[k]);
    assert.ok(Math.abs(mag(n - 7) - n) < 1e-3, `-7 should land in bin ${n - 7}`);
    assert.ok(mag(7) < 1e-3, 'a negative frequency must not appear in the positive half');
});

t('fftInPlace refuses a length it cannot transform', () => {
    assert.throws(() => fftInPlace(new Float32Array(6), new Float32Array(6)), /power-of-two/);
});

t('the window is a Hann window', () => {
    const w = hannWindow(9);
    assert.ok(Math.abs(w[0]) < 1e-6, 'it should start at zero');
    assert.ok(Math.abs(w[8]) < 1e-6, 'and end there');
    assert.ok(Math.abs(w[4] - 1) < 1e-6, 'and peak at one in the middle');
});

// The half swap, which is the bug this whole block exists for. In natural FFT
// order the positive half comes first and the negative half second, so a picture
// drawn straight from the bins has its two sides the wrong way round — and looks
// like a perfectly plausible spectrum of something else rather than like a fault.
function spectrumOf(offsetHz, { rate = 12000, amp = 1 } = {}) {
    const spec = new IQSpectrum();
    const n = IQ_FFT_SIZE * 2;
    const I = new Float32Array(n);
    const Q = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const th = (2 * Math.PI * offsetHz * i) / rate;
        I[i] = amp * Math.cos(th);
        Q[i] = amp * Math.sin(th);
    }
    spec.push(I, Q, n, rate);
    const bins = spec.frame(0.05);
    assert.ok(bins, 'the ring should have filled');
    let at = 0;
    for (let i = 1; i < bins.length; i++) if (bins[i] > bins[at]) at = i;
    return { bins, at, peak: bins[at], size: bins.length };
}

t('the picture reads low frequency first, with the dial in the middle', () => {
    // The two sides have to come out on the two sides. A missing half swap puts
    // +2 kHz where -4 kHz belongs, which is the failure that looks like a
    // working display.
    for (const hz of [-4000, -2000, -500, 0, 500, 2000, 4000]) {
        const { at, size } = spectrumOf(hz);
        const want = offsetFraction(hz, 12000) * size;
        assert.ok(Math.abs(at - want) <= 2,
            `${hz} Hz peaked at bin ${at}, expected about ${want.toFixed(1)}`);
    }
});

t('a full-scale tone reads about 0 dBFS', () => {
    // The window normalisation. Without it the level moves with the transform
    // length, so the auto-scale would settle somewhere different every time the
    // size changed and nothing could be said about an absolute reading.
    const { peak } = spectrumOf(1500);
    assert.ok(Math.abs(peak) < 0.5, `a unit tone read ${peak.toFixed(2)} dBFS`);
    const half = spectrumOf(1500, { amp: 0.5 });
    assert.ok(Math.abs(half.peak + 6.02) < 0.5,
        `half amplitude should be about -6 dBFS, read ${half.peak.toFixed(2)}`);
});

t('there is no picture until the ring has filled', () => {
    const spec = new IQSpectrum();
    assert.strictEqual(spec.ready, false);
    assert.strictEqual(spec.frame(0.05), null);
    const n = IQ_FFT_SIZE;
    spec.push(new Float32Array(n), new Float32Array(n), n, 12000);
    assert.strictEqual(spec.ready, true);
    spec.reset();
    assert.strictEqual(spec.ready, false, 'a mode change is not a continuation');
    assert.strictEqual(spec.frame(0.05), null);
});

t('a block longer than the ring keeps its tail', () => {
    // The case a slow tab produces: the player hands over more than 1024 samples
    // at once, and what should survive is the newest of them.
    const spec = new IQSpectrum();
    const n = IQ_FFT_SIZE * 3;
    const I = new Float32Array(n);
    const Q = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        // Silence, then a tone in the last third only.
        if (i < IQ_FFT_SIZE * 2) continue;
        const th = (2 * Math.PI * 3000 * i) / 12000;
        I[i] = Math.cos(th);
        Q[i] = Math.sin(th);
    }
    spec.push(I, Q, n, 12000);
    const bins = spec.frame(0.05);
    let at = 0;
    for (let i = 1; i < bins.length; i++) if (bins[i] > bins[at]) at = i;
    const want = offsetFraction(3000, 12000) * bins.length;
    assert.ok(Math.abs(at - want) <= 2, `kept the wrong part of the block (bin ${at})`);
});

t('the pointer mapping is the inverse of the picture’s', () => {
    // A press is read back through this and the passband is drawn through the
    // other. If they ever disagreed, tapping a signal would tune next to it.
    for (const hz of [-6000, -1234, 0, 1234, 6000]) {
        const back = fractionOffset(offsetFraction(hz, 12000), 12000);
        assert.ok(Math.abs(back - hz) < 1e-6, `${hz} round-tripped to ${back}`);
    }
    assert.strictEqual(offsetFraction(0, 12000), 0.5, 'the dial is the middle of the picture');
    assert.strictEqual(fractionOffset(0, 12000), -6000);
    assert.strictEqual(fractionOffset(1, 12000), 6000);
});

t('resampling to pixels keeps a carrier rather than averaging it away', () => {
    // A carrier is one bin wide. Taking the mean of each pixel’s bins would
    // bury it in the noise either side — at exactly the width where somebody is
    // looking for it.
    const bins = new Float32Array(1024).fill(-100);
    bins[500] = -20;
    const px = binsToPixels(bins, new Float32Array(128));
    assert.strictEqual(px[Math.floor((500 * 128) / 1024)], -20, 'the carrier was lost');
    let others = 0;
    for (let i = 0; i < px.length; i++) if (px[i] > -99) others++;
    assert.strictEqual(others, 1, 'it should not have smeared');
});

// ── more than one demodulator ───────────────────────────────────────────────

t('it starts with one', () => {
    const st = fresh();
    assert.strictEqual(st.vfos.length, 1);
    assert.strictEqual(st.active, 0);
    assert.strictEqual(st.vfos[0].pan, 'center');
    assert.strictEqual(st.vfos[0].muted, false);
    assert.strictEqual(st.vfos[0].squelchDb, SQUELCH_OFF);
});

t('demodulators can be added up to the limit, and no further', () => {
    fresh();
    for (let want = 2; want <= MAX_VFOS; want++) {
        const st = addVfo();
        assert.strictEqual(st.vfos.length, want);
        // The new one is the one being edited: adding is asking for it.
        assert.strictEqual(st.active, want - 1);
    }
    const full = addVfo();
    assert.strictEqual(full.vfos.length, MAX_VFOS, 'one past the limit was added');
    // And there is a label for every one of them, or a row would render blank.
    assert.strictEqual(VFO_LABELS.length, MAX_VFOS);
});

t('a new one lands beside the old one, not on top of it', () => {
    // Started from the defaults, a second demodulator would sit in USB at the
    // dial — exactly where the first one is. That is the same audio twice and
    // one line on the picture, which looks like the button having done nothing.
    fresh({ mode: 'usb', offsetHz: 0, widths: { usb: 2700 } });
    const st = addVfo();
    const [a, b] = st.vfos;
    assert.strictEqual(b.mode, a.mode, 'it should be a copy of the one it came from');
    assert.strictEqual(vfoWidth(b), vfoWidth(a));
    assert.notStrictEqual(b.offsetHz, a.offsetHz, 'it landed on top of the original');
    // Clear of it, so the two passbands do not overlap.
    assert.ok(vfoPassband(b).lo >= vfoPassband(a).hi - 1,
        `${JSON.stringify(vfoPassband(b))} overlaps ${JSON.stringify(vfoPassband(a))}`);
});

t('at the top of the span the new one goes below instead', () => {
    // There is nowhere further up, and stacking it back on the original would
    // look like the button having done nothing.
    fresh({ mode: 'usb', widths: { usb: 2700 } });
    updateVfo(0, { offsetHz: IQ_HALF_SPAN });   // clamps to the top it can reach
    const top = vfo0().offsetHz;
    const st = addVfo();
    assert.ok(st.vfos[1].offsetHz < top, `expected below ${top}, got ${st.vfos[1].offsetHz}`);
});

t('one can be removed, but never the last', () => {
    fresh();
    assert.strictEqual(removeVfo(0).vfos.length, 1, 'the last one was removed');

    addVfo();
    addVfo();                       // three, editing the third
    assert.strictEqual(demodSettings().active, 2);
    // Removing one before the open row keeps the same row open, which means its
    // index moves down with it.
    let st = removeVfo(0);
    assert.strictEqual(st.vfos.length, 2);
    assert.strictEqual(st.active, 1, 'the open row changed under the operator');
    // Removing the open row steps back rather than forward: forward would be off
    // the end of the list.
    st = removeVfo(1);
    assert.strictEqual(st.vfos.length, 1);
    assert.strictEqual(st.active, 0);
});

t('changing one leaves the others alone', () => {
    fresh({ mode: 'usb' });
    addVfo();
    updateVfo(1, { mode: 'cwu', pan: 'right', muted: true, gain: 2 });
    const [a, b] = demodSettings().vfos;
    assert.strictEqual(a.mode, 'usb');
    assert.strictEqual(a.pan, 'center');
    assert.strictEqual(a.muted, false);
    assert.strictEqual(b.mode, 'cwu');
    assert.strictEqual(b.pan, 'right');
    assert.strictEqual(b.muted, true);
    assert.strictEqual(b.gain, 2);
    // ...including the per-mode widths, which are a nested merge.
    updateVfo(1, { widths: { cwu: 250 } });
    assert.strictEqual(demodSettings().vfos[1].widths.usb, a.widths.usb);
    assert.strictEqual(demodSettings().vfos[1].widths.cwu, 250);
});

t('selecting picks a row without disturbing anything', () => {
    fresh();
    addVfo();
    const before = JSON.stringify(demodSettings().vfos);
    const st = selectVfo(0);
    assert.strictEqual(st.active, 0);
    assert.strictEqual(JSON.stringify(st.vfos), before);
    // Out of range is refused rather than clamped: it would be a bug in the
    // caller, and moving the operator to a row they did not ask for is worse
    // than doing nothing.
    assert.strictEqual(selectVfo(9).active, 0);
});

t('settings written before there was more than one are read as the first', () => {
    // The shape this panel shipped with. Somebody's filter widths and their
    // place in the stream are exactly the things worth not losing.
    delete store['ubersdr.v2.iqdemod'];
    resetDemodSettings();
    store['ubersdr.v2.iqdemod'] = JSON.stringify({
        mode: 'cwu', offsetHz: -1500, widths: { cwu: 250, usb: 2400 }, pitchHz: 600,
        agc: false, gain: 1.5,
    });
    const st = demodSettings();
    assert.strictEqual(st.vfos.length, 1);
    assert.strictEqual(st.vfos[0].mode, 'cwu');
    assert.strictEqual(st.vfos[0].offsetHz, -1500);
    assert.strictEqual(st.vfos[0].widths.cwu, 250);
    assert.strictEqual(st.vfos[0].pitchHz, 600);
    assert.strictEqual(st.vfos[0].agc, false);
    // And the fields that did not exist then get their defaults rather than
    // undefined, which would reach the panner as NaN.
    assert.strictEqual(st.vfos[0].pan, 'center');
    assert.strictEqual(st.vfos[0].muted, false);
});

t('a stored pan this build does not know becomes centre', () => {
    fresh();
    updateVfo(0, { pan: 'behind' });
    assert.strictEqual(vfo0().pan, 'center');
    for (const p of PANS) {
        updateVfo(0, { pan: p.value });
        assert.strictEqual(vfo0().pan, p.value);
    }
});

t('a row always says what it is and how wide', () => {
    // Where it is listening is two further readings and neither is guaranteed a
    // place on the row — see the header's optional tags. This is the part that
    // is always there, so it is the part that has to stand on its own.
    fresh({ mode: 'usb', offsetHz: 1200, widths: { usb: 2700 } });
    assert.strictEqual(vfoSummary(vfo0()), 'USB 2.7k');
    updateVfo(0, { mode: 'cwu', offsetHz: -3400, widths: { cwu: 500 } });
    assert.strictEqual(vfoSummary(vfo0()), 'CW-U 500');
});

t('the header gives things up in keep order, and a shut row gives up more', () => {
    // The frequency is the number somebody has in their head and would read out;
    // on a shut row it is also the only place that number appears, since an open
    // one repeats it in the body. So a shut row will give up its bandwidth and
    // its pan control to hold on to it, and an open one gives up neither.
    //
    // The order of the specs is what says all of that — measureRoom takes them
    // in keep order, last going first — and getting it wrong drops the reading
    // this row exists to show while keeping a figure the body already has.
    const src = require('fs').readFileSync(
        require('path').join(__dirname, '..', 'src', 'panels', 'IQPanel.jsx'), 'utf8',
    );
    const block = src.slice(src.indexOf('useRoomFor(headBox'), src.indexOf('const has ='));
    const [whenOpen, whenShut] = block.split('] : [');
    assert.ok(whenOpen && whenShut, 'the header no longer has a list for each state');

    const at = (text, k) => text.indexOf(`key: '${k}'`);
    // Open: the two readings, and nothing else is on offer.
    assert.ok(at(whenOpen, 'freq') > 0 && at(whenOpen, 'offset') > 0,
        'an open row should still be able to drop both readings');
    assert.ok(at(whenOpen, 'freq') < at(whenOpen, 'offset'),
        'the offset would survive a narrow dock and the frequency would not');
    assert.strictEqual(at(whenOpen, 'pan'), -1, 'an open row must never drop the pan control');
    assert.strictEqual(at(whenOpen, 'bw'), -1, 'an open row must never drop the bandwidth');

    // Shut: everything, in the order it goes.
    const order = ['freq', 'pan', 'bw', 'offset'].map((k) => at(whenShut, k));
    assert.ok(order.every((i) => i > 0), 'a shut row is missing one of the four');
    assert.deepStrictEqual(order.slice().sort((a, b) => a - b), order,
        'a shut row should give up the offset, then the bandwidth, then the pan, then the frequency');
});

t('the mode stands on its own, with the width beside it', () => {
    // Two elements rather than one string, so a shut row that has run out of
    // space can drop the figure and keep the letters — USB against LSB is not a
    // detail. The pair is still on the tooltip.
    fresh({ mode: 'usb', widths: { usb: 2700 } });
    reset();
    const { tree, cleanups } = render(IQPanel, {}, context());
    const nodes = deep(tree);
    const sum = nodes.find((n) => cls(n) === 'iq-vfo__sum');
    assert.ok(sum, 'the row lost its mode');
    assert.strictEqual(words(sum).trim(), 'USB', 'the mode should stand on its own');
    assert.strictEqual(sum.props.title, 'USB 2.7k', 'the whole summary should still be askable');
    assert.strictEqual(words(nodes.find((n) => cls(n) === 'iq-vfo__bw')).trim(), '2.7k');
    for (const off of cleanups) off();
});

t('only a shut row offers up its pan and its bandwidth', () => {
    // Both rows draw both — what is on *offer* is not what is gone. The
    // difference is whether roomFor is allowed to take them, and an open row
    // never lets it: the pan is the only place the ear is chosen, and opening
    // the row is what brings it back to a shut one that has lost it.
    fresh();
    addVfo();
    updateVfo(0, { open: false });
    reset();
    const { tree, cleanups } = render(IQPanel, {}, context());
    const nodes = deep(tree);
    const offered = (key) => nodes.filter((n) => n.props && n.props['data-optional'] === key).length;
    assert.strictEqual(offered('pan'), 1, 'exactly the shut row should offer its pan');
    assert.strictEqual(offered('bw'), 1, 'exactly the shut row should offer its bandwidth');
    assert.strictEqual(nodes.filter((n) => cls(n) === 'iq-vfo__panbox').length, 2,
        'a row lost its pan control outright');
    assert.strictEqual(nodes.filter((n) => cls(n) === 'iq-vfo__bw').length, 2,
        'a row lost its bandwidth outright');
    for (const off of cleanups) off();
});

t('a header press selects a row, or closes the one already selected', () => {
    // Two questions on one press, and which it means depends on where it lands.
    // Selecting a row and leaving it shut would look like the press had done
    // nothing; toggling a row that was not selected would leave the picture
    // aimed somewhere the operator is no longer looking.
    fresh();
    addVfo();                                   // two, editing the second
    assert.strictEqual(demodSettings().active, 1);

    // A row that is not the current one: select it, and show it.
    updateVfo(0, { open: false });
    let st = toggleVfo(0);
    assert.strictEqual(st.active, 0);
    assert.strictEqual(st.vfos[0].open, true, 'selecting a row left it shut');

    // The row that already is: open or close it, and keep the aim.
    st = toggleVfo(0);
    assert.strictEqual(st.active, 0, 'closing a row gave up the aim');
    assert.strictEqual(st.vfos[0].open, false);
    st = toggleVfo(0);
    assert.strictEqual(st.vfos[0].open, true);

    // Expansion is per row: closing one says nothing about the others.
    assert.strictEqual(st.vfos[1].open, true);
    assert.strictEqual(toggleVfo(9).active, 0, 'a row that is not there');
});

t('a new demodulator arrives open', () => {
    // You pressed Add because you want to set it up.
    fresh();
    updateVfo(0, { open: false });
    const st = addVfo();
    assert.strictEqual(st.vfos[1].open, true);
    assert.strictEqual(st.active, 1);
    // ...and it does not reopen the one it was copied from.
    assert.strictEqual(st.vfos[0].open, false);
});

t('whether a row is open survives being read back', () => {
    // It is a view state, but a persisted one: which rows somebody has left open
    // is part of how they have arranged the panel. The write itself is deferred
    // by a quarter second so a slider drag does not hit the disk sixty times a
    // second (see WRITE_DELAY_MS), so what is exercised here is the reading —
    // which is the half that can silently drop a field.
    delete store['ubersdr.v2.iqdemod'];
    resetDemodSettings();
    store['ubersdr.v2.iqdemod'] = JSON.stringify({
        active: 1,
        vfos: [{ mode: 'usb', open: false }, { mode: 'cwu', open: true }],
    });
    const back = demodSettings();
    assert.strictEqual(back.vfos.length, 2);
    assert.strictEqual(back.vfos[0].open, false);
    assert.strictEqual(back.vfos[1].open, true);
    assert.strictEqual(back.active, 1);
});

// ── typing a frequency ──────────────────────────────────────────────────────

t('the listening reading can be typed into, within the stream', () => {
    // The offset slider and the picture are both relative; the number an
    // operator actually has is absolute. This is the conversion, and the range
    // is the narrow one — a demodulator can only be moved as far as leaves its
    // passband inside the twelve kilohertz.
    const dialHz = 7_100_000;
    const limits = offsetLimits('usb', 2700);      // -6000 .. +3300
    const tuned = [];
    reset();
    let out = render(ListeningCard, {
        listening: dialHz, dialHz, limits, onTune: (hz) => tuned.push(hz),
    }, {});

    // It reads as a reading until it is pressed.
    let entry = walk(out.tree).find((n) => n && n.props && typeof n.props.inRange === 'function');
    assert.ok(!entry, 'the box was open before anybody asked for it');
    const open = walk(out.tree).find((n) => cls(n).includes('iq-freq__open'));
    assert.ok(open, 'no way to start typing');
    open.props.onClick();

    out = render(ListeningCard, {
        listening: dialHz, dialHz, limits, onTune: (hz) => tuned.push(hz),
    }, {});
    entry = walk(out.tree).find((n) => n && n.props && typeof n.props.inRange === 'function');
    assert.ok(entry, 'pressing the reading did not open a box');

    // The window is the dial plus what the offset may be, not the receiver's
    // whole range: 2.7 kHz of USB stops 2.7 kHz short of the top of the stream.
    const { inRange } = entry.props;
    assert.strictEqual(inRange(dialHz), true);
    assert.strictEqual(inRange(dialHz - 6000), true);
    assert.strictEqual(inRange(dialHz + 3300), true);
    assert.strictEqual(inRange(dialHz - 6001), false, 'accepted below the stream');
    assert.strictEqual(inRange(dialHz + 3301), false, 'accepted past where the filter fits');
    assert.strictEqual(inRange(dialHz + 5000), false);
    assert.strictEqual(inRange(NaN), false);
    assert.strictEqual(inRange(null), false);

    // And what it commits is the offset that lands the demodulator there.
    entry.props.onDone(dialHz + 1500);
    assert.deepStrictEqual(tuned, [dialHz + 1500]);
});

t('an offset is typed in hertz, or with k for kilohertz, signed either way', () => {
    assert.strictEqual(parseOffset('1250'), 1250);
    assert.strictEqual(parseOffset('+1250'), 1250);
    assert.strictEqual(parseOffset('-800'), -800);
    assert.strictEqual(parseOffset('−800'), -800, 'the minus the readings use');
    assert.strictEqual(parseOffset(' 35 Hz '), 35);
    assert.strictEqual(parseOffset('1.25k'), 1250);
    assert.strictEqual(parseOffset('-2.4 kHz'), -2400);
    assert.strictEqual(parseOffset('.5k'), 500);
    assert.strictEqual(parseOffset('0'), 0);
    assert.strictEqual(parseOffset('12.6'), 13, 'to the hertz');
    for (const bad of ['', ' ', '-', 'k', '1,250', '1e3', 'abc', '1.2.3', '--5', '5 MHz', null]) {
        assert.strictEqual(parseOffset(bad), null, `accepted ${JSON.stringify(bad)}`);
    }
});

t('the offset can be typed: a reading until pressed, then a box held to the stream', () => {
    const limits = offsetLimits('usb', 2700); // -6000 .. +3300
    const set = [];
    const props = { offsetHz: -1250, limits, onSet: (hz) => set.push(hz) };
    reset();
    let out = render(OffsetEntry, props, {});
    const open = walk(out.tree).find((n) => cls(n).includes('iq-off__open'));
    assert.ok(open, 'no way to start typing');
    assert.strictEqual(words(open).trim(), '\u22121.25 kHz', 'the reading is not to the hertz');
    assert.ok(!walk(out.tree).some((n) => n && n.type === 'input'), 'the box was open before anybody asked for it');
    open.props.onClick({ preventDefault() {} });
    out = render(OffsetEntry, props, {});
    const box = walk(out.tree).find((n) => n && n.props && typeof n.props.inRange === 'function');
    assert.ok(box, 'pressing the reading did not open a box');
    // Held to where the demodulator fits in the stream: 2.7 kHz of USB stops
    // 2.7 kHz short of the top. Refused outside it, not clamped.
    const { inRange, onDone } = box.props;
    assert.strictEqual(inRange(-6000), true);
    assert.strictEqual(inRange(3300), true);
    assert.strictEqual(inRange(0), true);
    assert.strictEqual(inRange(-6001), false, 'accepted below the stream');
    assert.strictEqual(inRange(3301), false, 'accepted past where the filter fits');
    assert.strictEqual(inRange(null), false);
    onDone(2000);
    assert.deepStrictEqual(set, [2000]);
    onDone(null);
    onDone(-1250);
    assert.deepStrictEqual(set, [2000], 'abandoning, or the same offset again, set something');

    // The box itself: opens on the offset as it is, in hertz; Enter commits
    // only what is in range, leaving commits or abandons, Escape abandons.
    const keyed = (text, act) => {
        const got = [];
        reset();
        const p = { offsetHz: -1250, inRange, hint: '', onDone: (hz) => got.push(hz) };
        let o = render(OffsetBox, p, {});
        assert.strictEqual(o.tree.props.value, '-1250');
        o.tree.props.onChange({ target: { value: text } });
        o = render(OffsetBox, p, {});
        if (act === 'blur') o.tree.props.onBlur();
        else o.tree.props.onKeyDown({ key: act });
        return { got, invalid: cls(o.tree).includes('is-invalid') };
    };
    assert.deepStrictEqual(keyed('2000', 'Enter').got, [2000]);
    assert.deepStrictEqual(keyed('-1.5k', 'blur').got, [-1500]);
    const over = keyed('3301', 'Enter');
    assert.deepStrictEqual(over.got, [], 'Enter applied an offset outside the stream');
    assert.ok(over.invalid, 'an offset outside the stream is not marked');
    assert.deepStrictEqual(keyed('3301', 'blur').got, [null]);
    assert.deepStrictEqual(keyed('nonsense', 'blur').got, [null]);
    assert.deepStrictEqual(keyed('1250', 'Escape').got, [null]);
});

t('abandoning the box tunes nothing', () => {
    const dialHz = 7_100_000;
    const tuned = [];
    reset();
    let out = render(ListeningCard, {
        listening: dialHz, dialHz, limits: offsetLimits('usb', 2700), onTune: (hz) => tuned.push(hz),
    }, {});
    walk(out.tree).find((n) => cls(n).includes('iq-freq__open')).props.onClick();
    out = render(ListeningCard, {
        listening: dialHz, dialHz, limits: offsetLimits('usb', 2700), onTune: (hz) => tuned.push(hz),
    }, {});
    // Escape and an unusable entry both arrive as null — see FreqEntry.
    walk(out.tree).find((n) => n.props && n.props.inRange).props.onDone(null);
    assert.deepStrictEqual(tuned, [], 'a cancelled edit retuned');
});

// ── picking one off the picture ─────────────────────────────────────────────

t('a press near a marker picks that demodulator up', () => {
    // With several on one picture a press has two plausible meanings, and this is
    // what tells them apart: near a marker it is "that one", anywhere else it is
    // "the one I am working on, to here".
    const offsets = [-3000, 0, 3000];
    const w = 300;                       // 40 Hz a pixel over the 12 kHz
    const xOf = (hz) => offsetFraction(hz, 12000) * w;

    assert.strictEqual(markerAt(offsets, xOf(0), w, 12000), 1);
    assert.strictEqual(markerAt(offsets, xOf(-3000) + 3, w, 12000), 0);
    assert.strictEqual(markerAt(offsets, xOf(3000) - MARKER_GRAB_PX, w, 12000), 2);
    // Past the threshold it is a place, not a marker.
    assert.strictEqual(markerAt(offsets, xOf(0) + MARKER_GRAB_PX + 1, w, 12000), -1);
    assert.strictEqual(markerAt([], xOf(0), w, 12000), -1);
    // A canvas that has not been laid out yet cannot be hit-tested.
    assert.strictEqual(markerAt(offsets, 10, 0, 12000), -1);
});

t('two markers on the same spot resolve to the one drawn on top', () => {
    // Which is the later one — see the draw order in IQPanel.
    assert.strictEqual(markerAt([1000, 1000], offsetFraction(1000, 12000) * 300, 300, 12000), 1);
});

// ── aiming with a finger ────────────────────────────────────────────────────
//
// The picture sits in a column that scrolls, so the same touch that might be
// aiming might be a swipe past the panel — and the browser only says which after
// a few pixels, by cancelling. None of this is visible without a touch screen in
// hand, and the failure it guards against is the worst kind: scrolling the panel
// silently moves the receiver.

const ev = (over) => ({ pointerId: 1, clientX: 100, pointerType: 'touch', ...over });
const mouse = (over) => ev({ pointerType: 'mouse', ...over });

t('a mouse tunes on the way down', () => {
    const st = newAim();
    assert.deepStrictEqual(aimDown(st, mouse()), { tune: true, capture: true });
    // And not again on the way up, or every click would tune twice.
    assert.deepStrictEqual(aimUp(st, mouse()), { tune: false });
});

t('a finger does not tune on the way down', () => {
    // The whole point: at pointerdown nobody yet knows whether this is a tap or
    // the start of a scroll, and a cancel arrives far too late to undo a tune.
    const st = newAim();
    assert.deepStrictEqual(aimDown(st, ev()), { tune: false, capture: false });
});

t('a tap tunes when it lifts', () => {
    const st = newAim();
    aimDown(st, ev());
    assert.deepStrictEqual(aimUp(st, ev()), { tune: true });
});

t('a thumb that wobbles is still a tap', () => {
    const st = newAim();
    aimDown(st, ev({ clientX: 100 }));
    // Inside the slop, so it has not become a drag.
    assert.strictEqual(aimMove(st, ev({ clientX: 100 + DRAG_SLOP_PX - 1 })).tune, false);
    assert.deepStrictEqual(aimUp(st, ev()), { tune: true });
});

t('a finger that travels becomes a drag, and takes the gesture', () => {
    const st = newAim();
    aimDown(st, ev({ clientX: 100 }));
    // Past the slop: tune, and capture — by now the browser has evidently not
    // claimed it for a scroll, and capture is what keeps the drag alive when it
    // runs off the end of the canvas.
    assert.deepStrictEqual(aimMove(st, ev({ clientX: 130 })), { tune: true, capture: true });
    // Every move after that tunes, but the capture is only asked for once.
    assert.deepStrictEqual(aimMove(st, ev({ clientX: 160 })), { tune: true, capture: false });
    // And the lift does not tune again, which would snap the offset back to
    // wherever the finger happened to leave.
    assert.deepStrictEqual(aimUp(st, ev()), { tune: false });
});

t('a scroll tunes nothing at all', () => {
    // The failure this whole arrangement exists for: a swipe down the panel that
    // happened to start on the picture must leave the receiver alone.
    const st = newAim();
    aimDown(st, ev());
    aimCancel(st);
    assert.deepStrictEqual(aimUp(st, ev()), { tune: false }, 'a cancelled gesture tuned');
    // ...including a stray move arriving after the cancel.
    assert.strictEqual(aimMove(st, ev({ clientX: 400 })).tune, false);
});

t('a second finger is ignored while one is in hand', () => {
    const st = newAim();
    aimDown(st, ev({ pointerId: 1 }));
    assert.strictEqual(aimMove(st, ev({ pointerId: 2, clientX: 400 })).tune, false);
    assert.deepStrictEqual(aimUp(st, ev({ pointerId: 2 })), { tune: false });
});

t('a move with nothing pressed does nothing', () => {
    // Hovering a mouse across the picture is not aiming.
    const st = newAim();
    assert.strictEqual(aimMove(st, mouse({ clientX: 300 })).tune, false);
    assert.deepStrictEqual(aimUp(st, mouse()), { tune: false });
});

// ── the panel ───────────────────────────────────────────────────────────────

function context(over) {
    const calls = [];
    const player = {
        ctx: null,
        ducked: false,
        setDucked(v) { player.ducked = v; calls.push(['duck', v]); },
        onAudio() { return () => {}; },
    };
    const ctx = {
        tuning: { frequency: 7_100_000, mode: 'iq', bandwidthLow: -6000, bandwidthHigh: 6000 },
        running: true,
        audioState: 'open',
        audio: { volume: 0.8, muted: false },
        iqPrompt: null,
        player,
        actions: { setMode: (m) => calls.push(['setMode', m]) },
        ...over,
    };
    ctx.calls = calls;
    return ctx;
}

const engine = () => getIQDemod(context().player);

t('hovering the picture reads out the frequency and the level there, live', () => {
    fresh();
    const frames = [];
    const taps = [];
    const raf = globalThis.requestAnimationFrame;
    const gcs = globalThis.getComputedStyle;
    globalThis.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length; };
    globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
    // The picture smooths over real time — each frame moves its readings by
    // however long it has been since the last (IQPanel's frame loop reads
    // performance.now). Frames run back to back here, so on the host's clock
    // they are microseconds apart, or milliseconds on a busy one, and how far
    // the level had fallen after them depended on how loaded the machine was.
    // So the frames get a clock of their own: 50 ms each, a display's pace.
    const realNow = performance.now;
    let clock = 1000;
    performance.now = () => clock;
    try {
        const ctx = context();
        ctx.player.onAudio = (fn) => { taps.push(fn); return () => {}; };
        reset();
        const panel = render(IQPanel, {}, ctx);
        const scopeEl = walk(panel.tree).find((n) => typeof n.type === 'function' && n.type.name === 'IQScope');
        reset();
        const { tree, cleanups } = render(scopeEl.type, scopeEl.props, ctx);
        cleanups.push(...panel.cleanups);

        const c2d = new Proxy({}, {
            get: (o, k) => (k in o ? o[k] : () => ({ width: 0 })),
            set: (o, k, v) => { o[k] = v; return true; },
        });
        const nodes = deep(tree);
        const canvas = nodes.find((n) => cls(n).split(' ').includes('iq-scope__canvas'));
        canvas.props.ref.current = {
            clientWidth: 600, width: 0, height: 0, getContext: () => c2d,
            getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 120 }),
        };
        assert.strictEqual(canvas.props.title, undefined, 'a browser tooltip would cover the readout');
        const tipNode = nodes.find((n) => cls(n).split(' ').includes('iq-scope__tip'));
        const tip = { hidden: true, style: {}, textContent: '' };
        tipNode.props.ref.current = tip;

        // A steady tone on the dial, loud and then quiet.
        let amp = 0.5;
        let t0 = 0;
        const feed = (packets) => {
            for (let k = 0; k < packets; k++) {
                const n = 240;
                const I = new Float32Array(n).fill(amp);
                const Q = new Float32Array(n);
                for (const tap of taps) tap([I, Q], n, 12000);
                t0 += n;
            }
            clock += 50;
            for (const fn of frames.splice(0)) fn();
        };
        const db = () => Number((tip.textContent.match(/(-?[\d.]+) dBFS/) || [])[1]);

        // The middle of the picture is the dial.
        canvas.props.onPointerMove({ pointerType: 'mouse', pointerId: 1, clientX: 300, clientY: 40, currentTarget: canvas.props.ref.current });
        feed(10);
        assert.strictEqual(tip.hidden, false, 'no readout under the pointer');
        assert.ok(tip.textContent.startsWith(formatFreqExact(7_100_000)), tip.textContent);
        const loud = db();
        assert.ok(Number.isFinite(loud), `no level: ${tip.textContent}`);

        // Quieter, and the figure follows on the frames after with the pointer
        // still: 30 frames is a second and a half, and the picture closes more
        // than half the gap every 50 ms (iqSpectrum.js SMOOTH_K), so the 40 dB
        // drop has all but arrived — far past the 6 dB asked for.
        amp = 0.005;
        for (let i = 0; i < 30; i++) feed(2);
        const quiet = db();
        assert.ok(quiet < loud - 6, `the level stayed at ${quiet} after ${loud}`);

        // Off the picture, gone; and a finger is tuning, not reading.
        canvas.props.onPointerLeave();
        assert.strictEqual(tip.hidden, true, 'the readout outlived the pointer');
        canvas.props.onPointerMove({ pointerType: 'touch', pointerId: 2, clientX: 100, clientY: 40, currentTarget: canvas.props.ref.current });
        feed(1);
        assert.strictEqual(tip.hidden, true, 'a finger brought up the readout');
        for (const off of cleanups) off();
    } finally {
        performance.now = realNow;
        globalThis.requestAnimationFrame = raf;
        globalThis.getComputedStyle = gcs;
        fresh();
    }
});

t('the passbands on the picture rescale when the IQ width changes, without a re-render', () => {
    // The transform follows the stream's rate as packets arrive. The passbands
    // drawn over it have to follow on the next frame too — not wait for a
    // slider to re-render the panel, which is how 12 kHz -> IQ 48 used to look:
    // a wider spectrum under filters still drawn four times too wide.
    fresh({ mode: 'usb', offsetHz: 0, widths: { usb: 2700 } });
    const frames = [];
    const taps = [];
    const raf = globalThis.requestAnimationFrame;
    const gcs = globalThis.getComputedStyle;
    globalThis.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length; };
    globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
    try {
        const ctx = context();
        ctx.player.onAudio = (fn) => { taps.push(fn); return () => {}; };
        reset();
        const panel = render(IQPanel, {}, ctx);
        // The stub runs only the top component's effects, so the picture is
        // mounted on its own, with the props the panel gave it — the same
        // frame source, whose loop and tap the panel's effects started.
        const scopeEl = walk(panel.tree).find((n) => typeof n.type === 'function' && n.type.name === 'IQScope');
        assert.ok(scopeEl, 'no picture in the panel');
        reset();
        const { tree, cleanups } = render(scopeEl.type, scopeEl.props, ctx);
        cleanups.push(...panel.cleanups);

        // A 2D context that remembers where the passbands went.
        const rects = [];
        const state = {};
        const c2d = new Proxy(state, {
            get: (o, k) => (k in o ? o[k]
                : k === 'fillRect' ? (x, y, w) => rects.push({ alpha: o.globalAlpha, w })
                    : () => ({ width: 0 })),
            set: (o, k, v) => { o[k] = v; return true; },
        });
        const canvas = deep(tree).find((n) => cls(n).split(' ').includes('iq-scope__canvas'));
        assert.ok(canvas && canvas.props.ref, 'no picture');
        canvas.props.ref.current = { clientWidth: 600, width: 0, height: 0, getContext: () => c2d };

        // The width the active demodulator's passband is drawn at, after a
        // packet at this rate and one frame.
        const drawnAt = (rate) => {
            const n = rate / 50;
            for (const tap of taps) tap([new Float32Array(n), new Float32Array(n)], n, rate);
            rects.length = 0;
            // Every loop waiting on a frame, once — the picture's among them.
            for (const fn of frames.splice(0)) fn();
            const band = rects.find((r) => r.alpha === 0.30);
            assert.ok(band, `no passband drawn at ${rate}`);
            return band.w;
        };
        const narrow = drawnAt(12000);
        const wide = drawnAt(48000);
        // 2.7 kHz of 12 kHz, then of 48: a quarter the width, on the very next frame.
        assert.ok(Math.abs(narrow / wide - 4) < 0.01, `passband ${narrow}px at 12 kHz, ${wide}px at 48 kHz`);
        for (const off of cleanups) off();
    } finally {
        globalThis.requestAnimationFrame = raf;
        globalThis.getComputedStyle = gcs;
        fresh();
    }
});

t('the IQ widths sit under the picture only when a wide preset is allowed', () => {
    fresh();
    const row = (tree) => deep(tree).find((n) => n.props && n.props['aria-label'] === 'IQ width');

    // Plain IQ alone: nothing to choose between, so no row at all.
    for (const allowedIQModes of [[], undefined]) {
        reset();
        const { tree, cleanups } = render(IQPanel, {}, context({ allowedIQModes }));
        assert.ok(!row(tree), `a row with ${JSON.stringify(allowedIQModes)}`);
        for (const off of cleanups) off();
    }

    // Two wide presets: 12 kHz and exactly those two, the one in use lit.
    reset();
    const ctx = context({
        allowedIQModes: ['iq48', 'iq96'],
        tuning: { frequency: 7_100_000, mode: 'iq48', bandwidthLow: -24000, bandwidthHigh: 24000 },
    });
    const { tree, cleanups } = render(IQPanel, {}, ctx);
    const group = row(tree);
    assert.ok(group, 'no row under the picture');
    const buttons = deep(group).filter((n) => n.type === 'button');
    assert.deepStrictEqual(buttons.map((b) => words(b)), ['12 kHz', '48 kHz', '96 kHz']);
    assert.ok(cls(buttons[1]).includes('is-active'), 'the width in use is not lit');
    // And not in the minimal view, where the picture itself is gone.
    reset();
    const min = render(IQPanel, { minimal: true }, ctx);
    assert.ok(!row(min.tree), 'a row in the minimal view');
    for (const off of min.cleanups) off();

    // Pressing a width asks for it; pressing the one in use asks for nothing.
    buttons[2].props.onClick();
    buttons[1].props.onClick();
    assert.deepStrictEqual(ctx.calls.filter((c) => c[0] === 'setMode'), [['setMode', 'iq96']]);
    for (const off of cleanups) off();
    fresh();
});

// ── the audio spectrum ──────────────────────────────────────────────────────

t('an open row’s audio spectrum spans the audio its filter passes, from 0 Hz', () => {
    const band = (mode, widths, extra = {}) => audioBandOf({ mode, widths, pitchHz: 700, ...extra });
    assert.deepStrictEqual(band('usb', { usb: 2700 }), { lo: 0, hi: 2700 });
    assert.deepStrictEqual(band('lsb', { lsb: 1800 }), { lo: 0, hi: 1800 });
    assert.deepStrictEqual(band('ecss', { ecss: 4500 }), { lo: 0, hi: 4500 });
    // The AM family and NFM hear half their total: the audio a side.
    assert.deepStrictEqual(band('am', { am: 9000 }), { lo: 0, hi: 4500 });
    assert.deepStrictEqual(band('sam', { sam: 12000 }), { lo: 0, hi: 6000 });
    assert.deepStrictEqual(band('nfm', { nfm: 8000 }), { lo: 0, hi: 4000 });
    // CW up to its note plus half the filter, so the note sits where it sounds.
    assert.deepStrictEqual(band('cwu', { cwu: 500 }), { lo: 0, hi: 950 });
    // And it follows the width as it changes.
    assert.ok(band('usb', { usb: 4000 }).hi > band('usb', { usb: 2700 }).hi);
});

t('the audio spectrum shows a demodulated tone where it is, at its level', () => {
    // USB at +2 kHz with a tone at +3 kHz: 1 kHz of audio.
    const chain = new DemodChain();
    chain.configure(planFor({ mode: 'usb', offsetHz: 2000, widthHz: 2700 }), RATE);
    const n = 240;
    const I = new Float32Array(n);
    const Q = new Float32Array(n);
    for (let k = 0; k < 50; k++) {
        for (let i = 0; i < n; i++) {
            const t = (k * n + i) / RATE;
            I[i] = 0.5 * Math.cos(2 * Math.PI * 3000 * t);
            Q[i] = 0.5 * Math.sin(2 * Math.PI * 3000 * t);
        }
        chain.process(I, Q, n, { agc: false, gain: 1 });
    }
    const { db, binHz } = chain.audioSpectrum();
    assert.strictEqual(db.length, AUDIO_FFT_SIZE / 2);
    assert.strictEqual(binHz, RATE / AUDIO_FFT_SIZE);
    let peak = 0;
    for (let k = 1; k < db.length; k++) if (db[k] > db[peak]) peak = k;
    assert.ok(Math.abs(peak * binHz - 1000) <= binHz, `the peak is at ${peak * binHz} Hz`);
    // A 0.5 tone demodulates to 0.5 of audio, about -6 dBFS; the window's
    // scalloping can take a little off between bins.
    assert.ok(db[peak] > -8 && db[peak] < -4, `${db[peak].toFixed(1)} dBFS`);
    // And well clear of the floor away from it.
    assert.ok(db[Math.round(2500 / binHz)] < db[peak] - 40, 'no floor under the tone');
});

t('the audio scale runs from 0 Hz to the top of the filter, with figures between', () => {
    const labels = (hi, w) => audioTicks(hi, w).map((x) => x.label);
    assert.deepStrictEqual(labels(2700, 80), ['0']);
    const narrow = audioTicks(2700, 200);
    assert.deepStrictEqual([narrow[0].label, narrow[narrow.length - 1].label], ['0', '2.7k']);
    assert.deepStrictEqual([narrow[0].align, narrow[narrow.length - 1].align], ['start', 'end']);
    assert.ok(labels(2700, 400).includes('1k'), labels(2700, 400).join(' '));
    assert.deepStrictEqual(labels(950, 300), ['0', '200', '400', '600', '950']);
    assert.deepStrictEqual(labels(10000, 600).slice(-1), ['10k']);
    for (const hi of [500, 950, 2700, 4500, 6000, 10000]) {
        for (const w of [120, 200, 320, 600]) {
            const t = audioTicks(hi, w);
            assert.strictEqual(t[0].hz, 0);
            const inner = t.slice(1, -1);
            for (let i = 1; i < inner.length; i++) {
                assert.ok((inner[i].frac - inner[i - 1].frac) * w >= AUDIO_GAP_PX - 1e-6, `${hi} at ${w}px: crowded`);
            }
        }
    }
});

t('an open row shows the audio spectrum, a shut one the level bar, and a press flips bars and area', () => {
    fresh({ mode: 'usb', widths: { usb: 2700 } });
    addVfo();
    updateVfo(1, { open: false });
    const store = {};
    const ls = globalThis.localStorage;
    globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; }, removeItem() {} };
    try {
        reset();
        const panel = render(IQPanel, {}, context());
        for (const off of panel.cleanups) off();
        const all = deep(panel.tree);
        assert.strictEqual(all.filter((n) => cls(n) === 'iq-vfo__audio').length, 1, 'one open row, one spectrum');
        assert.strictEqual(all.filter((n) => cls(n) === 'iq-vfo__level').length, 1, 'the shut row keeps its bar');
        const scale = all.find((n) => cls(n) === 'iq-vfo__audio-scale');
        const text = words(scale);
        assert.ok(/^0\b/.test(text) && /2\.7k$/.test(text), `scale: ${text}`);

        // The scope on its own, to press it.
        // Nested a component or two down, so walked through them.
        const findScope = (node) => {
            if (!node || typeof node !== 'object') return null;
            if (Array.isArray(node)) { for (const n of node) { const f = findScope(n); if (f) return f; } return null; }
            if (typeof node.type === 'function' && node.type.name === 'AudioScope') return node;
            if (typeof node.type === 'function') return findScope(node.type(node.props || {}));
            const kids = node.children && node.children.length ? node.children : (node.props && node.props.children != null ? [node.props.children] : []);
            return findScope(kids);
        };
        const el = findScope(panel.tree);
        assert.ok(el, 'no audio scope component');
        const press = () => {
            reset();
            const r = render(el.type, el.props, context());
            const btn = deep(r.tree).find((n) => n.type === 'button');
            for (const off of r.cleanups) off();
            return btn;
        };
        // The filled area first, unless bars have been chosen before.
        const before = press();
        assert.ok(/press for bars/.test(before.props.title), before.props.title);
        before.props.onClick();
        assert.strictEqual(store['ubersdr.v2.iqAudioScope'], 'bars', 'the choice was not kept');
        assert.ok(/press for a filled area/.test(press().props.title), 'the next render is not bars');
        press().props.onClick();
        assert.strictEqual(store['ubersdr.v2.iqAudioScope'], 'area');
    } finally {
        globalThis.localStorage = ls;
        fresh();
    }
});

t('the scale under the picture is real frequencies: the dial, the edges, and more as it widens', () => {
    const labels = (dial, span, w) => scaleTicks(dial, span, w).map((x) => x.label);
    // Plain IQ on 40 m in a narrow dock: the dial and the two edges, exact.
    assert.deepStrictEqual(labels(7_074_000, 12000, 220), ['7.068', '7.074', '7.080']);
    const edges = scaleTicks(7_074_000, 12000, 220);
    assert.deepStrictEqual(edges.map((x) => x.align), ['start', 'center', 'end']);
    assert.deepStrictEqual(edges.map((x) => x.frac), [0, 0.5, 1]);
    assert.ok(edges[1].dial && !edges[0].dial && !edges[2].dial);
    // An off-grid dial to the hertz, without the trailing zeros.
    assert.strictEqual(scaleTicks(14_074_321, 12000, 300)[1].label, '14.074321');
    assert.strictEqual(scaleTicks(7_074_500, 12000, 300)[1].label, '7.0745');
    // Wider, and round frequencies fill in between.
    const wide = labels(7_074_000, 12000, 900);
    assert.ok(wide.length >= 7, wide.join(' '));
    assert.deepStrictEqual([wide[0], wide[wide.length - 1]], ['7.068', '7.080']);
    assert.ok(wide.includes('7.074'));
    // All to the same places, so the row reads as one scale.
    for (const l of [...wide, ...labels(7_074_000, 192000, 900)]) assert.ok(/^\d+\.\d{3,}$/.test(l), l);
    // IQ 192: the edges are ±96 kHz of the dial, and steps between are coarse.
    const w192 = labels(7_074_000, 192000, 900);
    assert.deepStrictEqual([w192[0], w192[w192.length - 1]], ['6.978', '7.170']);
    // Long wave in kHz.
    assert.deepStrictEqual(labels(77_500, 12000, 220), ['71.5', '77.5', '83.5']);
    // Too narrow for three, the dial alone.
    assert.deepStrictEqual(labels(7_074_000, 12000, 120), ['7.074']);
    // Wherever they land: the three anchors always there, the rest never
    // crowding a neighbour, and each where its frequency is.
    for (const span of [12000, 48000, 96000, 192000, 384000]) {
        for (const w of [220, 300, 480, 640, 900, 1400]) {
            const t = scaleTicks(14_074_321, span, w);
            assert.strictEqual(t[0].align, 'start');
            assert.strictEqual(t[t.length - 1].align, 'end');
            assert.ok(t.some((x) => x.dial && x.frac === 0.5), `${span} at ${w}px: no dial`);
            const inner = t.slice(1, -1);
            for (let i = 1; i < inner.length; i++) {
                assert.ok((inner[i].frac - inner[i - 1].frac) * w >= SCALE_GAP_PX - 1e-6, `${span} at ${w}px: crowded`);
            }
            for (const x of t) {
                assert.ok(Math.abs(x.frac - ((x.hz - (14_074_321 - span / 2)) / span)) < 1e-9);
            }
        }
    }
});

t('the picture is scaled to the IQ width in use, with no demodulator running', () => {
    // The engine only hears the rate from packets it demodulates, so the
    // scale has to come from the mode: IQ 48 with nothing started still labels
    // ±24 kHz of the dial, and going back to plain IQ brings ±6 kHz back.
    fresh();
    const scale = (mode, high) => {
        const ctx = context({ tuning: { frequency: 7_100_000, mode, bandwidthLow: -high, bandwidthHigh: high } });
        reset();
        render(IQDemodWatch, {}, ctx);
        reset();
        const { tree, cleanups } = render(IQPanel, {}, ctx);
        const edges = deep(tree).filter((n) => cls(n) === 'iq-scope__scale');
        for (const off of cleanups) off();
        assert.strictEqual(edges.length, 1, 'no scale under the picture');
        return words(edges[0]);
    };
    assert.ok(!getIQDemod(context().player).running, 'a demodulator is running');
    // Unmeasured, the scale takes a 300px dock's worth of labels.
    const want = (span) => scaleTicks(7_100_000, span, 300).map((x) => x.label).join(' ');
    let text = scale('iq48', 24000);
    assert.strictEqual(text, want(48000), 'IQ 48 is not labelled across 48 kHz');
    assert.strictEqual(iqHalfSpan(), 24000, 'the offsets are not clamped to the wide span');
    text = scale('iq', 6000);
    assert.strictEqual(text, want(12000), 'plain IQ is not labelled across 12 kHz');
    assert.notStrictEqual(want(48000), want(12000));
    assert.strictEqual(iqHalfSpan(), IQ_HALF_SPAN);
    fresh();
});

t('it renders docked and minimal', () => {
    for (const minimal of [false, true]) {
        reset();
        const { tree, cleanups } = render(IQPanel, { minimal }, context());
        assert.ok(tree, `minimal=${minimal} produced nothing`);
        for (const off of cleanups) off();
    }
});

t('it renders before the receiver is running', () => {
    reset();
    const { tree, cleanups } = render(IQPanel, {}, context({ running: false, audioState: 'closed' }));
    assert.ok(words(tree).includes('Start the receiver to demodulate its quadrature stream.'),
        'expected the not-running note');
    for (const off of cleanups) off();
});

t('it renders every demodulator', () => {
    for (const m of DEMOD_MODES) {
        fresh({ mode: m.id });
        reset();
        const { tree, cleanups } = render(IQPanel, {}, context());
        assert.ok(tree, `${m.id} produced nothing`);
        for (const off of cleanups) off();
    }
    // CW is the one with a control of its own, so it is the one that can render
    // differently from the rest without anything above noticing.
    fresh({ mode: 'cwu' });
    reset();
    const { tree, cleanups } = render(IQPanel, {}, context());
    assert.ok(deepWords(tree).includes('CW pitch'), 'CW should offer a pitch control');
    for (const off of cleanups) off();

    fresh({ mode: 'usb' });
    reset();
    const usb = render(IQPanel, {}, context());
    assert.ok(!deepWords(usb.tree).includes('CW pitch'), 'only CW has a pitch');
    for (const off of usb.cleanups) off();
});

t('pressing the spectrum moves that demodulator, and cannot leave the span', () => {
    // The panel hands the picture every demodulator and takes back an index and
    // a place to listen. The arithmetic on both ends is pinned above; this is
    // the wiring, which is the half that would silently do nothing.
    fresh({ mode: 'usb', offsetHz: 0, widths: { usb: 2700 } });
    reset();
    const { tree, cleanups } = render(IQPanel, {}, context());
    const scope = walk(tree).find((n) => n && n.props && typeof n.props.onOffset === 'function');
    assert.ok(scope, 'no spectrum in the panel');
    // What it is told to draw is what is actually running, or aiming at a signal
    // would put the filter somewhere else.
    assert.deepStrictEqual(scope.props.vfos.map(vfoPassband), [passbandFor('usb', 0, 2700, 'both', LOW_CUT_DEFAULT)]);

    scope.props.onOffset(0, 2500);
    assert.strictEqual(vfo0().offsetHz, 2500, 'a press did not move the demodulator');

    // A press near the end of the picture cannot push the passband off it: in
    // USB at 2.7 kHz the offset stops 2.7 kHz short of the top.
    scope.props.onOffset(0, 99999);
    assert.strictEqual(vfo0().offsetHz, IQ_HALF_SPAN - 2700);
    scope.props.onOffset(0, -99999);
    assert.strictEqual(vfo0().offsetHz, -IQ_HALF_SPAN);
    for (const off of cleanups) off();
});

const startButton = (tree) => walk(tree).find((n) => n && n.props && n.props.children === 'Start');

t('Start switches a non-IQ receiver to iq', () => {
    engine().stop();
    reset();
    const ctx = context({
        tuning: { frequency: 7_100_000, mode: 'usb', bandwidthLow: 50, bandwidthHigh: 2700 },
    });
    const { tree, cleanups } = render(IQPanel, {}, ctx);
    const start = startButton(tree);
    assert.ok(start, 'no Start button rendered');
    start.props.onClick();
    assert.deepStrictEqual(ctx.calls.filter((c) => c[0] === 'setMode'), [['setMode', 'iq']],
        'Start should put the receiver into iq');
    // And it remembers where to put the operator back, or stopping strands them
    // in a mode that plays broadband noise.
    assert.strictEqual(engine().restoreMode, 'usb');
    for (const off of cleanups) off();
    engine().stop();
});

t('Start does not touch the mode when already in IQ', () => {
    engine().stop();
    reset();
    const ctx = context();
    const { tree, cleanups } = render(IQPanel, {}, ctx);
    startButton(tree).props.onClick();
    assert.deepStrictEqual(ctx.calls.filter((c) => c[0] === 'setMode'), [],
        'already in IQ — nothing to change');
    assert.strictEqual(engine().restoreMode, null, 'nothing to restore');
    for (const off of cleanups) off();
    engine().stop();
});

t('Stop puts the mode back, and only from IQ', () => {
    const eng = engine();
    eng.stop();
    eng.restoreMode = 'usb';
    eng.start();
    reset();
    const ctx = context();
    const { tree, cleanups } = render(IQPanel, {}, ctx);
    const stop = walk(tree).find((n) => n && n.props && n.props.children === 'Stop');
    assert.ok(stop, 'a running demodulator should offer Stop');
    stop.props.onClick();
    assert.deepStrictEqual(ctx.calls.filter((c) => c[0] === 'setMode'), [['setMode', 'usb']]);
    for (const off of cleanups) off();

    // If the operator has since chosen a mode themselves, that is the one they
    // want — the same rule the DRM panel follows.
    eng.stop();
    eng.restoreMode = 'usb';
    eng.start();
    reset();
    const ctx2 = context({ tuning: { frequency: 7_100_000, mode: 'am', bandwidthLow: -3000, bandwidthHigh: 3000 } });
    const out = render(IQPanel, {}, ctx2);
    walk(out.tree).find((n) => n && n.props && n.props.children === 'Stop').props.onClick();
    assert.deepStrictEqual(ctx2.calls.filter((c) => c[0] === 'setMode'), [],
        'the receiver was no longer where we put it');
    for (const off of out.cleanups) off();
    eng.stop();
});

t('running ducks the receiver, and only once the stream is quadrature', () => {
    const eng = engine();
    eng.stop();
    const player = context().player;
    // The engine holds the first player it was built with, so the duck is read
    // off that one rather than off a fresh stub.
    const own = eng.player;
    own.ducked = false;
    eng.setQuadrature(false);
    eng.start();
    assert.strictEqual(own.ducked, false,
        'ducked before the mode had arrived — that is the operator’s old audio');
    eng.setQuadrature(true);
    assert.strictEqual(own.ducked, true, 'IQ plays broadband noise; it has to be ducked');
    eng.stop();
    assert.strictEqual(own.ducked, false, 'a duck left on is a receiver gone silent for no reason');
    assert.ok(player, 'sanity');
});

t('it never releases a duck that was not its own', () => {
    // The player's duck is one flag that several things reach for — the
    // recorder's preview, the DRM panel, this. Asserting it false on a
    // transition this engine was not part of would silently bring the receiver's
    // own audio back up underneath whichever of them was using it.
    const eng = engine();
    eng.stop();
    const own = eng.player;
    own.ducked = true;
    eng.setQuadrature(false);
    eng.setQuadrature(true);
    assert.strictEqual(own.ducked, true, 'unducked something it had not ducked');
    eng.setQuadrature(false);
    assert.strictEqual(own.ducked, true, 'and again on the way back out');
    own.ducked = false;
});

t('every demodulator gets a row, and exactly one is the aimed one', () => {
    // The layout claim: survey and adjustment at once. Every demodulator gets a
    // row so you can see where they all are, and one of them is marked as the
    // one the picture is aimed at — which is a different question from which
    // rows are open.
    fresh();
    while (demodSettings().vfos.length < MAX_VFOS) addVfo();
    selectVfo(1);
    reset();
    const { tree, cleanups } = render(IQPanel, {}, context());
    const nodes = deep(tree);

    const rows = nodes.filter((n) => /^iq-vfo( |$)/.test(cls(n)));
    assert.strictEqual(rows.length, MAX_VFOS, `expected ${MAX_VFOS} rows, got ${rows.length}`);
    const active = rows.filter((n) => cls(n).includes('is-active'));
    assert.strictEqual(active.length, 1, 'the picture can only be aimed at one');
    // Each row names itself, so a line on the picture can be tied to a row.
    const names = nodes.filter((n) => cls(n) === 'iq-vfo__name').map((n) => words(n));
    assert.deepStrictEqual(names, VFO_LABELS.slice(0, MAX_VFOS));
    for (const off of cleanups) off();
});

t('a collapsed row keeps its level meter', () => {
    // The whole reason the meter is an underline on the head rather than a bar
    // in the body: the question you ask of a demodulator you are not editing is
    // whether anything is on it, and a meter that went away with the controls
    // would answer it only for the row that did not need asking.
    fresh();
    addVfo();
    toggleVfo(0);                    // 0 is not active, so this selects and opens it
    toggleVfo(0);                    // ...and this closes it
    assert.strictEqual(demodSettings().vfos[0].open, false, 'the row did not close');
    reset();
    const { tree, cleanups } = render(IQPanel, {}, context());
    const nodes = deep(tree);
    assert.strictEqual(nodes.filter((n) => cls(n) === 'iq-vfo__body').length, 1,
        'the closed row still drew its controls');
    // The shut row's audio meter is its bar; the open one shows the audio as
    // a spectrum in the same place — one audio reading a row, either way.
    assert.strictEqual(nodes.filter((n) => cls(n) === 'iq-vfo__level').length, 1,
        'the collapsed row lost its audio meter');
    assert.strictEqual(nodes.filter((n) => cls(n) === 'iq-vfo__audio').length, 1,
        'the open row has no audio spectrum');
    // And the signal meter with it: that one is the whole point of a collapsed
    // row, since it is the only reading left that says anything is arriving.
    assert.strictEqual(nodes.filter((n) => cls(n) === 'iq-vfo__signal').length, 2,
        'a row lost its signal meter when it was collapsed');
    for (const off of cleanups) off();
});

t('pan and mute are on every row, not only the open one', () => {
    // The two you reach for while juggling several — which of these am I
    // listening to, and in which ear. Having to select a demodulator before you
    // could silence it would be the wrong way round.
    fresh();
    addVfo();
    reset();
    const { tree, cleanups } = render(IQPanel, {}, context());
    const nodes = deep(tree);
    const mutes = nodes.filter((n) => cls(n).startsWith('iq-vfo__mute'));
    assert.strictEqual(mutes.length, 2, 'a row without a mute');
    const pans = nodes.filter((n) => cls(n) === 'iq-vfo__panbox');
    assert.strictEqual(pans.length, 2, 'a row without a pan control');
    for (const off of cleanups) off();
});

t('muting one row silences that one and selects nothing', () => {
    fresh();
    addVfo();
    selectVfo(1);
    reset();
    const { tree, cleanups } = render(IQPanel, {}, context());
    const mutes = deep(tree).filter((n) => cls(n).startsWith('iq-vfo__mute'));
    // The first row, which is not the one being edited.
    mutes[0].props.onClick();
    const st = demodSettings();
    assert.strictEqual(st.vfos[0].muted, true);
    assert.strictEqual(st.vfos[1].muted, false, 'it muted the wrong one');
    assert.strictEqual(st.active, 1, 'muting a row should not move the editor to it');
    for (const off of cleanups) off();
});

t('a row can be picked without changing anything on it', () => {
    fresh();
    addVfo();
    reset();
    const { tree, cleanups } = render(IQPanel, {}, context());
    const picks = deep(tree).filter((n) => cls(n) === 'iq-vfo__pick');
    assert.strictEqual(picks.length, 2);
    const before = JSON.stringify(demodSettings().vfos);
    picks[0].props.onClick();
    assert.strictEqual(demodSettings().active, 0);
    assert.strictEqual(JSON.stringify(demodSettings().vfos), before);
    for (const off of cleanups) off();
});

const deleteButtons = (tree) => deep(tree).filter((n) => cls(n) === 'iq-vfo__del');

t('the add button stops at the limit, and the last row cannot be deleted', () => {
    fresh();
    reset();
    let out = render(IQPanel, {}, context());
    assert.ok(deepWords(out.tree).includes('Add demodulator'), 'no way to add a second');
    // Present but refused, rather than absent: a control that comes and goes as
    // you add and remove is harder to aim at than one that greys out.
    let dels = deleteButtons(out.tree);
    assert.strictEqual(dels.length, 1);
    assert.strictEqual(dels[0].props.disabled, true, 'offered to remove the only demodulator');
    for (const off of out.cleanups) off();

    while (demodSettings().vfos.length < MAX_VFOS) addVfo();
    reset();
    out = render(IQPanel, {}, context());
    assert.ok(!deepWords(out.tree).includes('Add demodulator'), 'offered one past the limit');
    dels = deleteButtons(out.tree);
    assert.strictEqual(dels.length, MAX_VFOS, 'a row without a delete');
    assert.ok(dels.every((n) => n.props.disabled === false));
    for (const off of out.cleanups) off();
});

t('deleting from a row removes that row, open or not', () => {
    // On the head beside the mute rather than in the body, so a demodulator can
    // be got rid of without expanding it first — the same reason pan and mute
    // are there.
    fresh({ mode: 'usb' });
    addVfo();
    updateVfo(1, { mode: 'cwu' });
    addVfo();
    updateVfo(2, { mode: 'am' });
    selectVfo(2);
    updateVfo(0, { open: false });
    reset();
    const { tree, cleanups } = render(IQPanel, {}, context());
    const dels = deleteButtons(tree);
    assert.strictEqual(dels.length, 3);
    // The first row, which is collapsed and is not the one being edited.
    dels[0].props.onClick();
    const st = demodSettings();
    assert.strictEqual(st.vfos.length, 2);
    assert.deepStrictEqual(st.vfos.map((v) => v.mode), ['cwu', 'am'], 'it removed the wrong one');
    for (const off of cleanups) off();
});

t('pressing a marker on the picture picks that demodulator up', () => {
    fresh();
    addVfo();
    selectVfo(0);
    reset();
    const { tree, cleanups } = render(IQPanel, {}, context());
    const scope = walk(tree).find((n) => n && n.props && typeof n.props.onPick === 'function');
    assert.ok(scope, 'the picture is not wired to pick');
    // It is handed every demodulator, which is what lets it draw and hit-test
    // all of them rather than only the one being edited.
    assert.strictEqual(scope.props.vfos.length, 2);
    assert.strictEqual(scope.props.active, 0);
    scope.props.onPick(1);
    assert.strictEqual(demodSettings().active, 1);
    for (const off of cleanups) off();
});

t('the minimal view swaps the shared picture for one per row', () => {
    // Ninety-six pixels of shared spectrum is the first thing that has to go
    // when the dock column has something else in it — but aiming a demodulator
    // at a passband you cannot see is the state this panel exists to get an
    // operator out of, so what replaces it is a picture per row and not
    // nothing.
    fresh();
    addVfo();
    addVfo();
    reset();
    const full = render(IQPanel, { minimal: false }, context());
    const wide = deep(full.tree);
    assert.strictEqual(wide.filter((n) => cls(n) === 'iq-scope').length, 1,
        'the full view lost its shared picture');
    assert.strictEqual(wide.filter((n) => cls(n) === 'iq-vfo__strip').length, 0,
        'the full view drew per-row strips as well as the shared picture');
    for (const off of full.cleanups) off();

    reset();
    const small = render(IQPanel, { minimal: true }, context());
    const thin = deep(small.tree);
    assert.strictEqual(thin.filter((n) => cls(n) === 'iq-scope').length, 0,
        'the minimal view kept the shared picture');
    const strips = thin.filter((n) => cls(n) === 'iq-vfo__strip');
    assert.strictEqual(strips.length, 3, 'every row should have a strip of its own');
    // As tall as the header above it, which before a measurement arrives is the
    // fallback — never zero, or the canvas would be sized to nothing.
    for (const strip of strips) {
        assert.ok(/^\d+px$/.test(strip.props.style.height) && strip.props.style.height !== '0px',
            `a strip was sized ${strip.props.style.height}`);
    }
    for (const off of small.cleanups) off();
});

t('every row offers a squelch, and says when it is off', () => {
    fresh();
    reset();
    const { tree, cleanups } = render(IQPanel, {}, context());
    const text = deepWords(tree);
    assert.ok(text.includes('Squelch'), 'the open row has no squelch control');
    assert.ok(text.includes('Off'), 'a squelch at the floor should read as off');
    for (const off of cleanups) off();

    // And it survives the minimal view: a squelch is set while listening, which
    // is the test that view applies.
    fresh({ squelchDb: -45 });
    reset();
    const min = render(IQPanel, { minimal: true }, context());
    assert.ok(deepWords(min.tree).includes('-45 dBFS')
        || deepWords(min.tree).includes('−45 dBFS'),
        `the threshold is not shown: ${deepWords(min.tree).slice(0, 400)}`);
    for (const off of min.cleanups) off();
});

t('going minimal shuts every row', () => {
    // The rows are most of the panel's height, so trimming the gain and the
    // prose off each of them and leaving all of them expanded would answer
    // "show me less of this" with the smaller half of it.
    fresh();
    addVfo();
    reset();
    const full = render(IQPanel, { minimal: false }, context());
    for (const off of full.cleanups) off();
    assert.ok(demodSettings().vfos.every((v) => v.open), 'the rows should have started open');

    // The same panel, told to go minimal — the hook state is not reset, so this
    // is a change of prop rather than a fresh mount.
    const small = render(IQPanel, { minimal: true }, context());
    for (const off of small.cleanups) off();
    assert.ok(demodSettings().vfos.every((v) => v.open === false),
        'switching to the minimal view left rows open');
});

t('coming back out of minimal opens the row that is selected', () => {
    // The other direction of the same toggle. Only the selected row: it is the
    // one the picture is aimed at and the one every other control acts on, so
    // it is the row somebody is coming back for — and reopening all of them
    // would restore a state nobody asked to have restored.
    fresh();
    addVfo();
    addVfo();
    selectVfo(1);
    collapseVfos();
    reset();
    const small = render(IQPanel, { minimal: true }, context());
    for (const off of small.cleanups) off();

    const full = render(IQPanel, { minimal: false }, context());
    for (const off of full.cleanups) off();
    const open = demodSettings().vfos.map((v) => v.open);
    assert.deepStrictEqual(open, [false, true, false],
        `only the selected row should have opened: ${open.join(', ')}`);
});

t('opening the selected row changes nothing else', () => {
    fresh({ squelchDb: -30 });
    addVfo();
    selectVfo(0);
    collapseVfos();
    const after = expandActiveVfo();
    assert.strictEqual(after.active, 0, 'opening a row changed which one is selected');
    assert.deepStrictEqual(after.vfos.map((v) => v.open), [true, false]);
    assert.strictEqual(after.vfos[0].squelchDb, -30);
    // Idempotent, so returning to a panel that is already open is not a write.
    assert.strictEqual(expandActiveVfo(), after);
});

t('a panel that mounts minimal leaves the rows as they were', () => {
    // The other half of the rule, and the one that needs the ref: this panel is
    // unmounted and remounted whenever its section is collapsed, moved between
    // docks, or drawn a second time in a floating window. Shutting the rows on
    // the state rather than on the change would undo an operator's choice every
    // time they folded the dock away.
    fresh();
    addVfo();
    reset();
    const { cleanups } = render(IQPanel, { minimal: true }, context());
    for (const off of cleanups) off();
    assert.ok(demodSettings().vfos.every((v) => v.open),
        'a remount in the minimal view shut rows that were open');
});

t('collapsing the rows leaves everything else alone', () => {
    fresh({ mode: 'cwu', squelchDb: -30 });
    addVfo();
    selectVfo(1);
    const after = collapseVfos();
    assert.ok(after.vfos.every((v) => v.open === false), 'a row was left open');
    assert.strictEqual(after.active, 1, 'collapsing changed which row is selected');
    assert.strictEqual(after.vfos[0].mode, 'cwu');
    assert.strictEqual(after.vfos[0].squelchDb, -30);
    // Idempotent, so a second minimal press is not a second write.
    assert.strictEqual(collapseVfos(), after);
});

t('the signal meter spans a stream\'s worth of range, and clamps', () => {
    // One scale for the meter and the threshold that is marked on it, or the
    // mark could only ever travel part of the bar.
    assert.strictEqual(SIGNAL_FLOOR_DB, SQUELCH_OFF,
        'the meter and the squelch must share a floor');
    assert.strictEqual(signalMeter(0), 1, 'a full-scale signal should fill the meter');
    assert.strictEqual(signalMeter(SIGNAL_FLOOR_DB), 0, 'the floor should be empty');
    assert.strictEqual(signalMeter(SIGNAL_FLOOR_DB / 2), 0.5, 'the scale should be linear in dB');
    // Off either end, and off the end of the *squelch* range in particular:
    // a threshold below the meter's floor is drawn as a mark on it.
    assert.strictEqual(signalMeter(20), 1);
    assert.strictEqual(signalMeter(SQUELCH_OFF), 0);
    // And nothing to read is an empty meter rather than a NaN width.
    for (const nothing of [null, undefined, NaN, 'loud']) {
        assert.strictEqual(signalMeter(nothing), 0, `${nothing} was not read as empty`);
    }
});

t('an open row names its two meters and their unit; a closed one does not', () => {
    // Six collapsed rows are a glance down a column and six pairs of labels
    // would be text where the point was that there is none. An open row is
    // being worked on, and a bar whose units nobody can name is a bar nobody
    // can act on.
    fresh();
    addVfo();
    toggleVfo(0);
    toggleVfo(0);                    // row 0 closed, row 1 open
    reset();
    const { tree, cleanups } = render(IQPanel, {}, context());
    const names = deep(tree).filter((n) => cls(n) === 'iq-vfo__meter-name').map((n) => words(n));
    assert.deepStrictEqual(names, ['Signal', 'Audio'],
        `the open row should name both meters and the closed one neither: ${names.join(', ')}`);
    // And the unit with them, even before the receiver has produced a reading.
    const vals = deep(tree).filter((n) => cls(n) === 'iq-vfo__meter-val').map((n) => words(n));
    assert.deepStrictEqual(vals, ['—', '—'],
        `a meter with nothing to read should say so: ${vals.join(', ')}`);
    for (const off of cleanups) off();
});

t('the squelch puts a mark on the signal meter, and only when it is set', () => {
    fresh();
    reset();
    const off = render(IQPanel, {}, context());
    const marks = (tree) => deep(tree).filter((n) => n.type === 'b'
        && n.props && n.props.style && n.props.style.left !== undefined);
    assert.strictEqual(marks(off.tree).length, 0, 'an unset squelch drew a threshold mark');
    for (const c of off.cleanups) c();

    fresh({ squelchDb: -30 });
    reset();
    const on = render(IQPanel, {}, context());
    const drawn = marks(on.tree);
    assert.strictEqual(drawn.length, 1, 'a set squelch drew no threshold mark');
    // On the meter's scale and not the slider's, or the mark would stand
    // somewhere other than the level it is a threshold for.
    assert.strictEqual(drawn[0].props.style.left, `${signalMeter(-30) * 100}%`);
    for (const c of on.cleanups) c();
});

// ── one colour each ─────────────────────────────────────────────────────────
//
// Raising MAX_VFOS is a one-line change everywhere except here: a demodulator
// whose --iq-vfo-N is not defined draws its marker and its passband in the
// canvas default, which on this picture is black on near-black — a demodulator
// that is running, is audible, and cannot be seen or picked up. Nothing else in
// the tree would notice.

t('every demodulator slot has a colour, in both themes', () => {
    const fs = require('fs');
    const path = require('path');
    const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'styles.css'), 'utf8');

    for (let i = 1; i <= MAX_VFOS; i++) {
        const hits = [...css.matchAll(new RegExp(`--iq-vfo-${i}:\\s*([^;]+);`, 'g'))]
            .map((m) => m[1].trim());
        assert.strictEqual(hits.length, 2,
            `--iq-vfo-${i} is defined ${hits.length} times; want one per theme`);
    }
    // And nothing past the limit, which would be a colour nothing can reach.
    assert.strictEqual(css.includes(`--iq-vfo-${MAX_VFOS + 1}:`), false,
        'a colour defined for a demodulator that cannot exist');
});

t('the demodulators go into columns when the panel is wide, three at most', () => {
    // Read from the stylesheet because it is all there is: the layout is a
    // grid rule, with no measuring in JS to test instead.
    const css = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'styles.css'), 'utf8');
    const rule = (sel) => {
        const m = css.match(new RegExp(`(^|\\n)${sel.replace('.', '\\.')}\\s*\\{([^}]*)\\}`));
        return m ? m[2] : '';
    };
    const list = rule('.iq-vfos');
    assert.ok(/display:\s*grid/.test(list), 'the rows are not a grid');
    // auto-fit, so one demodulator keeps the whole width; at least 300px a
    // column; no more than a third of the width, so three is the most; and
    // min(100%, …) so a narrow dock stays one column rather than overflowing.
    assert.ok(/repeat\(auto-fit,/.test(list), `columns: ${list}`);
    assert.ok(/min\(100%,\s*max\(300px,\s*calc\(\(100% - 8px\) \/ 3\)\)\)/.test(list), `column width: ${list}`);
    assert.ok(/align-items:\s*start/.test(list), 'an open row would stretch its neighbours');
    // The add button is a whole row, not a fourth column.
    assert.ok(/grid-column:\s*1 \/ -1/.test(rule('.iq-add')), 'the add button sits in a column');
});

t('no two demodulators share a colour', () => {
    const fs = require('fs');
    const path = require('path');
    const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'styles.css'), 'utf8');
    // Two per slot, in source order: the dark theme's block comes first and the
    // light one after it, so the odd and even picks are the two themes.
    const dark = [];
    const light = [];
    for (let i = 1; i <= MAX_VFOS; i++) {
        const hits = [...css.matchAll(new RegExp(`--iq-vfo-${i}:\\s*([^;]+);`, 'g'))]
            .map((m) => m[1].trim().toLowerCase());
        dark.push(hits[0]);
        light.push(hits[1]);
    }
    assert.strictEqual(new Set(dark).size, MAX_VFOS, `repeated dark colour: ${dark.join(' ')}`);
    assert.strictEqual(new Set(light).size, MAX_VFOS, `repeated light colour: ${light.join(' ')}`);
});

t('the canvas has a fallback for every slot', () => {
    // Read before the stylesheet has resolved, which is a real moment on a cold
    // load. One short of the limit is the last demodulator drawn in whatever
    // colour the modulo lands on — its neighbour's.
    assert.ok(VFO_FALLBACK.length >= MAX_VFOS,
        `${VFO_FALLBACK.length} fallbacks for ${MAX_VFOS} demodulators`);
    assert.strictEqual(new Set(VFO_FALLBACK.slice(0, MAX_VFOS)).size, MAX_VFOS,
        'two demodulators would fall back to the same colour');
});

// ── where it lives ──────────────────────────────────────────────────────────

t('the panel ships collapsed, not hidden, in the left dock', () => {
    const entry = PANEL_BY_ID.iqdemod;
    assert.ok(entry, 'no iqdemod entry in the panel registry');
    assert.strictEqual(entry.dock, 'left');
    // Collapsed rather than open: the body costs a dock column that has more to
    // show than room to show it, and nothing here runs until Start is pressed.
    assert.strictEqual(entry.defaultOpen, false);
    // But not hidden, which is the part that matters. A closed section still
    // draws its header, so the panel is found by reading the dock; hidden would
    // take the Layout panel to get back, and this is the only entry point to
    // browser-side demodulation.
    assert.notStrictEqual(entry.defaultHidden, true);
});

t('the panel is in the Decode group', () => {
    const group = GROUPS.find((g) => g.id === 'decode');
    assert.ok(group, 'no Decode group');
    assert.ok(group.panels.includes('iqdemod'),
        `Decode holds ${group.panels.join(', ')}`);
    // In exactly one group, or the phone's tab bar lists it twice.
    const homes = GROUPS.filter((g) => g.panels.includes('iqdemod')).map((g) => g.id);
    assert.deepStrictEqual(homes, ['decode']);
});

console.log(`\n${pass} passed`);
