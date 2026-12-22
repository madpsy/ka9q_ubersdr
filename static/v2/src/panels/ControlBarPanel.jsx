// The Control bar: the whole receiver in one long, thin strip.
//
// The Multipad's opposite number. That is the receiver under a thumb, so it is made
// of drums; this is the receiver under a mouse, so it is made of buttons, and it is
// kept off phones for the same reason the Multipad is kept off a desktop. It is meant
// to sit along the bottom, docked or floating, and to be the only panel open: tuning,
// step, mode, filter, bands, markers, squelch, volume, zoom and noise reduction.
//
// ── The space ───────────────────────────────────────────────────────────────
//
// A strip has no room for a caption beside every control, so the controls carry the
// information themselves. The step buttons say where they land, the marker buttons say
// what is there, the zoom button is the span on screen, the band keys are the band
// conditions, and the meter shares the frequency's box.
//
// ── The shape ───────────────────────────────────────────────────────────────
//
// Five blocks of two rows. The full view is both rows of all of them; the minimal
// view is the top row of the first four, which is one line at full width. How the
// blocks are arranged — one line, two, two columns, one — is entirely .cbar in
// styles.css, by container query on the panel's own width: this is drawn in a dock, a
// window and a widget, and none of those has anything to do with the browser's width.
//
// ── What is borrowed ────────────────────────────────────────────────────────
//
// Nothing here is a second version of a control. The dial is the Receiver panel's,
// the squelch, width and blanker are the Multipad's rows, the bands
// are the Quick bands panel's keys and conditions, and the markers are the Markers
// panel's, stepping between whichever kinds are chosen there.

import React, { useEffect, useRef, useState } from '../react.js';
import { useMeters, useRadio } from '../radio/RadioContext.jsx';
import { useDisplay } from '../display/DisplayContext.jsx';
import FrequencyDial from '../components/FrequencyDial.jsx';
import { Icon, Segmented, Slider } from '../components/ui.jsx';
import { NbToggle, SquelchRow, WidthRow } from './MultipadPanel.jsx';
import { bandForFrequency, bandRange, bandsInRange, tuneToBand } from '../lib/bands.js';
import { bandTip, bandTone } from '../lib/bandConditions.js';
import { getBandConditions, subscribeBandConditions } from '../lib/bandNoise.js';
import { countryOf } from '../lib/markerNav.js';
import useMarkerNav, { stepToMarker, useNavTypes } from '../lib/useMarkerNav.js';
import useMarkerLookup from '../lib/useMarkerLookup.js';
import useRepeatPress from '../lib/useRepeatPress.js';
import {
    audioLevelColour, audioLevelPercent, clamp, countryFlag, formatFreqShort, formatSpan,
    sMeterColour, sUnitFraction, sUnitLabel, snrColour, snrFraction,
} from '../lib/format.js';
import {
    MAX_FREQ, MIN_FREQ, MODES, TUNING_STEPS, isIQ, snapStep, stepLabel,
} from '../radio/constants.js';

// ── Tuning ──────────────────────────────────────────────────────────────────

// In kHz, to as many places as the step moves, so the two buttons keep their width
// while the dial walks.
function landing(hz, step) {
    const dp = step >= 1000 ? 0 : step >= 100 ? 1 : step >= 10 ? 2 : 3;
    return (hz / 1000).toFixed(dp);
}

function StepButton({ dir, step }) {
    const { tuning, actions } = useRadio();
    const to = clamp(snapStep(tuning.frequency, step, dir), MIN_FREQ, MAX_FREQ);
    const press = useRepeatPress(() => {
        // Asked rather than left to stepBy, so a hold on a locked dial says so once
        // instead of eleven times a second.
        if (to === tuning.frequency || actions.tuneRefused()) return false;
        actions.stepBy(step, dir);
        return true;
    });
    const name = `${dir < 0 ? 'Down' : 'Up'} ${stepLabel(step)}`;
    return (
        <button
            type="button"
            className="cbar__btn cbar__to"
            aria-label={name}
            title={`${name}, to ${landing(to, step)} kHz — hold to keep going`}
            {...press}
        >
            {dir < 0 && <Icon.ChevronLeft size={14} />}
            <span className="cbar__landing">{landing(to, step)}</span>
            {dir > 0 && <Icon.ChevronRight size={14} />}
        </button>
    );
}

// How long the peak tick stays before it falls, and how fast it goes.
const PEAK_HOLD_MS = 1200;
const PEAK_FALL_PER_S = 0.35;

