// HamNoise, the client NR's neural engine (src/lib/hamnoise/).
//
// What matters here:
//
//   * **The committed models are the pinned ones**, and they load and run
//     under node exactly as the worker runs them.
//   * **The resampler is upstream's**, to float rounding: the polyphase table
//     is a speed-up, not a different filter.
//   * **It denoises**: band noise alone comes out far quieter; Strength 0 is
//     the input, delayed; silence costs nothing (the model is not run).
//   * **The plumbing holds**: the worker host answers init and push; the client
//     plays the input until the model is ready and primed, picks the model by
//     mode, refetches nothing it already has, and stops the worker when the
//     engine is left.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const H = require('./.build/hamnoise.cjs');
const { denoiser: D } = H;

const V2 = path.resolve(__dirname, '..');
const modelBytes = (id) => fs.readFileSync(path.join(V2, D.MODEL_FILES[id]));

let pass = 0;
let chain = Promise.resolve();
const t = (name, fn) => {
    chain = chain.then(async () => {
        try { await fn(); console.log('ok    ' + name); pass++; }
        catch (e) { console.log('FAIL  ' + name + '\n      ' + (e && e.stack || e)); process.exitCode = 1; }
    });
};

const RATE = 12000;
let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296) * 2 - 1;
const noise = (n, amp) => Float32Array.from({ length: n }, () => amp * rnd());
const rms = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / Math.max(1, a.length));
const db = (x) => 20 * Math.log10(x);

