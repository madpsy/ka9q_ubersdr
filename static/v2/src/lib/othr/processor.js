// The OTH radar canceller: the page's side of native/othr/.
//
// An over-the-horizon radar in an SSB passband is a buzz at its sweep rate —
// 40 a second for the Russian 29B6, 25 or 50 for the British one on Cyprus, a
// handful of rates for the Chinese ones — and it is tens of dB proud of
// whatever it lands on. It also repeats *exactly*, sweep after sweep, because
// its own Doppler processing needs it to. That makes it the one kind of
// interference that can be predicted and subtracted rather than turned down:
// the canceller finds the repetition, builds each sweep from its neighbours,
// and takes it away, leaving the station that does not repeat.
//
// The DSP is C++ in a repository of its own, https://github.com/madpsy/ubersdr_othr
// (its README says how it works and has the measurements), because it is also
// a command-line tool. ../../../fetch-othr.sh fetches its release's
// WebAssembly build into ./othr-wasm.generated.js at build time; that file is
// both modules as base64, so the bundle carries them like the audio
// classifier's, and nothing has to serve a .wasm. It is small enough to run
// in the audio callback: about half a percent of a core. So unlike HamNoise
// there is no worker, and the stage is a plain function of its input —
// `process(in, out)`, delayed by `latencySamples` whether a radar is there or
// not, so locking on and letting go are silent.
//
// One processor is one stream at one sample rate, of one of two kinds:
//
//   audio  what the receiver demodulated, mono: the client noise stage's
//          (radio/audio-player.js). One radar, known only by its rate.
//   IQ     the quadrature pair, when the receiver is in an IQ mode: ahead of
//          the in-browser demodulator (lib/iqDemod.js). Every radar in the
//          band, each with its own rate, place and width — and with all
//          10-20 kHz of each in view, a steadier lock than audio's 2-3 kHz
//          gives. The page knows which it has from the mode: an IQ mode's
//          stream is IQ.
//
// A new rate is a new processor.

import { OTHR_WASM_ABI, OTHR_WASM_SIMD, OTHR_WASM_SCALAR } from './othr-wasm.generated.js';

// The panel's settings. `quality` is a real trade, which is why it is offered:
// the second pass is worth a few tenths of a dB and costs a quarter of a
// second of delay, and somebody tuning around feels a delay more than a dB.
export const OTHR_DEFAULTS = {
    enabled: false,
    quality: 'best',   // 'best': two passes, ~0.54 s behind; 'fast': one, ~0.28 s
    makeup: true,      // bring the level back up once the radar is out of it
    makeupDb: 0,       // and a plain gain on top, by hand, as NR has
};

// othr.h, in ubersdr_othr
const SET_MAKEUP = 0;
const GET = { latency: 0, locked: 1, rateHz: 2, score: 3, inPower: 4, outPower: 5, lockedS: 6, supported: 7, gain: 8, locks: 9, radars: 10 };
const RADAR = { rateHz: 0, score: 1, lockedS: 2, centreHz: 3, widthHz: 4 };
const MAX_BLOCK = 4096;

// The smallest module that uses a SIMD instruction: the probe
// lib/audioClass/workerHost.js uses, for the same reason.
const SIMD_PROBE = new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0,
    65, 0, 253, 15, 253, 98, 11,
]);

export function othrSimdSupported() {
    try {
        return typeof WebAssembly === 'object' && WebAssembly.validate(SIMD_PROBE);
    } catch (e) {
        return false;
    }
}

