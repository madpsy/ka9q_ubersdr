// Noise: what can be done about it, in two places.
//
// The split that matters here is *where the work happens*, so that is the
// split the panel wears. "In this client" is DSP on the decoded
// audio — it exists on every receiver, costs the server nothing, and keeps
// working when the instance offers no filters at all. "On the receiver" is the
// server's own DSP inserts (DspControl), which act on the channel before the
// audio is encoded — better placed in the chain, but only present where the
// operator has installed them. The server section disappears entirely on a
// receiver that has answered "none"; the client section is the reason this
// panel never disappears.
//
// The blanker is not an alternative to any of the reducers, and the layout
// says so by giving it its own switch: an impulse blanker removes microsecond
// clicks *before* anything models the noise floor — exactly the samples a
// spectral NR must not learn — so it composes with client NR, server NR, or
// both. Client NR alongside server NR is legal too; whether it helps depends
// on the band, and that is the operator's experiment to run, not this panel's
// to forbid.

import React, { useEffect, useRef, useState } from '../react.js';
import { useRadio } from '../radio/RadioContext.jsx';
import { Empty, Field, Segmented, Slider, Switch } from '../components/ui.jsx';
import { isIQ } from '../radio/constants.js';
import DspControl from './DspControl.jsx';
import {
    NB_THRESHOLD_MAX, NB_THRESHOLD_MIN, NB_THRESHOLD_STEP, NB_WIDTH_MAX, NB_WIDTH_MIN,
    NB_WIDTH_STEP, TRACE_LEN, TRACE_MS,
} from '../lib/noiseBlanker.js';
import { NR_RANGES } from '../lib/nr.js';
import { getHamNoise, LOAD_WARN } from '../lib/hamnoise/client.js';
import { describeOthr } from '../lib/othr/processor.js';
import { cssVar } from '../lib/audioWaterfall.js';

// What the blanker is hearing, and where it drew the line.
//
// Everything is plotted against the blanker's own reference rather than in
// absolute level, which is the whole reason this is worth drawing: the
// threshold becomes a horizontal line, and setting it stops being guesswork.
// Bursts that stand over the line are the ones being cut — the chart shades
// those buckets — and bursts that sit under it are the ones still audible,
// which is the question every "is this thing doing anything" comes down to.
//
// Drawn from the blanker's own ring, on a timer rather than an animation
// frame: three seconds of ten-millisecond buckets, and a panel that is often
// on a phone. Ten redraws a second is plenty to watch a crash go past.
const SCOPE_H = 64;
const SCOPE_TOP_DB = 40;      // top of the scale, dB over the reference
const SCOPE_BOTTOM_DB = -6;

function NbScope({ thresholdDb }) {
    const { player } = useRadio();
    const ref = useRef(null);

    useEffect(() => {
        const draw = () => {
            const canvas = ref.current;
            const trace = player.nbTrace();
            if (!canvas || !trace) return;
            const dpr = Math.min(2, window.devicePixelRatio || 1);
            const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
            const h = Math.round(SCOPE_H * dpr);
            if (canvas.width !== w || canvas.height !== h) {
                canvas.width = w;
                canvas.height = h;
            }
            const c = canvas.getContext('2d');
            c.clearRect(0, 0, w, h);

            const y = (db) => h - ((Math.max(SCOPE_BOTTOM_DB, Math.min(SCOPE_TOP_DB, db)) - SCOPE_BOTTOM_DB)
                / (SCOPE_TOP_DB - SCOPE_BOTTOM_DB)) * h;
            const bw = w / TRACE_LEN;

            // The buckets, oldest first: `head` is where the next one lands,
            // so it is also the oldest one still held.
            const accent = cssVar('--accent', '#4aa8ff');
            const bad = cssVar('--bad', '#f2646a');
            for (let i = 0; i < TRACE_LEN; i++) {
                const k = (trace.head + i) % TRACE_LEN;
                const top = y(trace.db[k]);
                const x = i * bw;
                const bar = Math.max(1, bw);
                // The bar is what was heard; the red part of it is the share
                // of that ten milliseconds the gate was shut for. A bucket
                // half cut is drawn half red, so "it went red" and "it was
                // removed" cannot come apart.
                c.fillStyle = accent;
                c.globalAlpha = 0.5;
                c.fillRect(x, top, bar, h - top);
                const share = trace.cut[k] / 255;
                if (share > 0) {
                    c.fillStyle = bad;
                    c.globalAlpha = 0.95;
                    c.fillRect(x, top, bar, (h - top) * share);
                }
            }
            c.globalAlpha = 1;

            // The line the threshold draws, over the top of the bars it is
            // judging — the one thing on here that is a setting rather than a
            // measurement, so it is drawn as one.
            const ty = y(thresholdDb);
            c.strokeStyle = cssVar('--text', '#e6ecf5');
            c.lineWidth = Math.max(1, dpr);
            c.setLineDash([4 * dpr, 3 * dpr]);
            c.beginPath();
            c.moveTo(0, ty);
            c.lineTo(w, ty);
            c.stroke();
            c.setLineDash([]);
        };
        draw();
        const t = setInterval(draw, 100);
        return () => clearInterval(t);
    }, [player, thresholdDb]);

    return (
        <div className="nb-scope">
            <canvas ref={ref} style={{ height: SCOPE_H }} />
            <span className="nb-scope__label">
                peak over reference · {(TRACE_LEN * TRACE_MS) / 1000} s
            </span>
        </div>
    );
}

