// The docks drawn as widgets: where an open one goes, when a hovered one closes,
// what is remembered, and that none of it reaches a phone.
//
// What a browser decides — that a pointer resting on an icon really opens it, that
// a drag lands where the line was — is not here. These are the rules under that,
// each of which is a small irritation repeated all day when it is wrong.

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
globalThis.location = { href: 'http://test/', search: '', hash: '', origin: 'http://test', pathname: '/' };
// A desktop: a pointer that hovers, and nothing narrow about it.
globalThis.matchMedia = (q) => ({
    matches: /hover: hover/.test(q), addEventListener() {}, removeEventListener() {},
});

const W = require('./.build/widgets.cjs');

let pass = 0;
const t = (name, fn) => {
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + (e.stack || e.message)); process.exitCode = 1; }
};

// Repeatable, so a failure can be gone back to.
function dice(seed) {
    let s = seed;
    return (lo, hi) => {
        s = (s * 1103515245 + 12345) % 2147483648;
        return lo + Math.floor((s / 2147483648) * (hi - lo + 1));
    };
}
const apart = (a, b, g) => a.x + a.w + g <= b.x || b.x + b.w + g <= a.x
    || a.y + a.h + g <= b.y || b.y + b.h + g <= a.y;
const inside = (r, room) => r.x >= 0 && r.x + r.w <= room.w
    && r.y >= (room.y || 0) && r.y + r.h <= (room.y || 0) + room.h;

// --- which face the docks wear ----------------------------------------------

const ALL = { left: true, bottom: true, right: true };
const NONE = { left: false, bottom: false, right: false };

t('panels unless widgets are asked for', () => {
    assert.deepStrictEqual(W.widgetsInForce(W.DEFAULTS.dockStyle, 'full'), NONE);
    for (const junk of [undefined, null, 'nonsense', 7, [], {}, { left: 'nonsense' }]) {
        assert.deepStrictEqual(W.widgetsInForce(junk, 'full'), NONE, JSON.stringify(junk));
    }
});

t('each edge has its own answer', () => {
    for (const edge of W.EDGES) {
        assert.deepStrictEqual(W.widgetsInForce({ [edge]: 'widgets' }, 'full'), { ...NONE, [edge]: true });
    }
    assert.deepStrictEqual([...W.EDGES].sort(), [...W.DOCKS].sort());
});

t('one word for all three, as it was once stored, still means all three', () => {
    assert.deepStrictEqual(W.widgetsInForce('widgets', 'full'), ALL);
    assert.deepStrictEqual(W.widgetsInForce('panels', 'full'), NONE);
});

t('never in the phone layout, whatever is stored', () => {
    assert.deepStrictEqual(W.widgetsInForce('widgets', 'minimal'), NONE);
    assert.deepStrictEqual(W.widgetsInForce({ left: 'widgets', bottom: 'widgets', right: 'widgets' }, 'minimal'), NONE);
});

t('some, all or none, and what an edge is called', () => {
    assert.strictEqual(W.widgetMix(ALL), 'all');
    assert.strictEqual(W.widgetMix(NONE), 'none');
    assert.strictEqual(W.widgetMix({ ...NONE, bottom: true }), 'some');
    assert.strictEqual(W.edgeName('left', { ...NONE, left: true }), 'left edge');
    assert.strictEqual(W.edgeName('right', { ...NONE, left: true }), 'right dock');
});

// --- the rail ----------------------------------------------------------------

t('icons shrink to fit before the rail scrolls', () => {
    const few = W.fitRail(5, 800);
    assert.deepStrictEqual(few, { size: W.RAIL_BTN_MAX, overflow: false });
    const many = W.fitRail(30, 820);
    assert(many.size < W.RAIL_BTN_MAX && many.size >= W.RAIL_BTN_MIN && !many.overflow);
    assert(30 * many.size + 29 * W.RAIL_GAP <= 820, 'and do fit');
    assert.deepStrictEqual(W.fitRail(40, 400), { size: W.RAIL_BTN_MIN, overflow: true });
    assert.strictEqual(W.fitRail(0, 400).overflow, false);
});

