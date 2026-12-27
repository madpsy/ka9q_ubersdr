// Opus decode + Web Audio playback.
//
// Packets arrive at roughly one per 20 ms but with network jitter, so they are
// scheduled ahead of the clock by a configurable cushion rather than played on
// arrival. When the schedule falls behind the cushion is re-primed, which is
// audible as a single gap instead of continuous stuttering.

import { applyParams, buildChain, frameLevelDb, gateOpen, nextMakeupDb, shapeKey, withImage } from './audio-filters.js';
import { NRProcessor } from '../lib/nr.js';
import { NR2Processor } from '../lib/nr2.js';
import { getHamNoise } from '../lib/hamnoise/client.js';
import { NoiseBlanker } from '../lib/noiseBlanker.js';
import { OthrProcessor } from '../lib/othr/processor.js';

import { Emitter } from './emitter.js';
import { MIN_BLOCK_SEC } from './constants.js';
import { Placement, samePlace } from './placement.js';

// How often the gate looks at the level. 20 ms is well inside its own attack
// time, and a timer is the right tool: this must keep working with no panel
// open, which rules out hanging it off a view's animation frame.
const GATE_TICK_MS = 20;

// Binaural in and out — see setFilters. The new path runs for the lead before
// any of it is heard, so its filters have settled, and then the two are
// crossfaded over the same 30 ms the IQ demodulator's B takes.
const IMAGE_LEAD_SEC = 0.03;
const IMAGE_FADE_SEC = 0.03;

// Clip watch. The only place audio really clips is the destination, after the
// volume control, so that is where this measures — the stages before it are
// float and can run hot without harm. The hold is what makes a badge useful:
// clipping happens on transients, and a light that is on for one frame is a
// light nobody sees.
//
// It also carries the output VU (see _runClipWatch), which is why the tick is
// as fast as it is: 40 a second is a meter, 20 was a series of steps. One read
// of a 1024-point analyser buffer is nothing next to what it buys.
const CLIP_TICK_MS = 25;
const CLIP_PEAK = 0.997;
const CLIP_HOLD_MS = 1200;

// Meter ballistics, as time constants rather than as weights, so they survive a
// change to the tick above — the weights are worked out from it.
//
// Separate rise and fall because a single average has to choose between the two
// and gets both wrong: quick enough to catch a syllable and it flickers on the
// noise between them, calm enough to sit still and it trails the audio by a
// quarter of a second, which is what this had and what made it look like a
// meter wired to something else. Rising, it is as good as immediate; falling,
// it eases off rather than dropping out from under the reading.
//
// The release reads much slower on screen than its number suggests, which is
// worth knowing before tuning it. The decay is exponential in amplitude and the
// bar is drawn in dB (audioLevelPercent, -60..0 dBFS), so what the eye sees is
// a straight slide down the scale at 8.686/tau dB per second — and the scale is
// sixty dB tall. At the 220 ms this started on, emptying the bar took a second
// and a half. 70 ms is 124 dB/s: half a second from full scale to nothing, a
// fifth of a second to fall the 20 dB that takes it out of the green, which is
// about as quick as it can go while still being a fall rather than a cut.
const VU_ATTACK_MS = 12;
const VU_RELEASE_MS = 70;
const VU_ATTACK = Math.exp(-CLIP_TICK_MS / VU_ATTACK_MS);
const VU_RELEASE = Math.exp(-CLIP_TICK_MS / VU_RELEASE_MS);

// How much of the analyser's buffer the VU's RMS is taken over: the most recent
// 512 samples, ~11 ms at 48 kHz. The buffer itself is as long as the audio
// scope wants — that panel raises fftSize to 4096 while it is open — and an RMS
// over all of it would be an 85 ms average, so the meter would go sluggish
// exactly when somebody opened the scope to watch the audio closely. The clip
// peak still reads the whole buffer; missing a full-scale sample matters, a
// slightly older one in the average does not.
const VU_WINDOW = 512;

// The buffer setting is a *ceiling*, not a target — v1's `maxBufferMs`.
//
// v1 primes a fixed cushion and then discards anything that would push the
// queue past the ceiling (app.js playAudioBuffer: the MAX_BUFFER_SEC branch).
// That is what makes the control act at once: lowering it drops packets until
// the queue is back inside the limit, where treating it as a prime target only
// changes anything the next time playback is primed — which, while audio is
// flowing, is never.
const DEFAULT_BUFFER_SEC = 0.2;
// v1's PRIME_BUFFER_MS / MIN_BUFFER_MS, and its rule: prime at 120 ms, never
// below 40, and never more than three quarters of the ceiling.
const PRIME_SEC = 0.12;
const MIN_PRIME_SEC = 0.04;
const MIN_LEAD_SEC = 0.02;

// Exported because FreeDV decodes its own stream: the server sends it Opus
// frames of *decoded voice* on a different socket, which must not go through
// this player's scheduling or it would fight the SDR audio for the cursor.
export function getOpusDecoderClass() {
    if (typeof window.OpusDecoder !== 'undefined') return window.OpusDecoder;
    const lib = window['opus-decoder'];
    if (lib && lib.OpusDecoder) return lib.OpusDecoder;
    return null;
}

// Resting FFT size. Nothing reads the analyser unless the scope panel is open,
// and a rebuilt context should not come back at whatever size that panel last
// asked for.
const ANALYSER_IDLE_FFT = 1024;

export class AudioPlayer extends Emitter {
    constructor() {
        super();
        this.ctx = null;
        // Time spent in the Opus decoder, ever. See AudioConnection.opusStats.
        this.opusStats = { decodeMs: 0 };
        this.gain = null;
        this.analyser = null;
        this.analyserFft = ANALYSER_IDLE_FFT;
        // 'both' | 'left' | 'right'. Only meaningful on a stereo stream (IQ
        // modes, and stereo Opus); a mono stream ignores it.
        this.channelMode = 'both';
        // A stereo position, -1..+1, or null. Set only while more than one VFO
        // is being listened to (radio/subReceivers.js places every stream in
        // the stereo field, this one included); null hands the two sides back
        // to channelMode. See setPan.
        this.pan = null;
        // Where it is heard from while the VFOs are placed in 3D, {x, y, echo};
        // null when it is only panned. And what puts it there.
        this.place = null;
        this.placement = null;
        this.channels = 0;          // planes in the buffer last scheduled
        // What the stream declares itself to be, from the packet header — see
        // _noteStream. The rate is not always the rate the context runs at:
        // _createContext asks for the stream's and falls back to the browser's
        // default if refused, and the graph then resamples. Kept apart so a
        // panel can show the difference rather than one number standing in for
        // both. Zero means nothing has arrived yet.
        this.streamRate = 0;
        this.streamChannels = 0;
        this.head = null;           // where scheduled audio enters the graph
        // Whether the stream is a quadrature pair rather than audio. Set from
        // the mode, not from the channel count, so it is known before the first
        // packet arrives — see setIQ.
        this.iq = false;
        this.chain = null;          // active EQ/notch/bandpass nodes
        this.filterSpec = null;
        // Which way round the mode's binaural pair goes, or 0 where it has
        // none — see setBinauralSign.
        this.binauralSign = 0;
        this.pathEnd = null;        // the filter path's last node: its fader, when paths change over
        this._fading = null;        // the path being faded out, until it is dropped
        // The client noise stage — blanker and NR — between `head` and the
        // filter chain, in v1's order: impulses are cut before anything else
        // measures the signal, and NR cleans what the EQ and the squelch then
        // see. `filterHead` is the stable node after the stage; the filter
        // chain hangs off that, so the two never rewire each other.
        this.filterHead = null;
        this.noiseSpec = null;
        this.nb = null;             // [left, right] NoiseBlanker instances
        this.nbNode = null;         // their ScriptProcessor
        this.othr = null;           // the OTH radar canceller (lib/othr/), once loaded
        this.othrNode = null;       // its ScriptProcessor
        this.othrQuality = '';
        this.othrMakeup = null;     // plain gain after it
        this.othrIq = null;         // the IQ demodulator's canceller, while it runs one
        this._retuneAt = null;      // performance.now() of a retune whose audio has not arrived yet
        this._retuneCap = undefined; // the capture time (server's clock) a packet must reach to be the new frequency's
        this.retunedSeq = 0;        // acknowledgements seen, and the last one's capture time: lib/iqDemod.js reads these
        this.retunedCap = null;
        this._othrResetAt = null;   // context time at which the canceller starts again
        // Whether head→…→filterHead has been joined up in the *current*
        // context. See _applyNoise.
        this._noiseWired = false;
        this.nr = null;             // [left, right] NR instances
        this.nrType = '';           // which engine the instances are
        this.nrNode = null;
        this.nrMakeup = null;       // plain gain after NR
        this.gateTimer = null;
        this.makeupTimer = null;
        this.makeupDb = 0;          // live compressor makeup, dB
        this.clipTimer = null;
        this.clipping = false;      // output hit full scale recently
        this.peakDb = -Infinity;    // output peak, dBFS
        this.outLevel = 0;          // smoothed RMS of the output, 0..1
        this._clipUntil = 0;
        this.recordTap = null;      // unity node the recorder hangs off
        // Unity node just ahead of the volume control: everything the client
        // stages have done to the audio, and nothing the fader, the mute or
        // the duck has. See recognitionTrack.
        this.preFader = null;
        // The on-device speech recogniser's feed, while one is held: the
        // stream destination it reads, and the context epoch it belongs to.
        this.recognition = null;
        this.recognitionWanted = false;
        this.duck = null;           // output gate, for decoders that play their own audio
        this.ducked = false;
        this.txGate = null;         // speakers-only gate for a transmitting rig
        this.txSilenced = false;

        // Listeners on the decoded audio, ahead of every gain stage — see
        // _schedule. A Set because more than one thing may want it, and each is
        // handed the same frame rather than the graph being split.
        this.taps = new Set();
        this.sinkId = '';           // chosen output device; '' is the system default
        this.anchorWanted = false;  // Media Session needs a media element playing
        this.element = null;        // the hidden <audio> those two share
        this.local = null;          // gate on the context's own output
        this.subBus = null;         // where the extra VFOs join the output — see there
        this.external = false;      // something outside the graph is playing this
        // Bumped every time the context is rebuilt. A recording holds nodes
        // belonging to one context, so anything capturing audio has to notice
        // when that context has been thrown away (see lib/recorder.js).
        this.contextEpoch = 0;
        this.decoder = null;
        this.decoderRate = 0;
        this.decoderChannels = 0;
        this.sampleRate = 0;        // rate the context actually runs at
        this.requestedRate = 0;     // rate we asked for, which may differ
        this.nextPlayTime = 0;
        // Short packets waiting to make up one MIN_BLOCK_SEC buffer — see there.
        this._pend = [];
        this._pendFrames = 0;
        this._pendRate = 0;
        this._pendCapture = null;
        // When the last sample queued was captured, Unix ms on the receiver's
        // clock, or null when the stream carries no capture times. Kept with
        // the queue rather than taken from the socket, because the two part
        // company whenever a packet is dropped at the ceiling -- see
        // captureHead.
        this.queueEndCaptureMs = null;
        this.bufferSec = DEFAULT_BUFFER_SEC;
        this.dropped = 0;
        this.volume = 0.7;
        this.muted = false;
        this.started = false;
        this.underruns = 0;
        this.level = 0;                 // smoothed RMS, 0..1, for the VU meter
        // Whether a buffer has actually been scheduled since this was last
        // armed. Drives the 'flowing' event — see _schedule.
        this._flowed = true;
        this._decodeChain = Promise.resolve();
        // The timeshift buffer, when one is attached (lib/timeshift.js). Every
        // block the live schedule places is handed to it, and while it is
        // replaying the live schedule keeps its books without playing anything.
        this.timeshift = null;
        // Live sources not yet finished, so a replay can silence them the
        // moment it starts rather than after the queue has drained.
        this._live = [];
    }

