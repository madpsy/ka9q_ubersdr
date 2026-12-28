// What each topic looks like on the wire.
//
// Pure: a plain object in, a plain object out. BridgeHost gathers the pieces
// from React and calls these; nothing here knows where they came from, which is
// what lets every field of the published API be pinned by a test.
//
// Two rules the whole thing depends on:
//
//   * Fixed shape. A topic always carries the same keys, so a client can diff,
//     merge and rely on a field existing. Missing values are null, never
//     absent.
//   * Rounded at the source. Signal values are rounded to a tenth of a dB here
//     rather than at the receiving end, because the patch diffing upstream is
//     by value: unrounded floats would put a "change" on the wire ten times a
//     second forever, and the rate limit would be spending its budget on noise.

import { MAX_FREQ, MIN_FREQ, MODES, bandwidthLimits } from '../radio/constants.js';
import { bandsInRange } from '../lib/bands.js';
import { dbfsToSUnits } from '../lib/format.js';
import { catalogue } from '../controls/functions.js';

const num = (v) => (Number.isFinite(v) ? v : null);
const round = (v, dp) => (Number.isFinite(v) ? Math.round(v * 10 ** dp) / 10 ** dp : null);

// The server's "nothing here" reading. v1 and v2 both use values below -900 to
// mean no measurement rather than a very quiet one, and a client plotting -999
// as a signal level would draw a cliff.
const isReading = (v) => Number.isFinite(v) && v > -900;

export function tuningSnapshot(src) {
    const t = src.tuning || {};
    return {
        frequency: num(t.frequency),
        mode: t.mode || null,
        bandwidthLow: num(t.bandwidthLow),
        bandwidthHigh: num(t.bandwidthHigh),
        vfo: src.vfo || null,
        band: src.band || null,
        // The tuning lock. On this topic and not one of its own because it is a
        // property of the tuning: it is exactly the three fields above that stop
        // responding, and a client that shows a frequency is the one that has to
        // explain why its tune command did nothing.
        locked: !!src.locked,
        // How far this receiver tunes, so a bridge client can bound its own input
        // instead of guessing. Without these the browser extensions each carried a
        // hardcoded 10 kHz - 30 MHz gate, which refused to send anything above 30 MHz
        // on a receiver that reaches 60 — and refused it *locally*, so commands.js
        // never saw the command and could not answer bad_args for it.
        //
        // On `tuning` rather than a static topic because it is not static: MIN_FREQ and
        // MAX_FREQ are live bindings that change when /api/description lands, and a
        // client that subscribed before that would have cached the fallback forever.
        // Every tuning update recarries them, so a late subscriber and an early one end
        // up with the same numbers.
        minFrequency: num(MIN_FREQ),
        maxFrequency: num(MAX_FREQ),
    };
}

/**
 * All four VFOs, not just the one in use.
 *
 * `tuning` carries the active VFO — which is what a client wants nearly always —
 * and until this existed that was the *only* way to see a frequency. Reading the
 * other three meant switching to each in turn, which really retunes the
 * receiver: audible, and rude on a receiver other people are listening to. So a
 * panel that simply wanted to show four frequencies could not be written.
 *
 * The one subtlety is which value each slot takes. lib/vfos.js deliberately does
 * not keep the *active* slot's stored copy up to date — while a VFO is selected
 * the live receiver is that VFO, and the stored value is written only when you
 * switch away, which avoids a localStorage write on every turn of the dial. So
 * the active slot is filled from live tuning here and the rest from their stored
 * copies, or the active one would report wherever the dial was when it was last
 * selected.
 *
 * A slot that has never been used is `null` rather than absent: four entries,
 * always, in order, so a client can lay out four rows without counting.
 */
export function vfosSnapshot(src) {
    const state = src.vfos || {};
    const slots = state.slots || {};
    const active = state.active || src.vfo || null;
    const live = src.tuning || {};

    return {
        active,
        slots: (state.ids || ['A', 'B', 'C', 'D']).map((id) => {
            if (id === active) {
                return {
                    id,
                    active: true,
                    frequency: num(live.frequency),
                    mode: live.mode || null,
                    bandwidthLow: num(live.bandwidthLow),
                    bandwidthHigh: num(live.bandwidthHigh),
                };
            }
            const slot = slots[id];
            if (!slot) return { id, active: false, frequency: null, mode: null, bandwidthLow: null, bandwidthHigh: null };
            return {
                id,
                active: false,
                frequency: num(slot.frequency),
                mode: slot.mode || null,
                bandwidthLow: num(slot.bandwidthLow),
                bandwidthHigh: num(slot.bandwidthHigh),
            };
        }),
    };
}

