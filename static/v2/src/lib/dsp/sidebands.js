// The two sidebands of a double-sideband signal, apart.
//
// Once a carrier tracker has put the carrier at 0 Hz and 0°, the filtered
// signal z = I + jQ carries the whole programme in I — both sidebands, added
// coherently — and Q is what the two sidebands disagree about. That gives each
// sideband on its own, with no second filter and no change of delay:
//
//   upper  U = I − H{Q}
//   lower  L = I + H{Q}
//
// where H is the Hilbert transform. A clean AM signal has U = L = I. Something
// on one side only — a neighbour's splatter, a heterodyne — lands in one of them
// and not the other.
//
// Three things are built on that here:
//
//   * Weighting. SAM's output is a·U + (1 − a)·L: equal weights are plain
//     synchronous AM (exactly I — the Hilbert term cancels, so it is not even
//     computed), and a side carrying interference is weighted down by
//     maximum-ratio combining, a = N_L / (N_U + N_L), never cut. Throwing the
//     dirty side away costs the 3 dB a second copy of the programme is worth;
//     weighting keeps what is left of it. The weights may differ in two
//     regions, below and above a split frequency — a neighbour's splatter
//     usually starts a couple of kilohertz up and runs to the edge — and the
//     upper region's weight is applied with a Hilbert transform limited to the
//     band below the split, of the same length and so the same delay. An IIR
//     split would mix the regions with complex weights at the crossover.
//   * Binaural. L to the left ear and U to the right. Each ear is at the level
//     of the mono, so the two averaged are the mono exactly.
//   * Both of those fall back together to the envelope, by a blend the caller
//     supplies, so a poor lock eases into plain AM rather than garbage.
//
// And one thing that works ahead of the split, on the complex signal itself:
// a notch on one side of the carrier only (SidebandNotch). A heterodyne on the
// upper sideband is taken out of the upper sideband, and the lower sideband's
// programme at the same audio frequency is untouched.

const TWO_PI = 2 * Math.PI;

// ── the Hilbert transform ────────────────────────────────────────────────────
//
// A windowed type-III FIR: odd length 2M+1, antisymmetric, so its phase is
// exactly −90° at every frequency and only its magnitude can be wrong. What a
// magnitude error g costs is the rejection of the other sideband,
// (1 − g)/(1 + g). Kaiser β = 9 and M = rate / 100 give at least 90 dB of it
// from 150 Hz to within 300 Hz of Nyquist, and 39 dB at 100 Hz; below that U and
// L both tend to I, which is right for bass (both sidebands carry it equally,
// and it is not directional). M is also the delay: 10 ms.
const HILBERT_BETA = 9;
const HILBERT_SPAN_HZ = 100;

function bessel0(x) {
    let sum = 1;
    let term = 1;
    for (let k = 1; k < 64; k++) {
        term *= (x / (2 * k)) ** 2;
        sum += term;
        if (term < 1e-17 * sum) break;
    }
    return sum;
}

/** The half-length M for a rate: odd, so the full transform's taps alternate. */
export function hilbertHalfLength(rate) {
    const m = Math.max(15, Math.round(rate / HILBERT_SPAN_HZ));
    return m % 2 ? m : m + 1;
}

/**
 * Taps h[1..M] of a Hilbert transform limited to |f| < splitHz — the ideal one,
 * (1 − cos ω_s m)/(π m), Kaiser-windowed. At the full band (ω_s = π) the even
 * taps vanish and it is the ordinary transform, 2/(π m) on the odd taps.
 * h[0] is unused (zero); the response is antisymmetric, h[−m] = −h[m].
 */
export function designHilbert(M, rate, splitHz = rate / 2) {
    const h = new Float64Array(M + 1);
    const ws = splitHz >= rate / 2 ? Math.PI : (TWO_PI * Math.max(0, splitHz)) / rate;
    const i0 = bessel0(HILBERT_BETA);
    for (let m = 1; m <= M; m++) {
        const r = m / (M + 1);
        const w = bessel0(HILBERT_BETA * Math.sqrt(1 - r * r)) / i0;
        h[m] = ((1 - Math.cos(ws * m)) / (Math.PI * m)) * w;
    }
    if (ws === Math.PI) for (let m = 2; m <= M; m += 2) h[m] = 0;
    return h;
}

/** |H(f)| of those taps — what the tests and the panel's notes are checked against. */
export function hilbertGain(h, f, rate) {
    const w = (TWO_PI * f) / rate;
    let s = 0;
    for (let m = 1; m < h.length; m++) s += 2 * h[m] * Math.sin(w * m);
    return s;
}

