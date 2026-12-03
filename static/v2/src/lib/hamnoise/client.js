// The HamNoise engine as the audio player sees it: one per page, like RM Noise
// (lib/rmnoise.js), and the same contract — `process(input, rate)` returns the
// denoised block, or null for "play what you already had".
//
// WHY A WORKER
// ------------
// The noise stage is a ScriptProcessorNode, not an AudioWorklet, because a
// worklet needs a secure context and this interface is often served plain over
// a LAN (see AudioPlayer's client noise stage). A ScriptProcessor runs on the
// main thread, and the voice model is a fifth of a core or so: on the thread
// that draws the spectrum and the waterfall that would be visible. A Worker
// needs no secure context, so the model runs in one (worker.entry.js) and the
// ScriptProcessor only posts audio to it and plays what has come back.
//
// THE QUEUE
// ---------
// Each block the ScriptProcessor hands over is posted, and the block it plays
// is taken from what the worker has returned so far. Playback starts once a
// block and a half is queued: enough that the answer to the block just posted
// is never needed before the next callback, with half a block to spare for a
// worker that answers late. Running dry is an underrun: the dry block plays
// and the queue primes again, which is a skip rather than a silence.
//
// What it costs in delay: about one ScriptProcessor block for the round trip,
// plus the model's own 35-50 ms (denoiser.js, latencySamples).
//
// LOADING
// -------
// Nothing is fetched until the engine is chosen. Then the worker
// (dist/hamnoise-worker.js) and the model for the mode — denoise-voice.wasm
// (4.3 MB, both voice models) or denoise-cw.wasm (1.7 MB, both CW models),
// committed in static/v2/hamnoise/ — come
// from the receiver, and from the browser's cache after that. Leaving the
// engine ends the worker: it is a fifth of a core and the memory of a model,
// for a stage nobody is listening through.

import { MODEL_CW, MODEL_FILES, MODEL_NAMES, MODEL_VOICE, modelForMode } from './denoiser.js';

export const WORKER_URL = 'dist/hamnoise-worker.js';
// The CPU figure past which the panel warns: the worker is keeping up, but not
// by much, and a busier page or a slower phone would tip it over.
export const LOAD_WARN = 0.7;
// Past this, under Auto, the full model is given up for the light one. At 1
// the worker cannot keep up at all and the queue never fills, so what plays is
// the input, untouched: the operator hears no NR and nothing saying why. A
// Raspberry Pi 4 runs the full models at a third of real time and the light
// ones at a twentieth of a core, so this is not hypothetical.
export const LOAD_FALLBACK = 0.9;
const PRIME_BLOCKS = 1.5;

