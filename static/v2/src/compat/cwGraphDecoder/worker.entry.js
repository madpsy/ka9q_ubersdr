// The CW graph's decoder worker: the CW neural network (static/v2/cwnn/, in
// WebAssembly) reading the receiver's audio off the page's thread. A module
// worker, since the network's loader is an ES module; it is left where it is
// rather than bundled (build.sh marks /v2/cwnn/* external), so it finds its
// .wasm beside itself.
//
//   in    { t: 'open', model }          load the module and the model (a URL)
//         { t: 'audio', x, rate }       mono samples, -1..1, at `rate` Hz
//         { t: 'reset' }                drop what is being read
//   out   { t: 'ready' }                loaded; audio is read from now
//         { t: 'error', why }
//         { t: 'text', runs, pending }  settled runs ({ text, conf, cost }) and
//                                       what follows them so far
//         { t: 'stats', pitch, speed }  once a second of audio, 0 when not told
//
// The text and stats are what the server's cw-decoder gives the morse
// extension (see ./reading.js), so the console treats them alike.

import createCwNn from '/v2/cwnn/cwnn.mjs';
import { SignalTracker, runsOf } from './reading.js';

let mod = null;
let model = null;
let reader = null;
let rate = 0;
let pending = '';
let fed = 0;      // seconds of audio read
let told = 0;     // when stats were last given, in the same
let loading = null;
const signal = new SignalTracker();

function drop() {
    if (reader) reader.delete();
    reader = null;
}

function make(r) {
    drop();
    rate = r;
    pending = '';
    fed = 0;
    told = 0;
    signal.reset();
    const next = new mod.Reader(model, rate);
    if (!next.ok()) {
        const why = next.error();
        next.delete();
        self.postMessage({ t: 'error', why: why || 'the decoder would not start' });
        return;
    }
    reader = next;
}

async function open(url) {
    if (loading) return loading;
    loading = (async () => {
        try {
            const [m, bytes] = await Promise.all([
                mod || createCwNn(),
                model || fetch(url).then((r) => {
                    if (!r.ok) throw new Error(`the model: HTTP ${r.status}`);
                    return r.arrayBuffer().then((b) => new Uint8Array(b));
                }),
            ]);
            mod = m;
            model = bytes;
            self.postMessage({ t: 'ready' });
        } catch (e) {
            loading = null;   // let a later open try again
            self.postMessage({ t: 'error', why: String((e && e.message) || e) });
        }
    })();
    return loading;
}

function audio(x, r) {
    if (!mod || !model || !(r > 0) || !x || !x.length) return;
    if (!reader || r !== rate) make(r);
    if (!reader) return;

    const settled = reader.push(x);
    fed += x.length / rate;
    const now = reader.pending();
    if (settled || now !== pending) {
        if (settled || now) signal.read(fed);
        pending = now;
        self.postMessage({ t: 'text', runs: runsOf(settled, reader.sure()), pending: now });
    }
    if (fed - told >= 1) {
        told = fed;
        self.postMessage({ t: 'stats', ...signal.stats(reader.signal(), fed) });
    }
}

self.onmessage = (e) => {
    const m = e.data || {};
    if (m.t === 'open') open(m.model);
    else if (m.t === 'audio') audio(m.x, m.rate);
    else if (m.t === 'reset') drop();
};
