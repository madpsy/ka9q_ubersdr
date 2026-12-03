// Live meters. Reads the mutable meters object via useMeters so the sampling
// rate is decoupled from the audio packet rate.

import React, { useCallback, useEffect, useRef } from '../react.js';
import { useMeters, useRadio } from '../radio/RadioContext.jsx';
import { resolveMaxFps, useDisplay } from '../display/DisplayContext.jsx';
import { TOUCH_QUERY, useMediaQuery } from '../lib/useMediaQuery.js';
import { SQUELCH_MAX, SQUELCH_MIN, SQUELCH_STEP, isIQ } from '../radio/constants.js';
import { Bar, Field, Readout, Slider } from '../components/ui.jsx';
import {
    audioLevelPercent, dbfsAtSFraction, dbfsScale, dbfsScaleFraction, padReading,
    sMeterColour, sMeterColourAt, snrColour, snrColourAt,
    snrFraction, sUnitFraction, sUnitLabel, sUnitLabelAt,
    SNR_MAX, SNR_MIN, S_UNITS_MAX, S_UNITS_MIN,
} from '../lib/format.js';
// The theme's own tokens rather than v1's hardcoded slate palette, so a meter
// belongs to whichever theme is on. Cached per theme — this is a draw loop.
import { cssVar } from '../lib/audioWaterfall.js';
import {
    angleAt, arcAngle, geometry, pointAt, stepPeak,
    LABEL_INSET, PEAK_FALL_PER_SEC, NEEDLE_GAP, TICK_IN, TICK_OUT,
} from '../lib/needle.js';
import {
    chartPoints, chartScale, chartStats, chartSurface, strokeCurve, trimBefore, SPAN_MS,
} from '../lib/rollingChart.js';
import useHoldPress from '../lib/useHoldPress.js';
import { haptic } from '../lib/haptics.js';

// A little more than the span is kept, because the chart is drawn slightly
// behind live and the segment crossing the left edge starts at a point that has
// already scrolled off it.
const KEEP_MS = 1000;

// Printed scales, as [label, position 0..1]. The position is computed from the
// same mapping the bar fill uses, because neither scale is linear in its own
// units: the S scale is 6 dB per unit to S9 and 10 dB above it, and both are
// drawn across a fixed-width track. Spacing the labels evenly with
// `space-between` — which is what this did — put them wherever their differing
// text widths landed, so S9+20 read a notch away from where the bar stopped.
const S_TICKS = [['1', 1], ['3', 3], ['5', 5], ['7', 7], ['9', 9], ['+20', 11], ['+40', 13], ['+60', 15]]
    .map(([label, s]) => [label, (s - S_UNITS_MIN) / (S_UNITS_MAX - S_UNITS_MIN)]);

const SNR_TICKS = [SNR_MIN, 0, 10, 20, 30, 40, 50, SNR_MAX].map((v) => [String(v), snrFraction(v)]);

// Labels sit centred on their tick, except the outermost pair, which align to
// the ends of the track so they cannot hang off the panel.
function MeterScale({ ticks }) {
    return (
        <div className="meter__scale">
            {ticks.map(([label, f]) => (
                <span
                    key={label}
                    className="meter__tick"
                    style={{
                        left: `${f * 100}%`,
                        transform: f <= 0 ? 'none' : f >= 1 ? 'translateX(-100%)' : 'translateX(-50%)',
                    }}
                >
                    {label}
                </span>
            ))}
        </div>
    );
}

// The same positions drawn on the track, so it is obvious which notch a reading
// has reached.
function MeterTrack({ ticks, children }) {
    return (
        <div className="meter__track">
            {children}
            <div className="meter__notches">
                {ticks.map(([label, f]) => <i key={label} style={{ left: `${f * 100}%` }} />)}
            </div>
        </div>
    );
}

// Height of a needle meter, CSS px. Together with the panel width this is what
// sets the radius — a meter too wide for it draws a narrower arc rather than
// one with its scale hanging out of the box. See lib/needle.js.
const NEEDLE_H = 74;

