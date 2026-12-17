// Radio-side constants. Values mirror the server (websocket.go) so the UI and
// the backend agree on defaults without a round-trip.

// How much spectrum this receiver covers.
//
// One publisher: /api/description, whose `tuning_range` object is built by
// ReceiverConfig.TuningRange() in receiver_span.go. The same map reaches the instance
// reporter, so every consumer of these numbers is reading one fact from one place.
//
// It used to be inlined into the shell as well, as `window.__UBERSDR__`, so that these
// could be plain `const`s evaluated before anything read them. That is gone, and the
// reason is the bundled clients: the desktop and mobile apps serve their own copy of
// index.html and strip its Go template actions — an operator's injected HTML is the
// instance's business — which took the inlined range with it. Every app therefore fell
// back to 30 MHz on every receiver, so a 60 MHz instance drew 0-60 MHz of spectrum (that
// arrives over the websocket) while offering no 6 m button and refusing to centre above
// 30 MHz. Two delivery mechanisms for one fact, and the apps only ever had the one that
// was silently dropped.
//
// So these are live bindings rather than constants, set once by applyTuningRange when the
// description lands. ES module exports are live: `import { MAX_FREQ }` re-reads this
// variable on every access, and esbuild preserves that through the bundle — so the ~40
// consumers keep importing exactly what they imported before, and none of them became a
// context read. What that does *not* do is re-render anybody, so the caller applies the
// range immediately before the setState that publishes the description (see
// RadioContext) and the render that follows sees these values.
//
// Two consumers read too early for any of that and are fixed rather than papered over:
// FreqEntry's range hint is computed at render instead of at import, and initialTuning
// defers its clamp of the ?freq= share link until the range is known, because clamping
// a 6 m link to 30 MHz destroys the frequency it was sent to convey.
//
// ── The fallback is a contract, not padding ──────────────────────────────────
// A bundle cached in a visitor's browser will outlive the server it was built against,
// in both directions. Until the description answers — and for an older server that does
// not publish the object, a test harness, or a bundle loaded outside a page entirely —
// this must behave exactly as it did before the receiver span became configurable:
// 10 kHz to 30 MHz.
//
// `> 0` rather than `??` or `||` on purpose, so 0, null, "" and undefined all fall
// through to the default rather than 0 becoming a legitimate limit.
export let MIN_FREQ = 10000;              // 10 kHz
export let MAX_FREQ = 30000000;           // 30 MHz

// The full-span spectrum view, for the modules that need a span rather than a limit.
// Named RECEIVER_SPAN_HZ, not FULL_SPAN_HZ, because lib/ifSpectrum.js already exports
// that name as its own pure-module default.
// Same fallback rule, same reason.
export let RECEIVER_SPAN_HZ = 30000000;

/**
 * Adopt this receiver's tuning range, from /api/description's `tuning_range`.
 *
 * Every field is optional and each falls back on its own, because the three are
 * independent facts and a server that publishes one of them must not reset the others.
 * Returns true when anything actually moved, so the caller can tell a real change from
 * the common case of a receiver that is the 30 MHz default anyway.
 */
export function applyTuningRange(range) {
    const r = range || {};
    const pick = (v, was) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : was);
    const min = pick(r.min_frequency, MIN_FREQ);
    const max = pick(r.max_frequency, MAX_FREQ);
    const span = pick(r.spectrum_span_hz, RECEIVER_SPAN_HZ);
    // A max below the min is not a range, it is a misconfigured receiver, and taking it
    // would leave every clamp in the app inverted. Left as it was instead.
    if (max <= min) return false;
    const changed = min !== MIN_FREQ || max !== MAX_FREQ || span !== RECEIVER_SPAN_HZ;
    MIN_FREQ = min;
    MAX_FREQ = max;
    RECEIVER_SPAN_HZ = span;
    return changed;
}