    get running() {
        return !!this.ctx && this.ctx.state === 'running';
    }

    // Must be called from a user gesture — browsers refuse to start audio otherwise.
    async start() {
        this.started = true;
        this._resumeOnTouch();
        if (this.ctx) {
            await this.ctx.resume().catch(() => {});
            return this.running;
        }
        // Without a known stream rate yet, let the browser pick; the context is
        // rebuilt on the first packet if the rates disagree.
        this._createContext(this.sampleRate || 48000);
        await this.ctx.resume().catch(() => {});
        return this.running;
    }

    // The context is made again when the stream's rate is known, which is some
    // time after the press: a human check can come in between. Safari may then
    // hold the new one back until something is touched, so any touch will do.
    _resumeOnTouch() {
        if (this._touchable || typeof document === 'undefined' || !document.addEventListener) return;
        this._touchable = true;
        const resume = () => {
            if (this.started && this.ctx && this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
        };
        for (const type of ['pointerup', 'touchend', 'keydown']) {
            document.addEventListener(type, resume, { capture: true, passive: true });
        }
    }

    async suspend() {
        this.started = false;
        this.forgetStream();
        // A receiver switched off has no "thirty seconds ago" worth keeping:
        // the next start would offer a rewind across the gap into a session
        // that has ended.
        if (this.timeshift) this.timeshift.clear();
        if (this.ctx) await this.ctx.suspend().catch(() => {});
    }

    setVolume(v) {
        this.volume = Math.max(0, Math.min(1, v));
        this._applyGain();
    }

    // Gain only, and deliberately: the schedule is never flushed. Chrome keeps
    // a media session alive only while the context is genuinely producing
    // audio, so a mute that stopped scheduling would take the OS media controls
    // down with it. v1 had to special-case this because its mute *did* flush
    // the queue for instant response (app.js:7603, keepPipelineRunning); here
    // there is nothing to special-case, and nothing to reintroduce.
    setMuted(muted) {
        this.muted = !!muted;
        this._applyGain();
    }

    // Silences the receiver's own audio without touching the user's mute. See
    // the duck node in _createContext.
    /**
     * Listen to the decoded audio, before volume, mute and ducking.
     *
     * `fn(planes, frames, sampleRate, captureMs)` — `planes` is one
     * Float32Array per channel, valid only for the duration of the call, so a
     * listener that keeps it must copy. `captureMs` is when the packet's first
     * sample was captured (the version 4 header; see capture_time.go), or null.
     * Returns a function that stops the listening.
     */
    onAudio(fn) {
        this.taps.add(fn);
        return () => this.taps.delete(fn);
    }

    _tap(planes, frames, sampleRate, captureMs = null) {
        for (const fn of Array.from(this.taps)) {
            // One listener throwing must not cost the others their audio, nor
            // interrupt playback — this runs on the decode path.
            try { fn(planes, frames, sampleRate, captureMs); } catch (e) { /* not ours to fix */ }
        }
    }

    setDucked(ducked) {
        this.ducked = !!ducked;
        if (!this.duck || !this.ctx) return;
        this.duck.gain.setTargetAtTime(this.ducked ? 0 : 1, this.ctx.currentTime, 0.015);
    }

    // Silences the speakers while the rig transmits, without touching the
    // user's mute — which sits upstream of the recorder tap, so muting for TX
    // writes silence into a recording. Its own node rather than the duck: the
    // duck is a single flag that decoders clear when they stop, and one of
    // them stopping mid-over would put the receiver back in your headphones.
    setTxSilenced(on) {
        this.txSilenced = !!on;
        if (!this.txGate || !this.ctx) return;
        this.txGate.gain.setTargetAtTime(this.txSilenced ? 0 : 1, this.ctx.currentTime, 0.015);
        // The extra VFOs are speakers too, and a rig on the air is just as
        // loud in them.
        if (this.subBus) this.subBus.gain.setTargetAtTime(this.txSilenced ? 0 : 1, this.ctx.currentTime, 0.015);
    }

    setBufferSec(sec) {
        this.bufferSec = Math.max(0.05, Math.min(2, sec));
    }

    // The cushion to (re)start from, in seconds. Deliberately not the ceiling:
    // starting at the limit leaves no room for the jitter the ceiling exists to
    // absorb, so the first late packet would overflow it.
    /**
     * How far ahead a stream that is starting should be scheduled — the same
     * cushion this player primes with, so audio played beside it (the extra
     * VFOs) rides out the same network jitter the operator chose a buffer for.
     */
    leadInSec() {
        return this._primeSec();
    }

    _primeSec() {
        return Math.min(Math.max(PRIME_SEC, MIN_PRIME_SEC), this.bufferSec * 0.75);
    }

    // Feeds one Opus packet. Decoding is serialised so packets keep their order.
    //
    // `captureMs`, on this and pushPCM, is when the packet's first sample was
    // captured, from the version 4 header; null when there is none.
    pushOpus(data, sampleRate, channels, captureMs = null) {
        if (!this.started) return;
        this._noteStream(sampleRate, channels);
        // Copy: `data` is a view onto the WebSocket frame, which the decoder
        // may see after the next frame has overwritten it.
        const bytes = new Uint8Array(data);
        this._decodeChain = this._decodeChain
            .then(() => this._decodeAndPlay(bytes, sampleRate, channels, captureMs))
            .catch((err) => console.error('audio decode failed', err));
    }

    // Lossless and JSON-PCM path: already-decoded planar float samples.
    pushPCM(planes, sampleRate, channels, captureMs = null) {
        if (!this.started || !planes.length) return;
        this._noteStream(sampleRate, channels);
        this._ensureContext(sampleRate);
        this._schedule(planes, planes[0].length, sampleRate, captureMs);
    }

    /**
     * Record what the stream says it is, for the readouts.
     *
     * Taken from the packet header — the server's own declaration — and not
     * from the decoded buffers, which cannot answer the question. `_schedule`
     * duplicates a mono stream into two channels so the L/R routing works in
     * every mode, and an Opus decoder hands back however many planes it was
     * built for; inferring a *stream* property from either is reading the
     * playback path and calling it the wire.
     *
     * Both figures are declared on every Opus packet and on every full pcm-zstd
     * header, and pcm-stream.js carries them across minimal headers, so this is
     * refreshed continuously rather than latched once.
     */
    _noteStream(sampleRate, channels) {
        if (sampleRate > 0) this.streamRate = sampleRate;
        if (channels > 0) this.streamChannels = channels;
    }

    // Nothing is playing, so there is nothing to describe. Without this the last
    // reading survives — across a mode change, or a receiver that has been
    // switched off — and a stale rate and channel count are worse than none:
    // they read as current.
    forgetStream() {
        this.streamRate = 0;
        this.streamChannels = 0;
    }

    async _decodeAndPlay(bytes, sampleRate, channels, captureMs) {
        if (!this.decoder || this.decoderRate !== sampleRate || this.decoderChannels !== channels) {
            const Decoder = getOpusDecoderClass();
            if (!Decoder) throw new Error('opus-decoder library not loaded');
            if (this.decoder) {
                try { this.decoder.free(); } catch (e) { /* ignore */ }
            }
            this.decoder = new Decoder({ sampleRate, channels });
            await this.decoder.ready;
            this.decoderRate = sampleRate;
            this.decoderChannels = channels;
        }

        // decodeFrame is synchronous wasm on this thread, so this is the time
        // it cost. Cumulative; the Stats panel takes deltas.
        const t0 = performance.now();
        const decoded = await this.decoder.decodeFrame(bytes);
        this.opusStats.decodeMs += performance.now() - t0;
        if (!decoded || !decoded.samplesDecoded) return;

        this._ensureContext(sampleRate);
        this._schedule(decoded.channelData, decoded.samplesDecoded, sampleRate, captureMs);
    }

    _ensureContext(sampleRate) {
        // Compared against the *requested* rate, not the granted one: a browser
        // that refuses an unusual rate would otherwise make this rebuild the
        // context on every single packet.
        if (this.ctx && this.requestedRate === sampleRate) return;
        // A mode change can change the stream rate (e.g. 12 kHz SSB -> 24 kHz AM).
        // Resampling in an AudioBuffer costs quality, so rebuild the context to match.
        if (this.ctx) {
            const old = this.ctx;
            this.ctx = null;
            old.close().catch(() => {});
        }
        this._createContext(sampleRate);
        if (this.started) this.ctx.resume().catch(() => {});
    }

    // Called by the audio scope while it is mounted. Returns the analyser to
    // read from, or null before audio has started. Releasing drops the FFT back
    // to its resting size so a collapsed panel costs nothing.
    acquireAnalyser(fftSize) {
        this.analyserFft = fftSize;
        if (this.analyser) {
            try { this.analyser.fftSize = fftSize; } catch (e) { /* invalid size */ }
        }
        return this.analyser;
    }

    releaseAnalyser() {
        this.analyserFft = ANALYSER_IDLE_FFT;
        if (this.analyser) {
            try { this.analyser.fftSize = ANALYSER_IDLE_FFT; } catch (e) { /* ignore */ }
        }
    }

    _createContext(sampleRate) {
        // Nothing from the last context survives into this one.
        //
        // The chain is nodes, and nodes belong to the AudioContext that made
        // them. Left set, the setFilters below finds a chain whose *shape*
        // matches the spec it is being given — because it is the same spec —
        // and takes the retune path: it writes the operator's settings into
        // nodes belonging to a context that has been closed, and never builds a
        // chain in this one. The audio then plays unfiltered through the direct
        // head→gain connection while every switch in the Audio filters panel
        // still reads as on.
        //
        // That is not a rare path. `start()` opens a context at 48 kHz because
        // no stream has arrived to say otherwise, and the first packet at the
        // receiver's own rate — 12 kHz on SSB — rebuilds it immediately. So a
        // receiver opened with saved filters came up with none of them working
        // until each was switched off and on again, which changes the shape key
        // and forces the rebuild this should have done.
        this.chain = null;
        this.pathEnd = null;
        this._dropFading();
        // As with the chain: nodes belong to the context that made them, and
        // _applyNoise below must build fresh ones rather than reconnect these.
        this.filterHead = null;
        this.nb = null;
        this.nbNode = null;
        this.othr = null;
        this.othrNode = null;
        this.othrMakeup = null;
        this.nr = null;
        this.nrNode = null;
        this.nrMakeup = null;
        this._noiseWired = false;
        clearInterval(this.gateTimer);
        this.gateTimer = null;
        clearInterval(this.makeupTimer);
        this.makeupTimer = null;
        this.makeupDb = 0;

        const Ctx = window.AudioContext || window.webkitAudioContext;
        this.requestedRate = sampleRate;
        try {
            this.ctx = new Ctx({ sampleRate, latencyHint: 'playback' });
        } catch (err) {
            // Some browsers reject uncommon rates outright; the buffer source
            // will resample instead, which costs quality but keeps audio.
            this.ctx = new Ctx({ latencyHint: 'playback' });
        }
        this.sampleRate = this.ctx.sampleRate;
        // Everything scheduled enters here, so the client-side filter chain can
        // be spliced between this and the volume control without touching the
        // packet path.
        this.head = this.ctx.createGain();
        this.gain = this.ctx.createGain();
        this.preFader = this.ctx.createGain();
        this.preFader.connect(this.gain);
        // Per-side output routing, as v1 does (app.js initializeStereoChannels):
        // split the stereo pair, gate each side with its own gain, merge back.
        // Because every buffer is scheduled with at least two channels, this
        // works in mono modes too — which is the whole point of the control.
        this.splitter = this.ctx.createChannelSplitter(2);
        this.leftGain = this.ctx.createGain();
        this.rightGain = this.ctx.createGain();
        this.merger = this.ctx.createChannelMerger(2);
        this.analyser = this.ctx.createAnalyser();
        // Sized for whoever is looking: the node is always in the graph, but it
        // only does FFT work when something reads it, and the audio scope
        // raises this while it is on screen (see acquireAnalyser).
        this.analyser.fftSize = this.analyserFft || ANALYSER_IDLE_FFT;
        this.analyser.smoothingTimeConstant = 0.5;
        // head reaches gain through the noise stage and the filter chain:
        // head -> [blanker] -> [NR] -> filterHead -> [EQ/notch/...] -> preFader
        // -> gain. _applyNoise wires the first half, setFilters the second.
        // preFader is a fixed point for the speech recogniser to hang off: the
        // chain's last node changes every time a filter is switched, and
        // setFilters disconnects every output filterHead has.
        this.filterHead = this.ctx.createGain();
        this.pathEnd = this.ctx.createGain();
        this.filterHead.connect(this.pathEnd);
        this.pathEnd.connect(this.preFader);
        this._applyNoise();
        this.gain.connect(this.splitter);
        this.splitter.connect(this.leftGain, 0);
        this.splitter.connect(this.rightGain, 1);
        this.leftGain.connect(this.merger, 0, 0);
        this.rightGain.connect(this.merger, 0, 1);
        // The analyser sits after the routing, so the audio scope shows what is
        // actually being played.
        this.sides = this.ctx.createGain();
        this.merger.connect(this.sides);
        this.sides.connect(this.analyser);
        // Beside the two side gains rather than after them, since a placed
        // stream is not a panned one — see placement.js.
        if (this.placement) this.placement.release();   // the last context's
        this.placement = new Placement(this.ctx, { input: this.gain, flat: this.sides, out: this.analyser });
        this.placement.set(this.place, { now: true });
        // The duck sits between the analyser and the speakers, and nowhere
        // else. A decoder that produces its own audio — FreeDV — has to silence
        // the receiver while it plays, and doing that with the user's mute
        // would both lie about the mute button and silence the decoder too.
        // Here it stops only what is being played: the recorder tap, the audio
        // scope and QRSS all still see the receiver.
        this.duck = this.ctx.createGain();
        this.duck.gain.value = this.ducked ? 0 : 1;
        this.analyser.connect(this.duck);
        // After the recorder tap, like the duck — see setTxSilenced.
        this.txGate = this.ctx.createGain();
        this.txGate.gain.value = this.txSilenced ? 0 : 1;
        this.duck.connect(this.txGate);
        // The last node before whatever is playing the audio, and the only one
        // the output routing touches — see _applyOutput. It is also the gate
        // that goes to zero when something outside this graph has taken over
        // playback (the Media Session HTTP stream), which must silence the
        // speakers without disturbing the meters, the scope or the recorder.
        this.local = this.ctx.createGain();
        this.local.gain.value = this.external ? 0 : 1;
        this.txGate.connect(this.local);
        this.local.connect(this.ctx.destination);
        // The extra VFOs' bus — see the getter. Beside `local` rather than into
        // it, so the HTTP stream taking over the main receiver's playback
        // leaves them playing, and after none of the main chain: not its
        // filters, not its duck, not its recorder tap. Only the TX silence
        // reaches it, set on the node itself.
        this.subBus = this.ctx.createGain();
        this.subBus.gain.value = this.txSilenced ? 0 : 1;
        this.subBus.connect(this.ctx.destination);
        // Recorder tap, at the point v1 takes it (app.js "Step 10"): after the
        // filter chain and the volume/mute fader, but before the L/R output
        // routing — so a recording holds the processed audio as heard, in both
        // channels, whichever side the operator happens to be listening on.
        this.recordTap = this.ctx.createGain();
        this.gain.connect(this.recordTap);
        this.contextEpoch++;
        this._watchContextState(this.ctx, this.contextEpoch);
        // A recogniser listening to the old context is listening to a graph
        // that has just been closed. Give it a feed in this one and say so.
        if (this.recognitionWanted) this._rebuildRecognition();
        this._applyGain();
        this._applyChannelMode();
        if (this.filterSpec) this.setFilters(this.filterSpec);
        // A new context always comes up on the system device, and any element
        // built for the old one belongs to a context that is being thrown away
        // — so the routing has to be re-applied, not just remembered.
        if (this.sinkId || this.anchorWanted) {
            this._applyOutput().catch((err) => console.warn('audio output lost on rebuild', err));
        }
        this._runClipWatch();
        // A new context has produced nothing yet, so anyone waiting to hear
        // that audio is really playing has to be told again.
        this._flowed = false;
        this.nextPlayTime = this.ctx.currentTime + this._primeSec();
        this.queueEndCaptureMs = null;
        this._pendFrames = 0;
        // For anything that builds nodes of its own in this context (the extra
        // VFOs' voices): every one of them belongs to the context just closed.
        this.emit('context', this.contextEpoch);
    }

    // Nothing else notices a context that has stopped running.
    //
    // WebKit interrupts an AudioContext for reasons the page cannot see — a
    // call arriving, another app taking the audio session, the host app being
    // left — and leaves it in 'interrupted' with no way back of its own accord.
    // A page has no equivalent of a media element's 'pause': the graph simply
    // stops, every scheduled buffer is dropped on the floor, and the meters go
    // to zero while everything still says it is playing.
    //
    // In a browser tab that is rare enough to live with. In the iOS client it
    // was silence that only closing and reopening the receiver could clear,
    // because the host's own rescue (ReceiverViewController.resumeAudio) runs
    // on didBecomeActive — and a receiver opened while the app is already in
    // front never sees one.
    //
    // Three guards, and each of them is load-bearing:
    //
    //   `started`  so a deliberate suspend() is not immediately undone.
    //   the epoch  so a context being replaced by a rate change is left to go
    //              quietly; _createContext has already moved on by then.
    //   the clock  so a context the system is holding down — backgrounded, or
    //              interrupted by a call still in progress — cannot turn a
    //              refused resume() into a loop. It answers with a statechange
    //              of its own, which is the shape a loop needs.
    _watchContextState(ctx, epoch) {
        let last = 0;
        ctx.addEventListener('statechange', () => {
            if (this.ctx !== ctx || this.contextEpoch !== epoch) return;
            if (!this.started || ctx.state === 'running' || ctx.state === 'closed') return;
            const now = Date.now();
            if (now - last < 1000) return;
            last = now;
            ctx.resume().catch(() => {});
        });
    }

    // ---- output routing ----------------------------------------------------
    //
    // Two features want the tail of this graph, and they compose rather than
    // fight because there is one element between them:
    //
    //   the output-device picker — a browser without AudioContext.setSinkId can
    //       still point an <audio> element at a device, so the audio goes out
    //       through one.
    //   Media Session — Safari and Firefox show no OS controls unless a media
    //       element is playing, so they need one to exist whatever device it is
    //       pointed at.
    //
    // v1 builds a separate hidden element for each and therefore has to switch
    // Media Session off the moment a device is chosen (app.js setOutputDevice).
    // Here `_applyOutput` is the single place that decides, and both can be on.

    // Chooses the output device. '' is the system default. Rejects if the
    // browser refuses the device, having left audio on whatever was playing it.
    async setSinkId(id) {
        this.sinkId = id || '';
        await this._applyOutput();
    }

    // Media Session asking for a media element to anchor the OS controls to.
    async setAnchorWanted(wanted) {
        this.anchorWanted = !!wanted;
        await this._applyOutput();
    }

    // The element the anchor ended up being, or null. Media Session only needs
    // to know that one exists and is playing.
    get outputElement() {
        return this.element;
    }

    // Something outside this graph has taken over playback — the Media Session
    // HTTP stream, which the server feeds *instead of* the WebSocket. Silence
    // the speakers, but leave the graph running: the analyser, the recorder tap
    // and the meters all sit upstream of this gate.
    setExternalPlayback(external) {
        this.external = !!external;
        if (!this.local || !this.ctx) return;
        this.local.gain.setTargetAtTime(this.external ? 0 : 1, this.ctx.currentTime, 0.02);
        // Removing the element that was driving playback can leave the context
        // suspended, and a suspended context schedules nothing.
        if (!this.external) this.ctx.resume().catch(() => {});
    }

    async _applyOutput() {
        const ctx = this.ctx;
        // Nothing to route yet — _createContext applies it when audio starts.
        if (!ctx) return;

        const contextSink = typeof ctx.setSinkId === 'function';
        // The element is needed when Media Session asks for one, or when a
        // device has been chosen on a browser that can only do it per element.
        const needElement = this.anchorWanted || (!!this.sinkId && !contextSink);

        if (!needElement) {
            this._releaseOutputElement();
            if (contextSink) await ctx.setSinkId(this.sinkId || '');
            return;
        }

        // Firefox only accepts a device ID it has handed out in this session,
        // so the device list has to have been read at least once first.
        if (this.sinkId && navigator.mediaDevices) {
            await navigator.mediaDevices.enumerateDevices().catch(() => {});
            if (this.ctx !== ctx) return;
        }

        if (!this.element) {
            const el = document.createElement('audio');
            // iOS refuses to play inline without this and takes the audio
            // fullscreen instead, which is not a thing a hidden element can do.
            el.setAttribute('playsinline', '');
            el.style.display = 'none';
            document.body.appendChild(el);
            this.element = el;
        }
        const el = this.element;
        if (!el._dest || el._dest.context !== ctx) {
            el._dest = ctx.createMediaStreamDestination();
            el.srcObject = el._dest.stream;
        }

        // Point the element at the device *before* diverting the audio into it:
        // a rejected device then leaves playback on the speakers rather than
        // dumping it into a stream nobody is listening to.
        if (this.sinkId && typeof el.setSinkId === 'function') {
            await el.setSinkId(this.sinkId);
        }
        // A mode change during that await rebuilds the context, and its nodes
        // cannot be wired to a destination belonging to the old one. The new
        // context re-applies the routing itself, so dropping out loses nothing.
        if (this.ctx !== ctx) return;

        try { this.local.disconnect(); } catch (e) { /* not connected */ }
        this.local.connect(el._dest);
        // Wherever the main receiver goes, the extra VFOs go: the same device,
        // and on Firefox and Safari the same element.
        if (this.subBus) {
            try { this.subBus.disconnect(); } catch (e) { /* not connected */ }
            this.subBus.connect(el._dest);
        }
        // Autoplay policy can block this; audio starts from a user gesture, so
        // in practice it does not, and a failure here is silence that retrying
        // would not fix.
        await el.play().catch((err) => console.warn('output element blocked', err));
    }

    // Drops the element and puts the output back on the context's own
    // destination. A no-op when no element was ever built.
    _releaseOutputElement() {
        const el = this.element;
        if (!el) return;
        try { el.pause(); } catch (e) { /* ignore */ }
        el.srcObject = null;
        el._dest = null;
        if (el.parentNode) el.parentNode.removeChild(el);
        this.element = null;
        if (this.ctx && this.local) {
            try { this.local.disconnect(); } catch (e) { /* ignore */ }
            this.local.connect(this.ctx.destination);
        }
        if (this.ctx && this.subBus) {
            try { this.subBus.disconnect(); } catch (e) { /* ignore */ }
            this.subBus.connect(this.ctx.destination);
        }
    }

    _applyGain() {
        if (!this.gain || !this.ctx) return;
        const target = this.muted ? 0 : this.volume;
        // Ramp rather than step, so volume changes do not click.
        this.gain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.015);
    }

