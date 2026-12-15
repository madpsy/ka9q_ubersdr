// The skimmer graphs — v1's extensions/cw-spots/graph.html, driven from v2:
// the CW graph, and the same page as the RTTY graph (graph.html?mode=rtty),
// each its own window with its own feed, opened from the Spots panel's CW and
// RTTY tabs. Everything below is said of the CW graph; the RTTY graph is the
// same but for the decoder, which it does not have (it never asks for audio).
//
// The page is a spot-density chart with its own filters, a map and a morse
// decoder. It has no data source of its own: everything arrives by postMessage
// from whoever opened it, and every action it offers is posted back. So the
// contract below *is* the feature, and it is v1's exactly (cw-spots/main.js
// openGraphWindow / setupGraphWindowMessageListener, graph.js handleMessage):
//
//   out   cw_spots_initial   the whole list, plus the band filter, the dial,
//                            whether lookups are available, the session id and
//                            the tab's lookup scope (for the page's lookup popup)
//         cw_spot            one new spot
//         band_filter_sync   our band filter changed
//         frequency_changed  the dial moved
//         cw_spots_clear     the list was emptied on our side
//
//   in    request_initial_spots   sent once when the page loads
//         tune_to_spot            hovering, or auto-tune
//         tune_to_spot_click      clicking: tune *and* look the callsign up
//         clear_spots_from_graph  empty the list on our side too
//
// and for the page's CW decoder (compat/cwGraphDecoder/), which decodes in the
// page with the CW neural network and needs the receiver's audio:
//
//   in    cw_audio_start          start sending the audio
//         cw_audio_stop           stop sending it
//         lookup_callsign         look up a call clicked in the copy
//   out   cw_audio                { rate, samples }: mono Float32, -1..1,
//                                 about a tenth of a second at a time
//         lookup_result           { callsign, taken }: whether a lookup
//                                 panel here showed it (else the page opens one)
//
// The audio is AudioPlayer.onAudio's: the stream as the server sends it, so
// after any server-side DSP and before everything done here (the client noise
// blanker and NR, the filters, volume, mute).
//
// The page is given the *raw* server spots, not our normalised ones: it reads
// `dx_call`, `distance_km` and the rest by their server names, and hands the
// same objects back when you click one.
//
// The spot feed is held here rather than in the panel, so the graph keeps
// filling while the Spots panel is collapsed — a collapsed panel is unmounted,
// and a chart that silently stops updating is worse than one that never opened.

import { NORMALISE, spotKey, tuneForSpot } from '../lib/spots.js';
import { lookupScope } from './legacyBridge.js';

// v1's geometry (cw-spots/main.js openGraphWindow).
const W = 1000;
const H = 750;

// Samples sent at a time: about a tenth of a second at the usual rates. The
// decoder reads every two seconds, so more often would only be more messages.
const AUDIO_BLOCK_SEC = 0.1;

// The player can be replaced (the receiver restarted), and the panel that
// supplies it unmounted: the tap is checked against the current one this often.
const AUDIO_RECHECK_MS = 1000;

/**
 * One graph window: `kind` is the spot feed it shows (lib/spotStore.js), `url`
 * the page and `name` the window's, so a second open focuses the first.
 */