// Mode table. `low`/`high` are the passband edges in Hz relative to the tuned
// frequency and match the server-side defaults in websocket.go.
export const MODES = [
    { id: 'lsb', label: 'LSB', group: 'voice', low: -2700, high: -50 },
    { id: 'usb', label: 'USB', group: 'voice', low: 50, high: 2700 },
    { id: 'am', label: 'AM', group: 'voice', low: -5000, high: 5000 },
    { id: 'sam', label: 'SAM', group: 'voice', low: -5000, high: 5000 },
    { id: 'nfm', label: 'NFM', group: 'voice', low: -5000, high: 5000 },
    { id: 'fm', label: 'FM', group: 'voice', low: -8000, high: 8000 },
    { id: 'cwl', label: 'CW-L', group: 'cw', low: -200, high: 200 },
    { id: 'cwu', label: 'CW-U', group: 'cw', low: -200, high: 200 },
    // Raw quadrature baseband, last because it is not a listening mode: the
    // server sends 12 kHz stereo where left is I and right is Q, and what comes
    // out of the speakers is 12 kHz of RF rather than anything demodulated.
    //
    // ±6 kHz rather than the ±5 kHz this said until 2026-08-26, which was
    // right when the stream was 10 kHz and quietly wrong after radiod's [iq]
    // preset settled at samprate = 12k, low = -6k, high = +6k: asking for ±5
    // put a filter *inside* the preset's own passband, so the top and bottom
    // kilohertz of every capture came back empty with nothing in the WAV to
    // say why. Matching the preset exactly means the mode change moves no
    // filter at all.
    //
    // The wide variants (iq48 upwards) are kept out of this list — see
    // WIDE_IQ_MODES below.
    { id: 'iq', label: 'IQ', group: 'iq', low: -6000, high: 6000 },
];

// The shortest buffer handed to Web Audio, by the player and by the IQ demod
// panel's voices alike. Every mode but the wide IQ presets arrives in packets
// this long already — radiod's 20 ms — and goes straight through. The wide
// presets do not: IQ 192 arrives as about 550 packets a second of 1.8 ms each,
// and one buffer and one source node per packet was over half a thousand nodes
// a second for the browser to create, schedule and collect, ducked or not.
// Audio played for half a minute and then stopped. So short packets are joined
// up to this length first.
export const MIN_BLOCK_SEC = 0.02;

// Audio packet lengths the page asks the server for (packet_ms on the audio
// socket), in ms. Efficiency, the default, sends a third as many messages,
// which is most of what each listener costs the server; latency is the 20 ms
// the server has always sent, for up to 40 ms less delay.
export const PACKET_MS_EFFICIENCY = 60;
export const PACKET_MS_LATENCY = 20;

// Whether /api/description lists both lengths under packet_ms, which is when
// the Audio panel offers the choice. A server from before packet_ms ignores
// the request and sends 20 ms whatever is chosen, so offering the choice there
// would be a control that does nothing.
export function serverOffersPacketMs(serverInfo) {
    const offered = serverInfo && serverInfo.packet_ms;
    return Array.isArray(offered)
        && offered.includes(PACKET_MS_EFFICIENCY) && offered.includes(PACKET_MS_LATENCY);
}

// The wide IQ presets. Not in MODES, which is what every mode picker, cycle
// and menu walks: they need the server's say-so (allowed_iq_modes on the
// /connection reply, kept as `allowedIQModes` on the radio context) and are
// reached from the Receiver panel's IQ button by right-click or hold.
//
// In MODE_BY_ID all the same, so a tune to one is a tune like any other. The
// edges are the preset's own and are never sent: the server refuses a tune
// that carries edges for one of these, the whole tune and not just the edges
// (websocket.go). They are here for the passband readout and the spectrum.
export const WIDE_IQ_MODES = [
    { id: 'iq48', label: 'IQ 48', group: 'iq', low: -24000, high: 24000 },
    { id: 'iq96', label: 'IQ 96', group: 'iq', low: -48000, high: 48000 },
    { id: 'iq192', label: 'IQ 192', group: 'iq', low: -96000, high: 96000 },
    { id: 'iq384', label: 'IQ 384', group: 'iq', low: -192000, high: 192000 },
];