// How quickly the region weights move to a new target. Slow enough that a
// change of weighting is never heard as a step, quick enough to follow a
// neighbour coming up within a second or so.
const WEIGHT_SEC = 0.25;
// Weights within this of a half are a half: plain synchronous AM, and the
// Hilbert term not computed.
const WEIGHT_SNAP = 1e-4;
// A new split frequency is crossfaded in over this long, both band-limited
// transforms running meanwhile, so moving the split is never a step.
const SPLIT_FADE_SEC = 0.05;

/**
 * Hilbert split, region weights, binaural ears and the envelope fallback, a
 * block at a time. The output is `latency` samples late; the caller's I, Q and
 * envelope are delayed here to match, so everything that comes out lines up.
 */
export class SidebandSplitter {
    constructor() {
        this.rate = 0;
        this.M = 0;
        this.full = null;
        this.low = null;
        this.lowNext = null;
        this.lowHz = 0;
        this.lowNextHz = 0;
        this.fade = 0;
        this.fadeLen = 0;
        this.q = null; // Q, written twice: see ComplexFir
        this.qPos = 0;
        this.di = null; // I and the envelope, delayed by M
        this.de = null;
        this.dPos = 0;
        // Weight targets and the gliding values: below the split, above it.
        this.aLoT = 0.5;
        this.aHiT = 0.5;
        this.splitT = 0;
        this.aLo = 0.5;
        this.aHi = 0.5;
    }

    get latency() {
        return this.M;
    }

    configure(rate) {
        if (rate === this.rate && this.full) return;
        this.rate = rate;
        const M = hilbertHalfLength(rate);
        this.M = M;
        this.full = designHilbert(M, rate);
        const L = 2 * M + 1;
        this.L = L;
        this.q = new Float64Array(2 * L);
        this.di = new Float64Array(M);
        this.de = new Float64Array(M);
        this.fadeLen = Math.max(1, Math.round(rate * SPLIT_FADE_SEC));
        this.low = null;
        this.lowNext = null;
        this.lowHz = 0;
        this.lowNextHz = 0;
        this.reset();
    }

    reset() {
        if (this.q) this.q.fill(0);
        if (this.di) this.di.fill(0);
        if (this.de) this.de.fill(0);
        this.qPos = 0;
        this.dPos = 0;
        this.fade = 0;
        if (this.lowNext) {
            this.low = this.lowNext;
            this.lowHz = this.lowNextHz;
            this.lowNext = null;
        }
        this.weights(0.5, 0.5, 0);
        this.aLo = 0.5;
        this.aHi = 0.5;
    }

    /**
     * Where the weights are going: `aLo` the upper sideband's share below
     * `splitHz`, `aHi` above it (the lower's is one minus). No split — 0 — is
     * one region, at `aLo`.
     */
    weights(aLo, aHi, splitHz) {
        this.aLoT = aLo;
        this.aHiT = splitHz > 0 ? aHi : aLo;
        this.splitT = splitHz > 0 ? splitHz : 0;
        if (!this.splitT || !this.full) return;
        // A new band-limited transform, for a split that has moved.
        const current = this.lowNext ? this.lowNextHz : this.lowHz;
        if (this.splitT === current) return;
        const taps = designHilbert(this.M, this.rate, this.splitT);
        const quiet = Math.abs(this.aLo - this.aHi) < WEIGHT_SNAP && !this.fade;
        if (!this.low || quiet) {
            // Nothing of the old split is being heard: take the new one at once.
            this.low = taps;
            this.lowHz = this.splitT;
            this.lowNext = null;
            this.fade = 0;
        } else {
            this.lowNext = taps;
            this.lowNextHz = this.splitT;
            this.fade = 1;
        }
    }

    /** The weights as they stand — for the panel's readout. */
    get state() {
        return { aLo: this.aLo, aHi: this.aHi, splitHz: this.splitT };
    }