// One line of the meter: what it is, how much, and the figure.
function MeterLine({ label, value, fraction, colour, mark }) {
    // Where the reading last reached. A bar ten samples a second long gone past is what
    // the tick is for: CW and SSB are mostly gaps.
    const peak = useRef({ f: 0, at: 0 });
    const now = performance.now();
    const p = peak.current;
    const fallen = p.f - Math.max(0, (now - p.at - PEAK_HOLD_MS) / 1000) * PEAK_FALL_PER_S;
    if (fraction >= fallen) peak.current = { f: fraction, at: now };
    const top = Math.max(fraction, fallen);
    return (
        <span className="cbar__line">
            <small>{label}</small>
            <span className="cbar__track">
                <i className="cbar__level" style={{ width: `${fraction * 100}%`, background: colour }} />
                {top > 0.01 && <i className="cbar__peak" style={{ left: `${top * 100}%` }} />}
                {mark != null && <i className="cbar__gate" style={{ left: `${mark * 100}%` }} />}
            </span>
            <b>{value}</b>
        </span>
    );
}

// How strong, and how far out of the noise: the two readings that disagree exactly when
// it matters, so both are up at once. The mark on the second is the squelch, which is a
// threshold on that figure and nothing else.
//
// Its own component so ten samples a second redraw this and not the dial.
function SignalMeter() {
    const { squelch, tuning } = useRadio();
    const m = useMeters(10);
    const power = m.basebandPower;
    const snr = m.snr;
    const heard = power != null && power > -998;
    const gate = squelch.enabled && !isIQ(tuning.mode) ? snrFraction(squelch.value) : null;
    return (
        <span
            className="cbar__meter"
            role="img"
            aria-label="Signal strength and signal-to-noise ratio"
            title={`Signal strength in dBFS, and signal-to-noise ratio in dB${gate == null ? '' : `. The mark is the squelch, at ${squelch.value.toFixed(0)} dB`}`}
        >
            <span className="cbar__s">{sUnitLabel(power)}</span>
            <MeterLine label="dBFS" value={heard ? power.toFixed(0) : '—'} fraction={sUnitFraction(power)} colour={sMeterColour(power)} />
            {/* `|| 0` is for -0, which prints its sign. */}
            <MeterLine label="SNR" value={snr == null ? '—' : String(Math.round(snr) || 0)} fraction={snrFraction(snr)} colour={snrColour(snr)} mark={gate} />
        </span>
    );
}

function TuneBlock() {
    const { tuning, actions } = useRadio();
    const display = useDisplay();
    const step = display.tuneStep || 500;
    return (
        <div className="cbar__block cbar__block--tune" role="group" aria-label="Tuning">
            <div className="cbar__dial">
                <FrequencyDial frequency={tuning.frequency} onChange={actions.setFrequency} />
                <SignalMeter />
            </div>
            <div className="cbar__steps">
                <StepButton dir={-1} step={step} />
                <select
                    className="cbar__btn cbar__select"
                    value={step}
                    aria-label="Tuning step"
                    title="Tuning step — remembered for each mode"
                    onChange={(e) => display.setTuneStep(Number(e.target.value), tuning.mode)}
                >
                    {TUNING_STEPS.map((s) => <option key={s} value={s}>{stepLabel(s)}</option>)}
                </select>
                <StepButton dir={1} step={step} />
            </div>
        </div>
    );
}

// ── Mode and filter ─────────────────────────────────────────────────────────

function ModeBlock({ minimal }) {
    const { tuning, actions } = useRadio();
    const iq = isIQ(tuning.mode);
    return (
        <div className="cbar__block cbar__block--mode" role="group" aria-label="Mode">
            <Segmented
                className="cbar__modes"
                size="sm"
                // Any IQ lights IQ, and pressing it there keeps the width in use —
                // see the Receiver panel's mode row.
                value={iq ? 'iq' : tuning.mode}
                onChange={(id) => { if (!(id === 'iq' && iq)) actions.setMode(id); }}
                options={MODES.map((m) => ({ value: m.id, label: m.label }))}
            />
            {!minimal && <WidthRow />}
        </div>
    );
}

// ── Where to go ─────────────────────────────────────────────────────────────

function BandKeys() {
    const { tuning, actions, serverInfo } = useRadio();
    const display = useDisplay();
    const [states, setStates] = useState(getBandConditions);
    // Painted on the Quick bands panel's terms, its switch included.
    const conditions = !!(serverInfo && serverInfo.noise_floor) && display.bandColours !== false;
    useEffect(
        () => (conditions ? subscribeBandConditions(setStates) : undefined),
        [conditions],
    );
    const bands = bandsInRange(MIN_FREQ, MAX_FREQ);
    return (
        <Segmented
            // Ten in two rows of five, or eleven, where the receiver reaches 6m, in six.
            className={`band-keys cbar__bands${bands.length > 10 ? ' cbar__bands--six' : ''}`}
            size="sm"
            value={bandForFrequency(tuning.frequency) || ''}
            onChange={(name) => {
                const b = bands.find(([n]) => n === name);
                if (b) tuneToBand(actions, b[1], b[2]);
            }}
            options={bands.map(([name]) => {
                const s = states[name];
                return {
                    value: name,
                    // The figure behind the colour, where the keys are wide enough
                    // to carry it.
                    label: (
                        <>
                            {name}
                            {conditions && s && s.snr != null && <span className="cbar__cond">{Math.round(s.snr)}</span>}
                        </>
                    ),
                    title: bandTip(name, s, conditions),
                    className: `band-key band-key--${bandTone(s, conditions)}`,
                };
            })}
        />
    );
}