export const MODE_BY_ID = Object.fromEntries([...MODES, ...WIDE_IQ_MODES].map((m) => [m.id, m]));

/** One of the wide IQ presets, which take no filter edges. */
export function isWideIQ(mode) {
    return WIDE_IQ_MODES.some((m) => m.id === mode);
}

/** A wide IQ preset's sample rate in Hz — its whole span — or null. */
export function wideIQRate(mode) {
    const m = WIDE_IQ_MODES.find((w) => w.id === mode);
    return m ? m.high - m.low : null;
}

/**
 * The wide IQ preset to give something that asked for `asked`, from the ones
 * this session may use.
 *
 * The widest allowed that is no wider than asked — a TCI client asking for
 * IQ 192 on a receiver that offers IQ 96 gets IQ 96 — and failing that the
 * narrowest allowed at all, since a little more than asked is still usable and
 * nothing is not. null when nothing wide is allowed, or `asked` is not a wide
 * preset. clients/electron/tciserver.js answers `iq_samplerate` by the same
 * rule; this is the one that decides.
 */
export function grantWideIQ(asked, allowed) {
    const want = wideIQRate(asked);
    if (!want) return null;
    const offered = WIDE_IQ_MODES.filter((m) => (allowed || []).includes(m.id));
    if (!offered.length) return null;
    const fits = offered.filter((m) => wideIQRate(m.id) <= want);
    return (fits.length ? fits[fits.length - 1] : offered[0]).id;
}

// The rate each mode's stream arrives at: radiod's own presets
// (ubersdr-radiod config/presets.conf, the only authority on it — ubersdr never
// sends a rate). The wide IQ presets are left out: nothing that asks this wants
// them. null for a mode it does not know.
const STREAM_RATES = {
    usb: 12000, lsb: 12000, cwu: 12000, cwl: 12000, iq: 12000,
    am: 24000, sam: 24000, fm: 24000, nfm: 24000,
};

export function modeStreamRate(mode) {
    return STREAM_RATES[String(mode || '').toLowerCase()] || null;
}

// Whether a mode carries a stereo I/Q pair rather than demodulated audio.
//
// Only plain `iq` is offered here, but this is written as a prefix test so the
// wide variants answer true as well — everything gated on it (the DSP bypass,
// the format lock, the disabled squelch) is just as necessary for those, and a
// list that had to be extended in step with MODES is a list that would not be.
export function isIQ(mode) {
    return String(mode || '').toLowerCase().startsWith('iq');
}

// Whether the server has caught up with a mode: its session delivers the
// channel count that mode implies — 2 for IQ, 1 for audio. `audioChannels` is
// the server's own figure from its last status (see RadioContext); null means
// not known yet, which is never confirmation.
//
// For anything that must not act on a mode change until the server has made
// it. A decoder attach is the case: it travels on a different socket from the
// tune, so on the local mode alone it can arrive first and be refused.
export function modeConfirmed(mode, audioChannels) {
    return audioChannels === (isIQ(mode) ? 2 : 1);
}

// Whether the transmitter puts a carrier at the dial. True for everything the
// receiver demodulates except the suppressed-carrier modes; IQ is not
// demodulated at all and answers false.
//
// It matters to anything that measures a signal against its own peak. On these
// modes that peak is the carrier, and a carrier is not part of the modulation
// it carries: on a power average of several seconds an AM carrier stands 30 to
// 45 dB above any single bin of its own sidebands, because the carrier is a
// line landing in one bin while the sidebands are speech spread over kilohertz
// at whatever the average modulation depth happens to be. Take the peak as the
// reference and everything the station is actually saying falls below the gate.
export function hasCarrier(mode) {
    switch (String(mode || '').toLowerCase()) {
        // A keyed carrier *is* the signal, and SAM's is the one it locks to.
        case 'am': case 'sam': case 'cwu': case 'cwl':
        // FM's carrier moves rather than staying put, and at some modulation
        // indices it disappears entirely — but a quiet channel or a lightly
        // modulated one leaves a line at the dial just as plainly.
        case 'nfm': case 'fm':
            return true;
        default:
            return false;
    }
}

