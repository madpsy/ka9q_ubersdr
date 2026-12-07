// HamNoise: a neural denoiser for ham audio, run on demodulated audio in this
// client. The model is e04's (github.com/e04/HamNoise, MIT): a small GRU over a
// spectral frame, trained on HF noise, one network for CW and one for voice.
// The two WebAssembly files are upstream's builds, committed in
// static/v2/hamnoise/ with their hashes (README.md there).
//
// This file is the pure part: given the module's exports, turn audio at the
// stream's rate into denoised audio at the same rate. No AudioContext and no
// worker, so the node tests and the benchmark run exactly what the worker runs
// (worker.entry.js, which is all plumbing).
//
// What the module does is fixed by the model: it runs at 9600 Hz, in hops of
// 144 samples (the CW model, 15 ms) or 96 (the voice model, 10 ms), and its
// output lags its input by a few hops. Everything else is here:
//
//   stream rate --[downsampler]--> 9600 Hz --[model, a hop at a time]--
//       mix with the input, delayed by the model's latency, by `wet` --
//       --[upsampler]--> stream rate
//
// It follows upstream's AudioWorklet (web/public/denoise-worklet.js) step for
// step, with one change made for speed and none to the sound: the resamplers
// work their filter weights out once per phase instead of once per sample.
// The rates are rational multiples of each other (12000 / 9600 is 5 / 4), so
// a resampler only ever needs a handful of distinct fractional positions, and
// upstream's own windowed-sinc weights for each can be tabulated. The idea is
// from the FTDX10 remote's port (Eugen68/FTDX10_FTX-1_Network_Remote#60),
// which measured the CW model going from 2x real time to 74x on it.

// Four models, upstream's ids (denoise_web.c), two to a file. The light ones
// are HamNoise's first design: one GRU of 64 units over a 256-point frame, in
// hops of 144 samples (15 ms). The full ones are its "v2": a band-split RNN,
// far larger, in hops of 96 (10 ms). Measured on 30 s of real off-air audio
// (December 2026): the full models are clearly the better denoisers — on 20 m
// SSB voice full left the speech at its level with the floor 38 dB down, where
// voice light took the speech down 16 dB with the noise; on 20 m CW, CW full
// left a floor of -79 dBFS to CW light's -56. But in a share of one core, per
// stream: light 0.3-0.8% on a Mac or a Ryzen and 4% on a Raspberry Pi 4; full
// 13-18% on a Mac, 40-70% on a busy Ryzen, and 270-370% on a Pi 4, which
// cannot run them at all. Upstream's own app, at the commit these files come
// from, runs the full pair too: its CW and Voice choices are CW full and voice
// full, and the light models are reachable only through two saved settings
// (legacyCw, legacyVoice) that its UI never sets. Auto here runs the full
// pair, and drops to the light pair on a device that cannot keep up
// (client.js, LOAD_FALLBACK).
export const MODEL_CW_LIGHT = 0;
export const MODEL_VOICE_LIGHT = 1;
export const MODEL_VOICE = 2;
export const MODEL_CW = 3;

// Which file has which model: upstream splits them (denoise_web.c's TARGET_CW
// and TARGET_VOICE), so a model change across the two is a different module.
const CW_FILE = 'hamnoise/denoise-cw.wasm';
const VOICE_FILE = 'hamnoise/denoise-voice.wasm';
export const MODEL_FILES = {
    [MODEL_CW_LIGHT]: CW_FILE,
    [MODEL_CW]: CW_FILE,
    [MODEL_VOICE_LIGHT]: VOICE_FILE,
    [MODEL_VOICE]: VOICE_FILE,
};

// The settings' names for them (NR_DEFAULTS.hnModel, the panel's picker).
export const MODEL_IDS = {
    voice: MODEL_VOICE,
    'voice-light': MODEL_VOICE_LIGHT,
    cw: MODEL_CW,
    'cw-light': MODEL_CW_LIGHT,
};
export const MODEL_NAMES = Object.fromEntries(Object.entries(MODEL_IDS).map(([k, v]) => [v, k]));

// Upstream's resampler radii, in input samples: generous going down, where the
// filter is what keeps the band above 4.5 kHz out of the model; short coming
// back up, where there is nothing above the model's band to keep out.
const DOWN_RADIUS = 128;
const UP_RADIUS = 16;
// Upstream's fade in, after a start, a model change or a pause.
const MODEL_FADE_SECONDS = 0.08;
// Silence: below this for this long, the model is not run at all and the dry
// signal goes through. The FTDX10 port's numbers. A quiet receiver costs
// nothing then, which matters with the voice model on a phone.
const SILENCE_RMS = 10 ** (-70 / 20);
const SILENCE_SECONDS = 0.5;

function gcd(a, b) {
    a = Math.abs(Math.round(a));
    b = Math.abs(Math.round(b));
    while (b) [a, b] = [b, a % b];
    return a || 1;
}

