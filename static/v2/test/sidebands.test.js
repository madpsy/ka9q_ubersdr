// The sideband processing, held to the theory it is built on.
//
// Each test states the result it expects from first principles — the Hilbert
// transform's ideal response, the sideband identities of a carrier-referred
// double-sideband signal, maximum-ratio combining, the all-pass phase-difference
// network, a pole-zero notch's response, the squaring loop's recovery of a
// suppressed carrier, and envelope against synchronous detection — and checks
// the code against that number, not against what the code happened to do.
//
// Notation: once the carrier is at 0 Hz and 0°, the filtered signal is
// z = I + jQ. The upper sideband is U = I − H{Q} and the lower L = I + H{Q},
// where H is the Hilbert transform; a clean AM signal has Q = 0 and U = L = I.

const assert = require('assert');
const {
    QuadraturePair,
    SidebandNotch, SidebandSplitter, designHilbert, hilbertGain, hilbertHalfLength,
    SidebandJudge,
    DemodChain, PANS, binauralOf, binauralTitle, planFor,
    fftInPlace, hannWindow,
} = require('./.build/sidebands.cjs');

let pass = 0;
const t = (name, fn) => {
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + (e.stack || e.message)); process.exitCode = 1; }
};

const RATE = 12000;
const TWO_PI = 2 * Math.PI;
const dB = (x) => 20 * Math.log10(x);
const pdB = (x) => 10 * Math.log10(x);

// ── helpers ─────────────────────────────────────────────────────────────────

// Deterministic noise, so a failure reproduces.
function gauss(seed) {
    let s = seed >>> 0 || 1;
    const u = () => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return ((s >>> 1) + 0.5) / 0x80000000; };
    return () => Math.sqrt(-2 * Math.log(u())) * Math.cos(TWO_PI * u());
}

/**
 * The amplitude and phase of a real sinusoid at `f` in `x[from..to)`, by least
 * squares on cos and sin — exact for a pure tone whatever the window length.
 */
function fit(x, f, from = 0, to = x.length, rate = RATE) {
    let cc = 0; let ss = 0; let cs = 0; let xc = 0; let xs = 0;
    for (let n = from; n < to; n++) {
        const c = Math.cos((TWO_PI * f * n) / rate);
        const s = Math.sin((TWO_PI * f * n) / rate);
        cc += c * c; ss += s * s; cs += c * s;
        xc += x[n] * c; xs += x[n] * s;
    }
    const det = cc * ss - cs * cs;
    const a = (xc * ss - xs * cs) / det; // x ≈ a cos + b sin = A cos(ωn + φ)
    const b = (xs * cc - xc * cs) / det;
    return { amp: Math.hypot(a, b), phase: Math.atan2(-b, a) };
}

/** The complex amplitude of e^{j2πfn} in a complex signal, over [from, to). */
function fitComplex(re, im, f, from, to, rate = RATE) {
    let ar = 0; let ai = 0;
    for (let n = from; n < to; n++) {
        const c = Math.cos((TWO_PI * f * n) / rate);
        const s = Math.sin((TWO_PI * f * n) / rate);
        // (re + j im) · e^{−jωn}
        ar += re[n] * c + im[n] * s;
        ai += im[n] * c - re[n] * s;
    }
    const N = to - from;
    return Math.hypot(ar, ai) / N;
}

const wrapDeg = (r) => {
    let d = (r * 180) / Math.PI;
    while (d > 180) d -= 360;
    while (d <= -180) d += 360;
    return d;
};

const meanSq = (x, from = 0, to = x.length) => {
    let s = 0;
    for (let n = from; n < to; n++) s += x[n] * x[n];
    return s / (to - from);
};

/** Run a splitter over whole arrays, block by block; returns mono and ears. */
function split(I, Q, { weights = null, block = 240, ears = true } = {}) {
    const sp = new SidebandSplitter();
    sp.configure(RATE);
    if (weights) sp.weights(...weights);
    const n = I.length;
    const mono = new Float64Array(n);
    const L = new Float64Array(n);
    const R = new Float64Array(n);
    for (let at = 0; at < n; at += block) {
        const m = Math.min(block, n - at);
        sp.process(I.subarray(at, at + m), Q.subarray(at, at + m), null, null, m,
            mono.subarray(at, at + m), ears ? L.subarray(at, at + m) : null, ears ? R.subarray(at, at + m) : null);
    }
    return { mono, L, R, M: sp.latency };
}

/** A carrier-referred complex signal from a generator of { i, q } per sample. */
function signal(n, gen) {
    const I = new Float64Array(n);
    const Q = new Float64Array(n);
    for (let k = 0; k < n; k++) {
        const s = gen(k);
        I[k] = s.i;
        Q[k] = s.q;
    }
    return { I, Q };
}

