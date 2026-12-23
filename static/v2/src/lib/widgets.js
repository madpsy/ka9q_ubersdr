// The docks as widgets: how big a rail's icons are, how big an opened widget is,
// and where the open ones go.
//
// Widgets are the other way of drawing the same three docks, chosen for each edge on
// its own (the Display panel's "Docks" setting). The edge shrinks to a rail of icons
// and a panel opens *over* the spectrum instead of beside it, so opening one never
// resizes the canvas.
//
// Only the arithmetic lives here. It is the part with edges worth pinning, and
// keeping the DOM out of it is what lets test/widgets.test.js ask whether two
// widgets can ever land on top of each other. The measuring is in
// components/WidgetLayer.jsx.

export const DOCK_STYLES = ['panels', 'widgets'];

// In the order they are offered.
export const EDGES = ['left', 'bottom', 'right'];

/**
 * The stored setting as an answer for every edge: `{ left, bottom, right }`.
 *
 * It was one word for all three before each edge had its own, and that word still
 * means all three. Anything else unrecognised is panels.
 */
export function dockStyles(stored) {
    const out = {};
    for (const edge of EDGES) {
        const v = stored && typeof stored === 'object' ? stored[edge] : stored;
        out[edge] = v === 'widgets' ? 'widgets' : 'panels';
    }
    return out;
}

/**
 * Which edges are being drawn as widgets: `{ left, bottom, right }`, true or false.
 *
 * `shell` is what resolveShell answered. The setting is a desktop one and the
 * simple layout has no docks to draw either way, so a phone that shares its
 * settings with a desktop is untouched by it.
 */
export function widgetsInForce(dockStyle, shell) {
    const styles = dockStyles(dockStyle);
    const out = {};
    for (const edge of EDGES) out[edge] = shell === 'full' && styles[edge] === 'widgets';
    return out;
}

/** Some, all or none of them: what to call the lot. */
export function widgetMix(sides) {
    const n = EDGES.filter((edge) => sides[edge]).length;
    return n === 0 ? 'none' : n === EDGES.length ? 'all' : 'some';
}

/** What an edge is called in a menu that offers to move a panel there. */
export const edgeName = (edge, sides) => `${edge} ${sides[edge] ? 'edge' : 'dock'}`;

// ── The rail ────────────────────────────────────────────────────────────────

export const RAIL_BTN_MAX = 30;
export const RAIL_BTN_MIN = 24;
export const RAIL_GAP = 2;

/**
 * How big the icons are on a rail `length` pixels long, and whether they fit.
 *
 * A receiver with every addon has thirty panels on its left edge. Shrinking a
 * little keeps all of them in reach on an ordinary laptop, which is worth more
 * than their being large; past the point where they would be hard to hit, the
 * rail scrolls instead.
 */
export function fitRail(count, length) {
    if (!(count > 0) || !(length > 0)) return { size: RAIL_BTN_MAX, overflow: false };
    const each = Math.floor((length - RAIL_GAP * (count - 1)) / count);
    return {
        size: Math.max(RAIL_BTN_MIN, Math.min(RAIL_BTN_MAX, each)),
        overflow: each < RAIL_BTN_MIN,
    };
}

// ── The size of one widget ──────────────────────────────────────────────────

export const WIDGET_MIN = { w: 240, h: 120 };
export const WIDGET_W = 340;
// For a `fill` panel that names no height. Those are streams — chat, a spot
// list — with no natural height to take.
export const WIDGET_FILL_H = 420;
// How much of the spectrum's height a widget on the bottom edge may take when
// nobody has sized it. The sides may use all of theirs: they cover a column of
// the waterfall, where a tall one down here covers the middle of it.
export const BOTTOM_SHARE = 0.75;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * The box a widget is drawn in: `{ w, h, maxH, baseW }`, `h` null where the
 * content decides, up to `maxH`.
 *
 * `stored` is what the operator dragged it to, and wins; then the registry's
 * `widget` block; then the ordinary size. Clamped to the room there is without
 * the stored figure being rewritten, so a window that gets its space back brings
 * the chosen size back with it.
 */