// The analogue meter. Takes the same 0..1 position and the same tick list as the
// bar it replaces, so the two are the same instrument drawn two ways.
//
// Drawn on every render, which is the meter sample rate (useMeters), not a frame
// loop: the needle eases toward the reading and the peak decays in wall-clock
// time, so the movement is the same however often the panel is sampled.
function NeedleMeter({ ticks, fraction, peak, colourAt, title }) {
    const ref = useRef(null);
    const anim = useRef({ at: null });

    useEffect(() => {
        const canvas = ref.current;
        if (!canvas) return;
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const w = canvas.clientWidth;
        const h = NEEDLE_H;
        const pxW = Math.round(w * dpr);
        const pxH = Math.round(h * dpr);
        if (canvas.width !== pxW || canvas.height !== pxH) {
            canvas.width = pxW;
            canvas.height = pxH;
        }

        // v1 eases the needle toward the reading rather than snapping to it —
        // an analogue movement has mass, and without it the needle jitters.
        const a = anim.current;
        const target = Number.isFinite(fraction) ? fraction : 0;
        a.at = a.at == null ? target : a.at + (target - a.at) * 0.35;

        const g = geometry(w, h);
        const c = canvas.getContext('2d');
        c.setTransform(dpr, 0, 0, dpr, 0, 0);
        c.clearRect(0, 0, w, h);

        const faint = cssVar('--text-faint', '#5c6779');
        const strong = cssVar('--border-strong', '#2f3b4e');
        // Both needles take their colour from where they are pointing, as v1's
        // do: the peak needle is the colour that reading *was*, not the colour
        // of the one that has since replaced it.
        const colour = colourAt(a.at);

        // Track, then the travelled part of it in the meter's own colour: the
        // same "how far along" the bar gives, on an arc.
        c.lineWidth = 2;
        c.strokeStyle = strong;
        c.beginPath();
        c.arc(g.cx, g.cy, g.radius, arcAngle(0), arcAngle(1));
        c.stroke();

        c.strokeStyle = colour;
        c.lineWidth = 2.5;
        c.beginPath();
        c.arc(g.cx, g.cy, g.radius, arcAngle(0), arcAngle(a.at));
        c.stroke();

        // Ticks inside the arc, each labelled where the bar prints it.
        c.font = `600 ${9.5}px ui-sans-serif, system-ui, sans-serif`;
        c.textAlign = 'center';
        c.textBaseline = 'middle';
        for (const [label, f] of ticks) {
            const p1 = pointAt(g, f, g.radius - TICK_OUT);
            const p2 = pointAt(g, f, g.radius - TICK_IN);
            c.strokeStyle = faint;
            c.lineWidth = 1.5;
            c.beginPath();
            c.moveTo(p1.x, p1.y);
            c.lineTo(p2.x, p2.y);
            c.stroke();

            const lp = pointAt(g, f, g.radius - LABEL_INSET);
            c.fillStyle = faint;
            c.fillText(label, lp.x, lp.y);
        }

        // A tapered triangle from the pivot to the scale, as v1 draws it.
        const needle = (at, halfW) => {
            const tip = pointAt(g, at, g.radius - NEEDLE_GAP);
            const ang = angleAt(at);
            const bx = g.cx + Math.cos(ang - Math.PI / 2) * halfW;
            const by = g.cy - Math.sin(ang - Math.PI / 2) * halfW;
            const cx2 = g.cx + Math.cos(ang + Math.PI / 2) * halfW;
            const cy2 = g.cy - Math.sin(ang + Math.PI / 2) * halfW;
            c.beginPath();
            c.moveTo(tip.x, tip.y);
            c.lineTo(bx, by);
            c.lineTo(cx2, cy2);
            c.closePath();
        };

        // The peak-hold needle, under the live one and thinner: v1's second
        // needle at v1's opacity, narrowed so that when the two meet the live
        // reading still reads as the live reading.
        if (peak != null) {
            c.save();
            c.globalAlpha = 0.6;
            needle(peak, 1.5);
            c.fillStyle = colourAt(peak);
            c.fill();
            c.restore();
        }

        c.save();
        c.shadowColor = 'rgba(0,0,0,0.45)';
        c.shadowBlur = 3;
        c.shadowOffsetY = 1;
        needle(a.at, 2.6);
        c.fillStyle = colour;
        c.fill();
        c.restore();

        // Pivot cap. Mostly off the bottom of the box, which is what sells the
        // idea that the movement continues below the panel.
        c.beginPath();
        c.arc(g.cx, g.cy, 6, 0, Math.PI * 2);
        c.fillStyle = strong;
        c.fill();
        c.strokeStyle = faint;
        c.lineWidth = 1;
        c.stroke();
    });

    return <canvas ref={ref} className="needle" style={{ height: NEEDLE_H }} title={title} />;
}

// What a meter can read, in the order a click on its numbers steps through them.
// Each of the two meters has its own, so either can be any of the three — the
// S-meter on top and the SNR under it is only the default.
const READING_NEXT = { s: 'dbfs', dbfs: 'snr', snr: 's' };
const READING_NAME = { s: 'S-units', dbfs: 'dBFS', snr: 'SNR' };
export const meterReading = (v, fallback) => (READING_NEXT[v] ? v : fallback);

// How far back the dBFS scale looks for the readings it has to fit. Long enough
// that a scale widened by one strong over does not shrink back between overs,
// short enough that it settles on a new band without a retune of its own.
export const DBFS_WINDOW_MS = 30_000;

