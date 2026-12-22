// Which widget the pointer is holding open, and the timing of it.
//
// A widget is open for one of two reasons: it was clicked, which is stored in
// the layout, or the pointer is resting on it, which is this and is forgotten.
//
// A store rather than state in a component, for two reasons. The icon and the
// widget it opens are in different branches of the tree with the spectrum
// between them, and state held above both would re-render the spectrum each time
// the pointer crossed an icon. And the timing is where a thing like this is
// either pleasant or maddening, so it is worth being able to test without a
// browser — see test/widgetpeek.test.js.

import { useEffect, useState } from '../react.js';

// Long enough that crossing the rail on the way somewhere else does nothing;
// short enough that stopping on an icon feels like a hover rather than a wait.
// The same figures as a collapsed dock's peek (components/Dock.jsx).
export const PEEK_OPEN_MS = 260;
export const PEEK_CLOSE_MS = 320;
// From one icon to the next with a widget already open. Browsing along the rail
// should keep up with the hand — but not be instant, because the way from an
// icon into its widget can clip the corner of the icon beside it.
export const PEEK_SWITCH_MS = 110;
// The widget opened a little way off, its own place by the icon being taken. The
// pointer has to be given time to see where it went before setting out for it.
export const PEEK_FAR_MS = 650;
// The pointer left the window rather than the widget. A rail is at the very edge
// of the screen, so overshooting it is ordinary, and so is a <select>'s list
// opening in a window of its own.
export const PEEK_AWAY_MS = 1200;

export function createPeek({ set = setTimeout, clear = clearTimeout } = {}) {
    let id = null;
    let timer = null;
    // Clicked shut with the pointer still on it. Without this the hover would
    // open it again under the click that closed it.
    let muted = null;
    let busy = () => false;
    let closeMs = PEEK_CLOSE_MS;
    const listeners = new Set();

    const cancel = () => { if (timer != null) clear(timer); timer = null; };
    const after = (ms, fn) => {
        cancel();
        timer = set(() => { timer = null; fn(); }, ms);
    };
    const change = (next) => {
        if (next === id) return;
        id = next;
        for (const fn of listeners) fn(id);
    };
    // Closing asks first, and goes on asking: somebody typing in a widget, or
    // dragging a slider past its edge, has not finished with it.
    const closeAfter = (ms) => after(ms, () => {
        if (busy()) closeAfter(closeMs);
        else change(null);
    });

    return {
        get: () => id,
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        /** What "not finished with it" means — see WidgetLayer. */
        setBusy(fn) { busy = fn || (() => false); },
        /** It opened away from its icon, so there is a way to go to reach it. */
        setFar(far) { closeMs = far ? PEEK_FAR_MS : PEEK_CLOSE_MS; },

        /** The pointer has come to rest on an icon. */
        enter(next) {
            if (next === muted) return;
            muted = null;
            cancel();
            if (next === id) return;
            after(id == null ? PEEK_OPEN_MS : PEEK_SWITCH_MS, () => {
                if (id != null && busy()) return;
                change(next);
            });
        },
        /** The pointer is in the widget itself. */
        hold() { cancel(); },
        /** It has left the icon or the widget. `away`: left the window too. */
        leave(away = false) {
            muted = null;
            cancel();
            if (id != null) closeAfter(away ? PEEK_AWAY_MS : closeMs);
        },
        /**
         * It is somewhere else altogether, and may have got there without
         * leaving: a menu or a dialog closing under the pointer sends nothing.
         * Said on every move, so one already on its way shut is left to finish.
         */
        stray() { if (id != null && timer == null) closeAfter(closeMs); },
        /** On its way to the widget: closing, but not while it keeps coming. */
        coming() { if (id != null) closeAfter(closeMs); },
        /** Open at once: a widget that was just let go of with the pointer in it. */
        show(next) { cancel(); muted = null; change(next); },
        /** Shut at once. `mute`: and do not reopen until the pointer has left. */
        drop(mute = null) { cancel(); muted = mute; change(null); },
    };
}

export const widgetPeek = createPeek();

export function usePeek() {
    const [id, setId] = useState(widgetPeek.get);
    useEffect(() => {
        setId(widgetPeek.get());
        return widgetPeek.subscribe(setId);
    }, []);
    return id;
}