    // Rebuilds the EQ/notch/bandpass chain from a plain spec. Cheap enough to
    // do on every change: biquads are a handful of coefficients, and rebuilding
    // avoids the bookkeeping of reconnecting a chain whose shape can change.
    setFilters(spec) {
        this.filterSpec = spec;
        if (!this.ctx || !this.filterHead) return;

        // Stored above, ignored here while the stream is I/Q — see setIQ. The
        // spec is kept so leaving IQ puts the operator's filters back exactly
        // as they were rather than silently resetting them.
        const active = this.iq || !spec ? null : withImage(spec, this._imageSign(), this.place != null);

        // Same graph, different numbers: retune it. Rebuilding on every slider
        // move tore the audio, because tearing the chain down drops whatever
        // was in flight through it.
        if (this.chain && active && this.chain.shape === shapeKey(active)) {
            applyParams(this.chain, active, this.ctx);
            return;
        }

        clearInterval(this.gateTimer);
        this.gateTimer = null;
        clearInterval(this.makeupTimer);
        this.makeupTimer = null;
        const makeupWas = this.makeupDb;
        this.makeupDb = 0;

        // Binaural coming or going is crossfaded: the path that was playing is
        // left running, and dropped once the new one has taken over. It is a
        // switch thrown to compare the two by ear, and one that a mode change
        // throws by itself, so a gap or a click in it would be heard every
        // time. Not in IQ, where the chain has to be out at once — see setIQ.
        const was = this.chain;
        const isBinaural = (c) => !!(c && c.parts.binaural);
        const fade = !!active && isBinaural(was) !== active.binaural.enabled;

        this._dropFading();
        const old = { nodes: [...(was ? was.nodes : []), this.pathEnd], input: was ? was.input : this.pathEnd };
        if (!fade) {
            try { this.filterHead.disconnect(); } catch (e) { /* not connected yet */ }
            this._dropPath(old);
        }
        const oldEnd = this.pathEnd;
        this.chain = null;

        const end = this.ctx.createGain();
        this.pathEnd = end;
        const chain = active ? buildChain(this.ctx, active) : null;
        if (chain) {
            if (fade && was) {
                // The gate and the makeup carry on from where they were, or
                // the change would come with a burst of noise or a dip.
                if (chain.gate && was.gate) {
                    chain.gate.open = was.gate.open;
                    chain.gate.duck.gain.value = was.gate.duck.gain.value;
                }
                if (chain.compressor && was.compressor) {
                    this.makeupDb = makeupWas;
                    chain.compressor.makeup.gain.value = Math.pow(10, makeupWas / 20);
                }
            }
            chain.output.connect(end);
            this.chain = chain;
            if (chain.gate) this._runGate(chain.gate);
            if (chain.compressor) this._runMakeup(chain.compressor);
        }
        if (fade) {
            const from = this.ctx.currentTime + IMAGE_LEAD_SEC;
            const ramp = (param, a, b) => {
                param.value = a;
                param.setValueAtTime(a, from);
                param.linearRampToValueAtTime(b, from + IMAGE_FADE_SEC);
            };
            ramp(end.gain, 0, 1);
            ramp(oldEnd.gain, 1, 0);
            // Twice as long as it takes, since a timer and the audio clock do
            // not agree to the millisecond.
            const timer = setTimeout(() => this._dropFading(), 2000 * (IMAGE_LEAD_SEC + IMAGE_FADE_SEC));
            this._fading = { ...old, timer };
        }
        end.connect(this.preFader);
        this.filterHead.connect(chain ? chain.input : end);
    }