// One meter: the face — bar or needle — and the numbers under it, as two
// buttons side by side rather than one inside the other, which HTML does not
// allow. The face swaps the style of both meters; the numbers step this one to
// its next reading.
//
// `held` is the S-meter's peak hold, as a position on the S scale, and
// `snrHeld` the SNR meter's, in dB — see the panel.
// `scale` is the dBFS scale from dbfsScale, or null before a reading.
function Meter({ reading, needle, onSwapStyle, styleHint, onNext, power, snr, held, snrHeld, scale }) {
    let ticks;
    let fraction;
    let peak = null;
    let colour;
    let colourAt;
    let value;

    if (reading === 'snr') {
        // SNR_MIN at the left to SNR_MAX at the right, in a red→green ramp. No
        // longer v1's 30–60 scale: that was calibrated against the old S/N0
        // figure in dB·Hz, and this is an SNR in dB.
        //
        // With a peak hold, which v1 never had: on SSB the SNR swings between
        // the words and the gaps several times a second, and the hold is what
        // stays still long enough to be read. Same rule as the S-meter's.
        ticks = SNR_TICKS;
        fraction = snrFraction(snr);
        peak = snrHeld == null ? null : snrFraction(snrHeld);
        colour = snr == null ? undefined : snrColour(snr);
        colourAt = snrColourAt;
        const heldSnr = snrHeld;
        // The S meter needs no unit — "S7" says what it is — but a bare
        // "42.3 dB" does not: this panel has a squelch threshold in dB under
        // it, and a number with a unit and no name is the one that gets
        // misread. Small, unbolded and dimmed, so it reads as the label on the
        // reading rather than part of it, and kept when there is nothing to
        // show so the line does not change shape when a signal arrives.
        //
        // padReading, not toFixed: the slot is centred, so a reading that gains
        // a minus sign gets a character wider and re-centres, shoving the whole
        // line sideways — which on quiet air happens several times a second.
        //
        // Live then held, as the other two readings are, with the unit once
        // after the pair rather than on each.
        value = (
            <>
                <span className="meter__num">{snr == null ? '--' : padReading(snr, 2)}</span>
                <span className={`meter__num${heldSnr == null ? ' is-blank' : ''}`}>
                    {heldSnr == null ? '' : padReading(heldSnr, 2)}
                </span>
                <span className="meter__unit">dB SNR</span>
            </>
        );
    } else if (reading === 'dbfs') {
        // Linear in dB on a scale fitted to what has been heard — dBFS has no
        // natural ends, see dbfsScale. The colour stays the S-meter's, which is
        // the same reading's verdict on how strong it is.
        const span = scale ? scale.hi - scale.lo : 1;
        ticks = scale ? scale.ticks.map(([label, v]) => [label, dbfsScaleFraction(scale, v)]) : [];
        fraction = dbfsScaleFraction(scale, power);
        const heldDbfs = held == null ? null : dbfsAtSFraction(held);
        peak = heldDbfs == null || !scale ? null : dbfsScaleFraction(scale, heldDbfs);
        colour = sMeterColour(power);
        colourAt = (f) => (scale ? sMeterColour(scale.lo + f * span) : sMeterColourAt(0));
        const has = power != null && power > -998;
        value = (
            <>
                <span className="meter__num">{has ? padReading(power, 3, 0) : '--'}</span>
                <span className={`meter__num${heldDbfs == null ? ' is-blank' : ''}`}>
                    {heldDbfs == null ? '' : padReading(heldDbfs, 3, 0)}
                </span>
                <span className="meter__unit">dBFS</span>
            </>
        );
    } else {
        // Plotted in S-units, not dBFS: the printed scale is 6 dB per step to
        // S9 then 10 dB per step, so a linear dBFS bar — or needle — would not
        // line up with it or with the S value below.
        ticks = S_TICKS;
        fraction = sUnitFraction(power);
        peak = held;
        colour = sMeterColour(power);
        colourAt = sMeterColourAt;
        // Live reading, then the peak hold — "S4   S6" — in the one size: they
        // are the same measurement a moment apart, and shrinking the second
        // makes it read as a footnote. The hold's slot is kept even with
        // nothing in it, so the live value does not shift sideways the moment
        // one appears — see .meter__num in the stylesheet.
        value = (
            <>
                <span className="meter__num">{sUnitLabel(power)}</span>
                <span className={`meter__num${held == null ? ' is-blank' : ''}`}>
                    {held == null ? '' : sUnitLabelAt(held)}
                </span>
            </>
        );
    }

    const next = READING_NAME[READING_NEXT[reading]];
    return (
        <div className="meter">
            <button type="button" className="meter__face meter--swap" onClick={onSwapStyle} title={styleHint}>
                {needle ? (
                    <NeedleMeter
                        ticks={ticks}
                        fraction={fraction}
                        peak={peak}
                        colourAt={colourAt}
                        title={styleHint}
                    />
                ) : (
                    <>
                        <MeterScale ticks={ticks} />
                        <MeterTrack ticks={ticks}>
                            <Bar value={fraction} min={0} max={1} peak={peak} color={colour} />
                        </MeterTrack>
                    </>
                )}
            </button>
            <button
                type="button"
                className="meter__value meter--swap"
                onClick={onNext}
                title={`${READING_NAME[reading]} — click for ${next}`}
            >
                {value}
            </button>
        </div>
    );
}

