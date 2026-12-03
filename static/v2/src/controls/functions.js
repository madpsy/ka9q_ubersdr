// The mappable-function catalogue, and the one place a control-surface event
// turns into a radio action.
//
// v1 ships this switch statement twice — once in the FlexControl extension and
// once in MIDI Control — as two near-identical copies that both reach into the
// v1 sliders by element id to discover their ranges (`bandwidth-low`.min and
// friends). There is one copy here and it goes through the same `actions` every
// other panel uses, so a mapped control and a click on screen take the same
// path.
//
// Hardware is normalised by its source into one of three events, so a function
// never has to care whether a dial, a fader or a button drove it:
//
//   { kind: 'relative', delta }   signed detents — encoder, jog dial
//   { kind: 'absolute', value }   0..1 — a fader or pot resting somewhere
//   { kind: 'trigger' }           a button going down
//
// Each function declares what it `accepts`. Learn mode uses that to refuse a
// pairing that cannot work — mapping a fader to "Next mode" would otherwise
// look mapped and do nothing.
//
// A function that switches something on and off may also say whether it is on
// now, as `lit(ctx)`. That is for a surface with lamps on its buttons — the
// RC-28's F1 and F2 — so the button for the tuning lock is lit while the lock
// is. Only where the answer is plain: "Next mode" has no on, "USB" does.

import {
    MODES, MODE_BY_ID, bandwidthLimits, isIQ, maxFilterWidth,
    defaultEdges, edgesForShift, filterShift,
    SQUELCH_MIN, SQUELCH_MAX, SQUELCH_STEP, SQUELCH_DEFAULT_ON, squelchEnabled,
    MIN_FREQ, MAX_FREQ, TUNING_STEPS,
} from '../radio/constants.js';
import { bandsInRange } from '../lib/bands.js';
import {
    VFO_IDS, getVfos, isListening, listenOf, listenVfo, listeningVfos, selectVfo, setVfoListen,
    stepVfo,
} from '../lib/vfos.js';
import { getVfoLimit } from '../radio/session.js';
import {
    NB_THRESHOLD_MAX, NB_THRESHOLD_MIN, NB_THRESHOLD_STEP, NB_WIDTH_MAX, NB_WIDTH_MIN, NB_WIDTH_STEP,
} from '../lib/noiseBlanker.js';
import { NR_RANGES } from '../lib/nr.js';
import { rmModeSupported } from '../lib/rmnoise.js';
import {
    boolValue, computeStep, controlKind, formatParamName, isInt, parseEnum, runtimeParams,
} from '../lib/dsp.js';
import { announceSettings, setAnnounceSettings } from '../lib/announce.js';
import { requestFreqEntry } from '../lib/freqEntry.js';
import {
    antennaGround, antennaSelect, antennaStep, rotatorCommand, rotatorStep,
} from './hardware.js';

// Band entry points. These are the digital-mode watering holes rather than the
// band edges, which is what v1 uses and what makes a band button useful: you
// land where there is something to hear.
export const BAND_FREQS = {
    band_160m: 1900000,
    band_80m: 3573000,
    band_60m: 5357000,
    band_40m: 7074000,
    band_30m: 10136000,
    band_20m: 14074000,
    band_17m: 18100000,
    band_15m: 21074000,
    band_12m: 24915000,
    band_10m: 28074000,
    // Only offered where the receiver reaches it — see bandReachable.
    band_6m: 50313000,
};

// Cycled in the order the mode selector shows them, so "next mode" walks the
// UI rather than a second order nothing else agrees with.
//
// IQ is the exception: it sits last in that list, so a knob walking off the end
// of CW-U would land in a mode with no demodulated audio, no filters and a
// confirmation dialog a knob cannot answer. It stays reachable by name — the
// per-mode `mode_iq` function below is still generated from MODES — so a button
// can be mapped to it deliberately. Only the blind walk skips it.
const MODE_CYCLE = MODES.filter((m) => !isIQ(m.id)).map((m) => m.id);

const REL = 'relative';
const ABS = 'absolute';
const TRIG = 'trigger';

const PRESS = [TRIG, REL];        // a detent counts as a press for one-shot actions
const CONTINUOUS = [REL, ABS, TRIG];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Signed detents for this event. An absolute control has no direction of its
// own, so it is treated as a single step forward — which is what a pad or a
// button wired as a CC ends up sending.
function detents(ev) {
    if (ev.kind === REL) return ev.delta || 0;
    return 1;
}

// Maps an event onto a numeric range: absolute controls address it directly,
// relative ones walk it by `step` per detent from where the value is now.
function toRange(ev, current, min, max, step) {
    if (ev.kind === ABS) return min + clamp(ev.value, 0, 1) * (max - min);
    return clamp(current + step * detents(ev), min, max);
}

// A group of functions, in the order the learn dropdown lists them.
function group(name, items) {
    return items.map((f) => ({ group: name, ...f }));
}

