// All four VFOs at once.
//
// The Receiver panel already has a VfoBar — four buttons, A to D, with the
// frequency each holds in its tooltip. That is the right control when you are
// tuning: it switches, and it costs one row. It is the wrong thing for the
// question this panel answers, which is "where are my four?" — a tooltip shows
// one at a time and only to a mouse, and comparing two of them means hovering
// each in turn and remembering.
//
// So this is the same four VFOs laid out rather than collapsed: frequency, mode
// and filter width for each, with the one in use marked. Clicking a row switches
// to it, which is the same selectVfo the buttons, the spectrum's right-click
// menu and a MIDI mapping all call — a VFO must be switched exactly one way or
// two of them disagree about what "B" holds.
//
// Where the server allows more than one stream, each other row also gets a
// speaker toggle: hear this VFO at the same time as the main one. That is a
// different act from clicking the row — the row is "go there", the speaker is
// "keep it playing while I stay here" — so the two are kept visibly apart: the
// speaker is its own button beside the row, never part of it, and a one-line
// hint at the top says which is which.
//
// Each VFO being heard also gets a squelch and a width slider on its second
// line, its own and independent of main's: a listening VFO starts with a copy
// of main's squelch and filter, and from then on moving main's moves nothing
// else. Where one differs from main's, the value beside its slider turns into
// a button that matches main's again. The main row's sliders are simply main's,
// so every heard row has the same controls in the same places. The squelch
// slider carries the live SNR on its track, which is the row's meter too.
//
// And, where the desktop layout has a grid to put it in, a spectrum toggle on
// every row: give this VFO a spectrum and waterfall of its own beside the main
// one (components/SpectrumGrid.jsx). Off by default. Independent of the speaker
// — a VFO can be watched without being heard — and on the active row it means
// "keep a tile when I switch away", since the active VFO is always the main
// spectrum anyway. Clicking a tile switches to it, and turns this on for the
// VFO it left so the grid does not reshuffle — which is why it can come on
// here without being pressed.

import React, { useEffect, useRef, useState } from '../react.js';
import { useRadio } from '../radio/RadioContext.jsx';
import {
    LISTEN_IQ_REASON, VFO_IDS, copyVfo, getVfos, isListening, listenEdges, listenOf, listenThreshold,
    listenTuning, listeningVfos, nextScanVfo, onVfosChanged, placedIn3d, scannableVfos, selectVfo, setPlaced3d,
    setVfoSpectrum, setVfos, withoutPlaces,
} from '../lib/vfos.js';
import { placeFor } from '../lib/vfoPlace.js';
import { headStatus, onHead } from '../radio/headData.js';
import { spectrumToggle } from '../lib/spectrumTiles.js';
import { getSpectrumTiles } from '../radio/spectrumTiles.js';
import {
    SCAN_DWELL_MS, SCAN_MODE_DWELL_MS, SCAN_MODE_SETTLE_MS, SCAN_SETTLE_MS,
} from '../lib/scanner.js';
import { formatFilterWidth, formatHz } from '../lib/format.js';
import { bandForFrequency } from '../lib/bands.js';
import {
    FILTER_WIDTH_MIN, FILTER_WIDTH_STEP, SQUELCH_MAX, SQUELCH_MIN, SQUELCH_STEP, edgesForWidth, isIQ,
    isWideIQ, maxFilterWidth,
} from '../radio/constants.js';
import { useSpectrumVfoLimit, useSubReceivers } from '../radio/useSubReceivers.js';
import { vfoColour } from '../lib/vfoColours.js';
import { touchVfo } from '../lib/vfoMarks.js';
import { Icon, Slider } from '../components/ui.jsx';
import PlaceView from '../components/PlaceView.jsx';

/**
 * Whether there is a tile grid on screen for a spectrum toggle to act on: the
 * desktop layout's centre mounts one, the phone layout does not — and a toggle
 * that could never show anything is worse than none.
 */
function useTileGrid(radio) {
    const tiles = radio && radio.spectrumConn ? getSpectrumTiles(radio.spectrumConn) : null;
    const [on, setOn] = useState(() => !!(tiles && tiles.enabled));
    useEffect(() => {
        if (!tiles) return undefined;
        setOn(tiles.enabled);
        return tiles.on('change', (snap) => setOn(!!snap.enabled));
    }, [tiles]);
    return on;
}


