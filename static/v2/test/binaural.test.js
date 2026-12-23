// Binaural in normal listening: the 90° pair made from the finished audio of
// USB, LSB and CW by native filter nodes at the end of the filter chain.
//
// What is checked is that the nodes are the pair lib/dsp/quadrature.js
// describes, the right way round and at the same level; that it acts only where
// it means something and gives the widener its place back elsewhere; and that
// the player changes over by a crossfade, with audio connected throughout.

const assert = require('assert');

globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.document = {
    documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
    createElement: () => ({ getContext: () => null }),
};
globalThis.navigator = { userAgent: 'node' };
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};
globalThis.fetch = () => Promise.reject(new Error('no network in a test'));
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};

const {
    deep, render, reset, walk, words, af, AudioPlayer, QuadraturePair, quadratureSections,
    binauralOf, planFor, MODES, WIDE_IQ_MODES, AudioFiltersPanel,
} = require('./.build/binaural.cjs');

let pass = 0;
const t = (name, fn) => {
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + (e.stack || e.message)); process.exitCode = 1; }
};

const spec = (over = {}) => {
    const s = JSON.parse(JSON.stringify(af.FILTER_DEFAULTS));
    for (const k of Object.keys(over)) s[k] = { ...s[k], ...over[k] };
    return s;
};
const ON = { binaural: { enabled: true } };

// ── a context that records its graph ─────────────────────────────────────────

function fakeContext() {
    const param = (value) => ({
        value,
        ramps: [],
        setTargetAtTime(v) { this.value = v; },
        setValueAtTime() {},
        linearRampToValueAtTime(v, at) { this.ramps.push([v, at]); },
    });
    const node = (kind, more = {}) => ({
        kind,
        out: [],
        connect(to, output = 0, input = 0) { this.out.push({ to, output, input }); return to; },
        disconnect(to) { this.out = to === undefined ? [] : this.out.filter((c) => c.to !== to); },
        ...more,
    });
    const ctx = {
        sampleRate: 12000,
        currentTime: 0,
        state: 'running',
        createGain: () => node('gain', { gain: param(1) }),
        createScriptProcessor: () => node('script'),
        createChannelSplitter: () => node('splitter'),
        createChannelMerger: () => node('merger'),
        createAnalyser: () => node('analyser', { fftSize: 1024, getFloatTimeDomainData() {}, getByteTimeDomainData(a) { a.fill(128); } }),
        createDelay: () => node('delay', { delayTime: param(0) }),
        createBiquadFilter: () => node('biquad', { frequency: param(0), Q: param(0), gain: param(0) }),
        createIIRFilter: (b, a) => node('iir', { b, a }),
        createDynamicsCompressor: () => node('comp', {
            threshold: param(0), knee: param(0), ratio: param(0), attack: param(0), release: param(0), reduction: 0,
        }),
        resume: () => Promise.resolve(),
        close: () => Promise.resolve(),
        addEventListener() {},
        removeEventListener() {},
    };
    ctx.destination = node('destination');
    return ctx;
}

const nextOf = (n) => n.out.map((c) => c.to);
function reaches(from, to, seen = new Set()) {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return nextOf(from).some((n) => reaches(n, to, seen));
}
function reachable(from, seen = new Set()) {
    if (!seen.has(from)) { seen.add(from); nextOf(from).forEach((n) => reachable(n, seen)); }
    return seen;
}

// The pair as a chain's own nodes would make it: follow the two paths from the
// node that feeds them to the merger, running each filter as Web Audio does.
function runPair(chain, x) {
    const merger = chain.nodes.find((n) => n.kind === 'merger');
    const head = chain.nodes.find((n) => n.out.length === 2 && n.out.every((c) => c.to.kind === 'iir'));
    const ears = [null, null];
    for (const first of nextOf(head)) {
        let y = Float64Array.from(x);
        let n = first;
        for (;;) {
            if (n.kind === 'iir') {
                const { b, a } = n;
                const src = y;
                y = new Float64Array(src.length);
                for (let k = 0; k < src.length; k++) {
                    let v = 0;
                    for (let j = 0; j < b.length; j++) if (k >= j) v += b[j] * src[k - j];
                    for (let j = 1; j < a.length; j++) if (k >= j) v -= a[j] * y[k - j];
                    y[k] = v;
                }
            } else {
                y = y.map((v) => v * n.gain.value);
            }
            const c = n.out[0];
            if (c.to === merger) { ears[c.input] = y; break; }
            n = c.to;
        }
    }
    return ears;
}

const build = (mode, over = ON) => af.buildChain(fakeContext(), af.withImage(spec(over), af.binauralSign(mode)));

// ── the signal ───────────────────────────────────────────────────────────────

