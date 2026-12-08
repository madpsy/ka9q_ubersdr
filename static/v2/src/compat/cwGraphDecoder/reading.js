// What the CW neural network's reader gives, turned into what the console
// takes — the same shapes the server's `cw-decoder` sends the morse extension,
// so the copy reads alike whichever of the two decoded it.
//
// Ported from ubersdr-skimmer's src/cw_decoder_main.cpp (Out::decode and the
// stats lambda), which is what the server runs: keep the two in step.
//
// The reader rates each character it settles with a digit, '0' (under 10% sure)
// to '9' (90% or more). Settled text is cut into runs where the words'
// confidence changes, each word as sure as its least sure character, and each
// run is given the bucket the console colours by.

/** cw-decoder's cost for a sure digit: 1 less the middle of its tenth. */
export function costOf(sure) {
    const d = typeof sure === 'string' ? sure.charCodeAt(0) - 48 : 9;
    const p = Number.isFinite(d) && d >= 0 && d <= 9 ? d : 9;
    return 1 - (p + 0.5) / 10;
}

/** The confidence bucket for a cost, with cw-decoder's (and v1's) thresholds. */
export function bucketOf(cost) {
    if (cost < 0.15) return 'high';
    if (cost < 0.35) return 'medium';
    if (cost < 0.6) return 'low';
    return 'poor';
}

/**
 * Settled text and its sure digits as runs of one confidence each:
 * [{ text, conf, cost }]. A word carries its leading spaces with it, so the
 * runs joined are the text.
 */
export function runsOf(text, sure = '') {
    const out = [];
    if (!text) return out;
    let run = '';
    let runBucket = null;
    let runLeast = '9';
    const flush = () => {
        if (!run) return;
        const cost = costOf(runLeast);
        out.push({ text: run, conf: runBucket, cost });
        run = '';
        runLeast = '9';
    };
    let i = 0;
    while (i < text.length) {
        let j = i;
        while (j < text.length && text[j] === ' ') j++;
        while (j < text.length && text[j] !== ' ') j++;
        let least = '9';
        for (let k = i; k < j; k++) {
            if (text[k] === ' ') continue;
            const s = k < sure.length ? sure[k] : '9';
            if (s < least) least = s;
        }
        const b = bucketOf(costOf(least));
        if (runBucket && b !== runBucket) flush();
        runBucket = b;
        if (least < runLeast) runLeast = least;
        run += text.slice(i, j);
        i = j;
    }
    flush();
    return out;
}

// The note and speed are only given while something is being read: this long
// after the last text, in seconds of audio, they go back to nothing.
export const READING_SEC = 8;

// The speed given is the median of this many of the reader's measurements —
// one now and then is thrown by noise — and only once there are three.
export const SPEEDS_KEPT = 7;

/**
 * The pitch and speed to show, as cw-decoder gives them once a second.
 * Times are seconds of audio fed, not of the clock.
 */
export class SignalTracker {
    constructor() {
        this.reset();
    }

    reset() {
        this.speeds = [];
        this.readAt = -1e9;
    }

    /** Text (settled or pending) was read at `fed` seconds. */
    read(fed) {
        this.readAt = fed;
    }

    /**
     * The reader's signal() at `fed` seconds: { pitch, speed } to show, each 0
     * when there is nothing to say.
     */
    stats(signal, fed) {
        const wpm = signal && signal.wpm > 0 ? signal.wpm : 0;
        if (wpm > 0) {
            this.speeds.push(wpm);
            if (this.speeds.length > SPEEDS_KEPT) this.speeds.shift();
        }
        const sorted = this.speeds.slice().sort((a, b) => a - b);
        const reading = fed - this.readAt < READING_SEC;
        const pitch = reading && signal && signal.pitch > 0 ? signal.pitch : 0;
        const speed = reading && sorted.length >= 3 && wpm > 0 ? sorted[sorted.length >> 1] : 0;
        return { pitch, speed };
    }
}