/** Run a demodulator chain over a generator; returns mono and, if asked, the ears. */
function runChain(plan, gen, secs, { binaural = false, agc = false, block = 240 } = {}) {
    const chain = new DemodChain();
    chain.configure(plan, RATE);
    const total = Math.round(secs * RATE);
    const out = new Float32Array(total);
    const L = new Float32Array(total);
    const R = new Float32Array(total);
    const I = new Float32Array(block);
    const Q = new Float32Array(block);
    const log = [];
    for (let at = 0; at < total; at += block) {
        const len = Math.min(block, total - at);
        for (let k = 0; k < len; k++) {
            const s = gen((at + k) / RATE);
            I[k] = s.i;
            Q[k] = s.q;
        }
        const o = chain.process(I.subarray(0, len), Q.subarray(0, len), len, { agc, gain: 1, binaural });
        out.set(o.subarray(0, len), at);
        if (chain.stereo) {
            L.set(chain.outL.subarray(0, len), at);
            R.set(chain.outR.subarray(0, len), at);
        }
        const st = chain.ecssStatus;
        if (st) log.push({ t: at / RATE, state: st.state, hz: st.carrierHz, quality: st.quality, sidebands: st.sidebands });
    }
    return { out, L, R, log, chain };
}

// A programme with breadth: many tones, none of them steady enough in level to
// be a line on its own, spread over a broadcast's audio.
const PROGRAMME = [];
{
    let s = 7;
    const rnd = () => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return (s >>> 1) / 0x80000000; };
    for (let i = 0; i < 40; i++) PROGRAMME.push([200 + rnd() * 3800, rnd() * TWO_PI, 0.02 * (0.5 + rnd())]);
}
const programme = (tSec) => {
    let v = 0;
    for (const [f, p, a] of PROGRAMME) v += a * Math.cos(TWO_PI * f * tSec + p) * (0.6 + 0.4 * Math.sin(TWO_PI * 0.7 * tSec + p));
    return v;
};

// ── the Hilbert transform ───────────────────────────────────────────────────

t('Hilbert: the ideal taps, 2/(πm) on the odd ones and nothing on the even, under a window', () => {
    for (const rate of [12000, 24000, 48000]) {
        const M = hilbertHalfLength(rate);
        assert.strictEqual(M % 2, 1, `${rate}: M = ${M} is not odd`);
        const h = designHilbert(M, rate);
        let last = 1;
        for (let m = 1; m <= M; m++) {
            if (m % 2 === 0) assert.strictEqual(h[m], 0, `${rate}: even tap ${m} is ${h[m]}`);
            else {
                // Under a window falling from 1 at the centre: each odd tap is
                // the ideal one times a weight in (0, 1], smaller further out.
                const w = h[m] / (2 / (Math.PI * m));
                assert.ok(w > 0 && w <= 1 + 1e-12 && w <= last + 1e-12, `${rate}: tap ${m} weighted ${w}`);
                last = w;
            }
        }
        assert.ok(h[1] / (2 / Math.PI) > 0.999, `${rate}: the centre is windowed`);
    }
});

t('Hilbert: the other sideband rejected by (1−g)/(1+g), at least 90 dB from 150 Hz to near Nyquist', () => {
    // A type-III transform has exactly −90°, so the only error is in its
    // magnitude g; U = I − H{Q} then leaks (1 − g)/(1 + g) of the other side.
    for (const rate of [12000, 48000]) {
        const h = designHilbert(hilbertHalfLength(rate), rate);
        let worst = 0;
        let at = 0;
        for (let f = 150; f <= rate / 2 - 300; f += 7) {
            const g = hilbertGain(h, f, rate);
            const leak = Math.abs(1 - g) / (1 + g);
            if (leak > worst) { worst = leak; at = f; }
        }
        assert.ok(dB(worst) < -90, `${rate}: rejection only ${(-dB(worst)).toFixed(1)} dB at ${at} Hz`);
    }
});

t('Hilbert: limited to a band, the same transform below it and none above, at the same delay', () => {
    // (1 − cos ω_s m)/(πm) is the ideal transform of the band |f| < f_s. The
    // Kaiser window at β = 9 over 2M + 1 taps has a transition about
    // (A − 8)/(2.285·2M) rad wide, A ≈ 90 dB: under 300 Hz at 12 kHz.
    const M = hilbertHalfLength(RATE);
    for (const splitHz of [1500, 2500, 3500]) {
        const h = designHilbert(M, RATE, splitHz);
        for (let f = 150; f < splitHz - 300; f += 25) {
            const g = hilbertGain(h, f, RATE);
            assert.ok(Math.abs(g - 1) < 1e-3, `split ${splitHz}: gain ${g} at ${f} Hz, want 1`);
        }
        for (let f = splitHz + 300; f < RATE / 2 - 300; f += 25) {
            const g = hilbertGain(h, f, RATE);
            assert.ok(Math.abs(g) < 1e-3, `split ${splitHz}: gain ${g} at ${f} Hz, want 0`);
        }
        // Half way at the split itself: the ideal band edge, windowed.
        assert.ok(Math.abs(hilbertGain(h, splitHz, RATE) - 0.5) < 0.01, `split ${splitHz}: not −6 dB at the edge`);
    }
});

// ── the sideband identities ─────────────────────────────────────────────────

t('a clean AM signal (Q = 0) is the same in both sidebands and the mono: U = L = I', () => {
    const n = RATE;
    const { I, Q } = signal(n, (k) => ({ i: programme(k / RATE), q: 0 }));
    const { mono, L, R, M } = split(I, Q);
    for (let k = M; k < n; k++) {
        assert.ok(Math.abs(L[k] - I[k - M]) < 1e-12 && Math.abs(R[k] - I[k - M]) < 1e-12 && Math.abs(mono[k] - I[k - M]) < 1e-12,
            `sample ${k}: L ${L[k]}, R ${R[k]}, mono ${mono[k]} vs I ${I[k - M]}`);
    }
});