/**
 * (1.11) Where the page is listening inside an IQ stream.
 *
 * In an IQ mode `tuning.frequency` is the centre of the stream, and the signal
 * being heard is wherever the IQ demodulator's selected VFO is. All null outside
 * IQ, where the two are the same thing and `tuning` says it. See lib/iqVfo.js.
 */
export function iqVfoSnapshot(src) {
    const v = src.iqVfo || {};
    return {
        vfo: v.vfo || null,
        frequency: num(v.frequency),
        offset: num(v.offset),
        mode: v.mode || null,
        span: num(v.span),
        running: !!v.running,
    };
}

/**
 * What is on the dial, and what is either side of it.
 *
 * The most common thing a client wants to know about a receiver after the
 * frequency itself — "what station is this?" — and until this existed there was
 * no way to ask. Server bookmarks could be fetched from the API, but the
 * operator's *local* bookmarks live only in the page, and the merged answer for
 * the current dial was computed in the page and never left it.
 *
 * `at` is what the dial is sitting on, `prev` and `next` are the nearest either
 * side. All three are null when nothing matches, which on a quiet band is most
 * of the time.
 */
export function markersSnapshot(src) {
    const near = src.markersAtDial || {};
    const one = (m) => (m ? {
        frequency: num(m.freq),
        mode: m.mode || null,
        name: m.name || '',
        callsign: m.call || '',
        type: m.type || null,
        countryCode: m.countryCode || '',
    } : null);
    return {
        at: one(near.at),
        prev: one(near.prev),
        next: one(near.next),
        count: Number.isFinite(Number(src.markerCount)) ? Number(src.markerCount) : 0,
    };
}

/**
 * DX, CW and digital spots, as the page already has them.
 *
 * A client can reach the same feeds itself, and several doing so means several
 * streams off one receiver for the same data. The page multiplexes them into one
 * store (lib/spotStore.js); this shares it.
 *
 * Acquired lazily. The server sends nothing until a stream is asked for, so the
 * page subscribes only while somebody is subscribed to this topic — see the
 * demand hook in host.js. A client that merely `get`s it once will find whatever
 * happens to be held, which may be nothing.
 */
export function spotsSnapshot(src) {
    const feeds = src.spots || {};
    const trim = (list) => (Array.isArray(list) ? list : []).slice(0, 100).map((sp) => ({
        frequency: num(sp.frequency),
        mode: sp.mode || null,
        callsign: sp.callsign || '',
        spotter: sp.spotter || '',
        comment: sp.comment || '',
        countryCode: sp.countryCode || '',
        // Only the CW and digital feeds carry one, and only sometimes — the
        // skimmer needs QRZ lookup on, and a cluster spot never has it.
        grid: sp.grid || '',
        snr: num(sp.snr),
        at: num(sp.at),
    }));
    return {
        dx: trim(feeds.dx),
        cw: trim(feeds.cw),
        digital: trim(feeds.digital),
    };
}

export function audioSnapshot(src) {
    const a = src.audio || {};
    const sq = src.squelch || {};
    return {
        volume: num(a.volume),
        muted: !!a.muted,
        // Silenced for a moment by something other than the user's mute — a
        // transmitting rig, an extension speaking over it. Reported separately
        // so a client showing a mute button shows the *mute*, and nothing has
        // to guess why the audio stopped.
        ducked: !!a.ducked,
        channel: a.channel || 'both',
        bufferSec: num(a.bufferSec),
        squelch: {
            value: num(sq.value),
            enabled: !!sq.enabled,
            threshold: num(sq.threshold),
            // Whether the gate is passing audio *now* — a live reading, not a
            // setting, and the one a client actually watches.
            open: src.squelchOpen === undefined ? null : !!src.squelchOpen,
        },
    };
}

