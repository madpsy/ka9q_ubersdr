// One accumulating store per spot feed, shared by the Spots panel and the
// marker bar.
//
// Same shape as the voice activity poll in lib/voiceActivity.js and for the
// same reasons: two consumers want the same data, the subscription is not free,
// and both of them come and go — the panel is unmounted while its section is
// collapsed or dragged between docks, and the markers sit behind a toggle. So
// the stream is acquired on the first subscriber and released with the last,
// and the accumulated list outlives any one component.
//
// This is also what stops a dock drag from emptying the panel: the spots live
// here, not in the panel's state.

import { dxcluster } from '../radio/dxcluster-connection.js';
import { MAX_SPOTS, NORMALISE, addSpot, isCwSpot, isRttySpot } from './spots.js';

// Stream names on the socket, per feed. CW and RTTY share one: the skimmer's
// stream carries both (and JTTY, which neither keeps).
const STREAM = { dx: 'dx_spots', digital: 'digital_spots', cw: 'cw_spots', rtty: 'cw_spots' };
// The event each stream's spots arrive on.
const EVENT = { dx_spots: 'dx_spot', digital_spots: 'digital_spot', cw_spots: 'cw_spot' };
// Spots a feed does not keep. The CW feed is CW and the RTTY feed RTTY: not
// in each other's lists, graphs or markers, which all read from here.
const KEEP = { cw: isCwSpot, rtty: isRttySpot };

// The feeds each stream fills.
const KINDS = {};
for (const [kind, stream] of Object.entries(STREAM)) (KINDS[stream] = KINDS[stream] || []).push(kind);

const feeds = {};
// Per stream: the feeds of it that have subscribers, and the listener and
// server subscription held while there are any.
const streams = {};

function feed(kind) {
    if (!feeds[kind]) {
        feeds[kind] = { subscribers: new Set(), spots: [] };
    }
    return feeds[kind];
}

function emit(f) {
    for (const fn of f.subscribers) {
        try { fn(f.spots); } catch (err) { console.error('spot subscriber threw', err); }
    }
}

// One listener per stream, filling every feed of it — those nobody is
// subscribed to as well. The server replays its buffer only on the stream's
// first subscribe, so an RTTY view opened while the CW tab already holds the
// stream would otherwise start empty: filled all along, it starts with
// everything heard since the stream was taken.
function onSpot(stream, raw) {
    for (const kind of KINDS[stream]) {
        const keep = KEEP[kind];
        if (keep && !keep(raw)) continue;
        const f = feed(kind);
        const next = addSpot(f.spots, NORMALISE[kind](raw), MAX_SPOTS[kind]);
        // addSpot returns the same list when the spot is already held —
        // every subscribe replays the server's buffer, so this is the
        // common case on reconnect and must not re-render everyone.
        if (next === f.spots) continue;
        f.spots = next;
        emit(f);
    }
}

function takeStream(stream) {
    const st = streams[stream] || (streams[stream] = { users: 0, off: null, release: null });
    st.users += 1;
    if (st.users > 1) return;
    st.off = dxcluster.on(EVENT[stream], (raw) => onSpot(stream, raw));
    // Acquiring is what makes the server send anything; it also replays the
    // buffer, which is how a fresh subscriber gets history.
    st.release = dxcluster.acquire(stream);
}

function dropStream(stream) {
    const st = streams[stream];
    if (!st || st.users === 0) return;
    st.users -= 1;
    if (st.users > 0) return;
    if (st.off) { st.off(); st.off = null; }
    if (st.release) { st.release(); st.release = null; }
}

// Subscribes to a feed. `fn` is called with the whole list on every new spot,
// and immediately with what is already held so a panel opening mid-stream
// renders at once rather than waiting for the next spot — which on a quiet band
// could be minutes.
export function subscribeSpots(kind, fn) {
    const f = feed(kind);
    f.subscribers.add(fn);
    if (f.subscribers.size === 1) takeStream(STREAM[kind]);

    try { fn(f.spots); } catch (err) { console.error('spot subscriber threw', err); }

    return () => {
        if (!f.subscribers.delete(fn)) return;
        if (f.subscribers.size > 0) return;
        // The list is deliberately kept. Re-subscribing replays the server's
        // buffer anyway, but holding what we have means reopening the panel
        // shows the spots immediately instead of blank until the replay lands.
        dropStream(STREAM[kind]);
    };
}

export function spotsFor(kind) {
    return feed(kind).spots;
}

export function clearSpots(kind) {
    const f = feed(kind);
    f.spots = [];
    emit(f);
}

// Test seam.
export function _resetSpotStore() {
    for (const stream of Object.keys(streams)) {
        const st = streams[stream];
        if (st.off) st.off();
        if (st.release) st.release();
        delete streams[stream];
    }
    for (const kind of Object.keys(feeds)) delete feeds[kind];
}
