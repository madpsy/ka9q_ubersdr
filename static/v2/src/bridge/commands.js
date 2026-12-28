// The curated command set.
//
// Two surfaces reach the receiver from outside, and they have distinct jobs:
//
//   commands   this file. A small, hand-written, precisely-typed set for the
//              operations an external controller has to be *exact* about —
//              "tune to 14074000 with this passband", "mute, because the rig is
//              transmitting". These are the contract: their names and argument
//              shapes do not change.
//
//   functions  controls/functions.js, reached with the `run` message. The whole
//              mappable catalogue, addressed by id, with the same event shapes
//              MIDI, FlexControl and the keyboard use. Every function added
//              there becomes reachable from outside with no change here and no
//              protocol revision — which is the point, and the reason there is
//              no third surface and never should be.
//
// Every command validates its arguments and either succeeds or throws a
// BridgeError with a specific code. None of them clamp silently: an out-of-band
// frequency is a mistake in the caller worth reporting, not something to round
// off and pretend about. Each returns the state it just set, so a client does
// not need a follow-up `get` to know where it landed.
//
// `ctx` is the control-surface facade from controls/panel.jsx — `actions`,
// `stepHz` and `state()`. Deliberately the same object the knobs and keys get:
// one path to the receiver, so a bridge command cannot behave differently from
// the button that does the same thing.

import { BridgeError, ERR } from './protocol.js';
import {
    normaliseConfigure, registerProvider, setProviderStatus, unregisterProvider,
} from '../controls/radioProviders.js';
import {
    getProvidedSurface, registerSurface, setSurfaceIQ, setSurfaceStatus, unregisterSurface,
} from '../controls/surfaces.js';
import {
    MAX_FREQ, MIN_FREQ, MODES, MODE_BY_ID, SQUELCH_MAX, SQUELCH_MIN,
    bandwidthLimits, isIQ, squelchEnabled,
} from '../radio/constants.js';
import { VFO_IDS, getVfos, selectVfo, stepVfo, moveVfo } from '../lib/vfos.js';
import { IQ_VFO_MODES, iqVfoState, tuneIQVfo } from '../lib/iqVfo.js';

// --- argument checking ------------------------------------------------------

function number(args, name, required) {
    const v = args[name];
    if (v === undefined || v === null) {
        if (required) throw new BridgeError(ERR.BAD_ARGS, `${name} is required`);
        return null;
    }
    const n = Number(v);
    if (!Number.isFinite(n)) throw new BridgeError(ERR.BAD_ARGS, `${name} must be a number`);
    return n;
}

function bool(args, name) {
    const v = args[name];
    if (v === undefined || v === null) return null;
    if (typeof v !== 'boolean') throw new BridgeError(ERR.BAD_ARGS, `${name} must be true or false`);
    return v;
}

// Absolute values are refused when they are impossible: the caller asked for
// something that does not exist, and clamping would report success for a
// frequency the receiver is not on.
function inRange(n, lo, hi, name) {
    if (n < lo || n > hi) {
        throw new BridgeError(ERR.BAD_ARGS, `${name} ${n} is outside ${lo}–${hi}`);
    }
    return n;
}

// Relative movements stop at the edge instead, because that is what turning the
// dial or the volume knob does — and what the receiver does anyway: applyTuning
// clamps to the band whatever it is handed. Refusing would make a step that ran
// into the edge do nothing at all, which no physical control does.
function toEdge(n, lo, hi) {
    return n < lo ? lo : (n > hi ? hi : n);
}

// The receiver as the VFO helpers want it.
const asRadio = (ctx) => {
    const s = ctx.state();
    return { tuning: s.tuning, view: s.view, actions: ctx.actions };
};

const tuningOf = (ctx) => {
    const { tuning } = ctx.state();
    return {
        frequency: tuning.frequency,
        mode: tuning.mode,
        bandwidthLow: tuning.bandwidthLow,
        bandwidthHigh: tuning.bandwidthHigh,
    };
};