    /**
     * One block. `I` and `Q` are the carrier-referred filtered signal, `env`
     * its envelope (or null: no fallback) and `blend` the per-sample share of
     * the synchronous detector (or null: all of it). Writes the mono into
     * `mono`, and when `earL`/`earR` are given, the lower and upper sidebands
     * into them.
     */
    process(I, Q, env, blend, frames, mono, earL, earR) {
        const M = this.M;
        const L = this.L;
        const q = this.q;
        const di = this.di;
        const de = this.de;
        const h = this.full;
        const ears = !!(earL && earR);
        const aW = 1 - Math.exp(-1 / (this.rate * WEIGHT_SEC));
        const fadeStep = 1 / this.fadeLen;
        let { qPos, dPos, aLo, aHi, fade } = this;
        const { aLoT, aHiT } = this;

        for (let k = 0; k < frames; k++) {
            // The history: Q into its doubled ring, I and the envelope through
            // a delay of M so they meet the transform's centre tap.
            const qk = Q[k];
            q[qPos] = qk;
            q[qPos + L] = qk;
            qPos = qPos + 1 === L ? 0 : qPos + 1;
            const iD = di[dPos];
            di[dPos] = I[k];
            const eD = env ? de[dPos] : 0;
            if (env) de[dPos] = env[k];
            dPos = dPos + 1 === M ? 0 : dPos + 1;

            // The weights glide; settled is exactly settled.
            aLo += aW * (aLoT - aLo);
            aHi += aW * (aHiT - aHi);
            if (Math.abs(aLo - aLoT) < WEIGHT_SNAP) aLo = aLoT;
            if (Math.abs(aHi - aHiT) < WEIGHT_SNAP) aHi = aHiT;
            // out = I + c1·H{Q} + c2·H_low{Q}: a·U + (1 − a)·L, with a = aHi
            // above the split and aLo below it.
            const c1 = 1 - 2 * aHi;
            const c2 = -2 * (aLo - aHi);
            const wantFull = ears || c1 !== 0;
            const wantLow = c2 !== 0 && (this.low || this.lowNext);

            // The window, oldest first, centre at M: x[c−m] = w[M−m], x[c+m] = w[M+m].
            const base = qPos;
            let hq = 0;
            if (wantFull) {
                for (let m = 1; m <= M; m += 2) hq += h[m] * (q[base + M - m] - q[base + M + m]);
            }
            let hl = 0;
            if (wantLow) {
                const a = this.low;
                let ha = 0;
                if (a) for (let m = 1; m <= M; m++) ha += a[m] * (q[base + M - m] - q[base + M + m]);
                if (fade > 0 && this.lowNext) {
                    const b = this.lowNext;
                    let hb = 0;
                    for (let m = 1; m <= M; m++) hb += b[m] * (q[base + M - m] - q[base + M + m]);
                    const t = 1 - fade;
                    hl = ha * (1 - t) + hb * t;
                } else {
                    hl = ha;
                }
            }
            if (fade > 0) {
                fade -= fadeStep;
                if (fade <= 0) {
                    fade = 0;
                    this.low = this.lowNext;
                    this.lowHz = this.lowNextHz;
                    this.lowNext = null;
                }
            }

            const coh = iD + c1 * hq + c2 * hl;
            const b = blend ? blend[k] : 1;
            const fb = env ? eD : coh;
            mono[k] = fb + b * (coh - fb);
            if (ears) {
                const lo = iD + hq;
                const up = iD - hq;
                earL[k] = fb + b * (lo - fb);
                earR[k] = fb + b * (up - fb);
            }
        }
        this.qPos = qPos;
        this.dPos = dPos;
        this.aLo = aLo;
        this.aHi = aHi;
        this.fade = fade;
    }
}

// ── a notch on one side of the carrier ───────────────────────────────────────
//
// One complex pole-zero pair: H(z) = g · (1 − e^{jω₀} z⁻¹) / (1 − r e^{jω₀} z⁻¹).
// The zero sits on the unit circle at +ω₀ only, so a line at +f (the upper
// sideband) is removed and −f (the lower) passes: the heterodyne goes, and the
// programme the other sideband carries at the same audio frequency stays. The
// −3 dB width is (1 − r)·rate/π, and g = (1 + r)/2 holds the gain far from the
// notch to unity.
//
// A fixed notch is only as deep as it is accurate: a line Δ hertz from the zero
// is down by Δ/(width/2), so 60 dB of a 16 Hz notch needs the line placed to
// 8 mHz — far finer than the spectrum it was found in can say (its bins are
// tens of hertz), and finer than any two transmitters hold their frequencies.
// So the zero is not placed, it is locked: the filter runs in a frame rotating
// with ω₀ (x·e^{−jθ}, the notch at DC, back by e^{+jθ}), and what it takes out
// — the line, low-passed by the notch's own complement — drives a second-order
// loop on θ, exactly as a carrier loop does. Locked, the line is at DC in that
// frame and the zero is on it, wherever it drifts within NOTCH_PULL_HZ of where
// it was found; the depth is then limited by the noise in the notch, not by
// where it was put.
//
// It fades in and out rather than switching. Re-aimed within the pull it keeps
// its own lock, which is better than the aim.
const NOTCH_WIDTH_HZ = 16;
const NOTCH_FADE_SEC = 0.1;
// The loop: well inside the notch's own bandwidth (half its width), so the
// low-pass in it costs no stability.
const NOTCH_LOOP_BN_HZ = 2;
const NOTCH_LOOP_DAMPING = 0.707;
// How far the lock may take it from where it was aimed.
const NOTCH_PULL_HZ = 25;