t('a tone on one sideband is in that ear alone, at twice I, and the other ear is 90 dB under it', () => {
    // e^{+jωt}: I = cos, Q = sin, H{sin} = −cos, so U = 2cos and L = 0.
    for (const [side, sign] of [['upper', 1], ['lower', -1]]) {
        for (const f of [300, 1000, 3000, 5000]) {
            const n = RATE;
            const w = (TWO_PI * f) / RATE;
            const { I, Q } = signal(n, (k) => ({ i: 0.1 * Math.cos(w * k), q: 0.1 * sign * Math.sin(w * k) }));
            const { L, R, M } = split(I, Q);
            const own = fit(sign > 0 ? R : L, f, 2 * M);
            const other = fit(sign > 0 ? L : R, f, 2 * M);
            assert.ok(Math.abs(own.amp - 0.2) < 2e-5, `${side} ${f} Hz: own ear ${own.amp}, want 0.2`);
            assert.ok(dB(other.amp / own.amp) < -90, `${side} ${f} Hz: other ear only ${(-dB(other.amp / own.amp)).toFixed(1)} dB down`);
        }
    }
});

t('the two ears averaged are the mono, exactly, whatever the signal', () => {
    const n = RATE;
    const g = gauss(3);
    const { I, Q } = signal(n, () => ({ i: g(), q: g() }));
    const { mono, L, R } = split(I, Q);
    for (let k = 0; k < n; k++) {
        assert.ok(Math.abs((L[k] + R[k]) / 2 - mono[k]) < 1e-12, `sample ${k}`);
    }
});

t('weighted, the mono is a·U + (1 − a)·L', () => {
    const n = 3 * RATE;
    const g = gauss(5);
    const { I, Q } = signal(n, () => ({ i: g(), q: g() }));
    const a = 0.8;
    const { mono, L, R } = split(I, Q, { weights: [a, a, 0] });
    // After the weights have glided in (0.25 s time constant, snapped at 1e-4).
    for (let k = 2.5 * RATE; k < n; k++) {
        const want = a * R[k] + (1 - a) * L[k];
        assert.ok(Math.abs(mono[k] - want) < 1e-9, `sample ${k}: ${mono[k]} vs ${want}`);
    }
});

t('two regions: each weight holds on its own side of the split', () => {
    // a = 0 above 2 kHz (the upper sideband shut out there), a half below.
    const n = 3 * RATE;
    const tones = [[1000, 1], [3000, 1]];
    const { I, Q } = signal(n, (k) => {
        let i = 0; let q = 0;
        for (const [f] of tones) { i += 0.1 * Math.cos((TWO_PI * f * k) / RATE); q += 0.1 * Math.sin((TWO_PI * f * k) / RATE); }
        return { i, q };
    });
    const { mono, M } = split(I, Q, { weights: [0.5, 0, 2000] });
    const from = 2.5 * RATE;
    // Below: a half of U = 2·0.1 → 0.1, as plain synchronous AM gives.
    const lo = fit(mono, 1000, from);
    assert.ok(Math.abs(lo.amp - 0.1) < 1e-4, `below the split: ${lo.amp}, want 0.1`);
    // Above: none of U, and U is all there is.
    const hi = fit(mono, 3000, from);
    assert.ok(dB(hi.amp / 0.1) < -70, `above the split the upper sideband is only ${(-dB(hi.amp / 0.1)).toFixed(1)} dB down`);
    assert.ok(M > 0);
});

// ── maximum-ratio combining ─────────────────────────────────────────────────

/**
 * An AM tone (on both sidebands, so in I only) with independent noise on each
 * side: complex noise at positive frequencies only is the upper sideband's,
 * at negative the lower's. Built as many random-phase lines across the band,
 * clear of the tone.
 */
function twoSidedNoise(n, nu, nl, toneHz = 1000) {
    const lines = [];
    const r = gauss(9);
    let s = 1;
    const u = () => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return (s >>> 1) / 0x80000000; };
    const clear = (f) => (Math.abs(f - toneHz) < 30 ? f + 60 : f);
    for (let i = 0; i < 300; i++) {
        // Each side its own lines, at their own frequencies and phases:
        // independent noise, not one noise twice.
        lines.push([clear(200 + u() * 3800), u() * TWO_PI, Math.abs(r()) + 0.2, clear(200 + u() * 3800), u() * TWO_PI]);
    }
    const norm = Math.sqrt(lines.reduce((a, l) => a + l[2] * l[2], 0));
    const tone = (k) => 0.1 * Math.cos((TWO_PI * toneHz * k) / RATE);
    return {
        tone,
        ...signal(n, (k) => {
            let i = tone(k); let q = 0;
            for (const [fu, pu, a, fl, pl] of lines) {
                const wu = (TWO_PI * fu * k) / RATE + pu;
                const wl = (TWO_PI * fl * k) / RATE + pl;
                // Upper: e^{+jωk}; lower: e^{−jω'k}.
                i += (nu * a * Math.cos(wu) + nl * a * Math.cos(wl)) / norm;
                q += (nu * a * Math.sin(wu) - nl * a * Math.sin(wl)) / norm;
            }
            return { i, q };
        }),
    };
}