/**
 * What each slot holds, with the active one taken from live tuning.
 *
 * lib/vfos.js deliberately leaves the active slot's stored copy stale — while a
 * VFO is selected the live receiver *is* that VFO, and the store is written only
 * when you switch away, which saves a write on every turn of the dial. Reading
 * the store for the active slot would show wherever the dial was when it was
 * last selected, which is the one row guaranteed to be wrong.
 */
//
// A listening VFO is the exception to "a slot shows what it holds": it plays in
// its own mode only where that shares the main receiver's stream rate, and in
// main's otherwise (the rate lock — see lib/vfos.js heardTuning), so the mode it
// is playing in is what its row shows, with its own saved mode kept as
// `savedMode` for the note saying it will come back to it. `low`, `high` and
// `ownFilter` are the filter it is playing with; `rawMode` the mode as an id.
//
// `listen` is false where nothing can be heard alongside the main receiver —
// one VFO on this server, or the main one in wide IQ. A stored flag is then a
// leftover, not something playing, and the row shows the slot as it is.
function rowsFor(vfos, tuning, listen = false) {
    return VFO_IDS.map((id) => {
        const active = vfos.active === id;
        const listening = listen && isListening(vfos, id);
        const s = active ? tuning : vfos.slots[id];
        if (!s || !(s.frequency > 0)) return { id, active, listening: false, empty: true };
        const shape = listening ? listenTuning(vfos, id, tuning) : s;
        const edges = listening
            ? listenEdges(listenOf(vfos, id), shape)
            : { low: shape.bandwidthLow, high: shape.bandwidthHigh, own: false };
        return {
            id,
            active,
            listening,
            empty: false,
            frequency: s.frequency,
            mode: (shape.mode || '').toUpperCase(),
            rawMode: shape.mode || '',
            savedMode: (s.mode || '').toUpperCase(),
            width: formatFilterWidth(edges.low, edges.high),
            low: edges.low,
            high: edges.high,
            ownFilter: edges.own,
            band: bandForFrequency(s.frequency),
        };
    });
}

// What a listening row says beside its controls, if anything — the one reason
// it is not simply playing, most pressing first. Exported for the tests.
export function listenNote(row, live) {
    if (!row.listening) return null;
    if (live && live.refused) return live.refused;
    if (live && live.waitingPrimary) return 'Waiting for the main stream';
    if (row.savedMode && row.savedMode !== row.mode) {
        return `${row.savedMode} saved · listening in ${row.mode}`;
    }
    return null;
}

// The words on the lit output button: where an Auto VFO has landed, or the pin.
// Exported for the tests.
export function outLabel(out, pan) {
    if (out === 'left') return 'L';
    if (out === 'right') return 'R';
    if (out === 'both') return 'Both';
    if (pan == null) return 'Auto';
    return `Auto·${pan < -0.05 ? 'L' : pan > 0.05 ? 'R' : 'C'}`;
}

// The meter's reach: 0 dB is an idle channel and the strongest signals sit
// around 30 on this server's scale (the v4 SNR is a passband power), so a little
// over that is full scale.
const METER_TOP_DB = 36;

function MiniMeter({ live, title }) {
    const snr = live && live.snr != null ? live.snr : null;
    const level = snr == null ? 0 : Math.max(0, Math.min(1, snr / METER_TOP_DB));
    // Dimmed while the gate is shut, so a row whose VFO is quiet reads as quiet
    // at a glance — the same answer the squelch is giving the speaker.
    const closed = !!live && !live.squelchOpen;
    return (
        <span
            className={`vfos__meter${closed ? ' is-closed' : ''}`}
            role="img"
            aria-label={snr == null ? 'No signal reading yet' : `${snr.toFixed(0)} dB, squelch ${closed ? 'closed' : 'open'}`}
            title={title || (snr == null ? 'No signal reading yet' : `${snr.toFixed(1)} dB SNR${closed ? ' — squelch closed' : ''}`)}
        >
            <span className="vfos__meter-fill" style={{ width: `${Math.round(level * 100)}%` }} />
        </span>
    );
}

// Left to right as the ears are, with Auto and Both between: the two pins are
// at the ends they send the VFO to.
const OUT_OPTIONS = [
    { value: 'left', label: 'L', title: 'Left ear only', title3d: 'From your left', aria: 'left ear only' },
    { value: 'auto', label: 'Auto', short: 'Au', title: 'Placed by frequency among the VFOs being heard', aria: 'placed automatically' },
    { value: 'both', label: 'Both', title: 'Both ears, in the middle', title3d: 'From straight ahead', aria: 'both ears' },
    { value: 'right', label: 'R', title: 'Right ear only', title3d: 'From your right', aria: 'right ear only' },
];