export class SidebandNotch {
    constructor() {
        this.rate = 0;
        this.r = 0;
        this.g = 1;
        this.a = 0;
        this.kp = 0;
        this.ki = 0;
        this.or = 0;
        this.oi = 0;
        this.reset();
    }

    reset() {
        this.d1r = 0; this.d1i = 0;
        this.v1r = 0; this.v1i = 0;
        this.theta = 0;
        this.w = 0;
        this.seedW = 0;
        this.mix = 0;
        this.target = 0;
    }

    /** Where it is, signed hertz from the carrier (+ upper); 0 when out. */
    get hz() {
        return this.mix > 0 || this.target > 0 ? (this.w * this.rate) / TWO_PI : 0;
    }

    /** Aim it at `hz` (signed, from the carrier), or 0 to fade it out. */
    set(hz, rate) {
        if (rate !== this.rate) {
            this.rate = rate;
            this.r = Math.max(0, 1 - (Math.PI * NOTCH_WIDTH_HZ) / rate);
            this.g = (1 + this.r) / 2;
            this.a = 1 - Math.exp(-1 / (rate * NOTCH_FADE_SEC));
            const z = NOTCH_LOOP_DAMPING;
            const wT = (2 * NOTCH_LOOP_BN_HZ) / (z + 1 / (4 * z)) / rate;
            this.kp = 2 * z * wT;
            this.ki = wT * wT;
        }
        if (!hz) {
            this.target = 0;
            return;
        }
        const w = (TWO_PI * hz) / rate;
        const pull = (TWO_PI * NOTCH_PULL_HZ) / rate;
        const engaged = this.mix > 0 && this.target > 0;
        if (!engaged || Math.sign(w) !== Math.sign(this.w) || Math.abs(w - this.w) > pull) {
            // Somewhere new: aimed afresh, with no history to keep.
            this.d1r = 0; this.d1i = 0;
            this.v1r = 0; this.v1i = 0;
            this.w = w;
        }
        this.seedW = w;
        this.target = 1;
    }

    get active() {
        return this.mix > 0 || this.target > 0;
    }

    /** One complex sample through; the result is in `or`, `oi`. */
    step(xr, xi) {
        const c = Math.cos(this.theta);
        const s = Math.sin(this.theta);
        // Into the frame where the line should be at DC.
        const dr = xr * c + xi * s;
        const di = xi * c - xr * s;
        const { r, g } = this;
        const vr = g * (dr - this.d1r) + r * this.v1r;
        const vi = g * (di - this.d1i) + r * this.v1i;
        this.d1r = dr; this.d1i = di;
        this.v1r = vr; this.v1i = vi;
        // What the notch took out is the line, as seen from the oscillator:
        // its angle is the loop's error.
        const hr = dr - vr;
        const hi = di - vi;
        let w = this.w;
        let kick = 0;
        if (this.target > 0 && (hr !== 0 || hi !== 0)) {
            const e = Math.atan2(hi, hr);
            w += this.ki * e;
            const pull = (TWO_PI * NOTCH_PULL_HZ) / this.rate;
            if (w > this.seedW + pull) w = this.seedW + pull;
            else if (w < this.seedW - pull) w = this.seedW - pull;
            kick = this.kp * e;
        }
        this.w = w;
        let th = this.theta + w + kick;
        if (th > Math.PI) th -= TWO_PI;
        else if (th < -Math.PI) th += TWO_PI;
        this.theta = th;
        // And back.
        const yr = vr * c - vi * s;
        const yi = vi * c + vr * s;
        let m = this.mix + this.a * (this.target - this.mix);
        if (Math.abs(m - this.target) < 1e-5) m = this.target;
        this.mix = m;
        this.or = xr + m * (yr - xr);
        this.oi = xi + m * (yi - xi);
        if (m === 0 && this.target === 0) {
            // Out and settled: forget, so it comes back clean.
            this.d1r = 0; this.d1i = 0; this.v1r = 0; this.v1i = 0;
        }
        if (!Number.isFinite(this.v1r) || !Number.isFinite(this.v1i) || !Number.isFinite(th)) this.reset();
    }
}