t('the filter nodes give exactly the pair the IQ panel plays', () => {
    const x = Float32Array.from({ length: 6000 }, (_, i) => 0.4 * Math.sin(i * 0.37) + 0.3 * Math.sin(i * 1.9) + (i === 100 ? 0.3 : 0));
    for (const [mode, sign] of [['usb', 1], ['cwu', 1], ['lsb', -1], ['cwl', -1]]) {
        const [l, r] = runPair(build(mode), x);
        const wantL = new Float32Array(x.length);
        const wantR = new Float32Array(x.length);
        new QuadraturePair().process(x, wantL, wantR, x.length, sign);
        for (let k = 0; k < x.length; k++) {
            assert.ok(Math.abs(l[k] - wantL[k]) < 1e-6, `${mode} left, sample ${k}`);
            assert.ok(Math.abs(r[k] - wantR[k]) < 1e-6, `${mode} right, sample ${k}`);
        }
    }
});

t('the right ear leads on USB and CW-U, the left on LSB and CW-L, by 90° and at one level', () => {
    const rate = 12000;
    for (const hz of [100, 700, 2700]) {
        const x = Float32Array.from({ length: rate }, (_, i) => Math.sin((2 * Math.PI * hz * i) / rate));
        const phasor = (y) => {
            let re = 0; let im = 0;
            for (let k = rate / 2; k < rate; k++) {
                re += y[k] * Math.cos((2 * Math.PI * hz * k) / rate);
                im -= y[k] * Math.sin((2 * Math.PI * hz * k) / rate);
            }
            return { mag: Math.hypot(re, im) / (rate / 4), deg: (Math.atan2(im, re) * 180) / Math.PI };
        };
        for (const [mode, sign] of [['usb', 1], ['cwu', 1], ['lsb', -1], ['cwl', -1]]) {
            const [l, r] = runPair(build(mode), x).map(phasor);
            const lead = ((r.deg - l.deg + 540) % 360) - 180;
            assert.ok(Math.abs(lead - 90 * sign) < 1, `${mode} ${hz} Hz: right leads by ${lead}°`);
            assert.ok(Math.abs(l.mag - 1) < 0.005 && Math.abs(r.mag - 1) < 0.005, `${mode} ${hz} Hz: ${l.mag} ${r.mag}`);
        }
    }
});

t('every section is stable and all-pass', () => {
    const { i, q } = quadratureSections();
    assert.strictEqual(i.length, 4);
    assert.strictEqual(q.length, 4);
    for (const { b, a } of [...i, ...q]) {
        assert.ok(Math.abs(a[2]) < 1);
        const at = (c, w) => Math.hypot(
            c.reduce((s, v, n) => s + v * Math.cos(w * n), 0), c.reduce((s, v, n) => s + v * Math.sin(w * n), 0));
        for (const w of [0.01, 0.5, 1.5, 3]) assert.ok(Math.abs(at(b, w) / at(a, w) - 1) < 1e-9);
    }
});

// ── where it acts ────────────────────────────────────────────────────────────

t('it acts on the single-sideband modes, the way round the IQ panel has them, and nowhere else', () => {
    const acts = {};
    for (const m of [...MODES, ...WIDE_IQ_MODES]) acts[m.id] = af.binauralSign(m.id);
    assert.deepStrictEqual(acts, {
        lsb: -1, usb: 1, am: 0, sam: 0, nfm: 0, fm: 0, cwl: -1, cwu: 1, iq: 0, iq48: 0, iq96: 0, iq192: 0, iq384: 0,
    });
    for (const mode of ['usb', 'lsb', 'cwu', 'cwl']) {
        const plan = planFor({ mode, offsetHz: 0, widthHz: mode.startsWith('cw') ? 500 : 2700, pitchHz: 700 });
        assert.strictEqual(binauralOf(plan), 'quadrature');
        assert.strictEqual(Math.sign(plan.shiftHz) || 1, af.binauralSign(mode), mode);
    }
    assert.strictEqual(af.binauralSign(undefined), 0);
});

t('in a mode without it the audio is untouched and the setting kept', () => {
    const s = spec(ON);
    const settled = af.withImage(s, 0);
    assert.strictEqual(settled.binaural.enabled, false);
    assert.strictEqual(af.buildChain(fakeContext(), settled), null, 'a chain was built with nothing to do');
    assert.strictEqual(s.binaural.enabled, true, 'the setting was written');
});

t('binaural and the widener are never both in the chain', () => {
    const both = { ...ON, stereo: { enabled: true } };
    const usb = build('usb', both);
    assert.ok(usb.parts.binaural && !usb.parts.stereo);
    const am = build('am', both);
    assert.ok(!am.parts.binaural && am.parts.stereo);
    assert.strictEqual(both.stereo.enabled, true);
    // Off, and the widener is heard in every mode, as it was.
    assert.ok(build('usb', { stereo: { enabled: true } }).parts.stereo);
});

