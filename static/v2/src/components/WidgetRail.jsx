// One edge of the desktop as a rail of icons — a dock, drawn as widgets.
//
// An icon per panel, in the dock's own order. Resting on one opens its panel over
// the spectrum, clicking it keeps the panel open until it is clicked again; what
// is opened is drawn by WidgetLayer, and this only says which.

import React, { useCallback, useLayoutEffect, useRef, useState } from '../react.js';
import { useLayout } from '../layout/LayoutContext.jsx';
import { useDisplay } from '../display/DisplayContext.jsx';
import { HOVER_QUERY, useMediaQuery } from '../lib/useMediaQuery.js';
import { PANEL_BY_ID } from '../panels/registry.jsx';
import { useWidgetDocks } from '../lib/useWidgetDocks.js';
import { useWidgetDrag } from '../lib/useWidgetDrag.js';
import { usePeek, widgetPeek } from '../lib/widgetPeek.js';
import { fitRail } from '../lib/widgets.js';
import { draggingPanel, nearestPanelGap } from '../lib/panelDrag.js';
import { useDragEndReset } from '../lib/useDragEnd.js';
import { Icon } from './ui.jsx';

/** What the pointer resting on an icon does, if anything. */
export function useWidgetHover() {
    const display = useDisplay();
    // The same setting and the same test as a collapsed dock's peek: a pointer
    // that cannot rest on anything sends its "enter" with the tap that is
    // already opening the widget. See HOVER_QUERY.
    const canHover = useMediaQuery(HOVER_QUERY);
    return display.hoverPanels !== false && canHover;
}

function WidgetButton({ panel, open, peeked, hover, focusable, onFocus, dropEdge }) {
    const { setWidgetOpen } = useLayout();
    const { handlers, wasDrag } = useWidgetDrag(panel);
    const label = panel.title;

    const press = (e) => {
        // `detail` is 0 for a press from the keyboard, which leaves the icon with
        // the focus. A click must not: the arrow keys tune the receiver, and
        // somebody who has just opened a panel would find them walking the rail.
        if (e.detail) {
            e.currentTarget.blur();
            // The click a drag leaves behind is not a press of its own.
            if (wasDrag()) return;
        }
        setWidgetOpen(panel.id, !open);
        // Whatever the pointer had open is settled by the click: it is either
        // this one, which is now open for good, or it is in the way. And a
        // widget just clicked shut stays shut while the pointer is still on it.
        widgetPeek.drop(open ? panel.id : null);
    };

    return (
        <button
            type="button"
            className={`widgetrail__btn${open ? ' is-open' : ''}${peeked ? ' is-peeked' : ''}${dropEdge ? ` is-drop-${dropEdge}` : ''}`}
            data-panel={panel.id}
            aria-label={label}
            aria-expanded={open || peeked}
            aria-controls={open || peeked ? `widget-${panel.id}` : undefined}
            // Only where resting on it does nothing else: the widget that opens
            // carries the same name on its title bar, and a tooltip would arrive
            // a moment later on top of it.
            title={hover ? undefined : label}
            tabIndex={focusable ? 0 : -1}
            onFocus={onFocus}
            onClick={press}
            onPointerEnter={(e) => {
                // A drag passing over is looking for a gap, not for a panel.
                if (!hover || e.buttons) return;
                // One that is already open has nothing to show, and the widget
                // being peeked at has been left for it.
                if (open) widgetPeek.leave(); else widgetPeek.enter(panel.id);
            }}
            onPointerLeave={(e) => { if (hover) widgetPeek.leave(!e.relatedTarget); }}
            {...handlers}
        >
            {panel.icon}
            {panel.Badge && <span className="widgetrail__badge"><panel.Badge /></span>}
        </button>
    );
}