function base64Bytes(s) {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

// Compiled once per build; every processor is its own instance of it, because
// the module's memory is the processor's state and is never freed.
const compiled = { true: null, false: null };

function moduleFor(simd) {
    if (!compiled[simd]) {
        compiled[simd] = WebAssembly.compile(base64Bytes(simd ? OTHR_WASM_SIMD : OTHR_WASM_SCALAR));
        compiled[simd].catch(() => { compiled[simd] = null; });
    }
    return compiled[simd];
}

export class OthrProcessor {
    /**
     * A processor for one stream. `opts.iq` for a quadrature pair rather than
     * audio; `opts.quality` as OTHR_DEFAULTS; `opts.simd` forces a build (the
     * tests run both).
     */
    static async create(sampleRate, opts = {}) {
        const simd = opts.simd === undefined ? othrSimdSupported() : !!opts.simd;
        const instance = await WebAssembly.instantiate(await moduleFor(simd), {});
        const x = instance.exports;
        if (x.othr_abi() !== OTHR_WASM_ABI) throw new Error('OTHR module is a different version from its loader');
        // lookahead (s), weight frames ahead, past sweeps, passes: the two
        // settings ubersdr_othr's README measures.
        const make = opts.iq ? x.othr_create_iq_ex : x.othr_create_ex;
        const handle = make(sampleRate, 0.2, 1, 8, opts.quality === 'fast' ? 1 : 2);
        if (!handle) throw new Error('OTHR module ran out of memory');
        return new OthrProcessor(x, handle, sampleRate, simd, !!opts.iq);
    }

    constructor(x, handle, sampleRate, simd, iq) {
        this.x = x;
        this.iq = iq;
        this.h = handle;
        this.sampleRate = sampleRate;
        this.backend = simd ? 'wasm-simd' : 'wasm-scalar';
        this.inPtr = x.othr_in(handle);
        this.outPtr = x.othr_out(handle);
        this.inQPtr = x.othr_in_q(handle);
        this.outQPtr = x.othr_out_q(handle);
        this.supported = x.othr_get(handle, GET.supported) > 0;
        this.latencySamples = this.supported ? x.othr_get(handle, GET.latency) : 0;
    }

    /** `input` to `output`, same length, any length. */
    process(input, output) {
        const x = this.x;
        for (let pos = 0; pos < input.length; pos += MAX_BLOCK) {
            const n = Math.min(MAX_BLOCK, input.length - pos);
            // A view per call: the module's memory can have grown, and a grown
            // memory is a new buffer.
            const mem = new Float32Array(x.memory.buffer);
            mem.set(pos === 0 && n === input.length ? input : input.subarray(pos, pos + n), this.inPtr >> 2);
            x.othr_process(this.h, n);
            output.set(new Float32Array(x.memory.buffer, this.outPtr, n), pos);
        }
    }

    /** An IQ processor's: I and Q to I and Q, same length, any length. */
    processIQ(inI, inQ, outI, outQ) {
        const x = this.x;
        for (let pos = 0; pos < inI.length; pos += MAX_BLOCK) {
            const n = Math.min(MAX_BLOCK, inI.length - pos);
            const mem = new Float32Array(x.memory.buffer);
            mem.set(inI.subarray(pos, pos + n), this.inPtr >> 2);
            mem.set(inQ.subarray(pos, pos + n), this.inQPtr >> 2);
            x.othr_process(this.h, n);
            outI.set(new Float32Array(x.memory.buffer, this.outPtr, n), pos);
            outQ.set(new Float32Array(x.memory.buffer, this.outQPtr, n), pos);
        }
    }

    /** A retune: whatever was locked belongs to the old frequency. */
    reset() {
        this.x.othr_reset(this.h);
    }

    setMakeup(on) {
        this.x.othr_set(this.h, SET_MAKEUP, on ? 1 : 0);
    }

    /** What it is doing now. Cheap enough to poll. */
    status() {
        const g = (id) => this.x.othr_get(this.h, id);
        const pin = g(GET.inPower);
        const pout = g(GET.outPower);
        const locked = g(GET.locked) > 0;
        // Every radar being tracked: one at most in audio; in IQ as many as
        // are in the band, each with where it is and how wide.
        const radars = [];
        for (let i = 0, n = g(GET.radars); i < n; i++) {
            const r = (f) => this.x.othr_radar(this.h, i, f);
            radars.push({ rateHz: r(RADAR.rateHz), lockedS: r(RADAR.lockedS), centreHz: r(RADAR.centreHz), widthHz: r(RADAR.widthHz) });
        }
        return {
            supported: this.supported,
            iq: this.iq,
            radars,
            locked,
            rateHz: g(GET.rateHz),
            score: g(GET.score),
            // How much quieter the stage's output is than its input, before
            // make-up: with a radar locked, that is the radar.
            reductionDb: locked && pin > 0 && pout > 0 ? Math.max(0, 10 * Math.log10(pin / pout)) : 0,
            lockedS: g(GET.lockedS),
            latencyMs: 1000 * this.latencySamples / this.sampleRate,
            makeupDb: 20 * Math.log10(Math.max(1, g(GET.gain))),
            locks: g(GET.locks),
            backend: this.backend,
        };
    }
}

// Which radar, as far as a sweep rate can say. In audio only the rate is
// visible: the width, which tells a 50 Hz Cyprus from a 50 Hz Foghorn, is wider
// than any SSB passband. The rates are the ones the IARU Region 1 Intruder
// Watch logs month after month.
const RADARS = [
    { hz: 40, name: 'probably the Russian 29B6 “Kontayner”' },
    { hz: 20, name: 'probably the Russian 29B6 “Kontayner” in its 20 Hz mode' },
    { hz: 50, name: 'the British radar on Cyprus or a Chinese “Foghorn” — both use 50 Hz' },
    { hz: 25, name: 'the British radar on Cyprus or a Chinese “Foghorn” — both use 25 Hz' },
    { hz: 42, name: 'probably a Chinese “Foghorn”' },
    { hz: 47.7, name: 'probably a Chinese “Foghorn”' },
    { hz: 66.67, name: 'probably a Chinese “Foghorn”' },
    { hz: 83.33, name: 'probably a Chinese “Foghorn”' },
];

export function radarName(rateHz, widthHz = 0) {
    const near = (hz) => Math.abs(rateHz - hz) < 0.012 * hz;
    // IQ sees the width, and the width settles the one real ambiguity, part of
    // the time: the Cyprus radar is 20 kHz wide, a Foghorn 10 or 20.
    if (widthHz > 0 && (near(50) || near(25)) && widthHz < 15000) {
        return `probably a Chinese “Foghorn” — at ${near(50) ? 50 : 25} Hz the British radar on Cyprus is 20 kHz wide`;
    }
    for (const r of RADARS) {
        if (near(r.hz)) return r.name;
    }
    return 'not a rate any of the well-known radars uses';
}

function duration(s) {
    if (s < 90) return `${Math.round(s)} s`;
    return `${Math.floor(s / 60)} min ${String(Math.round(s % 60)).padStart(2, '0')} s`;
}

const rateText = (hz) => (hz >= 99.95 ? hz.toFixed(0) : hz.toFixed(1));

function kHz(hz) {
    return `${(Math.abs(hz) / 1000).toFixed(1)} kHz`;
}

/** The tag's tooltip, and the panel's status line, from a status(). */
export function describeOthr(st) {
    if (!st || !st.locked) return null;
    const rate = rateText(st.rateHz);
    const tail = `Locked for ${duration(st.lockedS)}.\n`
        + `The canceller adds ${Math.round(st.latencyMs)} ms of delay. Click to switch it off.`;
    if (st.iq && st.radars && st.radars.length) {
        // In IQ: each radar, with its place in the band and its width.
        // No width: the stream (12 kHz IQ, say) is narrower than the radar,
        // which fills it, so there is neither a width nor a place to give.
        const lines = st.radars.map((r) => `${rateText(r.rateHz)} sweeps a second, `
            + (r.widthHz > 0
                ? `${kHz(r.widthHz)} wide, `
                    + (Math.abs(r.centreHz) < 50 ? 'on the dial' : `${kHz(r.centreHz)} ${r.centreHz > 0 ? 'above' : 'below'} the dial`)
                : 'filling the stream')
            + `: ${radarName(r.rateHz, r.widthHz)}.`);
        const n = st.radars.length;
        return {
            rate,
            count: n,
            name: n === 1 ? radarName(st.radars[0].rateHz, st.radars[0].widthHz) : `${n} radars`,
            lines,
            title: `${n === 1 ? 'Over-the-horizon radar' : `${n} over-the-horizon radars`} in the IQ stream, cancelled ahead of the demodulator:\n`
                + lines.join('\n') + '\n'
                + tail,
        };
    }
    return {
        rate,
        count: 1,
        name: radarName(st.rateHz),
        lines: [`${rate} sweeps a second: ${radarName(st.rateHz)}.`],
        title: `Over-the-horizon radar, ${rate} sweeps a second: ${radarName(st.rateHz)}.\n`
            + `Cancelling it: ${st.reductionDb.toFixed(0)} dB taken out`
            + (st.makeupDb >= 0.5 ? `, ${st.makeupDb.toFixed(0)} dB of level put back` : '')
            + '. ' + tail,
    };
}