    // Lets go of the path a crossfade was leaving, if there is one.
    _dropFading() {
        const f = this._fading;
        if (!f) return;
        this._fading = null;
        clearTimeout(f.timer);
        // This one connection and not the rest: the new path hangs off the
        // same node.
        try { this.filterHead.disconnect(f.input); } catch (e) { /* context gone */ }
        this._dropPath(f);
    }

    _dropPath(path) {
        for (const n of path.nodes) {
            try { n.disconnect(); } catch (e) { /* ignore */ }
        }
    }

    /**
     * Which way round binaural goes in the mode now playing: +1, −1, or 0 where
     * the mode has none (audio-filters.js, binauralSign). The setting itself is
     * in the filter spec, and this is what decides whether it acts, so a mode
     * it means nothing in plays as it always did and the setting is still there
     * afterwards.
     */
    setBinauralSign(sign) {
        const next = Math.sign(sign) || 0;
        if (next === this.binauralSign) return;
        this.binauralSign = next;
        // Nothing to do in IQ, where the whole chain is out: leaving it applies
        // the spec again.
        if (this.filterSpec && !this.iq) this.setFilters(this.filterSpec);
    }

    // 0 as well in a browser without the filter node the pair is made of:
    // unprocessed audio rather than none.
    _imageSign() {
        return typeof this.ctx.createIIRFilter === 'function' ? this.binauralSign : 0;
    }