const FREQUENCY = group('Frequency', [
    // Encoders are relative by definition; an absolute fader sweeping the whole
    // HF spectrum is not a control anyone wants, so they do not accept one.
    ...[10, 100, 500, 1000, 10000].map((hz) => ({
        id: `freq_enc_${hz === 1000 ? '1k' : hz === 10000 ? '10k' : hz}`,
        label: `Encoder (${hz >= 1000 ? `${hz / 1000} kHz` : `${hz} Hz`} steps)`,
        accepts: [REL, TRIG],
        encoder: true,
        repeat: true,
        run: (ev, ctx) => ctx.actions.nudge(hz * detents(ev)),
    })),
    {
        // The Receiver panel's ± as an encoder: its step (per mode), snapped to
        // its grid by the same stepBy the buttons use, so a knob and the
        // buttons can never disagree about how far one click goes.
        id: 'freq_rx_step',
        label: 'Encoder (Receiver panel step)',
        hint: 'the step chosen in the Receiver panel',
        accepts: [REL, TRIG],
        encoder: true,
        repeat: true,
        run: (ev, ctx) => {
            const n = detents(ev);
            if (!n) return;
            ctx.actions.stepBy(ctx.state().tuneStep || 500, n > 0 ? 1 : -1, Math.abs(n));
        },
    },
    // The Receiver panel's steps by value — what a step picker sends.
    ...TUNING_STEPS.map((hz) => ({
        id: `rx_step_${hz}`,
        label: `Receiver step ${hz >= 1000 ? `${hz / 1000} kHz` : `${hz} Hz`}`,
        accepts: PRESS,
        run: (ev, ctx) => { if (ctx.setTuneStep) ctx.setTuneStep(hz, ctx.state().tuning.mode); },
        lit: (ctx) => ctx.state().tuneStep === hz,
    })),
    {
        // Walks the Receiver panel's own step list, a click at a time, and
        // records it for the mode the way its dropdown does.
        id: 'rx_step_dial',
        label: 'Receiver step (dial)',
        hint: 'larger clockwise, smaller anticlockwise',
        accepts: [REL],
        encoder: true,
        run: (ev, ctx) => {
            const n = detents(ev);
            if (!n || !ctx.setTuneStep) return;
            const cur = ctx.state().tuneStep;
            let i = TUNING_STEPS.indexOf(cur);
            if (i < 0) i = TUNING_STEPS.findIndex((s) => s >= cur);
            if (i < 0) i = TUNING_STEPS.length - 1;
            const next = TUNING_STEPS[clamp(i + Math.sign(n), 0, TUNING_STEPS.length - 1)];
            ctx.setTuneStep(next, ctx.state().tuning.mode);
        },
    },
    // The same walk a press at a time, for a pair of buttons — the TM-2's F5
    // and F6, which ELAD's own software gives to the step. Stops at either end
    // rather than wrapping: a step that jumps from 100 kHz back to 1 Hz on one
    // press too many is a surprise in the middle of tuning.
    {
        id: 'rx_step_next',
        label: 'Receiver step larger',
        accepts: PRESS,
        run: (ev, ctx) => stepTuneStep(ctx, +1),
    },
    {
        id: 'rx_step_prev',
        label: 'Receiver step smaller',
        accepts: PRESS,
        run: (ev, ctx) => stepTuneStep(ctx, -1),
    },
    {
        id: 'freq_step_up',
        label: 'Step up',
        hint: 'by the panel’s step size',
        accepts: PRESS,
        repeat: true,
        run: (ev, ctx) => ctx.actions.nudge(ctx.stepHz),
    },
    {
        id: 'freq_step_down',
        label: 'Step down',
        hint: 'by the panel’s step size',
        accepts: PRESS,
        repeat: true,
        run: (ev, ctx) => ctx.actions.nudge(-ctx.stepHz),
    },
    {
        // v1's F key: the top bar's readout becomes a box with the frequency in
        // it, selected, so a number typed straight in replaces it. The one
        // function here that does not touch the receiver — see lib/freqEntry.js.
        //
        // A button and nothing else. `PRESS` counts an encoder detent as a press,
        // and a dial that opened a text box on the first click of the wheel would
        // then be typing into it.
        id: 'freq_entry',
        label: 'Type a frequency',
        hint: 'opens the box in the top bar',
        accepts: [TRIG],
        run: () => requestFreqEntry(),
    },
    {
        // The padlock above the waterfall, on a button.
        //
        // Worth mapping precisely because it guards the thing a control surface
        // is most likely to knock: a dial that lives under somebody's hand is
        // one elbow away from retuning a receiver that was left on a frequency
        // on purpose. Throwing it says so on screen — see lib/tuneLock.js —
        // which matters more here than it does for the padlock itself, since
        // nobody watching the page pressed anything.
        //
        // It holds frequency, mode and filter and nothing else: volume, squelch,
        // DSP and the spectrum view stay live, so the rest of a mapped surface
        // goes on working with the lock on.
        //
        // A press and not a position. A latching switch wired as a CC arrives
        // here as an absolute value, which runFunction turns into a press on the
        // way down and drops on the way up — so a switch throws the lock once
        // per flick, which is what a toggle should do.
        id: 'tune_lock_toggle',
        label: 'Tuning lock on/off',
        hint: 'holds frequency, mode and filter',
        accepts: PRESS,
        run: (ev, ctx) => ctx.actions.toggleTuneLock(),
        lit: (ctx) => !!ctx.state().locked,
    },
]);

// One place along the Receiver panel's step list, from the step in force (or
// the nearest one above it, if it is not on the list).
function stepTuneStep(ctx, dir) {
    if (!ctx.setTuneStep) return;
    const cur = ctx.state().tuneStep;
    let i = TUNING_STEPS.indexOf(cur);
    if (i < 0) i = TUNING_STEPS.findIndex((s) => s >= cur);
    if (i < 0) i = TUNING_STEPS.length - 1;
    const next = TUNING_STEPS[clamp(i + dir, 0, TUNING_STEPS.length - 1)];
    if (next !== cur) ctx.setTuneStep(next, ctx.state().tuning.mode);
}

const MODE = group('Mode', [
    ...MODES.map((m) => ({
        id: `mode_${m.id}`,
        label: m.label,
        accepts: PRESS,
        run: (ev, ctx) => ctx.actions.setMode(m.id),
        lit: (ctx) => ctx.state().tuning.mode === m.id,
    })),
    {
        id: 'mode_next',
        label: 'Next mode',
        accepts: PRESS,
        run: (ev, ctx) => cycleMode(ctx, +1),
    },
    {
        id: 'mode_prev',
        label: 'Previous mode',
        accepts: PRESS,
        run: (ev, ctx) => cycleMode(ctx, -1),
    },
]);

function cycleMode(ctx, dir) {
    const cur = ctx.state().tuning.mode;
    const i = MODE_CYCLE.indexOf(cur);
    const next = MODE_CYCLE[(i + dir + MODE_CYCLE.length) % MODE_CYCLE.length];
    ctx.actions.setMode(next);
}

const BAND = group('Band', [
    ...Object.entries(BAND_FREQS).map(([id, hz]) => ({
        id,
        band: id.slice(5),
        label: `${id.slice(5)} (${(hz / 1e6).toFixed(3)} MHz)`,
        accepts: PRESS,
        run: (ev, ctx) => ctx.actions.setFrequency(hz),
    })),
    // Up and down the bands this receiver reaches, landing where the band
    // buttons above do. Wraps, like the mode cycle: a band list has no "far
    // end" anyone is trying to reach.
    {
        id: 'band_next',
        label: 'Next band',
        accepts: PRESS,
        run: (ev, ctx) => stepBand(ctx, +1),
    },
    {
        id: 'band_prev',
        label: 'Previous band',
        accepts: PRESS,
        run: (ev, ctx) => stepBand(ctx, -1),
    },
]);

