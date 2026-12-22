// One panel, opened from its icon on a rail: a small window over the spectrum
// that belongs to an edge rather than being anywhere.
//
// The panel body is unchanged — same component as in a dock, a floating window
// or a phone's sheet. Its chrome is a floating window's, because that is what it
// looks like and what its title bar does: take hold of it and it moves.

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from '../react.js';
import { DOCKS, UNHIDEABLE, useLayout } from '../layout/LayoutContext.jsx';
import { useWidgetDrag } from '../lib/useWidgetDrag.js';
import { widgetPeek } from '../lib/widgetPeek.js';
import { useHeaderFits } from '../lib/useHeaderFits.js';
import { WIDGET_MIN } from '../lib/widgets.js';
import useWakeProps from '../radio/useWake.js';
import PanelZoom, { usePanelScale } from './PanelZoom.jsx';
import { Icon, Menu, MenuItem } from './ui.jsx';

// The zoom pair's cost to the title bar — see FloatingPanel, whose bar this is.
const ZOOM_W = 50;

const EDGE_LABEL = { left: 'left edge', right: 'right edge', bottom: 'bottom edge' };

// As fine as a docked panel's grip — see Section.
const SNAP = 8;
const snap = (v) => Math.round(v / SNAP) * SNAP;

/**
 * @param rect    where it goes, or null while it is being measured.
 * @param size    { w, h, maxH } from widgetSize.
 * @param room    { w, h } it has to stay inside.
 * @param pinned  opened with a click, rather than by the pointer resting on it.
 * @param raised  in front of the floating windows: the last one asked for.
 * @param layer   its place among those that are not: see WidgetLayer.
 * @param pointed the pointer is on its icon.
 * @param onOver  told of every movement in it, or in anything it opened.
 * @param prev,next  the panels either side of it on the rail.
 */
