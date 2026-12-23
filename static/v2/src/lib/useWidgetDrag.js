// Carrying a widget: by its icon along the rail or to another edge, or by its
// title bar out onto the spectrum.
//
// A pointer gesture and not the browser's drag and drop, which is what a docked
// panel's header uses. A native drag needs a drag image, will not start from a
// button in every browser and does not exist for a finger; and an opened widget
// is already a window over the spectrum, so the thing to do with a hand on its
// title bar is move it. Where it may land, and the line that says so, are the
// docks' own — see lib/panelDrag.js.
//
// Let go over a rail, or a dock on an edge that is still panels, and it takes the
// place shown by the line. Let go over the spectrum and it becomes a floating window there. Escape puts it back.

import { useCallback, useEffect, useRef } from '../react.js';
import { useLayout } from '../layout/LayoutContext.jsx';
import { dockBodyAt, nearestPanelGap } from './panelDrag.js';
import { widgetPeek } from './widgetPeek.js';

// Before this it is a click with a shake in it.
const SLOP = 6;

// Where the pointer sits on a window dropped from an icon: on its title bar, a
// little in from the left. The same figures as a panel dropped on the centre
// from a dock (App.jsx).
const GRAB = { x: 60, y: 12 };

const centreAt = (x, y) => {
    for (const el of document.elementsFromPoint(x, y)) {
        const c = el.closest && el.closest('.shell__center');
        if (c) return c;
    }
    return null;
};

/**
 * @param panel  the panel being carried.
 * @param body   () => the widget's element, when it is the widget itself that
 *               moves with the pointer. Without it a label does — an icon has
 *               nothing else to show.
 * @param touch  whether a finger may start it. Not from an icon: the rail
 *               scrolls under a finger, and the widget's own title bar and menu
 *               do the same job.
 */
export function useWidgetDrag(panel, { body, touch = false } = {}) {
    const { movePanel, movePanelNear, setFloat } = useLayout();
    const drag = useRef(null);
    // Set by a drag, read by the click the same press leaves behind.
    const moved = useRef(false);

    const unmark = (d) => {
        if (d.gap) d.gap.classList.remove('is-drop-before', 'is-drop-after');
        if (d.over) d.over.classList.remove('is-dropping');
        d.gap = null;
        d.over = null;
    };

    const finish = useCallback(() => {
        const d = drag.current;
        drag.current = null;
        if (!d) return;
        unmark(d);
        window.removeEventListener('keydown', d.onKey, true);
        if (d.ghost) d.ghost.remove();
        if (d.card) {
            d.card.classList.remove('is-carried');
            d.card.style.translate = '';
        }
        document.documentElement.classList.remove('is-carrying-widget');
        try { d.el.releasePointerCapture(d.pointer); } catch (e) { /* ignore */ }
    }, []);

    // The widget can go while it is being carried — its panel hidden from
    // somewhere else, the layout reset — and must not leave its label behind.
    useEffect(() => finish, [finish]);

    const begin = (d) => {
        d.active = true;
        moved.current = true;
        document.documentElement.classList.add('is-carrying-widget');
        window.addEventListener('keydown', d.onKey, true);
        d.card = body ? body() : null;
        if (d.card) {
            d.rect = d.card.getBoundingClientRect();
            d.card.classList.add('is-carried');
            return;
        }
        // Resting on the icon had probably opened its panel, which is now in front
        // of the place it is being carried to.
        widgetPeek.drop();
        const ghost = document.createElement('div');
        ghost.className = 'widgetghost';
        const svg = d.el.querySelector('svg');
        if (svg) ghost.appendChild(svg.cloneNode(true));
        ghost.appendChild(document.createTextNode(panel.title));
        document.body.appendChild(ghost);
        d.ghost = ghost;
    };

    const onPointerDown = (e) => {
        moved.current = false;
        if (e.button !== 0 || (e.pointerType !== 'mouse' && !touch)) return;
        // A press on one of the title bar's own controls, or in a menu opened
        // from it — which React bubbles here from its portal. The same two tests
        // as a floating window's title bar; see lib/useFloatDrag.js.
        if (e.target.closest && e.target.closest('.floatwin__ctl, .menu')) return;
        if (!e.currentTarget.contains(e.target)) return;
        finish();
        // From the press and not from the first few pixels: an icon is 30px
        // across and a flick clears it between one event and the next, after
        // which nothing here would hear of the pointer again.
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        drag.current = {
            el: e.currentTarget,
            pointer: e.pointerId,
            x: e.clientX,
            y: e.clientY,
            active: false,
            onKey: (k) => {
                if (k.key !== 'Escape') return;
                k.stopPropagation();
                finish();
            },
        };
    };

    const onPointerMove = (e) => {
        const d = drag.current;
        if (!d || e.pointerId !== d.pointer) return;
        const dx = e.clientX - d.x;
        const dy = e.clientY - d.y;
        if (!d.active) {
            if (Math.hypot(dx, dy) < SLOP) return;
            begin(d);
        }
        if (d.card) d.card.style.translate = `${dx}px ${dy}px`;
        else d.ghost.style.translate = `${e.clientX + 12}px ${e.clientY + 10}px`;

        unmark(d);
        const rail = dockBodyAt(e.clientX, e.clientY, { shut: true });
        if (rail) {
            d.over = rail.el;
            d.side = rail.side;
            const at = nearestPanelGap(rail.el, e.clientX, e.clientY, rail.side, panel.id);
            d.at = at;
            d.gap = at ? rail.el.querySelector(`[data-panel="${at.id}"]`) : null;
            if (d.gap) d.gap.classList.add(`is-drop-${at.edge}`);
        } else {
            d.side = null;
            d.over = centreAt(e.clientX, e.clientY);
        }
        if (d.over) d.over.classList.add('is-dropping');
    };

    const onPointerUp = (e) => {
        const d = drag.current;
        if (!d) return;
        const { active, rect, side, at } = d;
        finish();
        if (!active) return;
        if (side) {
            // Where the line was, and not where it would be drawn now: a panel in a
            // dock can change height, and move the rest, under a pointer that has not.
            if (at) movePanelNear(panel.id, side, at.id, at.edge);
            else movePanel(panel.id, side, null);
            return;
        }
        const centre = centreAt(e.clientX, e.clientY);
        if (!centre) return;
        const c = centre.getBoundingClientRect();
        movePanel(panel.id, 'float', null);
        setFloat(panel.id, rect
            // Where it was let go of and the size it was, so what lands is what
            // was being carried.
            ? {
                x: Math.max(0, rect.left - c.left + (e.clientX - d.x)),
                y: Math.max(0, rect.top - c.top + (e.clientY - d.y)),
                w: rect.width,
                h: rect.height,
            }
            : {
                x: Math.max(0, e.clientX - c.left - GRAB.x),
                y: Math.max(0, e.clientY - c.top - GRAB.y),
                ...(panel.widget && panel.widget.w ? { w: panel.widget.w } : null),
                ...(panel.widget && panel.widget.h ? { h: panel.widget.h } : null),
            });
    };

    return {
        handlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: finish },
        /** True once for the click that ends a drag, which is not a press. */
        wasDrag: () => {
            const was = moved.current;
            moved.current = false;
            return was;
        },
    };
}