    // ---- client noise stage ------------------------------------------------
    //
    // ScriptProcessorNode on purpose, not AudioWorklet: the worklet needs a
    // secure context, and this interface is routinely served plain over a LAN.
    // v1 made the same choice for the same reason. The NR buffer is 1024 where
    // v1 used 2048 — both engines hop in 256 or 512 samples, so the larger
    // buffer bought nothing but 85 ms of extra latency.
    // The nodes exist only while their stage is on — a bypassed
    // ScriptProcessor still costs a JS callback per buffer, so off is absent.

    /** `{ nb: { enabled, thresholdDb, widthMs }, nr: { enabled, strength, floor, adaptRate, makeupDb } }` */
    setNoise(spec) {
        this.noiseSpec = spec;
        if (this.ctx && this.filterHead) this._applyNoise();
    }

    /**
     * Whether the stream carries I/Q rather than demodulated audio.
     *
     * When it does, every stage between `head` and `gain` is wired out: the
     * blanker, NR, the gate, the bandpass, the notches, the EQ, the compressor,
     * binaural and the stereo widener. Not because they would crash — most of them are
     * already per-channel — but because they are all *signal-dependent gain*,
     * and applying it to I and Q independently is no longer the same complex
     * signal. The widener is the plainest case: it synthesises a stereo pair
     * from one channel, so it would overwrite Q outright.
     *
     * What is left in the graph is safe: volume, mute, ducking and the L/R
     * routing are constant scalars, and scaling I and Q by the same number is
     * only amplitude. (The one exception is choosing a single side, which
     * silences I or Q — that is the operator asking for it.)
     *
     * The specs themselves are untouched, so this is reversible: leaving IQ
     * re-applies whatever was set before, without the panels having to know
     * anything about modes.
     */
    setIQ(on) {
        const next = !!on;
        if (next === this.iq) return;
        this.iq = next;
        if (!this.ctx || !this.filterHead) return;
        this._applyNoise();
        this.setFilters(this.filterSpec);
    }

    /**
     * Impulses the blanker has cut since it was switched on — 0 while it is
     * off, and it restarts from 0 when toggled, because the instances are
     * rebuilt then. The max of the two channels: on the usual mono-duplicated
     * stream they agree, and on IQ either channel's pulse was a real pulse.
     */
    nbPulses() {
        if (!this.nb) return 0;
        return Math.max(this.nb[0].pulsesBlanked, this.nb[1].pulsesBlanked);
    }

    /** Share of the audio the blanker is removing right now, 0..1. */
    nbCut() {
        if (!this.nb) return 0;
        return Math.max(this.nb[0].cutFraction, this.nb[1].cutFraction);
    }

    /**
     * The blanker's recent history for the panel's chart, or null when it is
     * not running. One channel's worth — on the usual mono-duplicated stream
     * the two are the same picture, and two traces drawn over each other would
     * say nothing the one does not.
     *
     * The arrays are the live ones, not copies: this is read on the same
     * thread that writes them, a frame's worth of data either way, and a copy
     * per redraw would be the only allocation in the whole path.
     */
    /** How much quieter the blanker's output is than its input, in dB. */
    nbReductionDb() {
        if (!this.nb) return 0;
        return Math.min(this.nb[0].reductionDb, this.nb[1].reductionDb);
    }

    nbTrace() {
        if (!this.nb) return null;
        const b = this.nb[0];
        return { db: b.traceDb, cut: b.traceCut, head: b.traceHead };
    }

    /** The NR noise profile is per-frequency; the radio calls this on retune. */
    resetNoiseLearning() {
        if (this.nr) for (const n of this.nr) n.resetLearning();
    }

    /**
     * The dial or the mode has just been changed. The OTH radar canceller
     * starts again on a change — a radar locked on the old frequency is not
     * the one on the new — but not *now*: the audio still queued, and still
     * arriving for a moment, is the old frequency's, and letting go of its
     * radar this instant plays half a second of it bare.
     *
     * So this only notes that a change is on its way. The server answers a
     * retune with a status message once it has applied it (noteRetuned), and
     * the audio after that answer is the new frequency's: the reset is set for
     * the instant the first such packet plays, and the canceller's stage does
     * it then (see _applyNoise). The canceller itself goes on cleaning what is
     * already inside it (ubersdr_othr, core_reset), so nothing of the old
     * radar is left to hear.
     */
    noteRetune() {
        this._retuneAt = performance.now();
        this._retuneCap = undefined; // not acknowledged yet
    }

    /**
     * The server has applied the retune: its status message has arrived, and
     * that message travels in line with the audio. `cap` is the capture time
     * (the server's clock) a packet must reach to count as the new
     * frequency's — the end of the last packet received before the
     * acknowledgement, and a few packets' grace for what the receiver had
     * already sent on its way — or null if the stream carries no capture
     * times, when the next packet to arrive is taken to be it.
     */
    noteRetuned(cap) {
        this.retunedSeq = (this.retunedSeq || 0) + 1;
        this.retunedCap = cap;
        if (this._retuneAt != null) this._retuneCap = cap;
    }

    /**
     * What the OTH radar canceller is doing, or null when it is off or still
     * loading — lib/othr/processor.js's status(). The tag and the Noise panel
     * poll this.
     */
    othrStatus() {
        // In an IQ mode the stage above is out of the graph, and the canceller
        // that runs is the IQ demodulator's (lib/iqDemod.js), which leaves its
        // processor here while it has one.
        const p = this.othr || this.othrIq;
        return p ? p.status() : null;
    }