export default function WidgetCard({
    panel, side, rect, size, room, pinned, raised, layer, pointed, resizing, hover, prev, next, onHeight, onResizing, onRaise, onOver,
}) {
    const {
        sections, movePanel, setFloat, setSectionHidden, swapPanels, toggleSectionMinimal,
        setWidgetOpen, setWidgetSize, settleWidget,
    } = useLayout();
    const { id } = panel;
    const minimal = !!panel.minimal && !!sections[id]?.minimal;
    // The body only, as everywhere else a panel is drawn. See radio/useWake.js.
    const wake = useWakeProps();
    const zoom = usePanelScale(id);
    const el = useRef(null);
    const head = useRef(null);
    const roomToZoom = useHeaderFits(head, '.floatwin__title', ZOOM_W);
    const { handlers } = useWidgetDrag(panel, {
        body: useCallback(() => el.current, []),
        touch: true,
    });

    // How tall it came out, which is what decides where it goes. Before the first
    // paint, so it is never seen in the wrong place, and again whenever the
    // content changes: most panels are still fetching when they open.
    useLayoutEffect(() => {
        const box = el.current;
        const tell = () => onHeight(id, box.offsetHeight);
        tell();
        if (typeof ResizeObserver === 'undefined') return undefined;
        const ro = new ResizeObserver(tell);
        ro.observe(box);
        return () => ro.disconnect();
    }, [id, onHeight]);

    // Slides when something else needs its place — but only once it has had one.
    // The first placement is where it *is*, not somewhere it has moved to.
    const [settled, setSettled] = useState(false);
    const isPlaced = !!rect;
    useEffect(() => {
        if (!isPlaced) return undefined;
        const f = requestAnimationFrame(() => setSettled(true));
        return () => cancelAnimationFrame(f);
    }, [isPlaced]);

    // ---- resizing -------------------------------------------------------
    //
    // From the corner furthest from the edge it belongs to, which is the only one
    // that can move: the others are against the rail, or level with the icon.
    const grip = useRef(null);
    const onGripDown = (e) => {
        if (e.button !== 0 || !rect) return;
        e.preventDefault();
        e.stopPropagation();
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        grip.current = {
            x: e.clientX, y: e.clientY, w: rect.w, h: rect.h, tall: size.h != null,
            // Up to the far wall and no further. Past it the widget would have to
            // slide to make room, away from the hand that is dragging it.
            maxW: side === 'right' ? rect.x + rect.w : room.w - rect.x,
            maxH: side === 'bottom' ? rect.y + rect.h : room.h - rect.y,
        };
        onResizing(id);
    };
    const onGripMove = (e) => {
        const g = grip.current;
        if (!g) return;
        const dx = (side === 'right' ? -1 : 1) * (e.clientX - g.x);
        const dy = (side === 'bottom' ? -1 : 1) * (e.clientY - g.y);
        // A drag straight out sets the width and leaves the height to the
        // content, which is what most of these want.
        if (Math.abs(dy) >= SNAP) g.tall = true;
        const w = Math.max(WIDGET_MIN.w, Math.min(g.maxW, snap(g.w + dx)));
        const h = Math.max(WIDGET_MIN.h, Math.min(g.maxH, snap(g.h + dy)));
        setWidgetSize(id, g.tall ? { w, h } : { w });
    };
    const onGripUp = (e) => {
        if (!grip.current) return;
        grip.current = null;
        try { e.currentTarget.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        onResizing(null);
        settleWidget(id);
    };

    const pin = () => {
        setWidgetOpen(id, !pinned);
        // Let go of with the pointer on it: still open, but only for as long as
        // that is where the pointer stays. Without a pointer that can rest
        // there is no such state, and letting go is closing.
        if (pinned && hover) widgetPeek.show(id); else widgetPeek.drop();
    };
    const close = () => { setWidgetOpen(id, false); widgetPeek.drop(); };

    const float = () => {
        movePanel(id, 'float', null);
        // Where it already is, at the size it already is. The floating layer
        // fills the centre and this room is inset in it by a fixed margin, so
        // the two origins are read rather than assumed to be the same.
        const box = el.current.getBoundingClientRect();
        const layer = el.current.closest('.shell__center').getBoundingClientRect();
        setFloat(id, {
            x: box.left - layer.left, y: box.top - layer.top, w: box.width, h: box.height,
        });
    };

    const place = rect
        ? {
            // From its own edge outwards, so a widget still filling grows away
            // from the rail without waiting to be placed again.
            ...(side === 'right' ? { right: room.w - rect.x - rect.w } : { left: rect.x }),
            ...(side === 'bottom' ? { bottom: room.h - rect.y - rect.h } : { top: rect.y }),
        }
        : { left: 0, top: 0, visibility: 'hidden' };

    const row = side === 'bottom';

    return (
        <section
            id={`widget-${id}`}
            ref={el}
            className={[
                'widget', `widget--${side}`,
                pinned ? 'is-pinned' : 'is-peeked',
                raised ? 'is-raised' : '',
                pointed ? 'is-pointed' : '',
                settled && !resizing ? 'is-settled' : '',
            ].filter(Boolean).join(' ')}
            style={{
                ...place,
                '--widget-z': layer,
                width: size.w,
                ...(size.h != null ? { height: size.h } : null),
                maxHeight: size.maxH,
                ...zoom.style,
            }}
            data-widget={id}
            role="region"
            aria-label={panel.title}
            onPointerEnter={() => { if (!pinned) widgetPeek.hold(); }}
            onPointerLeave={(e) => { if (!pinned) widgetPeek.leave(!e.relatedTarget); }}
            // React hands this over from anything the panel has drawn elsewhere on
            // the page too, a menu or a dialog, which is how those count as it.
            onPointerMove={onOver}
            onPointerDown={() => onRaise(id)}
        >
            <header className="floatwin__head widget__head" ref={head} {...handlers}>
                <span className="floatwin__icon">{panel.icon}</span>
                <span className="floatwin__title">{panel.title}</span>
                <Menu trigger={<span className="floatwin__btn floatwin__ctl" title="Panel options"><Icon.Drag size={14} /></span>}>
                    {prev && (
                        <MenuItem onClick={() => swapPanels(id, prev)}>Move icon {row ? 'left' : 'up'}</MenuItem>
                    )}
                    {next && (
                        <MenuItem onClick={() => swapPanels(id, next)}>Move icon {row ? 'right' : 'down'}</MenuItem>
                    )}
                    {DOCKS.filter((d) => d !== side).map((d) => (
                        <MenuItem key={d} onClick={() => movePanel(id, d, null)}>
                            Move to {EDGE_LABEL[d]}
                        </MenuItem>
                    ))}
                    <MenuItem onClick={float}>Float</MenuItem>
                    {/* Not for the Layout panel, which brings the others back —
                        see UNHIDEABLE. */}
                    {id !== UNHIDEABLE && (
                        <MenuItem onClick={() => { widgetPeek.drop(); setSectionHidden(id, true); }}>Hide panel</MenuItem>
                    )}
                </Menu>
                {roomToZoom && (
                    <PanelZoom panelId={id} className="floatwin__btn floatwin__ctl" />
                )}
                {panel.minimal && (
                    <button
                        type="button"
                        className="floatwin__btn floatwin__ctl"
                        title={minimal ? 'Show the full panel' : 'Show the minimal view'}
                        aria-pressed={minimal}
                        onClick={() => toggleSectionMinimal(id)}
                    >
                        {minimal ? <Icon.Expand size={13} /> : <Icon.Collapse size={13} />}
                    </button>
                )}
                {/* What clicking the icon does, from here: the hand is already on
                    the widget, and it is the state worth being able to see. */}
                <button
                    type="button"
                    className="floatwin__btn floatwin__ctl section__pin"
                    title={pinned ? 'Close when the pointer leaves' : 'Keep open'}
                    aria-pressed={pinned}
                    onClick={pin}
                >
                    <Icon.Pin size={13} />
                </button>
                <button
                    type="button"
                    className="floatwin__btn floatwin__ctl"
                    title="Close"
                    onClick={close}
                >
                    <Icon.Close size={14} />
                </button>
            </header>

            {/* A floating window's body, by its class as well as in kind: the
                panels that lay themselves out differently in a box of fixed
                height name it. See .floatwin__body in styles.css. */}
            <div className="floatwin__body widget__body" {...wake}>
                <panel.Component minimal={minimal} />
            </div>

            <span
                className="widget__grip"
                title="Drag to resize — double-click for automatic size"
                onPointerDown={onGripDown}
                onPointerMove={onGripMove}
                onPointerUp={onGripUp}
                onPointerCancel={onGripUp}
                onDoubleClick={() => setWidgetSize(id, null)}
            />
        </section>
    );
}