// The squelch, which lives here rather than in Audio because it is a threshold
// on the SNR this panel meters. The slider carries a live SNR marker and the
// badge says whether the gate is passing audio — both of them the same reading
// the SNR meter above is drawing, so setting the threshold against the noise is
// one glance instead of two panels.
//
// Split out so the 12 Hz meter sampling that drives the marker and the
// open/closed badge re-renders only this control, not the whole panel.
function SquelchControl({ minimal }) {
    const { squelch, actions, tuning } = useRadio();
    const m = useMeters(12);
    const snr = m.snr;
    const open = m.squelchOpen;

    // Auto's secondary press, the same one the Multipad's Auto carries: it puts
    // the threshold back on the floor, which is what "off" means here. The Off
    // button below does it too, but that row is dropped in the minimal view —
    // where Auto is the only squelch control left besides the slider, and the
    // gesture is the only way back off it. See lib/useHoldPress.
    //
    // Declared above the IQ return because it is a hook, and idempotent because
    // Android sends the long press through `contextmenu` as well as the timer.
    const off = useCallback(() => {
        if (!squelch.enabled) return;
        actions.setSquelch(SQUELCH_MIN);
        // The one press here whose effect is not a number moving under the
        // finger that moved it, so it is the one that has to say it landed on a
        // device with no pointer to see.
        haptic('toggle');
    }, [squelch.enabled, actions]);
    const [press, afterHold] = useHoldPress(off);

    // The server does not gate IQ at all — audioGateAllows is skipped outright
    // for it, because a threshold on the SNR of raw RF samples gates nothing
    // meaningful. Leaving the control live would be the worse failure of the
    // two available: a slider that moves, a badge that says OPEN or CLOSED, and
    // no effect on the audio whatsoever. There is also no SNR to set it
    // against — IQ packets carry a minimal header, so the reading behind this
    // is frozen at whatever arrived first.
    if (isIQ(tuning.mode)) {
        return (
            <Field label="Squelch" hint="Unavailable">
                {/* The reason is the full view's: minimal keeps the label and
                    its "Unavailable", which says all a cut-down panel needs. */}
                {!minimal && (
                    <div className="note note--tight">
                        Not available in IQ mode: the receiver does not gate a
                        quadrature stream, and there is no live SNR to gate on.
                    </div>
                )}
            </Field>
        );
    }

    return (
        <>
            <Field
                label="Squelch"
                hint={squelch.enabled ? `≥ ${squelch.value.toFixed(1)} dB SNR` : 'Off'}
            >
                {/* Auto sits with the slider rather than below it: it sets the
                    same number the slider does, and it is the one action worth
                    having in the minimal view, where the state line below is
                    dropped. */}
                <div className="squelch-row">
                    <Slider
                        value={squelch.value}
                        min={SQUELCH_MIN}
                        max={SQUELCH_MAX}
                        step={SQUELCH_STEP}
                        onChange={actions.setSquelch}
                        marker={snr == null ? null : snr}
                        markerTone={squelch.enabled && !open ? 'closed' : 'open'}
                        markerTitle={snr == null ? undefined : `Current SNR: ${snr.toFixed(1)} dB`}
                    />
                    {/* The gesture rides on the wrapper, not the button: Auto
                        goes disabled while there is no SNR to measure from, and
                        a disabled button dispatches no pointer events — which
                        would put "turn it off" out of reach at exactly the
                        moment it is most wanted, over a band that has gone
                        quiet. */}
                    <span className="squelch-row__hold" {...press}>
                        <button
                            type="button"
                            className="chip chip--button"
                            title={[
                                'Set the threshold just above the recent noise level',
                                squelch.enabled ? 'right-click or hold to turn the squelch off' : null,
                            ].filter(Boolean).join(' — ')}
                            disabled={snr == null}
                            onClick={() => {
                                if (afterHold()) return;
                                actions.autoSquelch();
                            }}
                        >
                            Auto
                        </button>
                    </span>
                </div>
            </Field>
            {/* The state and the off switch, full view only. Minimal carries
                the state twice over already — the SNR meter is directly above,
                and the marker on the slider is drawn in the gate's own colour —
                and dragging the slider to the floor is the same thing Off does. */}
            {!minimal && (
                <div className="squelch-status">
                    {/* badge--sq holds the width across all three words — see
                        the spectrum toolbar's tag, which has the same problem. */}
                    <span className={`badge badge--sq badge--${!squelch.enabled ? 'idle' : open ? 'open' : 'closed'}`}>
                        {!squelch.enabled ? 'DISABLED' : open ? 'OPEN' : 'CLOSED'}
                    </span>
                    <span className="squelch-status__snr">
                        SNR {snr == null ? '--' : padReading(snr, 2)}
                    </span>
                    {/* Disabled rather than absent when the squelch is already
                        off, so the row keeps its shape and the control stays
                        where you last saw it. */}
                    <button
                        type="button"
                        className="chip chip--button"
                        title="Switch the squelch off"
                        disabled={!squelch.enabled}
                        onClick={() => actions.setSquelch(SQUELCH_MIN)}
                    >
                        Off
                    </button>
                </div>
            )}
        </>
    );
}