// Where one VFO is heard: four small buttons rather than a chip that opens a
// menu, because the answer is worth seeing without asking for it — and the lit
// Auto says which side it landed on, which is the thing Auto leaves you
// wondering. The same buttons in both views; the compact one only shortens Auto.
function OutButtons({ id, out, pan, in3d, short, onChange }) {
    return (
        <span className="vfos__seg" role="group" aria-label={`Where VFO ${id} is heard`}>
            {OUT_OPTIONS.map((o) => {
                const on = o.value === out;
                let label = on ? outLabel(out, pan) : o.label;
                if (short && o.value === 'auto') label = label.replace('Auto', o.short);
                return (
                    <button
                        key={o.value}
                        type="button"
                        className={`vfos__seg-btn${on ? ' is-on' : ''}`}
                        aria-pressed={on}
                        aria-label={`VFO ${id}: ${o.aria}`}
                        title={(in3d && o.title3d) || o.title}
                        onClick={(e) => { e.stopPropagation(); onChange(o.value); }}
                    >
                        {label}
                    </button>
                );
            })}
        </span>
    );
}

/**
 * One of a heard row's two tuning sliders, squelch or filter width: a short
 * label, the slider, and the value it is at.
 *
 * For a listening VFO the value also compares it with main. Dimmed, it is the
 * same as main's; different, the number is a button that matches main's — the
 * one place the panel shows the difference is also the quick way to undo it.
 * Matching copies main's value once; the two stay independent.
 *
 * The value sits in a box of fixed width, the same whether it is the plain
 * number or the button, so the slider never changes length as the digits do
 * or as it starts or stops matching main. On a narrow dock the number goes and
 * the box keeps only room for the match button's icon (see styles.css).
 */
function Knob({ kind, id, label, title, slider, value, own, same, reset, extra }) {
    return (
        <span className={`vfos__knob vfos__${kind}`} title={title}>
            <span className="vfos__knob-label" aria-hidden="true">{label}</span>
            <span className="vfos__knob-slider"><Slider {...slider} /></span>
            {own ? (
                <button
                    type="button"
                    className="vfos__knob-val is-own"
                    aria-label={reset.aria}
                    title={reset.title}
                    onClick={(e) => { e.stopPropagation(); reset.onClick(); }}
                >
                    <span className="vfos__knob-num">{value}</span>
                    <Icon.Reset size={10} />
                </button>
            ) : (
                <span className={`vfos__knob-val${same ? ' is-same' : ''}`}>
                    <span className="vfos__knob-num">{value}</span>
                </span>
            )}
            {extra}
        </span>
    );
}

// A squelch threshold as the panel says it: "off", or whole dB where it is one.
// Without the unit beside the slider, where the room is the slider's.
export function sqLabel(threshold, unit = true) {
    if (threshold == null) return 'off';
    const n = Number.isInteger(threshold) ? String(threshold) : threshold.toFixed(1);
    return unit ? `${n} dB` : n;
}

/**
 * The scan: step the VFOs on a timer and stop on the first one carrying a
 * signal.
 *
 * "Carrying a signal" is the squelch's own answer, so what stops the scan is
 * exactly what would have let audio through — but taken from `lastGateOpenAt`
 * rather than `squelchOpen`, which is the same reading with the gate's 500 ms
 * hang on it. The hang is what makes the badge steady through the gaps in
 * speech; on a 250 ms dwell it would also still be reading "open" from the
 * previous VFO when the next one is judged, and the scan would stop one place
 * past every signal it found.
 *
 * The scan is deliberately not a hold-and-resume: it stops, and the button goes
 * back to saying Scan, so the panel never shows an active scan that is not
 * moving.
 */