// `minimal` keeps every switch — blanker, client NR, and the server insert
// with its filter chips — and drops the sliders and the notes. Which stages
// are working is what you change while listening; how hard they work is set
// once against a band and left.
// How the status line names each model (lib/hamnoise/denoiser.js MODEL_IDS).
const HN_MODEL_LABEL = {
    voice: 'voice', 'voice-light': 'light voice', cw: 'CW', 'cw-light': 'light CW',
};

// HamNoise (lib/hamnoise/): a neural denoiser trained on HF noise, run in a
// worker in this browser. Its controls are the model, the mix and the makeup
// gain; what it says back is what it is doing and what that costs, because a
// fifth of a core is worth knowing about and a phone may not have it to spare.
function HamNoiseControls({ nr, setNr }) {
    const hn = getHamNoise();
    const [, bump] = useState(0);
    useEffect(() => hn.on('change', () => bump((n) => n + 1)), [hn]);

    const which = HN_MODEL_LABEL[hn.model] || 'voice';
    let status;
    if (hn.status === 'loading') status = `Loading the ${which} model…`;
    else if (hn.status === 'ready') {
        status = `${which[0].toUpperCase()}${which.slice(1)} model`
            + (hn.paused ? ' · idle on silence' : ` · ${Math.round(hn.load * 100)}% CPU`)
            + ` · ${Math.round(hn.latencyMs)} ms`;
    } else if (hn.status === 'error') status = null;
    else status = 'Starts with the audio';

    return (
        <>
            {/* A select, not chips: five choices, and the light pair need
                their word. */}
            <Field label="Model" inline>
                <select
                    className="select"
                    value={HN_MODEL_LABEL[nr.hnModel] ? nr.hnModel : 'auto'}
                    onChange={(e) => setNr({ hnModel: e.target.value })}
                    aria-label="HamNoise model"
                >
                    <option value="auto" title="The full CW model in CW, the full voice model otherwise">Auto</option>
                    <option value="voice" title="The full voice model — the best on SSB, about a sixth of a core">Voice</option>
                    <option value="voice-light" title="The light voice model — next to no CPU, but it takes some of the speech down with the noise">Voice (light)</option>
                    <option value="cw" title="The full CW model — the lowest floor, about an eighth of a core">CW</option>
                    <option value="cw-light" title="The light CW model — next to no CPU">CW (light)</option>
                </select>
            </Field>
            <Field label="Strength" hint={`${nr.hnStrength ?? 100}%`}>
                <Slider
                    value={nr.hnStrength ?? 100}
                    {...NR_RANGES.strength}
                    onChange={(v) => setNr({ hnStrength: v })}
                />
            </Field>
            <Field
                label="Makeup gain"
                hint={`${nr.makeupDb >= 0 ? '+' : ''}${nr.makeupDb} dB`}
            >
                <Slider
                    value={nr.makeupDb}
                    {...NR_RANGES.makeupDb}
                    onChange={(v) => setNr({ makeupDb: v })}
                />
            </Field>
            {hn.status === 'error' && (
                <div className="note note--warn note--tight">
                    HamNoise stopped: {hn.error}. The audio is going through untouched.
                </div>
            )}
            {status && <div className="note note--tight">{status}</div>}
            {hn.fellBack && (
                <div className="note note--warn note--tight">
                    This device could not keep up with the full model, so Auto switched to the
                    light one. Choose a model by name to override.
                </div>
            )}
            {hn.status === 'ready' && hn.load > LOAD_WARN && (
                <div className="note note--warn note--tight">
                    This device is only just keeping up with the {which} model. If the audio
                    skips, choose a light model, which costs next to nothing.
                </div>
            )}
            <div className="note note--tight">
                A neural network trained on HF noise, run in this browser. Nothing leaves it.
                Strength mixes the original back in.
            </div>
        </>
    );
}