/**
 * Upstream's SincResampler (Blackman-windowed sinc, cut off at 0.475 of the
 * lower rate, normalised by the sum of the weights) with the weights tabulated
 * per phase. Same output to float rounding: the weights are the same numbers,
 * computed once.
 *
 * The input is numbered from 0; `radius` zeros before it are assumed, as
 * upstream's buffer starts with them. Output n is the input at n * from / to.
 */
export class PolyphaseResampler {
    constructor(fromRate, toRate, radius) {
        const g = gcd(fromRate, toRate);
        // The step between output positions, as p / q input samples.
        this.p = Math.round(fromRate / g);
        this.q = Math.round(toRate / g);
        this.radius = radius;
        this.taps = 2 * radius + 1;
        const cutoffNorm = (Math.min(fromRate, toRate) * 0.475) / fromRate;
        // weights[k * taps + j]: phase k (position = centre + k / q), tap j
        // (input index centre - radius + j).
        this.weights = new Float32Array(this.q * this.taps);
        for (let k = 0; k < this.q; k++) {
            const frac = k / this.q;
            let sum = 0;
            const row = new Float64Array(this.taps);
            for (let j = 0; j < this.taps; j++) {
                const distance = frac + radius - j;      // position - index
                const abs = Math.abs(distance);
                if (abs > radius) continue;
                const arg = 2 * cutoffNorm * distance;
                const sinc = Math.abs(arg) < 1e-8 ? 1 : Math.sin(Math.PI * arg) / (Math.PI * arg);
                const x = abs / radius;
                const win = 0.42 + 0.5 * Math.cos(Math.PI * x) + 0.08 * Math.cos(2 * Math.PI * x);
                row[j] = 2 * cutoffNorm * sinc * win;
                sum += row[j];
            }
            for (let j = 0; j < this.taps; j++) {
                this.weights[k * this.taps + j] = Math.abs(sum) > 1e-8 ? row[j] / sum : 0;
            }
        }
        this.buf = new Float32Array(4096);
        this.reset();
    }

    reset() {
        // buf[i] is input index base + i. It starts with `radius` zeros, at
        // -radius..-1, as upstream's does.
        this.base = -this.radius;
        this.len = this.radius;
        this.buf.fill(0, 0, this.radius);
        this.centre = 0;      // integer part of the next output position
        this.phase = 0;       // its fraction, in q-ths
    }

    /** Feed `input`; `emit(sample)` is called for every output it completes. */
    process(input, emit) {
        if (this.len + input.length > this.buf.length) {
            const bigger = new Float32Array(Math.max(this.buf.length * 2, this.len + input.length));
            bigger.set(this.buf.subarray(0, this.len));
            this.buf = bigger;
        }
        this.buf.set(input, this.len);
        this.len += input.length;
        const last = this.base + this.len - 1;
        const { p, q, radius, taps, weights, buf } = this;
        // Upstream's test, position + radius <= last, in whole q-ths.
        while ((this.centre + radius) * q + this.phase <= last * q) {
            const start = this.centre - radius - this.base;
            const w = this.phase * taps;
            let acc = 0;
            for (let j = 0; j < taps; j++) acc += buf[start + j] * weights[w + j];
            emit(acc);
            this.phase += p;
            this.centre += Math.floor(this.phase / q);
            this.phase %= q;
        }
        // Keep from a sample before the next output's first tap.
        const keep = this.centre - radius - 1;
        const drop = keep - this.base;
        if (drop > 0) {
            this.buf.copyWithin(0, drop, this.len);
            this.len -= drop;
            this.base += drop;
        }
    }
}

/**
 * A denoiser over one channel of audio at `sampleRate`.
 *
 * `exports` is an instantiated HamNoise module's exports. `process(input)`
 * returns the denoised audio produced so far, which is not the same length as
 * the input: the model and the resamplers take their time. The caller queues
 * it (see client.js).
 */
export class HamNoiseDenoiser {
    constructor(exports, sampleRate, modelId) {
        this.x = exports;
        this.rate = sampleRate;
        this.wet = 1;
        this.modelId = modelId;
        const st = this.x.denoise_web_init();
        if (st !== 0) throw new Error(`HamNoise init failed (${st})`);
        this._selectModel(modelId);
        this.down = new PolyphaseResampler(sampleRate, this.modelRate, DOWN_RADIUS);
        this.up = new PolyphaseResampler(this.modelRate, sampleRate, UP_RADIUS);
        this._out = new Float32Array(1024);
        this._outLen = 0;
        this._onModelSample = (s) => this._acceptModelSample(s);
        this._onOutSample = (s) => {
            if (this._outLen === this._out.length) {
                const bigger = new Float32Array(this._out.length * 2);
                bigger.set(this._out);
                this._out = bigger;
            }
            this._out[this._outLen++] = s;
        };
        // Time spent in the model, for the load figure.
        this.modelMs = 0;
        this.paused = false;
        this.now = typeof performance !== 'undefined' ? () => performance.now() : () => Date.now();
    }

