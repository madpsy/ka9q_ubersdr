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
import { Button, Empty, Field, Segmented, Slider, Switch } from '../components/ui.jsx';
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
import {
    RM_REGISTER_URL, getRmNoise, rmCredentials, rmFamilyOfModel, rmModeSupported,
    saveRmCredentials,
} from '../lib/rmnoise.js';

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
// rmnoise.com: the account, the model, and whether it is actually connected.
//
// This is the only noise reducer here that can fail for reasons which have
// nothing to do with radio — a password, somebody else's uptime, a network
// path — so unlike the local engines it has to be able to say so. The bridge
// (lib/rmnoise.js) owns the connection and outlives this component; a
// collapsed panel must not drop a session that took a login to make.
//
// The password is kept in this browser's storage, in the same place v1 keeps
// it, so moving between the two interfaces does not mean typing it again. That
// is a real convenience and a real exposure, and the note under the fields
// says so rather than leaving somebody to assume otherwise.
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

function RmNoiseControls() {
    const { tuning } = useRadio();
    const rm = getRmNoise();
    const saved = rmCredentials();
    const [, bump] = useState(0);
    const [username, setUsername] = useState(saved.username);
    // Deliberately empty even when one is stored. A stored password painted
    // into the field is a password on screen for no reason: nothing here needs
    // to read it, the browser offers to fill over it — which on iOS arrives as
    // a generated string and reads as the saved one having been corrupted —
    // and leaving the box blank means "keep the one that already works".
    const [password, setPassword] = useState('');

    useEffect(() => rm.on('change', () => bump((n) => n + 1)), [rm]);

    // The connection *state* arrives as events; the two numbers do not. Latency
    // is written for every frame that comes back — twenty a second — and the
    // buffered figure changes on every audio callback, so neither can raise an
    // event without turning this panel into a render loop. They are polled at
    // reading speed instead, which is what the blanker's readouts do and for
    // the same reason. Without this the numbers were live but never redrawn:
    // whatever they happened to be at the last connection event, frozen.
    useEffect(() => {
        if (!rm.ready) return undefined;
        const t = setInterval(() => bump((n) => n + 1), 500);
        return () => clearInterval(t);
    }, [rm, rm.ready]);

    // Connecting when the engine is selected is RadioContext's job — see the
    // note there. What this button does is the explicit version, with whatever
    // has just been typed into the fields.

    const status = rm.ready ? 'connected'
        : rm.connecting ? 'connecting…'
            : rm.error ? 'failed'
                : 'not connected';

    // Saved *after* it works, never before. A password that has not been
    // accepted is not a setting: storing it would put a wrong one into the
    // credentials that follow the operator to every other receiver, and would
    // arm the automatic connect above with something already known to fail.
    const connect = async () => {
        // Blank means the stored one, which is the only one that has ever been
        // accepted; typing replaces it.
        const pass = password || saved.password;
        try {
            await rm.connect({ username, password: pass, mode: tuning.mode });
            saveRmCredentials({ username, password: pass });
        } catch (e) { /* the bridge keeps the message; the panel reads it */ }
    };

    return (
        <>
            {/* Round trip, then how much denoised audio is in hand — the
                reserve standing between the network and a gap. Not the jitter
                buffer, which process() empties on every call and so reads zero
                whatever is happening. */}
            <Field
                label="Status"
                hint={rm.ready ? `${Math.round(rm.latencyMs)} ms · ${rm.bufferMs} ms buffered` : undefined}
                inline
            >
                <span className={`badge badge--${rm.ready ? 'open' : rm.connecting ? 'idle' : rm.error ? 'closed' : 'idle'}`}>
                    {status.toUpperCase()}
                </span>
            </Field>

            {rm.error && (
                <div className="note note--warn note--tight">
                    {rm.authFailed
                        ? `${rm.error} Check the username and password below and press Connect — nothing is tried again on its own.`
                        : rm.error}
                </div>
            )}

            {/* What it last did, in its own words — which model it chose and
                why it changed. A service that picks a model on the operator's
                behalf has to be able to say which one it picked; without this
                the only way to tell a wrong choice from a choice that never
                happened was to ask somebody to describe the dropdown. */}
            {rm.lines.length > 0 && (
                <div className="param-help">{rm.lines[rm.lines.length - 1].message}</div>
            )}

            {rm.ready && rm.availableFilters.length > 0 && (
                <Field label="Model">
                    <select
                        className="select"
                        value={rm.filterNumber}
                        onChange={(e) => rm.setFilter(e.target.value)}
                    >
                        {rm.availableFilters.map((f) => {
                            const family = rmFamilyOfModel(f.filterDesc);
                            return (
                                <option key={f.filterNumber} value={f.filterNumber}>
                                    {f.filterDesc || `Filter ${f.filterNumber}`}
                                    {family ? ` · ${family.toUpperCase()}` : ''}
                                </option>
                            );
                        })}
                    </select>
                </Field>
            )}

            {!rm.ready && (
                <>
                    {/* AutoFill is switched off on both, and the fields are
                        not named as a login. They are an account with
                        rmnoise.com, not with this receiver, and a browser
                        offering the keychain's entry for *this* origin fills
                        them with something that has nothing to do with the
                        service — on iOS that arrives as a generated password
                        and reads as the stored one having been corrupted. What
                        was typed here is remembered by this panel anyway, and
                        only once it has been accepted. */}
                    <Field label="Username">
                        <input
                            className="input"
                            name="rmnoise-account"
                            value={username}
                            autoComplete="off"
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                            onChange={(e) => setUsername(e.target.value)}
                        />
                    </Field>
                    <Field label="Password">
                        <input
                            className="input"
                            name="rmnoise-secret"
                            type="password"
                            placeholder={saved.password ? 'stored — leave blank to keep' : ''}
                            value={password}
                            autoComplete="off"
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                            onChange={(e) => setPassword(e.target.value)}
                        />
                    </Field>
                    <div className="note note--tight">
                        An <a href={RM_REGISTER_URL} target="_blank" rel="noopener noreferrer">rmnoise.com account</a> is
                        needed. The audio goes to their servers and comes back denoised, and the
                        password is kept in this browser — shared with the classic interface, so it
                        is only typed once.
                    </div>
                </>
            )}

            <div className="chip-row chip-row--wrap">
                {rm.ready || rm.connecting ? (
                    <Button size="sm" variant="ghost" onClick={() => rm.disconnect({ manual: true })}>
                        Disconnect
                    </Button>
                ) : (
                    <Button
                        size="sm"
                        variant="primary"
                        disabled={!username || !(password || saved.password)}
                        onClick={connect}
                    >
                        Connect
                    </Button>
                )}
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
    // The engine picker paints the RM Noise chip from the bridge's state, so it
    // has to hear about that state changing. Only the controls below subscribed
    // before, which is why the chip stayed red after a successful login: the
    // login was accepted, the credentials were stored, and nothing asked this
    // component to look again.
    const rm = getRmNoise();
    const [, bumpRm] = useState(0);
    useEffect(() => rm.on('change', () => bumpRm((n) => n + 1)), [rm]);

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

    // Chosen, not connected, and waiting on the operator: either there is
    // nothing stored to connect with, or what is stored was refused. The stage
    // is selected, the toolbar says NR, and the audio is going through
    // untouched until somebody signs in.
    //
    // Both halves are needed, and the second is the one that caught this out: a
    // login stored from an earlier session is still a login, so "is there a
    // password?" answered yes while rmnoise.com was refusing it. A refusal is
    // exactly the case worth shouting about — nothing retries it on its own.
    const rmCreds = rmCredentials();
    const rmNeedsLogin = nr.type === 'rmn' && !rm.ready
        && (rm.authFailed || !(rmCreds.username && rmCreds.password));

    // Hidden only when the server has *answered* that there is nothing —
    // while the answer is pending (or the receiver is not running) DspControl
    // says which, and vanishing-then-appearing would read as a glitch.
    const serverAbsent = Array.isArray(dsp.schemas) && dsp.schemas.length === 0;

    // The radar canceller's box. In its own variable because it is the one
    // stage on this panel that also runs in IQ, where the rest is bypassed:
    // there it works on the quadrature pair, ahead of the IQ demodulator (see
    // IQDemod.setOthr), and sees the whole width of every radar in the band.
    //
    // The hint is the finding — a rate while a radar is locked, "listening"
    // while there is none — because the switch being on changes nothing you
    // can hear until there is one.
    const iq = isIQ(tuning.mode);
    const othrStage = (
        <div className="noise-stage">
            <Field
                label="OTH radar"
                hint={!othr.enabled ? 'off'
                    : othrFound ? (othrFound.count > 1 ? `${othrFound.count} radars` : `${othrFound.rate} Hz`)
                        + (iq ? '' : ` · −${othrStatus.reductionDb.toFixed(0)} dB`)
                    : othrStatus && !othrStatus.supported ? 'not at this rate'
                    : iq && !othrStatus ? 'waiting for the demodulator'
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
                            <option value="best" title="Two passes: the most radar out, about half a second of delay">Best ({iq ? '0.61' : '0.54'} s delay)</option>
                            <option value="fast" title="One pass: a few tenths of a dB less, half the delay">Fast ({iq ? '0.34' : '0.28'} s delay)</option>
                        </select>
                    </Field>
                    {/* Not in IQ: the level drop this undoes is an AGC's, and
                        the pair has not met one yet. */}
                    {!iq && (
                        <Field label="Restore level" hint={othrStatus && othrStatus.makeupDb >= 0.5 ? `+${othrStatus.makeupDb.toFixed(0)} dB` : ''} inline>
                            <Switch
                                checked={othr.makeup !== false}
                                onChange={(on) => setOthr({ makeup: on })}
                                title="The receiver's AGC turned everything down for the radar; with it gone, bring the level back up"
                            />
                        </Field>
                    )}
                    {/* By hand, on top of that or instead of it: the same
                        plain gain, over the same range, as NR's. */}
                    {!iq && (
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
                    )}
                    {othrStatus && !othrStatus.supported ? (
                        <div className="note note--warn note--tight">
                            The canceller works on 8–24 kHz audio, and this mode's is {Math.round(player.sampleRate / 1000)} kHz.
                            The audio is going through untouched.
                        </div>
                    ) : (
                        <div className="note note--tight">
                            {othrFound
                                ? othrFound.lines.map((l) => <div key={l}>{l}</div>)
                                : iq
                                    ? 'In IQ this runs on the quadrature pair, ahead of the IQ demodulator, and finds every radar in the band. Only what the demodulator plays is changed: recordings and the bridge get the stream as sent.'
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
            <div className="stack">
                <Empty>
                    Noise reduction and the blanker are not available in IQ
                    mode — they are bypassed, so the quadrature pair reaches
                    the recorder and the bridge exactly as the receiver sent
                    it. Your settings are kept.
                </Empty>
                {othrStage}
            </div>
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
                    value={['lsa', 'nr2', 'rmn'].includes(nr.type) ? nr.type : 'hn'}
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
                        {
                            value: 'rmn',
                            label: 'RMN',
                            // Red, in the top bar's Stop colour, when it is the
                            // engine *chosen* and there is no login to run it
                            // with. That is the state worth shouting about: the
                            // stage is selected, the toolbar says NR, and the
                            // audio is going through untouched until somebody
                            // signs in. Unchosen it stays an ordinary option —
                            // colouring a choice nobody has made yet would be
                            // an alarm about a situation that does not exist.
                            className: rmNeedsLogin ? 'segmented__item--alert' : undefined,
                            title: rmCredentials().username
                                ? 'rmnoise.com — an AI denoiser over the network'
                                : 'rmnoise.com — an AI denoiser over the network. Needs an account: choose this to enter it',
                        },
                    ]}
                />
            )}
            {/* Outside the `enabled` test on purpose: this is what explains an
                engine that has just switched *itself* off, so it has to be
                visible at exactly the moment its controls are not. */}
            {!minimal && nr.type === 'rmn' && !rmModeSupported(tuning.mode) && (
                <div className="note note--warn note--tight">
                    RM Noise only works on SSB and CW — the model is trained on voice
                    bandwidth, and on {String(tuning.mode).toUpperCase()} what comes back is
                    not worth hearing. Switch back to USB, LSB or CW to use it again.
                </div>
            )}

            {/* Nothing of this in the cut-down view, which is switches and
                pickers only — the same rule the other two engines follow, where
                minimal drops their sliders and notes. The connection itself is
                RadioContext's, so a cut-down panel still starts it; what is
                dropped here is the reading of it, not the working of it. */}
            {!minimal && nr.enabled && nr.type === 'rmn' && <RmNoiseControls />}

            {!minimal && nr.enabled && nr.type === 'hn' && <HamNoiseControls nr={nr} setNr={setNr} />}

            {!minimal && nr.enabled && nr.type !== 'rmn' && nr.type !== 'hn' && (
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
