import React, { useCallback, useEffect, useRef, useState } from '../react.js';
import { useRadio, useMeters } from '../radio/RadioContext.jsx';
import { useDisplay, UI_SCALE_MAX, UI_SCALE_MIN, UI_SCALE_STEP } from '../display/DisplayContext.jsx';
import { DOCKS, useLayout } from '../layout/LayoutContext.jsx';
import { Button, Icon, Menu, Slider } from './ui.jsx';
import DockStylePicker from './DockStylePicker.jsx';
import { EDGES, widgetMix } from '../lib/widgets.js';
import { Svg } from './icons.jsx';
import LinksMenu from './LinksMenu.jsx';
import ShareMenu from './ShareMenu.jsx';
import { clockHint, nextClockMode, saveClockMode, savedClockMode } from '../lib/topClock.js';
import { nextSecondDelay } from '../lib/ntpTime.js';
import { serverNowMs } from '../radio/serverClock.js';
import ColoursMenu from './ColoursMenu.jsx';
import {
    audioLevelColour, audioLevelPercent, clamp, formatFilterWidth, hzPlaces, sMeterColour,
    snrColour, snrFraction, sUnitFraction, sUnitLabel,
} from '../lib/format.js';
import {
    FILTER_WIDTH_MIN, FILTER_WIDTH_STEP, MAX_FREQ, MIN_FREQ, MODES, MODE_BY_ID,
    edgesForWidth, isIQ, maxFilterWidth,
} from '../radio/constants.js';
import FreqEntry from './FreqEntry.jsx';
import Popover from './Popover.jsx';
import FilterReset from './FilterReset.jsx';
import SpectrumMenu from './SpectrumMenu.jsx';
import { getSessionId } from '../radio/session.js';
import { openCallsignLookup } from '../compat/legacyBridge.js';
import { requestLookup } from '../lib/callsign.js';
import { insideApp } from '../lib/hostPanels.js';
import { onFreqEntry } from '../lib/freqEntry.js';
import useDigitWheel from '../lib/useDigitWheel.js';
import { haptic } from '../lib/haptics.js';
import { HOVER_QUERY, useMediaQuery } from '../lib/useMediaQuery.js';
import { useWidgetDocks } from '../lib/useWidgetDocks.js';
import { useRoomFor } from '../lib/useRoomFor.js';
import { useFitScale } from '../lib/useFitScale.js';
import { gradeTone, subscribeSpaceWeather } from '../lib/spaceWeather.js';
import { sessionClock, sessionTicks } from '../lib/sessionClock.js';

// Widths to assume until each has been on screen once to measure. The order
// they are dropped in is the keep order passed to useRoomFor below, not the
// order they are declared here.
//
// "Unlimited" is the widest the countdown gets. The space weather block is five
// readings and a border.
const SESSION_W = 68;
const SPACE_WEATHER_W = 210;
const CLOCK_W = 96;
// "12.00k" a shade under the frequency's size, and a space.
const FILTER_W = 52;
// The volume slider without its mute button: the track, and the gap that
// separates the two. What is left when it goes is the button, which is a control
// of its own rather than a stump — see VolumeSlider.
const VOLUME_W = 124;
// The S-meter's reading, bar and figure. Its min-width in styles.css.
const METER_W = 180;

// The frequency as one span per digit, each carrying what it is worth.
//
// The arithmetic is hzPlaces in lib/format.js, beside the formatter it describes
// — see the note there. This is only the markup: a separator has no place and so
// no data-place, which is what makes the gap between two groups dead to the
// wheel rather than tuning whichever digit happens to be nearer.
function hzCells(hz) {
    return hzPlaces(hz).map(({ ch, place }, i) => {
        if (!place) return <span key={i} className="topbar__hz-sep">{ch}</span>;
        const label = place >= 1000 ? `${place / 1000} kHz` : `${place} Hz`;
        return (
            <span key={i} className="topbar__hz-digit" data-place={place} title={`${label} step — scroll to tune`}>
                {ch}
            </span>
        );
    });
}

// UTC over receiver-local time, the pair v1 shows bottom-left. "Local" is the
// receiver's wall clock, not the browser's: timezone_offset is the server's
// DST-adjusted offset in minutes, so shifting the UTC epoch by it and reading
// the UTC fields back gives the operator's time wherever you are listening
// from. Until /api/description answers we fall back to the browser clock.
//
// The instant is the receiver's, not this device's, once the page has measured
// the one against the other (radio/serverClock.js) -- a phone a few seconds out
// otherwise shows a UTC that is a few seconds wrong, on a radio where that is
// the difference between catching a timed transmission and missing it. Only
// when the receiver says its own clock is NTP-synced, though: an unsynced
// server is no better a reference than the device, and may be worse.
function Clock({ tzOffset, tzName, synced }) {
    const read = () => (synced && serverNowMs()) || Date.now();
    const [now, setNow] = useState(read);
    // Both, UTC alone, or local alone — see lib/topClock.js for why three. Remembered,
    // because which clock somebody wants is about how they operate rather than what they
    // are doing this minute.
    const [mode, setMode] = useState(savedClockMode);

    // Re-aimed at just past each second boundary rather than ticking every
    // 1000 ms from wherever it started: a steady interval shows each second up
    // to a second late, which is more than the correction above is worth.
    useEffect(() => {
        let id = 0;
        const tick = () => {
            const t = read();
            setNow(t);
            id = setTimeout(tick, nextSecondDelay(t));
        };
        tick();
        return () => clearTimeout(id);
    }, [synced]);

    const utc = new Date(now).toISOString().slice(11, 19);
    const local = typeof tzOffset === 'number'
        ? new Date(now + tzOffset * 60000).toISOString().slice(11, 19)
        : new Date(now).toLocaleTimeString('en-GB', {
            hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
        });

    const both = mode === 'both';
    const lines = both
        ? [[utc, 'UTC'], [local, 'Local']]
        : [mode === 'utc' ? [utc, 'UTC'] : [local, 'Local']];

    return (
        // A button because it does something, and the clock is the whole of the control:
        // a separate toggle beside it would be a second thing in a row that is already
        // the scarcest space in the interface.
        <button
            type="button"
            className={`topbar__clock${both ? '' : ' is-single'}`}
            data-optional="clock"
            title={clockHint(mode, tzName)}
            onClick={() => setMode((m) => saveClockMode(nextClockMode(m)))}
        >
            {lines.map(([time, tag]) => (
                <span className="topbar__clock-line" key={tag}>
                    <span className="topbar__clock-time">{time}</span>
                    <span className="topbar__clock-tag">{tag}</span>
                </span>
            ))}
        </button>
    );
}