// Widest passband the bandwidth sliders will offer, per mode family.
//
// These are passband *edges* relative to the tuned frequency, so a symmetric
// mode's maximum filter width is twice the edge: ±6000 Hz gives a 12 kHz
// filter. Single-sideband modes only occupy one side, so their edge value is
// the width directly.
export function bandwidthLimits(mode) {
    switch (mode) {
        case 'usb': return { min: 0, max: 6000, sideband: 'upper' };
        case 'lsb': return { min: -6000, max: 0, sideband: 'lower' };
        // CW is symmetric about the carrier in both sidebands, not one-sided.
        // The name says which sideband the tone is on; the filter still sits
        // either side of the dial — v1's combinedValueToLowHigh returns [-v, v]
        // for cwu and cwl alike, and its sliders run -500..0 and 0..500.
        //
        // Declaring it 'upper'/'lower' clamped the mode's own ±200 default down
        // to 0..200, so tuning to a CW spot drew a narrow one-sided passband on
        // the spectrum instead of a symmetric one, and the width and shift
        // sliders edited the wrong edge.
        case 'cwu':
        case 'cwl':
            return { min: -500, max: 500, sideband: 'both' };
        // v1: minLow -8000, maxHigh 8000. The shared default below is ±6000,
        // which would clamp FM's own ±8000 default the same way CW's was.
        case 'fm': return { min: -8000, max: 8000, sideband: 'both' };
        // IQ streams at 12 kHz, so ±6 kHz *is* Nyquist — the server would take
        // a wider request (it clamps at ±12 kHz like every non-wide mode) and
        // the stream simply could not carry the result. Same figure as the
        // default branch below, kept as its own case because the two agree by
        // coincidence: one is the AM family's 12 kHz filter, this one is the
        // whole of the quadrature baseband.
        case 'iq': return { min: -6000, max: 6000, sideband: 'both' };
        // The wide presets: the whole of their stream, which is all they take.
        case 'iq48': case 'iq96': case 'iq192': case 'iq384': {
            const m = MODE_BY_ID[mode];
            return { min: m.low, max: m.high, sideband: 'both' };
        }
        // am, sam, nfm — 12 kHz maximum width.
        default: return { min: -6000, max: 6000, sideband: 'both' };
    }
}

// Widest filter the sliders allow for a mode, in Hz.
export function maxFilterWidth(mode) {
    const l = bandwidthLimits(mode);
    return Math.abs(l.max - l.min);
}

// Narrowest filter worth offering, and the grain the controls move in. The
// Receiver panel's width slider has always used these; they are named here
// because the spectrum's own filter editing has to agree with it.
export const FILTER_WIDTH_MIN = 100;
export const FILTER_WIDTH_STEP = 50;

/**
 * The passband a mode opens with, as edges.
 *
 * Taken from MODES rather than named again here, because that is what
 * `commitMode` applies when the mode is chosen — so "the mode's default" means
 * one thing whether it is arrived at by picking the mode or by pressing a reset.
 * The three functions below are all this one read differently, so a caller
 * asking for the default width and a caller asking for the default passband
 * cannot be told different things.
 *
 * An unknown mode has no default. The narrowest filter on the dial is the only
 * honest answer, and every caller clamps into its mode's limits anyway.
 */
export function defaultEdges(mode) {
    const def = MODE_BY_ID[mode];
    return def ? [def.low, def.high] : [-FILTER_WIDTH_MIN / 2, FILTER_WIDTH_MIN / 2];
}