function checkPassband(mode, low, high) {
    const limits = bandwidthLimits(mode);
    if (low >= high) throw new BridgeError(ERR.BAD_ARGS, `low ${low} must be below high ${high}`);
    inRange(low, limits.min, limits.max, 'low');
    inRange(high, limits.min, limits.max, 'high');
}

/**
 * A surface's client asking for a wide IQ preset — a TCI client's `iq_start`.
 *
 *   id      the surface, which must be registered
 *   seq     the surface's own number for the request, handed back with every
 *           answer so it can tell a stale one from the current one
 *   asked   the preset its client's rate names ('iq192'), or null to withdraw
 *           a request whose dialog may still be on screen
 *
 * Replies `{ seq, outcome, mode }` straight away. When the outcome is `asking`
 * the operator has been shown the IQ dialog, and the real answer arrives later
 * as `iq` on the `sdrcontrol` topic, with the same `seq`.
 *
 * Whether to ask at all is the operator's setting, read here from the page's
 * own store and never from the arguments: the surface must be the one chosen in
 * SDR Control, and only its `autoIQ` switch lets it skip the dialog. Anything
 * that can send a command cannot simply say it was allowed to.
 */
function surfaceIQRequest(args, ctx) {
    const id = String(args.id || '');
    const surface = getProvidedSurface(id);
    if (!surface) throw new BridgeError(ERR.BAD_ARGS, `no surface "${id}"`);
    const seq = Number(args.seq);
    if (!Number.isFinite(seq)) throw new BridgeError(ERR.BAD_ARGS, 'seq must be a number');
    if (!ctx.actions || typeof ctx.actions.externalIQ !== 'function') {
        throw new BridgeError(ERR.UNSUPPORTED, 'this page cannot switch to IQ for a surface');
    }
    const asked = args.asked === undefined || args.asked === null || args.asked === ''
        ? null : String(args.asked);
    const settings = ctx.surfaceSettings ? ctx.surfaceSettings(id) : null;
    // A surface the operator has not chosen has no business changing the mode.
    // Withdrawing is always allowed: it only ever takes a dialog away.
    if (asked && !(settings && settings.chosen)) return { seq, outcome: 'refused', mode: null };
    const result = ctx.actions.externalIQ({
        asked,
        source: surface.label,
        auto: !!(settings && settings.config && settings.config.autoIQ === true),
        onSettle: (outcome, mode) => setSurfaceIQ(id, { seq, outcome, mode }),
    }) || {};
    return { seq, outcome: String(result.outcome || 'refused'), mode: result.mode || null };
}

// --- the commands -----------------------------------------------------------

