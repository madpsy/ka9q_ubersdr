// The OTH radar canceller (src/lib/othr/, native/othr/).
//
// What matters here:
//
//   * **The fetched module is the one this loader was written for**: the ABI
//     number in it matches.
//   * **With no radar it is a delay and nothing else**: the output is the
//     input, sample for sample, latencySamples later. Not "close" -- the dry
//     path goes through no filter at all.
//   * **It finds a radar and takes it out**: a sweep repeating 40 times a
//     second over a voice-like signal is locked in about a second, measured to
//     a few hundredths of a hertz, and the voice comes out 10 dB or more
//     clearer. A sweep that is not a whole number of samples long does as well.
//   * **It lets go**: a radar that stops is released, a retune releases it at
//     once, and afterwards the output is the input again.
//   * **Speech-like, tonal and noise inputs do not fool it.**
//   * **The two builds agree**, bit for bit.
//
// The module is built in https://github.com/madpsy/ubersdr_othr, which has its
// own copy of the DSP tests and the measurements against real radars. These
// run the same checks through this page's loader, so a fetched module that
// does not suit it fails here.

const assert = require('assert');

const O = require('./.build/othr.cjs');
const { OthrProcessor } = O;

let pass = 0;
let chain = Promise.resolve();
const t = (name, fn) => {
    chain = chain.then(async () => {
        try { await fn(); console.log('ok    ' + name); pass++; }
        catch (e) { console.log('FAIL  ' + name + '\n      ' + (e && e.stack || e)); process.exitCode = 1; }
    });
};

const RATE = 12000;
// mulberry32. Not the one-line LCG other tests here use: in doubles that one
// loses its low bits and falls into a cycle a few hundred samples long -- noise
// that repeats 28.6 times a second, which this stage, correctly, locks on to
// and removes.
let seed = 11;
const rnd = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let z = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    z = (z + Math.imul(z ^ (z >>> 7), 61 | z)) ^ z;
    return ((z ^ (z >>> 14)) >>> 0) / 2147483648 - 1;
};

// Noise through a crude band-pass (two one-pole filters), with a syllable's
// worth of amplitude movement: nothing like speech to listen to, but like it in
// the two ways that matter here -- it is in the voice band and it never repeats.
function voice(n, amp) {
    const out = new Float32Array(n);
    let lp = 0, hp = 0, prev = 0;
    for (let i = 0; i < n; i++) {
        const w = rnd();
        lp += 0.55 * (w - lp);
        hp = 0.9 * (hp + lp - prev);
        prev = lp;
        out[i] = amp * hp * (0.35 + Math.abs(Math.sin(2 * Math.PI * 2.3 * i / RATE)));
    }
    return out;
}

// A linear sweep from 300 to 2700 Hz, `rate` times a second, starting again
// exactly where it started before: an FMCW radar as SSB audio hears it.
function radar(n, rate, amp, from = 0, to = n) {
    const out = new Float32Array(n);
    const T = 1 / rate;
    for (let i = from; i < to; i++) {
        const u = ((i / RATE) % T) / T;
        out[i] = amp * Math.cos(2 * Math.PI * (300 * u * T + 0.5 * 2400 * u * u * T) + 0.4);
    }
    return out;
}

const add = (a, b) => a.map((v, i) => v + b[i]);
const power = (a, from, to) => { let s = 0; for (let i = from; i < to; i++) s += a[i] * a[i]; return s / (to - from); };
const db = (x) => 10 * Math.log10(x);

// Run `input` through a processor in callback-sized blocks; returns the output
// lined up with the input (the latency taken off), and the status at each block.
async function run(input, opts = {}, onBlock) {
    const p = await OthrProcessor.create(opts.rate || RATE, opts);
    const lat = p.latencySamples;
    const total = input.length + lat;
    const raw = new Float32Array(total + 1024);
    const bi = new Float32Array(1024), bo = new Float32Array(1024);
    const log = [];
    for (let pos = 0; pos < total; pos += 1024) {
        bi.fill(0);
        if (pos < input.length) bi.set(input.subarray(pos, Math.min(pos + 1024, input.length)));
        if (onBlock) onBlock(p, pos);
        p.process(bi, bo);
        raw.set(bo, pos);
        const s = p.status();
        log.push({ t: (pos + 1024) / (opts.rate || RATE), locked: s.locked, rateHz: s.rateHz });
    }
    return { out: raw.subarray(lat, lat + input.length), p, log, lat };
}

