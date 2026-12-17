import React, { useCallback, useEffect, useMemo, useRef, useState } from '../react.js';
import { useMeters, useRadio } from '../radio/RadioContext.jsx';
import { useMultiVfoRouting } from '../radio/useSubReceivers.js';
import { Button, Field, Icon, Readout, Segmented, Slider } from '../components/ui.jsx';
import LosslessWarning from '../components/LosslessWarning.jsx';
import {
    isIQ, marginFromSlider, MARGIN_DEFAULT_DB, MARGIN_LOSSLESS, MARGIN_MIN_DB, MARGIN_STEP_DB,
    PACKET_MS_EFFICIENCY, PACKET_MS_LATENCY, serverOffersPacketMs, sliderFromMargin,
} from '../radio/constants.js';
import { sinkLabel, sinkSupport } from '../lib/audioSinks.js';
import useOutputDevices from '../lib/useOutputDevices.js';

const CHANNELS = [
    { value: 'both', label: 'Both' },
    { value: 'left', label: 'Left' },
    { value: 'right', label: 'Right' },
];

// The same routing, named for what the sides actually carry in IQ.
const IQ_CHANNELS = [
    { value: 'both', label: 'I+Q', title: 'Both halves of the quadrature pair' },
    { value: 'left', label: 'I', title: 'In-phase only — silences Q' },
    { value: 'right', label: 'Q', title: 'Quadrature only — silences I' },
];

// Reduced-depth IQ. The request is a margin in dB -- how far under the band's
// own noise floor the quantisation floor is held -- rather than a bit depth,
// because a depth means something different on every band: ten bits leaves 50 dB
// of headroom on a dead band and 9 dB on medium wave.
//
// The range lives in constants.js, mirroring the server's clamp so the control
// cannot ask for something that will be silently adjusted. The top of the scale
// is lossless, and is where the slider sits outside IQ, where that is what the
// stream is; IQ brings it down to the stored margin. RadioContext's mode effect
// owns that, not this component -- the mode changes from six places, and a
// collapsed panel is unmounted.
// The margin control, shown when the stream is lossless. It only bites on
// IQ -- a demodulated channel is already an order of magnitude cheaper, and the
// server ignores the request there -- so it says so rather than appearing to do
// nothing.
//
// Exported for the Receiver panel, which shows the same control in IQ: there
// it sits beside the fixed filter width, the other number IQ decides for you.
/**
 * `forIQ` for a place that is only ever about IQ — the playground's IQ
 * stream block — where the setting is live whatever mode the receiver is in
 * just now: the graph puts it in IQ when it starts, and the quality chosen
 * beforehand is the one it starts with.
 */
export function MarginPicker({ forIQ = false } = {}) {
    const { audio, actions, tuning } = useRadio();
    const iq = forIQ || isIQ(tuning.mode);
    // Dragging shows locally and commits on release, so a drag across the track
    // sends one message rather than one per pixel. The debounce is there for the
    // keyboard: arrow keys move the slider without ever raising a pointer-up, so
    // a commit that only hung off release would never fire for them.
    const [dragging, setDragging] = useState(null);
    const timer = useRef(null);
    const value = dragging ?? sliderFromMargin(audio.minMargin);
    const lossless = value >= MARGIN_LOSSLESS;
    // Past the measured transparent setting the stream is lossless in all but
    // name, and paying for bits that sit under the noise. Not at the top
    // itself: that is lossless on purpose, and says so.
    const generous = iq && !lossless && value > MARGIN_DEFAULT_DB;

    const commit = useCallback((v) => {
        clearTimeout(timer.current);
        timer.current = null;
        setDragging(null);
        actions.setAudioMargin(marginFromSlider(v));
    }, [actions]);

    const move = (v) => {
        setDragging(v);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => commit(v), 250);
    };

    useEffect(() => () => clearTimeout(timer.current), []);

    return (
        <>
            {/* Disabled rather than hidden outside IQ, like the format control
                above is in IQ: that the setting exists and is not available here
                is the information, and a control that vanished would read as the
                receiver not offering it at all. */}
            <Field label="Quality" inline hint={lossless ? 'Lossless' : `${value} dB`}>
                <Slider
                    value={value}
                    min={MARGIN_MIN_DB}
                    max={MARGIN_LOSSLESS}
                    step={MARGIN_STEP_DB}
                    disabled={!iq}
                    onChange={move}
                    onCommit={() => { if (dragging != null) commit(dragging); }}
                />
            </Field>
            {!iq && (
                <div className="note note--tight">
                    Only IQ carries enough bandwidth to be worth reducing, so this
                    applies to IQ modes. Demodulated audio is always sent whole.
                </div>
            )}
            {generous && (
                <div className="note note--tight note--warn">
                    Above {MARGIN_DEFAULT_DB} dB this is more or less lossless already:
                    the extra bits are noise, and they cost bandwidth.
                </div>
            )}
        </>
    );
}

