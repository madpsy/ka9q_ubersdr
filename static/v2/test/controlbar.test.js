// The Control bar renders in both views, its buttons do what they say, and it is a
// desktop panel only.
//
// How it folds itself into a given width is CSS, and is not here.

const assert = require('assert');

let narrow = false;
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
globalThis.location = { href: 'http://test/', search: '', hash: '', origin: 'http://test', pathname: '/' };
globalThis.matchMedia = (q) => ({
    matches: /hover: hover/.test(q) || (narrow && /max-width/.test(q)),
    addEventListener() {}, removeEventListener() {},
});

const C = require('./.build/controlbar.cjs');

let pass = 0;
const waiting = [];
const t = (name, fn) => {
    const good = () => { console.log('ok    ' + name); pass++; };
    const bad = (e) => { console.log('FAIL  ' + name + '\n      ' + (e.stack || e.message)); process.exitCode = 1; };
    try {
        const r = fn();
        if (r && r.then) waiting.push(r.then(good, bad)); else good();
    } catch (e) { bad(e); }
};

// One object for every context — see layoutpanel.test.js. `calls` is what was asked of
// the receiver.
function radio(over = {}) {
    const calls = [];
    const log = (name) => (...a) => { calls.push([name, ...a]); };
    const actions = {};
    for (const n of ['setFrequency', 'stepBy', 'setMode', 'setBandwidth', 'setSquelch', 'autoSquelch',
        'setVolume', 'toggleMute', 'zoomIn', 'zoomOut', 'resetSpectrum', 'setSpectrumView',
        'setNoise', 'setDsp', 'tuneTo', 'ensureVisible']) actions[n] = log(n);
    actions.tuneRefused = () => !!over.locked;
    globalThis.window.__testContext = {
        ...C.DEFAULTS,
        set: log('set'),
        setTuneStep: log('setTuneStep'),
        tuneStep: 500,
        actions,
        running: true,
        serverInfo: { noise_floor: true },
        catalog: { bands: [], bookmarks: [], local: [] },
        tuning: { frequency: 14205000, mode: 'usb', bandwidthLow: 50, bandwidthHigh: 2700 },
        view: { span: 200000, defaultBinBandwidth: 30000, defaultBinCount: 1000 },
        audio: { volume: 0.7, muted: false },
        squelch: { enabled: false, value: -5 },
        noise: { nr: { enabled: false, type: 'hn' }, nb: { enabled: false } },
        dsp: { enabled: false, filter: null, schemas: [] },
        meters: { current: { snr: 20, basebandPower: -80, outLevel: 0.1 } },
        subscribeMeters: () => () => {},
        list: [],
        ...over,
    };
    return calls;
}

function draw(minimal, over) {
    const calls = radio(over);
    C.reset();
    const nodes = C.deep(C.render(C.ControlBarPanel, { minimal }, globalThis.window.__testContext).tree);
    const cls = (c) => nodes.filter((n) => n.props && String(n.props.className || '').split(' ').includes(c));
    const said = (label) => nodes.find((n) => n.type === 'button' && C.words(n).trim() === label);
    return { calls, nodes, cls, said, text: C.words(nodes[0]) };
}
const press = (n) => n.props.onClick({ detail: 0 });

t('both views render, and minimal is the top line of the full one', () => {
    const full = draw(false);
    const min = draw(true);
    assert.strictEqual(full.cls('cbar__block').length, 5);
    assert.strictEqual(min.cls('cbar__block').length, 4);
    for (const c of ['cbar__dial', 'cbar__steps', 'cbar__modes', 'cbar__bands', 'cbar__meter']) {
        assert.strictEqual(full.cls(c).length, 1, c);
        assert.strictEqual(min.cls(c).length, 1, c);
    }
    for (const c of ['cbar__marks', 'cbar__volume', 'cbar__zoom', 'cbar__noise']) {
        assert.strictEqual(full.cls(c).length, 1, c);
        assert.strictEqual(min.cls(c).length, 0, c);
    }
});