t('no two panels have the same icon', () => {
    const seen = new Map();
    for (const p of W.PANELS) {
        const icon = p.icon;
        assert(icon, p.id);
        assert(!seen.has(icon.type), `${p.id} is drawn like ${seen.get(icon.type)}`);
        seen.set(icon.type, p.id);
    }
});

// --- where they go -----------------------------------------------------------

const ROOM = { w: 1300, h: 800 };
const card = (id, side, at, w = 340, h = 300) => ({ id, side, at, w, h, baseW: 340 });

t('alone, against its own edge and level with its icon', () => {
    const one = (c) => W.placeWidgets([c], ROOM).get(c.id);
    assert.deepStrictEqual(one(card('a', 'left', 200)), { x: 0, y: 185, w: 340, h: 300 });
    assert.deepStrictEqual(one(card('a', 'right', 200)), { x: 960, y: 185, w: 340, h: 300 });
    assert.deepStrictEqual(one(card('a', 'bottom', 650)), { x: 480, y: 500, w: 340, h: 300 });
    assert.strictEqual(one(card('a', 'left', 790)).y, 500, 'kept on screen at the end of the rail');
});

t('a strip kept clear along the top is kept clear', () => {
    const room = { y: 50, w: 1300, h: 750 };
    assert.strictEqual(W.placeWidgets([card('a', 'left', 10)], room).get('a').y, 50);
    assert.strictEqual(W.placeWidgets([card('a', 'left', 790)], room).get('a').y, 500);
    const was = new Map([['a', { x: 0, y: 0, w: 340, h: 300 }]]);
    assert.strictEqual(W.placeWidgets([card('a', 'left', 10)], room, was).get('a').y, 50, 'even by one already there');
});

t('any number of them: always inside, and never overlapping where they need not', () => {
    const d = dice(7);
    for (let run = 0; run < 400; run++) {
        const room = { y: d(0, 1) * 50, w: d(500, 2200), h: d(400, 1200) };
        const items = [];
        for (let n = d(1, 7); n > 0; n--) {
            const side = W.DOCKS[d(0, 2)];
            items.push(card(`p${n}`, side, d(0, side === 'bottom' ? room.w : room.h), d(240, 700), d(120, 700)));
        }
        const out = W.placeWidgets(items, room);
        assert.strictEqual(out.size, items.length);
        const rs = [...out.values()];
        for (const r of rs) assert(inside(r, room), `run ${run}: ${JSON.stringify([r, room])}`);
        rs.forEach((r, i) => {
            const before = rs.slice(0, i);
            if (before.every((p) => apart(r, p, W.WIDGET_GAP))) return;
            // Overlapping, so there must have been nowhere clear. Looked for the
            // slow way, everywhere.
            for (let y = room.y; y + r.h <= room.y + room.h; y += 4) {
                for (let x = 0; x + r.w <= room.w; x += 4) {
                    assert(!before.every((p) => apart({ ...r, x, y }, p, W.WIDGET_GAP)),
                        `run ${run}: clear at ${x},${y}`);
                }
            }
        });
    }
});

t('closing one moves none of the others', () => {
    const d = dice(11);
    for (let run = 0; run < 300; run++) {
        const items = [];
        for (let n = 5; n > 0; n--) {
            const side = W.DOCKS[d(0, 2)];
            items.push(card(`p${n}`, side, d(0, side === 'bottom' ? ROOM.w : ROOM.h), d(240, 600), d(120, 600)));
        }
        const first = W.placeWidgets(items, ROOM);
        const again = W.placeWidgets(items, ROOM, first);
        assert.deepStrictEqual([...again], [...first], 'asking twice changes nothing');
        const gone = d(0, 4);
        const left = items.filter((_, i) => i !== gone);
        const after = W.placeWidgets(left, ROOM, first);
        for (const i of left) assert.deepStrictEqual(after.get(i.id), first.get(i.id), `run ${run} ${i.id}`);
    }
});