export function signalSnapshot(src) {
    const m = src.meters || {};
    const dbfs = isReading(m.basebandPower) ? m.basebandPower : null;
    return {
        dbfs: round(dbfs, 1),
        // Noise power over the demodulator passband, dBFS — the same units as
        // `dbfs` above, so `dbfs - noise` is the `snr` beside it.
        noise: isReading(m.noisePower) ? round(m.noisePower, 1) : null,
        snr: isReading(m.snr) ? round(m.snr, 1) : null,
        // The S-meter reading the page is showing, so a client's meter agrees
        // with the one on screen rather than re-deriving it from dBFS with a
        // different curve — which is exactly what the old extension did.
        s: dbfs === null ? null : round(dbfsToSUnits(dbfs), 1),
        level: round(m.level, 3),
        clipping: !!m.clipping,
    };
}

export function spectrumSnapshot(src) {
    const v = src.view || {};
    return {
        centerFreq: num(v.centerFreq),
        span: num(v.span),
        binBandwidth: num(v.binBandwidth),
        binCount: num(v.binCount),
        follow: !!src.follow,
    };
}

export function sessionSnapshot(src) {
    const s = src.session || {};
    return {
        id: src.sessionId || null,
        receiverId: src.receiverId || null,
        // v2's word for "audio is playing" — the old page called this
        // audioStarted and read it off an overlay's CSS class.
        running: !!src.running,
        maxSec: num(s.maxSec),
        idleSec: num(s.idleSec),
        startedAt: num(s.startedAt),
        // (1.9) The wide IQ presets this session may use — the server's
        // allowed_iq_modes. Plain `iq` is always available and never listed.
        allowedIQModes: Array.isArray(src.allowedIQModes)
            ? src.allowedIQModes.filter((m) => typeof m === 'string')
            : [],
    };
}

export function pageSnapshot(src) {
    return { url: src.url || null, title: src.title || null };
}

// --- reference data ---------------------------------------------------------

/**
 * Every mode with its default passband and the widest one the receiver allows.
 *
 * A client that lets someone type passband edges needs the limits, and a client
 * that lists modes should list *these* rather than a copy that goes stale the
 * day a mode is added.
 */
export function modesSnapshot() {
    return MODES.map((m) => {
        const limits = bandwidthLimits(m.id);
        return {
            id: m.id,
            label: m.label,
            group: m.group,
            default: { low: m.low, high: m.high },
            limits: { min: limits.min, max: limits.max, sideband: limits.sideband },
        };
    });
}

export function bandsSnapshot() {
    // Only what this receiver can reach. A bridge client reads this to decide where it
    // can go, and 6m is in the band list whether or not the front end gets there — the
    // tune command would refuse it, but offering a band and then rejecting the tune is
    // the worse half of that exchange.
    return bandsInRange(MIN_FREQ, MAX_FREQ).map(([name, min, max]) => ({ name, min, max }));
}

/**
 * The mappable function catalogue, which is what `run` addresses.
 *
 * The same list the MIDI, FlexControl and keyboard panels show, so a client can
 * offer everything this receiver can do without a protocol change when the list
 * grows. `needs` says which ones this instance actually has hardware for.
 */
export function functionsSnapshot(src) {
    return catalogue(src.dspSchemas || null, src.hardware || null).map((f) => ({
        id: f.id,
        label: f.label,
        group: f.group,
        encoder: !!f.encoder,
        repeat: !!f.repeat,
        needs: f.needs || null,
    }));
}

/**
 * Where every panel is, and whether it is shown.
 *
 * The whole registry rather than only what is on screen: a client offering to
 * bring a panel back has to be able to name one that is currently hidden, which
 * is the case the desktop client's Layout menu exists for.
 *
 * `title` travels with the id because the ids are internal — a menu built from
 * this should read "Space weather", not "spaceweather" — and `unhideable`
 * because the Layout panel is the one that brings the others back, so a client
 * offering to hide it would be offering a dead end.
 */
