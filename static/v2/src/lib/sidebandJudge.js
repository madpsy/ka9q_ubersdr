// Deciding, from what the two sidebands of a tracked AM signal have and have not
// got in common, how to weight them and where to notch them.
//
// The carrier tracker (lib/ecss.js) keeps per-bin averages, over seconds and on
// the uncut signal, of each sideband's power and of their mirror product
// U(f)·L(f). A clean AM signal is real once its carrier is at 0 Hz, so the two
// sidebands are mirror images and that product averages to the programme's own
// power; noise, and anything on one side only, average away. So per band:
//
//   programme      S = |E[U·L]|
//   each side's    N± = E|·|² − S   — that side's noise, plus interference it
//   own                                alone carries
//
// The decisions are taken on the uncut signal, so nothing done with them can
// make them confirm themselves.
//
// ── Weights ──────────────────────────────────────────────────────────────────
//
// Maximum-ratio combining weights each sideband by the inverse of its own noise:
// the upper's share is N_L / (N_U + N_L). One region normally, at a half unless
// the sides genuinely differ. A neighbour's splatter, though, starts a couple of
// kilohertz up and runs to the edge, so it gets a second region of its own: the
// split is the lowest band from which most of the bands to the edge are dirty
// on one side — sixteen times the other side's noise and four times the
// programme. Taking the first dirty band at all made the split chatter.
//
// ── Notches ──────────────────────────────────────────────────────────────────
//
// A heterodyne is a steady line on one side only. The programme's own tones are
// on both sides, by definition of AM, so a line 16 dB over its neighbourhood
// and 10 dB over the same frequency on the other side is not the programme.
//
// ── Time ─────────────────────────────────────────────────────────────────────
//
// Each change is audible, so a late one beats a wrong one: nothing for the
// first seconds of a lock, a narrower split only after it has been asked for
// on four decisions running (and then the widest of the four), a wider one
// after two, and a notch only once it has been seen twice in the same place.

