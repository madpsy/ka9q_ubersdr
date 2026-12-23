// Every widget that is open, from every edge that is a rail, over the spectrum.
//
// One layer for all of them, because where a widget goes depends on the
// others: one opened from the bottom edge has to go round one standing at the
// left. The arithmetic is lib/widgets.js; this is the measuring it needs.
//
// It fills the centre, as the floating layer does, and is click-through except
// over a widget.

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from '../react.js';
import { DOCKS, useLayout } from '../layout/LayoutContext.jsx';
import { useExtensions } from '../extensions/ExtensionsContext.jsx';
import { PANEL_BY_ID } from '../panels/registry.jsx';
import { useWidgetDocks } from '../lib/useWidgetDocks.js';
import { usePeek, widgetPeek } from '../lib/widgetPeek.js';
import { WIDGET_GAP, placeWidgets, widgetHome, widgetSize } from '../lib/widgets.js';
import WidgetCard from './WidgetCard.jsx';
import { useWidgetHover } from './WidgetRail.jsx';

// What counts as being in the middle of typing.
const TYPING = 'input:not([type=range]):not([type=checkbox]):not([type=radio]):not([type=button]), textarea, [contenteditable="true"]';

// Between the spectrum's own overlays, which go up to 5, and the floating
// windows, which start at 10.
const FRONT_Z = 9;
const BACK_Z = 6;

// Clear of the toolbar by this much, and the toolbar given up in a room that
// would be left shorter than this.
const BAR_GAP = 4;
const BAR_ROOM = 380;
// How far down the centre a toolbar can start and still be the top one.
const BAR_REACH = 40;

// The furthest a widget being peeked at may open from its icon.
const PEEK_REACH = 720;

const cardOf = (id) => document.getElementById(`widget-${id}`);