t('it renders before anything has arrived', () => {
    for (const minimal of [true, false]) {
        const d = draw(minimal, {
            running: false, serverInfo: null, catalog: {}, meters: { current: {} },
            view: { span: 0, defaultBinBandwidth: 0, defaultBinCount: 0 },
        });
        assert(!/NaN|undefined|null/.test(d.text), d.text);
    }
});

t('the step buttons say where they land, and go there', () => {
    const d = draw(false);
    const [down, up] = d.cls('cbar__to');
    assert(/14204\.5/.test(C.words(down)) && /14205\.5/.test(C.words(up)));
    press(up); press(down);
    assert.deepStrictEqual(d.calls, [['stepBy', 500, 1], ['stepBy', 500, -1]]);
    // Off the grid, a step is to the next line of it and not a whole step on.
    const off = draw(false, { tuning: { frequency: 14205120, mode: 'usb', bandwidthLow: 50, bandwidthHigh: 2700 } });
    assert(/14205\.0/.test(C.words(off.cls('cbar__to')[0])) && /14205\.5/.test(C.words(off.cls('cbar__to')[1])));
});

t('a locked dial is not stepped', () => {
    const d = draw(false, { locked: true });
    d.cls('cbar__to').forEach(press);
    assert.deepStrictEqual(d.calls, []);
});

t('the step is the shared one, kept for the mode', () => {
    const d = draw(true);
    const pick = d.cls('cbar__select')[0];
    assert.strictEqual(pick.props.value, 500);
    pick.props.onChange({ target: { value: '9000' } });
    assert.deepStrictEqual(d.calls, [['setTuneStep', 9000, 'usb']]);
});

t('every mode is there, and IQ keeps the width it has', () => {
    const d = draw(true);
    for (const m of C.MODES) assert(d.said(m.label), m.label);
    press(d.said('AM'));
    assert.deepStrictEqual(d.calls, [['setMode', 'am']]);
    const iq = draw(true, { tuning: { frequency: 14205000, mode: 'iq48', bandwidthLow: -24000, bandwidthHigh: 24000 } });
    press(iq.said('IQ'));
    assert.deepStrictEqual(iq.calls, []);
});

t('NR is HamNoise, and is called NR', () => {
    const d = draw(false);
    press(d.said('NR'));
    assert.deepStrictEqual(d.calls, [['setNoise', { nr: { enabled: true, type: 'hn' } }]]);
    assert(!/ham ?noise/i.test(d.text));
});

t('NR is lit for any noise reduction, and turns off whichever it is', () => {
    const lsa = draw(false, { noise: { nr: { enabled: true, type: 'lsa' }, nb: { enabled: false } } });
    assert.strictEqual(lsa.said('NR').props['aria-pressed'], true);
    press(lsa.said('NR'));
    assert.deepStrictEqual(lsa.calls, [['setNoise', { nr: { enabled: false } }]]);
    const server = draw(false, { dsp: { enabled: true, filter: 'rn2', schemas: [{ name: 'rn2' }] } });
    assert.strictEqual(server.said('NR').props['aria-pressed'], true);
    press(server.said('NR'));
    assert.deepStrictEqual(server.calls, [['setDsp', 'rn2', false]]);
});

t('the zoom button is the span, and works from both ends', () => {
    const d = draw(false);
    const span = d.cls('cbar__span')[0];
    assert(/200/.test(C.words(span)));
    press(span);
    assert.deepStrictEqual(d.calls, [['resetSpectrum']]);
    const out = draw(false, { view: { span: 30e6, defaultBinBandwidth: 30000, defaultBinCount: 1000 } });
    press(out.cls('cbar__span')[0]);
    assert.deepStrictEqual(out.calls, [['setSpectrumView', 14175000, 350000]], 'back to the band the dial is in');
});

t('the meter has both readings, and marks the squelch only while there is one', () => {
    const d = draw(true);
    const m = d.cls('cbar__meter')[0];
    assert(/dBFS/.test(C.words(m)) && /-80/.test(C.words(m)) && /SNR/.test(C.words(m)) && /20/.test(C.words(m)));
    assert.strictEqual(d.cls('cbar__gate').length, 0);
    assert.strictEqual(draw(true, { squelch: { enabled: true, value: 10 } }).cls('cbar__gate').length, 1);
});