/**
 * The band `dir` along from `hz`, among `bands` ([name, low, high], in order):
 * from inside a band, the next one; from between two, the next one that way.
 * Wraps at either end. Null with no bands at all.
 */
export function nextBand(bands, hz, dir) {
    const n = bands.length;
    if (!n) return null;
    const inside = bands.findIndex(([, lo, hi]) => hz >= lo && hz <= hi);
    let i;
    if (inside >= 0) {
        i = (inside + dir + n) % n;
    } else if (dir > 0) {
        i = bands.findIndex(([, lo]) => lo > hz);
        if (i < 0) i = 0;
    } else {
        i = -1;
        bands.forEach(([, , hi], k) => { if (hi < hz) i = k; });
        if (i < 0) i = n - 1;
    }
    return bands[i][0];
}

function stepBand(ctx, dir) {
    const name = nextBand(bandsInRange(MIN_FREQ, MAX_FREQ), ctx.state().tuning.frequency, dir);
    const hz = name && BAND_FREQS[`band_${name}`];
    if (hz) ctx.actions.setFrequency(hz);
}

const AUDIO = group('Audio', [
    {
        id: 'volume_set',
        label: 'Volume',
        accepts: CONTINUOUS,
        run: (ev, ctx) => {
            const v = toRange(ev, ctx.state().audio.volume, 0, 1, 0.01);
            ctx.actions.setVolume(Math.round(v * 100) / 100);
        },
    },
    {
        id: 'mute_toggle',
        label: 'Mute toggle',
        accepts: PRESS,
        run: (ev, ctx) => ctx.actions.toggleMute(),
        lit: (ctx) => !!ctx.state().audio.muted,
    },
    {
        // The passband edges are clamped to the mode's own limits rather than a
        // slider's DOM attributes — the limits move with the mode, and reading
        // them from `bandwidthLimits` is what the sliders themselves do.
        id: 'bw_low',
        label: 'Passband — low edge',
        accepts: CONTINUOUS,
        run: (ev, ctx) => {
            const { tuning } = ctx.state();
            const l = bandwidthLimits(tuning.mode);
            const step = (l.max - l.min) * 0.02;
            const low = toRange(ev, tuning.bandwidthLow, l.min, l.max, step);
            ctx.actions.setBandwidth(Math.round(low), tuning.bandwidthHigh);
        },
    },
    {
        id: 'bw_high',
        label: 'Passband — high edge',
        accepts: CONTINUOUS,
        run: (ev, ctx) => {
            const { tuning } = ctx.state();
            const l = bandwidthLimits(tuning.mode);
            const step = (l.max - l.min) * 0.02;
            const high = toRange(ev, tuning.bandwidthHigh, l.min, l.max, step);
            ctx.actions.setBandwidth(tuning.bandwidthLow, Math.round(high));
        },
    },
    {
        // The slider's floor doubles as "off", so a fader swept to the bottom
        // opens the gate rather than muting everything — same as the panel.
        id: 'squelch_set',
        label: 'Squelch threshold',
        accepts: CONTINUOUS,
        run: (ev, ctx) => {
            const v = toRange(ev, ctx.state().squelch.value, SQUELCH_MIN, SQUELCH_MAX, SQUELCH_STEP * 2);
            ctx.actions.setSquelch(Math.round(v / SQUELCH_STEP) * SQUELCH_STEP);
        },
    },
    {
        id: 'squelch_toggle',
        label: 'Squelch on/off',
        accepts: PRESS,
        run: (ev, ctx) => {
            const sq = ctx.state().squelch;
            // Off is the floor; turning it back on restores a usable threshold
            // rather than the floor it would otherwise sit on.
            ctx.actions.setSquelch(squelchEnabled(sq.value) ? SQUELCH_MIN : SQUELCH_DEFAULT_ON);
        },
        lit: (ctx) => squelchEnabled(ctx.state().squelch.value),
    },
    {
        // Discrete steps, for a button or a key. `volume_set` is the same
        // control for something that has a position of its own; these are for
        // the things that do not.
        id: 'volume_up',
        label: 'Volume up',
        accepts: PRESS,
        repeat: true,
        run: (ev, ctx) => ctx.actions.setVolume(clamp(
            Math.round((ctx.state().audio.volume + 0.05) * 100) / 100, 0, 1,
        )),
    },
    {
        id: 'volume_down',
        label: 'Volume down',
        accepts: PRESS,
        repeat: true,
        run: (ev, ctx) => ctx.actions.setVolume(clamp(
            Math.round((ctx.state().audio.volume - 0.05) * 100) / 100, 0, 1,
        )),
    },
    {
        // Narrower and wider by 50 Hz, keeping the passband on the side of the
        // carrier its mode puts it — the same rule the Receiver panel's width
        // slider follows, so the two agree.
        id: 'bw_narrow',
        label: 'Filter narrower',
        accepts: PRESS,
        run: (ev, ctx) => nudgeWidth(ctx, -50),
    },
    {
        id: 'bw_widen',
        label: 'Filter wider',
        accepts: PRESS,
        run: (ev, ctx) => nudgeWidth(ctx, 50),
    },
    {
        // The Receiver panel's shift slider on a knob: the passband moves and
        // keeps its width, by the same convention the slider uses
        // (filterShift / edgesForShift), so the two never disagree. 50 Hz a
        // detent, like the width functions above.
        id: 'bw_shift',
        label: 'Passband shift',
        accepts: [REL],
        encoder: true,
        run: (ev, ctx) => {
            const n = detents(ev);
            if (!n) return;
            const { tuning } = ctx.state();
            const shift = filterShift(tuning.mode, tuning.bandwidthLow, tuning.bandwidthHigh) + 50 * n;
            ctx.actions.setBandwidth(...edgesForShift(tuning.mode, shift, tuning).map(Math.round));
        },
    },
    {
        // The filter's reset button: the mode's own default edges.
        id: 'filter_reset',
        label: 'Filter reset',
        hint: 'the mode’s default passband',
        accepts: PRESS,
        run: (ev, ctx) => ctx.actions.setBandwidth(...defaultEdges(ctx.state().tuning.mode)),
    },
    {
        id: 'squelch_auto',
        label: 'Auto squelch',
        hint: 'set just above the current noise',
        accepts: PRESS,
        run: (ev, ctx) => ctx.actions.autoSquelch(),
    },
]);