async function runDenoiser(id, input, wet = 1, block = 1024) {
    const d = new D.HamNoiseDenoiser(await D.instantiateHamNoise(modelBytes(id)), RATE, id);
    d.setWet(wet);
    const parts = [];
    for (let i = 0; i < input.length; i += block) parts.push(Float32Array.from(d.process(input.subarray(i, i + block))));
    const out = new Float32Array(parts.reduce((s, p) => s + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return { d, out };
}

// ── the models ───────────────────────────────────────────────────────────────

t('the committed models are the pinned files (hamnoise/README.md)', () => {
    const sha = (id) => crypto.createHash('sha256').update(modelBytes(id)).digest('hex');
    assert.strictEqual(sha(D.MODEL_CW), '7e39fbba322dc9aa88135cf4eb1b27dc2f278997e1ef7a734d2159ae9435535b');
    assert.strictEqual(sha(D.MODEL_VOICE), 'd032f7cf2c36df685a253772eb4ea50c6a19d0e9b54e27c409a72aa0d9dacd97');
});

t('each module imports nothing and runs both its models, full and light, at 9600 Hz', async () => {
    const hops = {};
    for (const id of [D.MODEL_CW, D.MODEL_CW_LIGHT, D.MODEL_VOICE, D.MODEL_VOICE_LIGHT]) {
        const m = new WebAssembly.Module(modelBytes(id));
        assert.deepStrictEqual(WebAssembly.Module.imports(m), []);
        const x = await D.instantiateHamNoise(modelBytes(id));
        assert.strictEqual(x.denoise_web_init(), 0);
        assert.strictEqual(x.denoise_web_set_model(id), 0, `model ${id} is in ${D.MODEL_FILES[id]}`);
        assert.strictEqual(x.denoise_web_sample_rate(), 9600);
        hops[id] = x.denoise_web_hop_length();
    }
    // The light pair is HamNoise's first design (15 ms hops), the full pair its v2 (10 ms).
    assert.deepStrictEqual(hops, { 0: 144, 1: 144, 2: 96, 3: 96 });
    // And a file does not have the other kind's models.
    const cw = await D.instantiateHamNoise(modelBytes(D.MODEL_CW));
    cw.denoise_web_init();
    assert.notStrictEqual(cw.denoise_web_set_model(D.MODEL_VOICE), 0);
});

t('modelForMode: Auto runs the full model for the mode; a named model wins', () => {
    assert.strictEqual(D.modelForMode('cwu'), D.MODEL_CW);
    assert.strictEqual(D.modelForMode('CWL'), D.MODEL_CW);
    assert.strictEqual(D.modelForMode('usb'), D.MODEL_VOICE);
    assert.strictEqual(D.modelForMode('am'), D.MODEL_VOICE);
    assert.strictEqual(D.modelForMode('usb', 'cw'), D.MODEL_CW);
    assert.strictEqual(D.modelForMode('cwu', 'voice'), D.MODEL_VOICE);
    assert.strictEqual(D.modelForMode('usb', 'cw-light'), D.MODEL_CW_LIGHT);
    assert.strictEqual(D.modelForMode('cwu', 'voice-light'), D.MODEL_VOICE_LIGHT);
    assert.strictEqual(D.modelForMode('usb', 'nonsense'), D.MODEL_VOICE);
    for (const [name, id] of Object.entries(D.MODEL_IDS)) assert.strictEqual(D.MODEL_NAMES[id], name);
});

// ── the resampler ────────────────────────────────────────────────────────────

// Upstream's SincResampler (web/public/denoise-worklet.js at 67ba309), verbatim
// but for layout: the reference the table-driven one has to match.
class UpstreamSinc {
    constructor(fromRate, toRate, onSample, radius) {
        this.onSample = onSample; this.radius = radius; this.step = fromRate / toRate;
        this.position = 0; this.baseIndex = -radius; this.buffer = new Array(radius).fill(0);
        this.cutoffNorm = (Math.min(fromRate, toRate) * 0.475) / fromRate;
    }
    process(input) {
        for (let i = 0; i < input.length; i += 1) this.buffer.push(input[i]);
        const lastIndex = this.baseIndex + this.buffer.length - 1;
        while (this.position + this.radius <= lastIndex) {
            this.onSample(this.sampleAt(this.position));
            this.position += this.step;
        }
        const keepFrom = Math.floor(this.position) - this.radius - 1;
        const drop = Math.max(0, keepFrom - this.baseIndex);
        if (drop > 0) { this.buffer.splice(0, drop); this.baseIndex += drop; }
    }
    sampleAt(position) {
        const center = Math.floor(position);
        let acc = 0; let weightSum = 0;
        for (let index = center - this.radius; index <= center + this.radius; index += 1) {
            const sample = this.buffer[index - this.baseIndex] ?? 0;
            const distance = position - index;
            const absDistance = Math.abs(distance);
            if (absDistance > this.radius) continue;
            const sincArg = 2 * this.cutoffNorm * distance;
            const sinc = Math.abs(sincArg) < 1e-8 ? 1 : Math.sin(Math.PI * sincArg) / (Math.PI * sincArg);
            const x = absDistance / this.radius;
            const window = 0.42 + (0.5 * Math.cos(Math.PI * x)) + (0.08 * Math.cos(2 * Math.PI * x));
            const weight = 2 * this.cutoffNorm * sinc * window;
            acc += sample * weight; weightSum += weight;
        }
        return Math.abs(weightSum) > 1e-8 ? acc / weightSum : 0;
    }
}

t('the polyphase resampler matches upstream’s, down and up, at the usual rates', () => {
    for (const [from, to, radius] of [[12000, 9600, 128], [9600, 12000, 16], [24000, 9600, 128], [9600, 48000, 16], [44100, 9600, 128]]) {
        const input = noise(from, 0.5);   // a second
        const ref = [];
        const mine = [];
        const a = new UpstreamSinc(from, to, (s) => ref.push(s), radius);
        const b = new D.PolyphaseResampler(from, to, radius);
        // Odd block sizes, so the buffer bookkeeping is exercised at every phase.
        for (let i = 0, k = 0; i < input.length; k++) {
            const n = [997, 128, 1024, 61][k % 4];
            a.process(input.subarray(i, i + n));
            b.process(input.subarray(i, i + n), (s) => mine.push(s));
            i += n;
        }
        assert.strictEqual(mine.length, ref.length, `${from}->${to}: count`);
        let worst = 0;
        for (let i = 0; i < ref.length; i++) worst = Math.max(worst, Math.abs(mine[i] - ref[i]));
        assert.ok(worst < 1e-5, `${from}->${to}: worst difference ${worst}`);
    }
});

// ── the denoiser ─────────────────────────────────────────────────────────────

t('band noise alone comes out far quieter, with every model', async () => {
    const input = noise(RATE * 4, 0.1);
    for (const id of [D.MODEL_CW, D.MODEL_CW_LIGHT, D.MODEL_VOICE, D.MODEL_VOICE_LIGHT]) {
        const { out } = await runDenoiser(id, input);
        const cut = db(rms(input.subarray(RATE * 2))) - db(rms(out.subarray(RATE * 2)));
        assert.ok(cut > 20, `model ${id}: only ${cut.toFixed(1)} dB off band noise`);
    }
});

t('Strength 0 is the input, delayed by latencySamples and limited to the model’s band', async () => {
    // A 1 kHz tone: well inside the band, so the band limit leaves it alone.
    const input = Float32Array.from({ length: RATE * 2 }, (_, i) => 0.3 * Math.sin(2 * Math.PI * 1000 * i / RATE));
    const { d, out } = await runDenoiser(D.MODEL_VOICE, input, 0);
    const lag = d.latencySamples;
    // Find the lag that lines the output up best, and check it is the one stated.
    let best = 0;
    let bestErr = Infinity;
    for (let L = lag - 20; L <= lag + 20; L++) {
        let e = 0;
        for (let i = RATE; i < RATE + 2000; i++) e += (out[i] - input[i - L]) ** 2;
        if (e < bestErr) { bestErr = e; best = L; }
    }
    assert.ok(Math.abs(best - lag) <= 12, `stated ${lag}, measured ${best}`);
    assert.ok(Math.sqrt(bestErr / 2000) < 0.01, `residual ${Math.sqrt(bestErr / 2000)}`);
});

t('the output keeps pace with the input, less the startup delay', async () => {
    const input = noise(RATE * 3, 0.1);
    for (const id of [D.MODEL_CW, D.MODEL_VOICE]) {
        const { d, out } = await runDenoiser(id, input, 1, 777);
        const short = input.length - out.length;
        assert.ok(short >= 0 && short <= d.latencySamples + 1024, `model ${id}: ${short} samples short`);
    }
});

t('silence: the model stops running and the output is silent', async () => {
    const { d, out } = await runDenoiser(D.MODEL_VOICE, new Float32Array(RATE * 3));
    assert.strictEqual(d.paused, true);
    assert.strictEqual(Math.max(...out.map(Math.abs)), 0);
    // It ran for the first half second, then not at all: compare with a run on noise.
    const busy = await runDenoiser(D.MODEL_VOICE, noise(RATE * 3, 0.1));
    assert.ok(d.modelMs < busy.d.modelMs / 3, `silent ${d.modelMs} ms vs busy ${busy.d.modelMs} ms`);
});

// ── the worker host ──────────────────────────────────────────────────────────

t('worker host: init answers ready, push answers out, stats arrive', async () => {
    const posted = [];
    const host = H.createHamNoiseHost((m) => posted.push(m));
    await host({ type: 'init', bytes: modelBytes(D.MODEL_CW), modelId: D.MODEL_CW, rate: RATE, wet: 1 });
    assert.strictEqual(posted[0].type, 'ready');
    assert.strictEqual(posted[0].modelId, D.MODEL_CW);
    assert.ok(posted[0].latencySamples > 0);
    const block = noise(1024, 0.1);
    for (let i = 0; i < 30; i++) host({ type: 'push', samples: block });
    const outs = posted.filter((m) => m.type === 'out');
    assert.strictEqual(outs.length, 30);
    assert.ok(outs.every((m) => m.samples instanceof Float32Array));
    const stats = posted.find((m) => m.type === 'stats');
    assert.ok(stats && stats.load >= 0 && stats.load < 1, 'a stats message with a load');
});

t('worker host: a module that will not compile is an error, not a throw', async () => {
    const posted = [];
    const host = H.createHamNoiseHost((m) => posted.push(m));
    await host({ type: 'init', bytes: new Uint8Array([0, 97, 115, 109, 9, 9, 9, 9]), modelId: 2, rate: RATE });
    assert.strictEqual(posted.length, 1);
    assert.strictEqual(posted[0].type, 'error');
    // And a push with no denoiser is ignored.
    host({ type: 'push', samples: noise(1024, 0.1) });
    assert.strictEqual(posted.length, 1);
});

// ── the client ───────────────────────────────────────────────────────────────

// A worker that runs the real host in the same thread, asynchronously, as a
// browser worker would answer.
function fakeWorkerEnv() {
    const made = [];
    const fetched = [];
    const createWorker = (url) => {
        const w = {
            url, terminated: false, onmessage: null, onerror: null, sent: [],
            postMessage(msg) {
                w.sent.push(msg.type);
                if (w.terminated) return;
                Promise.resolve().then(() => host(msg));
            },
            terminate() { w.terminated = true; },
        };
        const host = H.createHamNoiseHost((m) => {
            if (!w.terminated && w.onmessage) w.onmessage({ data: m });
        });
        made.push(w);
        return w;
    };
    const fetchFn = async (url) => {
        fetched.push(url);
        const buf = fs.readFileSync(path.join(V2, url));
        return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    };
    return { made, fetched, deps: { createWorker, fetch: fetchFn } };
}

const settle = () => new Promise((r) => setTimeout(r, 0));
async function until(cond, what) {
    for (let i = 0; i < 400; i++) {
        if (cond()) return;
        await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('timed out waiting for ' + what);
}

t('client: nothing is fetched or started until the engine is chosen and audio flows', async () => {
    const env = fakeWorkerEnv();
    const hn = H.createHamNoise(env.deps);
    hn.setMode('usb');
    assert.strictEqual(hn.process(noise(1024, 0.1), RATE), null);
    await settle();
    assert.strictEqual(env.made.length, 0);
    assert.strictEqual(env.fetched.length, 0);
    hn.setActive(true);
    await settle();
    assert.strictEqual(env.made.length, 0, 'no audio yet, so no rate, so no worker');
    assert.strictEqual(hn.process(noise(1024, 0.1), RATE), null);
    await until(() => hn.status === 'ready', 'ready');
    assert.deepStrictEqual(env.fetched, ['hamnoise/denoise-voice.wasm']);
    assert.strictEqual(hn.model, 'voice');
});

t('client: plays the input until a block and a half is queued, then the model’s audio', async () => {
    const env = fakeWorkerEnv();
    const hn = H.createHamNoise(env.deps);
    hn.setMode('cwu');
    hn.setActive(true);
    hn.process(noise(1024, 0.1), RATE);
    await until(() => hn.status === 'ready', 'ready');
    let played = null;
    let n = 0;
    while (!played && n < 20) {
        played = hn.process(noise(1024, 0.1), RATE);
        n++;
        await settle();
    }
    assert.ok(played, 'the model’s audio after priming');
    assert.strictEqual(played.length, 1024);
    assert.ok(n >= 2, 'not before the queue had primed');
    assert.strictEqual(hn.model, 'cw');
    // Steady state: every block from here on comes from the model.
    for (let i = 0; i < 20; i++) {
        assert.ok(hn.process(noise(1024, 0.1), RATE), `block ${i}`);
        await settle();
    }
});

t('client: a mode change under Auto swaps the model; the bytes are fetched once each', async () => {
    const env = fakeWorkerEnv();
    const hn = H.createHamNoise(env.deps);
    hn.setMode('usb');
    hn.setActive(true);
    hn.process(noise(1024, 0.1), RATE);
    await until(() => hn.status === 'ready' && hn.model === 'voice', 'voice ready');
    hn.setMode('cwu');
    assert.strictEqual(hn.status, 'loading');
    await until(() => hn.status === 'ready' && hn.model === 'cw', 'cw ready');
    hn.setMode('lsb');
    await until(() => hn.status === 'ready' && hn.model === 'voice', 'voice again');
    assert.deepStrictEqual(env.fetched, ['hamnoise/denoise-voice.wasm', 'hamnoise/denoise-cw.wasm']);
    // A fixed choice ignores the mode.
    hn.setChoice('cw');
    await until(() => hn.status === 'ready' && hn.model === 'cw', 'cw by choice');
    hn.setMode('usb');
    await settle();
    assert.strictEqual(hn.model, 'cw');
    // The light models are in the same two files: nothing more is fetched.
    hn.setChoice('cw-light');
    await until(() => hn.status === 'ready' && hn.model === 'cw-light', 'cw light');
    hn.setChoice('voice-light');
    await until(() => hn.status === 'ready' && hn.model === 'voice-light', 'voice light');
    assert.strictEqual(env.fetched.length, 2);
});

t('client: under Auto, a device that cannot keep up falls back to the light model', async () => {
    const env = fakeWorkerEnv();
    const hn = H.createHamNoise(env.deps);
    hn.setMode('usb');
    hn.setActive(true);
    hn.process(noise(1024, 0.1), RATE);
    await until(() => hn.status === 'ready' && hn.model === 'voice', 'voice ready');
    const overloaded = () => env.made[0].onmessage({ data: { type: 'stats', load: 1.3, paused: false } });
    overloaded();
    assert.strictEqual(hn.fellBack, true);
    await until(() => hn.status === 'ready' && hn.model === 'voice-light', 'voice light');
    // And it stays light for the mode: CW under the fallback is CW light.
    hn.setMode('cwu');
    await until(() => hn.status === 'ready' && hn.model === 'cw-light', 'cw light');
    // A model chosen by name is the operator's call: no fallback.
    hn.setChoice('voice');
    assert.strictEqual(hn.fellBack, false);
    await until(() => hn.status === 'ready' && hn.model === 'voice', 'voice by name');
    overloaded();
    await settle();
    assert.strictEqual(hn.model, 'voice');
    assert.strictEqual(hn.fellBack, false);
    // Back to Auto is a fresh start, on the full model.
    hn.setChoice('auto');
    await until(() => hn.status === 'ready' && hn.model === 'cw', 'cw full again');
});

t('client: leaving the engine terminates the worker and plays the input', async () => {
    const env = fakeWorkerEnv();
    const hn = H.createHamNoise(env.deps);
    hn.setActive(true);
    hn.process(noise(1024, 0.1), RATE);
    await until(() => hn.status === 'ready', 'ready');
    hn.setActive(false);
    assert.strictEqual(env.made[0].terminated, true);
    assert.strictEqual(hn.status, 'off');
    assert.strictEqual(hn.process(noise(1024, 0.1), RATE), null);
});

t('client: a model the receiver cannot supply is an error the panel can show', async () => {
    const env = fakeWorkerEnv();
    const hn = H.createHamNoise({
        ...env.deps,
        fetch: async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }),
    });
    hn.setActive(true);
    hn.process(noise(1024, 0.1), RATE);
    await until(() => hn.status === 'error', 'error');
    assert.match(hn.error, /HTTP 404/);
    assert.strictEqual(hn.process(noise(1024, 0.1), RATE), null);
});

t('NR defaults: HamNoise starts on Auto at full strength', () => {
    assert.strictEqual(H.NR_DEFAULTS.hnModel, 'auto');
    assert.strictEqual(H.NR_DEFAULTS.hnStrength, 100);
    assert.ok(H.LOAD_WARN > 0 && H.LOAD_WARN < 1);
    assert.ok(H.LOAD_FALLBACK > H.LOAD_WARN && H.LOAD_FALLBACK < 1);
});

chain.then(() => console.log(`\n${pass} passed`));