export function createHamNoise(deps = {}) {
    const env = {
        createWorker: deps.createWorker || ((url) => new Worker(url)),
        fetch: deps.fetch || ((url) => fetch(url)),
    };

    const listeners = new Set();
    const emit = () => {
        for (const fn of Array.from(listeners)) {
            try { fn(); } catch (e) { /* a listener's fault, not ours */ }
        }
    };

    let worker = null;
    let wanted = false;        // the engine is chosen and running
    let mode = '';
    let choice = 'auto';       // 'auto', or a model's name (denoiser.js MODEL_IDS)
    let wet = 1;
    let rate = 0;              // the stream rate the worker was set up for
    let modelId = MODEL_VOICE; // the model the worker has, or is getting
    let light = false;         // Auto has fallen back to the light models
    let initGen = 0;
    const bytes = new Map();   // file -> Promise<ArrayBuffer>: two models to a file

    // The output queue, at the stream rate.
    let q = new Float32Array(16384);
    let qStart = 0;
    let qLen = 0;
    let primed = false;

    const api = {
        status: 'off',         // 'off' | 'loading' | 'ready' | 'error'
        error: null,
        load: 0,               // share of a core, from the worker
        paused: false,         // the model is idle on a silent channel
        latencyMs: 0,
        underruns: 0,
        model: 'voice',        // 'voice' | 'voice-light' | 'cw' | 'cw-light': running, or loading
        fellBack: false,       // Auto is on the light models: the full ones could not keep up

        on(event, fn) {
            if (event !== 'change') return () => {};
            listeners.add(fn);
            return () => listeners.delete(fn);
        },

        /** The engine has been chosen (true) or left (false). */
        setActive(on) {
            if (on === wanted) return;
            wanted = on;
            if (on) {
                if (rate) startModel();
            } else {
                stop();
            }
        },

        /** The receiver's mode, for the Auto model choice. */
        setMode(m) {
            mode = m;
            reconsider();
        },

        /** 'auto', or a model's name: 'voice' | 'voice-light' | 'cw' | 'cw-light'. */
        setChoice(c) {
            const next = Object.values(MODEL_NAMES).includes(c) ? c : 'auto';
            // A new choice is a new start: Auto gets another go at the full model.
            if (next !== choice) { light = false; api.fellBack = false; }
            choice = next;
            reconsider();
        },

        /** Strength, 0..1: the share of the model's output in the mix. */
        setWet(w) {
            wet = Math.max(0, Math.min(1, Number(w)));
            if (worker) worker.postMessage({ type: 'wet', wet });
        },

        /** Forget the audio so far, as a retune should. */
        reset() {
            clearQueue();
            if (worker) worker.postMessage({ type: 'reset' });
        },

        /**
         * One ScriptProcessor block: posts it, and returns the block to play,
         * or null to play the input as it is.
         */
        process(input, sampleRate) {
            if (!wanted || api.status === 'error') return null;
            if (sampleRate !== rate) {
                rate = sampleRate;
                startModel();
                return null;
            }
            if (!worker || api.status !== 'ready') return null;
            const copy = new Float32Array(input);
            worker.postMessage({ type: 'push', samples: copy }, [copy.buffer]);

            const need = input.length;
            if (!primed) {
                if (qLen < need * PRIME_BLOCKS) return null;
                primed = true;
            }
            if (qLen < need) {
                primed = false;
                api.underruns += 1;
                emit();
                return null;
            }
            const out = new Float32Array(need);
            for (let i = 0; i < need; i++) out[i] = q[(qStart + i) % q.length];
            qStart = (qStart + need) % q.length;
            qLen -= need;
            return out;
        },
    };

    function setState(patch) {
        Object.assign(api, patch);
        emit();
    }

    function clearQueue() {
        qStart = 0;
        qLen = 0;
        primed = false;
    }

    function enqueue(samples) {
        if (qLen + samples.length > q.length) {
            // Grow rather than drop: a backlog means the worker answered a
            // burst at once, and the audio in it is still to be played.
            const bigger = new Float32Array(Math.max(q.length * 2, qLen + samples.length));
            for (let i = 0; i < qLen; i++) bigger[i] = q[(qStart + i) % q.length];
            q = bigger;
            qStart = 0;
        }
        for (let i = 0; i < samples.length; i++) q[(qStart + qLen + i) % q.length] = samples[i];
        qLen += samples.length;
        // More than half a second queued is delay nobody asked for: drop the
        // oldest, back to a block and a half's worth.
        if (rate && qLen > rate / 2) {
            const keep = Math.ceil(1024 * PRIME_BLOCKS);
            qStart = (qStart + (qLen - keep)) % q.length;
            qLen = keep;
        }
    }

    function getBytes(id) {
        const file = MODEL_FILES[id];
        if (!bytes.has(file)) {
            const p = Promise.resolve(env.fetch(file)).then((r) => {
                if (!r.ok) throw new Error(`the receiver could not supply the model (HTTP ${r.status})`);
                return r.arrayBuffer();
            });
            // A failed fetch is not remembered: choosing the engine again retries.
            p.catch(() => bytes.delete(file));
            bytes.set(file, p);
        }
        return bytes.get(file);
    }

    function ensureWorker() {
        if (worker) return worker;
        const w = env.createWorker(WORKER_URL);
        w.onmessage = (e) => onWorker(w, e.data);
        w.onerror = () => {
            if (worker !== w) return;
            fail('the denoiser worker failed to load');
        };
        worker = w;
        return w;
    }

    function startModel() {
        if (!wanted || !rate) return;
        const id = modelForMode(mode, choice, light);
        modelId = id;
        const gen = ++initGen;
        clearQueue();
        setState({
            status: 'loading', error: null, load: 0, paused: false,
            model: MODEL_NAMES[id],
        });
        let w;
        try {
            w = ensureWorker();
        } catch (e) {
            fail('the browser would not start a worker');
            return;
        }
        getBytes(id).then((buf) => {
            if (gen !== initGen || worker !== w) return;
            // A copy goes: the original stays cached for the next time.
            const mine = buf.slice(0);
            w.postMessage({ type: 'init', bytes: mine, modelId: id, rate, wet }, [mine]);
        }).catch((e) => {
            if (gen === initGen) fail(String((e && e.message) || e));
        });
    }

    function reconsider() {
        if (!wanted || !rate) return;
        if (modelForMode(mode, choice, light) !== modelId || api.status === 'error') startModel();
    }

    function onWorker(w, msg) {
        if (worker !== w || !msg) return;
        if (msg.type === 'ready') {
            if (msg.modelId !== modelId) return;   // an init since superseded
            clearQueue();
            setState({ status: 'ready', latencyMs: rate ? (msg.latencySamples / rate) * 1000 : 0 });
        } else if (msg.type === 'out') {
            if (api.status === 'ready') enqueue(msg.samples);
        } else if (msg.type === 'stats') {
            setState({ load: msg.load, paused: !!msg.paused });
            if (choice === 'auto' && !light && msg.load > LOAD_FALLBACK) {
                light = true;
                api.fellBack = true;
                startModel();
            }
        } else if (msg.type === 'error') {
            fail(msg.message);
        }
    }

    function fail(error) {
        stopWorker();
        setState({ status: 'error', error, load: 0, paused: false });
    }

    function stopWorker() {
        if (worker) { try { worker.terminate(); } catch (e) { /* gone */ } }
        worker = null;
        initGen += 1;
        clearQueue();
    }

    function stop() {
        stopWorker();
        rate = 0;
        // Leaving the engine forgets the fallback: next time, on a quieter
        // page or after a reload, the full model gets another chance.
        light = false;
        api.fellBack = false;
        setState({ status: 'off', error: null, load: 0, paused: false, latencyMs: 0, underruns: 0 });
    }

    return api;
}

let shared = null;
/** The page's one HamNoise engine. */
export function getHamNoise() {
    if (!shared) shared = createHamNoise();
    return shared;
}

export { MODEL_CW, MODEL_VOICE };