const FORMATS = [
    { value: 'opus', label: 'Opus', title: 'Lossy — the default, and around 50 kbit/s in every mode' },
    { value: 'pcm-zstd', label: 'Lossless', title: 'The samples bit for bit — about 100 kbit/s on SSB, 45 on CW and 170 on AM. An empty channel costs more than a busy one' },
];

// Which audio format the stream is asked for, as the Python and Go clients
// offer. Opus unless the operator says otherwise, and saying otherwise goes
// through the same warning those clients show: the cost of the choice lands on
// whoever runs the receiver, not on the person making it, so it is put in front
// of them rather than left to be discovered.
//
// The dialog itself is in components/LosslessWarning.jsx, because the recorder
// raises the stream the same way and asks the same question before it does.
//
// Exported for the tests, like StreamFormat below: the warning is the one thing
// here nothing else can reach, because a dialog raised by a nested component
// lives in that component's own hook state.
export function FormatPicker() {
    const { audio, actions, tuning } = useRadio();
    const [confirming, setConfirming] = useState(false);
    // The standing preference, which is what this control is a picker for.
    // `audio.format` is what the socket is currently asking for, and the two
    // part company whenever something else is holding the stream at lossless.
    const saved = audio.formatPref || 'opus';
    // IQ is always lossless, so the control shows that and stops taking
    // input — but the preference is deliberately *not* written. It is the
    // operator's standing choice, and the server restores it by itself the
    // moment the mode is no longer IQ (websocket.go keeps the format the socket
    // connected with and only overrides it per packet). Writing it here would
    // save lossless over the top and leave them on it in every mode
    // afterwards, having never chosen it.
    const iq = isIQ(tuning.mode);
    // The other way the format is decided for them: the recorder set to WAV,
    // which is worth nothing off a lossy stream. Same treatment — shown as
    // lossless, inert, and the preference untouched underneath. See
    // RecorderFormatWatch.
    const held = !!audio.formatHold;
    const fixed = iq || held;
    const current = fixed ? 'pcm-zstd' : saved;

    const choose = (value) => {
        if (fixed || value === current) return;
        if (value === 'pcm-zstd') {
            setConfirming(true);
            return;
        }
        actions.setAudioFormat(value);
    };

    const accept = () => {
        setConfirming(false);
        actions.setAudioFormat('pcm-zstd');
    };

    return (
        <>
            <Field label="Format" inline>
                {/* Both options are shown in IQ, not just the forced one: which
                    of the two is unavailable is the information, and dropping
                    Opus would read as the receiver not offering it at all. */}
                <Segmented
                    options={fixed ? FORMATS.map((f) => ({ ...f, disabled: true })) : FORMATS}
                    value={current}
                    onChange={choose}
                    size="sm"
                />
            </Field>
            {current === 'pcm-zstd' && <MarginPicker />}
            <div className="note note--tight">
                {iq ? (
                    <>
                        IQ never uses Opus: it is lossy perceptual coding, and it
                        stops at 48 kHz where IQ runs to 384. Your usual choice
                        (<strong>{saved === 'pcm-zstd' ? 'lossless' : 'Opus'}</strong>)
                        comes back when you leave IQ.
                    </>
                ) : held ? (
                    <>
                        {/* Lower case, and not the panel's name: a
                            capitalised word in bare JSX prose is
                            indistinguishable from a component identifier to
                            test/unresolved.js, which reads Recorder as the
                            class lib/recorder.js exports. Same trap as the
                            wording in IQConfirm. */}
                        The recorder is set to WAV, which is only worth
                        recording off a lossless stream — an uncompressed file made
                        from an Opus decode is every byte of PCM and none of the
                        fidelity. Your usual choice
                        (<strong>{saved === 'pcm-zstd' ? 'lossless' : 'Opus'}</strong>)
                        comes back when the recorder goes back to Opus.
                    </>
                ) : (
                    <>
                        Opus is lossy; lossless sends the 16-bit samples exactly, at
                        roughly two to three times the bandwidth, depending on the mode
                        and what is on the frequency. Changing this reconnects the
                        audio stream.
                    </>
                )}
            </div>
            {confirming && (
                <LosslessWarning
                    onCancel={() => setConfirming(false)}
                    onAccept={accept}
                />
            )}
        </>
    );
}