t('a reading just under nothing is 0 and not -0', () => {
    const d = draw(true, { meters: { current: { snr: -0.3, basebandPower: -80 } } });
    assert(!/-0\b/.test(C.words(d.cls('cbar__meter')[0])));
});

t('what is under the dial is the narrowest thing the plan has there', () => {
    const plan = [
        { label: '20m', start: 14000000, end: 14350000 },
        { label: 'FT8', start: 14074000, end: 14077000 },
        { start: 14074000, end: 14075000 },
    ];
    assert.strictEqual(C.planAt(plan, 14075000).label, 'FT8');
    assert.strictEqual(C.planAt(plan, 14200000).label, '20m');
    assert.strictEqual(C.planAt(plan, 9000000), null);
    assert.strictEqual(C.planAt(undefined, 9000000), null);
});

// --- holding a step button ----------------------------------------------------

t('one press is one step, a hold keeps going, and letting go stops it', async () => {
    C.reset();
    let n = 0;
    const h = C.render(() => C.useRepeatPress(() => { n++; return true; })).tree;
    const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
    h.onPointerDown({ button: 0 });
    assert.strictEqual(n, 1);
    h.onPointerUp();
    h.onClick({ detail: 1 });
    await wait(C.REPEAT_FIRST_MS + 60);
    assert.strictEqual(n, 1, 'a click is not a second step');
    h.onPointerDown({ button: 2 });
    assert.strictEqual(n, 1, 'nor is the other button');
    h.onPointerDown({ button: 0 });
    await wait(C.REPEAT_FIRST_MS + C.REPEAT_EVERY_MS * 3);
    h.onPointerLeave();
    const held = n;
    assert(held >= 3, `${held} steps`);
    await wait(C.REPEAT_EVERY_MS * 3);
    assert.strictEqual(n, held);
});

// --- where it lives ------------------------------------------------------------

t('docked along the bottom, shown, and whole', () => {
    const l = C.defaultLayout({ phone: false, touch: false });
    assert(l.docks.bottom.panels.includes('controlbar'));
    assert.deepStrictEqual(
        [l.sections.controlbar.hidden, l.sections.controlbar.open, l.sections.controlbar.minimal],
        [false, true, false],
    );
});

t('somebody already here gets it, and nothing of theirs moves', () => {
    const env = { phone: false, touch: false };
    const old = C.defaultLayout(env);
    old.docks.bottom.panels = ['chat', 'voice'];
    old.docks.bottom.collapsed = false;
    old.docks.bottom.size = 300;
    delete old.sections.controlbar;
    const now = C.reconcile(JSON.parse(JSON.stringify(old)), env);
    const rest = now.docks.bottom.panels.filter((id) => id !== 'controlbar');
    assert(now.docks.bottom.panels.includes('controlbar'));
    assert.deepStrictEqual(rest.filter((id) => ['chat', 'voice'].includes(id)), ['chat', 'voice']);
    assert.strictEqual(now.docks.bottom.size, 300);
    assert.strictEqual(now.docks.bottom.collapsed, false);
});

t('never in the phone layout, whatever is stored', () => {
    radio();
    const ctx = globalThis.window.__testContext;
    const applies = () => { C.reset(); return C.render(C.usePanelApplies, {}, ctx).tree(C.PANEL_BY_ID.controlbar); };
    assert.strictEqual(applies(), true);
    narrow = true;
    try { assert.strictEqual(applies(), false); } finally { narrow = false; }
});

t('a window of its own shape', () => {
    const p = C.PANEL_BY_ID.controlbar;
    assert(p.float.w > 1000 && p.fitHeight && p.ownRow);
    // The other panels keep the ordinary window.
    assert.deepStrictEqual(C.PANELS.filter((q) => q.fitHeight || q.ownRow || q.desktopOnly).map((q) => q.id), ['controlbar']);
});

Promise.all(waiting).then(() => console.log(`\n${pass} passed`));