/** Noise power left in `x` once the known tone, delayed by M, is taken out. */
function noiseOf(x, tone, M, from) {
    let s = 0;
    for (let k = from; k < x.length; k++) {
        const e = x[k] - tone(k - M);
        s += e * e;
    }
    return s / (x.length - from);
}

t('MRC: equal noise on both sides, the two together are 3 dB better than either', () => {
    // The programme adds in amplitude, independent noise in power.
    const n = 2 * RATE;
    const { I, Q, tone } = twoSidedNoise(n, 0.02, 0.02);
    const { mono, L, R, M } = split(I, Q);
    const from = M + 1000;
    const nU = noiseOf(R, tone, M, from);
    const nL = noiseOf(L, tone, M, from);
    const nM = noiseOf(mono, tone, M, from);
    // Against one side's noise: either, as they are equal.
    const gain = pdB((nU + nL) / 2 / nM);
    assert.ok(Math.abs(gain - 3.01) < 0.3, `gain ${gain.toFixed(2)} dB, want 3.01`);
});

t('MRC: unequal noise, a = N_L/(N_U + N_L) gives SNR_U + SNR_L, better than equal weights or either side', () => {
    const n = 3 * RATE;
    const { I, Q, tone } = twoSidedNoise(n, 0.06, 0.02);
    const plain = split(I, Q);
    const M = plain.M;
    const from = M + 1000;
    const nU = noiseOf(plain.R, tone, M, from);
    const nL = noiseOf(plain.L, tone, M, from);
    const a = nL / (nU + nL);
    const S = 0.1 * 0.1 / 2;
    const theory = pdB(S / nU + S / nL);
    const w = split(I, Q, { weights: [a, a, 0] });
    const nMrc = noiseOf(w.mono, tone, M, 2.5 * RATE);
    const got = pdB(S / nMrc);
    assert.ok(Math.abs(got - theory) < 0.3, `MRC ${got.toFixed(2)} dB, theory ${theory.toFixed(2)} dB`);
    const equal = pdB(S / noiseOf(plain.mono, tone, M, from));
    const best = pdB(S / Math.min(nU, nL));
    assert.ok(got > equal + 1 && got > best + 0.5, `MRC ${got.toFixed(2)}, equal ${equal.toFixed(2)}, best side ${best.toFixed(2)}`);
});

// ── the quadrature pair ─────────────────────────────────────────────────────

/** Steady-state response of the pair to a tone: amplitudes and R − L phase. */
function pairAt(f, sign = 1) {
    const n = Math.round(1.5 * RATE);
    const x = new Float64Array(n);
    for (let k = 0; k < n; k++) x[k] = 0.5 * Math.cos((TWO_PI * f * k) / RATE);
    const L = new Float64Array(n);
    const R = new Float64Array(n);
    const qp = new QuadraturePair();
    for (let at = 0; at < n; at += 256) {
        const m = Math.min(256, n - at);
        qp.process(x.subarray(at, at + m), L.subarray(at, at + m), R.subarray(at, at + m), m, sign);
    }
    const from = RATE / 2;
    const l = fit(L, f, from);
    const r = fit(R, f, from);
    return { l: l.amp, r: r.amp, lead: wrapDeg(r.phase - l.phase) };
}

t('quadrature pair: 90° apart, ±0.7°, and both all-pass, from 8 Hz to the top of the audio', () => {
    // The Niemitalo network is equiripple in its phase difference, ±0.70°
    // over 0.0006–0.4994 of the rate.
    for (let f = 8; f < RATE / 2 - 8; f *= 1.15) {
        const p = pairAt(f);
        assert.ok(Math.abs(p.lead - 90) < 0.71, `${f.toFixed(0)} Hz: ${p.lead.toFixed(2)}°`);
        assert.ok(Math.abs(dB(p.l / 0.5)) < 0.001 && Math.abs(dB(p.r / 0.5)) < 0.001,
            `${f.toFixed(0)} Hz: levels ${dB(p.l / 0.5).toFixed(4)} / ${dB(p.r / 0.5).toFixed(4)} dB`);
    }
});

t('quadrature pair: the sign says which ear leads, and a change of it is a glide', () => {
    assert.ok(Math.abs(pairAt(700, 1).lead - 90) < 0.7, 'sign +1: the right ear should lead');
    assert.ok(Math.abs(pairAt(700, -1).lead + 90) < 0.7, 'sign −1: the left ear should lead');
    // Ramped across one block: the right ear passes through zero, never jumps.
    const n = 512;
    const x = new Float64Array(n);
    for (let k = 0; k < n; k++) x[k] = Math.cos((TWO_PI * 700 * k) / RATE);
    const qp = new QuadraturePair();
    const L = new Float64Array(n);
    const R = new Float64Array(n);
    qp.process(x.subarray(0, 256), L.subarray(0, 256), R.subarray(0, 256), 256, 1, 1);
    qp.process(x.subarray(256), L.subarray(256), R.subarray(256), 256, 1, -1);
    const maxStep = (TWO_PI * 700) / RATE + 2 / 256 + 1e-3;
    for (let k = 200; k < n; k++) assert.ok(Math.abs(R[k] - R[k - 1]) < maxStep, `a jump at ${k}`);
});