// The narrowest entry in the receiver's band plan that the dial is inside: "FT8" or
// "49m Broadcast" says more than the wide band around it.
export function planAt(bands, hz) {
    let best = null;
    for (const b of bands || []) {
        if (!b.label || hz < b.start || hz > b.end) continue;
        if (!best || b.end - b.start < best.end - best.start) best = b;
    }
    return best;
}

// The signal below, what is under the dial, the signal above.
function MarkerRow() {
    const radio = useRadio();
    const { tuning, serverInfo, catalog, actions } = radio;
    const [types] = useNavTypes();
    const markers = useMarkerNav(radio, types);
    const now = markers.current;
    const { lookup } = useMarkerLookup(now, serverInfo);

    const flagOf = (m) => {
        const c = countryOf(m);
        return c ? <span className="cbar__flag" aria-hidden="true">{countryFlag(c)}</span> : null;
    };

    const edge = (m, dir) => {
        const where = dir < 0 ? 'below' : 'above';
        const title = m
            ? `${m.name || 'Marker'} — ${formatFreqShort(m.freq)}`
            : types.length ? `Nothing ${where} the dial` : 'Choose what to step between in the Markers panel';
        return (
            <button
                type="button"
                className="cbar__btn cbar__mark"
                data-type={m ? m.type : undefined}
                disabled={!m}
                title={title}
                aria-label={m ? `${dir < 0 ? 'Previous' : 'Next'} marker: ${title}` : title}
                onClick={() => stepToMarker(actions, m)}
            >
                {dir < 0 && <Icon.ChevronLeft size={13} />}
                <span className="cbar__mark-text">
                    <b>{m ? <>{flagOf(m)}{m.name || 'Marker'}</> : '—'}</b>
                    {m && <small>{(m.freq / 1000).toFixed(1)}</small>}
                </span>
                {dir > 0 && <Icon.ChevronRight size={13} />}
            </button>
        );
    };

    const plan = now ? null : planAt(catalog && catalog.bands, tuning.frequency);
    const name = now ? (now.name || formatFreqShort(now.freq)) : plan ? plan.label : '';
    const who = now && lookup ? [lookup.name, lookup.qth].filter(Boolean).join(', ') : '';

    return (
        <div className="cbar__marks">
            {edge(markers.prev, -1)}
            <span className={`cbar__now${now ? ' is-marker' : ''}`} title={[name, who].filter(Boolean).join(' — ') || undefined}>
                <b>{now && flagOf(now)}{name || '—'}</b>
                {who && <small>{who}</small>}
            </span>
            {edge(markers.next, 1)}
        </div>
    );
}

function BandBlock({ minimal }) {
    return (
        <div className="cbar__block cbar__block--band" role="group" aria-label="Bands and markers">
            <BandKeys />
            {!minimal && <MarkerRow />}
        </div>
    );
}

// ── Sound ───────────────────────────────────────────────────────────────────

function VolumeRow() {
    const { audio, actions } = useRadio();
    const m = useMeters(10);
    // Silenced by something other than this button — see the top bar's volume.
    const silenced = audio.ducked || audio.txSilenced;
    const level = audioLevelPercent(m.outLevel);
    return (
        <div className={`pad-row cbar__volume${silenced ? ' is-ducked' : ''}`}>
            <button
                type="button"
                className={`cbar__btn cbar__mute${audio.muted ? ' is-active' : ''}`}
                aria-pressed={!!audio.muted}
                title={silenced ? 'Silenced for the moment by something else' : audio.muted ? 'Unmute' : 'Mute'}
                onClick={() => actions.toggleMute()}
            >
                {audio.muted || silenced ? <Icon.Mute size={13} /> : <Icon.Volume size={13} />}
                <span>{audio.muted ? 'Muted' : 'Mute'}</span>
            </button>
            <span className="cbar__fader" title="Volume, and the level coming out">
                <Slider
                    value={Math.round(audio.volume * 100)}
                    min={0}
                    max={100}
                    disabled={audio.muted}
                    onChange={(v) => actions.setVolume(v / 100)}
                    level={level / 100}
                    fillColor={audioLevelColour(level, m.clipping)}
                />
            </span>
            <span className="pad-row__value">{Math.round(audio.volume * 100)}%</span>
        </div>
    );
}

