// The CW neural network in WebAssembly (static/v2/cwnn/, from ubersdr-skimmer),
// and the CW graph's decoder built on it (src/compat/cwGraphDecoder/).
//
// What matters here:
//
//   * **The committed files are the pinned ones** (cwnn/README.md).
//   * **They load and read CW under node**: clean keying at 20 WPM on a 600 Hz
//     note, in a little noise, comes back as its text, with the note and speed
//     told.
//   * **The graph's reading is cw-decoder's**: settled text cut into runs where
//     the words' confidence changes, with its costs and buckets; the speed a
//     median, and the note and speed only while something is being read.
//   * **The graph's worker decodes**: the built worker, given the receiver's
//     audio in pieces, settles the text and tells the note and speed; on a
//     retune it settles what it has under the old epoch and reads the new
//     frequency afresh.
//   * **The opener feeds it**: cw_audio_start taps the player, the audio goes
//     to the graph mono and batched, cw_audio_stop and the window closing
//     untap it, and a lookup is answered with whether it was taken.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const dir = fileURLToPath(new URL('../cwnn/', import.meta.url));
const bytes = (f) => readFileSync(dir + f);

let pass = 0;
const t = async (name, fn) => {
    try { await fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + (e && e.stack || e)); process.exitCode = 1; }
};

const MORSE = {
    A: '.-', B: '-...', C: '-.-.', D: '-..', E: '.', F: '..-.', G: '--.', H: '....', I: '..',
    J: '.---', K: '-.-', L: '.-..', M: '--', N: '-.', O: '---', P: '.--.', Q: '--.-', R: '.-.',
    S: '...', T: '-', U: '..-', V: '...-', W: '.--', X: '-..-', Y: '-.--', Z: '--..',
    0: '-----', 1: '.----', 2: '..---', 3: '...--', 4: '....-', 5: '.....', 6: '-....',
    7: '--...', 8: '---..', 9: '----.',
};

// Keyed CW: `text` at `wpm` (PARIS), a `hz` note, 5 ms rise and fall, in
// white noise `noise` below the tone's peak, with a second of quiet each end.
function keyed(text, { rate, wpm, hz, noise }) {
    const unit = Math.round(rate * 1.2 / wpm);
    const on = [];
    const gap = (n) => { for (let i = 0; i < n * unit; i++) on.push(0); };
    gap(Math.round(1 / 1.2 * wpm));
    for (const word of text.split(' ')) {
        for (const ch of word) {
            for (const el of MORSE[ch]) {
                const n = (el === '.' ? 1 : 3) * unit;
                for (let i = 0; i < n; i++) on.push(1);
                gap(1);
            }
            gap(2);
        }
        gap(4);
    }
    gap(Math.round(1 / 1.2 * wpm));
    const ramp = Math.round(rate * 0.005);
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296) * 2 - 1;
    const out = new Float32Array(on.length);
    let env = 0;
    for (let i = 0; i < on.length; i++) {
        env += Math.sign(on[i] - env) * Math.min(Math.abs(on[i] - env), 1 / ramp);
        out[i] = 0.5 * env * Math.sin(2 * Math.PI * hz * i / rate) + 0.5 * noise * rnd();
    }
    return out;
}

const createCwNn = (await import('../cwnn/cwnn.mjs')).default;

await t('the committed files are the pinned ones (cwnn/README.md)', () => {
    const sha = (f) => createHash('sha256').update(bytes(f)).digest('hex');
    assert.strictEqual(sha('cwnn.wasm'), '9df001928eeb2359b4fa2dfcb1f4390232776998683f0311143f6a307e27368c');
    assert.strictEqual(sha('cwnn.mjs'), 'f2627739be6fd947048d21f78da369d6e8901d349e9783bce7a9f2c3383355d1');
    assert.strictEqual(sha('cw-nn-wide.onnx'), 'cd5ee38106348ad86a8f2d40ef1ce7dccea0d7f7fbfd0f2dee0fd1a8a28773ae');
});