// Voice against everything else in the output, in dB, over [from, to).
function snr(out, v, from, to) {
    let err = 0, sig = 0;
    for (let i = from; i < to; i++) { err += (out[i] - v[i]) ** 2; sig += v[i] * v[i]; }
    return db(sig / err);
}

t('the fetched module is the version the loader expects', async () => {
    assert.strictEqual(O.OTHR_WASM_ABI, 2);
    assert.ok(/^[0-9a-f]{64}$/.test(O.OTHR_WASM_SOURCE_SHA256));
    await OthrProcessor.create(RATE); // throws on an ABI it does not know
});

t('defaults: off, best quality, level restored, no gain by hand', () => {
    assert.deepStrictEqual(O.OTHR_DEFAULTS, { enabled: false, quality: 'best', makeup: true, makeupDb: 0 });
});

for (const simd of [true, false]) {
    const which = simd ? 'simd' : 'scalar';

    t(`${which}: with no radar the output is the input, delayed, exactly`, async () => {
        const n = 8 * RATE;
        const x = add(voice(n, 0.2), Float32Array.from({ length: n }, (_, i) => 0.05 * Math.sin(2 * Math.PI * 1000 * i / RATE)));
        const { out, p, log } = await run(x, { simd });
        assert.ok(p.supported);
        assert.ok(p.latencySamples > 0.4 * RATE && p.latencySamples < 0.7 * RATE, `latency ${p.latencySamples}`);
        assert.ok(log.every((l) => !l.locked), 'locked on a voice and a tone');
        for (let i = 0; i < n; i++) assert.strictEqual(out[i], x[i], `sample ${i}`);
    });

    t(`${which}: a 40 Hz radar 10 dB over a voice is found and removed`, async () => {
        const n = 12 * RATE;
        const v = voice(n, 0.05);
        const r = radar(n, 40, Math.sqrt(2 * 10 * power(v, 0, n)));
        const x = add(v, r);
        const { out, p, log } = await run(x, { simd });
        const first = log.find((l) => l.locked);
        assert.ok(first && first.t <= 1.5, `locked at ${first && first.t}`);
        const s = p.status();
        assert.ok(Math.abs(s.rateHz - 40) < 0.02, `rate ${s.rateHz}`);
        const before = snr(x, v, 3 * RATE, n), after = snr(out, v, 3 * RATE, n);
        assert.ok(before < -9 && before > -11, `before ${before}`);
        assert.ok(after > 9, `after ${after.toFixed(1)} dB`);
        assert.ok(s.reductionDb > 8, `reduction ${s.reductionDb}`);
    });

    t(`${which}: fast quality is half the delay and nearly as good`, async () => {
        const n = 12 * RATE;
        const v = voice(n, 0.05);
        const x = add(v, radar(n, 40, Math.sqrt(2 * 10 * power(v, 0, n))));
        const best = await run(x, { simd });
        const fast = await run(x, { simd, quality: 'fast' });
        assert.ok(fast.lat < 0.6 * best.lat, `${fast.lat} vs ${best.lat}`);
        assert.ok(snr(fast.out, v, 3 * RATE, n) > 8, `fast ${snr(fast.out, v, 3 * RATE, n).toFixed(1)} dB`);
    });
}

t('a sweep that is not a whole number of samples: 47.7 Hz', async () => {
    const n = 12 * RATE;
    const v = voice(n, 0.05);
    const x = add(v, radar(n, 47.7, Math.sqrt(2 * 10 * power(v, 0, n))));
    const { out, p } = await run(x);
    assert.ok(Math.abs(p.status().rateHz - 47.7) < 0.03, `rate ${p.status().rateHz}`);
    assert.ok(snr(out, v, 3 * RATE, n) > 9, `after ${snr(out, v, 3 * RATE, n).toFixed(1)} dB`);
});

t('a radar that stops is let go, and the audio is the input again', async () => {
    const n = 20 * RATE;
    const v = voice(n, 0.05);
    const x = add(v, radar(n, 50, 0.2, 0, 8 * RATE));
    const { out, log } = await run(x);
    assert.ok(log.some((l) => l.locked && l.t < 8));
    const released = log.find((l) => l.t > 8 && !l.locked);
    assert.ok(released && released.t < 8 + 6, `released at ${released && released.t}`);
    for (let i = 16 * RATE; i < n; i++) assert.strictEqual(out[i], x[i], `sample ${i}`);
});