function SoundBlock({ minimal }) {
    return (
        <div className="cbar__block cbar__block--sound" role="group" aria-label="Squelch and volume">
            <SquelchRow />
            {!minimal && <VolumeRow />}
        </div>
    );
}

// ── The picture, and the noise ──────────────────────────────────────────────

// How wide the way back in from full span is, where the dial is in no band.
const CLOSE_SPAN = 200e3;

function ZoomRow() {
    const { view, tuning, actions } = useRadio();
    const full = view.defaultBinBandwidth * view.defaultBinCount;
    const ready = view.span > 0;
    const out = ready && full > 0 && view.span >= full * 0.999;
    // The one button does both ends of the range: all of it, and from there back to
    // the band the dial is in.
    const band = bandForFrequency(tuning.frequency);
    const jump = () => {
        if (!out) { actions.resetSpectrum(); return; }
        const r = band && bandRange(band);
        if (r) actions.setSpectrumView((r.min + r.max) / 2, r.max - r.min);
        else actions.setSpectrumView(tuning.frequency, CLOSE_SPAN);
    };
    return (
        <div className="cbar__zoom">
            <button type="button" className="cbar__btn" aria-label="Zoom out" title="Zoom out around the tuned frequency" disabled={!ready || out} onClick={() => actions.zoomOut()}>
                <Icon.Minus size={13} />
            </button>
            <button
                type="button"
                className="cbar__btn cbar__span"
                disabled={!ready}
                title={out
                    ? `The whole range is on screen — click for ${band || formatSpan(CLOSE_SPAN)}`
                    : 'How much of the spectrum is on screen — click for all of it'}
                onClick={jump}
            >
                {ready ? formatSpan(view.span) : '—'}
            </button>
            <button type="button" className="cbar__btn" aria-label="Zoom in" title="Zoom in on the tuned frequency" disabled={!ready} onClick={() => actions.zoomIn()}>
                <Icon.Plus size={13} />
            </button>
        </div>
    );
}

// Noise reduction, as one button. Which filter, and how hard, is the Noise panel's
// business: here it is HamNoise, and here it is only called what everybody calls it.
//
// Lit for any noise reduction in force, the receiver's own and the other client filters
// included, and pressing it then turns that off. A button that read "off" over audio
// that is being cleaned up would be wrong about the one thing it is there to say.
function NrToggle() {
    const { dsp, noise, actions, running, tuning } = useRadio();
    if (!running) return null;
    // Out of circuit in IQ — see NoiseSelect in MultipadPanel.jsx. The setting is kept.
    const iq = isIQ(tuning.mode);
    const on = !iq && (noise.nr.enabled || !!dsp.enabled);
    const toggle = () => {
        if (!on) { actions.setNoise({ nr: { enabled: true, type: 'hn' } }); return; }
        if (noise.nr.enabled) actions.setNoise({ nr: { enabled: false } });
        if (dsp.enabled) actions.setDsp(dsp.filter, false);
    };
    return (
        <button
            type="button"
            className={`chip chip--button pad__nb${on ? ' is-active' : ''}`}
            disabled={iq}
            title={iq
                ? 'Noise reduction — not available in IQ mode; your setting is kept'
                : 'Noise reduction — the Noise panel has its settings'}
            aria-pressed={on}
            onClick={toggle}
        >
            NR
        </button>
    );
}

function ViewBlock() {
    return (
        <div className="cbar__block cbar__block--view" role="group" aria-label="Zoom and noise reduction">
            <ZoomRow />
            <div className="cbar__noise">
                <NrToggle />
                <NbToggle />
            </div>
        </div>
    );
}

// Give the keyboard back after a press. A button or a picker left focused by the mouse
// keeps Space, Enter and the letters for itself, and on a bar that is all buttons that
// would be the tuning shortcuts gone after every click. `detail` is 0 for a press made
// from the keyboard, which keeps its focus.
function letGo(root) {
    const el = typeof document !== 'undefined' ? document.activeElement : null;
    if (el && root && root.contains(el) && (el.tagName === 'BUTTON' || el.tagName === 'SELECT')) el.blur();
}

export default function ControlBarPanel({ minimal }) {
    const root = useRef(null);
    return (
        <div
            className={`cbar${minimal ? ' cbar--min' : ''}`}
            ref={root}
            onClick={(e) => { if (e.detail && e.target.tagName !== 'SELECT') letGo(root.current); }}
            onChange={(e) => { if (e.target.tagName === 'SELECT') letGo(root.current); }}
        >
            <div className="cbar__grid">
                <TuneBlock />
                <ModeBlock minimal={minimal} />
                <BandBlock minimal={minimal} />
                <SoundBlock minimal={minimal} />
                {!minimal && <ViewBlock />}
            </div>
        </div>
    );
}
