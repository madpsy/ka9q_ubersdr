// Keeps hardware control running whether or not its panels are on screen.
//
// A collapsed section is unmounted, so anything a panel owns stops when it is
// collapsed. That is right for a mapping table and wrong for the mapping itself:
// a MIDI surface, a FlexControl, an RC-28 or a game controller is enabled once and then expected to keep
// working, and the badge above the spectrum says it is — so it has to be true.
// The same for a synced radio, whose live view of the receiver was owned by the
// Radio control panel and froze when that panel closed.
//
// Mounted for the life of the page beside the other watchers. It renders
// nothing: it holds the radio facade and points the two things that need it at
// it. Setup — picking a surface, learning a control, choosing a rig — stays in
// the panels, where it belongs.

import { useEffect, useRef } from '../react.js';
import { useRadio } from '../radio/RadioContext.jsx';
import { useControlContext, useControlState, useHardware } from '../controls/panel.jsx';
import {
    onControlResult, setControlContext, setControlDescriber, setSurfaceMappings, tryAutoConnect, watchSurface,
} from '../controls/dispatch.js';
import { functionIsContinuous, functionLabel, functionLit } from '../controls/functions.js';
import { rumbleSettings } from '../controls/gamepad.js';
import { isCCKey } from '../controls/webmidi.js';
import { flexAvailable } from '../controls/flexcontrol.js';
import { rc28Available } from '../controls/rc28.js';
import { tm2Available } from '../controls/tm2.js';
import { ecoderAvailable, setEcoderKeyNames } from '../controls/ecoder.js';
import { getVfos } from '../lib/vfos.js';
import { indicatorLeds, ledSettings } from '../controls/rc28leds.js';
import { MAX_FREQ, MIN_FREQ, isIQ, squelchEnabled, squelchThreshold } from '../radio/constants.js';
import { getRecorder } from '../lib/recorder.js';
import { pushNotification } from '../lib/notifications.js';
import { serialAvailable } from '../controls/radiosync.js';
import { onProviders, providerStatus } from '../controls/radioProviders.js';
import { dialLinkFor } from '../lib/hostPanels.js';
import {
    getDial, getEcoder, getGamepad, getRc28, getSurface, getSync, getTm2, releaseSurfaceExcept, surfaceKeyLabel,
} from '../controls/sources.js';

// How often the RC-28's lamps are brought up to date. Polled rather than
// subscribed because what they show is spread over three places — the radio
// state, the squelch meter (a mutable object nothing re-renders for) and the
// recorder — and a quarter-second late is not late for a lamp. The driver only
// writes when the byte changes, so a poll that finds nothing new costs nothing.
const LED_POLL_MS = 250;

// How often the Dial's screen is brought up to date. Its SNR meter wants to
// move, so faster than the RC-28's lamps; the driver sends only what changed,
// and only one GATT write at a time, so a quiet receiver costs nothing.
const DIAL_POLL_MS = 100;

// The TM-2's LCD, at the Dial's pace for the same reason — its S-meter moves.
// The driver writes only frames that differ, one at a time.
const TM2_POLL_MS = 100;

// The Dial's waterfall background: a steady, modest rate — the dial runs on a
// battery, and every line is a full-screen redraw there. Each is ~170 bytes,
// so five a second is under 1 KB/s next to the state record.
const DIAL_SPECTRUM_MS = 200;
// The desktop app's extra Bluetooth reconnect tries after a receiver opens — see
// the auto-connect effect below.
const DIAL_DESKTOP_RETRY_MS = [3_000, 10_000, 30_000];

// How long after a control on the pad the receiver's own state is read back
// for a toggle's rumble. Long enough for the render the action caused.
const LIT_READ_MS = 80;
// Tuning ticks only follow the pad: a retune from the spectrum or a bookmark
// within this long of the last stick movement is still the stick's.
const TICK_WINDOW_MS = 400;
const REFUSED_GAP_MS = 1500;