// The chart's two readings. Both are kept in the history all the time, so a
// swap redraws the last ten seconds in the other unit rather than starting an
// empty chart. `digits` is padReading's whole-number width for the figures
// under it: an SNR is two, a dBFS three.
const CHARTS = {
    snr: { key: 'snr', colour: snrColour, label: 'SNR', unit: 'dB', digits: 2 },
    dbfs: { key: 'dbfs', colour: sMeterColour, label: 'Signal', unit: 'dBFS', digits: 3 },
};

// The figures under the chart, over the same ten seconds it shows. The mean is
// the one asked for: on SSB the live SNR and its digits change several times a
// second, and the typical value of a signal — the one to compare two antennas
// by — is what they average to, not any one of them. The lowest is the noise in
// the gaps between words; the highest, the loudest of them.
const CHART_STATS = [['min', 'Min'], ['mean', 'Avg'], ['max', 'Max']];

// The figures under the chart, recomputed on every meter tick from the history
// the chart is drawn from. Each figure is a fixed width (padReading and a
// reserved slot), so the row does not shuffle as they change.
function ChartStats({ points, chart }) {
    const stats = chartStats(points, chart.key, performance.now() - SPAN_MS);
    return (
        <span className="sigchart__stats">
            {CHART_STATS.map(([key, label]) => (
                <span key={key} className="sigchart__stat">
                    <span className={`sigchart__k sigchart__k--${key}`}>{label}</span>
                    <span className="sigchart__v" style={{ minWidth: `${chart.digits + 3}ch` }}>
                        {stats ? padReading(stats[key], chart.digits) : '—'}
                    </span>
                </span>
            ))}
        </span>
    );
}

// Space inside the chart's canvas, CSS px. Above and below the plot so the top
// and bottom grid labels, which are centred on their lines, are not cut in half;
// and between the labels and the plot, so a number is not touching the line it
// names.
const CHART_PAD_Y = 6;
const CHART_LABEL_GAP = 5;
const CHART_FONT = 9;
// A faint upright every two seconds, so "how long ago" can be read off the
// chart as well as "how strong".
const CHART_TIME_STEP_MS = 2000;