export function layoutSnapshot(src) {
    const layout = src.layout;
    if (!layout) return { panels: [], docks: [] };
    return {
        panels: (layout.panels || []).map((p) => ({
            id: p.id,
            title: p.title,
            // SVG markup, for a client that wants to draw the panel's own icon
            // beside its name. Empty where there is none.
            icon: p.icon || '',
            placement: p.placement,
            hidden: !!p.hidden,
            unhideable: !!p.unhideable,
        })),
        docks: (layout.docks || []).map((d) => ({ id: d.id, collapsed: !!d.collapsed })),
        // The same grouping a phone's tab bar uses, in its order, so a client
        // building a menu can arrange fifty panels the way the app does.
        // Every panel appears in exactly one group.
        groups: (layout.groups || []).map((g) => ({
            id: g.id,
            title: g.title,
            icon: g.icon || '',
            panels: [...(g.panels || [])],
        })),
    };
}

/**
 * What the Radio Control panel is asking a transport to do.
 *
 * A provider reads this to know whether it is the one selected, what the
 * operator typed into its fields, and which way the sync is meant to run. Only
 * the selected transport's settings travel: a provider has no business reading
 * the address somebody typed for a different one.
 */
export function radioControlSnapshot(src) {
    const rs = (src.controlSettings && src.controlSettings.radiosync) || {};
    const transport = rs.transport || 'serial';
    return {
        transport,
        connect: !!rs.connect,
        direction: rs.direction || 'sdr-to-radio',
        syncFrequency: rs.syncFrequency !== false,
        syncMode: rs.syncMode !== false,
        muteOnTx: rs.muteOnTx !== false,
        config: (transport !== 'serial' && rs.providers && rs.providers[transport]) || {},
    };
}

/**
 * What the SDR Control panel is asking of a surface something else provides.
 *
 * The mirror of `radiocontrol`: which surface is chosen, what was typed into
 * its fields, and whether it should be running. Only the chosen one's settings
 * travel — a surface has no business reading what was typed for another.
 */
export function sdrControlSnapshot(src) {
    const cfg = src.controlSettings || {};
    const surface = cfg.surface || 'off';
    // The surfaces this page opens itself (mappings.js SURFACES), spelled out
    // rather than imported so the bridge does not pull in the whole control
    // catalogue. Anything else is somebody else's to run.
    const external = !['off', 'flexcontrol', 'rc28', 'tm2', 'ecoder', 'midi', 'gamepad', 'dial'].includes(surface);
    return {
        surface,
        // Whether this page is asking that surface to run. The built-in ones
        // are opened by a button press here, so this only means anything for a
        // surface somebody else is hosting.
        running: external,
        config: (external && cfg.surfaces && cfg.surfaces[surface]) || {},
        // (1.9) The page's later answer to the surface's IQ request — see the
        // `surface` command's `iq` action. null until there is one.
        iq: (external && src.surfaceIQ) || null,
    };
}

export const SNAPSHOTS = {
    tuning: tuningSnapshot,
    vfos: vfosSnapshot,
    iqvfo: iqVfoSnapshot,
    markers: markersSnapshot,
    spots: spotsSnapshot,
    layout: layoutSnapshot,
    radiocontrol: radioControlSnapshot,
    sdrcontrol: sdrControlSnapshot,
    audio: audioSnapshot,
    signal: signalSnapshot,
    spectrum: spectrumSnapshot,
    session: sessionSnapshot,
    page: pageSnapshot,
    modes: modesSnapshot,
    bands: bandsSnapshot,
    functions: functionsSnapshot,
};

export function snapshotFor(topic, src) {
    const fn = SNAPSHOTS[topic];
    return fn ? fn(src || {}) : null;
}

// --- the descriptor ---------------------------------------------------------

/**
 * What `announce` carries: who this is, what it can do, and how to talk to it.
 *
 * `receiver.id` is the instance's `public_uuid` from /api/description — stable
 * across sessions and reloads, unlike the session id. A client keeping a list
 * of receivers should key on that; one tracking a live connection wants the
 * session id. Both are here because they answer different questions.
 */
export function describePage(src) {
    const info = src.serverInfo || {};
    const rx = info.receiver || {};
    return {
        app: 'ubersdr',
        ui: 'v2',
        api: src.api,
        receiver: {
            id: info.public_uuid || null,
            name: rx.name || null,
            callsign: rx.callsign || null,
            location: rx.location || null,
            url: rx.public_url || null,
            serverVersion: info.version || null,
        },
        session: sessionSnapshot(src),
        page: pageSnapshot(src),
        capabilities: src.capabilities || [],
        topics: src.topics || [],
        commands: src.commands || [],
    };
}