export default function ControlWatch() {
    const radio = useRadio();
    const [cfg, updateCfg] = useControlState();
    const hw = useHardware();
    const ctx = useControlContext(cfg.stepHz);

    const surface = cfg.surface;
    const dspSchemas = radio.dsp.schemas;

    // During render, not in an effect: the facade's identity never changes, and
    // a surface that moves between this render and the effect that would have
    // published it should act on the receiver as it is now.
    setControlContext(ctx);
    // The radio sync reads the receiver through the same facade. It used to be
    // handed the Radio control panel's, which stopped being updated the moment
    // that panel was collapsed.
    const sync = getSync();
    sync.setContext(ctx);

    useEffect(() => {
        setSurfaceMappings(surface, cfg[surface]?.mappings);
    }, [surface, cfg]);

    // Which CC addresses are endless encoders rather than faders. The surface
    // needs this to tell a delta from a position, and it is not cosmetic: a
    // position arriving on a dial function is *refused* — turning it into a
    // press would tune one way whichever way the wheel went — so without this
    // every encoder on the surface is dead. It was the panel's, which is why a
    // page loaded with the panel collapsed connected the dial and then ignored
    // everything it sent.
    useEffect(() => {
        if (surface !== 'midi') return;
        const rel = {};
        for (const [key, m] of Object.entries(cfg.midi?.mappings || {})) {
            if (m.relative) rel[key] = true;
        }
        getSurface('midi').setRelative(rel);
    }, [surface, cfg]);

    // Which of a game controller's controls send a stream rather than single
    // presses — a stick half as a rate, a held button repeating. Decided by
    // the function each is mapped to, which only the catalogue knows; the
    // driver needs it before the first frame. See controls/gamepad.js.
    useEffect(() => {
        if (surface !== 'gamepad') return;
        const cont = {};
        for (const [key, m] of Object.entries(cfg.gamepad?.mappings || {})) {
            if (m && functionIsContinuous(m.function, dspSchemas, hw)) cont[key] = true;
        }
        getGamepad().setContinuous(cont);
    }, [surface, cfg, dspSchemas, hw]);

    // Named here because naming a function needs the DSP schemas and the
    // hardware list, and dispatch.js has neither.
    useEffect(() => {
        setControlDescriber((id, key, fn) => {
            const isMidi = id === 'midi';
            const label = surfaceKeyLabel(id)(key);
            const why = isMidi && isCCKey(key)
                ? 'if it is an endless encoder, press “fader” on its row to say so'
                : 'that function cannot be driven by this control';
            return `${label} → ${functionLabel(fn, dspSchemas, hw)} ignored — ${why}`;
        });
    }, [dspSchemas, hw]);

    useEffect(() => watchSurface(surface), [surface]);

    // Exactly one surface may hold hardware. Released when the choice changes
    // and at no other time — never on unmount, because a panel unmounts every
    // time it is dragged to another dock and a dock drag must not close a
    // serial port. Here rather than in the panel because it is a fact about the
    // setting, not about anything being on screen.
    useEffect(() => { releaseSurfaceExcept(surface); }, [surface]);

    // Connecting on its own: on arrival, and again whenever the hardware turns
    // up. Both were the panel's, and the panel does not open by default — so a
    // receiver left running reconnected its dial only if somebody happened to
    // expand the section.
    //
    // The settings are read through a ref because these subscriptions are made
    // once per surface and must see the current ones, not the render that
    // happened to set them up.
    const confRef = useRef(null);
    confRef.current = cfg[surface];

    // How the Dial is reached. Applied here as well as in the panel, so a
    // receiver nobody has opened the panel on still connects the chosen way.
    const dialLink = dialLinkFor(cfg.dial && cfg.dial.link);
    useEffect(() => { getDial().setLink(dialLink); }, [dialLink]);

    useEffect(() => {
        if (!surface || surface === 'off') return undefined;
        const attempt = () => tryAutoConnect(surface, confRef.current);
        attempt();

        if (surface === 'midi' || surface === 'gamepad') {
            const s = getSurface(surface);
            // MIDI has no device list until access is granted, and a pad none
            // until a button on it is pressed; either list changing is also
            // the hotplug signal.
            s.open().then((granted) => { if (granted) attempt(); }).catch(() => {});
            return s.on('devices', attempt);
        }
        // Web Bluetooth has no hotplug event for a device this page has not
        // connected to; in a browser the one attempt above (where it can
        // remember devices at all) is all there is. The desktop app reconnects
        // without a picker (controls/dial.js, desktopRememberedDial), so there a
        // few more tries stand in for the event: a receiver opened just as the
        // last one let go of the dial, or before the dial was switched on, still
        // finds it. Each is quiet and does nothing once connected. Over USB the
        // Dial is a serial port, with Web Serial's hotplug event below.
        if (surface === 'dial' && dialLink !== 'usb') {
            const host = typeof window !== 'undefined' ? window.ubersdrDesktop : null;
            if (!host || typeof host.bluetoothAutoConnect !== 'function') return undefined;
            const timers = DIAL_DESKTOP_RETRY_MS.map((ms) => setTimeout(attempt, ms));
            return () => timers.forEach(clearTimeout);
        }
        // WebHID's own hotplug event, for the same reason as Web Serial's below.
        if (surface === 'rc28' || surface === 'tm2' || surface === 'ecoder') {
            const hid = surface === 'rc28' ? rc28Available() : surface === 'tm2' ? tm2Available() : ecoderAvailable();
            if (!hid) return undefined;
            navigator.hid.addEventListener('connect', attempt);
            return () => navigator.hid.removeEventListener('connect', attempt);
        }
        // Web Serial's own hotplug event. Without it a FlexControl plugged in
        // after load would wait for a reload.
        if (!flexAvailable()) return undefined;
        navigator.serial.addEventListener('connect', attempt);
        return () => navigator.serial.removeEventListener('connect', attempt);
    }, [surface, dialLink]);

    // The RC-28's lamps. Read through a ref because the poll is set up once per
    // surface and must see the current render's receiver and settings.
    const ledRef = useRef(null);
    ledRef.current = {
        conf: cfg.rc28,
        receiverUp: radio.audioState === 'open',
        squelchOn: squelchEnabled(radio.squelch.value),
        meters: radio.meters,
        player: radio.player,
    };
    useEffect(() => {
        if (surface !== 'rc28') return undefined;
        const rc28 = getRc28();
        const update = () => {
            const l = ledRef.current;
            const settings = ledSettings(l.conf && l.conf.leds);
            rc28.setHoldFeedback(settings.hold);
            rc28.setIndicators(indicatorLeds({
                settings,
                mappings: l.conf && l.conf.mappings,
                ctx,
                receiverUp: l.receiverUp,
                // The meter reads open whenever no threshold is set, because
                // nothing is gating the audio. That is not a signal, so the
                // lamp only means anything with the squelch on.
                squelchOpen: l.squelchOn && !!(l.meters.current && l.meters.current.squelchOpen),
                recording: getRecorder(l.player).state === 'recording',
            }));
        };
        update();
        const t = setInterval(update, LED_POLL_MS);
        return () => clearInterval(t);
    }, [surface, ctx]);

    // The E-Coder: its settings, which of its controls have a hold or a Shift
    // mapping (a press with no hold fires as it goes down, so the driver has
    // to know), and the names its keys go by in the mapping table.
    const ecoderConf = cfg.ecoder;
    useEffect(() => {
        if (surface !== 'ecoder' || !ecoderConf) return;
        const ecoder = getEcoder();
        ecoder.setSettings(ecoderConf.settings);
        ecoder.setMapped(Object.keys(ecoderConf.mappings || {}));
        setEcoderKeyNames(ecoderConf.settings && ecoderConf.settings.labels);
    }, [surface, ecoderConf]);

    // Its LEDs and backlight, polled as the RC-28's lamps are and for the same
    // reasons; the driver writes only a byte that changed. The mode goes too,
    // for the dial's rate by the mode.
    const ecoderRef = useRef(null);
    ecoderRef.current = {
        mode: radio.tuning.mode,
        receiving: radio.audioState === 'open',
        squelchOn: squelchEnabled(radio.squelch.value),
        meters: radio.meters,
        player: radio.player,
    };
    useEffect(() => {
        if (surface !== 'ecoder') return undefined;
        const ecoder = getEcoder();
        const lit = (id) => functionLit(id, ctx) === true;
        const update = () => {
            const e = ecoderRef.current;
            ecoder.setMode(e.mode);
            if (!ecoder.connected) return;
            ecoder.setLit({
                receiving: e.receiving,
                // Open with no threshold means nothing is gating, not a signal.
                signal: e.squelchOn && !!(e.meters.current && e.meters.current.squelchOpen),
                squelch: e.squelchOn,
                mute: lit('mute_toggle'),
                lock: lit('tune_lock_toggle'),
                recording: getRecorder(e.player).state === 'recording',
                nr: lit('nr_toggle_any'),
                nb: lit('nb_toggle'),
                visible: typeof document === 'undefined' || document.visibilityState !== 'hidden',
            });
        };
        update();
        const t = setInterval(update, LED_POLL_MS);
        const off = ecoder.on('state', update);
        return () => { clearInterval(t); off(); };
    }, [surface, ctx]);

    // The Dial is the one two-way surface: its screen shows this receiver.
    // Polled for the same reason as the RC-28's lamps — the SNR and the squelch
    // gate live in a mutable meter nothing re-renders for.
    const dialRef = useRef(null);
    dialRef.current = {
        tuning: radio.tuning,
        audio: radio.audio,
        squelch: radio.squelch,
        meters: radio.meters,
        audioUp: radio.audioState === 'open',
        locked: radio.locked,
        // What the dial's TUNE page steps by (freq_rx_step): the Receiver panel's.
        stepHz: ctx.state().tuneStep,
        name: (radio.serverInfo && radio.serverInfo.receiver
            && (radio.serverInfo.receiver.callsign || radio.serverInfo.receiver.name)) || '',
    };
    // The state send, shared with the spectrum handler below: Chrome slows
    // timers in a tab that isn't in front to about once a second, which put the
    // dial a second or two behind. Spectrum frames arrive over the socket and
    // aren't throttled, so they drive the sends too; the timer is the fallback.
    const dialUpdateRef = useRef(null);
    useEffect(() => {
        if (surface !== 'dial') return undefined;
        const dial = getDial();
        let sentName = null;
        let lastSent = 0;
        const update = () => {
            lastSent = performance.now();
            if (!dial.connected) { sentName = null; return; }
            const d = dialRef.current;
            const m = d.meters.current || {};
            const sqOn = squelchEnabled(d.squelch.value);
            dial.setState({
                frequency: d.tuning.frequency,
                mode: d.tuning.mode,
                snr: m.snr,
                dbfs: m.basebandPower,
                audioUp: d.audioUp,
                squelchOn: sqOn,
                // Open with no threshold means nothing is gating, not a signal.
                squelchOpen: sqOn && !!m.squelchOpen,
                muted: !!d.audio.muted,
                locked: !!d.locked,
                volume: d.audio.volume,
                squelchDb: sqOn ? squelchThreshold(d.squelch.value) : null,
                bwLow: d.tuning.bandwidthLow,
                bwHigh: d.tuning.bandwidthHigh,
                stepHz: d.stepHz,
                // Live bindings: the description's tuning_range once it lands.
                minHz: MIN_FREQ,
                maxHz: MAX_FREQ,
            });
            if (d.name !== sentName) { sentName = d.name; dial.setName(d.name); }
        };
        update();
        dialUpdateRef.current = () => { if (performance.now() - lastSent >= DIAL_POLL_MS) update(); };
        const t = setInterval(update, DIAL_POLL_MS);
        const off = dial.on('state', () => { sentName = null; update(); });
        return () => { clearInterval(t); off(); dialUpdateRef.current = null; };
    }, [surface]);

    // The Dial's waterfall background: the latest spectrum frame, sent at a
    // fixed rate rather than per frame, and only while a dial is connected.
    const spectrumConn = radio.spectrumConn;
    useEffect(() => {
        if (surface !== 'dial' || !spectrumConn) return undefined;
        const dial = getDial();
        // Paced by the dial's own setting (battery 5/s or smooth 10/s), and
        // driven by the frames themselves rather than a timer, so a tab in the
        // background doesn't starve the dial (see dialUpdateRef above).
        let lastLine = 0;
        const off = spectrumConn.on('frame', (f) => {
            if (!dial.connected) return;
            const now = performance.now();
            if (dialUpdateRef.current) dialUpdateRef.current();
            if (now - lastLine < (dial.spectrumIntervalMs || DIAL_SPECTRUM_MS) - 5) return;
            lastLine = now;
            const span = (spectrumConn.binBandwidth || 0) * f.bins.length;
            dial.setSpectrum(f.bins, Number(f.frequency), span);
        });
        return off;
    }, [surface, spectrumConn]);

    // The TM-2's LCD shows the receiver, as the Dial's screen does: the same
    // state, read through a ref and polled for the same reason (the meter is a
    // mutable object nothing re-renders for), plus what the TM-2's display
    // has room for that the Dial's does not — the VFO and noise reduction.
    const tm2Ref = useRef(null);
    tm2Ref.current = {
        tuning: radio.tuning,
        audio: radio.audio,
        squelch: radio.squelch,
        meters: radio.meters,
        dsp: radio.dsp,
        noise: radio.noise,
        audioUp: radio.audioState === 'open',
        locked: radio.locked,
        stepHz: ctx.state().tuneStep,
        display: cfg.tm2 && cfg.tm2.display,
    };
    // Driven by spectrum frames as well as the timer, as the Dial's is (see
    // dialUpdateRef): a hardware console is used with the page behind other
    // windows, where Chrome slows timers to once a second and the LCD would
    // trail its own knob.
    const tm2UpdateRef = useRef(null);
    useEffect(() => {
        if (surface !== 'tm2') return undefined;
        const tm2 = getTm2();
        let settings = null;
        let lastSent = 0;
        const update = () => {
            lastSent = performance.now();
            if (!tm2.connected) { settings = null; return; }
            const d = tm2Ref.current;
            const m = d.meters.current || {};
            const sqOn = squelchEnabled(d.squelch.value);
            const nb = (d.noise && d.noise.nb) || {};
            const nr = (d.noise && d.noise.nr) || {};
            // A new object only when the operator changes something.
            if (d.display !== settings) { settings = d.display; tm2.setSettings(settings); }
            tm2.setReceiver({
                frequency: d.tuning.frequency,
                mode: d.tuning.mode,
                stepHz: d.stepHz,
                dbfs: m.basebandPower,
                snr: m.snr,
                audioUp: d.audioUp,
                squelchOn: sqOn,
                // Open with no threshold means nothing is gating, not a signal.
                squelchOpen: sqOn && !!m.squelchOpen,
                squelchDb: sqOn ? squelchThreshold(d.squelch.value) : null,
                muted: !!d.audio.muted,
                volume: d.audio.volume,
                locked: !!d.locked,
                bwLow: d.tuning.bandwidthLow,
                bwHigh: d.tuning.bandwidthHigh,
                vfo: getVfos().active,
                dspEnabled: !!(d.dsp && d.dsp.enabled),
                dspFilter: (d.dsp && d.dsp.filter) || '',
                dspAvailable: !!(d.dsp && Array.isArray(d.dsp.schemas) && d.dsp.schemas.length),
                nbEnabled: !!nb.enabled,
                nbThresholdDb: nb.thresholdDb,
                nbWidthMs: nb.widthMs,
                cnrEnabled: !!nr.enabled,
                cnrType: nr.type,
                cnrStrength: nr.strength,
                cnrMakeupDb: nr.makeupDb,
                cnrFloor: nr.floor,
                cnrAdaptRate: nr.adaptRate,
                iq: isIQ(d.tuning.mode),
            });
        };
        update();
        tm2UpdateRef.current = () => { if (performance.now() - lastSent >= TM2_POLL_MS) update(); };
        const t = setInterval(update, TM2_POLL_MS);
        const off = tm2.on('state', () => { settings = null; update(); });
        // What a control of the TM-2's just ran, so the display shows what it
        // set: the knob's mapped function, not the name of its page.
        const offResult = onControlResult((id, key, fn, ok) => {
            if (id === 'tm2') tm2.noteResult(key, fn, ok);
        });
        return () => { clearInterval(t); off(); offResult(); tm2UpdateRef.current = null; };
    }, [surface, ctx]);

    useEffect(() => {
        if (surface !== 'tm2' || !spectrumConn) return undefined;
        return spectrumConn.on('frame', () => { if (tm2UpdateRef.current) tm2UpdateRef.current(); });
    }, [surface, spectrumConn]);

    // A game controller's rumble: what a press did, felt rather than seen.
    // Every part of it is the operator's to turn off, and none of it runs for
    // a pad without a motor — rumble() is quiet then. Settings through a ref,
    // because the subscriptions are made once per surface.
    const rumbleRef = useRef(null);
    rumbleRef.current = rumbleSettings(cfg.gamepad && cfg.gamepad.rumble);
    const padInputAt = useRef(0);
    useEffect(() => {
        if (surface !== 'gamepad') return undefined;
        const pad = getGamepad();
        const buzz = (name) => {
            const r = rumbleRef.current;
            if (r.enabled) pad.rumble(name, r.strength);
        };
        const timers = new Set();
        let refusedAt = 0;
        const offs = [
            pad.on('state', (st) => { if (st.connected && rumbleRef.current.confirm) buzz('confirm'); }),
            pad.on('input', () => { padInputAt.current = Date.now(); }),
            onControlResult((id, key, fn, ok) => {
                if (id !== 'gamepad') return;
                const r = rumbleRef.current;
                if (!ok) {
                    // A stick refused sends a refusal per frame; one buzz says it.
                    const now = Date.now();
                    if (r.refused && now - refusedAt > REFUSED_GAP_MS) { refusedAt = now; buzz('refused'); }
                    return;
                }
                if (!r.toggles) return;
                // Whether a toggle is now on can only be read once the render
                // its action caused has happened.
                const t = setTimeout(() => {
                    timers.delete(t);
                    const lit = functionLit(fn, ctx);
                    if (lit === true) buzz('on');
                    else if (lit === false) buzz('off');
                }, LIT_READ_MS);
                timers.add(t);
            }),
        ];
        return () => {
            offs.forEach((off) => off());
            timers.forEach((t) => clearTimeout(t));
        };
    }, [surface, ctx]);

    // The detent feel: a tick each time the pad tunes across a multiple of the
    // step size. Off by default — a matter of taste.
    const frequency = radio.tuning.frequency;
    const tickedAt = useRef(null);
    useEffect(() => {
        const step = cfg.stepHz > 0 ? cfg.stepHz : 1000;
        const cell = Math.floor(frequency / step);
        const prev = tickedAt.current;
        tickedAt.current = cell;
        if (surface !== 'gamepad' || prev === null || prev === cell) return;
        const r = rumbleRef.current;
        if (!r.enabled || !r.ticks) return;
        if (Date.now() - padInputAt.current > TICK_WINDOW_MS) return;
        getGamepad().rumble('tick', r.strength);
    }, [surface, frequency, cfg.stepHz]);

    // What the sync does with a link, as opposed to how it opens one. These were
    // the Radio control panel's, which meant a page loaded with that panel
    // collapsed left the singleton on its defaults — the operator's choice of
    // direction and of which fields follow the rig applied only once they
    // happened to open the panel.
    const rs = cfg.radiosync || {};
    const controlStateRef = useRef(cfg);
    controlStateRef.current = cfg;
    useEffect(() => {
        sync.setDirection(rs.direction);
        sync.setMuteOnTx(rs.muteOnTx);
        sync.setRecordDuringTx(rs.recordDuringTx);
        sync.setTxHold(rs.txHoldMs);
    }, [sync, rs.direction, rs.muteOnTx, rs.recordDuringTx, rs.txHoldMs]);

    // The hold for a provider transport. The provider does the muting itself —
    // the bridge ducks the tab on its own PTT edges — so the page cannot stretch
    // that mute, only add to it: when the provider reports receive, the
    // speakers-only gate closes for the hold and opens when it runs out. Keyed
    // again inside it, the duck takes over and the next drop starts a fresh wait.
    const providerTransport = rs.transport && rs.transport !== 'serial' ? rs.transport : null;
    const providerHoldMs = providerTransport && rs.muteOnTx !== false ? Number(rs.txHoldMs) || 0 : 0;
    const actionsRef = useRef(radio.actions);
    actionsRef.current = radio.actions;
    useEffect(() => {
        if (!providerTransport || providerHoldMs <= 0) return undefined;
        let wasTx = !!providerStatus(providerTransport).tx;
        let timer = null;
        let held = false;
        const release = () => {
            clearTimeout(timer);
            timer = null;
            if (!held) return;
            held = false;
            actionsRef.current.setTxSilenced(false);
        };
        const off = onProviders(() => {
            const tx = !!providerStatus(providerTransport).tx;
            if (tx === wasTx) return;
            wasTx = tx;
            if (tx) {
                clearTimeout(timer);
                timer = null;
                return;
            }
            if (!held) {
                held = true;
                actionsRef.current.setTxSilenced(true);
            }
            clearTimeout(timer);
            timer = setTimeout(release, providerHoldMs);
        });
        return () => { off(); release(); };
    }, [providerTransport, providerHoldMs]);

    useEffect(() => {
        sync.setSyncFields({ frequency: rs.syncFrequency, mode: rs.syncMode });
    }, [sync, rs.syncFrequency, rs.syncMode]);

    // Serial auto-connect: on arrival, and whenever a serial port is plugged
    // in — the adapter on a rig that has just been switched on. Here rather
    // than in the panel for the same reason as the surfaces above; it is also
    // why Hamlib can be fetched with the panel never opened, which only
    // happens once the operator has asked for this and the adapter is there.
    //
    // Read through a ref: the subscription is made once and must see the rig
    // and adapter as they are when the port turns up.
    const autoRef = useRef(null);
    autoRef.current = { model: rs.rig, baud: rs.baud, port: rs.port || null };
    const serialAuto = (rs.transport || 'serial') === 'serial' && !!rs.autoConnect;
    useEffect(() => {
        if (!serialAuto || !serialAvailable()) {
            sync.clearAutoProblem();
            return undefined;
        }
        const attempt = () => { sync.autoConnect(autoRef.current).catch(() => {}); };
        attempt();
        navigator.serial.addEventListener('connect', attempt);
        return () => navigator.serial.removeEventListener('connect', attempt);
    }, [sync, serialAuto]);

    // The adapter each connect went through, kept for the next auto-connect —
    // by hand or not, so choosing a different port in the picker moves it.
    useEffect(() => sync.on('port', ({ port }) => {
        const prev = (controlStateRef.current.radiosync || {}).port || null;
        const same = prev && port
            ? prev.usbVendorId === port.usbVendorId && prev.usbProductId === port.usbProductId
            : prev === port;
        if (same) return;
        updateCfg((c) => ({ ...c, radiosync: { ...c.radiosync, port } }));
    }), [sync, updateCfg]);

    // A failure that is worth an interruption. The panel keeps the reason on
    // screen as well, but it is usually collapsed at page load — which is when
    // this runs — so without a toast an auto-connect that did not happen looks
    // the same as one nobody asked for.
    useEffect(() => sync.on('autoproblem', ({ text, tone }) => pushNotification({
        severity: tone === 'error' ? 'bad' : 'warn',
        title: 'Radio control',
        body: text,
        source: 'radio',
        key: 'radio-autoconnect',
    })), [sync]);

    return null;
}
