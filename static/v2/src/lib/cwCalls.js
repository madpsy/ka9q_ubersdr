// The CW "Calls" setting — CQ, or CQ and DE — shared by the Spots panel's CW
// tab and the CW markers on the spectrum.
//
// One setting rather than one each: a marker for a station the list is hiding,
// or a listed station with no marker, would look like one of them was broken.
// It lives here, not in the panel's state, because the markers are drawn while
// the panel is collapsed or closed (which unmounts it), and it is kept in
// localStorage so a reload does not quietly put DE spots back to hidden.

import { CW_CALLS, DEFAULT_FILTERS } from './spots.js';

const KEY = 'ubersdr.v2.cwCalls';
const VALID = new Set(CW_CALLS.map((c) => c.value));

const listeners = new Set();
let current = null;   // read lazily: tests and SSR have no localStorage at import

function load() {
    try {
        const v = localStorage.getItem(KEY);
        if (VALID.has(v)) return v;
    } catch (e) { /* storage blocked: the default */ }
    return DEFAULT_FILTERS.cwCalls;
}

/** 'cq' or 'cq_de'. */
export function getCwCalls() {
    if (current == null) current = load();
    return current;
}

export function setCwCalls(value) {
    if (!VALID.has(value) || value === getCwCalls()) return;
    current = value;
    try { localStorage.setItem(KEY, value); } catch (e) { /* not kept, still applied */ }
    for (const fn of listeners) {
        try { fn(value); } catch (err) { console.error('cwCalls subscriber threw', err); }
    }
}

/** Calls `fn` on every change. Returns the unsubscribe. */
export function subscribeCwCalls(fn) {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
}

// Test seam.
export function _resetCwCalls() {
    current = null;
    listeners.clear();
}