// Same compact summary v1 pins to the bottom-right corner: solar flux, K, A,
// solar wind Bz and the derived propagation quality, refreshed every minute.
// /api/spaceweather is only meaningful when the operator enabled the monitor,
// so the caller mounts this on serverInfo.space_weather.
//
// Clicking it opens the Space weather panel, which is the same reply in full.
// The poll behind both lives in lib/spaceWeather.js — one request serves the
// summary and the panel, and the grade is coloured by the shared rule so the
// two can never call the same reading different things.
function SpaceWeather() {
    const { revealPanel } = useLayout();
    const [sw, setSw] = useState(null);

    useEffect(() => subscribeSpaceWeather((state) => setSw(state.data)), []);

    if (!sw) return null;

    const flux = sw.solar_flux != null ? Math.round(sw.solar_flux) : '--';
    const k = sw.k_index != null ? sw.k_index : '--';
    const a = sw.a_index != null ? sw.a_index : '--';
    const bz = sw.solar_wind_bz != null ? sw.solar_wind_bz.toFixed(1) : '--';
    const quality = sw.propagation_quality || '--';

    const tip = [
        `Solar Flux: ${flux} SFU`,
        `K-Index: ${k} (${sw.k_index_status || 'Unknown'})`,
        `A-Index: ${a}`,
        `Solar Wind Bz: ${bz} nT`,
        `Propagation Quality: ${quality}`,
        '\nClick for the full space weather panel',
    ].join('\n');

    // Reveal, then bring it into view: the panel is collapsed by default and
    // its dock scrolls, so opening it is no use if it opened below the fold.
    // The scroll waits a frame for the section to have been laid out.
    const open = () => {
        revealPanel('spaceweather');
        requestAnimationFrame(() => {
            const el = document.querySelector('[data-panel="spaceweather"]');
            if (el) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        });
    };

    return (
        <div
            className="topbar__sw is-clickable"
            data-optional="spaceWeather"
            title={tip}
            role="button"
            tabIndex={0}
            onClick={open}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } }}
        >
            <span>S:{flux}</span>
            <span>K:{k}</span>
            <span>A:{a}</span>
            <span>W:{bz}</span>
            <span className={`topbar__sw-p is-${gradeTone(quality)}`}>P:{quality}</span>
        </div>
    );
}

// Volume, and the output level it produces, as one control.
//
// Measured after the volume control (meters.outLevel), so it answers the
// question the slider raises — is anything actually coming out, and how hard —
// rather than reporting the stream regardless of where the slider is. Muting
// takes it to nothing, which is the point: a silent receiver and a silent band
// look the same until something says which.
//
// This was a slider with a separate VU bar underneath it, and the meter is now
// the slider itself: the filled part of the track rides with the output level
// and takes v1's VU colours as it goes, while the thumb stays where the volume
// is set. One bar says both — what you asked for, and what is coming out.
// Nothing sits under it and nothing has to be lined up by eye, and muting dims
// the two together for free because there is only one element and it is the
// disabled input.
//
// Sampled in its own component so the rest of the bar — the frequency, the
// clock — does not re-render with it, at the rate the RF meter beside it runs
// at, and drawn the way that one is drawn: see the note on the sample below.
/**
 * Mute, and how loud.
 *
 * `slider` is whether the bar still has room for the fader. It is the one thing
 * in this row that degrades rather than disappearing: what is left is the mute
 * button, which is a complete control in its own right — the commonest thing
 * anybody does to the volume is silence it — and the level itself is still on
 * the Audio panel. Everything else the bar drops is all-or-nothing, which is why
 * this is a prop here rather than another entry rendered conditionally above.
 */
