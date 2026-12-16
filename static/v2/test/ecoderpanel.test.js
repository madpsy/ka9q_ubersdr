// The SDR Control panel renders with the E-Coder chosen: without WebHID, and
// with it — the connection line, the drawing, the picked part's settings and
// the default mapping table — and what is changed there is saved.
//
// Rendered all the way down, as tm2panel.test.js does and for its reason: a
// name used in the wrong child component builds cleanly and blanks the panel.

const assert = require('assert');

globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.document = {
    documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
    createElement: () => ({ getContext: () => null }),
};
globalThis.navigator = { userAgent: 'node' };
globalThis.performance = globalThis.performance || { now: () => 0 };
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};
globalThis.fetch = () => Promise.reject(new Error('no network in a test'));
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.isSecureContext = true;

const {
    deep, render, rerender, reset, walk, words, SDRControlPanel, EcoderSetup, controlState, updateControlState, getEcoder,
} = require('./.build/ecoderpanel.cjs');

let pass = 0;
const t = (name, fn) => {
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + (e.stack || e.message)); process.exitCode = 1; }
};

const context = {
    tuning: { frequency: 7_074_000, mode: 'usb', bandwidthLow: 50, bandwidthHigh: 2700 },
    audio: { volume: 0.5, muted: false },
    squelch: { value: -999 },
    dsp: { schemas: [] },
    serverInfo: {},
    actions: {},
};

function mountSurface() {
    reset();
    const outer = render(SDRControlPanel, {}, context);
    const el = walk(outer.tree).find((n) => typeof n.type === 'function' && n.type.name === 'SurfaceControl');
    assert.ok(el, 'SurfaceControl is in the tree');
    reset();
    const inner = render(el.type, el.props, context);
    return { outer, inner, text: words(inner.tree), nodes: deep(inner.tree) };
}

function unmount(m) {
    for (const off of m.inner.cleanups) off();
    for (const off of m.outer.cleanups) off();
}

// The setup section on its own, mounted, so a click on the drawing can be
// followed by the render it causes.
function mountSetup() {
    const m = mountSurface();
    const el = walk(m.inner.tree).find((n) => n.type === EcoderSetup);
    assert.ok(el, 'the E-Coder setup is in the tree');
    unmount(m);
    reset();
    const first = render(EcoderSetup, el.props, context);
    return { el, first };
}

updateControlState({ surface: 'ecoder' });

t('the picker offers the E-Coder', () => {
    reset();
    const { tree, cleanups } = render(SDRControlPanel, {}, context);
    const seg = walk(tree).find((n) => n.props && Array.isArray(n.props.options) && n.props.options.some((o) => o.value === 'midi'));
    assert.ok(seg.props.options.some((o) => o.value === 'ecoder' && o.label === 'E-Coder'));
    cleanups.forEach((off) => off());
});

t('without WebHID: says which browsers have it', () => {
    const m = mountSurface();
    assert.match(m.text, /no WebHID API/);
    unmount(m);
});

t('with WebHID: Connect, the drawing with the dial picked, and the maker\'s layout already mapped', () => {
    globalThis.navigator = { userAgent: 'node', hid: { addEventListener() {}, removeEventListener() {}, getDevices: async () => [] } };
    const m = mountSurface();
    assert.match(m.text, /Not connected/);
    assert.ok(m.nodes.some((n) => n.type === 'button' && words(n).includes('Connect')));
    assert.ok(m.nodes.some((n) => n.type === 'svg' && /ecoder/.test(n.props.className)), 'the drawing');
    assert.match(m.text, /Pick by pressing/);
    assert.match(m.text, /The VFO dial/);
    assert.match(m.text, /Acceleration/);
    // The keys drawn with what they do, the knobs with theirs.
    assert.match(m.text, /BAND ▲/);
    assert.match(m.text, /LOCK/);
    assert.match(m.text, /VOL/);
    // The table: knobs first, laid out as the panel is.
    assert.match(m.text, /Volume up Left knob — clockwise/);
    assert.doesNotMatch(m.text, /Learn/, 'set up on the drawing, not by learn');
    assert.ok(m.nodes.some((n) => n.type === 'button' && words(n).includes('Defaults')));
    unmount(m);
});

t('a key picked on the drawing shows its tap, hold and label; changing its tap is saved', () => {
    const { el, first } = mountSetup();
    const key4 = deep(first.tree).find((n) => n.props && n.props['aria-label'] && /^Key 4:/.test(n.props['aria-label']));
    assert.ok(key4, 'key 4 is drawn');
    key4.props.onClick();
    const again = rerender(EcoderSetup, el.props, context, first);
    const text = words(deep(again.tree));
    assert.match(text, /Key 4\s*ANF on the maker’s insert/);
    assert.match(text, /This key is Shift/);
    assert.match(text, /Tap/);
    assert.match(text, /Hold/);
    const tap = deep(again.tree).find((n) => n.type === 'select' && n.props.value === 'nr_toggle_any');
    assert.ok(tap, 'its tap is NR, out of the box');
    tap.props.onChange({ target: { value: 'nb_toggle' } });
    assert.strictEqual(controlState().ecoder.mappings.key4_tap.function, 'nb_toggle');
    assert.strictEqual(controlState().ecoder.mappings.key4_hold.function, 'nr_next_any', 'the rest kept');
    again.cleanups.forEach((off) => off());
});

t('a knob\'s clockwise choice puts its partner on anticlockwise', () => {
    const { el, first } = mountSetup();
    const knob = deep(first.tree).find((n) => n.props && n.props['aria-label'] && /^Middle knob:/.test(n.props['aria-label']));
    knob.props.onClick();
    const again = rerender(EcoderSetup, el.props, context, first);
    const cw = deep(again.tree).find((n) => n.type === 'select' && n.props.value === 'bw_widen');
    assert.ok(cw, 'the middle knob widens clockwise');
    cw.props.onChange({ target: { value: 'band_next' } });
    assert.strictEqual(controlState().ecoder.mappings.knob2_up.function, 'band_next');
    assert.strictEqual(controlState().ecoder.mappings.knob2_down.function, 'band_prev');
    const cw2 = deep(again.tree).find((n) => n.type === 'select' && n.props.value === 'bw_shift');
    cw2.props.onChange({ target: { value: 'squelch_set' } });
    assert.strictEqual(controlState().ecoder.mappings.knob2b_down.function, 'squelch_set', 'a function that reads the direction: the same both ways');
    again.cleanups.forEach((off) => off());
});

t('a dial setting changed in the panel is saved, the rest kept', () => {
    const { first } = mountSetup();
    const sw = deep(first.tree).find((n) => n.type === 'button' && n.props.role === 'switch' && words(n).includes('The other way round'));
    assert.ok(sw);
    sw.props.onClick();
    assert.strictEqual(controlState().ecoder.settings.dial.invert, true);
    assert.strictEqual(controlState().ecoder.settings.dial.rate, 'auto');
    first.cleanups.forEach((off) => off());
});

t('leaving the panel ends picking', () => {
    const ec = getEcoder();
    const { first } = mountSetup();
    ec.setPicking(true);
    first.cleanups.forEach((off) => off());
    assert.strictEqual(ec.picking, false);
});

console.log(`\nall ${pass} E-Coder panel tests passed`);