export function widgetSize(panel, stored, side, room) {
    const want = (panel && panel.widget) || {};
    const maxW = Math.max(1, room.w);
    const maxRoom = Math.max(1, room.h);
    const baseW = Math.min(maxW, want.w || WIDGET_W);
    const w = Math.min(maxW, (stored && stored.w) || baseW);
    const asked = (stored && stored.h) || want.h || (panel && panel.fill ? WIDGET_FILL_H : null);
    const maxH = side === 'bottom'
        ? Math.min(maxRoom, Math.max(240, Math.round(maxRoom * BOTTOM_SHARE)))
        : maxRoom;
    return { w, h: asked == null ? null : Math.min(maxRoom, asked), maxH, baseW };
}

// ── Where the open ones go ──────────────────────────────────────────────────

export const WIDGET_GAP = 8;
// Half a title bar: a widget on a side edge opens with its title level with the
// icon it came from.
const HEAD_MID = 15;

const overlapArea = (a, b) => (
    Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
    * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))
);

// How far a widget would go, in pixels, to avoid being wholly on top of another.
const COVER_COST = 1000;

// And far more to leave another with none of its title bar showing: with some of
// that in sight a widget can still be told apart, brought to the front and closed.
const HEAD_COST = 1000;
const BURY_COST = 20000;
const HEAD_SEEN = 60;
// How finely the room is gone over when nothing in it is clear.
const STEP = 40;

// How much of its title bar can be seen under what was placed after it.
function headSeen(p, over) {
    const y = p.y + HEAD_MID;
    const on = over.filter((o) => y >= o.y && y <= o.y + o.h);
    if (!on.length) return p.w;
    let seen = 0;
    for (let x = p.x + 5; x < p.x + p.w; x += 10) {
        if (!on.some((o) => x >= o.x && x <= o.x + o.w)) seen += 10;
    }
    return seen;
}

const covering = (r, placed) => placed.reduce((n, p, i) => {
    const area = overlapArea(r, p);
    if (!area) return n;
    const seen = headSeen(p, [...placed.slice(i + 1), r]);
    return n + COVER_COST * (area / (r.w * r.h))
        + HEAD_COST * (1 - Math.min(1, seen / p.w))
        + (seen < HEAD_SEEN ? BURY_COST : 0);
}, 0);

// Closer than the gap counts as touching.
const clashes = (a, b, gap) => (
    a.x < b.x + b.w + gap && b.x < a.x + a.w + gap
    && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap
);

const same = (a, b) => !!a && !!b
    && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

/** Where a widget goes with nothing in its way: against its edge, by its icon. */
export function widgetHome(item, room) {
    const top = room.y || 0;
    const maxX = Math.max(0, room.w - item.w);
    const maxY = top + Math.max(0, room.h - item.h);
    if (item.side === 'bottom') {
        // Centred on the icon at the width it opens at rather than the width it
        // has been dragged to, so its left edge holds still while the right one
        // is being dragged.
        return { x: clamp(item.at - (item.baseW || item.w) / 2, 0, maxX), y: maxY };
    }
    return {
        x: item.side === 'right' ? maxX : 0,
        y: clamp(item.at - HEAD_MID, top, maxY),
    };
}

// The same place it was in last time, allowing for its having changed size: the
// corner nearest its own edge is the one that holds still.
function stay(item, was, room) {
    const x = item.side === 'right' ? was.x + was.w - item.w : was.x;
    const y = item.side === 'bottom' ? was.y + was.h - item.h : was.y;
    const top = room.y || 0;
    return {
        x: clamp(x, 0, Math.max(0, room.w - item.w)),
        y: clamp(y, top, top + Math.max(0, room.h - item.h)),
    };
}

/**
 * Places every open widget: `[{ id, side, at, w, h, baseW }]` in the order they
 * were opened, to a Map of id → `{ x, y, w, h }`. `room` is `{ y, w, h }`: `y`,
 * where it starts, is for a strip along the top that is to be kept clear.
 *
 * Three rules, in order:
 *
 *   - One that was already placed stays where it is. Opening or closing another
 *     must not move the one being read, so `was` (the last answer) is honoured
 *     for as long as nothing earlier in the list needs the space.
 *   - Otherwise it goes home, beside its icon.
 *   - If home is taken, it goes to the nearest clear space — which works out as
 *     along the edge or out into a second column, whichever is less far.
 *
 * With no clear space at all it covers something rather than being refused: it was
 * clicked, and it has to appear. As little as it can — but not at any price, or a
 * widget from one side of the screen opens on the other to save an inch.
 *
 * `first` is the id with a hand on it: being resized, or under the pointer. It
 * goes in ahead of the rest, so it holds still and the others make way for it.
 *
 * `held` holds still too, but in its turn: for the one being peeked at, once the
 * pointer is in it. Nothing that was put there to stay makes way for a glance.
 */