/** The filter width a mode opens with. */
export function defaultFilterWidth(mode) {
    const [low, high] = defaultEdges(mode);
    return Math.abs(high - low);
}

const clampEdge = (v, l) => Math.max(l.min, Math.min(l.max, v));

/**
 * Passband edges for a width, keeping whatever shift is in force.
 *
 * Lower-sideband modes are edited as a positive width below the carrier and
 * upper as one above it, so a width control behaves the same way whichever
 * sideband is in use; symmetric modes grow either side of where they are.
 */
export function edgesForWidth(mode, width, tuning) {
    const l = bandwidthLimits(mode);
    const w = Math.max(FILTER_WIDTH_MIN, Math.min(maxFilterWidth(mode), width));
    if (l.sideband === 'lower') return [clampEdge(tuning.bandwidthHigh - w, l), tuning.bandwidthHigh];
    if (l.sideband === 'upper') return [tuning.bandwidthLow, clampEdge(tuning.bandwidthLow + w, l)];
    const mid = (tuning.bandwidthLow + tuning.bandwidthHigh) / 2;
    return [clampEdge(mid - w / 2, l), clampEdge(mid + w / 2, l)];
}

/**
 * Where a passband sits relative to the dial, in the terms the shift slider
 * uses: a lower-sideband filter's shift is measured down from the carrier, an
 * upper one's up from it, and a symmetric one's is simply its centre.
 *
 * Named here rather than derived in the Receiver panel, which is the only place
 * that edits a shift, because the reset beside that slider has to ask the same
 * question of the mode's *default* passband — and two spellings of "where is
 * this filter sitting" would be two answers waiting to differ.
 */
export function filterShift(mode, low, high) {
    const l = bandwidthLimits(mode);
    if (l.sideband === 'lower') return -high;
    if (l.sideband === 'upper') return low;
    return (low + high) / 2;
}

/** The shift a mode opens with — 50 Hz for SSB, nothing for the rest. */
export function defaultFilterShift(mode) {
    return filterShift(mode, ...defaultEdges(mode));
}

/**
 * Passband edges for a shift, keeping whatever width is in force.
 *
 * The mirror of edgesForWidth, and paired with it deliberately: the two sliders
 * in the Receiver panel each move one of these two numbers and leave the other
 * alone, which is only true if both are worked out from the same convention.
 */
export function edgesForShift(mode, shift, tuning) {
    const l = bandwidthLimits(mode);
    const w = Math.abs(tuning.bandwidthHigh - tuning.bandwidthLow);
    if (l.sideband === 'lower') return [clampEdge(-w - shift, l), clampEdge(-shift, l)];
    if (l.sideband === 'upper') return [clampEdge(shift, l), clampEdge(shift + w, l)];
    return [clampEdge(shift - w / 2, l), clampEdge(shift + w / 2, l)];
}

/**
 * Passband edges after dragging one of them to `offsetHz` from the dial.
 *
 * `minWidth` is how narrow the drag may make it, above the mode's own floor.
 * The spectrum passes the width of its own grab zone, so a drag cannot leave
 * the two edges closer together than they have to be to be grabbed again —
 * otherwise the gesture can reach a state it cannot undo, and the only way out
 * of a filter dragged shut is a control somewhere else.
 *
 * Single-sideband modes move the edge you grabbed and leave the other alone —
 * which changes the width and the shift together, and is what grabbing an edge
 * plainly means. Symmetric modes mirror instead: an AM or CW filter with one
 * side longer than the other is almost never what someone dragging an edge was
 * after, and the shift slider is there for when it is. Mirroring is about the
 * passband's own centre, so a shifted filter stays shifted.
 */