function VolumeSlider({ slider }) {
    const { audio, actions } = useRadio();
    const silenced = audio.ducked || audio.txSilenced;
    // Ten a second, the same as the RF meter beside it, and smooth for the same
    // reason it is.
    //
    // Both bars are ten samples a second and neither would be watchable at that
    // rate on its own — what makes the RF meter look continuous is not its
    // sampling but the 90 ms transition on its width, which leaves the
    // compositor interpolating between samples at the display's own rate. This
    // one could not do that: its fill is a gradient stop rather than a width,
    // and an unregistered custom property has no type, so there is nothing for
    // the browser to interpolate. Registering `--fill` as a `<percentage>` gives
    // it one, and the same transition then applies here — see @property in
    // styles.css. So the two meters in this bar now move alike because they are
    // drawn alike, rather than one of them being driven frame by frame from
    // here.
    //
    // The rate was never what made this look wrong. That was the ballistics: a
    // single average, the same weight rising and falling, that took a third of a
    // second to answer and a second and a half to empty the bar. Those are in
    // the player, where the level is measured (VU_ATTACK_MS, VU_RELEASE_MS).
    const m = useMeters(10);

    // Unmuting with no fader on screen turns it up.
    //
    // Muted at 5% is a state you can see your way out of while the slider is
    // there and cannot while it is not: the button says "unmute", you press it,
    // and the receiver stays as silent as it was with nothing in the bar to say
    // why. So where the bar has dropped the fader, unmute means what somebody
    // pressing it in that state wants it to mean — audible — and the Audio panel
    // is where a quieter setting can be dialled back in.
    //
    // Only on the way out of mute, and only when the level is low enough to be
    // the problem: unmuting to something already audible must not overwrite a
    // level that was deliberately set while the fader was still on screen.
    const QUIET = 0.2;
    const toggleMute = () => {
        if (!slider && audio.muted && audio.volume < QUIET) actions.setVolume(1);
        actions.toggleMute();
    };

    return (
        // `is-ducked` is not `muted`: something else has silenced the audio for
        // a moment — a transmitting rig, an extension speaking — and the mute
        // setting is untouched. Without saying so, the audio stops while this
        // control sits there looking perfectly normal.
        <div className={`topbar__volume${silenced ? ' is-ducked' : ''}`}>
            <Button
                variant="ghost"
                size="sm"
                icon={audio.muted || silenced ? <Icon.Mute /> : <Icon.Volume />}
                onClick={toggleMute}
                active={audio.muted}
                title={silenced
                    ? 'Silenced while the radio is transmitting — your mute is unchanged'
                    : (audio.muted
                        ? `Unmute${!slider && audio.volume < QUIET ? ' — the level is very low, so this turns it up' : ''}`
                        : 'Mute')}
            />
            {/* Disabled rather than hidden while muted: the level is still what
                you will hear when you unmute, and a control that vanishes takes
                the reading with it.

                The span is what useRoomFor measures and what it removes — the
                slider is a nested optional child, discounted from this box's
                own width, which is why the box has no fixed width of its own.
                See lib/roomFor.js. */}
            {slider && (
                <span className="topbar__vol-slider" data-optional="volume">
                    <Slider
                        value={Math.round(audio.volume * 100)}
                        min={0}
                        max={100}
                        disabled={audio.muted}
                        onChange={(v) => actions.setVolume(v / 100)}
                        level={audioLevelPercent(m.outLevel) / 100}
                        fillColor={audioLevelColour(audioLevelPercent(m.outLevel), m.clipping)}
                    />
                </span>
            )}
        </div>
    );
}

// Session countdown, the line v1 keeps bottom-left. `max_session_time` comes
// from the /connection reply: 0 means unlimited, anything else is the number of
// seconds this session may run, counted from when it started. Under five
// minutes it turns red, as v1 does.
//
// The arithmetic is lib/sessionClock.js, shared with the Receiver info panel,
// which shows the same countdown as one of its rows — two copies of it worked
// out separately would eventually disagree by a second on screen at once.
function SessionClock() {
    const { session } = useRadio();
    const [, tick] = useState(0);

    useEffect(() => {
        if (!sessionTicks(session)) return undefined;
        const id = setInterval(() => tick((n) => n + 1), 1000);
        return () => clearInterval(id);
    }, [session.maxSec, session.startedAt]);

    const clock = sessionClock(session);
    // Nothing to say yet: the bar keeps its space for the reading rather than
    // showing a dash where a countdown will be.
    if (clock.state === 'none') return null;

    return (
        <span
            className={`topbar__session${clock.low ? ' is-low' : ''}`}
            data-optional="session"
            title={clock.state === 'unlimited' ? 'Session time' : 'Time left in this session'}
        >
            {clock.label}
        </span>
    );
}

// The bar in the middle of the top bar, showing one reading at a time.
//
// Clicking it swaps which — the S-meter, or the SNR. Both were shown at once
// before, the S value one side of the bar and the SNR the other, which read as
// one measurement with two numbers attached rather than two measurements
// sharing a bar. Only one of them can be what the bar is drawing.
//
// The colour is the Signal panel's, not a gradient painted across the track.
// The track gradient ran green to red left to right, so a strong signal was
// coloured as a problem and the same reading was green up here and red down
// there. sMeterColour and snrColour are the ramps that panel uses — red at the
// bottom of the useful range through yellow to green — so a glance at either
// place says the same thing about the same signal.
//
// The mode is a display setting like the panel's bar/needle choice, so it
// survives a reload rather than resetting every time the tab is opened.
function TopMeter({ meters }) {
    const display = useDisplay();
    const snrMode = display.topMeter === 'snr';
    const power = meters.basebandPower;
    const snr = meters.snr;

    const fraction = snrMode ? snrFraction(snr) : sUnitFraction(power);
    const colour = snrMode ? snrColour(snr) : sMeterColour(power);
    // The S reading stays put whichever way the bar is set. It is the one
    // number an operator glances at without reading it, and swapping it for the
    // word "SNR" took that away to say something the value beside it already
    // says. Which reading the *bar* is drawing is the thing that changes.
    const value = snrMode
        ? (snr == null ? '—' : `${snr.toFixed(0)} dB SNR`)
        : (power == null || power <= -998 ? '—' : `${power.toFixed(0)} dBFS`);

    return (
        <button
            type="button"
            className="topbar__meter"
            data-optional="meter"
            onClick={() => display.set({ topMeter: snrMode ? 'signal' : 'snr' })}
            title={snrMode
                ? 'Signal-to-noise ratio — click for the S-meter'
                : 'Signal strength — click for SNR'}
        >
            <span className="topbar__s topbar__reading">{sUnitLabel(power)}</span>
            <div className="topbar__bar">
                <div
                    className="topbar__bar-fill"
                    style={{ width: `${fraction * 100}%`, background: colour }}
                />
            </div>
            <span className="topbar__snr topbar__reading">{value}</span>
        </button>
    );
}