export default function NoisePanel({ minimal }) {
    const { noise, dsp, player, tuning, actions } = useRadio();
    const { nb, nr } = noise;
    const othr = noise.othr || {};
    const setOthr = (patch) => actions.setNoise({ othr: patch });
    const setNb = (patch) => actions.setNoise({ nb: patch });
    const setNr = (patch) => actions.setNoise({ nr: patch });

    // The blanker's running total, polled while it is on. This is the readout
    // the threshold is set against — steady counting on a crackling band is
    // the blanker working, a count racing during clean speech means the
    // threshold is low and it is eating syllables. It restarts from zero when
    // the blanker is toggled, because the DSP is rebuilt then.
    // The radar canceller's state, polled while it is on: null until its
    // module has loaded, then what it has found, if anything.
    const [othrStatus, setOthrStatus] = useState(null);
    useEffect(() => {
        if (!othr.enabled) { setOthrStatus(null); return undefined; }
        const tick = () => setOthrStatus(player.othrStatus());
        tick();
        const t = setInterval(tick, 500);
        return () => clearInterval(t);
    }, [othr.enabled, player]);
    const othrFound = describeOthr(othrStatus);

    const [nbStats, setNbStats] = useState({ n: 0, cut: 0 });
    useEffect(() => {
        if (!nb.enabled) { setNbStats({ n: 0, cut: 0 }); return undefined; }
        const t = setInterval(
            () => setNbStats({ n: player.nbPulses(), cut: player.nbCut() }),
            500,
        );
        return () => clearInterval(t);
    }, [nb.enabled, player]);

    // Hidden only when the server has *answered* that there is nothing —
    // while the answer is pending (or the receiver is not running) DspControl
    // says which, and vanishing-then-appearing would read as a glitch.
    const serverAbsent = Array.isArray(dsp.schemas) && dsp.schemas.length === 0;

    // The radar canceller's box. The hint is the finding — a rate while a
    // radar is locked, "listening" while there is none — because the switch
    // being on changes nothing you can hear until there is one.
    const iq = isIQ(tuning.mode);
    const othrStage = (
        <div className="noise-stage">
            <Field
                label="OTH radar"
                hint={!othr.enabled ? 'off'
                    : othrFound ? `${othrFound.rate} Hz · −${othrStatus.reductionDb.toFixed(0)} dB`
                    : othrStatus && !othrStatus.supported ? 'not at this rate'
                    : 'listening'}
                inline
            >
                <Switch
                    checked={!!othr.enabled}
                    onChange={(on) => setOthr({ enabled: on })}
                    title="Cancel over-the-horizon radar — the 25, 40 or 50 Hz buzz across 10-20 kHz of a band"
                />
            </Field>
            {!minimal && othr.enabled && (
                <>
                    <Field label="Quality" inline>
                        <select
                            className="select"
                            value={othr.quality === 'fast' ? 'fast' : 'best'}
                            onChange={(e) => setOthr({ quality: e.target.value })}
                            aria-label="OTH radar canceller quality"
                        >
                            <option value="best" title="Two passes: the most radar out, about half a second of delay">Best (0.54 s delay)</option>
                            <option value="fast" title="One pass: a few tenths of a dB less, half the delay">Fast (0.28 s delay)</option>
                        </select>
                    </Field>
                    <Field label="Restore level" hint={othrStatus && othrStatus.makeupDb >= 0.5 ? `+${othrStatus.makeupDb.toFixed(0)} dB` : ''} inline>
                        <Switch
                            checked={othr.makeup !== false}
                            onChange={(on) => setOthr({ makeup: on })}
                            title="The receiver's AGC turned everything down for the radar; with it gone, bring the level back up"
                        />
                    </Field>
                    {/* By hand, on top of that or instead of it: the same
                        plain gain, over the same range, as NR's. */}
                    <Field
                        label="Makeup gain"
                        hint={`${(othr.makeupDb || 0) >= 0 ? '+' : ''}${othr.makeupDb || 0} dB`}
                    >
                        <Slider
                            value={othr.makeupDb || 0}
                            {...NR_RANGES.makeupDb}
                            onChange={(v) => setOthr({ makeupDb: v })}
                        />
                    </Field>
                    {othrStatus && !othrStatus.supported ? (
                        <div className="note note--warn note--tight">
                            The canceller works on 8–24 kHz audio, and this mode's is {Math.round(player.sampleRate / 1000)} kHz.
                            The audio is going through untouched.
                        </div>
                    ) : (
                        <div className="note note--tight">
                            {othrFound
                                ? othrFound.lines.map((l) => <div key={l}>{l}</div>)
                                : 'No radar in the passband. Nothing is changed until one is found; the audio is only delayed.'}
                        </div>
                    )}
                </>
            )}
        </div>
    );

    // Every other stage on this panel is wired out of the graph in IQ — see
    // AudioPlayer.setIQ. The blanker and NR are signal-dependent gain, and
    // applying it to I and Q independently stops the pair describing the same
    // complex signal. The controls are shown rather than hidden, and inert
    // rather than lying: the settings are still there and come back untouched
    // on the way out, which is worth saying where they are.
    if (iq) {
        return (
            <Empty>
                Not available in IQ mode — noise reduction, the radar canceller
                and the blanker are bypassed, so the quadrature pair reaches the
                recorder and the bridge exactly as the receiver sent it. Your
                settings are kept. The IQ Demodulator panel has a radar
                canceller of its own, for what it plays.
            </Empty>
        );
    }

    return (
        <div className="stack">
            <div className="section-label"><span>In this client</span></div>

            {/* A box each, because they are two independent machines that
                happen to live in one panel: either can be on without the
                other, they do different things to the audio, and read as one
                list of switches and sliders they were a wall somebody had to
                work out the grouping of. The border is the grouping. */}
            <div className="noise-stage">
            {/* Pulses caught and the share of the audio being removed —
                "412 · 1.3%". The level change that used to sit beside them is
                gone: it was there to settle whether the stage was doing
                anything at all, back when that was in doubt, and two numbers
                answering the same question is one number too many on a row
                shared with a label and a switch. */}
            <Field
                label="Noise blanker"
                hint={nb.enabled ? `${nbStats.n} · ${(nbStats.cut * 100).toFixed(1)}%` : 'off'}
                inline
            >
                <Switch
                    checked={nb.enabled}
                    onChange={(on) => setNb({ enabled: on })}
                    title="Cut impulse noise — ignition, power-line arcing, fences"
                />
            </Field>
            {!minimal && nb.enabled && (
                <>
                    <Field label="Threshold" hint={`${nb.thresholdDb} dB`}>
                        <Slider
                            value={nb.thresholdDb}
                            min={NB_THRESHOLD_MIN}
                            max={NB_THRESHOLD_MAX}
                            step={NB_THRESHOLD_STEP}
                            onChange={(v) => setNb({ thresholdDb: v })}
                        />
                    </Field>
                    {/* The shortest blank. Runs of samples over the
                        threshold extend it themselves, so this is a floor
                        rather than the length of every cut. */}
                    <Field label="Width" hint={`${nb.widthMs} ms`}>
                        <Slider
                            value={nb.widthMs}
                            min={NB_WIDTH_MIN}
                            max={NB_WIDTH_MAX}
                            step={NB_WIDTH_STEP}
                            onChange={(v) => setNb({ widthMs: v })}
                        />
                    </Field>
                    <NbScope thresholdDb={nb.thresholdDb} />
                </>
            )}
            </div>

            {othrStage}

            <div className="noise-stage">
            <Field label="NR" hint={nr.enabled ? 'on' : 'off'} inline>
                <Switch
                    checked={nr.enabled}
                    onChange={(on) => setNr({ enabled: on })}
                    title="Reduce steady band noise under the audio"
                />
            </Field>
            {/* The engine picker stays in the minimal view, as the server
                section's filter chips do: which engine is a real mid-session
                change, its sliders are not. */}
            {nr.enabled && (
                <Segmented
                    size="sm"
                    value={['lsa', 'nr2'].includes(nr.type) ? nr.type : 'hn'}
                    onChange={(v) => setNr({ type: v })}
                    options={[
                        {
                            value: 'hn',
                            label: 'HamNoise',
                            title: 'HamNoise — a neural denoiser trained on HF noise, run in this browser',
                        },
                        {
                            value: 'lsa',
                            label: 'LSA',
                            title: 'MMSE-LSA over tracked minima — no learning phase, best on voice',
                        },
                        {
                            // Labelled NR, stored as 'nr2'. The label is what an
                            // operator reads and there is no NR1 to tell it from;
                            // the value is what saved settings already say, and
                            // renaming that would silently move everybody to the
                            // default engine.
                            value: 'nr2',
                            label: 'NR',
                            title: 'Classic spectral subtraction, long window — v1\u2019s engine, suits narrowband',
                        },
                    ]}
                />
            )}
            {!minimal && nr.enabled && nr.type === 'hn' && <HamNoiseControls nr={nr} setNr={setNr} />}

            {!minimal && nr.enabled && nr.type !== 'hn' && (
                <>
                    <Field label="Strength" hint={`${nr.strength}%`}>
                        <Slider
                            value={nr.strength}
                            {...NR_RANGES.strength}
                            onChange={(v) => setNr({ strength: v })}
                        />
                    </Field>
                    {/* NR2's own knobs; the LSA engine has no equivalents on
                        purpose — its estimator constants interact, and every
                        published implementation ships them fixed. */}
                    {nr.type === 'nr2' && (
                        <>
                            <Field label="Spectral floor" hint={`${nr.floor}%`}>
                                <Slider
                                    value={nr.floor}
                                    {...NR_RANGES.floor}
                                    onChange={(v) => setNr({ floor: v })}
                                />
                            </Field>
                            <Field label="Adaptation" hint={`${Number(nr.adaptRate).toFixed(1)}%`}>
                                <Slider
                                    value={nr.adaptRate}
                                    {...NR_RANGES.adaptRate}
                                    onChange={(v) => setNr({ adaptRate: v })}
                                />
                            </Field>
                        </>
                    )}
                    <Field
                        label="Makeup gain"
                        hint={`${nr.makeupDb >= 0 ? '+' : ''}${nr.makeupDb} dB`}
                    >
                        <Slider
                            value={nr.makeupDb}
                            {...NR_RANGES.makeupDb}
                            onChange={(v) => setNr({ makeupDb: v })}
                        />
                    </Field>
                    <div className="note note--tight">
                        {nr.type === 'nr2'
                            ? 'Learns the noise floor for half a second, then subtracts it — '
                              + 'the profile re-learns on every retune. Raise the floor if the '
                              + 'residue turns watery.'
                            : 'Tracks the noise floor continuously — nothing to learn and '
                              + 'nothing to reset. Strength sets how deep the cut goes. A '
                              + 'steady, unmodulated carrier reads as noise and fades too.'}
                    </div>
                </>
            )}

            </div>

            {!serverAbsent && (
                <>
                    <div className="section-label"><span>On the receiver</span></div>
                    <div className="noise-stage">
                        <DspControl minimal={minimal} />
                    </div>
                </>
            )}
        </div>
    );
}