export default function WidgetLayer() {
    const { widgets, floats } = useLayout();
    const ext = useExtensions();
    const docks = useWidgetDocks();
    const peeked = usePeek();
    const hover = useWidgetHover();

    const root = useRef(null);
    const [area, setArea] = useState(null);
    // What the strip of minimised windows takes off the bottom. They are how
    // those windows are got back, so nothing may stand on them.
    const [strip, setStrip] = useState(0);
    // And what the spectrum's own toolbar takes off the top: the first icons down each side are the ones most likely to be left
    // open, and theirs would stand on the zoom and pause buttons all day.
    const [bar, setBar] = useState(0);
    const [heights, setHeights] = useState({});
    const [anchors, setAnchors] = useState({});
    const [resizing, setResizing] = useState(null);
    // Which of them are in front of which, the last one asked for at the end.
    const [stack, setStack] = useState([]);
    // And that one in front of the floating windows too, until one of those is
    // pressed. Otherwise a click could open a widget behind one.
    const [front, setFront] = useState(null);
    const raise = useCallback((id) => {
        setFront(id);
        setStack((old) => (old[old.length - 1] === id ? old : [...old.filter((w) => w !== id), id]));
    }, []);
    // The widget the pointer is in. A ref: nothing is drawn from it.
    const under = useRef(null);
    const was = useRef(new Map());
    // When the pointer last moved over the widget being peeked at.
    const over = useRef(0);
    const onOver = useCallback((e) => { over.current = e.timeStamp; }, []);

    const sideOf = {};
    for (const side of DOCKS) for (const id of docks[side]) sideOf[id] = side;
    const open = widgets.open.filter((id) => sideOf[id]);
    const peeking = peeked && sideOf[peeked] && !open.includes(peeked) ? peeked : null;
    const shown = peeking ? [...open, peeking] : open;

    // ---- measuring ------------------------------------------------------

    useLayoutEffect(() => {
        const el = root.current;
        const measure = () => setArea((a) => {
            const next = { w: el.clientWidth, h: el.clientHeight };
            if (a && a.w === next.w && a.h === next.h) return a;
            // A different window is a fresh start: everything goes back beside
            // its icon instead of staying where a smaller one had pushed it.
            was.current = new Map();
            return next;
        });
        measure();
        if (typeof ResizeObserver === 'undefined') return undefined;
        const ro = new ResizeObserver(measure);
        ro.observe(el);
        return () => ro.disconnect();
    }, []);

    useLayoutEffect(() => {
        const el = root.current;
        const bar = el.parentElement && el.parentElement.querySelector('.floatbar');
        const next = bar && bar.offsetHeight
            ? Math.max(0, Math.round(
                el.getBoundingClientRect().bottom - bar.getBoundingClientRect().top + WIDGET_GAP,
            ))
            : 0;
        setStrip(next);
    }, [floats, ext.active, ext.minimised, area]);

    const some = shown.length > 0;
    useLayoutEffect(() => {
        if (!some) return undefined;
        const el = root.current;
        const centre = el.closest('.shell__center');
        let watching = [];
        let ro = null;
        // Looked for each time rather than held: with several spectrums the
        // toolbar is on the one in use, and the rest have a header the same
        // height in its place. Which has which changes at a click, and the one
        // that went is reported here as having no size.
        const measure = () => {
            const from = centre.getBoundingClientRect().top;
            const now = [...centre.querySelectorAll('.spectrum__toolbar, .spectrum__tilehead')]
                .filter((b) => b.getBoundingClientRect().top - from < BAR_REACH);
            const top = el.getBoundingClientRect().top;
            setBar(Math.max(0, ...now.map((b) => (
                Math.round(b.getBoundingClientRect().bottom - top) + BAR_GAP))));
            if (!ro || (now.length === watching.length && now.every((b, k) => b === watching[k]))) return;
            ro.disconnect();
            for (const b of now) ro.observe(b);
            watching = now;
        };
        if (typeof ResizeObserver !== 'undefined') ro = new ResizeObserver(measure);
        measure();
        return () => { if (ro) ro.disconnect(); };
    }, [some, area]);

    // Where each one's icon is. Asked when a widget opens, when the rails change
    // and when the window does — and not when a rail is scrolled, which would
    // send every open widget sliding along with it.
    const order = DOCKS.map((side) => docks[side].join()).join('|');
    const shownKey = shown.join();
    const lastOrder = useRef('');
    useLayoutEffect(() => {
        const el = root.current;
        const box = el.getBoundingClientRect();
        const again = lastOrder.current !== `${order}@${area && `${area.w}x${area.h}`}`;
        lastOrder.current = `${order}@${area && `${area.w}x${area.h}`}`;
        setAnchors((old) => {
            const next = {};
            let same = Object.keys(old).length === shown.length;
            for (const id of shown) {
                if (!again && old[id] != null) { next[id] = old[id]; continue; }
                const icon = document.querySelector(`.widgetrail [data-panel="${id}"]`);
                const r = icon && icon.getBoundingClientRect();
                next[id] = !r ? 0 : Math.round(sideOf[id] === 'bottom'
                    ? r.left + r.width / 2 - box.left
                    : r.top + r.height / 2 - box.top);
                if (next[id] !== old[id]) same = false;
            }
            return same ? old : next;
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [shownKey, order, area]);

    const onHeight = useCallback((id, h) => {
        setHeights((old) => (old[id] === h ? old : { ...old, [id]: h }));
    }, []);

    // ---- placing --------------------------------------------------------

    // The last answer, for what is still on the edge it was on: a widget moved
    // across starts again beside its new icon.
    const before = new Map([...was.current].filter(([id, r]) => sideOf[id] === r.side));
    const room = area && { w: area.w, h: Math.max(1, area.h - strip) };
    // In a window too short to spare it, the widget needs the space more.
    const inset = room && room.h - bar >= BAR_ROOM ? bar : 0;
    const staying = room && { y: inset, w: room.w, h: room.h - inset };
    const sizes = {};
    const rects = new Map();
    if (room) {
        const items = [];
        for (const id of shown) {
            sizes[id] = widgetSize(PANEL_BY_ID[id], widgets.sizes[id], sideOf[id], staying);
            if (heights[id] == null || anchors[id] == null) continue;
            items.push({
                id,
                side: sideOf[id],
                at: anchors[id],
                w: sizes[id].w,
                baseW: sizes[id].baseW,
                h: Math.min(sizes[id].maxH, sizes[id].h != null ? sizes[id].h : heights[id]),
            });
        }
        // The one being peeked at is last, so it goes round those that are there to
        // stay and does not move them — and it opens exactly where a click would
        // leave it. Whatever the pointer is in does not go anywhere: a list that
        // has just loaded more makes its neighbours move, and not itself.
        const hand = under.current;
        for (const [id, r] of placeWidgets(items, staying, before, {
            first: resizing || (hand !== peeking ? hand : null),
            held: hand === peeking ? peeking : null,
        })) rects.set(id, r);
        // Unless the nearest space is the far side of the screen, which is no
        // place for something the pointer is to move into. Then it opens by its
        // icon, over whatever is there.
        const spot = peeking && rects.get(peeking);
        if (spot && hand !== peeking) {
            const item = items.find((i) => i.id === peeking);
            const home = widgetHome(item, staying);
            if (Math.max(Math.abs(spot.x - home.x), Math.abs(spot.y - home.y)) > PEEK_REACH) {
                rects.set(peeking, { ...spot, ...home });
            }
        }
    }
    useLayoutEffect(() => {
        was.current = new Map([...rects].map(([id, r]) => [id, { ...r, side: sideOf[id] }]));
    });

    // Not level with its icon, so not somewhere the pointer simply slides into.
    const p = peeking && rects.get(peeking);
    const far = !!p && (sideOf[peeking] === 'bottom'
        ? p.y + p.h < room.h - 1 || anchors[peeking] < p.x || anchors[peeking] > p.x + p.w
        : anchors[peeking] < p.y || anchors[peeking] > p.y + p.h
            || (sideOf[peeking] === 'left' ? p.x > 0 : p.x + p.w < room.w - 1));
    useLayoutEffect(() => { widgetPeek.setFar(far); }, [far]);

    // A closed widget's height is not its height next time.
    useEffect(() => {
        setHeights((old) => {
            const keep = Object.keys(old).filter((id) => shown.includes(id));
            return keep.length === Object.keys(old).length
                ? old : Object.fromEntries(keep.map((id) => [id, old[id]]));
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [shownKey]);

    // ---- not closing under somebody -------------------------------------
    //
    // The pointer leaving a widget usually means it is finished with. Not while a
    // button is down (a slider dragged past the edge), nor while something in it
    // is being typed into, nor while a dialog it opened is up — that dialog would
    // go with it.
    useEffect(() => {
        if (!peeking) return undefined;
        let down = false;
        let used = false;
        // A <select>'s list is open. It is drawn outside the page, so the pointer
        // leaves the widget to reach it and the page hears nothing meanwhile.
        let picking = false;
        const mine = (t) => { const c = cardOf(peeking); return !!(c && t && c.contains(t)); };
        const onDown = (e) => {
            down = true;
            picking = mine(e.target) && !!e.target.closest('select');
            if (mine(e.target)) { used = true; return; }
            // Something else has been pressed, so whatever was being typed is
            // over — but the canvas takes no focus, so nothing else says so. A
            // menu or a dialog opened from the widget is drawn outside it and is
            // still the widget; the rail's own buttons speak for themselves.
            used = false;
            if (e.target.closest && e.target.closest('.shell__center')) widgetPeek.drop();
        };
        const onUp = () => { down = false; };
        // Chosen. The pointer is wherever the list was, and says so when it moves.
        const onChange = (e) => {
            if (!picking || !mine(e.target)) return;
            picking = false;
            widgetPeek.hold();
        };
        // How far the pointer is from the widget, to tell going towards it from
        // going anywhere else. On the way it may cross other widgets.
        let last = Infinity;
        const distance = (e) => {
            const c = cardOf(peeking);
            if (!c) return Infinity;
            const r = c.getBoundingClientRect();
            return Math.hypot(
                Math.max(r.left - e.clientX, 0, e.clientX - r.right),
                Math.max(r.top - e.clientY, 0, e.clientY - r.bottom),
            );
        };
        // After React's own listeners, which sit below the document: whatever was
        // over the widget has been marked by the time this asks.
        const onMove = (e) => {
            const from = last;
            last = distance(e);
            if (e.timeStamp === over.current || !e.target.closest) return;
            // Moving over the page again, so there is no list in the way.
            picking = false;
            // The rail's icons have their own say about a pointer on them.
            if (e.target.closest('.widgetrail__btn')) return;
            if (last < from) widgetPeek.coming(); else widgetPeek.stray();
        };
        const onKey = (e) => {
            if (mine(e.target)) used = true;
            // Whatever is open inside it has the first claim on Escape.
            if (e.key === 'Escape' && !document.querySelector('.modal, .menu__panel, .specmenu')) widgetPeek.drop();
        };
        widgetPeek.setBusy(() => {
            if (down || picking) return true;
            if (document.querySelector('.modal')) return true;
            const f = document.activeElement;
            return used && mine(f) && f.matches(TYPING);
        });
        document.addEventListener('pointerdown', onDown, true);
        document.addEventListener('pointerup', onUp, true);
        document.addEventListener('pointercancel', onUp, true);
        document.addEventListener('keydown', onKey, true);
        document.addEventListener('pointermove', onMove);
        document.addEventListener('change', onChange, true);
        return () => {
            widgetPeek.setBusy(null);
            document.removeEventListener('pointerdown', onDown, true);
            document.removeEventListener('pointerup', onUp, true);
            document.removeEventListener('pointercancel', onUp, true);
            document.removeEventListener('keydown', onKey, true);
            document.removeEventListener('pointermove', onMove);
            document.removeEventListener('change', onChange, true);
        };
    }, [peeking]);

    // Hovering switched off, or the rails put away — all of them, or just the one its
    // icon was on — takes the peek with it.
    const adrift = !!peeked && !sideOf[peeked];
    useEffect(() => { if (adrift) widgetPeek.drop(); }, [adrift]);
    useEffect(() => { if (!hover) widgetPeek.drop(); }, [hover]);
    useEffect(() => () => widgetPeek.drop(), []);

    // ---- in front -------------------------------------------------------

    const openKey = open.join();
    const lastOpen = useRef(open);
    useEffect(() => {
        const fresh = open.filter((id) => !lastOpen.current.includes(id));
        lastOpen.current = open;
        fresh.forEach(raise);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [openKey]);
    useEffect(() => {
        if (!front) return undefined;
        const onDown = (e) => {
            if (e.target.closest && e.target.closest('.floatwin, .floatchip')) setFront(null);
        };
        document.addEventListener('pointerdown', onDown, true);
        return () => document.removeEventListener('pointerdown', onDown, true);
    }, [front]);

    // The pointer on the icon of one that is already open: that widget is marked,
    // and comes to the front in case it is behind another. Otherwise the only
    // way to find out which is which is to click the icon and see what closes.
    const [pointed, setPointed] = useState(null);
    const anyOpen = shown.length > 0;
    useEffect(() => {
        if (!anyOpen) return undefined;
        const onOverIcon = (e) => {
            const icon = e.pointerType === 'mouse' && !e.buttons && e.target.closest
                && e.target.closest('.widgetrail__btn.is-open');
            setPointed(icon ? icon.dataset.panel : null);
            const card = e.target.closest && e.target.closest('.widget');
            under.current = card ? card.dataset.widget : null;
        };
        document.addEventListener('pointerover', onOverIcon);
        return () => {
            document.removeEventListener('pointerover', onOverIcon);
            setPointed(null);
            under.current = null;
        };
    }, [anyOpen]);

    // How many of the others are in front of it.
    const inOrder = stack.filter((id) => open.includes(id));
    const behind = (id) => (inOrder.includes(id) ? inOrder.length - 1 - inOrder.indexOf(id) : inOrder.length);

    return (
        <div className="widgetlayer" ref={root}>
            {/* In the order of their ids, which is no order at all and is the
                point: it never changes. React moves an element whose place among
                its siblings has changed, and moving an <iframe> reloads it — so a
                custom panel would start again each time its neighbour closed. */}
            {room && [...shown].sort().map((id) => {
                const side = sideOf[id];
                const at = docks[side].indexOf(id);
                return (
                    <WidgetCard
                        key={id}
                        panel={PANEL_BY_ID[id]}
                        side={side}
                        rect={rects.get(id) || null}
                        size={sizes[id]}
                        room={area}
                        pinned={id !== peeking}
                        raised={id === front}
                        layer={Math.max(BACK_Z, FRONT_Z - behind(id))}
                        pointed={id === pointed && id !== peeking}
                        resizing={id === resizing}
                        hover={hover}
                        prev={docks[side][at - 1]}
                        next={docks[side][at + 1]}
                        onHeight={onHeight}
                        onResizing={setResizing}
                        onRaise={raise}
                        onOver={id === peeking ? onOver : undefined}
                    />
                );
            })}
        </div>
    );
}