// Widen or narrow the passband about the carrier, as its mode has it: upward
// for USB, downward for LSB, both ways for the symmetric modes. Same shape as
// ReceiverPanel's width slider, and clamped to the mode's own limits.
function nudgeWidth(ctx, by) {
    const { tuning } = ctx.state();
    const l = bandwidthLimits(tuning.mode);
    const width = Math.abs(tuning.bandwidthHigh - tuning.bandwidthLow);
    const next = clamp(width + by, 100, maxFilterWidth(tuning.mode));
    if (l.sideband === 'lower') ctx.actions.setBandwidth(tuning.bandwidthHigh - next, tuning.bandwidthHigh);
    else if (l.sideband === 'upper') ctx.actions.setBandwidth(tuning.bandwidthLow, tuning.bandwidthLow + next);
    else ctx.actions.setBandwidth(-next / 2, next / 2);
}

const ANNOUNCE = group('Announcements', [
    {
        id: 'announce_toggle',
        label: 'Announcements on/off',
        hint: 'spoken frequency and mode',
        accepts: PRESS,
        run: () => setAnnounceSettings({ enabled: !announceSettings().enabled }),
        lit: () => !!announceSettings().enabled,
    },
]);

const SPECTRUM = group('Spectrum', [
    {
        id: 'zoom_in',
        label: 'Zoom in',
        accepts: PRESS,
        run: (ev, ctx) => ctx.actions.zoomIn(ctx.state().tuning.frequency),
    },
    {
        id: 'zoom_out',
        label: 'Zoom out',
        accepts: PRESS,
        run: (ev, ctx) => ctx.actions.zoomOut(ctx.state().tuning.frequency),
    },
    {
        // One function for a dial: turn it either way to zoom. Steps are applied
        // one at a time because each is a halving or a doubling — see the zoom
        // ladder note in the README.
        id: 'zoom_dial',
        label: 'Zoom (dial)',
        accepts: [REL],
        encoder: true,
        run: (ev, ctx) => {
            const hz = ctx.state().tuning.frequency;
            const n = Math.min(4, Math.abs(detents(ev)));
            for (let i = 0; i < n; i += 1) {
                if (detents(ev) > 0) ctx.actions.zoomIn(hz);
                else ctx.actions.zoomOut(hz);
            }
        },
    },
    {
        id: 'spectrum_center',
        label: 'Centre on tuned',
        accepts: PRESS,
        run: (ev, ctx) => ctx.actions.centerOnTuned(),
    },
    {
        // A drag, in the surface's own units: `delta` is how far it moved out of
        // 360 (a whole width = the whole span), the way the Dial reports it.
        // Dragging right brings lower frequencies into view, as on the page.
        id: 'spectrum_pan',
        label: 'Pan spectrum (drag)',
        accepts: [REL],
        encoder: true,
        run: (ev, ctx) => {
            const n = detents(ev);
            if (n && ctx.actions.panSpectrum) ctx.actions.panSpectrum(-n / 360);
        },
    },
    {
        // A tap on a surface's own picture of the spectrum: `delta` is where,
        // -127 (left edge) .. +127 (right edge) of the view. Tunes there,
        // snapped to the Receiver panel's step.
        id: 'spectrum_tune_at',
        label: 'Tune to tapped point',
        accepts: [REL],
        run: (ev, ctx) => {
            if (!ctx.actions.tuneInView) return;
            ctx.actions.tuneInView(detents(ev) / 256, ctx.state().tuneStep || 500);
        },
    },
    {
        id: 'spectrum_reset',
        label: 'Reset zoom',
        accepts: PRESS,
        run: (ev, ctx) => ctx.actions.resetSpectrum(),
    },
]);

// The four VFOs, the same ones the Receiver panel's A B C D buttons switch.
// Each holds a frequency, a mode, a passband and the spectrum zoom, and
// switching stores what is live into the one being left — so a control mapped
// here is a real VFO switch, not a memory recall.
//
// `radioOf` is the shape lib/vfos.js wants. The control facade keeps `view`
// alongside the rest of the receiver state precisely for this.
const radioOf = (ctx) => ({
    tuning: ctx.state().tuning,
    view: ctx.state().view,
    // A swap hands squelches over with the roles (lib/vfos.js swapVfo).
    squelch: ctx.state().squelch,
    actions: ctx.actions,
});

const VFO = group('VFO', [
    ...VFO_IDS.map((id) => ({
        id: `vfo_${id.toLowerCase()}`,
        label: `VFO ${id}`,
        accepts: PRESS,
        run: (ev, ctx) => selectVfo(radioOf(ctx), id),
    })),
    {
        id: 'vfo_next',
        label: 'Next VFO',
        accepts: PRESS,
        run: (ev, ctx) => stepVfo(radioOf(ctx), +1),
    },
    {
        id: 'vfo_prev',
        label: 'Previous VFO',
        accepts: PRESS,
        run: (ev, ctx) => stepVfo(radioOf(ctx), -1),
    },
    {
        // v1's one VFO function, and the reason `vfo_ab_toggle` is no longer
        // retired: with four slots the A/B swap of a real radio is one press
        // that ignores C and D, which is what the old mapping meant.
        id: 'vfo_toggle_ab',
        label: 'VFO A/B toggle',
        accepts: PRESS,
        // Read through the store rather than remembered here, so a switch made
        // from the panel or the spectrum's right-click menu is the one this
        // toggles away from.
        run: (ev, ctx) => selectVfo(radioOf(ctx), getVfos().active === 'A' ? 'B' : 'A'),
    },
    // Listening to a VFO alongside the main receiver, where the server allows
    // more than one stream (session.js getVfoLimit). Offered on every receiver
    // all the same, so a mapping carried to one with a single VFO reads as
    // itself; there it simply finds nothing it may do, which is what
    // listenVfo's limit check answers.
    ...VFO_IDS.map((id) => ({
        id: `listen_${id.toLowerCase()}`,
        label: `Listen to VFO ${id}`,
        accepts: PRESS,
        run: (ev, ctx) => listenVfo(radioOf(ctx), id, !isListening(getVfos(), id), getVfoLimit()),
        lit: () => isListening(getVfos(), id),
    })),
    {
        // The swap a listening VFO's row does on a click: it becomes the main
        // receiver and the one you were on carries on listening. Stepped
        // through the listening ones in A–D order from the one you are on, so
        // repeated presses go round all of them.
        id: 'listen_swap_next',
        label: 'Swap to next listening VFO',
        accepts: PRESS,
        run: (ev, ctx) => {
            const next = nextListeningVfo(getVfos());
            return next ? selectVfo(radioOf(ctx), next) : false;
        },
    },
    {
        // One press to silence every VFO being heard alongside the main one and
        // keep only the main receiver, and the same press to bring them back —
        // without dropping their streams, so they return at once.
        id: 'listen_mute_all',
        label: 'Mute listening VFOs',
        accepts: PRESS,
        run: () => muteAllListening(),
        lit: () => {
            const on = listeningVfos(getVfos());
            return on.length > 0 && on.every((v) => v.listen.muted);
        },
    },
]);