t('a spec from before binaural existed still builds', () => {
    const old = spec({ eq: { enabled: true } });
    delete old.binaural;
    delete old.stereo;
    const chain = af.buildChain(fakeContext(), af.withImage(old, 1));
    assert.ok(chain && !chain.parts.binaural && !chain.parts.stereo);
});

t('the limiter is last, and auto makeup measures ahead of the pair', () => {
    const chain = build('usb', { ...ON, compressor: { enabled: true } });
    const merger = chain.nodes.find((n) => n.kind === 'merger');
    assert.deepStrictEqual(nextOf(merger), [chain.output]);
    assert.strictEqual(chain.output.kind, 'comp');
    assert.strictEqual(chain.output.threshold.value, af.CEILING_DB);
    assert.ok(reaches(chain.compressor.meter, merger), 'the meter reads the pair averaged, 3 dB short');
    // Without binaural it is where it always was.
    const plain = build('am', { ...ON, compressor: { enabled: true } });
    assert.deepStrictEqual(nextOf(plain.compressor.meter), [plain.output]);
});

t('one signal goes in, not a duplicated pair', () => {
    const chain = build('usb');
    const head = chain.nodes.find((n) => n.out.some((c) => c.to.kind === 'iir') && n.kind === 'gain');
    assert.strictEqual(head.channelCount, 1);
    assert.strictEqual(head.channelCountMode, 'explicit');
});

t('switching it is a new shape; changing sideband is not', () => {
    const key = (mode, over) => af.shapeKey(af.withImage(spec(over), af.binauralSign(mode)));
    assert.notStrictEqual(key('usb', ON), key('usb', {}));
    assert.strictEqual(key('usb', ON), key('lsb', ON));
    assert.strictEqual(key('am', ON), key('am', {}));
});

// ── the player ───────────────────────────────────────────────────────────────

const players = [];
function playerOn(ctx, over, sign) {
    const p = new AudioPlayer();
    window.AudioContext = function () { return ctx; };
    p.setBinauralSign(sign);
    p.setFilters(spec(over));
    p._createContext(12000);
    players.push(p);
    return p;
}
const settle = (p) => p._dropFading();

t('switched on, the two paths are crossfaded and the old one then dropped', () => {
    const p = playerOn(fakeContext(), {}, 1);
    const wasEnd = p.pathEnd;
    assert.strictEqual(p.chain, null);
    p.setFilters(spec(ON));
    const newEnd = p.pathEnd;
    assert.ok(p.chain.parts.binaural);
    assert.ok(reaches(p.filterHead, wasEnd) && reaches(p.filterHead, newEnd), 'one path was cut');
    assert.ok(reaches(wasEnd, p.preFader) && reaches(newEnd, p.preFader));
    const [[to, at]] = newEnd.gain.ramps;
    const [[from, until]] = wasEnd.gain.ramps;
    assert.deepStrictEqual([to, from], [1, 0]);
    assert.strictEqual(newEnd.gain.value, 0, 'the new path is heard before its fade');
    assert.strictEqual(at, until);
    settle(p);
    assert.ok(!reaches(p.filterHead, wasEnd), 'the old path is still fed');
    assert.ok(reaches(p.filterHead, newEnd) && reaches(newEnd, p.gain));
});

t('switched off, likewise, and nothing of the pair is left', () => {
    const p = playerOn(fakeContext(), ON, 1);
    settle(p);
    p.setFilters(spec());
    assert.ok(p._fading, 'cut rather than faded');
    settle(p);
    assert.strictEqual(p.chain, null);
    assert.ok(reaches(p.head, p.gain));
    assert.ok(![...reachable(p.head)].some((n) => n.kind === 'iir'));
});

t('switched back before the fade is over, there is one path at the end of it', () => {
    const p = playerOn(fakeContext(), {}, 1);
    p.setFilters(spec(ON));
    p.setFilters(spec());
    p.setFilters(spec(ON));
    settle(p);
    assert.strictEqual(p.filterHead.out.length, 1);
    assert.strictEqual(nextOf(p.filterHead)[0], p.chain.input);
    assert.ok(reaches(p.head, p.gain));
});

t('a change of sideband turns the image round in the chain already playing', () => {
    const p = playerOn(fakeContext(), ON, 1);
    settle(p);
    const chain = p.chain;
    assert.strictEqual(chain.parts.binaural.gain.value, -1);
    p.setBinauralSign(-1);
    assert.strictEqual(p.chain, chain, 'rebuilt');
    assert.strictEqual(chain.parts.binaural.gain.value, 1);
});

t('AM takes it out and USB puts it back, with the setting never touched', () => {
    const p = playerOn(fakeContext(), ON, 1);
    settle(p);
    p.setBinauralSign(0);
    settle(p);
    assert.strictEqual(p.chain, null);
    assert.strictEqual(p.filterSpec.binaural.enabled, true);
    p.setBinauralSign(1);
    settle(p);
    assert.ok(p.chain.parts.binaural);
});