export const COMMANDS = {
    /**
     * tune — absolute, relative, or a step on the grid.
     *
     *   { frequency }                 exact
     *   { delta }                     relative, in Hz
     *   { step, dir }                 a step of the dial, snapped to the step
     *                                 grid exactly as the UI does; step
     *                                 defaults to the panel's current setting
     *
     * `mode` and the passband may ride along, and when they do it is one tune
     * rather than three: sending them separately walks the receiver through
     * intermediate mode/passband pairs on the way, which is audible and, on a
     * recalled VFO, was visible as the spectrum closing around the wrong place.
     */
    tune(args, ctx) {
        const stepping = args.step !== undefined || args.dir !== undefined;
        if (stepping) {
            if (args.frequency !== undefined || args.delta !== undefined) {
                throw new BridgeError(ERR.BAD_ARGS, 'give frequency, delta or step — not more than one');
            }
            const step = args.step === undefined ? ctx.stepHz : number(args, 'step', true);
            const dir = args.dir === undefined ? 1 : number(args, 'dir', true);
            if (!(step > 0)) throw new BridgeError(ERR.BAD_ARGS, 'step must be above zero');
            ctx.actions.stepBy(step, dir >= 0 ? 1 : -1);
            return tuningOf(ctx);
        }

        const state = ctx.state();
        const patch = {};

        if (args.frequency !== undefined && args.delta !== undefined) {
            throw new BridgeError(ERR.BAD_ARGS, 'give frequency or delta, not both');
        }
        if (args.frequency !== undefined) {
            patch.frequency = inRange(number(args, 'frequency', true), MIN_FREQ, MAX_FREQ, 'frequency');
        } else if (args.delta !== undefined) {
            patch.frequency = toEdge(
                state.tuning.frequency + number(args, 'delta', true), MIN_FREQ, MAX_FREQ,
            );
        }

        if (args.mode !== undefined) {
            if (!MODE_BY_ID[args.mode]) {
                throw new BridgeError(ERR.BAD_ARGS,
                    `no mode "${args.mode}" — one of ${MODES.map((m) => m.id).join(', ')}`);
            }
            patch.mode = args.mode;
        }

        const hasLow = args.bandwidthLow !== undefined;
        const hasHigh = args.bandwidthHigh !== undefined;
        if (hasLow !== hasHigh) {
            throw new BridgeError(ERR.BAD_ARGS, 'bandwidthLow and bandwidthHigh go together');
        }
        if (hasLow) {
            const low = number(args, 'bandwidthLow', true);
            const high = number(args, 'bandwidthHigh', true);
            checkPassband(patch.mode || state.tuning.mode, low, high);
            patch.bandwidthLow = low;
            patch.bandwidthHigh = high;
        }

        if (!Object.keys(patch).length) {
            throw new BridgeError(ERR.BAD_ARGS, 'nothing to tune');
        }
        ctx.actions.tuneTo(patch);

        // The spectrum follows the dial on its own when following is on; this
        // is for a client that wants the view moved regardless.
        if (bool(args, 'ensureVisible') && patch.frequency !== undefined) {
            ctx.actions.ensureVisible(patch.frequency);
        }
        return tuningOf(ctx);
    },

    /** mode — the passband becomes the mode's default, as pressing the button does. */
    mode(args, ctx) {
        if (!MODE_BY_ID[args.mode]) {
            throw new BridgeError(ERR.BAD_ARGS,
                `no mode "${args.mode}" — one of ${MODES.map((m) => m.id).join(', ')}`);
        }
        ctx.actions.setMode(args.mode);
        return tuningOf(ctx);
    },

    /** passband — edges in Hz relative to the dial, checked against the mode. */
    passband(args, ctx) {
        const low = number(args, 'low', true);
        const high = number(args, 'high', true);
        checkPassband(ctx.state().tuning.mode, low, high);
        ctx.actions.setBandwidth(low, high);
        return tuningOf(ctx);
    },

    /** volume — 0..1, absolute or relative. */
    volume(args, ctx) {
        const audio = ctx.state().audio;
        const relative = args.delta !== undefined;
        const raw = relative
            ? toEdge(audio.volume + number(args, 'delta', true), 0, 1)
            : inRange(number(args, 'volume', true), 0, 1, 'volume');
        const next = Math.round(raw * 100) / 100;
        ctx.actions.setVolume(next);
        return { volume: next, muted: audio.muted };
    },

    /**
     * mute — absolute by default, and that matters.
     *
     * PTT mute is driven by "the rig is transmitting: true/false". A toggle
     * desynchronises permanently the first time a message is missed, and then
     * un-mutes on transmit forever after. `toggle` is available for a button
     * that genuinely means "the other one".
     */
    mute(args, ctx) {
        const wanted = bool(args, 'muted');
        if (wanted === null) {
            if (!bool(args, 'toggle')) throw new BridgeError(ERR.BAD_ARGS, 'muted or toggle is required');
            ctx.actions.toggleMute();
            return { muted: !ctx.state().audio.muted };
        }
        // Straight through to the absolute setter rather than reading the
        // current value and toggling if it differs: that emulation is a
        // read-modify-write, and two controllers doing it at once both read the
        // same value, both toggle, and cancel each other out.
        ctx.actions.setMuted(wanted);
        return { muted: wanted };
    },

    /**
     * duck — silence that is not the user's mute.
     *
     * For a controller that has to make the receiver quiet for a moment and
     * then stop: a transmitting rig, a tab you have switched away from. It
     * leaves `muted` alone, so a transmission cannot end with the receiver
     * permanently muted, and the mute a client is showing stays true.
     */
    duck(args, ctx) {
        const wanted = bool(args, 'ducked');
        if (wanted === null) throw new BridgeError(ERR.BAD_ARGS, 'ducked is required');
        ctx.actions.setDucked(wanted);
        return { ducked: wanted };
    },

    /**
     * squelch — the slider position, whose floor means off, or `auto` to put it
     * just above the noise the receiver is hearing now.
     */
    squelch(args, ctx) {
        if (bool(args, 'auto')) {
            ctx.actions.autoSquelch();
            const sq = ctx.state().squelch;
            return { value: sq.value, enabled: sq.enabled, threshold: sq.threshold };
        }
        if (bool(args, 'enabled') === false) {
            ctx.actions.setSquelch(SQUELCH_MIN);
            return { value: SQUELCH_MIN, enabled: false, threshold: null };
        }
        const value = inRange(number(args, 'value', true), SQUELCH_MIN, SQUELCH_MAX, 'value');
        ctx.actions.setSquelch(value);
        return { value, enabled: squelchEnabled(value) };
    },

    /** vfo — select A/B/C/D, or step along them. */
    vfo(args, ctx) {
        if (args.step !== undefined) {
            const dir = number(args, 'step', true);
            if (dir !== 1 && dir !== -1) throw new BridgeError(ERR.BAD_ARGS, 'step must be 1 or -1');
            stepVfo(asRadio(ctx), dir);
            return { vfo: getVfos().active, ...tuningOf(ctx) };
        }
        if (!VFO_IDS.includes(args.id)) {
            throw new BridgeError(ERR.BAD_ARGS, `no VFO "${args.id}" — one of ${VFO_IDS.join(', ')}`);
        }
        selectVfo(asRadio(ctx), args.id);
        return { vfo: getVfos().active, ...tuningOf(ctx) };
    },

    /**
     * spectrum — where the view is and how wide.
     *
     * `center` and `span` together go through one call: setting them one after
     * the other leaves the span to close around wherever the view had got to.
     */
    spectrum(args, ctx) {
        const { actions } = ctx;
        if (bool(args, 'reset')) {
            actions.resetSpectrum();
            return { reset: true };
        }
        if (bool(args, 'centerOnTuned')) {
            actions.centerOnTuned();
            return viewOf(ctx);
        }
        if (args.zoom !== undefined) {
            const n = number(args, 'zoom', true);
            if (!Number.isInteger(n) || n === 0) {
                throw new BridgeError(ERR.BAD_ARGS, 'zoom must be a non-zero whole number of steps');
            }
            actions.zoomSteps(n, args.about === undefined ? undefined : number(args, 'about', true));
            return viewOf(ctx);
        }
        const center = number(args, 'center', false);
        const span = number(args, 'span', false);
        if (center !== null && span !== null) {
            actions.setSpectrumView(inRange(center, MIN_FREQ, MAX_FREQ, 'center'), span);
        } else if (center !== null) {
            actions.setSpectrumCenter(inRange(center, MIN_FREQ, MAX_FREQ, 'center'));
        } else if (span !== null) {
            actions.setSpan(span);
        } else {
            throw new BridgeError(ERR.BAD_ARGS, 'give center, span, zoom, centerOnTuned or reset');
        }
        return viewOf(ctx);
    },

    /**
     * power — off only.
     *
     * Starting audio needs a user gesture in every browser that matters, so an
     * extension cannot do it and is told so plainly rather than being handed a
     * command that quietly fails. Whether audio is running is in the `session`
     * topic, which is what a client actually wants to know.
     */
    power(args, ctx) {
        const on = bool(args, 'on');
        if (on === null) throw new BridgeError(ERR.BAD_ARGS, 'on is required');
        if (on) {
            throw new BridgeError(ERR.UNSUPPORTED,
                'audio must be started from the page — browsers require a user gesture');
        }
        ctx.actions.powerOff();
        return { running: false };
    },

    /**
     * panel — show, hide or move one panel.
     *
     *   { id, hidden }      show or hide it
     *   { id, placement }   move it to a dock, or set it floating
     *
     * Either or both, and at least one: a call naming a panel and asking for
     * nothing is a client with a bug, and answering it with the current state
     * would hide that.
     *
     * Both take the same path the Layout panel's own controls do, so there is
     * no second way to arrange a page — the rule the rest of this file keeps.
     * Moving a hidden panel shows it, because `movePanel` does; asking for
     * somewhere it already is still returns the layout rather than failing,
     * since a client setting a position it cannot see has nothing to correct.
     */
    panel(args, ctx) {
        const layout = ctx.layout;
        if (!layout) throw new BridgeError(ERR.UNSUPPORTED, 'this page has no layout');

        const id = typeof args.id === 'string' ? args.id : '';
        const known = layout.panels.find((p) => p.id === id);
        if (!known) {
            throw new BridgeError(ERR.BAD_ARGS,
                `no panel "${id}" — one of ${layout.panels.map((p) => p.id).join(', ')}`);
        }

        const hidden = bool(args, 'hidden');
        const placement = args.placement === undefined ? null : String(args.placement);
        if (hidden === null && placement === null) {
            throw new BridgeError(ERR.BAD_ARGS, 'give hidden, placement, or both');
        }
        if (placement !== null && !layout.placements.includes(placement)) {
            throw new BridgeError(ERR.BAD_ARGS,
                `no placement "${placement}" — one of ${layout.placements.join(', ')}`);
        }
        // The Layout panel is what brings the others back, so the UI refuses to
        // hide it. Silently ignoring that here would leave a client's menu
        // showing a tick that never clears.
        if (hidden === true && known.unhideable) {
            throw new BridgeError(ERR.UNSUPPORTED,
                `"${id}" cannot be hidden — it is what unhides the others`);
        }

        if (placement !== null) layout.move(id, placement);
        if (hidden !== null) layout.setHidden(id, hidden);
        return layout.snapshot();
    },

    /**
     * radio — offer a radio-control transport, or say what it is doing.
     *
     *   { action: 'register', provider: {...} }   offer it
     *   { action: 'unregister', id }              withdraw it
     *   { action: 'status', id, ... }             connected / frequency / mode / tx / error
     *   { action: 'configure', id, ... }          its settings changed elsewhere
     *
     * A page cannot open a socket to flrig or rigctld and their servers send no
     * CORS headers, so Serial is the only transport the page can host by
     * itself. Whatever is hosting the page — an extension, the desktop shell —
     * can reach them, so it registers what it has and the Radio Control panel
     * offers it beside Serial. See controls/radioProviders.js.
     *
     * Registering the same id again replaces it, which is what a client
     * re-announcing after a page reload does.
     */
    radio(args, ctx) {
        const action = String(args.action || '');
        try {
            if (action === 'register') return registerProvider(args.provider);
            if (action === 'unregister') {
                unregisterProvider(args.id);
                return { id: String(args.id || ''), registered: false };
            }
            if (action === 'status') return setProviderStatus(args.id, args);
            if (action === 'configure') {
                if (!ctx.setRadioControl) {
                    throw new BridgeError(ERR.UNSUPPORTED, 'this page cannot be configured');
                }
                return ctx.setRadioControl(String(args.id || ''), normaliseConfigure(args.id, args));
            }
        } catch (err) {
            throw new BridgeError(ERR.BAD_ARGS, err.message);
        }
        throw new BridgeError(ERR.BAD_ARGS,
            'action must be register, unregister, status or configure');
    },

    /**
     * surface — offer this page as something, or say what that is doing.
     *
     *   { action: 'register', surface: {...} }   offer it
     *   { action: 'unregister', id }             withdraw it
     *   { action: 'status', id, ... }            running / clients / error
     *
     * The mirror of `radio`, for the other direction: `radio` is a transport
     * this page drives a rig through, and this is a way something else drives
     * *this receiver* — the desktop client standing up a TCI server for JTDX,
     * say. Both are things a page cannot be on its own.
     *
     * A surface asking for `audio: true` is saying it needs the receiver's
     * sound as well as its controls; see the `audio` command for how it gets
     * it, which is not through this channel.
     *
     *   { action: 'iq', id, seq, asked }         (1.9) its client wants IQ
     *
     * See surfaceIQRequest below.
     */
    surface(args, ctx) {
        const action = String(args.action || '');
        if (action === 'iq') return surfaceIQRequest(args, ctx);
        try {
            if (action === 'register') return registerSurface(args.surface);
            if (action === 'unregister') {
                unregisterSurface(args.id);
                return { id: String(args.id || ''), registered: false };
            }
            if (action === 'status') return setSurfaceStatus(args.id, args);
        } catch (err) {
            throw new BridgeError(ERR.BAD_ARGS, err.message);
        }
        throw new BridgeError(ERR.BAD_ARGS, 'action must be register, unregister, status or iq');
    },

    /**
     * audio — the receiver's sound, as a port rather than as messages.
     *
     * Everything else here is control: a few bytes, rarely, as JSON on a
     * CustomEvent. Audio is 48 kHz of float32 and would be half a megabyte a
     * second of base64 through JSON.parse, which is not a channel — it is a
     * way of making a channel unusable. So this command does not carry audio.
     * It asks the page to open a MessageChannel and hand one end over, and the
     * samples travel on that as `{ sampleRate, frames, pcm }` — a structured
     * clone of a few kilobytes rather than anything parsed.
     *
     * The stream is taken before volume, mute and ducking (see
     * radio/audio-player.js): a client feeding a decoder is not listening to
     * this room, and must keep receiving while the operator has the speakers
     * silenced.
     */
    audio(args, ctx) {
        if (!ctx.openAudioPort) {
            throw new BridgeError(ERR.UNSUPPORTED, 'this page cannot hand out audio');
        }
        const action = String(args.action || 'start');
        if (action === 'stop') return ctx.openAudioPort(null);
        if (action !== 'start') throw new BridgeError(ERR.BAD_ARGS, 'action must be start or stop');
        return ctx.openAudioPort(String(args.id || ''));
    },

    /**
     * The spectrum's own frames, as a MessagePort — the same handover as
     * `audio`, for the same reason.
     *
     * The `spectrum` *topic* says where the view is pointed: centre, span, bin
     * width, how many bins. It has never carried a single one of them, so
     * nothing outside the page could draw a scope, a waterfall or a picture of a
     * band. The page is already receiving the frames; this hands a copy on.
     *
     *     window.addEventListener('message', (e) => {
     *         if (!e.data || !e.data['ubersdr.spectrum-port']) return;
     *         const port = e.ports[0];
     *         port.onmessage = ({ data }) => {
     *             // data.bins        ArrayBuffer of float32, one per bin
     *             // data.binCount    how many
     *             // data.centerFreq  the middle of the span, in Hz
     *             // data.timestamp   the receiver's own
     *         };
     *         port.start();
     *     });
     *     await client.command('spectrumdata', { action: 'start', id: 'scope' });
     *
     * Two things to know about what comes out of it.
     *
     * **The bins are in ascending frequency order**, not the raw FFT order the
     * receiver sends — the halves are already swapped. Width and position come
     * from the `spectrum` topic, which is where the view geometry lives; a frame
     * carries its own `centerFreq` because the operator can pan between frames.
     *
     * **It runs as fast as the receiver sends**, which is far quicker than a
     * chart usually wants. `everyNth` drops the rest at the source, so a client
     * that wants one frame in twenty says so rather than receiving twenty and
     * discarding nineteen.
     *
     * One stream, as with audio: asking again replaces it, `{action:'stop'}`
     * ends it.
     */
    spectrumdata(args, ctx) {
        if (!ctx.openSpectrumPort) {
            throw new BridgeError(ERR.UNSUPPORTED, 'this page cannot hand out spectrum frames');
        }
        const action = String(args.action || 'start');
        if (action === 'stop') return ctx.openSpectrumPort(null);
        if (action !== 'start') throw new BridgeError(ERR.BAD_ARGS, 'action must be start or stop');
        return ctx.openSpectrumPort(String(args.id || ''), args.everyNth);
    },

    /**
     * Say something, where the operator will see it.
     *
     * A client can put anything it likes in its own window, and a custom panel
     * in its own frame — but neither can reach an operator who is looking at
     * something else. That is what a notice is for: a callsign heard, a band
     * opening, a decode finished.
     *
     *     await client.command('notice', {
     *         title: 'FT8 opening', body: '20m to VK', severity: 'good',
     *         key: 'band-open-20m',
     *     });
     *
     * `severity` is `info` (default), `good`, `warn` or `bad`. `key` collapses
     * repeats — the same key arriving again is counted on the existing notice
     * rather than stacking another one up, which is what makes a per-decode
     * notice bearable.
     *
     * It goes through the operator's own notification settings: where notices
     * appear, how long they stay, and whether they are switched off entirely are
     * theirs to decide, not the caller's. So this may legitimately show nothing,
     * and answers `{ shown: false }` when it does — which is not an error and
     * must not be retried.
     */
    notice(args, ctx) {
        if (!ctx.pushNotice) {
            throw new BridgeError(ERR.UNSUPPORTED, 'this page cannot show notices');
        }
        const title = String(args.title || '').trim();
        const body = String(args.body || '').trim();
        if (!title && !body) {
            throw new BridgeError(ERR.BAD_ARGS, 'a notice needs a title or a body');
        }
        const id = ctx.pushNotice({
            title: title.slice(0, 120),
            body: body.slice(0, 400),
            severity: args.severity,
            key: args.key ? String(args.key).slice(0, 80) : '',
        });
        return { shown: !!id, id: id || null };
    },

    /**
     * lock — hold the tuning where it is.
     *
     *   { locked }        absolute
     *   { toggle: true }  the other one
     *
     * The padlock above the waterfall. With it on, frequency, mode and filter
     * stop responding — to this bridge as much as to the page: a `tune` sent
     * while locked succeeds as a message and moves nothing, exactly as a drag
     * across the waterfall does. Volume, squelch, DSP and the spectrum view are
     * not affected, so a client can go on doing everything else.
     *
     * Absolute by default, and for the same reason `mute` is: a controller with
     * a lock switch on it is reporting a position, and a toggle desynchronises
     * permanently the first time a message is missed. `toggle` is there for a
     * button that genuinely means "the other one".
     *
     * The operator is told either way, on screen, wherever they are looking —
     * a receiver that stopped tuning because something out of sight locked it is
     * indistinguishable from a broken one.
     */
    lock(args, ctx) {
        const wanted = bool(args, 'locked');
        if (wanted === null) {
            if (!bool(args, 'toggle')) throw new BridgeError(ERR.BAD_ARGS, 'locked or toggle is required');
            ctx.actions.toggleTuneLock();
            return { locked: !ctx.state().locked };
        }
        ctx.actions.setTuneLock(wanted);
        return { locked: wanted };
    },

    /**
     * vfotune — put VFOs somewhere without switching to them.
     *
     *   { vfos: [{ id: 'B', frequency?, mode? }, …] }
     *
     * `tune` is the receiver, which is one VFO; `vfo` switches, which retunes
     * it. This is for a client with a frequency for each: a radio with several
     * slices open, each followed by a VFO of its own. The one in use retunes
     * the receiver, one being listened to retunes its own audio, and a parked
     * one is stored and moves its mark on the spectrum. See lib/vfos.js moveVfo.
     *
     * A list, so four slices found at once are one message. Something malformed
     * refuses the whole of it, before anything moves. A VFO that could not be
     * put where it was asked is not an error, though — a slice on 2 m must not
     * stop the other three — so it comes back in `refused` with the reason:
     * `range`, `locked` or `empty`.
     */
    vfotune(args, ctx) {
        if (!Array.isArray(args.vfos) || !args.vfos.length || args.vfos.length > VFO_IDS.length) {
            throw new BridgeError(ERR.BAD_ARGS, `vfos must be a list of 1 to ${VFO_IDS.length}`);
        }
        const seen = new Set();
        const wanted = args.vfos.map((v) => {
            const { id, mode } = v || {};
            if (!VFO_IDS.includes(id)) {
                throw new BridgeError(ERR.BAD_ARGS, `no VFO "${id}" — one of ${VFO_IDS.join(', ')}`);
            }
            if (seen.has(id)) throw new BridgeError(ERR.BAD_ARGS, `VFO ${id} is there twice`);
            seen.add(id);
            const frequency = number(v, 'frequency');
            if (frequency !== null && !(frequency > 0)) {
                throw new BridgeError(ERR.BAD_ARGS, 'frequency must be above zero');
            }
            const hasMode = mode !== undefined && mode !== null;
            if (hasMode && !MODE_BY_ID[mode]) {
                throw new BridgeError(ERR.BAD_ARGS,
                    `no mode "${mode}" — one of ${MODES.map((m) => m.id).join(', ')}`);
            }
            if (frequency === null && !hasMode) {
                throw new BridgeError(ERR.BAD_ARGS, `nothing to tune VFO ${id} to`);
            }
            return { id, frequency, mode: hasMode ? mode : null };
        });

        const applied = [];
        const refused = [];
        for (const { id, frequency, mode } of wanted) {
            const reason = moveVfo(asRadio(ctx), id, { frequency, mode });
            if (reason) refused.push({ id, reason });
            else applied.push(id);
        }
        return { applied, refused };
    },

    /**
     * iqtune — move the VFO being listened to inside an IQ stream.
     *
     *   { frequency?, mode?, center? }
     *
     * In IQ, `tune` moves the whole stream; this moves the IQ demodulator's
     * selected VFO within it and leaves the stream alone. `mode` is one of the
     * demodulator's, not the receiver's: `mode` the command would leave IQ.
     *
     * `center` retunes the receiver as well. In the one command because the VFO
     * is kept as an offset from the centre: sent as a `tune` first, the offset
     * would be worked out against wherever the receiver was before it.
     *
     * With the tuning locked a new centre is not taken, and nor is the rest of
     * the command: it was for a stream that is not there. The reply says where
     * things are, as it does for `tune`.
     */
    iqtune(args, ctx) {
        const { tuning } = ctx.state();
        if (!isIQ(tuning.mode)) throw new BridgeError(ERR.UNSUPPORTED, 'the receiver is not in an IQ mode');
        const running = () => !!(ctx.iqDemodRunning && ctx.iqDemodRunning());

        const frequency = number(args, 'frequency');
        const center = number(args, 'center');
        if (center !== null) inRange(center, MIN_FREQ, MAX_FREQ, 'center');
        const mode = args.mode === undefined ? null : args.mode;
        if (mode !== null && !IQ_VFO_MODES.includes(mode)) {
            throw new BridgeError(ERR.BAD_ARGS, `no mode "${mode}" — one of ${IQ_VFO_MODES.join(', ')}`);
        }
        if (frequency === null && center === null && mode === null) {
            throw new BridgeError(ERR.BAD_ARGS, 'nothing to tune');
        }

        const moves = center !== null && Math.round(center) !== tuning.frequency;
        if (moves && ctx.actions.tuneRefused && ctx.actions.tuneRefused()) return iqVfoState(tuning, running());
        const next = moves ? { ...tuning, frequency: Math.round(center) } : tuning;
        // The VFO first: refused, it leaves the receiver where it was too.
        if (!tuneIQVfo(next.frequency, { frequency, mode })) {
            throw new BridgeError(ERR.BAD_ARGS, `frequency ${frequency} is outside the IQ stream`);
        }
        if (moves) ctx.actions.tuneTo({ frequency: next.frequency });
        return iqVfoState(next, running());
    },
};

function viewOf(ctx) {
    const { view } = ctx.state();
    return {
        centerFreq: view.centerFreq,
        span: view.span,
        binBandwidth: view.binBandwidth,
        binCount: view.binCount,
    };
}

export const COMMAND_NAMES = Object.keys(COMMANDS);

export function runCommand(name, args, ctx) {
    const fn = COMMANDS[name];
    if (!fn) {
        throw new BridgeError(ERR.UNSUPPORTED,
            `no command "${name}" — one of ${COMMAND_NAMES.join(', ')}`);
    }
    return fn(args || {}, ctx);
}