/**
 * The listening VFO after the active one, in A–D order and round the end, or
 * null when nothing is listening. Exported for the tests.
 */
export function nextListeningVfo(state) {
    const ids = listeningVfos(state).map((v) => v.id);
    if (!ids.length) return null;
    const from = VFO_IDS.indexOf(state.active);
    for (let i = 1; i <= VFO_IDS.length; i++) {
        const id = VFO_IDS[(from + i) % VFO_IDS.length];
        if (ids.includes(id)) return id;
    }
    return null;
}

/**
 * Mute every listening VFO, or unmute them all when they all already are.
 * Returns whether they are muted now. Exported for the tests.
 */
export function muteAllListening() {
    const on = listeningVfos(getVfos());
    if (!on.length) return false;
    const mute = !on.every((v) => listenOf(getVfos(), v.id).muted);
    for (const v of on) setVfoListen(v.id, { muted: mute });
    return mute;
}

// --- station hardware -------------------------------------------------------
//
// The rotator and the antenna switch, for the receivers that have them. Both
// are offered in the learn dropdown only where the server says they exist (see
// `catalogue`), but both stay resolvable everywhere so a mapping file carried
// between two receivers reads as itself rather than as an unknown id.

// A handful of steps rather than a bearing box: from a knob you turn the beam,
// you do not type 137 into it. 5° is a nudge onto a station, 15° walks it, and
// 45° is the eighth of a circle a beam heading is usually given in.
const ROT_STEPS = [5, 15, 45];

const ROTATOR = group('Rotator', [
    ...ROT_STEPS.flatMap((deg) => [
        {
            id: `rot_left_${deg}`,
            label: `Rotate left ${deg}°`,
            accepts: PRESS,
            needs: 'rotator',
            run: () => rotatorStep(-deg),
        },
        {
            id: `rot_right_${deg}`,
            label: `Rotate right ${deg}°`,
            accepts: PRESS,
            needs: 'rotator',
            run: () => rotatorStep(deg),
        },
    ]),
    {
        // Deliberately not rate limited by the dispatcher: detents accumulate
        // into one bearing a second inside controls/hardware.js, and a throttle
        // here would drop the surplus, which is most of the turn.
        id: 'rot_dial',
        label: 'Rotate (dial)',
        hint: '5° per detent',
        accepts: [REL],
        encoder: true,
        needs: 'rotator',
        run: (ev) => rotatorStep(5 * detents(ev)),
    },
    {
        id: 'rot_stop',
        label: 'Stop the rotator',
        accepts: PRESS,
        needs: 'rotator',
        run: () => rotatorCommand('stop'),
    },
]);

// The switch takes 1–10 antennas and the server names them. All ten ids exist
// so a mapping made on one receiver still reads on another; `catalogue` offers
// only the ones this switch has, under the operator's own labels.
const ANT_MAX = 10;

function antennaGroup(hw) {
    const count = hw && hw.antenna ? hw.antenna.count : ANT_MAX;
    const labels = (hw && hw.antenna && hw.antenna.labels) || [];
    const items = [
        {
            id: 'ant_next',
            label: 'Next antenna',
            accepts: PRESS,
            needs: 'antenna',
            run: () => antennaStep(+1),
        },
        {
            id: 'ant_prev',
            label: 'Previous antenna',
            accepts: PRESS,
            needs: 'antenna',
            run: () => antennaStep(-1),
        },
        {
            id: 'ant_ground',
            label: 'Ground all antennas',
            accepts: PRESS,
            needs: 'antenna',
            run: () => antennaGround(),
        },
    ];
    for (let n = 1; n <= count; n += 1) {
        const named = labels[n - 1];
        items.push({
            id: `ant_select_${n}`,
            label: named && named !== `Antenna ${n}` ? `${n} — ${named}` : `Antenna ${n}`,
            accepts: PRESS,
            needs: 'antenna',
            run: () => antennaSelect(n),
        });
    }
    return group('Antenna', items);
}

// Noise reduction is schema-driven — the server publishes which filters it has
// and v2 hardcodes none of them (see the DSP note in the README). So this group
// is generated from whatever `get_dsp_filters` returned, and a mapping made
// against a filter this receiver does not offer reports itself as unavailable
// instead of quietly doing nothing.
function dspGroup(schemas) {
    const names = (schemas || []).map((s) => s.name);
    const items = [
        {
            id: 'dsp_toggle',
            label: 'Noise reduction on/off',
            accepts: PRESS,
            run: (ev, ctx) => {
                const d = ctx.state().dsp;
                const filter = d.filter || names[0];
                if (!filter) return;
                ctx.actions.setDsp(filter, !d.enabled);
            },
            lit: (ctx) => !!ctx.state().dsp.enabled,
        },
        {
            id: 'dsp_next',
            label: 'Next NR filter',
            accepts: PRESS,
            run: (ev, ctx) => cycleDsp(ctx, names, +1),
        },
        {
            id: 'dsp_prev',
            label: 'Previous NR filter',
            accepts: PRESS,
            run: (ev, ctx) => cycleDsp(ctx, names, -1),
        },
    ];
    if (names.length) {
        items.push({
            id: 'dsp_reset',
            label: 'Reset NR filter settings',
            hint: 'the selected filter’s settings back to the receiver’s defaults',
            accepts: PRESS,
            run: (ev, ctx) => ctx.actions.resetDspParams(),
        });
    }
    for (const s of schemas || []) {
        items.push({
            id: `dsp_select_${s.name}`,
            label: `NR — ${s.name}`,
            hint: s.description || undefined,
            accepts: PRESS,
            run: (ev, ctx) => ctx.actions.setDsp(s.name, true),
            lit: (ctx) => {
                const d = ctx.state().dsp;
                return !!d.enabled && d.filter === s.name;
            },
        });
    }
    for (const s of schemas || []) {
        for (const p of runtimeParams(s)) {
            const fn = dspParamFunction(s, p);
            if (fn) items.push(fn);
        }
    }
    return group('Noise reduction — receiver', items);
}