await t('clean CW at 20 WPM is read as its text, its note and speed told', async () => {
    const rate = 12000;
    const want = 'CQ CQ DE G4ABC G4ABC K';
    const audio = keyed(want, { rate, wpm: 20, hz: 600, noise: 0.05 });
    const m = await createCwNn();
    const r = new m.Reader(new Uint8Array(bytes('cw-nn-wide.onnx')), rate);
    assert.ok(r.ok(), r.error());
    let text = '';
    let sig = { pitch: 0, wpm: 0 };
    for (let i = 0; i < audio.length; i += 240) {
        text += r.push(audio.subarray(i, i + 240));
        const s = r.signal();
        if (s.pitch > 0) sig = s;
    }
    text += r.finish();
    r.delete();
    assert.strictEqual(text.trim(), want);
    assert.ok(Math.abs(sig.pitch - 600) < 25, `note ${sig.pitch} Hz`);
    assert.ok(Math.abs(sig.wpm - 20) < 3, `speed ${sig.wpm} WPM`);
});

// ── the graph's reading ─────────────────────────────────────────────────────

const R = require('./.build/cwreading.cjs');

await t('costs and buckets are cw-decoder\'s', () => {
    assert.ok(Math.abs(R.costOf('9') - 0.05) < 1e-9);
    assert.ok(Math.abs(R.costOf('0') - 0.95) < 1e-9);
    assert.strictEqual(R.bucketOf(R.costOf('9')), 'high');
    assert.strictEqual(R.bucketOf(R.costOf('8')), 'medium');    // 0.15
    assert.strictEqual(R.bucketOf(R.costOf('6')), 'low');       // 0.35
    assert.strictEqual(R.bucketOf(R.costOf('4')), 'low');       // 0.55
    assert.strictEqual(R.bucketOf(R.costOf('3')), 'poor');      // 0.65
});

await t('settled text is cut where the words\' confidence changes', () => {
    //            "CQ DE G4ABC K" — G4ABC has a 5 in it, the rest sure
    const text = 'CQ DE G4ABC K';
    const sure = '9999999959999';
    const runs = R.runsOf(text, sure);
    assert.deepStrictEqual(runs.map((r) => r.text), ['CQ DE', ' G4ABC', ' K']);
    assert.deepStrictEqual(runs.map((r) => r.conf), ['high', 'low', 'high']);
    assert.strictEqual(runs.map((r) => r.text).join(''), text);
    assert.ok(Math.abs(runs[1].cost - 0.45) < 1e-9);
    assert.deepStrictEqual(R.runsOf('', ''), []);
    // Words of the same bucket share a run, which keeps the least sure cost.
    const same = R.runsOf(' AB CD', '998997');
    assert.strictEqual(same.length, 1);
    assert.strictEqual(same[0].conf, 'medium');
    assert.ok(Math.abs(same[0].cost - 0.25) < 1e-9);
});

await t('the note and speed are told only while reading, the speed a median', () => {
    const tr = new R.SignalTracker();
    assert.deepStrictEqual(tr.stats({ pitch: 600, wpm: 20 }, 1), { pitch: 0, speed: 0 });
    tr.read(1);
    assert.deepStrictEqual(tr.stats({ pitch: 600, wpm: 20 }, 2), { pitch: 600, speed: 0 });   // two speeds so far
    assert.deepStrictEqual(tr.stats({ pitch: 600, wpm: 40 }, 3), { pitch: 600, speed: 20 });  // 20 20 40
    assert.deepStrictEqual(tr.stats({ pitch: 600, wpm: 22 }, 4), { pitch: 600, speed: 22 });  // 20 20 22 40
    assert.deepStrictEqual(tr.stats({ pitch: 600, wpm: 22 }, 1 + R.READING_SEC), { pitch: 0, speed: 0 });
});

// ── the graph's worker ──────────────────────────────────────────────────────