const PACKETS = [
    { value: PACKET_MS_EFFICIENCY, label: 'Efficiency', title: '60 ms packets — a third as many for the receiver to send, for up to 40 ms more delay' },
    { value: PACKET_MS_LATENCY, label: 'Latency', title: '20 ms packets — the lowest delay, at three times as many packets' },
];

// How much audio each packet from the receiver carries. Efficiency is the
// default: sending packets is most of what each listener costs the receiver,
// and a third as many of them is worth the extra few tens of milliseconds to
// almost everyone. Latency is for whoever needs the shortest path from antenna
// to ear. Changing it does not interrupt the audio.
//
// Shown only when the server says it can do both; see serverOffersPacketMs.

function PacketPicker() {
    const { audio, actions, serverInfo } = useRadio();
    if (!serverOffersPacketMs(serverInfo)) return null;
    return (
        <>
            <Field label="Priority" inline>
                <Segmented
                    options={PACKETS}
                    value={audio.packetMs === PACKET_MS_LATENCY ? PACKET_MS_LATENCY : PACKET_MS_EFFICIENCY}
                    onChange={(v) => actions.setPacketMs(v)}
                    size="sm"
                />
            </Field>
            <div className="note note--tight">
                Efficiency sends audio in 60 ms packets, which is far lighter on
                the receiver; latency sends 20 ms packets, for up to 40 ms less delay.
            </div>
        </>
    );
}

// Which output side to listen on, as in v1's Left/Right checkboxes. This is
// output routing, not a stereo decode: in every mode but IQ the two channels
// are one mono stream duplicated, so picking a side only changes which ear it
// arrives in.
//
// IQ is the one mode where the sides are genuinely different signals — left is
// I and right is Q — so they are named for what they are. Choosing one is then
// a real choice with a real consequence (it silences the other half of the
// quadrature pair) rather than a seating preference, which is worth saying in
// the label rather than leaving to be discovered.
//
// While more than one VFO is being heard the sides are not this control's: each
// VFO, the main receiver included, is placed in the stereo field from the VFOs
// panel (radio/subReceivers.js). The choice made here is kept and comes back
// when the others stop, so the control stays but says where the setting went.
function ChannelPicker() {
    const { audio, actions, tuning } = useRadio();
    const iq = isIQ(tuning.mode);
    const routed = useMultiVfoRouting();
    if (routed && !iq) {
        return (
            <Field label="Channel" inline>
                <span className="note note--tight">Set per VFO in the VFOs panel</span>
            </Field>
        );
    }
    return (
        <Field label="Channel" inline>
            <Segmented
                options={iq ? IQ_CHANNELS : CHANNELS}
                value={audio.channel || 'both'}
                onChange={actions.setChannel}
                size="sm"
            />
        </Field>
    );
}