// The window and its three edges as they are now: a row of dots where an edge is a rail
// of icons, a solid block where it is a dock.
const EDGE_DOTS = {
    left: 'M6.6 8h.01M6.6 11.4h.01',
    right: 'M17.4 8h.01M17.4 11.4h.01',
    bottom: 'M7.6 16.6h.01M12 16.6h.01M16.4 16.6h.01',
};
const EDGE_BLOCK = { left: 'M6.6 7.8v3.8', right: 'M17.4 7.8v3.8', bottom: 'M7.4 16.6h9.2' };
const DocksIcon = ({ sides }) => (
    <Svg>
        <rect x="2.5" y="3.5" width="19" height="17" rx="2.5" />
        {EDGES.map((e) => (
            <path key={e} d={sides[e] ? EDGE_DOTS[e] : EDGE_BLOCK[e]} strokeWidth="2.6" />
        ))}
    </Svg>
);

// "left and right widgets, bottom panels", for the button's tooltip.
const list = (words) => (words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}` : words[0]);
const docksNow = (sides) => {
    const mix = widgetMix(sides);
    if (mix !== 'some') return mix === 'all' ? 'all widgets' : 'all panels';
    return `${list(EDGES.filter((e) => sides[e]))} widgets, ${list(EDGES.filter((e) => !sides[e]))} panels`;
};

export default function TopBar({ compact }) {
    const { tuning, running, actions, audioState, spectrumState, serverInfo } = useRadio();
    const display = useDisplay();
    // revealPanel for the callsign lookup below — the panel is the answer to it
    // inside an app, so it has to be brought out before the result arrives.
    const { docks, toggleDock, revealPanel, widgetSides, widgets, closeWidgets } = useLayout();
    const widgetDocks = useWidgetDocks();
    const openWidgets = widgets.open.filter((id) => DOCKS.some((side) => widgetDocks[side].includes(id)));
    const mix = widgetMix(widgetSides);
    const hoverable = { all: 'Widgets', none: 'Collapsed panels', some: 'Widgets and collapsed panels' }[mix];
    // Eight was already close to this; ten so the two live readings in this bar
    // tick together rather than beating against each other, which is visible as
    // the strip repainting at the sum of the two rates rather than at either.
    const meters = useMeters(10);

    // Text size: one clamped number, stored with the rest of the display
    // settings so it survives a reload like the theme does.
    const scale = display.uiScale ?? 1;
    const setScale = (v) => display.set({
        uiScale: Math.round(Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, v)) * 100) / 100,
    });

    // What the bar gives up first as it narrows, in the order it gives them up.
    //
    // Space weather goes first: it is a summary of five figures that the Space
    // weather panel shows in full, and the spectrum carries the propagation
    // grade too. The clocks next — the receiver's local time is worth having
    // and UTC is worth a lot to a log, but every machine running this already
    // has a clock on it somewhere. The countdown lasts longest of the three,
    // being the only place a session limit appears at all.
    //
    // All three go before anything else in the bar, because everything else
    // here is a control rather than a readout.
    const barRef = useRef(null);
    // Keep order: most important first, so the last listed is the first to go.
    // The filter width leads because it is part of the tuning readout — what you
    // are listening through, beside what you are listening to — and the Receiver
    // panel's own slider is dropped in minimal view, so this can be the only
    // place it is shown. The session countdown goes first: it matters once, when
    // it is nearly up, and the Session panel has it either way.
    //
    // Ahead of all of them the S-meter, which is only ever short of room in a
    // window about as narrow as a desktop's gets. Something has to go there or
    // the bar runs off its own end and takes Share with it, and this is the one
    // thing left that is not a control: the Signal panel has the same reading.
    const room = useRoomFor(barRef, [
        ...(compact ? [] : [{ key: 'meter', width: METER_W }]),
        { key: 'width', width: FILTER_W },
        // Second, so the fader outlasts all three readouts: it is a control, and
        // the clock and the rest are things to glance at. Not first, because
        // losing it costs less than losing anything else here — the mute button
        // stays behind and the level is a panel away, where the filter width has
        // nowhere else to be shown at all.
        { key: 'volume', width: VOLUME_W },
        { key: 'clock', width: CLOCK_W },
        { key: 'spaceWeather', width: SPACE_WEATHER_W },
        { key: 'session', width: SESSION_W },
    ]);

    // ...and, on a phone, what the readout has to shrink to before any of that
    // applies. The filter width is the first thing the row above would drop, and
    // it is the one thing in the readout worth smaller type to keep: a passband
    // is not guessable from the mode, and with the Receiver panel shut — which
    // on a handset it usually is — this is the only place it is written down.
    //
    // Only compact. See useFitScale for why the desktop bar must not have this.
    const freqRef = useRef(null);
    const fit = useFitScale(barRef, freqRef, !!compact);

    // This bar's height, published for the fixed layers that must not land on it.
    //
    // The operator's notices are the ones that did: they open at the top of the
    // window a moment after Start, and the first card sat over the frequency,
    // the mode and the S-meter — the one row somebody wants to read while being
    // told the antenna is down. They clear it by reading this rather than by an
    // offset written out a second time in the stylesheet, because there is no
    // constant to write: the bar is 9px of padding around whatever its controls
    // measure at the current --ui-scale, it has a shorter compact form on a
    // phone, and it is not rendered at all on a handset held sideways.
    //
    // Cleared when this unmounts, so that rotation into landscape takes the
    // notices back to the top of the window, where with no bar they belong. See
    // .opnotice-layer, which clears the notch and this bar with a max() of the
    // two rather than a sum — the bar starts at the top of the viewport, so the
    // lower of the two edges is the one to clear, not both stacked.
    useEffect(() => {
        const el = barRef.current;
        if (!el) return undefined;
        const root = document.documentElement;
        const publish = () => root.style.setProperty('--topbar-h', `${el.offsetHeight}px`);
        publish();
        // Observed rather than measured once: the bar changes height when the
        // text size does, and the readout wraps at some widths.
        const ro = new ResizeObserver(publish);
        ro.observe(el);
        return () => {
            ro.disconnect();
            root.style.removeProperty('--topbar-h');
        };
    }, []);

    // Whether anything in this bar may talk about hovering — see the dock
    // buttons at the foot of it.
    const canHover = useMediaQuery(HOVER_QUERY);

    // Tuning straight from the readout: the frequency swaps for an input, the
    // mode drops a menu at the point it was clicked.
    const [editingFreq, setEditingFreq] = useState(false);
    // The other way in: the `F` shortcut, or a pad mapped to "Type a frequency",
    // opening the same box a click on the readout does. The bar registers rather
    // than the box, because the box does not exist until this is asked for.
    useEffect(() => onFreqEntry(() => setEditingFreq(true)), []);

    // And the other way to tune from here: a wheel over one of the digits steps
    // by that digit's place, exactly as the Receiver panel's dial does — same
    // hook, same markup, same one-step-per-detent. It is the gesture people
    // reach for first once they know it is there, and with every panel shut this
    // readout was the one place it was missing.
    //
    // Against the frequency the receiver last reported rather than one captured
    // at render: a wheel can outrun React, and two notches read from the same
    // render would both ask for the same frequency. The lock, the band edges and
    // the IQ guard are all applied by setFrequency, so nothing here has to know
    // about them — but the clamp is kept because clamping to the band is what
    // decides *where* it lands, not whether it is allowed.
    const hzRef = useRef(null);
    const tuneRef = useRef(tuning.frequency);
    tuneRef.current = tuning.frequency;
    const bumpDigit = useCallback((place, dir) => {
        const next = clamp(Math.round(tuneRef.current + place * dir), MIN_FREQ, MAX_FREQ);
        tuneRef.current = next;
        haptic('step');
        actions.setFrequency(next);
    }, [actions]);
    useDigitWheel(hzRef, bumpDigit, { rebind: editingFreq });

    const [modeAt, setModeAt] = useState(null);
    const modeClosedAt = useRef(0);
    const [widthAt, setWidthAt] = useState(null);
    const widthClosedAt = useRef(0);
    // The callsign box under the lookup button. Same three pieces as the filter-width
    // popover: where it opened, when it last closed (so the click that dismissed it does
    // not immediately reopen it), and what is in it.
    const [lookupAt, setLookupAt] = useState(null);
    const [lookupCall, setLookupCall] = useState('');
    const lookupClosedAt = useRef(0);
    const lookupRef = useRef(null);

    const closeLookup = useCallback(() => {
        lookupClosedAt.current = performance.now();
        setLookupAt(null);
    }, []);

    // Both surfaces in a browser, and only the panel inside an app.
    //
    // requestLookup is the in-app route — the same one a click on a spot takes — so the
    // Callsign panel fills in where one is open, and the announcer says the callsign if
    // that is on. It does nothing at all when no panel is listening, which is why the
    // panel is revealed first: in an app it is the whole answer rather than half of it.
    //
    // openCallsignLookup is the page, which is what this button has always meant in a
    // browser: the bio, the map and the QSL details the panel does not carry, in a second
    // tab beside the receiver. That trade does not survive being in an app. There the page
    // leaves for the system browser — a different application, over the top of the
    // receiver — and comes back, if it comes back, to an app that has been in the
    // background. The panel is already here and answers the question that was asked.
    //
    // The cost of doing both, where both are done, is one extra request for a callsign the
    // server has just answered, and its cache allows a repeat at ten times the rate of a
    // new lookup — which is the case this is.
    const submitLookup = useCallback(() => {
        const call = lookupCall.trim().toUpperCase();
        if (!call) return;
        revealPanel('callsign');
        // Retained: revealing the panel takes a render, so it is not listening
        // yet — see requestLookup. Without this the panel opened empty, which
        // reads as a lookup that failed for reasons nobody can see.
        requestLookup(call, { retain: true });
        if (!insideApp()) openCallsignLookup({ uuid: getSessionId(), callsign: call });
        setLookupCall('');
        closeLookup();
    }, [closeLookup, lookupCall, revealPanel]);

    // The page with nothing in it, which is exactly what this button used to do: still
    // worth having in a browser, because the page has its own search box, its own history
    // and the QSL details, and sometimes the page itself is the destination.
    //
    // Inside an app it is the panel instead, for the reason above — and the panel is the
    // better answer to an empty box anyway, since it has a search box of its own.
    const openLookupPage = useCallback(() => {
        if (insideApp()) {
            revealPanel('callsign');
            closeLookup();
            return;
        }
        openCallsignLookup({ uuid: getSessionId() });
        closeLookup();
    }, [closeLookup, revealPanel]);

    const filterWidth = Math.abs(tuning.bandwidthHigh - tuning.bandwidthLow);
    // The Receiver panel's slider does exactly this. Shared through
    // edgesForWidth so the two, and the spectrum's edge dragging, cannot
    // disagree about which way a lower-sideband filter opens.
    const setFilterWidth = (w) => actions.setBandwidth(...edgesForWidth(tuning.mode, w, tuning));
    // IQ's passband is the whole baseband and does not move — see
    // actions.setBandwidth, which refuses it however it is asked.
    const iqFixed = isIQ(tuning.mode);

    // Under the callsign, where the product name used to be: the server's own
    // version, which is the one thing about this receiver that is worth a line
    // of the top bar and is otherwise three clicks away in the Status panel.
    // Falls back to the name until /api/serverinfo has answered, and on a server
    // from before the version was published — an empty caption, or a bare "v",
    // would read as something being broken.
    const version = serverInfo?.version ? `v${serverInfo.version}` : null;

    const linkTone = audioState === 'open' ? 'good'
        : audioState === 'reconnecting' || audioState === 'connecting' ? 'warn'
            : audioState === 'rejected' ? 'bad' : 'idle';

    return (
        <header className={`topbar${compact ? ' topbar--compact' : ''}`} ref={barRef}>
            <div className="topbar__brand">
                <LinksMenu serverInfo={serverInfo} compact={compact} />
                <div className="topbar__id">
                    <span className="topbar__name">{serverInfo?.receiver?.callsign || 'UberSDR'}</span>
                    {!compact && (
                        <span
                            className={`topbar__sub${version ? ' topbar__sub--version' : ''}`}
                            /* The product name has to go somewhere once the line
                               below the callsign is the version. */
                            title={version ? `UberSDR ${version}` : 'UberSDR'}
                        >
                            {version || 'UberSDR'}
                        </span>
                    )}
                </div>
            </div>

            {!compact && room.clock && (
                <Clock
                    tzOffset={serverInfo?.receiver?.timezone_offset}
                    /* The IANA name behind that offset, for the tooltip. Both
                       come from the operator's one `admin.timezone` setting, so
                       a receiver that has the offset has the name as well —
                       unless it is running a server from before the name was
                       published, which clockHint handles by saying nothing. */
                    tzName={serverInfo?.receiver?.timezone}
                    synced={serverInfo?.server_time_sync === true}
                />
            )}

            {/* The readout is also the shortest way to tune: the frequency
                opens the same type-in box as the Receiver panel's dial, the
                mode a picker. Both are here so the top bar alone is enough to
                retune with every panel closed. */}
            <div
                className="topbar__freq"
                ref={freqRef}
                /* The one number the three font sizes are multiplied by — see
                   .topbar__freq in the CSS. 1 everywhere but a narrow phone. */
                style={fit === 1 ? undefined : { '--fit': fit }}
            >
                {editingFreq ? (
                    <FreqEntry
                        frequency={tuning.frequency}
                        className="topbar__hz-input"
                        fitKey="hz"
                        onDone={(hz) => { setEditingFreq(false); if (hz != null) actions.setFrequency(hz); }}
                    />
                ) : (
                    <button
                        type="button"
                        className="topbar__hz"
                        ref={hzRef}
                        /* The parts that scale, named so their widths survive
                           one of them being dropped — see lib/fitScale.js. The
                           type-in box above carries the same key, because while
                           it is open it *is* this part of the readout. */
                        data-fit="hz"
                        title="Scroll over a digit to tune, click to type a frequency in kHz"
                        onClick={() => setEditingFreq(true)}
                    >
                        {/* Per digit rather than one string, so each is its own
                            scroll target — the Receiver panel's dial gesture, on
                            the readout that is on screen with every panel shut.
                            See lib/useDigitWheel.js, which both share.

                            The place values are worked out from the position of
                            each digit in the formatted number rather than fixed,
                            because this readout is not fixed width: formatHz
                            prints no leading zeros, so below 10 MHz there is no
                            tens-of-megahertz digit here at all. That is the one
                            thing it cannot do that the dial can, and the price
                            of not padding a bar that is already short of room on
                            a phone. */}
                        {hzCells(tuning.frequency)}
                    </button>
                )}
                <button
                    type="button"
                    className="topbar__mode"
                    data-fit="mode"
                    title="Change mode"
                    aria-haspopup="menu"
                    onClick={(e) => {
                        // A click on the button while the menu is open has
                        // already closed it on the way down — the menu dismisses
                        // itself on any pointerdown outside. Without this the
                        // second click would blink it shut and straight back
                        // open instead of toggling.
                        if (performance.now() - modeClosedAt.current < 250) return;
                        const r = e.currentTarget.getBoundingClientRect();
                        setModeAt({ x: r.left, y: r.bottom + 4 });
                    }}
                >
                    {(MODE_BY_ID[tuning.mode] || {}).label || tuning.mode}
                </button>
                {/* The filter, beside the mode it belongs to. The Receiver
                    panel's minimal view drops its width slider, and the panel
                    can be collapsed entirely, so without this there is nowhere
                    to read the passband you are listening through — or, since
                    it opens the same slider, to change it.

                    Optional: still the first thing to go as the bar narrows,
                    because the mode beside it is the one that changes what you
                    hear — but on a phone the readout shrinks first and usually
                    keeps it. See useFitScale above; the floor there is the point
                    at which this is dropped after all. */}
                {room.width && (
                    <button
                        type="button"
                        className="topbar__bw"
                        data-optional="width"
                        data-fit="bw"
                        aria-haspopup="dialog"
                        title={`Filter width — passband ${tuning.bandwidthLow} to ${tuning.bandwidthHigh} Hz`}
                        onClick={(e) => {
                            // Same guard as the mode button: the press that
                            // opens the popover has already dismissed an open
                            // one on the way down, so without this a second
                            // click blinks it shut and straight back open.
                            if (performance.now() - widthClosedAt.current < 250) return;
                            const r = e.currentTarget.getBoundingClientRect();
                            setWidthAt({ x: r.left, y: r.bottom + 4 });
                        }}
                    >
                        {formatFilterWidth(tuning.bandwidthLow, tuning.bandwidthHigh)}
                    </button>
                )}

                {widthAt && (
                    <Popover
                        at={widthAt}
                        className="bwpop"
                        aria-label="Filter width"
                        onClose={() => {
                            widthClosedAt.current = performance.now();
                            setWidthAt(null);
                        }}
                    >
                        <div className="bwpop__head">
                            <span className="bwpop__label">Filter width</span>
                            <span className="bwpop__value">{(filterWidth / 1000).toFixed(2)} kHz</span>
                        </div>
                        {/* A step either side of the slider, which is the tune row's
                            bargain applied here: dragging is how you get somewhere
                            near, and a button is how you land on a figure. On a
                            touchscreen it is also the path that cannot be fumbled —
                            a 50 Hz nudge needs no aim at all, where a thumb on a
                            200 px track is fighting for single pixels. */}
                        <div className="bwpop__row">
                            <Button
                                variant="ghost"
                                size="sm"
                                icon={<Icon.Minus />}
                                title={`Narrower — ${FILTER_WIDTH_STEP} Hz`}
                                aria-label="Narrower"
                                disabled={iqFixed || filterWidth <= FILTER_WIDTH_MIN}
                                onClick={() => setFilterWidth(
                                    Math.max(FILTER_WIDTH_MIN, filterWidth - FILTER_WIDTH_STEP),
                                )}
                            />
                            <Slider
                                value={Math.min(filterWidth, maxFilterWidth(tuning.mode))}
                                min={FILTER_WIDTH_MIN}
                                max={maxFilterWidth(tuning.mode)}
                                step={FILTER_WIDTH_STEP}
                                onChange={setFilterWidth}
                                disabled={iqFixed}
                            />
                            <Button
                                variant="ghost"
                                size="sm"
                                icon={<Icon.Plus />}
                                title={`Wider — ${FILTER_WIDTH_STEP} Hz`}
                                aria-label="Wider"
                                disabled={iqFixed || filterWidth >= maxFilterWidth(tuning.mode)}
                                onClick={() => setFilterWidth(
                                    Math.min(maxFilterWidth(tuning.mode),
                                        filterWidth + FILTER_WIDTH_STEP),
                                )}
                            />
                            {/* Past the wider step rather than between it and
                                the slider: − slider + is one control read left
                                to right, and putting an unrelated button inside
                                that run would break the pair apart. */}
                            <FilterReset />
                        </div>
                        <div className="bwpop__edges">
                            <span>{tuning.bandwidthLow} Hz</span>
                            <span>{tuning.bandwidthHigh} Hz</span>
                        </div>
                    </Popover>
                )}

                {/* Inside the readout rather than a child of the bar itself:
                    it is position:fixed either way, but useRoomFor counts the
                    bar's own children and would take it for content. */}
                {modeAt && (
                    <SpectrumMenu
                        at={modeAt}
                        onClose={() => { modeClosedAt.current = performance.now(); setModeAt(null); }}
                        items={MODES.map((m) => ({
                            key: m.id,
                            label: m.label,
                            disabled: m.id === tuning.mode,
                            title: m.id === tuning.mode ? 'Current mode' : undefined,
                            onSelect: () => actions.setMode(m.id),
                        }))}
                    />
                )}
            </div>

            {!compact && room.meter && <TopMeter meters={meters} />}

            <div className="topbar__spacer" data-slack="" />

            {!compact && room.spaceWeather && serverInfo?.space_weather && <SpaceWeather />}

            {!compact && (
                <div className="topbar__zoom" role="group" aria-label="Text size">
                    <Button
                        variant="ghost"
                        size="sm"
                        icon={<Icon.ZoomOut />}
                        title="Smaller text"
                        onClick={() => setScale(scale - UI_SCALE_STEP)}
                        disabled={scale <= UI_SCALE_MIN + 1e-6}
                    />
                    <button
                        type="button"
                        className="topbar__zoom-val"
                        title="Reset text size"
                        onClick={() => display.set({ uiScale: 1 })}
                    >
                        {Math.round(scale * 100)}%
                    </button>
                    <Button
                        variant="ghost"
                        size="sm"
                        icon={<Icon.ZoomIn />}
                        title="Larger text"
                        onClick={() => setScale(scale + UI_SCALE_STEP)}
                        disabled={scale >= UI_SCALE_MAX - 1e-6}
                    />
                </div>
            )}

            {!compact && <VolumeSlider slider={room.volume} />}

            {/* On a phone the icon says it on its own — a power symbol is the most
                universally read control there is, and the two buttons either side of it
                are icons too, so the word was the odd one out as well as the widest
                thing in the row. The width it gives back is what the theme menu needs
                to be here at all; the label is still in the tooltip either way. */}
            <Button
                variant={running ? 'danger' : 'primary'}
                icon={<Icon.Power />}
                title={running ? 'Stop listening' : 'Start listening'}
                onClick={() => (running ? actions.powerOff() : actions.powerOn())}
            >
                {compact ? undefined : (running ? 'Stop' : 'Listen')}
            </Button>

            {/* Not on mobile. The Status panel says the same thing in words,
                one tap away on the tab bar, and here it is a lit dot competing
                for the width the filter readout needs. */}
            {!compact && (
                <div className="topbar__status" title={`audio: ${audioState} · spectrum: ${spectrumState}`}>
                    <span className={`dot dot--${linkTone}`} />
                </div>
            )}

            {/* Never on mobile, where the bar is down to the frequency, the
                mode and Listen — and where the space this would take is the
                space those need. On the desktop bar it is still the first thing
                to go when the width runs out: it is the one readout among
                controls here, and a countdown that disappears costs less than a
                squeezed frequency or Listen button. */}
            {!compact && room.session && <SessionClock />}

            {/* v1 pins this next to the voice activity button on the band
                bar, on the same condition. The page it opens is a v1 one and
                talks to us through compat/LegacyBridge. */}
            {!compact && serverInfo?.lookup_service && (
                <>
                    {/* Asks who, then opens the lookup page for them. It used to open that
                        page empty, which made the button a way of getting to a search box
                        rather than a way of searching: a new window, and then the question.

                        Both surfaces get it: the page, which is what this control has
                        always meant, and the Callsign panel where one is open — see
                        submitLookup. Whichever of the two somebody is looking at has the
                        answer, and neither one being open is a reason for nothing to
                        happen. */}
                    <Button
                        variant="ghost"
                        size="sm"
                        icon={<Icon.Search />}
                        title="Look up a callsign"
                        aria-label="Look up a callsign"
                        onClick={(e) => {
                            if (performance.now() - lookupClosedAt.current < 250) return;
                            const r = e.currentTarget.getBoundingClientRect();
                            setLookupAt({ x: r.left, y: r.bottom + 4 });
                        }}
                    />
                    {lookupAt && (
                        <Popover
                            at={lookupAt}
                            className="callpop"
                            aria-label="Callsign lookup"
                            autoFocus
                            onClose={closeLookup}
                        >
                            <form
                                className="callpop__form"
                                onSubmit={(e) => {
                                    e.preventDefault();
                                    submitLookup();
                                }}
                            >
                                {/* Focused on open — by the Popover, once it has placed
                                    itself: it paints hidden until then, and a hidden input
                                    cannot take focus, so React's own autoFocus fires a
                                    frame too early and does nothing. A box you have to
                                    click first is a box that cost you a click. */}
                                <input
                                    ref={lookupRef}
                                    className="input callpop__input"
                                    placeholder="Callsign…"
                                    value={lookupCall}
                                    onChange={(e) => setLookupCall(e.target.value.toUpperCase())}
                                    autoComplete="off"
                                    spellCheck={false}
                                    data-autofocus=""
                                />
                                <Button
                                    type="submit"
                                    size="sm"
                                    variant="primary"
                                    icon={<Icon.Search />}
                                    title="Look up"
                                    disabled={!lookupCall.trim()}
                                />
                            </form>
                            {/* Exactly what this button used to do, kept for when the page
                                itself is the destination — it has its own search box and
                                its own history. */}
                            <button type="button" className="callpop__page" onClick={openLookupPage}>
                                Open without a callsign
                            </button>
                        </Popover>
                    )}
                </>
            )}

            {/* On a phone too, now that Listen is an icon and has the width to spare.
                It earns it: which colours are right is decided by the room somebody is
                in, which on a handset changes several times a day — a train, a shack,
                outside at night — and it is two taps away in the Display panel instead
                of one here.

                One button for both surfaces, the interface and the spectrum: they are
                the same question, and two buttons side by side would have had to explain
                the difference between them. See ColoursMenu. */}
            <ColoursMenu />

            {!compact && (
                <div className="topbar__docks">
                    {/* An edge drawn as widgets has nothing to collapse: its rail
                        is always there and its panels are each open or not. What
                        there is to do from here is to put the open ones away. */}
                    {!widgetSides.left && (
                        <Button size="sm" variant="ghost" active={!docks.left.collapsed} title="Left panels" icon={<Icon.ChevronLeft />} onClick={() => toggleDock('left')} />
                    )}
                    {!widgetSides.bottom && (
                        <Button size="sm" variant="ghost" active={!docks.bottom.collapsed} title="Bottom panels" icon={<Icon.Chevron />} onClick={() => toggleDock('bottom')} />
                    )}
                    {!widgetSides.right && (
                        <Button size="sm" variant="ghost" active={!docks.right.collapsed} title="Right panels" icon={<Icon.ChevronRight />} onClick={() => toggleDock('right')} />
                    )}
                    {mix !== 'none' && (
                        <Button
                            size="sm"
                            variant="ghost"
                            title="Close all open widgets"
                            aria-label="Close all open widgets"
                            icon={<Icon.Collapse />}
                            disabled={!openWidgets.length}
                            onClick={() => closeWidgets(openWidgets)}
                        />
                    )}
                    {/* Beside the three dock buttons because it governs what
                        they leave behind: with the docks collapsed, this is
                        what decides whether resting on a rail opens it. Same
                        setting as the Display panel's switch.

                        Only where there is something to rest. This bar is
                        already desktop-only, but "desktop" here means wide
                        rather than pointed — a tablet gets the full layout,
                        docks and all, and cannot hover over any of it. The
                        setting it toggles is not wrong there, it is simply
                        unreachable, and a lit button offering to change
                        something that never happens is worse than no button. */}
                    {canHover && (
                        <Button
                            size="sm"
                            variant="ghost"
                            active={display.hoverPanels !== false}
                            title={display.hoverPanels !== false
                                ? `${hoverable} open on hover — click to turn that off`
                                : `${hoverable} stay shut until clicked — click to open them on hover`}
                            aria-label="Show panels on hover"
                            icon={<Icon.Eye />}
                            onClick={() => display.set({ hoverPanels: display.hoverPanels === false })}
                        />
                    )}
                    {/* The Display panel's Docks setting. Last of these, so that it
                        and its menu stay where they are while it is used: which
                        buttons come before it depends on the answer, and the bar is
                        filled from the right. */}
                    <Menu
                        trigger={(
                            <Button
                                size="sm"
                                variant="ghost"
                                active={mix !== 'none'}
                                title={`Panels or widgets — now ${docksNow(widgetSides)}`}
                                aria-label="Panels or widgets"
                                aria-haspopup="true"
                                icon={<DocksIcon sides={widgetSides} />}
                            />
                        )}
                    >
                        <div className="menu__label">Docks</div>
                        {/* Stays open: there are three of them to set. */}
                        <div className="dockpick-menu" onClick={(e) => e.stopPropagation()}>
                            <DockStylePicker />
                        </div>
                    </Menu>
                </div>
            )}

            {/* Last in the bar, past the dock buttons, on the far right. A link
                to what you are hearing is the one control up here that is not
                about operating the receiver, and it is what you reach for when
                something interesting turns up — rarely, and never in a hurry, so
                the end of the row is exactly where it belongs.

                Kept on a phone, unlike most of what is up here: the sheet it
                opens there is the system's own, and sending somebody a frequency
                is likelier from a handset than from a desk. */}
            <ShareMenu />
        </header>
    );
}