await t('the graph\'s worker reads the receiver\'s audio as it comes', async () => {
    // The built worker, pointed at the committed loader instead of its URL.
    const built = readFileSync(fileURLToPath(new URL('./.build/cwnn-worker.mjs', import.meta.url)), 'utf8');
    const loader = pathToFileURL(dir + 'cwnn.mjs').href;
    assert.ok(built.includes('/v2/cwnn/cwnn.mjs'), 'the worker imports the loader where it is served');
    const file = fileURLToPath(new URL('./.build/cwnn-worker.run.mjs', import.meta.url));
    (await import('node:fs')).writeFileSync(file, built.split('/v2/cwnn/cwnn.mjs').join(loader));

    const out = [];
    globalThis.self = { postMessage: (m) => out.push(m) };
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
        assert.strictEqual(url, '/v2/cwnn/cw-nn-wide.onnx');
        const b = bytes('cw-nn-wide.onnx');
        return { ok: true, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) };
    };
    try {
        await import(pathToFileURL(file).href);
        self.onmessage({ data: { t: 'open', model: '/v2/cwnn/cw-nn-wide.onnx' } });
        for (let i = 0; i < 200 && !out.some((m) => m.t === 'ready' || m.t === 'error'); i++) {
            await new Promise((r) => setTimeout(r, 10));
        }
        assert.ok(out.some((m) => m.t === 'ready'), JSON.stringify(out.find((m) => m.t === 'error')));

        const rate = 12000;
        const want = 'CQ CQ DE G4ABC G4ABC K';
        // Then four seconds of the band with nobody on it, as on the air: the
        // reader settles text a couple of seconds behind the audio.
        const keying = keyed(want, { rate, wpm: 20, hz: 600, noise: 0.05 });
        const audio = new Float32Array(keying.length + rate * 4);
        audio.set(keying);
        let seed = 11;
        for (let i = keying.length; i < audio.length; i++) {
            audio[i] = 0.025 * (((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296) * 2 - 1);
        }
        const block = Math.round(rate * 0.1);
        for (let i = 0; i < audio.length; i += block) {
            self.onmessage({ data: { t: 'audio', x: audio.slice(i, i + block), rate } });
        }
        const texts = out.filter((m) => m.t === 'text');
        const settled = texts.flatMap((m) => m.runs.map((r) => r.text)).join('');
        assert.strictEqual(settled.trim(), want);
        assert.ok(texts.some((m) => m.pending), 'text was shown pending before it settled');
        assert.strictEqual(texts[texts.length - 1].pending, '');
        assert.ok(texts.flatMap((m) => m.runs).every((r) => ['high', 'medium', 'low', 'poor'].includes(r.conf)));
        const told = out.filter((m) => m.t === 'stats' && m.pitch > 0 && m.speed > 0);
        assert.ok(told.length, 'the note and speed were told');
        const last = told[told.length - 1];
        assert.ok(Math.abs(last.pitch - 600) < 25, `note ${last.pitch} Hz`);
        assert.ok(Math.abs(last.speed - 20) < 3, `speed ${last.speed} WPM`);

        // A retune: one station, then straight away (nothing after it to
        // settle it) a flush, then another station. What was being read of
        // the first is settled under the old epoch, the second is read afresh
        // under the new one.
        out.length = 0;
        const first = keyed('TEST DL1XYZ', { rate, wpm: 20, hz: 600, noise: 0.05 });
        for (let i = 0; i < first.length; i += block) {
            self.onmessage({ data: { t: 'audio', x: first.slice(i, i + block), rate } });
        }
        self.onmessage({ data: { t: 'flush', epoch: 1 } });
        const second = keyed('QRZ DE K1ABC', { rate, wpm: 25, hz: 750, noise: 0.05 });
        const tail = new Float32Array(second.length + rate * 4);
        tail.set(second);
        for (let i = 0; i < tail.length; i += block) {
            self.onmessage({ data: { t: 'audio', x: tail.slice(i, i + block), rate } });
        }
        const of = (epoch) => out.filter((m) => m.t === 'text' && m.epoch === epoch)
            .flatMap((m) => m.runs.map((r) => r.text)).join('').trim();
        assert.strictEqual(of(0), 'TEST DL1XYZ');
        assert.strictEqual(of(1), 'QRZ DE K1ABC');
        const flushed = out.findIndex((m) => m.t === 'text' && m.epoch === 1);
        assert.ok(out.slice(flushed).every((m) => m.t !== 'text' || m.epoch === 1), 'nothing of the old epoch after the new');
    } finally {
        globalThis.fetch = realFetch;
        delete globalThis.self;
    }
});