export function placeWidgets(items, room, was = new Map(), { first = null, held = null, gap = WIDGET_GAP } = {}) {
    const out = new Map();
    const placed = [];
    const order = first
        ? [...items.filter((i) => i.id === first), ...items.filter((i) => i.id !== first)]
        : items;

    for (const raw of order) {
        const item = { ...raw, w: Math.min(raw.w, room.w), h: Math.min(raw.h, room.h) };
        const at = (p) => ({ x: p.x, y: p.y, w: item.w, h: item.h });
        const clear = (r) => !placed.some((p) => clashes(r, p, gap));
        const home = widgetHome(item, room);
        const before = was.get(item.id);

        let best = null;
        if (before) {
            const r = at(stay(item, before, room));
            // Already overlapping, and nothing about either has changed: that was
            // the best there was, and it stays. Space opening up elsewhere is not
            // a reason to pull it out from under somebody's hand.
            const settled = same(r, before)
                && [...out].every(([id, p]) => !clashes(r, p, gap) || same(p, was.get(id)));
            if (clear(r) || settled || item.id === first || item.id === held) best = r;
        }
        if (!best && clear(at(home))) best = at(home);
        if (!best) {
            // Only positions flush with something can be the nearest clear one,
            // so those are the only ones worth asking about.
            const maxX = room.w - item.w;
            const top = room.y || 0;
            const maxY = top + room.h - item.h;
            const xs = [home.x, 0, maxX];
            const ys = [home.y, top, maxY];
            for (const p of placed) {
                xs.push(p.x + p.w + gap, p.x - item.w - gap);
                ys.push(p.y + p.h + gap, p.y - item.h - gap);
            }
            // Clear of everything always beats merely near. Only with nowhere
            // clear is what it would cover weighed against how far it would go.
            let bestScore = Infinity;
            const look = (cost) => {
                for (const x of xs) {
                    if (x < 0 || x > maxX) continue;
                    for (const y of ys) {
                        if (y < top || y > maxY) continue;
                        const r = at({ x, y });
                        const score = Math.abs(x - home.x) + Math.abs(y - home.y) + cost(r);
                        if (score < bestScore) { bestScore = score; best = r; }
                    }
                }
            };
            look((r) => (clear(r) ? 0 : Infinity));
            if (!best) {
                for (let x = STEP; x < maxX; x += STEP) xs.push(x);
                for (let y = top + STEP; y < maxY; y += STEP) ys.push(y);
                look((r) => covering(r, placed));
            }
            if (!best) best = at(home);
        }
        placed.push(best);
        out.set(item.id, best);
    }
    return out;
}

// ── What is stored ──────────────────────────────────────────────────────────

export const NO_WIDGETS = { open: [], sizes: {} };

/**
 * The stored half of all this, checked: which widgets are open, in the order
 * they were opened, and the sizes somebody dragged them to.
 *
 * `keep` is reconcile's own test of whether an id is worth holding on to, so a
 * widget is forgotten exactly when its panel's place in the dock is.
 */
export function cleanWidgets(stored, keep) {
    const s = stored && typeof stored === 'object' ? stored : {};
    const open = [];
    for (const id of Array.isArray(s.open) ? s.open : []) {
        if (typeof id === 'string' && keep(id) && !open.includes(id)) open.push(id);
    }
    const sizes = {};
    for (const [id, g] of Object.entries(s.sizes && typeof s.sizes === 'object' ? s.sizes : {})) {
        if (!keep(id) || !g) continue;
        const size = cleanSize(g);
        if (size) sizes[id] = size;
    }
    return { open, sizes };
}

/** A size worth storing, or null. Either half may be absent, meaning automatic. */
export function cleanSize(g) {
    const w = Number(g && g.w);
    const h = Number(g && g.h);
    const out = {};
    if (Number.isFinite(w) && w > 0) out.w = Math.max(WIDGET_MIN.w, Math.round(w));
    if (Number.isFinite(h) && h > 0) out.h = Math.max(WIDGET_MIN.h, Math.round(h));
    return out.w || out.h ? out : null;
}