const BAND_HZ = 250;
const BAND_LOW_HZ = 150;
// Evidence before any decision at all.
export const JUDGE_WARMUP_SEC = 2.5;
// How often a decision is taken.
export const JUDGE_EVERY_SEC = 0.5;
// The interference rule: a side this much noisier than the other, and this
// much over the programme, in a band.
const DIRTY_RATIO = 16;
const DIRTY_OVER_PROGRAMME = 4;
// A split is never put below this: the bottom of the audio is where the
// programme's power is, and a neighbour's splatter does not reach that far in.
const SPLIT_FLOOR_HZ = 1500;
// The share of the bands from a candidate to the edge that must be dirty.
const DIRTY_SHARE = 0.6;
// Decisions in a row for a split to move inwards, and outwards.
const NARROW_VOTES = 4;
const WIDEN_VOTES = 2;
// Moves smaller than this are not moves.
const SPLIT_HYSTERESIS_HZ = 250;
// The lower region's own weighting: engaged when one side is this many times
// the other's noise, released below the second figure.
const LOW_ENGAGE = 4;
const LOW_RELEASE = 2.5;
// How far the weights may go. Above the split the clean side can all but take
// over; below it, where the programme's power is, the dirty side is never
// written off.
const LOW_LIMIT = 0.05;
const HIGH_LIMIT = 0.02;
// The heterodyne rule.
const NOTCH_FROM_HZ = 300;
const NOTCH_OVER_LOCAL = 40;
const NOTCH_OVER_MIRROR = 10;
const NOTCH_HALF_SPAN_BINS = 10;
const NOTCH_SAME_BINS = 2;
const NOTCH_KEEP_MISSES = 2;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function median(a) {
    const s = Float64Array.from(a).sort();
    const n = s.length;
    return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

export class SidebandJudge {
    constructor() {
        this.reset();
    }

    /** Forget every verdict: a lost lock, a new carrier. */
    reset() {
        this.edge = [0, 0]; // [lower, upper] — 0 = no interference edge
        this.votes = [[], []];
        this.voteDir = [0, 0];
        this.lowEngaged = false;
        this.split = 0;
        this.aLo = 0.5;
        this.aHi = 0.5;
        this.notch = [0, 0]; // [lower, upper], Hz from the carrier, unsigned
        this.notchCand = [0, 0];
        this.notchMiss = [0, 0];
        this.decisions = 0;
    }

    /**
     * One decision. `pu`, `pl` are the averaged powers per bin of the upper and
     * lower sideband (bin k at k·binHz from the carrier), `cr`, `ci` their
     * averaged mirror product; `edgeHz` is how far out the sidebands being
     * heard reach. Returns the verdict, which is also kept on the object.
     */
    decide(pu, pl, cr, ci, binHz, edgeHz) {
        this.decisions++;
        const half = pu.length;
        const nb = Math.max(1, Math.floor((edgeHz - BAND_LOW_HZ) / BAND_HZ));
        const S = new Float64Array(nb);
        const Nu = new Float64Array(nb);
        const Nl = new Float64Array(nb);
        for (let k = 1; k < half; k++) {
            const f = k * binHz;
            if (f < BAND_LOW_HZ || f >= BAND_LOW_HZ + nb * BAND_HZ) continue;
            const b = Math.floor((f - BAND_LOW_HZ) / BAND_HZ);
            const common = Math.hypot(cr[k], ci[k]);
            S[b] += common;
            Nu[b] += Math.max(pu[k] - common, 1e-30);
            Nl[b] += Math.max(pl[k] - common, 1e-30);
        }

        // Each side's interference edge, from this decision alone.
        const want = [0, 0];
        for (let side = 0; side < 2; side++) {
            const own = side ? Nu : Nl;
            const other = side ? Nl : Nu;
            const dirty = new Uint8Array(nb);
            for (let b = 0; b < nb; b++) {
                dirty[b] = own[b] > DIRTY_RATIO * other[b] && own[b] > DIRTY_OVER_PROGRAMME * S[b] ? 1 : 0;
            }
            for (let b = 0; b < nb; b++) {
                const f0 = BAND_LOW_HZ + b * BAND_HZ;
                if (f0 < SPLIT_FLOOR_HZ || !dirty[b]) continue;
                let d = 0;
                for (let c = b; c < nb; c++) d += dirty[c];
                if (d >= DIRTY_SHARE * (nb - b)) {
                    want[side] = Math.max(SPLIT_FLOOR_HZ, f0 - BAND_HZ);
                    break;
                }
            }
        }
        // Votes. An edge of 0 is "no interference", i.e. the outer edge.
        for (let side = 0; side < 2; side++) {
            const cur = this.edge[side] || edgeHz;
            const w = want[side] || edgeHz;
            const dir = w < cur - SPLIT_HYSTERESIS_HZ ? -1 : w > cur + SPLIT_HYSTERESIS_HZ ? 1 : 0;
            if (dir === 0 || dir !== this.voteDir[side]) {
                this.votes[side] = [];
                this.voteDir[side] = dir;
            }
            if (dir === 0) continue;
            this.votes[side].push(w);
            if (dir < 0 && this.votes[side].length >= NARROW_VOTES) {
                const e = Math.max(...this.votes[side]);
                this.edge[side] = e >= edgeHz ? 0 : e;
                this.votes[side] = [];
                this.voteDir[side] = 0;
            } else if (dir > 0 && this.votes[side].length >= WIDEN_VOTES) {
                const e = Math.min(...this.votes[side]);
                this.edge[side] = e >= edgeHz ? 0 : e;
                this.votes[side] = [];
                this.voteDir[side] = 0;
            }
        }

        // The weights, from each region's own noise.
        const edges = this.edge.filter((e) => e > 0);
        const split = edges.length ? Math.min(...edges) : 0;
        let nuLo = 0; let nlLo = 0; let nuHi = 0; let nlHi = 0;
        for (let b = 0; b < nb; b++) {
            const f1 = BAND_LOW_HZ + (b + 1) * BAND_HZ;
            if (!split || f1 <= split) { nuLo += Nu[b]; nlLo += Nl[b]; } else { nuHi += Nu[b]; nlHi += Nl[b]; }
        }
        const lean = nuLo > 0 && nlLo > 0 ? Math.max(nuLo / nlLo, nlLo / nuLo) : 1;
        if (lean > LOW_ENGAGE) this.lowEngaged = true;
        else if (lean < LOW_RELEASE) this.lowEngaged = false;
        const aLo = this.lowEngaged ? clamp(nlLo / (nuLo + nlLo), LOW_LIMIT, 1 - LOW_LIMIT) : 0.5;
        const aHi = split && nuHi > 0 && nlHi > 0 ? clamp(nlHi / (nuHi + nlHi), HIGH_LIMIT, 1 - HIGH_LIMIT) : aLo;
        this.split = split;
        this.aLo = aLo;
        this.aHi = split ? aHi : aLo;

        // Heterodynes.
        for (let side = 0; side < 2; side++) {
            const own = side ? pu : pl;
            const other = side ? pl : pu;
            const top = Math.min(half - 1 - NOTCH_HALF_SPAN_BINS, Math.floor((this.edge[side] || edgeHz) / binHz));
            const k0 = Math.max(NOTCH_HALF_SPAN_BINS + 1, Math.ceil(NOTCH_FROM_HZ / binHz));
            let bestK = -1;
            let bestR = 0;
            for (let k = k0; k <= top; k++) {
                const p = own[k];
                if (!(p > 0) || p < own[k - 1] || p < own[k + 1]) continue;
                if (p <= NOTCH_OVER_MIRROR * other[k]) continue;
                const med = median(own.subarray(k - NOTCH_HALF_SPAN_BINS, k + NOTCH_HALF_SPAN_BINS + 1));
                const r = p / Math.max(med, 1e-30);
                if (r > NOTCH_OVER_LOCAL && r > bestR) { bestR = r; bestK = k; }
            }
            let hz = 0;
            if (bestK > 0) {
                const a = Math.log(own[bestK - 1] + 1e-30);
                const b = Math.log(own[bestK] + 1e-30);
                const c = Math.log(own[bestK + 1] + 1e-30);
                const den = a - 2 * b + c;
                const frac = den < 0 ? clamp((0.5 * (a - c)) / den, -0.5, 0.5) : 0;
                hz = (bestK + frac) * binHz;
            }
            const near = (x, y) => x > 0 && y > 0 && Math.abs(x - y) <= NOTCH_SAME_BINS * binHz;
            if (hz && near(hz, this.notch[side])) {
                // The same heterodyne: follow it.
                this.notch[side] = hz;
                this.notchMiss[side] = 0;
            } else if (hz && near(hz, this.notchCand[side])) {
                // Seen twice in the same place: in.
                this.notch[side] = hz;
                this.notchMiss[side] = 0;
                this.notchCand[side] = 0;
            } else {
                this.notchCand[side] = hz;
                if (this.notch[side] && ++this.notchMiss[side] >= NOTCH_KEEP_MISSES) {
                    this.notch[side] = 0;
                    this.notchMiss[side] = 0;
                }
            }
        }
        return this.verdict;
    }

    get verdict() {
        return {
            split: this.split,
            aLo: this.aLo,
            aHi: this.aHi,
            notchLower: this.notch[0],
            notchUpper: this.notch[1],
        };
    }
}