// `squelch` is the threshold in dB SNR, or null when the gate is off. Exported
// for the test, which draws it on a recording context.
export function drawChart(canvas, points, now, chart, squelch) {
    const { key, colour } = chart;
    const value = (p) => p[key];
    const s = chartSurface(canvas);
    if (!s) return;
    const { ctx, w, ht, dpr } = s;
    const since = now - SPAN_MS;
    const vals = [];
    for (const p of points) if (p.t >= since && value(p) != null) vals.push(value(p));
    if (vals.length < 2) return;
    const scale = chartScale(vals);
    const stats = chartStats(points, key, since);

    const faint = cssVar('--text-faint', '#5c6779');
    const dim = cssVar('--text-dim', '#8d99ad');
    const grid = cssVar('--border-strong', '#2f3b4e');
    const accent = cssVar('--accent', '#08a2fb');
    const ground = cssVar('--surface', '#0f141d');

    // The labels down the left, in a gutter of their own: written over the
    // plot, they would sit on the oldest stretch of the trace and on the
    // average line exactly where it is read from.
    ctx.font = `${CHART_FONT * dpr}px ui-monospace, SFMono-Regular, monospace`;
    const labels = scale.ticks.map((v) => String(v));
    let labelW = 0;
    for (const l of labels) labelW = Math.max(labelW, ctx.measureText(l).width);
    const x0 = Math.ceil(labelW + CHART_LABEL_GAP * dpr);
    const pw = w - x0;
    const top = CHART_PAD_Y * dpr;
    const bottom = ht - CHART_PAD_Y * dpr;
    if (pw <= 0 || bottom <= top) return;
    const y = (v) => bottom - ((Math.max(scale.lo, Math.min(scale.hi, v)) - scale.lo) / (scale.hi - scale.lo)) * (bottom - top);
    // On the pixel grid, so a one-pixel line is one pixel and not two at half.
    const crisp = (v) => Math.round(v) + 0.5;
    const hair = Math.max(1, Math.round(dpr));

    // The grid: a rule at every step, labelled, and the time uprights between.
    ctx.lineWidth = hair;
    ctx.strokeStyle = grid;
    ctx.fillStyle = faint;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    scale.ticks.forEach((v, i) => {
        const yy = crisp(y(v));
        ctx.beginPath();
        ctx.moveTo(x0, yy);
        ctx.lineTo(w, yy);
        ctx.stroke();
        ctx.fillText(labels[i], x0 - CHART_LABEL_GAP * dpr, yy);
    });
    ctx.save();
    ctx.globalAlpha = 0.55;
    ctx.setLineDash([2 * dpr, 3 * dpr]);
    for (let t = CHART_TIME_STEP_MS; t < SPAN_MS; t += CHART_TIME_STEP_MS) {
        const xx = crisp(x0 + pw - (t / SPAN_MS) * pw);
        ctx.beginPath();
        ctx.moveTo(xx, top);
        ctx.lineTo(xx, bottom);
        ctx.stroke();
    }
    ctx.restore();

    // Everything from here on is the plot's, and stays inside it.
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, 0, pw, ht);
    ctx.clip();

    // The squelch threshold, on the SNR it gates: where the trace crosses it is
    // where the audio opens. Not drawn when it is off the scale — stretching
    // the axis to reach it would flatten the trace it is being judged against.
    // Its label goes on last, over the trace.
    let sqY = null;
    if (squelch != null && key === 'snr' && squelch >= scale.lo && squelch <= scale.hi) {
        const yy = crisp(y(squelch));
        ctx.strokeStyle = accent;
        ctx.lineWidth = hair;
        ctx.setLineDash([5 * dpr, 3 * dpr]);
        ctx.beginPath();
        ctx.moveTo(x0, yy);
        ctx.lineTo(w, yy);
        ctx.stroke();
        ctx.setLineDash([]);
        sqY = yy;
    }

    // The mean, under the trace: the figure the trace is wandering about, and
    // the dashed line its key in the figures below is drawn as.
    if (stats) {
        const yy = crisp(y(stats.mean));
        ctx.strokeStyle = dim;
        ctx.lineWidth = hair;
        ctx.setLineDash([4 * dpr, 3 * dpr]);
        ctx.beginPath();
        ctx.moveTo(x0, yy);
        ctx.lineTo(w, yy);
        ctx.stroke();
        ctx.setLineDash([]);
    }

    // A break in the readings is a break in the line: a null is the meter
    // saying it had nothing, and joining across it would draw a signal that was
    // never measured. Each unbroken run is its own curve.
    const runs = [];
    let run = [];
    for (const p of points) {
        if (value(p) == null) { if (run.length) runs.push(run); run = []; continue; }
        run.push(p);
    }
    if (run.length) runs.push(run);

    ctx.translate(x0, 0);
    ctx.lineWidth = 1.6 * dpr;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (const r of runs) {
        const pts = chartPoints(r, now, pw, y, value);
        // Coloured per segment on the matching meter's ramp, so the trace says
        // how good the signal is and not just how it moved.
        strokeCurve(ctx, pts, (i) => colour(value(pts[i].p)));
    }
    ctx.restore();

    // Above the line unless that would put it off the top, and haloed in the
    // panel's own colour: it sits at the start of the plot, where the trace
    // runs straight through it.
    if (sqY != null) {
        const above = sqY - (CHART_FONT + 3) * dpr >= 0;
        const ly = above ? sqY - 2 * dpr : sqY + 2 * dpr;
        ctx.textAlign = 'left';
        ctx.textBaseline = above ? 'bottom' : 'top';
        ctx.lineJoin = 'round';
        ctx.lineWidth = 3 * dpr;
        ctx.strokeStyle = ground;
        ctx.strokeText('SQ', x0 + 3 * dpr, ly);
        ctx.fillStyle = accent;
        ctx.fillText('SQ', x0 + 3 * dpr, ly);
    }
}