export default function WidgetRail({ side }) {
    const { widgets, movePanel, movePanelNear } = useLayout();
    const ids = useWidgetDocks()[side];
    const peeked = usePeek();
    const hover = useWidgetHover();
    const row = side === 'bottom';

    // One stop on the way through the page with Tab, and the arrows from there:
    // a rail can hold thirty icons, and thirty stops between the spectrum and
    // the next thing would make Tab useless for everything after it.
    const [focused, setFocused] = useState(null);
    const stop = ids.includes(focused) ? focused : ids[0];

    const list = useRef(null);
    const [fit, setFit] = useState({ size: 30, overflow: false });
    // Whether there is more of the rail past either end.
    const [more, setMore] = useState({ before: false, after: false });

    const look = useCallback(() => {
        const el = list.current;
        if (!el) return;
        const at = row ? el.scrollLeft : el.scrollTop;
        const seen = row ? el.clientWidth : el.clientHeight;
        const all = row ? el.scrollWidth : el.scrollHeight;
        const before = at > 1;
        const after = at + seen < all - 1;
        setMore((m) => (m.before === before && m.after === after ? m : { before, after }));
    }, [row]);

    const count = ids.length;
    useLayoutEffect(() => {
        const el = list.current;
        // The rail and not the list: the list is what gives way when the arrows
        // at its ends appear, and measuring that would be measuring the answer.
        const box = el && el.parentElement;
        if (!box) return undefined;
        const measure = () => {
            const next = fitRail(count, (row ? box.clientWidth : box.clientHeight) - 12);
            setFit((f) => (f.size === next.size && f.overflow === next.overflow ? f : next));
            look();
        };
        measure();
        if (typeof ResizeObserver === 'undefined') return undefined;
        const ro = new ResizeObserver(measure);
        ro.observe(box);
        ro.observe(el);
        return () => ro.disconnect();
    }, [count, row, look]);

    // The icons change size after the measurement, so what is past the ends is a
    // question for the render that follows it.
    useLayoutEffect(look, [look, fit, count]);

    const onKeyDown = (e) => {
        if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
        const here = ids.indexOf(stop);
        const next = {
            [row ? 'ArrowRight' : 'ArrowDown']: here + 1,
            [row ? 'ArrowLeft' : 'ArrowUp']: here - 1,
            Home: 0,
            End: count - 1,
        }[e.key];
        if (next === undefined || next < 0 || next >= count) return;
        // Ours, and not the tuning shortcut the arrows may be bound to: that
        // listens on the window, which this keeps it from reaching.
        e.preventDefault();
        e.stopPropagation();
        const el = list.current.querySelector(`[data-panel="${ids[next]}"]`);
        if (el) el.focus();
    };

    const scroll = (dir) => {
        const el = list.current;
        const by = dir * (row ? el.clientWidth : el.clientHeight) * 0.7;
        el.scrollBy({ [row ? 'left' : 'top']: by, behavior: 'smooth' });
    };

    // A panel dragged here from an edge that is still a dock. That is the browser's own
    // drag, as between two docks, where an icon carried from another rail is not — see
    // useWidgetDrag. The line it draws and the place it lands are the same either way.
    // `{ id, edge }`, or `{}` over a rail with nothing on it; null when there is none.
    const [drop, setDrop] = useState(null);
    const clearDrop = useCallback(() => setDrop(null), []);
    useDragEndReset(drop !== null, clearDrop);
    const carrying = (e) => e.dataTransfer.types.includes('text/ubersdr-panel');
    const dropProps = {
        onDragOver: (e) => {
            if (!carrying(e)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            const at = nearestPanelGap(e.currentTarget, e.clientX, e.clientY, side, draggingPanel()) || {};
            setDrop((d) => (d && d.id === at.id && d.edge === at.edge ? d : at));
        },
        onDragLeave: (e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDrop(null); },
        onDrop: (e) => {
            if (!carrying(e)) return;
            e.preventDefault();
            // Where the line was, as in a dock.
            const at = drop;
            setDrop(null);
            const id = e.dataTransfer.getData('text/ubersdr-panel');
            if (!id) return;
            if (at && at.id) movePanelNear(id, side, at.id, at.edge);
            else movePanel(id, side, null);
        },
    };

    const Before = row ? Icon.ChevronLeft : Icon.ChevronUp;
    const After = row ? Icon.ChevronRight : Icon.Chevron;
    const end = (dir, Glyph, live) => (
        /* Not a tab stop: the arrow keys already walk the whole rail and bring
           each icon into view as they reach it. */
        <button
            type="button"
            className="widgetrail__more"
            tabIndex={-1}
            aria-hidden="true"
            disabled={!live}
            onClick={() => scroll(dir)}
        >
            <Glyph size={13} />
        </button>
    );

    return (
        <nav
            className={`widgetrail widgetrail--${side}${count ? '' : ' is-empty'}${drop ? ' is-dropping' : ''}`}
            {...dropProps}
            style={{ '--rail-btn': `${fit.size}px` }}
            /* Read by the hit test a dragged panel uses to find a dock — see
               dockBodyAt in lib/panelDrag.js. */
            data-dock={side}
            aria-label={`${side} panels`}
        >
            {fit.overflow && end(-1, Before, more.before)}
            <div
                className="widgetrail__list"
                ref={list}
                role="toolbar"
                aria-orientation={row ? 'horizontal' : 'vertical'}
                aria-label={`${side} panels`}
                onKeyDown={onKeyDown}
                onScroll={look}
                // A wheel turns up and down whichever way the rail runs.
                onWheel={row ? (e) => {
                    if (!e.deltaX && e.deltaY) e.currentTarget.scrollLeft += e.deltaY;
                } : undefined}
            >
                {ids.map((id) => (
                    <WidgetButton
                        key={id}
                        panel={PANEL_BY_ID[id]}
                        open={widgets.open.includes(id)}
                        peeked={peeked === id}
                        hover={hover}
                        focusable={id === stop}
                        onFocus={() => setFocused(id)}
                        dropEdge={drop && drop.id === id ? drop.edge : null}
                    />
                ))}
            </div>
            {fit.overflow && end(1, After, more.after)}
        </nav>
    );
}