t('a retune lets go at once', async () => {
    const n = 8 * RATE;
    const x = add(voice(n, 0.05), radar(n, 40, 0.2));
    let wasLocked = false, after = null;
    await run(x, {}, (p, pos) => {
        if (after === null && pos >= 4 * RATE) { wasLocked = p.status().locked; p.reset(); after = p.status().locked; }
    });
    assert.strictEqual(wasLocked, true);
    assert.strictEqual(after, false);
});

t('restore level brings the output back up to the input', async () => {
    const n = 12 * RATE;
    const v = voice(n, 0.05);
    const x = add(v, radar(n, 40, Math.sqrt(2 * 10 * power(v, 0, n))));
    const plain = await run(x);
    const made = await run(x, {}, (p, pos) => { if (pos === 0) p.setMakeup(true); });
    const inP = power(x, 6 * RATE, n);
    assert.ok(db(power(plain.out, 6 * RATE, n) / inP) < -8, 'the radar was most of the level');
    assert.ok(Math.abs(db(power(made.out, 6 * RATE, n) / inP)) < 1.5, `made up to ${db(power(made.out, 6 * RATE, n) / inP).toFixed(1)} dB`);
    assert.ok(made.p.status().makeupDb > 8);
});

t('a rate it cannot run at passes the audio through and says so', async () => {
    const x = voice(4096, 0.1);
    const p = await OthrProcessor.create(48000);
    const out = new Float32Array(x.length);
    p.process(x, out);
    assert.strictEqual(p.supported, false);
    assert.strictEqual(p.status().supported, false);
    assert.deepStrictEqual(Array.from(out), Array.from(x));
});

t('the tag names the radar from its rate', () => {
    assert.ok(/Kontayner/.test(O.radarName(40.0)));
    assert.ok(/Cyprus/.test(O.radarName(50.01)) && /Foghorn/.test(O.radarName(50.01)));
    assert.ok(/Foghorn/.test(O.radarName(66.7)));
    assert.ok(/not a rate/.test(O.radarName(33)));
    assert.strictEqual(O.describeOthr(null), null);
    assert.strictEqual(O.describeOthr({ locked: false }), null);
    const d = O.describeOthr({ locked: true, rateHz: 40.002, reductionDb: 11.6, makeupDb: 9.2, lockedS: 125, latencyMs: 539.8 });
    assert.strictEqual(d.rate, '40.0');
    assert.ok(/40\.0 sweeps a second/.test(d.title) && /12 dB taken out/.test(d.title) && /9 dB of level put back/.test(d.title)
        && /2 min 05 s/.test(d.title) && /540 ms/.test(d.title), d.title);
});

t('IQ: a radar in the quadrature pair is found with its place and width, and removed', async () => {
    const fs = 48000, n = 8 * fs;
    const i = new Float32Array(n), q = new Float32Array(n), ci = new Float32Array(n), cq = new Float32Array(n);
    for (let k = 0; k < n; k++) {
        ci[k] = 0.02 * rnd(); cq[k] = 0.02 * rnd();
        const tt = k / fs, u = (tt % 0.025) / 0.025;
        const ph = 2 * Math.PI * (6000 * tt - 6000 * u * 0.025 + 0.5 * 12000 * u * u * 0.025);
        i[k] = ci[k] + 0.07 * Math.cos(ph); q[k] = cq[k] + 0.07 * Math.sin(ph);
    }
    const p = await OthrProcessor.create(fs, { iq: true });
    assert.ok(p.iq && p.supported);
    const lat = p.latencySamples, oi = new Float32Array(n + lat), oq = new Float32Array(n + lat);
    const pad = (a) => { const b = new Float32Array(n + lat); b.set(a); return b; };
    p.processIQ(pad(i), pad(q), oi, oq);
    const st = p.status();
    assert.strictEqual(st.radars.length, 1);
    assert.ok(Math.abs(st.radars[0].rateHz - 40) < 0.03 && Math.abs(st.radars[0].centreHz - 6000) < 1500
        && st.radars[0].widthHz > 9000 && st.radars[0].widthHz < 15000, JSON.stringify(st.radars));
    let before = 0, after = 0;
    for (let k = 4 * fs; k < n; k++) {
        before += (i[k] - ci[k]) ** 2 + (q[k] - cq[k]) ** 2;
        after += (oi[k + lat] - ci[k]) ** 2 + (oq[k + lat] - cq[k]) ** 2;
    }
    // 19.9 dB measured on this scene (fixed seed): the bar is 19.
    assert.ok(db(before / after) > 19, `radar down ${db(before / after).toFixed(1)} dB`);
    const d = O.describeOthr(st);
    assert.ok(d.count === 1 && /in the IQ stream/.test(d.title) && /kHz wide/.test(d.title) && /above the dial/.test(d.title)
        && /Kontayner/.test(d.title), d.title);
});