export function edgesForEdgeDrag(mode, which, offsetHz, tuning, minWidth = FILTER_WIDTH_MIN) {
    const l = bandwidthLimits(mode);
    const min = Math.max(FILTER_WIDTH_MIN, minWidth);
    if (l.sideband === 'both') {
        const mid = (tuning.bandwidthLow + tuning.bandwidthHigh) / 2;
        const half = Math.max(min / 2, Math.abs(offsetHz - mid));
        return [clampEdge(mid - half, l), clampEdge(mid + half, l)];
    }
    if (which === 'low') {
        const low = clampEdge(Math.min(offsetHz, tuning.bandwidthHigh - min), l);
        return [low, tuning.bandwidthHigh];
    }
    const high = clampEdge(Math.max(offsetHz, tuning.bandwidthLow + min), l);
    return [tuning.bandwidthLow, high];
}

// CW modes are tuned to the carrier, so the audible tone sits at the offset.
export const CW_TONE_OFFSET = 700;

export const TUNING_STEPS = [1, 10, 100, 500, 1000, 5000, 9000, 10000, 100000];

// The step a mode starts on, before anybody has chosen one for it.
//
// The step is one live figure shared by everything that tunes, and the *choice*
// is remembered per mode (tuneStepByMode in display/DisplayContext.jsx, put back
// by components/TuneStepWatch.jsx). Until this table existed, a mode with
// nothing on record simply kept whatever step was in force — which meant the
// first step you picked anywhere followed you into every mode you had not
// visited yet, and the only way out was to go round and set all of them by
// hand. That is the complaint this answers: an unvisited mode now starts on the
// step its own band plan is written in, not on the last one you happened to use.
//
// One entry per MODES id. Every figure is a member of TUNING_STEPS, because the
// panels' <select> has to be able to show it — a default outside the list would
// draw an empty box.
export const DEFAULT_STEP_BY_MODE = {
    // SSB is tuned by ear rather than to a channel; 500 Hz is the usual grid and
    // was the single default this whole interface used.
    lsb: 500,
    usb: 500,
    // CW is netted onto a signal by ear, inside a filter only a few hundred
    // hertz wide, so the step is fine enough to zero-beat with: 10 Hz.
    cwl: 10,
    cwu: 10,
    // HF broadcast is on 5 kHz channels. Medium wave is 9 or 10, both of which
    // are in the list a press away for anyone who works it.
    am: 5000,
    sam: 5000,
    // NBFM channel spacing.
    nfm: 5000,
    fm: 5000,
    // Not a listening mode — the dial is a capture centre, and IQ carries ±6 kHz
    // either side of it, so a kilohertz is fine enough to place the window with.
    iq: 1000,
};

// The step `mode` starts on, or null for a mode with no default of its own.
//
// Null rather than a fallback figure: the caller keeps the step in force, which
// is the right answer for a mode this table has not heard of — a server-side
// addition, say — and a wrong one for every mode it has.
export function defaultStepFor(mode) {
    const hz = DEFAULT_STEP_BY_MODE[String(mode || '').toLowerCase()];
    return Number.isFinite(hz) && hz > 0 ? hz : null;
}

export function stepLabel(hz) {
    if (hz >= 1000) return (hz / 1000) + ' kHz';
    return hz + ' Hz';
}

// Next frequency on a `step` boundary in the given direction.
//
// Stepping is a snap, not an add: from 7.100123 MHz with a 500 Hz step, up lands
// on 7.100500 and down on 7.100000, so the dial ends up on round numbers however
// it got to where it was. Already on a boundary, it moves a full step.
export function snapStep(frequency, step, dir) {
    if (!(step > 0)) return frequency;
    const f = frequency / step;
    // floor/ceil rather than round, so a press never moves the opposite way.
    return (dir > 0 ? Math.floor(f) + 1 : Math.ceil(f) - 1) * step;
}