// A filter's settings, one function each, generated from its schema the way the
// panel generates its sliders (lib/dsp.js decides which control a param gets).
// Each names its filter, so a knob mapped to dfnr's attenuation sets dfnr's
// whichever filter is running — it is stored and applies when dfnr next runs,
// as the panel's own values do — rather than quietly retargeting whatever is
// selected. Free-text params are left out: there is nothing a knob can type.
function dspParamFunction(schema, p) {
    const kind = controlKind(p);
    if (kind === 'text') return null;
    const id = `dsp_param_${schema.name}_${p.name}`;
    const label = `NR — ${schema.name}: ${formatParamName(p.name).toLowerCase()}`;
    const hint = p.description || undefined;
    const current = (ctx) => {
        const params = ctx.state().dsp.params || {};
        const v = (params[schema.name] || {})[p.name];
        return v ?? p.default;
    };
    const set = (ctx, v) => ctx.actions.setDspParam(p.name, v, schema.name);
    if (kind === 'bool') {
        return {
            id, label, hint, accepts: PRESS,
            run: (ev, ctx) => set(ctx, !boolValue(current(ctx))),
            lit: (ctx) => boolValue(current(ctx)),
        };
    }
    if (kind === 'enum') {
        // A press walks the choices round; a detent steps and stops at the
        // ends, as every other knob here does; a fader picks by position.
        const values = parseEnum(p).map((o) => o.value);
        return {
            id, label, hint, accepts: CONTINUOUS,
            run: (ev, ctx) => {
                let i = values.indexOf(Math.round(parseFloat(current(ctx))));
                if (i < 0) i = 0;
                let next;
                if (ev.kind === ABS) next = Math.round(clamp(ev.value, 0, 1) * (values.length - 1));
                else if (ev.kind === TRIG) next = (i + 1) % values.length;
                else next = clamp(i + detents(ev), 0, values.length - 1);
                set(ctx, values[next]);
            },
        };
    }
    const min = parseFloat(p.min);
    const max = parseFloat(p.max);
    const step = computeStep(p);
    return {
        id, label, hint, accepts: CONTINUOUS,
        run: (ev, ctx) => {
            const now = parseFloat(current(ctx));
            const v = toRange(ev, Number.isFinite(now) ? now : min, min, max, step);
            set(ctx, isInt(p) ? Math.round(v) : snap(v, step, min, max));
        },
    };
}

// A value onto its slider's grid, without the float dust a 0.1 step leaves
// (0.30000000000000004 would go to the receiver, and to a display, as is).
function snap(v, step, min, max) {
    const n = Math.round((v - min) / step) * step + min;
    const decimals = Math.max(0, -Math.floor(Math.log10(step)) + 1);
    return clamp(Number(n.toFixed(decimals)), min, max);
}

// --- noise, in this client ----------------------------------------------------
//
// The Noise panel's other half: the blanker and the client NR, which run on the
// decoded audio and so exist on every receiver — including the ones with no
// receiver-side filters at all, where these are the only noise controls there
// are. Same ranges and steps as the panel's sliders (lib/noiseBlanker.js,
// lib/nr.js), and the same state: a mapped control and the panel are one
// setting, not two.

// The client NR engines, in the panel's order. Labelled as the panel labels
// them: 'nr2' is shown as plain "NR" there, v1's spectral subtraction.
export const CLIENT_NR_ENGINES = [
    { id: 'hn', label: 'HamNoise' },
    { id: 'lsa', label: 'LSA' },
    { id: 'nr2', label: 'NR (spectral subtraction)' },
    { id: 'rmn', label: 'RM Noise' },
];

// Whether RM Noise would actually run now: SSB or CW, and a login that has
// not been refused. The panel asks the same two questions (rmNeedsLogin).
// `ctx.state().rmn` is read lazily by useControlContext; a context without it
// — a test, the bridge — is treated as having no login.
function rmnUsable(ctx) {
    const st = ctx.state();
    if (!rmModeSupported(st.tuning && st.tuning.mode)) return false;
    return !!(st.rmn && !st.rmn.needsLogin);
}

function noiseOf(ctx) {
    const n = ctx.state().noise || {};
    return { nb: n.nb || {}, nr: n.nr || {} };
}

// The next engine round from the one chosen, switched on. A blind walk skips RM
// Noise where it cannot run — a knob cannot sign anybody in, and landing on it
// would leave the audio untouched with nothing on screen saying why. Picked by
// name (cnr_select_rmn) it is selected regardless, as the panel's button does:
// that is a deliberate choice, and the panel then asks for the login.
function cycleClientNr(ctx, dir) {
    const nr = noiseOf(ctx).nr;
    const ids = CLIENT_NR_ENGINES.map((e) => e.id).filter((id) => id !== 'rmn' || rmnUsable(ctx));
    const at = CLIENT_NR_ENGINES.findIndex((e) => e.id === nr.type);
    // From an engine not in the walk (RM Noise without a login), carry on from
    // where it sits in the full list rather than restarting at the top.
    for (let k = 1; k <= CLIENT_NR_ENGINES.length; k += 1) {
        const i = ((at < 0 ? 0 : at) + dir * k + CLIENT_NR_ENGINES.length * 2) % CLIENT_NR_ENGINES.length;
        const id = CLIENT_NR_ENGINES[i].id;
        if (ids.includes(id)) {
            ctx.actions.setNoise({ nr: { type: id, enabled: true } });
            return;
        }
    }
}

// `key` may be a function of the part's state, for a setting that is a
// different field depending on what is selected (Client NR strength).
function noiseLevel(id, label, part, key, range, hint) {
    return {
        id, label, hint, accepts: CONTINUOUS,
        run: (ev, ctx) => {
            const k = typeof key === 'function' ? key(noiseOf(ctx)[part]) : key;
            const cur = Number(noiseOf(ctx)[part][k]);
            const now = Number.isFinite(cur) ? cur : range.min;
            const v = snap(toRange(ev, now, range.min, range.max, range.step), range.step, range.min, range.max);
            ctx.actions.setNoise({ [part]: { [k]: v } });
        },
    };
}

