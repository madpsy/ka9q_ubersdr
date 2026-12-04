// The OTH radar canceller as a block (lib/othr/, the IQ Demodulator panel's
// "OTH radar NR"): one block, because it is one WebAssembly module — there is
// nothing inside it a graph could usefully rewire.
//
// It works on the quadrature stream, so it goes at the head of a graph, right
// after IQ in and before anything that selects a signal: it wants the whole
// width of the radar, which is 10-20 kHz, and it removes every radar in the
// stream at once. What comes out is the same stream, later by the block's
// latency, without them.
//
// The module loads asynchronously (it is compiled once, a few milliseconds),
// and a new rate or quality is a new instance of it. Until it is ready the
// block is a straight copy, as it is when switched off.

import { COMPLEX, copyInto } from '../block.js';
import { OthrProcessor, describeOthr } from '../../lib/othr/processor.js';

export const OthrBlock = {
    type: 'othr',
    label: 'OTH radar noise reduction',
    category: 'Filters',
    summary: 'Takes over-the-horizon radar — the 25, 40 or 50 Hz buzz across 10-20 kHz of a band — out of the IQ stream. It finds each radar by its exact repetition, wherever in the stream it is, and subtracts it. Put it straight after IQ in, before anything narrows the stream. Adds about 0.6 s of delay (0.3 s on Fast).',
    inputs: [{ name: 'in', kind: COMPLEX }],
    outputs: [{ name: 'out', kind: COMPLEX }],
    params: {
        on: { kind: 'bool', label: 'On', default: true },
        quality: {
            kind: 'choice', label: 'Quality', default: 'best',
            options: [{ value: 'best', label: 'Best — two passes' }, { value: 'fast', label: 'Fast — one pass, half the delay' }],
        },
    },
    create() {
        let p = null;
        let pending = null;
        let rate = 0;
        let quality = '';
        let on = true;
        return {
            configure(params, r) {
                on = params.on;
                const q = params.quality === 'fast' ? 'fast' : 'best';
                if (r === rate && q === quality) return;
                rate = r;
                quality = q;
                p = null;
                const mine = OthrProcessor.create(r, { iq: true, quality: q })
                    .then((made) => { if (pending === mine) p = made; })
                    .catch(() => { /* stays a copy */ });
                pending = mine;
            },
            /** Resolves when the module has loaded (the tests wait on it). */
            ready() { return pending || Promise.resolve(); },
            reset() { if (p) p.reset(); },
            latency() { return on && p ? p.latencySamples : 0; },
            read() {
                if (!on) return { on };
                if (!p) return { on, loading: true };
                const st = p.status();
                const found = describeOthr(st);
                return { on, supported: st.supported, radars: st.radars, lines: found ? found.lines : [] };
            },
            process(ins, outs, n) {
                if (!on || !p) {
                    copyInto(ins[0], outs[0], n);
                    return n;
                }
                p.processIQ(ins[0].re.subarray(0, n), ins[0].im.subarray(0, n), outs[0].re, outs[0].im);
                return n;
            },
        };
    },
};