// AGC.
//
// Only USB and LSB expose these — v1 keys them off a per-mode settings table
// containing just those two. There is deliberately no enable/disable switch:
// the server accepts `agcEnable` but v1 never sends it and never reports it
// back, so a toggle would show a state nothing else agrees with.
//
// Defaults match share/presets.conf. The server applies the operator's
// config.yaml `ssb_agc` values over them for every new SSB session and again on
// each mode change, then reports the result via `agc_state`, so the server is
// the authority and these are only a first guess.
export const AGC_CONTROLS = [
    { id: 'agcHangTime', label: 'Hang time', min: 0, max: 10, step: 0.1, default: 1.1, unit: 's', decimals: 1 },
    { id: 'agcRecoveryRate', label: 'Recovery', min: 1, max: 100, step: 1, default: 20, unit: 'dB/s', decimals: 0 },
    { id: 'agcThreshold', label: 'Threshold', min: -30, max: 0, step: 1, default: -15, unit: 'dB', decimals: 0 },
];

export function hasAGCSettings(mode) {
    return mode === 'usb' || mode === 'lsb';
}

export function defaultAGC() {
    return Object.fromEntries(AGC_CONTROLS.map((c) => [c.id, c.default]));
}

// Squelch.
//
// This is the server-side audio gate (`set_audio_gate` with `min_snr`), not
// radiod's `set_squelch`. v1 ships with `FM_SQUELCH_ENABLED = false` and only
// ever sends squelchOpen -999, so the gate is the control users actually have.
// The gate drops audio before encoding and keeps the signal-quality packets
// flowing, so SNR stays live on screen while muted.
// The range is in dB of SNR, and moved with protocol version 3: it used to be
// 24–80, which was calibrated against the server's old S/N0 figure in dB·Hz —
// roughly 34 dB higher than the true SNR on a 2.65 kHz filter, and different
// again on every other filter width, which is what made a threshold set on SSB
// gate wrongly on CW. -10 to 46 is the same span in the units that now arrive.
export const SQUELCH_MIN = -10;       // far-left slider position — means "off"
export const SQUELCH_MAX = 46;
export const SQUELCH_STEP = 0.5;
export const SQUELCH_SENTINEL = -999; // value the server reads as "disabled"

// Where the on/off toggle lands when switching the squelch back on: above the
// noise but below anything worth hearing. Was 40 when the scale was dB·Hz.
export const SQUELCH_DEFAULT_ON = 6;

// Server-side gate behaviour, mirrored so the open/closed indicator matches
// what the server is actually doing (see audioGateAllows in websocket.go).
export const SQUELCH_HANG_MS = 500;

// Slider position -> threshold to send. The floor doubles as the off switch.
export function squelchThreshold(sliderValue) {
    const v = Number(sliderValue);
    return v <= SQUELCH_MIN ? SQUELCH_SENTINEL : v;
}

export function squelchEnabled(sliderValue) {
    return squelchThreshold(sliderValue) > SQUELCH_SENTINEL + 1;
}

// Auto-set, mirroring v1: average the last few SNR readings and sit a few dB
// *above* them, so the threshold lands just over the noise the receiver is
// actually hearing. Sitting below it would leave the gate permanently open.
export const SQUELCH_AUTO_SAMPLES = 5;
export const SQUELCH_AUTO_HEADROOM_DB = 3;

// `snrHistory` is oldest-first. Returns a slider position, or null if there is
// nothing to measure yet.
export function autoSquelchValue(snrHistory) {
    if (!snrHistory || snrHistory.length === 0) return null;
    const recent = snrHistory.slice(-SQUELCH_AUTO_SAMPLES);
    const avg = recent.reduce((a, b) => a + b, 0) / recent.length;
    const stepped = Math.round((avg + SQUELCH_AUTO_HEADROOM_DB) / SQUELCH_STEP) * SQUELCH_STEP;
    // Never land on the floor, which would read as "off".
    return Math.max(SQUELCH_MIN + SQUELCH_STEP, Math.min(SQUELCH_MAX, stepped));
}

