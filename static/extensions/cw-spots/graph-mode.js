// CW Spots Graph — which graph this window is: CW, or RTTY.
//
// One page draws both. graph.html is the CW graph; graph.html?mode=rtty is the
// RTTY graph, opened from the Spots panel's RTTY tab (v2's compat/cwGraph.js)
// as a window of its own. Both are fed the same way, by postMessage from the
// window that opened them, each with its own mode's spots, and the skimmer's
// stream carries both. What differs is here, read by graph-waterfall.js and
// graph.js, which are loaded after this.
//
// The RTTY graph has no decoder and no Unknowns: the CW decoder reads CW, and
// the waterfall's finder of unspotted signals looks for keying, which RTTY
// does not have. A click tunes the receiver so the FSK extension (in the
// receiver window) copies the station as it opens; see below.

const CW_GRAPH_RTTY = new URLSearchParams((window.location && window.location.search) || '').get('mode') === 'rtty';

// An RTTY spot's frequency is its mark tone's (the skimmer's, as RBN's).
// The receiver window tunes the dial this far below it, in USB, so the tones
// land on the FSK decoder's Ham preset: mark 1085 Hz, space 915 Hz (v2's
// lib/spots.js tuneForSpot, RTTY_MARK_AUDIO_HZ). The page is told the dial;
// it adds this back to know which mark it is listening to, so the spot tuned
// to is the one drawn as tuned.
const CW_GRAPH_RTTY_MARK_AUDIO_HZ = 1085;

// Where to look on a band before any spot has come: the start of its RTTY
// segment (the bottom of the band for CW). Bands not listed start at their
// bottom edge.
const CW_GRAPH_RTTY_IDLE_START = {
    '160m': 1800000,
    '80m': 3570000,
    '40m': 7025000,
    '30m': 10130000,
    '20m': 14070000,
    '17m': 18090000,
    '15m': 21070000,
    '12m': 24905000,
    '10m': 28070000,
};

// The mode word a spot carries, as v2's lib/spots.js cwSpotMode reads it: the
// server's `mode`, or the word an older server left in the comment
// ("CQ RTTY"), else CW.
function cwGraphSpotMode(spot) {
    const mode = String((spot && spot.mode) || '').trim().toUpperCase();
    if (mode) return mode;
    const words = String((spot && spot.comment) || '').toUpperCase().split(/\s+/);
    if (words.includes('RTTY')) return 'RTTY';
    if (words.includes('JTTY')) return 'JTTY';
    return 'CW';
}

const CW_GRAPH_MODE = CW_GRAPH_RTTY ? {
    id: 'rtty',
    name: 'RTTY',
    mode: 'RTTY',
    // The speed: RTTY's is nearly always 45 baud, so it is said in the
    // tooltip and not repeated down the Runners column.
    speedUnit: 'Bd',
    runnerSpeed: false,
    decoder: false,
    unknowns: false,
    dialOffsetHz: CW_GRAPH_RTTY_MARK_AUDIO_HZ,
    idleStart: CW_GRAPH_RTTY_IDLE_START,
} : {
    id: 'cw',
    name: 'CW',
    mode: 'CW',
    speedUnit: 'WPM',
    runnerSpeed: true,
    decoder: true,
    unknowns: true,
    dialOffsetHz: 0,
    idleStart: {},
};

/** Whether a spot is this graph's: CW's CW, RTTY's RTTY (JTTY is neither's). */
function cwGraphKeeps(spot) {
    return cwGraphSpotMode(spot) === CW_GRAPH_MODE.mode;
}

// The page's words for its mode, and what the RTTY graph does not have. The
// script is at the end of the body, so the page is there to change.
(function applyGraphMode() {
    if (!CW_GRAPH_RTTY || !document.body) return;
    document.title = 'RTTY Spots Graph';
    document.body.classList.add('graph-mode-rtty');
    const heading = document.querySelector('.graph-header h2');
    if (heading) heading.textContent = 'RTTY Spots - Frequency vs Time';
    for (const id of ['waterfall-unknowns-group', 'decoder-split', 'cw-decoder-panel']) {
        const el = document.getElementById(id);
        if (el) el.remove();
    }
    // v1's words are about its CW Spots extension; this graph is v2's only.
    const message = document.querySelector('#disconnected-overlay .disconnected-message');
    if (message) {
        message.innerHTML = '<h2>⚠️ Connection Lost</h2>'
            + '<p>The receiver window that opened this graph has been closed.</p>'
            + '<p>Open the graph again from the Spots panel\'s RTTY tab, or close this window.</p>';
    }
})();