    _applyNoise() {
        const spec = this.iq ? {} : (this.noiseSpec || {});
        const nbOn = !!(spec.nb && spec.nb.enabled);
        const nrOn = !!(spec.nr && spec.nr.enabled);
        const nrType = spec.nr && ['lsa', 'nr2'].includes(spec.nr.type) ? spec.nr.type : 'hn';
        const othrOn = !!(spec.othr && spec.othr.enabled);
        const othrQuality = spec.othr && spec.othr.quality === 'fast' ? 'fast' : 'best';

        // Same stages, same engine, *and already wired into this context*:
        // retune the instances in place. Sliders move often, and rebuilding a
        // ScriptProcessor per move would tear the audio the way rebuilding
        // biquads used to (see setFilters).
        //
        // `_noiseWired` is not a formality. Without it the fast path was taken
        // on a *fresh* context whenever both stages were off — nbNode and
        // nrNode are null then, which matches "no stages wanted" exactly — and
        // it returned before connecting head to filterHead. The graph was left
        // with nothing joining the audio to the output, so the receiver came
        // up silent and stayed silent until something toggled a stage and
        // forced the rebuild that does the wiring.
        if (this._noiseWired && !!this.nbNode === nbOn && !!this.nrNode === nrOn
            && (!nrOn || this.nrType === nrType)
            && !!this.othrNode === othrOn && (!othrOn || this.othrQuality === othrQuality)) {
            this._tuneNoise(spec);
            return;
        }

        try { this.head.disconnect(); } catch (e) { /* not connected yet */ }
        for (const n of [this.nbNode, this.othrNode, this.othrMakeup, this.nrNode, this.nrMakeup]) {
            if (n) try { n.disconnect(); } catch (e) { /* ignore */ }
        }
        this.nb = null;
        this.nbNode = null;
        this.othr = null;
        this.othrNode = null;
        this.othrMakeup = null;
        this.nr = null;
        this.nrNode = null;
        this.nrMakeup = null;

        // Blanker first, then NR — the order is the point, not an accident of
        // how this reads. An impulse is exactly what a spectral noise model
        // must not learn, so the clicks have to be gone before anything
        // estimates a noise floor from the audio; the other way round, every
        // crash would teach NR that the band is louder than it is, and the
        // subtraction would follow it. Same order v1 uses, and the same order
        // a receiver puts its IF blanker ahead of everything else.
        let node = this.head;

        if (nbOn) {
            // One blanker per channel. The stream is usually mono duplicated,
            // where the second costs the same arithmetic on the same numbers —
            // but IQ modes are genuinely stereo, and a single instance fed
            // both channels in turn would corrupt its own envelope and delay
            // line. (v1 shared one; that was a bug, not a saving.)
            const nbs = [new NoiseBlanker(this.ctx.sampleRate), new NoiseBlanker(this.ctx.sampleRate)];
            for (const b of nbs) b.enabled = true;
            const proc = this.ctx.createScriptProcessor(512, 2, 2);
            proc.onaudioprocess = (e) => {
                for (let ch = 0; ch < 2; ch++) {
                    nbs[ch].process(e.inputBuffer.getChannelData(ch), e.outputBuffer.getChannelData(ch));
                }
            };
            node.connect(proc);
            node = proc;
            this.nb = nbs;
            this.nbNode = proc;
        }

        if (othrOn) {
            // The OTH radar canceller (lib/othr/), after the blanker and before
            // NR, and the order matters both ways. A click is broadband and
            // does not repeat, so it is noise in the canceller's template: it
            // goes first. And NR must not see the radar: a buzz at 40 Hz is
            // neither the steady noise a spectral estimator models nor the
            // speech a neural one keeps, and what either does to it is worse
            // than the radar. Take it out first and they get the band they
            // were built for.
            //
            // Mono, as HamNoise is: channel 0 goes, and what comes back is
            // written to both. The module loads asynchronously (a few
            // milliseconds; it is in the bundle), and the input plays until it
            // has.
            const proc = this.ctx.createScriptProcessor(1024, 2, 2);
            const slot = { p: null };
            proc.onaudioprocess = (e) => {
                const inL = e.inputBuffer.getChannelData(0);
                const outL = e.outputBuffer.getChannelData(0);
                const outR = e.outputBuffer.getChannelData(1);
                let done = false;
                if (slot.p) {
                    // A retune's reset, at the moment the new frequency's
                    // audio gets here — see noteRetune. This block is wholly
                    // after it once the block before has finished playing.
                    if (this._othrResetAt != null
                        && e.playbackTime - inL.length / (e.inputBuffer.sampleRate || this.sampleRate || 12000) >= this._othrResetAt) {
                        this._othrResetAt = null;
                        try { slot.p.reset(); } catch (err) { /* it will let go by itself */ }
                    }
                    try { slot.p.process(inL, outL); done = true; } catch (err) { slot.p = null; }
                }
                if (!done) outL.set(inL);
                outR.set(outL);
            };
            OthrProcessor.create(this.ctx.sampleRate, { quality: othrQuality }).then((p) => {
                if (this.othrNode !== proc) return; // rebuilt while it loaded
                slot.p = p;
                this.othr = p;
                this._tuneNoise(this.iq ? {} : (this.noiseSpec || {}));
            }).catch(() => { /* the input keeps playing */ });
            node.connect(proc);
            // A plain gain after it, set by hand, as NR has: "Restore level"
            // undoes what the AGC did, and this is for whoever wants more or
            // less than that.
            this.othrMakeup = this.ctx.createGain();
            proc.connect(this.othrMakeup);
            node = this.othrMakeup;
            this.othrNode = proc;
            this.othrQuality = othrQuality;
        }

        if (nrOn) {
            this.nrType = nrType;
            const proc = this.ctx.createScriptProcessor(1024, 2, 2);

            if (nrType === 'hn') {
                // HamNoise, a neural denoiser run in a worker in this browser
                // (lib/hamnoise/client.js says why a worker). Mono: channel 0
                // goes, and what comes back is written to both.
                // `process` returns null while the model loads and while its
                // queue primes, and the input plays meanwhile.
                const hn = getHamNoise();
                this.nr = null;
                proc.onaudioprocess = (e) => {
                    const inL = e.inputBuffer.getChannelData(0);
                    const outL = e.outputBuffer.getChannelData(0);
                    const outR = e.outputBuffer.getChannelData(1);
                    let done = null;
                    try {
                        done = hn.process(inL, e.inputBuffer.sampleRate || this.sampleRate);
                    } catch (err) {
                        done = null;
                    }
                    if (done) { outL.set(done); outR.set(done); } else { outL.set(inL); outR.set(inL); }
                };
                node.connect(proc);
                this.nrMakeup = this.ctx.createGain();
                proc.connect(this.nrMakeup);
                node = this.nrMakeup;
                this.nrNode = proc;
                this._tuneNoise(spec);
                node.connect(this.filterHead);
                this._noiseWired = true;
                return;
            }

            const nrs = nrType === 'nr2'
                ? [new NR2Processor(2048, 4), new NR2Processor(2048, 4)]
                : [new NRProcessor(this.ctx.sampleRate), new NRProcessor(this.ctx.sampleRate)];
            for (const r of nrs) r.enabled = true;
            proc.onaudioprocess = (e) => {
                for (let ch = 0; ch < 2; ch++) {
                    nrs[ch].process(e.inputBuffer.getChannelData(ch), e.outputBuffer.getChannelData(ch));
                }
            };
            node.connect(proc);
            // Makeup after the subtraction, exactly as v1 hangs it.
            this.nrMakeup = this.ctx.createGain();
            proc.connect(this.nrMakeup);
            node = this.nrMakeup;
            this.nr = nrs;
            this.nrNode = proc;
        }

        node.connect(this.filterHead);
        this._noiseWired = true;
        this._tuneNoise(spec);
    }

    _tuneNoise(spec) {
        if (this.nb && spec.nb) {
            for (const b of this.nb) {
                b.setParameters({ thresholdDb: spec.nb.thresholdDb, widthMs: spec.nb.widthMs });
            }
        }
        if (this.othr && spec.othr) this.othr.setMakeup(spec.othr.makeup !== false);
        if (this.othrMakeup && spec.othr) {
            this.othrMakeup.gain.value = Math.pow(10, (Number(spec.othr.makeupDb) || 0) / 20);
        }
        // No instances for the network engine — its settings are an account and
        // a model number, and they live on the bridge. HamNoise's live in its
        // client: the model choice and the strength, which is its dry/wet mix.
        if (this.nrType === 'hn' && this.nrNode && spec.nr) {
            const hn = getHamNoise();
            hn.setChoice(spec.nr.hnModel);
            hn.setWet((Number(spec.nr.hnStrength ?? 100) || 0) / 100);
        }
        if (this.nr && spec.nr) {
            for (const r of this.nr) {
                if (this.nrType === 'nr2') r.setParameters(spec.nr.strength, spec.nr.floor, spec.nr.adaptRate);
                else r.setParameters(spec.nr.strength);
            }
        }
        if (this.nrMakeup && spec.nr) {
            this.nrMakeup.gain.value = Math.pow(10, (Number(spec.nr.makeupDb) || 0) / 20);
        }
    }

    // Watches the output for full scale, so the UI can say so rather than
    // leaving the operator to wonder whether the crunch is the band or us.
    _runClipWatch() {
        clearInterval(this.clipTimer);
        let buf = new Float32Array(this.analyser.fftSize);

        this.clipTimer = setInterval(() => {
            const a = this.analyser;
            // A suspended or closed context produces nothing, so the meter
            // reads nothing rather than freezing on whatever was playing when
            // it stopped — a bar left half lit with the receiver off is a
            // reading, and a wrong one.
            if (!this.ctx || this.ctx.state !== 'running' || !a) {
                this.outLevel = 0;
                return;
            }
            if (buf.length !== a.fftSize) buf = new Float32Array(a.fftSize);
            a.getFloatTimeDomainData(buf);

            let peak = 0;
            for (let i = 0; i < buf.length; i++) {
                const s = buf[i];
                const v = s < 0 ? -s : s;
                if (v > peak) peak = v;
            }
            this.peakDb = peak > 0 ? 20 * Math.log10(peak) : -Infinity;

            // The output VU, from the buffer already in hand. Distinct from
            // `level`, which is the RMS of the decoded packet before the volume
            // control: this one is what is coming out of the speakers, so it
            // follows the volume slider and falls to nothing on mute, which is
            // what a meter beside that slider has to do.
            //
            // Over the newest VU_WINDOW samples, and with the attack and release
            // above rather than one weight both ways — between them, what the
            // bar shows is the audio of the last few tens of milliseconds, not
            // an average of the last quarter second.
            const from = Math.max(0, buf.length - VU_WINDOW);
            let sum = 0;
            for (let i = from; i < buf.length; i++) sum += buf[i] * buf[i];
            const rms = Math.sqrt(sum / (buf.length - from));
            const k = rms > this.outLevel ? VU_ATTACK : VU_RELEASE;
            this.outLevel = this.outLevel * k + rms * (1 - k);

            const now = performance.now();
            if (peak >= CLIP_PEAK) this._clipUntil = now + CLIP_HOLD_MS;
            this.clipping = now < this._clipUntil;
        }, CLIP_TICK_MS);
    }