function useScan(radio, vfos) {
    const { squelch, meters, tuning } = radio;
    const [scanning, setScanning] = useState(false);

    // Only VFOs that hold something: switching to an unused slot seeds it with
    // a copy of what is live, so scanning through the empties would quietly
    // fill all four with the same frequency.
    const ids = scannableVfos(vfos, tuning);
    const blocked = ids.length < 2
        ? 'Needs two VFOs in use'
        : isIQ(tuning.mode)
            ? 'No squelch in IQ mode'
            : !squelch.enabled
                ? 'Squelch off, so nothing would stop it'
                : null;

    // What the timer must read live. The interval is started once per scan and
    // must not be torn down and rebuilt on every retune — and a `radio` captured
    // at the start would hand a stale frequency to selectVfo, which stores what
    // it is given into the VFO being left.
    const live = useRef(null);
    live.current = { radio, ids, blocked };

    useEffect(() => {
        if (!scanning) return undefined;
        // When the VFO we are on was arrived at, so the gate can be judged on
        // what has been heard since.
        let judgeFrom = 0;
        let handle = null;
        // Moves the scan on, and returns what this hop is worth dwelling for —
        // 0 when there was nowhere to go. A hop that changes mode costs the
        // server a preset reload, so it is timed differently from one that does
        // not; see SCAN_MODE_DWELL_MS.
        const step = () => {
            const now = live.current;
            const next = nextScanVfo(now.ids, getVfos().active);
            if (!next) { setScanning(false); return 0; }
            const target = getVfos().slots[next];
            const changesMode = !!target && target.mode !== now.radio.tuning.mode;
            selectVfo(now.radio, next);
            judgeFrom = performance.now() + (changesMode ? SCAN_MODE_SETTLE_MS : SCAN_SETTLE_MS);
            return changesMode ? SCAN_MODE_DWELL_MS : SCAN_DWELL_MS;
        };
        const tick = () => {
            const now = live.current;
            // Something went out from under the scan — the last-but-one VFO
            // cleared, the squelch switched off, IQ selected. Stopping is the
            // honest answer; carrying on would be stepping with nothing able to
            // halt it.
            if (now.blocked) { setScanning(false); return; }
            if (meters.current.lastGateOpenAt > judgeFrom) { setScanning(false); return; }
            const dwell = step();
            if (dwell) handle = setTimeout(tick, dwell);
        };
        // The first move is made on the press, not a dwell later.
        //
        // Pressing Scan is "leave here and go looking", and the commonest time
        // to press it is while listening to something — which is exactly the
        // case where dwelling first and then testing the gate found the signal
        // already in the speaker, called it a stop, and never moved at all.
        // The VFO you started on is the one place a scan has no reason to
        // check: you were already there.
        const first = step();
        if (!first) return undefined;
        // A timeout rescheduled per hop rather than one interval, because the
        // dwell is no longer the same for every hop.
        handle = setTimeout(tick, first);
        return () => clearTimeout(handle);
    }, [scanning, meters]);

    return {
        scanning,
        ids,
        blocked,
        stop: () => setScanning(false),
        toggle: () => setScanning((on) => (on ? false : !blocked)),
    };
}


