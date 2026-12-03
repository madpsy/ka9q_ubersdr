// What the HamNoise worker does with a message, apart from being a worker, so
// the tests can drive it directly. worker.entry.js wires it to `self`.
//
//   in:  { type: 'init', bytes, modelId, rate, wet }   a module and a stream
//        { type: 'push', samples }                     audio at the stream rate
//        { type: 'wet', wet }                          the Strength slider, 0..1
//        { type: 'reset' }                             forget, as on a retune
//   out: { type: 'ready', modelId, latencySamples }
//        { type: 'out', samples }                      denoised audio, any length
//        { type: 'stats', load, paused }               every STATS_SECONDS
//        { type: 'error', message }
//
// `load` is the share of real time the worker spent denoising over the last
// stretch: 0.2 is a fifth of a core, 1 is falling behind.

import { HamNoiseDenoiser, instantiateHamNoise } from './denoiser.js';

const STATS_SECONDS = 2;

export function createHamNoiseHost(post, deps = {}) {
    const now = deps.now || (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    const instantiate = deps.instantiate || instantiateHamNoise;

    let d = null;
    let rate = 0;
    let gen = 0;            // which init the current denoiser came from
    let busyMs = 0;         // time spent in process() since the last stats
    let audioMs = 0;        // audio pushed since the last stats

    async function init(msg) {
        const mine = ++gen;
        d = null;
        try {
            const exports = await instantiate(msg.bytes);
            if (mine !== gen) return;    // superseded while compiling
            d = new HamNoiseDenoiser(exports, msg.rate, msg.modelId);
            d.setWet(msg.wet == null ? 1 : msg.wet);
            rate = msg.rate;
            busyMs = 0;
            audioMs = 0;
            post({ type: 'ready', modelId: msg.modelId, latencySamples: d.latencySamples });
        } catch (e) {
            if (mine !== gen) return;
            const text = String((e && e.message) || e);
            // The voice model is built with WebAssembly SIMD; a browser without
            // it refuses to compile the module at all.
            post({
                type: 'error',
                message: ['simd', 'v128', 'invalid', 'compil'].some((w) => text.toLowerCase().includes(w))
                    ? 'this browser cannot run the model (it needs WebAssembly SIMD)'
                    : text,
            });
        }
    }

    function push(samples) {
        if (!d) return;
        const t0 = now();
        let out;
        try {
            out = d.process(samples);
        } catch (e) {
            d = null;
            post({ type: 'error', message: String((e && e.message) || e) });
            return;
        }
        busyMs += now() - t0;
        audioMs += (samples.length / rate) * 1000;
        const copy = new Float32Array(out);
        post({ type: 'out', samples: copy }, [copy.buffer]);
        if (audioMs >= STATS_SECONDS * 1000) {
            post({ type: 'stats', load: busyMs / audioMs, paused: d.paused });
            busyMs = 0;
            audioMs = 0;
        }
    }

    return function onMessage(msg) {
        if (!msg || typeof msg !== 'object') return undefined;
        switch (msg.type) {
            case 'init': return init(msg);
            case 'push': return push(msg.samples);
            case 'wet': if (d) d.setWet(msg.wet); return undefined;
            case 'reset': if (d) d.reset(); return undefined;
            default: return undefined;
        }
    };
}