    // Auto makeup, from what the compressor is really doing *and* what the
    // output is really peaking at — see nextMakeupDb. Runs at 40 ms, which is
    // fast enough to catch a peak building before it lands on the limiter.
    _runMakeup(comp) {
        const buf = new Float32Array(comp.meter.fftSize);

        this.makeupTimer = setInterval(() => {
            if (!this.ctx) return;

            // Float, not byte: byte time-domain data is clamped to +/-1, so an
            // overshoot would read as exactly full scale and the loop could not
            // tell "just right" from "far too loud".
            comp.meter.getFloatTimeDomainData(buf);
            let peak = 0;
            for (let i = 0; i < buf.length; i++) {
                const v = buf[i] < 0 ? -buf[i] : buf[i];
                if (v > peak) peak = v;
            }
            const peakDb = peak > 0 ? 20 * Math.log10(peak) : -Infinity;

            this.makeupDb = nextMakeupDb({
                current: this.makeupDb,
                reductionDb: comp.node.reduction,
                peakDb,
            });
            comp.makeup.gain.setTargetAtTime(
                Math.pow(10, this.makeupDb / 20), this.ctx.currentTime, 0.05,
            );
        }, 40);
    }

    // The gate is a gain node the player rides: Web Audio has no gate, and
    // doing it per sample would mean a worklet for something a 50 Hz control
    // signal handles perfectly well.
    _runGate(gate) {
        const wave = new Uint8Array(gate.watch.fftSize);
        gate.since = performance.now();

        this.gateTimer = setInterval(() => {
            if (!this.ctx) return;
            gate.watch.getByteTimeDomainData(wave);
            const level = frameLevelDb(wave);
            const now = performance.now();
            const open = gateOpen(level, gate.spec.threshold, gate.open);

            // Hold: once open, stay open for a while after the signal drops, so
            // the gaps between words do not get chopped.
            if (open !== gate.open) {
                if (!open && now - gate.since < gate.spec.hold) return;
                gate.open = open;
                gate.since = now;

                const target = open ? 1 : Math.pow(10, -Math.abs(gate.spec.depth) / 20);
                const ms = open ? gate.spec.attack : gate.spec.release;
                // setTargetAtTime reaches ~95% in three time constants, so the
                // control reads as the time it actually takes.
                gate.duck.gain.setTargetAtTime(
                    target, this.ctx.currentTime, Math.max(0.001, ms / 1000) / 3,
                );
            } else if (open) {
                gate.since = now;
            }
        }, GATE_TICK_MS);
    }

    setChannelMode(mode) {
        this.channelMode = mode === 'left' || mode === 'right' ? mode : 'both';
        this._applyChannelMode();
    }

    /**
     * Place this stream at `p` in the stereo field, -1 left .. +1 right, or
     * hand the sides back to the channel picker with null.
     *
     * Equal-power, on the same two side gains the channel picker drives, so
     * the two cannot both be in force: while a pan is set it wins, and the
     * picker's choice is kept to come back to. That is the arrangement the
     * Audio panel shows — its picker says the sides are set per VFO while more
     * than one is listening. In IQ the caller sets none, since left and right
     * are I and Q there and the picker is choosing a signal, not a seat.
     *
     * With a `place` (lib/vfoPlace.js) it is heard from there instead, on
     * headphones, and the pan is only what it goes back to — see placement.js.
     */
    setPan(p, { place = null } = {}) {
        const n = Number(p);
        this.pan = p == null || !Number.isFinite(n) ? null : Math.max(-1, Math.min(1, n));
        this._applyChannelMode();
        const was = this.place;
        const next = this.pan != null ? place : null;
        if (samePlace(was, next)) return;
        this.place = next;
        if (this.placement) this.placement.set(next);
        // Binaural and the widener stand aside while it is placed (withImage).
        if (!was !== !next && this.filterSpec && !this.iq) this.setFilters(this.filterSpec);
    }

    _applyChannelMode() {
        if (!this.leftGain || !this.rightGain || !this.ctx) return;
        const t = this.ctx.currentTime;
        if (this.pan != null) {
            const a = ((this.pan + 1) * Math.PI) / 4;
            this.leftGain.gain.setTargetAtTime(Math.cos(a), t, 0.01);
            this.rightGain.gain.setTargetAtTime(Math.sin(a), t, 0.01);
            return;
        }
        const m = this.channelMode;
        this.leftGain.gain.setTargetAtTime(m === 'right' ? 0 : 1, t, 0.01);
        this.rightGain.gain.setTargetAtTime(m === 'left' ? 0 : 1, t, 0.01);
    }

    _schedule(planes, frames, sampleRate, captureMs = null) {
        // Anything listening for the raw audio gets it here, before the graph
        // below and therefore before volume, mute and ducking.
        //
        // That is the point rather than an oversight: a client taking this
        // stream is not listening to the speakers — it is a TCI client feeding
        // a decoder, or a recorder — and it must go on receiving audio while
        // the operator has the receiver muted, turned down, or ducked by a
        // transmitting rig. Muting the speakers is about this room; the stream
        // is about somebody else's software.
        if (this.taps.size) this._tap(planes, frames, sampleRate, captureMs);

        const ctx = this.ctx;
        if (!ctx || ctx.state === 'closed') return;

        // Short packets are joined into one buffer — see MIN_BLOCK_SEC. A packet
        // already that long, which is every packet outside the wide IQ presets,
        // goes through untouched.
        const block = this._block(planes, frames, sampleRate, captureMs);
        if (!block) return;
        ({ planes, frames, captureMs } = block);

        // Always at least two channels, with a mono stream duplicated into both
        // — v1 does the same; see _play. The output routing above can then
        // select a side in any mode, rather than only on the stereo IQ modes.
        this.channels = planes.length;

        // Level meter, from what is actually being played — cheaper than an
        // AnalyserNode read on every animation frame and in sync with the queue.
        let sum = 0;
        const p = planes[0];
        for (let i = 0; i < frames; i++) sum += p[i] * p[i];
        const rms = Math.sqrt(sum / frames);
        this.level = this.level * 0.7 + rms * 0.3;

        if (this.nextPlayTime < ctx.currentTime + MIN_LEAD_SEC) {
            // Fell behind: re-prime the cushion instead of chasing the clock,
            // which would leave every later packet marginally late.
            this.nextPlayTime = ctx.currentTime + this._primeSec();
            this.underruns++;
        } else if (this.nextPlayTime - ctx.currentTime > this.bufferSec) {
            // Past the ceiling: drop this packet rather than let the delay
            // accumulate. v1 does the same, and it is what turns the slider
            // into a control you can feel — the queue is back inside a new,
            // lower limit within a second of moving it, where a prime-time
            // target would not change anything until the next restart.
            this.dropped++;
            return;
        }

        const startAt = this.nextPlayTime;
        // The first block of the new frequency after a retune (see noteRetune
        // and noteRetuned): the canceller starts again when this one plays.
        if (this._retuneAt != null) {
            // Acknowledged: this packet is the new frequency's if it was
            // captured late enough. Not acknowledged after a second and a
            // half: a server that sends no status, so go by the clock.
            const isNew = this._retuneCap !== undefined
                ? this._retuneCap == null || captureMs == null || captureMs >= this._retuneCap
                : performance.now() - this._retuneAt > 1500;
            if (isNew) {
                this._othrResetAt = startAt;
                this._retuneAt = null;
            }
        }
        // The block's own duration is the stream's, since the buffer is built
        // at the stream rate whatever the context runs at.
        const duration = frames / sampleRate;
        this.nextPlayTime += duration;
        this.queueEndCaptureMs = captureMs == null ? null : captureMs + duration * 1000;

        // The timeshift buffer is given the block with the moment it plays
        // live. While it is replaying, the schedule above still runs — so the
        // stamps stay continuous and going back to live needs no re-prime —
        // but nothing reaches the speakers from here.
        const ts = this.timeshift;
        if (ts) ts.recordAudio(planes, frames, sampleRate, startAt, ctx, this.contextEpoch, captureMs);
        if (ts && ts.replaying) {
            this._live.length = 0;
        } else {
            this.playLive(planes, frames, sampleRate, startAt);
        }

        // Emitted from here rather than from start() or the socket, because
        // this is the first moment the browser has actually been handed audio
        // to play. Once per arming, so it costs nothing per buffer.
        if (!this._flowed) {
            this._flowed = true;
            this.emit('flowing', this.contextEpoch);
        }
    }

    // One block into the head of the graph at `when` on the context clock,
    // `offset` seconds in. Mono is duplicated into both channels, as every
    // live block is, so the L/R routing works on it.
    _play(planes, frames, sampleRate, when, offset = 0) {
        const ctx = this.ctx;
        if (!ctx || ctx.state === 'closed' || !this.head) return null;
        const channels = Math.max(2, planes.length);
        const buffer = ctx.createBuffer(channels, frames, sampleRate);
        for (let c = 0; c < channels; c++) {
            buffer.copyToChannel((planes[c] || planes[0]).subarray(0, frames), c);
        }
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.connect(this.head);
        src.start(when, offset);
        return src;
    }