function spotGraph({ kind, url, name }) {
    let win = null;
    let release = null;      // the spot subscription, held while the window is open
    let latest = [];         // what the store holds, from that subscription
    let sent = null;         // keys already forwarded; null until the page asks
    let ctx = null;          // supplied by the panel; see setContext
    let audio = null;        // the decoder's audio feed while the page wants it

    function current() {
        return win && !win.closed ? win : null;
    }

    function post(type, extra) {
        const w = current();
        if (!w) return false;
        try {
            w.postMessage({ type, ...extra }, window.location.origin);
            return true;
        } catch (e) {
            return false;   // closed between the check and the send
        }
    }

    // The list comes from this graph's own subscription, not from the panel:
    // the panel only holds the tab you are looking at, so opening the graph and
    // then switching to DX would leave a reload with nothing to draw.
    function sendInitial() {
        if (!ctx) return;
        sent = new Set(latest.map(spotKey));
        post('cw_spots_initial', {
            data: latest.map((s) => s.raw),
            bandFilter: ctx.band(),
            currentFrequency: ctx.frequency(),
            lookupServiceAvailable: ctx.lookups(),
            uuid: ctx.uuid(),
            // The page opens the lookup page itself; this is what makes that page
            // follow this tab's lookups (legacyBridge.js sendToLookupPages).
            lookupScope: lookupScope(),
        });
    }

    // Every spot the store now holds that we have not already sent, oldest
    // first — the page appends, so order matters. The store hands over the
    // whole list on each change, and re-subscribing replays the server's
    // buffer, so "what is new" has to be worked out rather than assumed.
    function sendNew(spots) {
        const fresh = [];
        for (const s of spots) {
            const key = spotKey(s);
            if (sent.has(key)) continue;
            sent.add(key);
            fresh.push(s);
        }
        for (let i = fresh.length - 1; i >= 0; i--) post('cw_spot', { data: fresh[i].raw });
    }

    // ── the decoder's audio ─────────────────────────────────────────────────

    function startAudio() {
        if (audio) return;
        audio = { player: null, untap: null, rate: 0, buf: null, n: 0, timer: null };
        retapAudio();
        audio.timer = setInterval(retapAudio, AUDIO_RECHECK_MS);
    }

    function retapAudio() {
        if (!audio) return;
        const player = ctx && ctx.player ? ctx.player() : null;
        if (player === audio.player) return;
        if (audio.untap) audio.untap();
        audio.untap = null;
        audio.player = player;
        audio.n = 0;
        if (player && typeof player.onAudio === 'function') {
            audio.untap = player.onAudio((planes, frames, sampleRate) => pushAudio(planes, frames, sampleRate));
        }
    }

    // Mono (the channels averaged; in IQ that is a sum of I and Q, which
    // carries no CW worth reading, but IQ is not a CW mode) and batched.
    function pushAudio(planes, frames, rate) {
        if (!audio || !planes || !planes.length || !(frames > 0) || !(rate > 0)) return;
        if (!current()) { stopAudio(); return; }
        const size = Math.max(256, Math.round(rate * AUDIO_BLOCK_SEC));
        if (rate !== audio.rate || !audio.buf || audio.buf.length !== size) {
            flushAudio();
            audio.rate = rate;
            audio.buf = new Float32Array(size);
            audio.n = 0;
        }
        const ch = planes.length;
        for (let i = 0; i < frames; i++) {
            let v = planes[0][i];
            for (let c = 1; c < ch; c++) v += planes[c][i];
            audio.buf[audio.n++] = ch > 1 ? v / ch : v;
            if (audio.n === audio.buf.length) flushAudio();
        }
    }

    function flushAudio() {
        if (!audio || !audio.buf || !audio.n) return;
        const samples = audio.buf.slice(0, audio.n);
        audio.n = 0;
        const w = current();
        if (!w) return;
        try {
            w.postMessage({ type: 'cw_audio', rate: audio.rate, samples }, window.location.origin, [samples.buffer]);
        } catch (e) { /* closed between the check and the send */ }
    }

    function stopAudio() {
        if (!audio) return;
        if (audio.untap) audio.untap();
        clearInterval(audio.timer);
        audio = null;
    }

    function stop() {
        stopAudio();
        if (release) release();
        release = null;
        win = null;
        latest = [];
        sent = null;
        window.removeEventListener('message', onMessage);
    }

    function onMessage(event) {
        // Same origin only, from this graph's window (the CW and RTTY graphs
        // can both be open, and each answers its own), and only while we have
        // a window to be talking to.
        if (event.origin !== window.location.origin) return;
        const msg = event.data;
        if (!msg || typeof msg !== 'object' || !ctx) return;
        const w = current();
        if (!w) { stop(); return; }
        if (event.source && event.source !== w) return;

        switch (msg.type) {
            case 'request_initial_spots':
                sendInitial();
                break;
            case 'tune_to_spot':
                if (msg.spot) tune(msg.spot, false);
                break;
            case 'tune_to_spot_click':
                if (msg.spot) tune(msg.spot, true);
                break;
            case 'clear_spots_from_graph':
                ctx.clear();
                break;
            case 'cw_audio_start':
                startAudio();
                break;
            case 'cw_audio_stop':
                stopAudio();
                break;
            case 'lookup_callsign':
                if (typeof msg.callsign === 'string' && msg.callsign) {
                    post('lookup_result', { callsign: msg.callsign, taken: !!ctx.lookup(msg.callsign) });
                }
                break;
            default:
                // Anything else the page grows later: nothing here has to act on it.
                break;
        }
    }

    // The page hands back the raw spot it was given, so it is normalised again
    // to work out where to tune: CWL below 10 MHz and CWU above, as everywhere
    // else; an RTTY spot's mark onto the FSK decoder's tone (tuneForSpot).
    function tune(raw, withLookup) {
        const spot = NORMALISE[kind](raw);
        if (!spot.frequency) return;
        ctx.tune(tuneForSpot(spot));
        if (withLookup && spot.callsign) ctx.lookup(spot.callsign);
    }

    return {
        window: current,

        /** Tells the graph our band filter changed. No-op when it is not open. */
        band(b) { post('band_filter_sync', { data: b }); },

        /** Tells the graph the dial moved. Its auto-lookup follows this. */
        frequency(hz) { post('frequency_changed', { frequency: hz }); },

        /** Tells the graph our list was emptied. */
        cleared() { post('cw_spots_clear', {}); },

        /**
         * The live view of our side, refreshed by the panel on every render.
         *
         * Held here rather than captured in a closure so the graph keeps
         * working when the panel is unmounted: `actions` outlives the
         * component, and a stale band filter or dial reading only affects what
         * the chart highlights.
         */
        setContext(next) { ctx = next; },

        /**
         * Opens the graph, or focuses the one already open.
         *
         * `subscribe` is lib/spotStore.js's subscription, passed in so this
         * file does not reach into the store directly — and so the feed is
         * visibly tied to the window's lifetime: taken when it opens, released
         * when it has gone.
         */
        open(subscribe) {
            const open = current();
            if (open) {
                try { open.focus(); } catch (e) { /* closed between check and focus */ }
                return open;
            }

            const left = Math.round((screen.width - W) / 2);
            const top = Math.round((screen.height - H) / 2);
            win = window.open(url, name, `width=${W},height=${H},left=${left},top=${top},resizable=yes,scrollbars=no`);
            if (!win) return null;   // blocked

            sent = null;
            window.addEventListener('message', onMessage);
            if (release) release();
            release = subscribe((spots) => {
                latest = spots || [];
                if (!current()) { stop(); return; }
                // Nothing to append to until the page has asked for its
                // initial load — `request_initial_spots` sends everything held
                // in one go.
                if (sent) sendNew(latest);
            });

            return win;
        },
    };
}

const cw = spotGraph({ kind: 'cw', url: '/extensions/cw-spots/graph.html', name: 'CWSpots Graph' });
const rtty = spotGraph({ kind: 'rtty', url: '/extensions/cw-spots/graph.html?mode=rtty', name: 'RTTYSpots Graph' });

/** The graph for a Spots panel tab ('cw' or 'rtty'), or null for the others. */
export function spotGraphFor(tab) {
    return tab === 'cw' ? cw : tab === 'rtty' ? rtty : null;
}

export const cwGraphWindow = cw.window;
export const cwGraphBand = cw.band;
export const cwGraphFrequency = cw.frequency;
export const cwGraphCleared = cw.cleared;
export const setCwGraphContext = cw.setContext;
export const openCwGraph = cw.open;

export const rttyGraphWindow = rtty.window;
export const rttyGraphBand = rtty.band;
export const rttyGraphFrequency = rtty.frequency;
export const rttyGraphCleared = rtty.cleared;
export const setRttyGraphContext = rtty.setContext;
export const openRttyGraph = rtty.open;