// ── the one-sided notch ─────────────────────────────────────────────────────

/** A complex signal through a notch aimed at `aimHz`. */
function notchRun(aimHz, secs, gen) {
    const n = Math.round(secs * RATE);
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    const nt = new SidebandNotch();
    nt.set(aimHz, RATE);
    for (let k = 0; k < n; k++) {
        const x = gen(k);
        nt.step(x.re, x.im);
        re[k] = nt.or;
        im[k] = nt.oi;
    }
    return { re, im, notch: nt };
}
const line = (f, a = 1, phase = 0) => (k) => {
    const p = (TWO_PI * f * k) / RATE + phase;
    return { re: a * Math.cos(p), im: a * Math.sin(p) };
};
const sum = (...gs) => (k) => gs.reduce((o, g) => { const v = g(k); return { re: o.re + v.re, im: o.im + v.im }; }, { re: 0, im: 0 });

t('notch: locked onto the line, 60 dB deep even aimed 3 Hz off — where a fixed notch gives 8 dB', () => {
    // Fixed, a line Δ from the zero of a notch W wide is down by only
    // Δ/√(Δ² + (W/2)²): 3/√(9 + 64), about 9 dB. Locked, the zero is on it.
    const { re, im, notch } = notchRun(1000, 3, line(1003));
    const left = fitComplex(re, im, 1003, 2 * RATE, 3 * RATE);
    assert.ok(dB(left) < -60, `the line is only ${(-dB(left)).toFixed(1)} dB down`);
    assert.ok(Math.abs(notch.hz - 1003) < 0.05, `locked at ${notch.hz} Hz`);
});

t('notch: the mirror frequency on the other sideband is untouched, within 0.05 dB', () => {
    // The zero is at +ω₀ only: −f is the other sideband's programme.
    for (const f of [300, 1000, 2500]) {
        const { re, im } = notchRun(f, 2, sum(line(f), line(-f, 0.01, 1)));
        const mirror = fitComplex(re, im, -f, RATE, 2 * RATE);
        assert.ok(Math.abs(dB(mirror / 0.01)) < 0.05, `${f} Hz: the mirror moved ${dB(mirror / 0.01).toFixed(3)} dB`);
    }
});

t('notch: its width is the pole-zero pair\'s, −3 dB at ±8 Hz, nothing 100 Hz away', () => {
    // |H| = g|1 − e^{jδ}| / |1 − r e^{jδ}|, r = 1 − π·16/rate, g = (1 + r)/2.
    const r = 1 - (Math.PI * 16) / RATE;
    const g = (1 + r) / 2;
    const theory = (dHz) => {
        const d = (TWO_PI * dHz) / RATE;
        return (g * Math.hypot(1 - Math.cos(d), Math.sin(d))) / Math.hypot(1 - r * Math.cos(d), r * Math.sin(d));
    };
    // A probe 40 dB under the line, too weak to pull the loop off it.
    for (const dHz of [-100, -8, 8, 20, 100]) {
        const { re, im } = notchRun(1000, 4, sum(line(1000), line(1000 + dHz, 0.01, 0.3)));
        const got = fitComplex(re, im, 1000 + dHz, 2 * RATE, 4 * RATE) / 0.01;
        assert.ok(Math.abs(dB(got) - dB(theory(dHz))) < 0.3,
            `${dHz} Hz off: ${dB(got).toFixed(2)} dB, theory ${dB(theory(dHz)).toFixed(2)} dB`);
    }
    assert.ok(Math.abs(dB(theory(8)) + 3.01) < 0.1, 'the −3 dB point is not at 8 Hz');
});

t('notch: follows a heterodyne drifting 1 Hz a second, still 50 dB deep', () => {
    // A second-order loop follows a frequency ramp with a constant phase
    // offset and no frequency error, and a notch cares only for frequency.
    const drift = 1;
    const gen = (k) => {
        const tt = k / RATE;
        const p = TWO_PI * (1500 * tt + (drift * tt * tt) / 2);
        return { re: Math.cos(p), im: Math.sin(p) };
    };
    const { re, im } = notchRun(1500, 6, gen);
    const res = meanSq(re, 3 * RATE, 6 * RATE) + meanSq(im, 3 * RATE, 6 * RATE);
    assert.ok(pdB(res) < -50, `residue ${pdB(res).toFixed(1)} dB`);
});

// ── the judge ───────────────────────────────────────────────────────────────

const BIN = RATE / 512;
const HALF = 256;
/** Averaged spectra: a programme on both sides (the mirror product equal to its power) and noise on each. */
function spectra({ nu = 0.01, nl = 0.01, extraU = {}, extraL = {} } = {}) {
    const pu = new Float64Array(HALF);
    const pl = new Float64Array(HALF);
    const cr = new Float64Array(HALF);
    const ci = new Float64Array(HALF);
    for (let k = 1; k < HALF; k++) {
        cr[k] = 1;
        pu[k] = 1 + nu + (extraU[k] || 0);
        pl[k] = 1 + nl + (extraL[k] || 0);
    }
    return [pu, pl, cr, ci];
}