t('one being peeked at goes round those already open, and moves none of them', () => {
    const open = [card('receiver', 'left', 10, 340, 230), card('spots', 'left', 300, 420, 400)];
    const first = W.placeWidgets(open, ROOM);
    const all = W.placeWidgets([...open, card('vfos', 'left', 120, 340, 380)], ROOM, first);
    for (const i of open) assert.deepStrictEqual(all.get(i.id), first.get(i.id));
    for (const i of open) assert(apart(all.get('vfos'), all.get(i.id), W.WIDGET_GAP));
    // Clicked, it is exactly where it was seen.
    assert.deepStrictEqual(W.placeWidgets([...open, card('vfos', 'left', 120, 340, 380)], ROOM, all), all);
});

t('the one the pointer is in holds still as it grows', () => {
    const items = [card('a', 'left', 20, 340, 200), card('b', 'left', 240, 340, 200)];
    const first = W.placeWidgets(items, ROOM);
    // Open for good: its neighbour makes way.
    const up = W.placeWidgets([{ ...items[0], h: 260 }, { ...items[1], h: 500 }], ROOM, first, { first: 'b' });
    assert.strictEqual(up.get('b').y, first.get('b').y);
    assert(apart(up.get('a'), up.get('b'), W.WIDGET_GAP));
    // Only a peek: nobody makes way, and it still does not move.
    const at = W.placeWidgets([{ ...items[0], h: 260 }, items[1]], ROOM, first, { held: 'b' });
    assert.deepStrictEqual(at.get('b'), first.get('b'));
    assert.strictEqual(at.get('a').y, first.get('a').y);
});

t('when there is no room for them all, every title bar can still be got at', () => {
    const d = dice(23);
    let buried = 0; let all = 0;
    for (let run = 0; run < 300; run++) {
        const items = [];
        for (let n = d(4, 8); n > 0; n--) {
            const side = W.DOCKS[d(0, 2)];
            items.push(card(`p${n}`, side, d(0, side === 'bottom' ? ROOM.w : ROOM.h), d(340, 680), d(250, 600)));
        }
        const rs = [...W.placeWidgets(items, ROOM).values()];
        rs.forEach((r, i) => {
            all++;
            // Each later one is in front. Looked at along the middle of the bar.
            let seen = 0;
            for (let x = r.x + 5; x < r.x + r.w; x += 10) {
                if (!rs.slice(i + 1).some((p) => x >= p.x && x <= p.x + p.w && r.y + 16 >= p.y && r.y + 16 <= p.y + p.h)) seen += 10;
            }
            if (seen < 40) buried++;
        });
    }
    assert(buried / all < 0.02, `${buried} of ${all} buried`);
});

t('one that grows into another makes the later one move', () => {
    const items = [card('a', 'left', 20, 340, 200), card('b', 'left', 240, 340, 200)];
    const first = W.placeWidgets(items, ROOM);
    const grown = W.placeWidgets([{ ...items[0], h: 400 }, items[1]], ROOM, first);
    assert.strictEqual(grown.get('a').y, first.get('a').y);
    assert(apart(grown.get('a'), grown.get('b'), W.WIDGET_GAP));
});

t('the one being resized holds still, and the corner by its edge is the fixed one', () => {
    const items = [card('a', 'left', 20), card('b', 'bottom', 700)];
    const first = W.placeWidgets(items, ROOM);
    const wide = W.placeWidgets([items[0], { ...items[1], w: 500, h: 400 }], ROOM, first, { first: 'b' });
    const [was, now] = [first.get('b'), wide.get('b')];
    assert.strictEqual(now.x, was.x);
    assert.strictEqual(now.y + now.h, was.y + was.h);
    const r = W.placeWidgets([card('c', 'right', 100)], ROOM);
    const r2 = W.placeWidgets([card('c', 'right', 100, 500, 400)], ROOM, r, { first: 'c' }).get('c');
    assert.strictEqual(r2.x + r2.w, ROOM.w);
    assert.strictEqual(r2.y, r.get('c').y);
});

// --- how big -----------------------------------------------------------------