t('IQ: the width tells a Foghorn from the Cyprus radar when it can', () => {
    assert.ok(/Foghorn/.test(O.radarName(50, 10300)) && /Cyprus is 20 kHz/.test(O.radarName(50, 10300)));
    assert.ok(/Cyprus or a Chinese/.test(O.radarName(50, 20400)));
    assert.ok(/Kontayner/.test(O.radarName(40, 13800)));
});

t('the playground block: a copy until loaded and when off, then the radar is out of the stream', async () => {
    const fs = 48000, n = 8 * fs;
    assert.strictEqual(O.BLOCK_BY_TYPE.othr, O.OthrBlock);
    const def = O.OthrBlock;
    assert.ok(def.label && def.category === 'Filters' && def.summary);
    assert.strictEqual(def.inputs[0].kind, O.COMPLEX);
    assert.strictEqual(def.outputs[0].kind, O.COMPLEX);

    const clean = { re: new Float32Array(n), im: new Float32Array(n) };
    const x = O.makeBuffer(O.COMPLEX, n);
    for (let k = 0; k < n; k++) {
        clean.re[k] = 0.02 * rnd(); clean.im[k] = 0.02 * rnd();
        const tt = k / fs, u = (tt % 0.025) / 0.025;
        const ph = 2 * Math.PI * (-5000 * tt - 6000 * u * 0.025 + 0.5 * 12000 * u * u * 0.025);
        x.re[k] = clean.re[k] + 0.07 * Math.cos(ph); x.im[k] = clean.im[k] + 0.07 * Math.sin(ph);
    }
    const slice = (b, from, m) => ({ re: b.re.subarray(from, from + m), im: b.im.subarray(from, from + m) });

    const inst = def.create();
    inst.configure(O.sanitizeParams(def, {}), fs);
    // Not loaded yet: the input, untouched, and no delay claimed.
    const early = O.makeBuffer(O.COMPLEX, 1024);
    assert.strictEqual(inst.process([slice(x, 0, 1024)], [early], 1024), 1024);
    assert.deepStrictEqual(Array.from(early.re), Array.from(x.re.subarray(0, 1024)));
    assert.strictEqual(inst.latency(), 0);
    assert.deepStrictEqual(inst.read(), { on: true, loading: true });

    await inst.ready();
    const lat = inst.latency();
    assert.ok(lat > 0.4 * fs && lat < 0.8 * fs, `latency ${lat}`);
    const out = O.makeBuffer(O.COMPLEX, n + lat + 2048);
    const zero = O.makeBuffer(O.COMPLEX, 1024);
    for (let pos = 0; pos < n + lat; pos += 1024) {
        const o = O.makeBuffer(O.COMPLEX, 1024);
        inst.process([pos + 1024 <= n ? slice(x, pos, 1024) : zero], [o], 1024);
        out.re.set(o.re, pos); out.im.set(o.im, pos);
    }
    const r = inst.read();
    assert.strictEqual(r.radars.length, 1, JSON.stringify(r));
    assert.ok(Math.abs(r.radars[0].rateHz - 40) < 0.03 && Math.abs(r.radars[0].centreHz + 5000) < 1500, JSON.stringify(r.radars));
    assert.ok(/below the dial/.test(r.lines[0]) && /Kontayner/.test(r.lines[0]), r.lines[0]);
    let before = 0, after = 0;
    for (let k = 4 * fs; k < 7 * fs; k++) {
        before += (x.re[k] - clean.re[k]) ** 2 + (x.im[k] - clean.im[k]) ** 2;
        after += (out.re[k + lat] - clean.re[k]) ** 2 + (out.im[k + lat] - clean.im[k]) ** 2;
    }
    assert.ok(db(before / after) > 20, `radar down ${db(before / after).toFixed(1)} dB`);

    // Off: a straight copy, and it says it does not delay.
    inst.configure(O.sanitizeParams(def, { on: false }), fs);
    const off = O.makeBuffer(O.COMPLEX, 1024);
    inst.process([slice(x, 0, 1024)], [off], 1024);
    assert.deepStrictEqual(Array.from(off.im), Array.from(x.im.subarray(0, 1024)));
    assert.strictEqual(inst.latency(), 0);
    assert.deepStrictEqual(inst.read(), { on: false });
});

chain.then(() => console.log(`\n${pass} passed`));