// ── the opener's audio feed ─────────────────────────────────────────────────

await t('the graph opener taps the player for the decoder, mono and batched, and lets go', () => {
    const ORIGIN = 'http://rx.example';
    const listeners = new Set();
    const posted = [];
    const graph = { closed: false, postMessage: (m, origin, transfer) => posted.push({ m, origin, transfer }), focus() {} };
    const saved = { window: globalThis.window, screen: globalThis.screen };
    globalThis.window = {
        location: { origin: ORIGIN },
        addEventListener: (type, fn) => { if (type === 'message') listeners.add(fn); },
        removeEventListener: (type, fn) => listeners.delete(fn),
        open: () => graph,
    };
    globalThis.screen = { width: 1920, height: 1080 };
    try {
        const G = require('./.build/cwgraph.cjs');
        let tap = null;
        const player = { onAudio: (fn) => { tap = fn; return () => { tap = null; }; } };
        const looked = [];
        G.setCwGraphContext({
            band: () => 'all', frequency: () => 7030000, lookups: () => false, uuid: () => 'u',
            tune() {}, clear() {}, player: () => player,
            lookup: (call) => { looked.push(call); return call === 'G4ABC'; },
        });
        G.openCwGraph(() => () => {});
        const send = (data) => { for (const fn of Array.from(listeners)) fn({ origin: ORIGIN, data }); };

        send({ type: 'cw_audio_start' });
        assert.ok(tap, 'tapped');
        // Stereo in, 0.1 s at 12 kHz a message out, the channels averaged.
        const L = new Float32Array(600).fill(0.5);
        const Rch = new Float32Array(600).fill(-0.1);
        tap([L, Rch], 600, 12000);
        assert.strictEqual(posted.filter((p) => p.m.type === 'cw_audio').length, 0, 'not yet a block');
        tap([L, Rch], 600, 12000);
        const audio = posted.filter((p) => p.m.type === 'cw_audio');
        assert.strictEqual(audio.length, 1);
        assert.strictEqual(audio[0].m.rate, 12000);
        assert.strictEqual(audio[0].m.samples.length, 1200);
        assert.ok(Math.abs(audio[0].m.samples[0] - 0.2) < 1e-6);
        assert.strictEqual(audio[0].origin, ORIGIN);
        assert.deepStrictEqual(audio[0].transfer, [audio[0].m.samples.buffer]);

        send({ type: 'lookup_callsign', callsign: 'G4ABC' });
        send({ type: 'lookup_callsign', callsign: 'K1ABC' });
        const answers = posted.filter((p) => p.m.type === 'lookup_result').map((p) => [p.m.callsign, p.m.taken]);
        assert.deepStrictEqual(answers, [['G4ABC', true], ['K1ABC', false]]);
        assert.deepStrictEqual(looked, ['G4ABC', 'K1ABC']);

        send({ type: 'cw_audio_stop' });
        assert.strictEqual(tap, null, 'untapped on stop');

        send({ type: 'cw_audio_start' });
        assert.ok(tap);
        graph.closed = true;
        tap([L], 600, 12000);
        assert.strictEqual(tap, null, 'untapped once the graph has gone');
    } finally {
        globalThis.window = saved.window;
        globalThis.screen = saved.screen;
    }
});

console.log(`\nall ${pass} CW network tests ${process.exitCode ? 'run, some failed' : 'passed'}`);