    _selectModel(modelId) {
        const st = this.x.denoise_web_set_model(modelId);
        if (st !== 0) throw new Error(`HamNoise model ${modelId} is not in this module (${st})`);
        this.modelId = modelId;
        this.modelRate = this.x.denoise_web_sample_rate();
        this.hop = this.x.denoise_web_hop_length();
        const mem = this.x.memory.buffer;
        this.inHop = new Float32Array(mem, this.x.denoise_web_input_ptr(), this.hop);
        this.outHop = new Float32Array(mem, this.x.denoise_web_output_ptr(), this.hop);
        this.mixHop = new Float32Array(this.hop);
        this.fill = 0;
        // The dry signal, delayed to line up with the model's output.
        this.dryDelay = Math.max(0, Math.trunc(this.x.denoise_web_algorithmic_latency_hops())) * this.hop;
        this.dry = new Float32Array(this.dryDelay + this.hop);
        this.dryAt = 0;
        this.fadeLen = Math.max(this.hop, Math.ceil(this.modelRate * MODEL_FADE_SECONDS));
        this.fadeLeft = this.fadeLen;
        this.quietSamples = 0;
        this.quietLimit = Math.ceil(this.modelRate * SILENCE_SECONDS);
    }

    /** 0..1, the share of the model's output in the mix: the Strength slider. */
    setWet(wet) {
        this.wet = Math.max(0, Math.min(1, Number(wet) || 0));
    }

    /** Clears the model's state and the queues, as a retune should. */
    reset() {
        this.x.denoise_web_reset();
        this.down.reset();
        this.up.reset();
        this.fill = 0;
        this.dry.fill(0);
        this.dryAt = 0;
        this._outLen = 0;
        this.fadeLeft = this.fadeLen;
        this.quietSamples = 0;
        this.paused = false;
    }

    /** Audio in at the stream rate; returns what has come out, at the same rate. */
    process(input) {
        this._outLen = 0;
        this.down.process(input, this._onModelSample);
        return this._out.subarray(0, this._outLen);
    }

    _delayDry(sample) {
        if (this.dryDelay === 0) return sample;
        const out = this.dry[this.dryAt];
        this.dry[this.dryAt] = sample;
        this.dryAt = (this.dryAt + 1) % this.dryDelay;
        return out;
    }

    _acceptModelSample(s) {
        this.inHop[this.fill++] = s;
        if (this.fill < this.hop) return;
        this.fill = 0;

        let energy = 0;
        for (let i = 0; i < this.hop; i++) energy += this.inHop[i] * this.inHop[i];
        const rms = Math.sqrt(energy / this.hop);
        if (rms < SILENCE_RMS) this.quietSamples += this.hop;
        else this.quietSamples = 0;
        const quiet = this.quietSamples >= this.quietLimit;
        if (this.paused && !quiet) {
            // Back from a pause: the model's memory is of audio long gone, so
            // it starts clean and fades in, as at the start.
            this.x.denoise_web_reset();
            this.fadeLeft = this.fadeLen;
        }
        this.paused = quiet;

        let produced = 0;
        if (!quiet) {
            const t0 = this.now();
            produced = this.x.denoise_web_process_hop(1);
            this.modelMs += this.now() - t0;
            if (produced < 0) throw new Error(`HamNoise process failed (${produced})`);
        }
        const mix = this.mixHop;
        for (let i = 0; i < this.hop; i++) {
            const dry = this._delayDry(this.inHop[i]);
            if (quiet) {
                mix[i] = dry;
                continue;
            }
            const wet = produced ? this.outHop[i] : 0;
            let fade = 1;
            if (this.fadeLeft > 0) {
                fade = 1 - this.fadeLeft / this.fadeLen;
                this.fadeLeft--;
            }
            mix[i] = dry + (wet - dry) * this.wet * fade;
        }
        this.up.process(mix, this._onOutSample);
    }

    /** Total delay through the denoiser, in stream-rate samples. */
    get latencySamples() {
        const modelSide = this.dryDelay + this.hop;
        return Math.round(modelSide * this.rate / this.modelRate) + DOWN_RADIUS + UP_RADIUS;
    }
}

/** Instantiates a HamNoise module from its bytes. It imports nothing. */
export async function instantiateHamNoise(bytes) {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    // An Emscripten "reactor": _initialize runs its static constructors and
    // sets up its stack, once, before anything else is called. Upstream's
    // worklet never calls it and gets away with it; this does it properly.
    if (typeof instance.exports._initialize === 'function') instance.exports._initialize();
    return instance.exports;
}

/**
 * Which model to run: the one chosen, or under 'auto' the full model for the
 * mode — CW's in CW, voice's otherwise — or its light one where `light` says
 * the device cannot keep up with the full (client.js).
 */
export function modelForMode(mode, choice = 'auto', light = false) {
    if (Object.prototype.hasOwnProperty.call(MODEL_IDS, choice)) return MODEL_IDS[choice];
    const m = String(mode || '').toLowerCase();
    const cw = m === 'cwu' || m === 'cwl' || m === 'cw';
    if (light) return cw ? MODEL_CW_LIGHT : MODEL_VOICE_LIGHT;
    return cw ? MODEL_CW : MODEL_VOICE;
}
