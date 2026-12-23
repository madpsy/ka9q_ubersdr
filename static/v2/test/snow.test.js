// The snow falls on four days, only on the start overlay, and settles on the card.

const assert = require('assert');

globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.document = {
    documentElement: { dataset: {}, style: {} },
    createElement: () => ({ getContext: () => null }),
    addEventListener() {}, removeEventListener() {},
};
globalThis.navigator = { userAgent: 'node' };
globalThis.fetch = () => Promise.reject(new Error('no network in a test'));
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.location = { href: 'http://test/', search: '', hash: '', origin: 'http://test', pathname: '/' };
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

const { deep, render, reset, StartOverlay, snow } = require('./.build/snow.cjs');

let pass = 0;
const t = (name, fn) => {
    try { fn(); console.log('ok    ' + name); pass++; } catch (e) {
        console.log('FAIL  ' + name + '\n      ' + (e.stack || e.message)); process.exitCode = 1;
    }
};

t('23rd to 26th December, whole days, any year', () => {
    const on = (...a) => snow.isSnowDay(new Date(...a));
    assert(!on(2026, 11, 22, 23, 59, 59));
    assert(on(2026, 11, 23, 0, 0, 0));
    assert(on(2027, 11, 25, 12));
    assert(on(2026, 11, 26, 23, 59, 59));
    assert(!on(2026, 11, 27, 0, 0, 0));
    assert(!on(2026, 10, 25) && !on(2026, 0, 25));
});

// The overlay as it is drawn on a given day.
const RealDate = Date;
function overlay(day, running) {
    globalThis.Date = class extends RealDate {
        constructor(...a) { if (a.length) super(...a); else super(day.getTime()); }
    };
    try {
        reset();
        const ctx = { running, serverInfo: null, actions: { powerOn() {} } };
        const { tree } = render(StartOverlay, {}, ctx);
        const has = (c) => deep(tree).some((n) => n.props && String(n.props.className || '').split(' ').includes(c));
        return { start: has('start'), snow: has('startsnow'), hat: has('starthat') };
    } finally { globalThis.Date = RealDate; }
}

t('on the overlay on the day, and at no other time', () => {
    const xmas = new RealDate(2026, 11, 25, 9);
    assert.deepStrictEqual(overlay(xmas, false), { start: true, snow: true, hat: true });
    assert.deepStrictEqual(overlay(new RealDate(2026, 11, 22, 9), false), { start: true, snow: false, hat: false });
    assert.deepStrictEqual(overlay(xmas, true), { start: false, snow: false, hat: false });
});

// A generator of its own, so a run is the same run every time.
const seeded = () => { let s = 7; return () => { s = (s * 16807) % 2147483647; return s / 2147483647; }; };
const W = 1440;
const H = 900;
const card = { left: 460, right: 980, top: 150, bottom: 750, width: 520 };

t('it gathers on the card, stops, and what lands does not fall on through', () => {
    const random = seeded();
    const drift = snow.makeDrift(card.width);
    const flakes = Array.from({ length: snow.flakeCount(W, H) }, () => snow.makeFlake(W, H, true, random));
    const deepest = () => Math.max(...drift.depth);
    const run = (s) => {
        for (let i = 0; i < s * 60; i++) {
            snow.snowfall(flakes, drift, card, W, H, 1 / 60, random);
            for (const f of flakes) {
                if (f.landed && f.x > card.left && f.x < card.right) assert(f.y - f.r <= card.top + 2, 'fell through the card');
            }
        }
    };
    run(20);
    const soon = deepest();
    assert(soon > 1.5, `only ${soon} after 20 s`);
    run(280);
    assert(deepest() > soon && deepest() <= snow.DEEPEST);
    assert.strictEqual(drift.depth[0], 0);
    assert.strictEqual(drift.depth[drift.depth.length - 1], 0);
    assert(drift.depth.every((d) => d >= 0));
    assert.strictEqual(flakes.length, snow.flakeCount(W, H));
});

t('no card, or one with no width yet, is not a problem', () => {
    const flakes = [snow.makeFlake(W, H, true)];
    snow.snowfall(flakes, snow.makeDrift(0), null, W, H, 0.05);
    snow.snowfall(flakes, snow.makeDrift(0), { left: 0, right: 0, top: 0, bottom: 0 }, W, H, 0.05);
    assert(Number.isFinite(flakes[0].y));
});

console.log(`\n${pass} passed`);