    /** A live block. Also how the timeshift puts the live queue back. */
    playLive(planes, frames, sampleRate, when) {
        const src = this._play(planes, frames, sampleRate, when);
        if (!src) return;
        const end = when + frames / sampleRate;
        const t = this.ctx.currentTime;
        if (this._live.length > 32) this._live = this._live.filter((l) => l.end > t);
        this._live.push({ src, end });
    }

    /** A replayed block, from the timeshift buffer. Returns its source. */
    playReplay(planes, frames, sampleRate, when, offset = 0) {
        return this._play(planes, frames, sampleRate, when, offset);
    }

    // Silences whatever live audio is still queued: a replay starts at once
    // rather than after the cushion has played out over the top of it.
    haltLive() {
        for (const l of this._live) {
            try { l.src.stop(); } catch (e) { /* already ended */ }
        }
        this._live = [];
    }

    /**
     * Join short packets into one MIN_BLOCK_SEC block, or pass a long one
     * straight back. Returns null while a block is still filling.
     *
     * The capture time is the first packet's, since it is the block's first
     * sample. A change of rate or channel count abandons what was waiting —
     * at most one block, at a moment the stream is being rebuilt anyway.
     */
    _block(planes, frames, sampleRate, captureMs) {
        const want = Math.round(sampleRate * MIN_BLOCK_SEC);
        if (!this._pendFrames && frames >= want) return { planes, frames, captureMs };
        if (this._pendFrames && (this._pendRate !== sampleRate || this._pend.length !== planes.length)) {
            this._pendFrames = 0;
        }
        const need = want + frames;
        if (this._pend.length !== planes.length || this._pend[0].length < need) {
            const keep = this._pendFrames;
            this._pend = planes.map((_, c) => {
                const a = new Float32Array(need * 2);
                if (keep && this._pend[c]) a.set(this._pend[c].subarray(0, keep));
                return a;
            });
        }
        if (!this._pendFrames) {
            this._pendRate = sampleRate;
            this._pendCapture = captureMs;
        }
        for (let c = 0; c < planes.length; c++) {
            this._pend[c].set(planes[c].subarray(0, frames), this._pendFrames);
        }
        this._pendFrames += frames;
        if (this._pendFrames < want) return null;
        const n = this._pendFrames;
        this._pendFrames = 0;
        // Read straight into an AudioBuffer by the caller before the next
        // packet arrives, so handing out the shared arrays is safe.
        return { planes: this._pend.map((a) => a.subarray(0, n)), frames: n, captureMs: this._pendCapture };
    }

    /**
     * The receiver's audio as a MediaStreamTrack, for on-device speech
     * recognition — or null before there is an audio graph, or in a browser
     * that cannot make one.
     *
     * Web Speech's recogniser takes its audio as a track (`start(track)`), and
     * the only way to turn this graph into one is a stream destination. Where
     * it hangs is the point of the method: off `preFader`, after the noise
     * stage and the filters but before volume, mute and the duck. Transcription
     * is exactly the feature someone uses with the receiver muted — reading the
     * captions in a quiet room — and reading the transcript aloud ducks the
     * receiver, so a feed taken after either would go silent the moment it was
     * needed and the recogniser would hear nothing at all. The recorder's tap
     * is after the fader, which is why this is not that.
     *
     * Mono and explicit: the stream is a duplicated pair on every voice mode,
     * and the recogniser would only downmix it again.
     *
     * Built lazily and held until releaseRecognitionTrack: a destination node
     * keeps a branch of the graph rendering for nobody. Calling again returns
     * the same track. A rate change rebuilds the context, and nodes do not
     * survive that, so a held feed is rebuilt with it and the new track is
     * announced as a `recognitiontrack` event — the old one belongs to a closed
     * context and would carry silence for ever without ending.
     */
    recognitionTrack() {
        this.recognitionWanted = true;
        if (!this.recognition || this.recognition.epoch !== this.contextEpoch) {
            this._buildRecognition();
        }
        return this.recognition ? this.recognition.track : null;
    }

    /** Stop feeding the recogniser and take its branch out of the graph. */
    releaseRecognitionTrack() {
        this.recognitionWanted = false;
        this._dropRecognition();
    }

    _dropRecognition() {
        const r = this.recognition;
        this.recognition = null;
        if (!r) return;
        try { r.source.disconnect(r.dest); } catch (e) { /* context gone */ }
        try { r.track.stop(); } catch (e) { /* already ended */ }
    }

    _buildRecognition() {
        this._dropRecognition();
        const ctx = this.ctx;
        if (!ctx || !this.preFader || typeof ctx.createMediaStreamDestination !== 'function') return;
        let dest;
        try {
            dest = ctx.createMediaStreamDestination();
            dest.channelCount = 1;
            dest.channelCountMode = 'explicit';
        } catch (e) {
            return;
        }
        const tracks = dest.stream && typeof dest.stream.getAudioTracks === 'function'
            ? dest.stream.getAudioTracks()
            : [];
        if (!tracks.length) return;
        this.preFader.connect(dest);
        this.recognition = { epoch: this.contextEpoch, source: this.preFader, dest, track: tracks[0] };
    }

    _rebuildRecognition() {
        this._buildRecognition();
        if (this.recognition) this.emit('recognitiontrack', this.recognition.track);
    }

    /**
     * Where something else's audio joins the receiver's on its way out.
     *
     * The last node of the graph, after the duck: whatever is connected here
     * goes wherever the receiver's own audio goes — the context's device, the
     * element a chosen device or Media Session needs (see _applyOutput) — and is
     * silenced with it when an outside stream has taken over playback, without
     * being ducked along with it. The IQ demod panel's voices end here unless
     * one has been given a device of its own. A new one with every context.
     */
    get outputBus() {
        return this.local || null;
    }

    /**
     * Where the extra VFOs' voices join the output (radio/subReceivers.js).
     *
     * Routed exactly as `outputBus` is — same device, same element — but not
     * through it, because that one goes to zero while the Media Session HTTP
     * stream is playing the *main* receiver in its place, and that stream
     * carries nothing of the others. Silenced for TX like the main audio. A
     * new one with every context; the 'context' event says when.
     */
    get subOutput() {
        return this.subBus || null;
    }

    // Ask to be told, once, when audio is next genuinely playing.
    //
    // This exists for Media Session. Chrome builds its media session from real
    // Web Audio output, not from the metadata assignment — so metadata set at
    // the moment the operator flicks the switch attaches to nothing and the OS
    // shows nothing, forever. v1 hit the same wall and answered it the same
    // way, activating from inside its playback loop on the first buffer after
    // enabling (app.js:5612, "Activated with real audio flowing").
    //
    // Armed rather than latched, because "the context was rebuilt" and "the
    // feature was just switched on" both need the same notice, and only the
    // first of those is something the player can see for itself.
    armFlowing() {
        this._flowed = false;
    }

    // Seconds of audio currently queued ahead of the playback clock.
    get queuedSec() {
        if (!this.ctx) return 0;
        return Math.max(0, this.nextPlayTime - this.ctx.currentTime);
    }

    // The capture time of the audio the context is playing right now, Unix ms
    // on the receiver's clock -- or null when that is not known, or when
    // nothing is queued and so nothing is playing.
    //
    // Counted back from the end of the queue: the last sample queued plays in
    // queuedSec, so the queue is running that far behind it. Strictly that is
    // the delay the last sample will have rather than the one playing, and the
    // two differ only across a gap -- the silence re-primed after an underrun,
    // which delays everything behind it by exactly the gap, so it is the right
    // figure to report there too. Everything from here on plays at this delay
    // until the next underrun or drop.
    //
    // Which is why the end is tracked at scheduling and not taken off the
    // socket: a packet dropped for arriving above the ceiling never reaches the
    // queue, and counting it would be out by a packet every time.
    //
    // Read against performance.now() at the same moment, since it advances in
    // real time.
    get captureHead() {
        const q = this.queuedSec;
        if (this.queueEndCaptureMs == null || !(q > 0)) return null;
        return this.queueEndCaptureMs - q * 1000;
    }

    // What the audio hardware adds after that, in seconds.
    //
    // The queue above is the part this client controls; this is the part it
    // cannot — the buffer between the context and the speakers. Reported by
    // Chrome and Firefox as `outputLatency`, an estimate of the real thing;
    // Safari has only `baseLatency`, which is the context's own contribution and
    // an underestimate rather than nothing. Zero where neither exists, so a
    // total built on this is never worse than the queue alone.
    get outputLatencySec() {
        if (!this.ctx) return 0;
        const out = this.ctx.outputLatency;
        if (Number.isFinite(out) && out > 0) return out;
        const base = this.ctx.baseLatency;
        return Number.isFinite(base) && base > 0 ? base : 0;
    }

    destroy() {
        if (this.decoder) {
            try { this.decoder.free(); } catch (e) { /* ignore */ }
            this.decoder = null;
        }
        this._releaseOutputElement();
        this.releaseRecognitionTrack();
        if (this.ctx) {
            this.ctx.close().catch(() => {});
            this.ctx = null;
        }
    }
}
