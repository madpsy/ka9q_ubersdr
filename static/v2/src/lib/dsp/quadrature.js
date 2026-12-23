// A pair of all-pass filters whose outputs are 90° apart at every audio
// frequency: the audio as a quadrature pair, for binaural listening.
//
// ── What it is for ───────────────────────────────────────────────────────────
//
// A phasing receiver has two audio channels, I and Q, a quarter of a cycle
// apart. Played one to each ear they make the oldest binaural receiver there
// is: with a constant 90° between the ears, the time difference is a quarter of
// each tone's own period, so a low note is placed well to one side and a high
// one nearer the middle. Two CW signals of different pitch, or a voice and a
// heterodyne, sit in different places; a steady tone is a point while the
// noise, spread over every frequency, is heard as a wide diffuse field round
// it — and the ear's own ability to pick a voice out of a crowd does the rest.
//
// The pair is made from the finished mono audio, after the sideband filter, the
// AGC, the squelch and everything else, rather than from the complex baseband
// with both sidebands open. So the sideband the operator chose stays chosen,
// and nothing on the way can treat the two ears differently. For a single
// sideband this *is* the I and Q of the filtered complex signal — Q is the
// Hilbert transform of I — which is what a phasing receiver's two channels
// carry.
//
// ── The filter ───────────────────────────────────────────────────────────────
//
// Two chains of four second-order all-pass sections, y[n] = a²·(x[n] + y[n−2])
// − x[n−2], with one chain's output delayed a sample: the 90° phase-difference
// network published by Olli Niemitalo. Both paths are all-pass, so the two ears
// are exactly the same level at every frequency by construction; the difference
// between them is 90° ± 0.7° from 0.0006 to 0.4994 of the sample rate — 7 Hz to
// the top of the audio at 12 kHz. Sixteen multiplies a sample.
//
// ── Which ear leads ──────────────────────────────────────────────────────────
//
// The ear that hears a sound first is the side it is heard on. The pair is
// signed so that a signal above the carrier leads in the right ear — upper
// sideband, CW-U — and one below it in the left, so higher in frequency is
// further right whichever sideband is being listened to. The sign is a number
// rather than a flag, and may be ramped across a block, so a demodulator that
// changes sideband while it plays (ECSS on Auto) moves its image across rather
// than jumping it.

// Niemitalo's coefficients, squared — the form the section uses.
const PATH_I = [0.4021921162426, 0.8561710882420, 0.9722909545651, 0.9952884791278].map((a) => a * a);
const PATH_Q = [0.6923878, 0.9360654322959, 0.9882295226860, 0.9987488452737].map((a) => a * a);

/**
 * The same two paths as filter coefficients, for a graph that wants the pair
 * from native nodes rather than from process() below: each entry is one
 * section's `{ b, a }`, feedforward and feedback as an IIRFilterNode takes them,
 * to be run in series. The Q path's extra sample is in its last section.
 *
 * `i` is the left ear as it stands; `q` lags it by 90°, so the right ear is `q`
 * times minus the sign — the same convention as process().
 */
export function quadratureSections() {
    const section = (c) => ({ b: [c, 0, -1], a: [1, 0, -c] });
    const i = PATH_I.map(section);
    const q = PATH_Q.map(section);
    q[q.length - 1].b.unshift(0);
    return { i, q };
}

// Below this a state is zero. A silent stream decays geometrically and would
// otherwise spend a while in subnormal numbers, which are slow on some CPUs.
const FLUSH = 1e-30;

function sections(n) {
    return new Float64Array(n * 4); // x1, x2, y1, y2 per section
}

export class QuadraturePair {
    constructor() {
        this.si = sections(PATH_I.length);
        this.sq = sections(PATH_Q.length);
        this.qDelay = 0;
    }

    reset() {
        this.si.fill(0);
        this.sq.fill(0);
        this.qDelay = 0;
    }

    /**
     * One block of mono audio in, the pair out: `outL` the in-phase channel,
     * `outR` the quadrature one times the sign. The sign ramps linearly from
     * `signFrom` to `signTo` across the block: +1 puts a signal above the
     * carrier to the right (Q is negated, so the right ear leads), −1 to the
     * left. `input` may be either output array.
     */
    process(input, outL, outR, frames, signFrom = 1, signTo = signFrom) {
        const si = this.si;
        const sq = this.sq;
        const ci = PATH_I;
        const cq = PATH_Q;
        let d = this.qDelay;
        const step = frames > 0 ? (signTo - signFrom) / frames : 0;
        for (let k = 0; k < frames; k++) {
            const x = input[k];
            let yi = x;
            for (let s = 0, o = 0; s < 4; s++, o += 4) {
                const y = ci[s] * (yi + si[o + 3]) - si[o + 1];
                si[o + 1] = si[o]; si[o] = yi;
                si[o + 3] = si[o + 2]; si[o + 2] = y;
                yi = y;
            }
            let yq = x;
            for (let s = 0, o = 0; s < 4; s++, o += 4) {
                const y = cq[s] * (yq + sq[o + 3]) - sq[o + 1];
                sq[o + 1] = sq[o]; sq[o] = yq;
                sq[o + 3] = sq[o + 2]; sq[o + 2] = y;
                yq = y;
            }
            // The Q path a sample late: that is what makes it lag I by 90°.
            const q = d;
            d = yq;
            const sign = signFrom + step * (k + 1);
            outL[k] = yi;
            outR[k] = -sign * q;
        }
        for (let i = 0; i < si.length; i++) {
            const v = si[i];
            if (!(v > FLUSH || v < -FLUSH)) si[i] = 0;
        }
        for (let i = 0; i < sq.length; i++) {
            const v = sq[i];
            if (!(v > FLUSH || v < -FLUSH)) sq[i] = 0;
        }
        this.qDelay = d > FLUSH || d < -FLUSH ? d : 0;
    }
}