// Which device the audio comes out of — v1's "Output Device" selector.
//
// Reading the list and revealing the names are two different things: browsers
// treat device labels as fingerprinting surface and only hand them over once
// microphone permission is granted. So the list is read on mount, quietly, and
// the permission is asked for only when the operator presses Refresh — a panel
// that can sit open all session should not throw a mic prompt at you for being
// opened, which is what v1's settings modal effectively does.
function OutputDevicePicker() {
    const { audio, actions } = useRadio();
    const support = useMemo(sinkSupport, []);
    // The list, its refresh and the microphone question are shared with the IQ
    // demod panel's per-demodulator outputs — see lib/useOutputDevices.js.
    const {
        devices, hidden, perm, error, setError, busy, setBusy, refresh, alive,
    } = useOutputDevices(support.supported);

    if (!support.supported) {
        return (
            <>
                <Field label="Output">
                    <select className="select" disabled value="">
                        <option value="">System Default</option>
                    </select>
                </Field>
                <div className="note note--tight">{support.reason}</div>
            </>
        );
    }

    const choose = async (id) => {
        setBusy(true);
        setError('');
        try {
            await actions.setAudioSink(id);
        } catch (err) {
            if (alive.current) setError(`Could not use that device: ${err.message || err.name}`);
        } finally {
            if (alive.current) setBusy(false);
        }
    };

    // A saved device that is not in the list — unplugged since, or its names
    // are still hidden — would otherwise make the select fall back to showing
    // "System Default" while the player is still pointed at it.
    const known = devices.some((d) => d.deviceId === audio.sinkId);

    return (
        <>
            <Field label="Output">
                <select
                    className="select"
                    value={audio.sinkId}
                    disabled={busy}
                    // Opening the list is a Refresh too, so the names can be
                    // unlocked from the dropdown itself.
                    onPointerDown={() => refresh(true)}
                    onChange={(e) => choose(e.target.value)}
                >
                    <option value="">System Default</option>
                    {devices
                        .filter((d) => d.deviceId && d.deviceId !== 'default')
                        .map((d) => (
                            <option key={d.deviceId} value={d.deviceId}>{sinkLabel(d)}</option>
                        ))}
                    {audio.sinkId && !known && (
                        <option value={audio.sinkId}>Saved device …{audio.sinkId.slice(-6)}</option>
                    )}
                </select>
            </Field>
            <div className="chip-row chip-row--wrap">
                <button
                    type="button"
                    className="chip chip--button"
                    title={hidden
                        ? 'Re-scan for devices, and ask for microphone permission to show their names'
                        : 'Re-scan for devices'}
                    onClick={() => refresh(true)}
                    disabled={busy}
                >
                    Refresh
                </button>
            </div>
            {error
                ? <div className="note note--tight note--warn">{error}</div>
                : hidden && (
                    <div className="note note--tight">
                        {perm === 'granted'
                            /* Permission is in hand and the browser still names
                               nothing: this machine has one output and the system
                               default is it. Repeating the advice to press Refresh
                               would send the operator round the same loop. */
                            ? 'This browser reports no output devices besides the system default.'
                            : 'The browser hides device names until microphone permission is granted — Refresh asks for it. Nothing is recorded.'}
                    </div>
                )}
        </>
    );
}