// Reduced-depth IQ streaming
// ==========================
//
// The client asks for a MARGIN in dB -- how far under the band's own noise floor
// the quantisation floor is held -- rather than a bit depth, because a depth
// means something different on every band: measured across live captures, ten
// bits left 50 dB of headroom on a dead band and 9 dB on medium wave. A margin
// means the same thing everywhere, which is what lets a client reason about the
// stream without knowing what it is tuned to.
//
// These mirror the server's clamp in pcm_lossy.go. They are duplicated rather
// than fetched because the control has to draw itself before any stream exists;
// keeping them here means one place to change on this side, and marginclamp.test.js
// pins the values so the two cannot drift silently.
//
// 0 means lossless, which is what the server does for anything that does not
// ask.
export const MARGIN_MIN_DB = 10;
export const MARGIN_MAX_DB = 60;

// Where IQ starts until the operator moves the slider: the floor. 10 dB lifts
// the noise floor by about 0.4 dB, for the smallest stream the server will
// send; a capture that needs more room can move the slider up.
export const MARGIN_IQ_START_DB = MARGIN_MIN_DB;

// One decibel, which is the resolution the protocol actually has -- the server
// rounds every request to a whole dB -- and it has to divide the distance to
// MARGIN_LOSSLESS exactly. A range input only offers min + n*step, so a step
// that does not reach the top would leave the lossless position unselectable
// while still drawing it at the end of the track.
export const MARGIN_STEP_DB = 1;

// The slider's top position, one step past the widest margin, means lossless.
//
// It sits at the end of the scale rather than off to one side because that is
// where the measurements put it: asking for a wider and wider margin buys less
// and less, 60 dB already leaves under 8% of the stream to save, and a little
// beyond that every packet comes back bit for bit. Lossless is the limit of the
// control, not an exception to it.
//
// It is also where the control sits outside IQ, which is the only place the
// margin does anything: a demodulated stream is lossless whatever is asked, so
// the disabled slider parks at the position that says so rather than on a
// number nothing is applying. Entering IQ moves it to MARGIN_IQ_START_DB, or to
// whatever the operator last chose -- see RadioContext, which owns that.
export const MARGIN_LOSSLESS = MARGIN_MAX_DB + MARGIN_STEP_DB;

// 26 dB is the measured transparent setting: every FT8 decode survives it with
// its reported strength intact, for about half the bytes. Not where IQ starts
// -- MARGIN_IQ_START_DB is -- but the value worth reaching for first if a capture
// turns out to need more room.
export const MARGIN_DEFAULT_DB = 26;

// Slider position to the margin actually requested. The top means lossless,
// which the server represents as no request at all.
export function marginFromSlider(sliderValue) {
    const v = Number(sliderValue);
    if (!Number.isFinite(v) || v >= MARGIN_LOSSLESS) return 0;
    return clampMargin(v);
}

// And back, so the control can be drawn from the stored setting.
export function sliderFromMargin(dB) {
    const v = clampMargin(dB);
    return v > 0 ? v : MARGIN_LOSSLESS;
}

// Coerce a requested margin to something the server will honour unchanged.
//
// Anything that is not a usable number becomes 0 (lossless) rather than the
// default, so a broken saved preference or a bad message degrades to today's
// behaviour instead of silently turning the mode on.
export function clampMargin(dB) {
    const v = Number(dB);
    if (!Number.isFinite(v) || v <= 0) return 0;
    if (v < MARGIN_MIN_DB) return MARGIN_MIN_DB;
    if (v > MARGIN_MAX_DB) return MARGIN_MAX_DB;
    return Math.round(v);
}

// The margin a mode should actually be streaming at, given the operator's
// stored preference.
//
// The server only reduces depth on IQ, so everything else is lossless whatever
// is asked for -- and asking anyway would leave the disabled slider showing a
// number that is not being applied. IQ takes the preference, which is
// MARGIN_IQ_START_DB until somebody moves the control: IQ is the one mode
// whose bandwidth is worth defaulting away from, so it starts at the floor.
export function marginForMode(mode, pref) {
    return isIQ(mode) ? clampMargin(pref) : 0;
}