// `minimal` keeps the two meters and the squelch — what you watch and what you
// ride — and drops the numeric readouts and the SNR trace. See the registry's
// `minimal`.
export default function SignalPanel({ minimal }) {
    const { running, squelch } = useRadio();
    const display = useDisplay();
    const touch = useMediaQuery(TOUCH_QUERY);
    const maxFps = resolveMaxFps(display.maxFps, touch);
    const m = useMeters(15);
    const canvasRef = useRef(null);
    const history = useRef([]);
    // The signal's recent dBFS, for fitting a meter's scale to — see Meter.
    const levels = useRef([]);
    const chart = CHARTS[display.signalChart] || CHARTS.snr;
    // Read by the frame loop, so a swap does not restart it.
    const chartRef = useRef(chart);
    chartRef.current = chart;
    // The squelch threshold for the chart to draw against the SNR, in dB, or
    // null while the gate is off. A ref for the same reason.
    const squelchRef = useRef(null);
    squelchRef.current = squelch && squelch.enabled ? squelch.value : null;
    const swapChart = () => display.set({ signalChart: chart === CHARTS.snr ? 'dbfs' : 'snr' });

    // Sampling only. The trace is drawn by the frame loop below, on the
    // display's clock rather than the meters' — see lib/rollingChart.js.
    useEffect(() => {
        const h = history.current;
        // dBFS of -999 is the meter's "nothing yet", not a reading.
        const p = m.basebandPower;
        h.push({
            t: performance.now(),
            snr: m.snr == null ? null : m.snr,
            dbfs: p == null || p <= -998 ? null : p,
        });
        trimBefore(h, performance.now() - SPAN_MS - KEEP_MS);
        const lv = levels.current;
        lv.push({ t: performance.now(), v: p == null || p <= -998 ? null : p });
        trimBefore(lv, performance.now() - DBFS_WINDOW_MS);
        // Keyed on the whole snapshot rather than on the reading, so a sample
        // is taken on every tick of the meter clock and not only when the
        // number moves. A steady signal is a reading like any other: keyed on
        // the value, a channel that sat still for ten seconds would have its
        // last point scroll off the left with nothing behind it, and the chart
        // would empty out exactly when it was reporting that all was well.
    }, [m]);

    useEffect(() => {
        if (minimal) return undefined;
        let raf = 0;
        let timer = 0;
        // The display's own frame cap, honoured here as everywhere: this panel
        // is not worth a paint the spectrum has been told not to take. Capped,
        // the wait is a timer and the paint is still an animation frame, so
        // nothing is scheduled between ticks and a hidden tab stops dead — the
        // same shape as the spectrum's loop, and the reason for it is written
        // out there.
        const capMs = maxFps > 0 ? 1000 / maxFps : 0;

        const frame = () => {
            drawChart(canvasRef.current, history.current, performance.now(), chartRef.current, squelchRef.current);
            if (capMs) timer = setTimeout(() => { raf = requestAnimationFrame(frame); }, capMs);
            else raf = requestAnimationFrame(frame);
        };
        raf = requestAnimationFrame(frame);
        return () => { cancelAnimationFrame(raf); clearTimeout(timer); };
    }, [minimal, maxFps]);


    const power = m.basebandPower;
    const snr = m.snr;
    const sFraction = sUnitFraction(power);

    // Peak hold lives here rather than inside the meter, so one number drives
    // the hold needle, the bar's peak marker and the S value printed beside the
    // live one — three readings that must never disagree. Carried as a position
    // on the scale, like everything else the meters take.
    const peak = useRef(null);
    const peakAt = useRef(0);
    useEffect(() => {
        const now = performance.now();
        const dt = peakAt.current ? Math.min(0.5, (now - peakAt.current) / 1000) : 0;
        peakAt.current = now;
        peak.current = stepPeak(peak.current, sFraction, dt);
    });
    // Nothing heard yet, or a peak still on the stop: no hold worth showing.
    // The bottom of the scale is S1, so a hold of 0 cannot say whether it means
    // S1 or the silence below it — and silence is what it almost always is.
    const held = power != null && power > -998 && peak.current && peak.current.value > 0
        ? peak.current.value
        : null;

    // The SNR's own hold, on the same rule. Kept in dB rather than as a
    // position, because the scale stops at SNR_MAX and a strong broadcast is
    // well past it: a hold clamped to the end stop would print 60 dB beside a
    // live 68. The fall is the S-meter's, converted to dB on this scale. No
    // reading clears it, so a hold does not survive into the next signal.
    const snrPeak = useRef(null);
    const snrPeakAt = useRef(0);
    useEffect(() => {
        const now = performance.now();
        const dt = snrPeakAt.current ? Math.min(0.5, (now - snrPeakAt.current) / 1000) : 0;
        snrPeakAt.current = now;
        snrPeak.current = snr == null || !Number.isFinite(snr)
            ? null
            : stepPeak(snrPeak.current, snr, dt, PEAK_FALL_PER_SEC * (SNR_MAX - SNR_MIN));
    });
    const snrHeld = snr != null && snrPeak.current ? snrPeak.current.value : null;

    // One style for both meters, and it is a display setting like any other, so
    // it survives a reload. Clicking either one switches both: they are a pair,
    // and a needle above a bar reads as a fault rather than a choice.
    const needle = display.meterStyle === 'needle';
    const swap = () => display.set({ meterStyle: needle ? 'bar' : 'needle' });
    const hint = needle ? 'Click for the bar meters' : 'Click for the needle meters';

    // Which reading each meter shows. The dBFS scale is worked out only when one
    // of them needs it, from the last DBFS_WINDOW_MS of readings and the one
    // being shown now, so the live value is always on the scale.
    const topReading = meterReading(display.signalMeterTop, 's');
    const bottomReading = meterReading(display.signalMeterBottom, 'snr');
    const scale = topReading === 'dbfs' || bottomReading === 'dbfs'
        ? dbfsScale(levels.current.map((p) => p.v).concat(power))
        : null;
    const shared = { needle, onSwapStyle: swap, styleHint: hint, power, snr, held, snrHeld, scale };

    return (
        <div className="stack">
            {/* Two meters, each reading whatever its numbers were last
                clicked to — see Meter. */}
            <Meter
                reading={topReading}
                onNext={() => display.set({ signalMeterTop: READING_NEXT[topReading] })}
                {...shared}
            />
            <Meter
                reading={bottomReading}
                onNext={() => display.set({ signalMeterBottom: READING_NEXT[bottomReading] })}
                {...shared}
            />

            {/* In the minimal view too: the meters say what is there and this is
                the one control you reach for while listening to it. */}
            <SquelchControl minimal={minimal} />

            {!minimal && (
                <>
                    <div className="readout-grid">
                        {/* Both sit around -90 dBFS and wander past -100, which
                            is a character more: the unit jumped sideways with
                            every reading, and the digits shuffled under the
                            sign. padReading holds the decimal point still and
                            the reservation holds the box when there is nothing
                            to show at all. Six is "-100.5". The other two cards
                            do neither — see Readout. */}
                        <Readout label="Signal" value={padReading(power)} unit="dBFS" reserve={6} />
                        {/* The noise in the same passband the signal is measured
                            over, so the two cards are directly comparable and
                            their difference is the SNR card. This used to show
                            radiod's density N0, which is dBFS/Hz — a number
                            about 34 dB lower that could not be compared with
                            the signal beside it. */}
                        <Readout label="Noise" value={padReading(m.noisePower)} unit="dBFS" reserve={6} />
                        {/* Red at 0 dB, green from 15 — see SNR_COLOUR_MIN/MAX.
                            Thresholds of 3 and 10 dB were tried once and left
                            the card permanently green, but that was against the
                            old dB·Hz figure, which cleared them on empty air.
                            Against a real SNR those numbers mean what they
                            look like, and the ramp is close to them. */}
                        {/* padReading and a reservation, as the two cards above
                            have: without them a reading crossing zero changes
                            width and the number walks about inside its card. */}
                        <Readout
                            label="SNR"
                            value={snr == null ? '—' : padReading(snr, 2)}
                            unit="dB"
                            reserve={5}
                            color={snr == null ? undefined : snrColour(snr)}
                        />
                        {/* Red the moment the output hits full scale — the
                            number itself keeps reading, since RMS barely moves
                            when peaks clip and would otherwise hide it. */}
                        <Readout
                            label={m.clipping ? 'Audio · clip' : 'Audio'}
                            value={audioLevelPercent(m.level).toFixed(0)}
                            unit="%"
                            color={m.clipping ? 'var(--bad)' : undefined}
                        />
                    </div>

                    {/* A button, as the NET chart in Stats is: a press swaps
                        SNR for the signal in dBFS, and it is a display setting
                        so it survives a reload. The caption is above the plot
                        and the figures below it rather than written over it,
                        where they hid the trace they were describing. */}
                    <button
                        type="button"
                        className="sigchart"
                        onClick={swapChart}
                        title={chart === CHARTS.snr ? 'Click for the signal in dBFS' : 'Click for the SNR'}
                    >
                        <span className="sigchart__head">
                            <span>{chart.label} <span className="sigchart__unit">{chart.unit}</span></span>
                            <span>Last 10 s</span>
                        </span>
                        <span className="sigchart__plot"><canvas ref={canvasRef} /></span>
                        <ChartStats points={history.current} chart={chart} />
                    </button>

                    {!running && <div className="note note--tight">Meters are live once the receiver is started.</div>}
                </>
            )}
        </div>
    );
}