t('judge: a line on one side only is a heterodyne — notched once seen twice in the same place', () => {
    const j = new SidebandJudge();
    const k0 = 64; // 1500 Hz
    const s = spectra({ extraU: { [k0]: 1000 } });
    let v = j.decide(...s, BIN, 4500);
    assert.strictEqual(v.notchUpper, 0, 'notched on one sighting');
    v = j.decide(...s, BIN, 4500);
    assert.ok(Math.abs(v.notchUpper - k0 * BIN) < 0.01, `notch at ${v.notchUpper}, want ${k0 * BIN}`);
    assert.strictEqual(v.notchLower, 0, 'the lower side was notched too');
    // Gone: kept through one miss, dropped on the second.
    const clean = spectra();
    assert.ok(j.decide(...clean, BIN, 4500).notchUpper > 0, 'dropped on one miss');
    assert.strictEqual(j.decide(...clean, BIN, 4500).notchUpper, 0, 'kept after two misses');
});

t('judge: a line on both sides is the programme, and never notched', () => {
    // AM puts every programme tone on both sidebands: in the mirror product.
    const j = new SidebandJudge();
    const s = spectra({ extraU: { 64: 1000 }, extraL: { 64: 1000 } });
    s[2][64] += 1000;
    for (let i = 0; i < 6; i++) {
        const v = j.decide(...s, BIN, 4500);
        assert.strictEqual(v.notchUpper + v.notchLower, 0, 'a programme tone was notched');
    }
});

t('judge: the weights are maximum-ratio — the upper side\'s share N_L/(N_U + N_L)', () => {
    const j = new SidebandJudge();
    const v = j.decide(...spectra({ nu: 0.09, nl: 0.01 }), BIN, 4500);
    assert.ok(Math.abs(v.aLo - 0.1) < 1e-9, `upper share ${v.aLo}, want 0.1`);
    // Inside the dead band — a ratio under 4 — equal weights.
    const k = new SidebandJudge();
    assert.strictEqual(k.decide(...spectra({ nu: 0.03, nl: 0.01 }), BIN, 4500).aLo, 0.5);
});

t('judge: splatter across the top of one side gets a split, after four decisions and not before', () => {
    const j = new SidebandJudge();
    const extraU = {};
    for (let k = Math.ceil(2500 / BIN); k < HALF; k++) extraU[k] = 50;
    const s = spectra({ extraU });
    for (let i = 0; i < 3; i++) assert.strictEqual(j.decide(...s, BIN, 4500).split, 0, `split after ${i + 1}`);
    const v = j.decide(...s, BIN, 4500);
    assert.ok(v.split >= 2000 && v.split <= 2500, `split at ${v.split}`);
    // Above it, the clean side all but takes over; below, still equal.
    assert.ok(v.aHi <= 0.03, `upper share above the split ${v.aHi}`);
    assert.strictEqual(v.aLo, 0.5);
});

// ── the chain: binaural ─────────────────────────────────────────────────────

const amStation = ({ carrierHz = 0, carrier = 0.1, mod = programme, extra = null } = {}) => (tSec) => {
    const a = carrier + carrier * 3 * mod(tSec);
    const p = TWO_PI * carrierHz * tSec;
    let i = a * Math.cos(p);
    let q = a * Math.sin(p);
    if (extra) { const e = extra(tSec); i += e.i; q += e.q; }
    return { i, q };
};
const firstLock = (log) => {
    const e = log.find((l) => l.state === 'locked');
    return e ? e.t : null;
};

t('binaural is offered where it means something, and its two kinds where they apply', () => {
    const kind = (mode, extra = {}) => binauralOf(planFor({ mode, offsetHz: 0, widthHz: 6000, pitchHz: 700, trackHz: 300, ...extra }));
    assert.strictEqual(kind('sam'), 'sidebands');
    assert.strictEqual(kind('dsb'), 'sidebands');
    assert.strictEqual(kind('ecss', { sideband: 'both', widthHz: 4500 }), 'sidebands');
    assert.strictEqual(kind('ecss', { sideband: 'usb', widthHz: 4500 }), 'quadrature');
    assert.strictEqual(kind('ecss', { sideband: 'auto', widthHz: 4500 }), 'quadrature');
    for (const m of ['usb', 'lsb', 'cwu', 'cwl']) assert.strictEqual(kind(m, { widthHz: 2400 }), 'quadrature', m);
    assert.strictEqual(kind('am'), null, 'an envelope has no sidebands to tell apart');
    assert.strictEqual(kind('nfm'), null);
    assert.deepStrictEqual(PANS.map((p) => p.label), ['L', 'C', 'R', 'B']);
    assert.strictEqual(binauralTitle(planFor({ mode: 'am', offsetHz: 0, widthHz: 6000 })), null);
});