export default function VfosPanel({ minimal }) {
    const radio = useRadio();
    const { tuning } = radio;
    // Not `setVfos`: lib/vfos.js exports one of those and it *writes the
    // store*. This only mirrors it into local state.
    const [vfos, setLocal] = useState(getVfos);

    useEffect(() => onVfosChanged(setLocal), []);
    const [head, setHead] = useState(headStatus);
    useEffect(() => onHead(setHead), []);

    const scan = useScan(radio, vfos);

    // Simultaneous VFOs, where the server allows them. At a limit of one this
    // panel is exactly what it was before they existed: no hint, no speakers,
    // and a row that is one button.
    const { subs, snap } = useSubReceivers(8);
    const limit = snap.limit || 1;
    const multi = limit > 1;
    // In wide IQ nothing shares the main receiver's rate, so nothing else is
    // played. The speakers stay on show, disabled with the reason, rather than
    // the panel changing shape every time the mode does.
    const canListen = multi && !isWideIQ(tuning.mode);
    const extras = canListen ? listeningVfos(vfos).length : 0;
    const spare = limit - 1;
    const full = extras >= spare;
    const in3d = placedIn3d(vfos);
    const rows = rowsFor(vfos, tuning, canListen);
    const anyListening = rows.some((v) => v.listening);
    // The spectrum toggles, where there is a grid for them to fill and a
    // server that can feed more than one spectrum — its own count, which a
    // server from before tiles leaves at 1 however many VFOs it plays.
    const specLimit = useSpectrumVfoLimit();
    const tileGrid = useTileGrid(radio) && specLimit > 1;

    // Picking a VFO by hand is taking the dial back, so it ends the scan rather
    // than being stepped off 250 ms later. A listening one swaps with the main
    // receiver rather than replacing it — see selectVfo.
    const pick = (id) => { scan.stop(); selectVfo(radio, id); };

    // The main receiver's sound is the Audio panel's volume and mute — the same
    // ones, not a copy — so that turning it down here and there is one setting.
    // Its side of the stereo field is stored with the VFOs, like the others'.
    const audio = radio.audio || { volume: 1, muted: false };
    const mainThreshold = radio.squelch && radio.squelch.enabled ? radio.squelch.threshold : null;
    const mainLive = () => {
        const m = radio.meters && radio.meters.current;
        return m ? { snr: m.snr, squelchOpen: m.squelchOpen } : null;
    };
    const sound = (v) => {
        if (v.active) {
            return {
                out: listenOf(vfos, v.id).out,
                place: listenOf(vfos, v.id).place,
                pan: snap.mainPan,
                vol: audio.volume,
                muted: audio.muted,
                live: mainLive(),
                setVolume: (x) => radio.actions.setVolume(x),
                setMuted: (on) => radio.actions.setMuted(on),
                setWidth: (w) => radio.actions.setBandwidth(...edgesForWidth(tuning.mode, w, tuning)),
                threshold: mainThreshold,
                sqOwn: false,
                setSquelch: (x) => radio.actions.setSquelch(x),
                autoSquelch: () => radio.actions.autoSquelch(),
            };
        }
        const l = listenOf(vfos, v.id);
        const live = snap.vfos[v.id] || null;
        return {
            out: l.out,
            place: l.place,
            pan: live ? live.pan : null,
            vol: l.vol,
            muted: l.muted,
            live,
            setVolume: (x) => subs.setVolume(v.id, x),
            setMuted: (on) => subs.setMuted(v.id, on),
            // From the filter it is playing with, so a VFO with a shift of its
            // own keeps it.
            setWidth: (w) => {
                touchVfo(v.id);
                subs.setFilter(v.id, edgesForWidth(v.rawMode, w, { bandwidthLow: v.low, bandwidthHigh: v.high }));
            },
            matchFilter: () => subs.setFilter(v.id, null),
            // The stored setting, not the engine's: the slider moves at once.
            threshold: listenThreshold(l, mainThreshold).threshold,
            sqOwn: listenThreshold(l, mainThreshold).own,
            setSquelch: (x) => { touchVfo(v.id); subs.setSquelch(v.id, x <= SQUELCH_MIN ? 'off' : x); },
            autoSquelch: () => { touchVfo(v.id); subs.autoSquelch(v.id); },
            matchSquelch: () => subs.setSquelch(v.id, null),
        };
    };
    const mainWidth = Math.abs((tuning.bandwidthHigh || 0) - (tuning.bandwidthLow || 0));
    const setOut = (id, out) => { touchVfo(id); subs.setOutput(id, out); };

    // The VFOs with a place to stand: heard, not refused, and not IQ, whose left
    // and right are I and Q. None until the spread has been worked out.
    const placed = !(in3d && head === 'ready' && anyListening) ? [] : rows
        .filter((v) => (v.active || v.listening) && !isIQ(v.rawMode))
        .map((v) => {
            const { pan, place, live } = sound(v);
            if (pan == null || (live && live.refused)) return null;
            return {
                id: v.id,
                colour: v.active ? 'var(--accent)' : vfoColour(v.id),
                ink: v.active ? 'var(--accent-ink)' : undefined,
                mode: v.rawMode,
                place: placeFor({ pan, place, mode: v.rawMode }),
                moved: !!place,
            };
        })
        .filter(Boolean);

    const rowButton = (v) => (
        <button
            key={multi ? undefined : v.id}
            type="button"
            className={`vfos__row${v.active ? ' is-active' : ''}${v.listening ? ' is-listening' : ''}`}
            aria-pressed={v.active}
            // An unused slot takes a copy of what is live rather than
            // doing nothing, which is what the Receiver panel's
            // buttons do and what a radio does.
            title={v.active
                ? `VFO ${v.id} — in use`
                : v.listening
                    ? `Make VFO ${v.id} the main receiver — swaps with ${vfos.active}, which carries on playing`
                    : v.empty
                        ? `Switch to VFO ${v.id} — unused, so it takes the current settings`
                        : `Switch to VFO ${v.id}`}
            onClick={() => pick(v.id)}
        >
            {/* Every row emits the same cells, whether or not it
                has anything to put in them. Rendering a cell only
                when it has content lets the ones after it slide
                along: a VFO outside a ham band has no band to show,
                so its mode and filter width ended up somewhere the
                rows above and below did not have them, and four
                frequencies that cannot be read down a column are the
                one thing this panel exists to avoid. */}
            {/* A VFO being heard wears its colour on its letter — the
                same one its passband and marker carry on the spectrum —
                so a row and a passband can be matched without reading
                either. Only while heard: a parked VFO is not on the
                spectrum in that colour, and the letter is not a key to
                anything. */}
            <span
                className={`vfos__id${v.listening || (v.active && anyListening) ? ' vfos__badge' : ''}`}
            >
                {v.id}
            </span>
            <span className={`vfos__freq${v.empty ? ' is-empty' : ''}`}>
                {v.empty ? 'unused' : formatHz(v.frequency)}
            </span>
            <span className="vfos__mode">{v.empty ? '' : v.mode}</span>
            {/* The filter width and the band qualify the frequency
                rather than being it, so they are what a cut-down
                view drops first. */}
            {!minimal && <span className="vfos__width">{v.empty ? '' : v.width}</span>}
            {!minimal && <span className="vfos__band">{v.empty ? '' : (v.band || '')}</span>}
            {v.active && anyListening && <span className="vfos__main">MAIN</span>}
        </button>
    );

    // "Hear this one as well". Never disabled for one already playing — it
    // must always be possible to stop — and otherwise disabled, not hidden, at
    // the limit or in IQ, with the reason as its tooltip. aria-disabled rather
    // than `disabled` so the tooltip still shows and the button can still be
    // focused to read it.
    const speaker = (v) => {
        const blocked = !canListen
            ? LISTEN_IQ_REASON
            : !v.listening && full
                ? `${extras} of ${spare} in use on this receiver`
                : null;
        return (
            <button
                type="button"
                className={`vfos__spk${v.listening ? ' is-on' : ''}${blocked ? ' is-disabled' : ''}`}
                aria-pressed={v.listening}
                aria-disabled={!!blocked}
                aria-label={`Listen to VFO ${v.id} at the same time`}
                title={blocked
                    || (v.listening
                        ? `Stop listening to VFO ${v.id}`
                        : v.empty
                            ? `Listen to VFO ${v.id} at the same time — unused, so it starts where the receiver is`
                            : `Listen to VFO ${v.id} at the same time as ${vfos.active}`)}
                // Its own act, never the row's: it sits beside the row rather
                // than in it, and stops here in case it is ever nested.
                onClick={(e) => {
                    if (e && e.stopPropagation) e.stopPropagation();
                    if (blocked) return;
                    if (!v.listening) touchVfo(v.id);
                    subs.setListening(v.id, !v.listening);
                }}
            >
                <Icon.Volume size={14} />
            </button>
        );
    };

    // "Show this one's spectrum as well" — a tile of its own. The same shape as
    // the speaker beside it and the same rules for being disabled: never while
    // on, so it can always be switched off.
    const spectrumButton = (v) => {
        const { on, blocked, title } = spectrumToggle(vfos, v, specLimit);
        return (
            <button
                type="button"
                className={`vfos__spk vfos__spec${on ? ' is-on' : ''}${blocked ? ' is-disabled' : ''}`}
                style={{ '--vfo-colour': v.active ? 'var(--accent)' : vfoColour(v.id) }}
                aria-pressed={on}
                aria-disabled={!!blocked}
                aria-label={`Show VFO ${v.id}'s spectrum`}
                title={title}
                onClick={(e) => {
                    if (e && e.stopPropagation) e.stopPropagation();
                    if (blocked) return;
                    setVfoSpectrum(v.id, !on);
                }}
            >
                <Icon.ViewSpectrum size={14} />
            </button>
        );
    };

    // The second line of the expanded view, in two rows: how the VFO is heard
    // (where, whether, how loud), then what it lets through (squelch and
    // filter width) — two sliders side by side, so the rows of four VFOs line
    // up in columns. On a narrow dock the pair wraps, one slider to a row.
    const soundLine = (v, s, note, refused) => {
        const snr = s.live && s.live.snr != null ? s.live.snr : null;
        const open = !!(s.live && s.live.squelchOpen);
        const sqText = sqLabel(s.threshold);
        const mainSq = sqLabel(mainThreshold);
        const width = Math.abs(v.high - v.low);
        const max = maxFilterWidth(v.active ? tuning.mode : v.rawMode);
        // IQ has neither: no squelch, and the filter is the whole stream.
        const iq = isIQ(v.active ? tuning.mode : v.rawMode);
        const widthText = formatFilterWidth(0, width);
        const mainWidthText = formatFilterWidth(0, mainWidth);
        const main = v.active;
        return (
            <div className="vfos__ctl">
                <div className="vfos__ctl-row">
                    <OutButtons id={v.id} out={in3d && s.place ? null : s.out} pan={s.pan} in3d={in3d} onChange={(o) => setOut(v.id, o)} />
                    <button
                        type="button"
                        className={`vfos__mute${s.muted ? ' is-on' : ''}`}
                        aria-pressed={s.muted}
                        aria-label={`Mute VFO ${v.id}`}
                        title={s.muted ? `Unmute VFO ${v.id}` : `Mute VFO ${v.id}`}
                        onClick={() => s.setMuted(!s.muted)}
                    >
                        {s.muted ? <Icon.Mute size={14} /> : <Icon.Volume size={14} />}
                    </button>
                    <span className="vfos__vol" title={`VFO ${v.id} volume: ${Math.round(s.vol * 100)}`}>
                        <Slider
                            value={Math.round(s.vol * 100)}
                            min={0}
                            max={100}
                            disabled={s.muted}
                            onChange={(x) => s.setVolume(x / 100)}
                        />
                    </span>
                </div>
                <div className="vfos__ctl-row">
                    <Knob
                        kind="squelch"
                        id={v.id}
                        label="SQ"
                        title={iq ? `VFO ${v.id}: no squelch in IQ` : [
                            main
                                ? `VFO ${v.id} squelch: ${sqText}`
                                : s.sqOwn
                                    ? `VFO ${v.id} squelch: ${sqText} (${vfos.active} ${mainSq})`
                                    : `VFO ${v.id} squelch: ${sqText}, the same as ${vfos.active}'s`,
                            snr == null ? 'no signal reading yet' : `SNR ${snr.toFixed(1)} dB${s.threshold == null ? '' : `, ${open ? 'open' : 'closed'}`}`,
                        ].join(' — ')}
                        slider={{
                            value: s.threshold == null ? SQUELCH_MIN : s.threshold,
                            min: SQUELCH_MIN,
                            max: SQUELCH_MAX,
                            step: SQUELCH_STEP,
                            disabled: iq,
                            onChange: s.setSquelch,
                            // The live SNR on the track, in the gate's colour:
                            // the row's meter and its squelch state in one.
                            marker: snr,
                            markerTone: s.threshold != null && !open ? 'closed' : 'open',
                        }}
                        value={sqLabel(s.threshold, false)}
                        own={!iq && !main && s.sqOwn}
                        same={!main}
                        reset={{
                            aria: `VFO ${v.id}: match ${vfos.active}'s squelch`,
                            title: `Set to ${vfos.active}'s squelch (${mainSq})`,
                            onClick: s.matchSquelch,
                        }}
                        extra={(
                            <button
                                type="button"
                                className="vfos__auto"
                                aria-label={`VFO ${v.id}: set the squelch automatically`}
                                title={`Set VFO ${v.id}'s squelch just above the noise it is hearing`}
                                disabled={iq || snr == null}
                                onClick={(e) => { e.stopPropagation(); s.autoSquelch(); }}
                            >
                                Auto
                            </button>
                        )}
                    />
                    <Knob
                        kind="bw"
                        id={v.id}
                        label="BW"
                        title={iq ? `VFO ${v.id}: IQ is the whole ${widthText} stream` : main
                            ? `VFO ${v.id} filter width: ${widthText}`
                            : v.ownFilter
                                ? `VFO ${v.id} filter width: ${widthText} (${vfos.active} ${mainWidthText}) — or drag its passband edge on the spectrum`
                                : `VFO ${v.id} filter width: ${widthText}, the same as ${vfos.active}'s — or drag its passband edge on the spectrum`}
                        slider={{
                            value: Math.max(FILTER_WIDTH_MIN, Math.min(max, Math.round(width))),
                            min: FILTER_WIDTH_MIN,
                            max,
                            step: FILTER_WIDTH_STEP,
                            disabled: iq,
                            onChange: s.setWidth,
                            // Main's width on the track, so how the two compare
                            // shows without reading either number.
                            marker: main ? null : mainWidth,
                        }}
                        value={widthText}
                        own={!iq && !main && v.ownFilter}
                        same={!main}
                        reset={{
                            aria: `VFO ${v.id}: match ${vfos.active}'s filter`,
                            title: `Set to ${vfos.active}'s filter (${mainWidthText})`,
                            onClick: s.matchFilter,
                        }}
                    />
                </div>
                {note && <span className={`vfos__note${refused ? ' is-refused' : ''}`}>{note}</span>}
            </div>
        );
    };

    const item = (v) => {
        const heard = v.listening || (v.active && anyListening);
        const s = heard ? sound(v) : null;
        const live = v.active ? null : snap.vfos[v.id] || null;
        const note = listenNote(v, live);
        const refused = !!(live && live.refused);
        // Main takes the accent it already wears; a listening VFO its colour.
        const colour = v.active ? 'var(--accent)' : vfoColour(v.id);
        return (
            <div
                key={v.id}
                className={`vfos__item${heard ? ' is-heard' : ''}${refused ? ' is-refused' : ''}`}
                style={heard ? { '--vfo-colour': colour } : undefined}
            >
                <div className="vfos__line">
                    {rowButton(v)}
                    {v.active ? <span className="vfos__ctl-gap" /> : speaker(v)}
                    {tileGrid && spectrumButton(v)}
                    {/* Compact: the same answers in one line — the meter for
                        a VFO beside the main one, and where each is heard. */}
                    {minimal && v.listening && <MiniMeter live={live} title={refused ? note : null} />}
                    {minimal && heard && (
                        <OutButtons id={v.id} out={in3d && s.place ? null : s.out} pan={s.pan} in3d={in3d} short onChange={(o) => setOut(v.id, o)} />
                    )}
                </div>
                {!minimal && heard && soundLine(v, s, note, refused)}
            </div>
        );
    };

    return (
        <div className="stack stack--tight">
            {/* The two things a row offers, said once rather than learned by
                accident: clicking it goes there, the speaker plays it as well. */}
            {canListen && (
                <div className="vfos__hint">
                    <span className="vfos__hint-text">
                        Click a VFO to switch · <Icon.Volume size={12} /> to listen at the same time
                        {tileGrid && <> · <Icon.ViewSpectrum size={12} /> to see its spectrum</>}
                    </span>
                    <button
                        type="button"
                        className={`vfos__3d${in3d ? ' is-on' : ''}`}
                        aria-pressed={in3d}
                        title={in3d
                            ? 'Each VFO playing is placed around you. Headphones only. Click for plain left and right'
                            : 'Place each VFO playing somewhere around you, instead of panning it left or right. Headphones only'}
                        onClick={() => setPlaced3d(!in3d)}
                    >
                        3D
                    </button>
                    <span className="vfos__hint-count" title={`Up to ${spare} VFO${spare === 1 ? '' : 's'} can play beside the main one on this receiver`}>
                        {extras} of {spare} extra
                    </span>
                </div>
            )}
            {canListen && in3d && head === 'failed' && (
                <div className="vfos__note is-refused">
                    {'The 3D sound data did not load, so VFOs are playing left and right. Switch 3D off and on to try again.'}
                </div>
            )}
            {!minimal && placed.length > 0 && (
                <PlaceView
                    vfos={placed}
                    onMove={(id, place, how) => { touchVfo(id); subs.setPlace(id, place, how); }}
                    onReset={() => setVfos(withoutPlaces(getVfos()))}
                />
            )}
            <div className={`vfos${scan.scanning ? ' is-scanning' : ''}${multi && minimal ? ' is-compact' : ''}`}>
                {multi ? rows.map(item) : rows.map(rowButton)}
            </div>
            {/* Stepping the VFOs on a timer until something is heard. Above the
                copy row because it acts on all four, which is what this panel
                is; the copy row acts on one. */}
            <div className="vfos__scan">
                <button
                    type="button"
                    className={`vfos__scan-btn${scan.scanning ? ' is-scanning' : ''}`}
                    aria-pressed={scan.scanning}
                    disabled={!scan.scanning && !!scan.blocked}
                    title={scan.scanning
                        ? 'Stop scanning'
                        : scan.blocked || `Step through the VFOs every ${SCAN_DWELL_MS} ms — longer where the mode changes — and stop on the first one the squelch opens on`}
                    onClick={scan.toggle}
                >
                    {scan.scanning ? 'Scanning' : 'Scan'}
                </button>
                <span className="vfos__scan-note">
                    {scan.blocked || (scan.scanning ? 'Stops on a signal' : `${scan.ids.length} VFOs, ${SCAN_DWELL_MS} ms each`)}
                </span>
            </div>
            {/* Sending the current settings somewhere, as opposed to going
                there — which is what clicking a row does. The two are easy to
                confuse and the mistake is expensive, so the direction is spelled
                out rather than left to an icon: "Copy A to" and then the VFOs
                that are not A. */}
            {!minimal && (
                <div className="vfos__copy">
                    <span className="vfos__copy-label">Copy {vfos.active} to</span>
                    {VFO_IDS.filter((id) => id !== vfos.active).map((id) => (
                        <button
                            key={id}
                            type="button"
                            className="vfos__copy-btn"
                            title={`Put the current frequency, mode and filter into VFO ${id}, and stay on ${vfos.active}`}
                            onClick={() => copyVfo(radio, id)}
                        >
                            {id}
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}