// `minimal` keeps the volume and the channel — how loud, and out of which ear —
// and drops the output device, the buffer and the stream format, which are set
// once a session and not while listening.
//
// It used to keep noise reduction and drop all three of those, because noise
// reduction was in this panel and was the only thing in it worth riding. That
// is now its own panel (NoisePanel), so the cut-down view here is the two
// controls somebody actually reaches for mid-session.
//
// Squelch used to live here and is now in the Signal panel, beside the SNR
// meter it is a threshold on: the number you set it against is drawn there, and
// having the two in different panels meant watching one while dragging the
// other. See SquelchControl there.
// What the stream actually is, as opposed to what was asked for.
//
// Two rates, because they are two different facts and can disagree. The stream
// rate is what the server is sending; the context rate is what the browser
// agreed to play at. _createContext asks for the former and silently falls back
// to the device default if it is refused — at which point everything is being
// resampled, which matters most in exactly the mode where it is most likely
// (IQ asks for 12 kHz, an unusual rate to be granted). So the second is shown
// only when it differs, where it is the answer to a real question.
export function StreamFormat() {
    const m = useMeters(4);
    const rate = m.streamRate;
    const ch = m.channels;
    if (!rate && !ch) return null;

    const resampled = rate && m.contextRate && m.contextRate !== rate;
    return (
        <>
            <div className="readout-grid">
                <Readout
                    label="Sample rate"
                    value={rate ? (rate / 1000).toFixed(rate % 1000 ? 1 : 0) : '—'}
                    unit="kHz"
                />
                <Readout
                    label="Channels"
                    value={ch || '—'}
                    unit={ch === 2 ? 'stereo' : ch === 1 ? 'mono' : ''}
                />
            </div>
            {resampled && (
                <div className="note note--tight">
                    Playing at {(m.contextRate / 1000).toFixed(1)} kHz — this browser
                    refused the stream&rsquo;s own rate, so the audio is being resampled.
                </div>
            )}
        </>
    );
}

export default function AudioPanel({ minimal }) {
    const { audio, actions } = useRadio();
    const silenced = audio.ducked || audio.txSilenced;

    return (
        <div className="stack">
            {/* `ducked` is not `muted`, and the difference is the whole
                point of it: something else — a transmitting rig, an
                extension speaking — has silenced the audio for a moment
                without touching the setting the button shows. Saying so
                here is what stops "the audio stopped and the volume
                control looks fine" from reading as a broken receiver. */}
            <div className={`volume-row${silenced ? ' is-ducked' : ''}`}>
                <Button
                    variant="ghost"
                    icon={audio.muted || silenced ? <Icon.Mute /> : <Icon.Volume />}
                    title={silenced
                        ? 'Silenced while the radio is transmitting — your mute is unchanged'
                        : (audio.muted ? 'Unmute' : 'Mute')}
                    active={audio.muted}
                    onClick={actions.toggleMute}
                />
                {/* Disabled, not hidden — see the top bar. */}
                <Slider
                    value={Math.round(audio.volume * 100)}
                    min={0}
                    max={100}
                    disabled={audio.muted}
                    onChange={(v) => actions.setVolume(v / 100)}
                />
                <span className={`volume-row__value${audio.muted || silenced ? ' is-muted' : ''}`}>
                    {Math.round(audio.volume * 100)}
                </span>
            </div>
            {silenced && !audio.muted && (
                <div className="note note--tight">
                    Silenced while the radio transmits. Your mute and volume are untouched.
                </div>
            )}

            <ChannelPicker />

            {!minimal && (
                <>
                    <StreamFormat />

                    <OutputDevicePicker />

                    <Field label="Buffer" hint={`${Math.round(audio.bufferSec * 1000)} ms`}>
                        <Slider
                            value={Math.round(audio.bufferSec * 1000)}
                            min={60}
                            max={800}
                            step={20}
                            onChange={(ms) => actions.setBufferSec(ms / 1000)}
                        />
                    </Field>
                    <div className="note note--tight">
                        The most delay allowed before audio is dropped to catch up.
                        A larger buffer rides out network jitter at the cost of latency.
                    </div>

                    <PacketPicker />

                    <FormatPicker />
                </>
            )}
        </div>
    );
}