t('SAM binaural: interference on the upper sideband is in the right ear, and the mono is the ears averaged', () => {
    // A weak tone 2 kHz above the carrier: the upper sideband only. Measured
    // before the judge's first decision, so nothing has weighted or notched it.
    const tone = (tSec) => ({ i: 0.003 * Math.cos(TWO_PI * 2040 * tSec), q: 0.003 * Math.sin(TWO_PI * 2040 * tSec) });
    const plan = planFor({ mode: 'sam', offsetHz: 0, widthHz: 9000, trackHz: 300 });
    const { out, L, R, log } = runChain(plan, amStation({ carrierHz: 40, extra: tone }), 3.5, { binaural: true });
    const lockAt = firstLock(log);
    assert.ok(lockAt != null && lockAt < 1, `locked at ${lockAt}`);
    const from = Math.round((lockAt + 0.4) * RATE);
    const to = Math.round((lockAt + 2.3) * RATE);
    const r = fit(R, 2000, from, to).amp;
    const l = fit(L, 2000, from, to).amp;
    assert.ok(dB(r / l) > 30, `right ${dB(r).toFixed(1)}, left ${dB(l).toFixed(1)} dB`);
    for (let k = from; k < to; k++) {
        assert.ok(Math.abs((L[k] + R[k]) / 2 - out[k]) < 2e-6, `sample ${k}: ears ${L[k]}, ${R[k]} vs mono ${out[k]}`);
    }
});

t('quadrature binaural: above the carrier the right ear leads, below it the left, by 90°', () => {
    // CW: the signal on the dial, heard at the 700 Hz pitch.
    for (const [mode, toneHz, lead] of [['usb', 1000, 90], ['lsb', -1000, -90], ['cwu', 0, 90], ['cwl', 0, -90]]) {
        const plan = planFor({ mode, offsetHz: 0, widthHz: mode.startsWith('cw') ? 500 : 2700, pitchHz: 700 });
        const tone = (tSec) => ({ i: 0.05 * Math.cos(TWO_PI * toneHz * tSec), q: 0.05 * Math.sin(TWO_PI * toneHz * tSec) });
        const { L, R } = runChain(plan, tone, 1.5, { binaural: true });
        const f = mode.startsWith('cw') ? 700 : 1000;
        const l = fit(L, f, RATE, 1.5 * RATE);
        const r = fit(R, f, RATE, 1.5 * RATE);
        assert.ok(Math.abs(wrapDeg(r.phase - l.phase) - lead) < 1, `${mode}: right leads by ${wrapDeg(r.phase - l.phase).toFixed(2)}°`);
        assert.ok(Math.abs(dB(r.amp / l.amp)) < 0.01, `${mode}: ears ${dB(r.amp / l.amp).toFixed(3)} dB apart`);
    }
});

t('the mono is the same sample for sample with binaural on as off', () => {
    // The quadrature pair is made from the mono, after everything: the AGC
    // included. The sideband ears share the mono's AGC, which levels on the
    // loudest of the three — so there, without it.
    const cases = [
        [planFor({ mode: 'usb', offsetHz: 0, widthHz: 2700 }), (tSec) => ({ i: 0.05 * Math.cos(TWO_PI * 900 * tSec), q: 0.05 * Math.sin(TWO_PI * 900 * tSec) }), true],
        [planFor({ mode: 'sam', offsetHz: 0, widthHz: 9000, trackHz: 300 }), amStation({ carrierHz: 40 }), false],
        [planFor({ mode: 'ecss', offsetHz: 0, widthHz: 4500, sideband: 'both', trackHz: 300 }), amStation({ carrierHz: 40 }), false],
    ];
    for (const [plan, gen, agc] of cases) {
        const a = runChain(plan, gen, 3, { agc });
        const b = runChain(plan, gen, 3, { agc, binaural: true });
        for (let k = 0; k < a.out.length; k++) {
            if (!Object.is(a.out[k], b.out[k])) assert.fail(`${plan.kind}: sample ${k} ${b.out[k]} vs ${a.out[k]}`);
        }
    }
});

// ── the chain: SAM, DSB and AM theory ───────────────────────────────────────

/**
 * How well `out` reproduces `ref` (the programme, sample for sample), in dB:
 * `ref` fitted by least squares at the best lag up to `lagMax` samples, against
 * what is left.
 */
function fidelity(out, ref, from, to, lagMax = 400) {
    let best = { snr: -Infinity, lag: 0 };
    for (let lag = 0; lag <= lagMax; lag++) {
        let xy = 0; let yy = 0; let xx = 0;
        for (let k = from; k < to; k++) {
            const r = ref[k - lag];
            xy += out[k] * r; yy += r * r; xx += out[k] * out[k];
        }
        const g = xy / yy;
        const err = xx - g * xy;
        const snr = pdB((g * g * yy) / Math.max(err, 1e-30));
        if (snr > best.snr) best = { snr, lag, gain: g };
    }
    return best;
}

/** The programme, sampled, `n` long. */
const sampled = (mod, n) => {
    const x = new Float64Array(n);
    for (let k = 0; k < n; k++) x[k] = mod(k / RATE);
    return x;
};

/**
 * A fourth-order Butterworth high-pass at `hz` (two biquads), from rest: the
 * programme band alone, so a measure is not about anything under it.
 */