// NR, whichever kind this receiver has. The receiver's own filters where it
// offers any — better placed in the chain, before the audio is encoded — and
// the client's where it has none, which is many receivers. For a console that
// should simply have an NR button that works wherever it is plugged in; the
// two specific groups are still there for a mapping that wants one or the
// other, or both on separate controls.
function receiverNrNames(ctx) {
    return (ctx.state().dsp.schemas || []).map((f) => f.name);
}

const NOISE_ANY = group('Noise reduction', [
    {
        id: 'nr_toggle_any',
        label: 'NR on/off — the receiver’s, else this client’s',
        hint: 'the receiver’s filters where it has any, this client’s NR where it does not',
        accepts: PRESS,
        run: (ev, ctx) => {
            const names = receiverNrNames(ctx);
            if (!names.length) {
                ctx.actions.setNoise({ nr: { enabled: !noiseOf(ctx).nr.enabled } });
                return;
            }
            const d = ctx.state().dsp;
            ctx.actions.setDsp(d.filter || names[0], !d.enabled);
        },
        lit: (ctx) => (receiverNrNames(ctx).length
            ? !!ctx.state().dsp.enabled
            : !!noiseOf(ctx).nr.enabled),
    },
    {
        id: 'nr_next_any',
        label: 'Next NR — receiver filter, else client engine',
        accepts: PRESS,
        run: (ev, ctx) => {
            const names = receiverNrNames(ctx);
            if (names.length) cycleDsp(ctx, names, +1);
            else cycleClientNr(ctx, +1);
        },
    },
    {
        id: 'nr_prev_any',
        label: 'Previous NR — receiver filter, else client engine',
        accepts: PRESS,
        run: (ev, ctx) => {
            const names = receiverNrNames(ctx);
            if (names.length) cycleDsp(ctx, names, -1);
            else cycleClientNr(ctx, -1);
        },
    },
]);

const NOISE_CLIENT = group('Noise reduction — this client', [
    {
        id: 'nb_toggle',
        label: 'Noise blanker on/off',
        accepts: PRESS,
        run: (ev, ctx) => ctx.actions.setNoise({ nb: { enabled: !noiseOf(ctx).nb.enabled } }),
        lit: (ctx) => !!noiseOf(ctx).nb.enabled,
    },
    noiseLevel('nb_threshold', 'Noise blanker threshold', 'nb', 'thresholdDb',
        { min: NB_THRESHOLD_MIN, max: NB_THRESHOLD_MAX, step: NB_THRESHOLD_STEP },
        'how far over the band an impulse must stand — lower catches more'),
    noiseLevel('nb_width', 'Noise blanker width', 'nb', 'widthMs',
        { min: NB_WIDTH_MIN, max: NB_WIDTH_MAX, step: NB_WIDTH_STEP },
        'the shortest blank, in ms'),
    {
        id: 'cnr_toggle',
        label: 'Client NR on/off',
        hint: 'with the engine last chosen',
        accepts: PRESS,
        run: (ev, ctx) => ctx.actions.setNoise({ nr: { enabled: !noiseOf(ctx).nr.enabled } }),
        lit: (ctx) => !!noiseOf(ctx).nr.enabled,
    },
    {
        id: 'cnr_next',
        label: 'Next client NR engine',
        accepts: PRESS,
        run: (ev, ctx) => cycleClientNr(ctx, +1),
    },
    {
        id: 'cnr_prev',
        label: 'Previous client NR engine',
        accepts: PRESS,
        run: (ev, ctx) => cycleClientNr(ctx, -1),
    },
    ...CLIENT_NR_ENGINES.map((e) => ({
        id: `cnr_select_${e.id}`,
        label: `Client NR — ${e.label}`,
        accepts: PRESS,
        run: (ev, ctx) => ctx.actions.setNoise({ nr: { type: e.id, enabled: true } }),
        lit: (ctx) => {
            const nr = noiseOf(ctx).nr;
            return !!nr.enabled && nr.type === e.id;
        },
    })),
    // HamNoise keeps a strength of its own (a dry/wet mix, where LSA's is the
    // depth of a cut — lib/nr.js NR_DEFAULTS), so the knob moves whichever
    // belongs to the engine in use. Same range, so the knob feels the same.
    noiseLevel('cnr_strength', 'Client NR strength', 'nr',
        (nr) => (nr.type === 'hn' ? 'hnStrength' : 'strength'), NR_RANGES.strength,
        'LSA, NR and HamNoise; RM Noise has its own'),
    noiseLevel('cnr_makeup', 'Client NR makeup gain', 'nr', 'makeupDb', NR_RANGES.makeupDb),
    noiseLevel('cnr_floor', 'Client NR spectral floor', 'nr', 'floor', NR_RANGES.floor, 'the NR engine only'),
    noiseLevel('cnr_adapt', 'Client NR adaptation', 'nr', 'adaptRate', NR_RANGES.adaptRate, 'the NR engine only'),
]);

function cycleDsp(ctx, names, dir) {
    if (!names.length) return;
    const d = ctx.state().dsp;
    const i = names.indexOf(d.filter);
    const next = names[(i + dir + names.length) % names.length];
    ctx.actions.setDsp(next, true);
}

// v1 ids whose function still exists here under a different name. v1 offers a
// single "CW" and sends cwu; v2 exposes both sidebands, so the old id has to
// keep resolving or an imported mapping quietly stops working.
const ALIAS = {
    mode_cw: 'mode_cwu',
    // v1's A/B swap, which v2 could not honour until there were VFOs to swap.
    vfo_ab_toggle: 'vfo_toggle_ab',
    // v1's NR2 was its client-side spectral subtraction. v2's client NR is the
    // same stage — NR2 survives in it as an engine, LSA is the default — so a
    // v1 NR2 button switches that stage, with whichever engine is chosen.
    nr2_toggle: 'cnr_toggle',
};

// Functions v1 could map that v2 has no equivalent for. Kept by name so an
// imported v1 mapping file is reported honestly — the row shows as unavailable
// rather than being dropped on load, which would look like a corrupt import.
// Empty for now: v1's noise blanker and NR2, the two that were, are back as
// nb_toggle and (through ALIAS) cnr_toggle.
export const RETIRED = {};