t('size: dragged, then the registry\'s, then ordinary — and always in the window', () => {
    const room = { w: 1000, h: 700 };
    assert.deepStrictEqual(W.widgetSize({}, null, 'left', room), { w: W.WIDGET_W, h: null, maxH: 700, baseW: W.WIDGET_W });
    const chat = W.PANEL_BY_ID.chat;
    const s = W.widgetSize(chat, null, 'bottom', room);
    assert.deepStrictEqual([s.w, s.h], [chat.widget.w, chat.widget.h]);
    assert.deepStrictEqual(W.widgetSize(chat, { w: 700 }, 'bottom', room).w, 700);
    assert.strictEqual(W.widgetSize(chat, { w: 700 }, 'bottom', room).h, chat.widget.h);
    const tight = W.widgetSize(chat, { w: 3000, h: 3000 }, 'left', { w: 300, h: 200 });
    assert.deepStrictEqual([tight.w, tight.h], [300, 200]);
    assert(W.widgetSize({ fill: true }, null, 'left', room).h, 'one that fills its box needs a box');
});

// --- what is stored -----------------------------------------------------------

t('a layout from before widgets, and a damaged one, both load', () => {
    const l = W.defaultLayout();
    assert.deepStrictEqual(l.widgets, { open: [], sizes: {} });
    const old = JSON.parse(JSON.stringify(l));
    delete old.widgets;
    assert.deepStrictEqual(W.reconcile(old).widgets, { open: [], sizes: {} });
    for (const bad of [null, 5, 'x', [], { open: 'receiver', sizes: 4 }, { open: [null, 3, {}], sizes: { receiver: null, chat: { w: 'wide', h: NaN } } }]) {
        assert.deepStrictEqual(W.reconcile({ ...old, widgets: bad }).widgets, { open: [], sizes: {} }, JSON.stringify(bad));
    }
});

t('what was open and how big survives a reload', () => {
    const l = { ...W.defaultLayout(), widgets: { open: ['chat', 'receiver', 'chat'], sizes: { chat: { w: 600, h: 10 } } } };
    const back = W.reconcile(JSON.parse(JSON.stringify(l)));
    assert.deepStrictEqual(back.widgets, { open: ['chat', 'receiver'], sizes: { chat: { w: 600, h: W.WIDGET_MIN.h } } });
    assert.deepStrictEqual(back.docks, l.docks);
});

t('opening and closing touches nothing the panels own', () => {
    const l = W.defaultLayout();
    const on = W.withWidget(W.withWidget(l, 'chat', true), 'receiver', true);
    assert.deepStrictEqual(on.widgets.open, ['chat', 'receiver']);
    assert.strictEqual(W.withWidget(on, 'chat', true), on, 'and twice is once');
    assert.strictEqual(on.docks, l.docks);
    assert.strictEqual(on.sections, l.sections);
    assert.deepStrictEqual(W.withWidget(on, 'chat', false).widgets.open, ['receiver']);
});

// --- hovering -----------------------------------------------------------------