t('into IQ everything is out at once, a fade under way included', () => {
    const p = playerOn(fakeContext(), { ...ON, eq: { enabled: true } }, 1);
    settle(p);
    // The order RadioContext does it in.
    p.setBinauralSign(0);
    p.setIQ(true);
    assert.strictEqual(p.chain, null);
    assert.strictEqual(p._fading, null);
    assert.deepStrictEqual([...reachable(p.filterHead)].filter((n) => ['iir', 'biquad', 'comp'].includes(n.kind)), []);
    assert.ok(reaches(p.head, p.gain));
    p.setBinauralSign(1);
    assert.strictEqual(p.chain, null, 'binaural was put on an I/Q pair');
    p.setIQ(false);
    assert.ok(p.chain.parts.binaural && p.chain.parts.eq.length);
});

t('the gate and the makeup carry on through the change', () => {
    const over = { gate: { enabled: true }, compressor: { enabled: true } };
    const p = playerOn(fakeContext(), over, 1);
    p.chain.gate.open = false;
    p.chain.gate.duck.gain.value = 0.05;
    p.makeupDb = 6;
    p.setFilters(spec({ ...over, ...ON }));
    assert.strictEqual(p.chain.gate.open, false);
    assert.strictEqual(p.chain.gate.duck.gain.value, 0.05);
    assert.strictEqual(p.makeupDb, 6);
    assert.ok(Math.abs(p.chain.compressor.makeup.gain.value - Math.pow(10, 0.3)) < 1e-9);
});

t('a new context gets the pair built in it', () => {
    const p = playerOn(fakeContext(), ON, 1);
    const old = p.chain;
    const second = fakeContext();
    window.AudioContext = function () { return second; };
    p._createContext(12000);
    assert.ok(p.chain && p.chain !== old && p.chain.parts.binaural);
    assert.ok(reaches(p.head, p.chain.parts.binaural) && reaches(p.chain.output, second.destination));
});

t('a browser without the filter node plays the audio as it is', () => {
    const ctx = fakeContext();
    delete ctx.createIIRFilter;
    const p = playerOn(ctx, ON, 1);
    assert.strictEqual(p.chain, null);
    assert.ok(reaches(p.head, p.gain));
});

t('the taps, the recorder and the recogniser are where they were', () => {
    const p = playerOn(fakeContext(), ON, 1);
    settle(p);
    assert.ok(reaches(p.chain.output, p.recordTap), 'a recording would not hold the audio as heard');
    assert.ok(reaches(p.chain.output, p.preFader));
    let heard = null;
    p.onAudio((planes) => { heard = planes; });
    const mono = [new Float32Array(240)];
    p._tap(mono, 240, 12000);
    assert.strictEqual(heard, mono);
});

// ── the panel ────────────────────────────────────────────────────────────────

function panel(mode, over, audio = { channel: 'both' }) {
    reset();
    const ctx = {
        filters: spec(over), audio, tuning: { mode, bandwidthLow: 50, bandwidthHigh: 2700, frequency: 14e6 },
        actions: { setFilters() {} }, running: true, player: { analyser: null, acquireAnalyser: () => null, releaseAnalyser() {} }, meters: { current: {} },
    };
    // The EQ tab first, as the panel opens, then a press of Stereo.
    let { tree } = render(AudioFiltersPanel, {}, ctx);
    const tabs = walk(tree).filter((n) => n.props && Array.isArray(n.props.options)
        && n.props.options.some((o) => o.value === 'stereo'));
    if (tabs.length) {
        tabs[0].props.onChange('stereo');
        ctx.player = null;
        ({ tree } = render(AudioFiltersPanel, {}, ctx));
    }
    return words(deep(tree));
}

t('the panel says what is heard, and why when it is not', () => {
    const usb = panel('usb', { ...ON, stereo: { enabled: true } });
    assert.match(usb, /Binaural/);
    assert.match(usb, /Headphones only/);
    assert.match(usb, /off while binaural is on/);
    assert.doesNotMatch(usb, /not in this mode/);
    const am = panel('am', { ...ON, stereo: { enabled: true } });
    assert.match(am, /not in this mode/);
    assert.match(am, /the setting is kept/);
    assert.doesNotMatch(am, /off while binaural is on/);
    assert.match(panel('lsb', ON, { channel: 'left' }), /Only the\s+left\s+side is playing/);
    assert.match(panel('iq', ON), /Not available in IQ mode/);
});

for (const p of players) {
    clearInterval(p.clipTimer); clearInterval(p.gateTimer); clearInterval(p.makeupTimer); p._dropFading();
}
console.log(`\n${pass} binaural tests passed`);