// What the receiver has beyond the receiver itself, for the two groups that are
// not always there: `{ rotator: bool, antenna: { count, labels } | null }`.
// Comes from /api/description and, for the antenna names, from the switch
// itself — see useHardware in controls/panel.jsx.
function hasRotator(hw) { return !!(hw && hw.rotator); }
function hasAntenna(hw) { return !!(hw && hw.antenna && hw.antenna.count); }

// Whether this receiver can tune a band function's band, by the same test the band
// buttons use. Read when asked rather than at load: the range arrives with the server
// description. A 6m button on a 30 MHz receiver would go through setFrequency, which
// clamps, so it would walk the dial to 30 MHz and look like it worked.
function bandReachable(f) {
    return !f.band || bandsInRange(MIN_FREQ, MAX_FREQ).some(([name]) => name === f.band);
}

/**
 * What can be mapped on this receiver — the list the learn dropdown offers.
 *
 * `dspSchemas` comes from the radio's `dsp.schemas` and `hw` from the server
 * description, so both move with the receiver you are connected to. Hardware
 * this instance does not have is left out entirely: an antenna switch nobody
 * has is not a thing to offer and then apologise for.
 */
export function catalogue(dspSchemas, hw) {
    return [
        ...FREQUENCY, ...MODE, ...BAND.filter(bandReachable), ...VFO, ...AUDIO, ...SPECTRUM, ...ANNOUNCE,
        ...NOISE_ANY, ...NOISE_CLIENT, ...dspGroup(dspSchemas),
        ...(hasRotator(hw) ? ROTATOR : []),
        ...(hasAntenna(hw) ? antennaGroup(hw) : []),
    ];
}

// Everything that resolves, whether or not this receiver offers it.
//
// A mapping file is carried between receivers — that is what export is for —
// and a rotator mapping arriving somewhere without a rotator has to read as
// "Rotate left 15°" on a row that says nothing happened, not as a raw id. Same
// for the antennas past this switch's count, and for a 6m key made on a receiver
// that reaches 6m.
// The receiver's own catalogue comes first so a match there wins: an antenna
// this switch has resolves to its operator's label, and only the ones past the
// end fall through to the numbered tail.
function resolvable(dspSchemas, hw) {
    return [...catalogue(dspSchemas, hw), ...BAND, ...ROTATOR, ...antennaGroup(null)];
}

export function findFunction(id, dspSchemas, hw) {
    const wanted = ALIAS[id] || id;
    return resolvable(dspSchemas, hw).find((f) => f.id === wanted) || null;
}

/**
 * Whether a mapped function is on right now: true or false, or null for one
 * that has no on and off to report. Never throws — a lamp is not worth a crash,
 * and a receiver half-way through connecting has state that is not there yet.
 */
export function functionLit(id, ctx) {
    try {
        const fn = findFunction(id, ctx.state().dsp.schemas);
        if (!fn || !fn.lit) return null;
        return !!fn.lit(ctx);
    } catch (e) {
        return null;
    }
}

// Human-readable name for a function id, including ones this build retired.
export function functionLabel(id, dspSchemas, hw) {
    const f = findFunction(id, dspSchemas, hw);
    if (f) return f.label;
    if (RETIRED[id]) return id;
    return id;
}

// True for a function this receiver has no hardware for. The mapping is kept
// and the row explains itself rather than the control simply doing nothing.
export function isUnavailable(id, dspSchemas, hw) {
    const f = findFunction(id, dspSchemas, hw);
    if (!f) return false;
    if (f.band) return !bandReachable(f);
    if (f.needs === 'rotator') return !hasRotator(hw);
    if (f.needs === 'antenna') {
        return !hasAntenna(hw)
            || catalogue(dspSchemas, hw).every((c) => c.id !== f.id);
    }
    return false;
}

// True for the functions a held key should keep running.
//
// Declared on the function rather than listed against the keys, because it is a
// property of what the function does: walking the dial or fading the volume is
// something you hold, and selecting USB is not. A function added to this
// catalogue with `repeat: true` starts repeating with no change to the keyboard
// layer — see ShortcutWatch.
//
// The frequency steps, the encoders and the volume carry it. Filter width and
// zoom are plausible candidates and are left off until somebody wants them: a
// key that keeps firing is much harder to undo than one that does not, and zoom
// in particular is a factor of two a step.
export function functionRepeats(id, dspSchemas, hw) {
    const fn = findFunction(id, dspSchemas, hw);
    return !!(fn && fn.repeat);
}

// Whether a function wants a stream of events rather than one per press: an
// encoder, a step that repeats when held, or a level that a rate can walk.
// A game controller asks this to decide whether a stick half is a rate or a
// button, and whether a held button repeats — see controls/gamepad.js.
export function functionIsContinuous(id, dspSchemas, hw) {
    const fn = findFunction(id, dspSchemas, hw);
    return !!fn && (!!fn.repeat || !!fn.encoder || fn.accepts.includes(ABS));
}

// True for the functions that are a dial and nothing else — the frequency
// encoders and the zoom dial, which read the sign of a detent. A CC mapped to
// one of these is an endless encoder by construction: a fader's position means
// nothing to them, so learn and the v1 import set the encoder flag themselves
// rather than storing a fader that refuses every message.
export function isEncoderFunction(id, dspSchemas) {
    const fn = findFunction(id, dspSchemas);
    return !!fn && !!fn.encoder;
}

// Runs a mapping. Returns false when the function is unknown to this build or
// cannot use this kind of event, so the caller can say so rather than leaving
// the operator wiggling a control that will never do anything.
export function runFunction(id, ev, ctx) {
    const fn = findFunction(id, ctx.state().dsp.schemas);
    if (!fn || !bandReachable(fn)) return false;
    // Plenty of pads and switches send a CC rather than a note — 127 down, 0 up
    // — which arrives here as a position. For a function that wants a button
    // and has no use for a position, that is a press, and the zero is the
    // release that must not fire it a second time. v1 spells the same rule
    // `if (value > 0)`.
    // Not for the dials: a position landing on one of those means the control
    // is an encoder recorded as a fader, and turning that into a press would
    // tune one way whichever way the wheel went — better to refuse it and let
    // the panel say so.
    let event = ev;
    if (ev.kind === ABS && !fn.encoder && !fn.accepts.includes(ABS) && fn.accepts.includes(TRIG)) {
        if (!(ev.value > 0)) return true;
        event = { kind: TRIG };
    }
    if (!fn.accepts.includes(event.kind)) return false;
    fn.run(event, ctx);
    return true;
}