function clock() {
    let now = 0; let n = 0; const due = new Map();
    return {
        set: (fn, ms) => { due.set(++n, { at: now + ms, fn }); return n; },
        clear: (id) => due.delete(id),
        run(ms) {
            const end = now + ms;
            for (;;) {
                const next = [...due].filter(([, d]) => d.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
                if (!next) break;
                now = next[1].at; due.delete(next[0]); next[1].fn();
            }
            now = end;
        },
    };
}
const peeking = () => { const c = clock(); return { c, p: W.createPeek(c) }; };

t('crossing the rail opens nothing; stopping on it does', () => {
    const { c, p } = peeking();
    for (const id of ['a', 'b', 'c']) { p.enter(id); c.run(60); p.leave(); }
    c.run(2000);
    assert.strictEqual(p.get(), null);
    p.enter('a'); c.run(W.PEEK_OPEN_MS);
    assert.strictEqual(p.get(), 'a');
});

t('from the icon to the widget and out again', () => {
    const { c, p } = peeking();
    p.enter('a'); c.run(W.PEEK_OPEN_MS);
    p.leave(); c.run(W.PEEK_CLOSE_MS - 50); p.hold(); c.run(5000);
    assert.strictEqual(p.get(), 'a', 'held while the pointer is in it');
    p.leave(); c.run(W.PEEK_CLOSE_MS);
    assert.strictEqual(p.get(), null);
});

t('along the rail is quick, but clipping a corner is not a change of mind', () => {
    const { c, p } = peeking();
    p.enter('a'); c.run(W.PEEK_OPEN_MS);
    p.leave(); p.enter('b'); c.run(40); p.leave(); p.hold(); c.run(1000);
    assert.strictEqual(p.get(), 'a');
    p.leave(); p.enter('b'); c.run(W.PEEK_SWITCH_MS);
    assert.strictEqual(p.get(), 'b');
});

t('one that opened away from its icon waits to be reached', () => {
    const { c, p } = peeking();
    p.enter('a'); c.run(W.PEEK_OPEN_MS); p.setFar(true);
    p.leave(); c.run(W.PEEK_FAR_MS - 20);
    for (let i = 0; i < 20; i++) { p.coming(); c.run(100); }
    assert.strictEqual(p.get(), 'a', 'for as long as the pointer keeps coming');
    c.run(W.PEEK_FAR_MS);
    assert.strictEqual(p.get(), null, 'and no longer');
});

t('clicked shut stays shut until the pointer has been away', () => {
    const { c, p } = peeking();
    p.drop('a'); p.enter('a'); c.run(2000);
    assert.strictEqual(p.get(), null);
    p.leave(); p.enter('a'); c.run(W.PEEK_OPEN_MS);
    assert.strictEqual(p.get(), 'a');
});

t('not closed, nor swapped, under somebody using it', () => {
    const { c, p } = peeking();
    let busy = true;
    p.setBusy(() => busy);
    p.enter('a'); c.run(W.PEEK_OPEN_MS);
    p.leave(); c.run(5000);
    assert.strictEqual(p.get(), 'a');
    p.enter('b'); c.run(1000);
    assert.strictEqual(p.get(), 'a');
    p.leave(); busy = false; c.run(W.PEEK_CLOSE_MS);
    assert.strictEqual(p.get(), null);
});

t('a dialog closing under the pointer does not leave it open for good', () => {
    const { c, p } = peeking();
    p.enter('a'); c.run(W.PEEK_OPEN_MS); p.hold();
    p.stray(); c.run(W.PEEK_CLOSE_MS / 2); p.stray(); c.run(W.PEEK_CLOSE_MS / 2);
    assert.strictEqual(p.get(), null, 'and moving about does not put it off');
    p.stray(); c.run(5000);
    assert.strictEqual(p.get(), null);
});

t('overshooting the edge of the screen allows time to come back', () => {
    const { c, p } = peeking();
    p.enter('a'); c.run(W.PEEK_OPEN_MS);
    p.leave(true); c.run(W.PEEK_AWAY_MS - 10);
    assert.strictEqual(p.get(), 'a');
    c.run(20);
    assert.strictEqual(p.get(), null);
});

// --- drawn --------------------------------------------------------------------

function context(over) {
    const l = W.defaultLayout();
    const nop = () => {};
    return {
        ...W.DEFAULTS, ...l, dockStyle: 'widgets', floats: {}, widgetSides: ALL,
        set: nop, movePanel: nop, movePanelNear: nop, setFloat: nop, setSectionHidden: nop, swapPanels: nop,
        toggleSectionMinimal: nop, setWidgetOpen: nop, setWidgetSize: nop, settleWidget: nop, setSectionScale: nop, setDockCollapsed: nop, toggleSection: nop,
        placementOf: () => 'right', serverInfo: {}, list: [], active: [], minimised: {}, actions: {}, tuning: {}, view: {}, config: {}, server: {},
        ...over,
    };
}
const buttons = (tree) => W.walk(tree).filter((n) => n.props && n.props.panel).map((n) => n.props);

t('a rail has its dock\'s panels in its dock\'s order, and one tab stop', () => {
    for (const side of W.DOCKS) {
        W.reset();
        const ctx = context();
        const got = buttons(W.render(W.WidgetRail, { side }, ctx).tree);
        const ids = got.map((b) => b.panel.id);
        // The stub receiver offers nothing that goes along the bottom.
        if (side === 'bottom' && !ids.length) continue;
        assert(ids.length, side);
        assert.deepStrictEqual(ids, ctx.docks[side].panels.filter((id) => ids.includes(id)));
        assert.strictEqual(got.filter((b) => b.focusable).length, 1);
    }
});

t('a hidden panel has no icon, and an open one is marked', () => {
    W.reset();
    const l = W.defaultLayout();
    const ctx = context({
        sections: { ...l.sections, receiver: { ...l.sections.receiver, hidden: true } },
        widgets: { open: ['vfos'], sizes: {} },
    });
    const got = buttons(W.render(W.WidgetRail, { side: 'left' }, ctx).tree);
    assert(!got.some((b) => b.panel.id === 'receiver'));
    assert.deepStrictEqual(got.filter((b) => b.open).map((b) => b.panel.id), ['vfos']);
});

t('an edge that is panels gives the widgets nothing, open ones included', () => {
    W.reset();
    const sides = { left: false, bottom: true, right: true };
    let got;
    const Probe = () => { got = W.useWidgetDocks(); return null; };
    W.render(Probe, {}, context({ widgetSides: sides }));
    assert.deepStrictEqual(got.left, []);
    assert(got.right.length, 'and the others are as they were');
});

const control = (ctx) => {
    W.reset();
    return W.walk(W.render(W.DisplayPanel, {}, ctx).tree)
        .find((n) => n.props && n.props.onPicked);
};
// The picker's rows, by name.
const rows = (ctx, props = {}) => {
    W.reset();
    const out = {};
    for (const n of W.walk(W.render(W.DockStylePicker, props, ctx).tree)) {
        if (!n.props || !/ docks$/.test(n.props['aria-label'] || '')) continue;
        out[n.props['aria-label'].replace(' docks', '')] = W.walk(n).find((m) => m.props && m.props.options).props;
    }
    return out;
};

t('a row for each edge and one for the lot', () => {
    const r = rows(context({ dockStyle: { left: 'panels', bottom: 'widgets', right: 'panels' } }));
    assert.deepStrictEqual(Object.keys(r), ['All', 'Left', 'Bottom', 'Right']);
    for (const seg of Object.values(r)) assert.deepStrictEqual(seg.options.map((o) => o.value), W.DOCK_STYLES);
    assert.deepStrictEqual([r.Left.value, r.Bottom.value, r.Right.value], ['panels', 'widgets', 'panels']);
    assert.strictEqual(r.All.value, null, 'a mixture is neither');
    assert.strictEqual(rows(context()).All.value, 'widgets');
});

t('picking one leaves the others, and says only what changed', () => {
    const calls = [];
    const ctx = (dockStyle) => context({ dockStyle, set: (p) => calls.push(p) });
    const told = { onPicked: (...a) => calls.push(a) };
    // From the old single word, which is how everybody's is stored to begin with.
    rows(ctx('panels'), told).Left.onChange('widgets');
    assert.deepStrictEqual(calls.splice(0), [
        { dockStyle: { left: 'widgets', bottom: 'panels', right: 'panels' } }, [['left'], 'widgets'],
    ]);
    rows(ctx({ left: 'widgets' }), told).All.onChange('widgets');
    assert.deepStrictEqual(calls.splice(0), [
        { dockStyle: { left: 'widgets', bottom: 'widgets', right: 'widgets' } }, [['bottom', 'right'], 'widgets'],
    ]);
    rows(ctx('widgets'), told).Right.onChange('widgets');
    assert.deepStrictEqual(calls, [], 'the one already chosen does nothing');
});

t('the Display panel stays in sight when its own edge changes, and only then', () => {
    const calls = [];
    const log = (name) => (...a) => calls.push([name, ...a]);
    const at = (over) => control(context({
        setWidgetOpen: log('open'), setDockCollapsed: log('collapsed'), toggleSection: log('section'), ...over,
    })).props.onPicked;
    at()(['right'], 'widgets');
    assert.deepStrictEqual(calls.splice(0), [['open', 'display', true]]);
    at({ sections: { display: { open: false } } })(['bottom', 'right'], 'panels');
    assert.deepStrictEqual(calls.splice(0), [['collapsed', 'right', false], ['section', 'display']]);
    at()(['left'], 'widgets');
    at({ placementOf: () => 'float' })(['left', 'bottom', 'right'], 'widgets');
    assert.deepStrictEqual(calls, [], 'another edge, or a floating window, is not disturbed');
});

t('and not on a phone', () => {
    const real = window.matchMedia;
    window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
    try { assert.strictEqual(control(context()), undefined); } finally { window.matchMedia = real; }
});

console.log(`\n${pass} passed`);