function highpass(x, hz) {
    const y = Float64Array.from(x);
    for (const qf of [0.5412, 1.3066]) {
        const w = (TWO_PI * hz) / RATE;
        const al = Math.sin(w) / (2 * qf);
        const c = Math.cos(w);
        const a0 = 1 + al;
        const b0 = (1 + c) / 2 / a0; const b1 = -(1 + c) / a0; const b2 = b0;
        const a1 = (-2 * c) / a0; const a2 = (1 - al) / a0;
        let x1 = 0; let x2 = 0; let y1 = 0; let y2 = 0;
        for (let k = 0; k < y.length; k++) {
            const v = y[k];
            const o = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
            x2 = x1; x1 = v; y2 = y1; y1 = o;
            y[k] = o;
        }
    }
    return y;
}

t('DSB: a suppressed carrier is recovered from the sidebands — the z² line at twice its offset', () => {
    // m(t)·e^{j(2πΔf t + φ)}: no carrier at all. Squared, m² has a mean, so
    // z² has a line at 2Δf; halved, that is the carrier. The phase is known to
    // within 180° — the programme comes out right or inverted, never otherwise.
    const df = 37;
    const gen = (tSec) => {
        const m = programme(tSec) * 4;
        const p = TWO_PI * df * tSec + 0.7;
        return { i: m * Math.cos(p), q: m * Math.sin(p) };
    };
    const plan = planFor({ mode: 'dsb', offsetHz: 0, widthHz: 9000, trackHz: 300 });
    const { out, log } = runChain(plan, gen, 6);
    const lockAt = firstLock(log);
    assert.ok(lockAt != null && lockAt < 3, `DSB never locked (${log[log.length - 1].state})`);
    const end = log[log.length - 1];
    assert.strictEqual(end.state, 'locked', 'lost it');
    assert.ok(Math.abs(end.hz - df) < 0.5, `carrier at ${end.hz} Hz, want ${df}`);
    assert.ok(end.quality > 0.9, `lock quality ${end.quality}`);
    const f = fidelity(out, sampled(programme, out.length), 4 * RATE, 6 * RATE);
    assert.ok(f.snr > 30, `the programme is only ${f.snr.toFixed(1)} dB clean`);
});

t('SAM against the envelope through a carrier fade: synchronous detection does not need the carrier', () => {
    // Envelope detection is |c + m|: right only while c > |m|. Fade the carrier
    // under the sidebands — selective fading, the carrier notched by the path —
    // and the envelope rectifies the programme. The synchronous detector takes
    // the in-phase part, c + m, and the carrier is only a DC term to it.
    const dip = (tSec) => {
        const ph = tSec % 2;
        return ph > 1 && ph < 1.4 ? 1 - 0.95 * Math.sin((Math.PI * (ph - 1)) / 0.4) ** 2 : 1;
    };
    const mod = (tSec) => programme(tSec) * 2.5;
    const gen = (tSec) => {
        const c = 0.1 * dip(tSec);
        const a = c + 0.1 * mod(tSec);
        const p = TWO_PI * 40 * tSec;
        return { i: a * Math.cos(p), q: a * Math.sin(p) };
    };
    const sam = runChain(planFor({ mode: 'sam', offsetHz: 0, widthHz: 9000, trackHz: 300 }), gen, 8);
    const am = runChain(planFor({ mode: 'am', offsetHz: 40, widthHz: 9000 }), gen, 8);
    // In the programme's band, above the dip itself: the carrier going away
    // and coming back is a slow swing under the audio for either detector.
    const ref = highpass(sampled(mod, sam.out.length), 150);
    const hSam = highpass(sam.out, 150);
    const hAm = highpass(am.out, 150);
    // Over the dips alone, a little inside them.
    let sSam = 0; let sAm = 0; let n = 0;
    for (const at of [3, 5, 7]) {
        const from = Math.round((at + 0.1) * RATE);
        const to = Math.round((at + 0.3) * RATE);
        sSam += fidelity(hSam, ref, from, to, 600).snr;
        sAm += fidelity(hAm, ref, from, to, 600).snr;
        n++;
    }
    sSam /= n; sAm /= n;
    assert.ok(sSam > sAm + 10, `in the fade: SAM ${sSam.toFixed(1)} dB, envelope ${sAm.toFixed(1)} dB`);
});

t('lock quality: E[cos 2φ] — near 1 on a clean carrier, falling as the carrier-to-noise does', () => {
    // A phase error φ with Gaussian jitter of variance σ² has E[cos 2φ] = e^{−2σ²}.
    const plan = planFor({ mode: 'sam', offsetHz: 0, widthHz: 9000, trackHz: 300 });
    const q = [];
    for (const cnr of [40, 10, 0]) {
        const g = gauss(17);
        const sigma = 0.1 / Math.sqrt(2 * 10 ** (cnr / 10)) * Math.sqrt(RATE / 9000);
        const gen = (tSec) => {
            const s = amStation({ carrierHz: 40 })(tSec);
            return { i: s.i + sigma * g(), q: s.q + sigma * g() };
        };
        const { log } = runChain(plan, gen, 4);
        const tail = log.filter((l) => l.t > 3 && l.quality != null);
        q.push(tail.length ? tail.reduce((a, l) => a + l.quality, 0) / tail.length : 0);
    }
    assert.ok(q[0] > 0.98, `clean carrier: quality ${q[0]}`);
    assert.ok(q[0] > q[1] && q[1] > q[2], `not falling with the CNR: ${q.map((x) => x.toFixed(3)).join(', ')}`);
});

console.log(`\n${pass} passed`);
