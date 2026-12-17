// Audio WebSocket client (/ws).
//
// Wire format, requested as `format=opus&version=3`:
//
//   binary frame: [timestamp u64][sampleRate u32][channels u8]
//                 [basebandPower f32][noisePower f32][opus payload...]
//   text frame:   JSON control messages (status / error / pong / agc_state ...)
//
// The other format the server offers is `pcm-zstd`, lossless 16-bit PCM at
// roughly two to three times the bandwidth depending on the mode and on what is
// on the frequency,
// which the operator can ask for from the Audio panel. Its frames are shaped
// differently: protocol version 4 decodes them in pcm-v4.js, and the version 3
// form is still read by pcm-stream.js. The format is fixed in the connect URL —
// there is no command for it — so changing it means reopening the socket.
//
// The server falls back to JSON `audio` messages (base64 PCM) when Opus is
// unavailable; that path is handled too so the UI still works on such a server.

import { PACKET_MS_EFFICIENCY, PACKET_MS_LATENCY, SQUELCH_SENTINEL, isWideIQ, marginFromSlider } from './constants.js';
import { Emitter } from './emitter.js';
import { failureKind } from '../lib/connectFailure.js';
import { PCMStreamDecoder, isZstdFrame } from './pcm-stream.js';
import { PCMv4StreamDecoder, OpusV4HeaderDecoder, isV4Frame, opusDurationSec } from './pcm-v4.js';
import { PCMv4WasmStreamDecoder, loadPCMv4Wasm } from './pcm-v4-wasm.js';
import { addServerTimeSample } from './serverClock.js';
import {
    HANDSHAKE_TIMEOUT_MS, abandon, checkSocket, reviveOnWake,
} from './socket-health.js';
import {
    connectionCheck, frameSize, getBypassPassword, getSessionId, setServerSessionId, wsBase,
} from './session.js';

// Protocol version asked for at connect.
//
// Version 3 differed from 2 only in the second signal-quality field: it carries
// the noise power inside the demodulator passband rather than radiod's density
// N0 in dBFS/Hz. That is what makes `basebandPower - noisePower` an SNR in dB —
// on version 2 the same subtraction yields S/N0 in dB·Hz, reading about 34 dB
// high on a 2.65 kHz filter and shifting whenever the filter width changed.
//
// Version 4 replaces the zstd wrapper on the lossless path with a predictive
// codec, and the fixed 37-byte header with one that carries only what changed.
// Measured against the same receiver: USB 26.6 -> 12.2 kB/s, IQ 12k 50.7 ->
// 34.3, IQ 48k 199.6 -> 140.4, and a squelched session 2.90 -> 0.49. Opus
// frames are untouched by it. See pcm-v4.js.
//
// A server too old for this refuses the connection outright rather than
// serving version 1 silently, which is what it used to do — so there is no
// half-working state to detect here.
const PROTOCOL_VERSION = 4;

// Version 2/3 header: timestamp(8) sampleRate(4) channels(1) power(4) noise(4).
const HEADER_BYTES = 21;

// The version 4 IQ profiles: 0 is the complex predictor, 2 the same with the
// reduced-depth shift. Profile 1, demodulated audio, stays on the JavaScript
// decoder. The profile is the low three bits of the byte after the magic.
const V4_PROFILE_MASK = 0x07;
function isV4IQProfile(id) { return id === 0 || id === 2; }

// The WebAssembly decoder for IQ (pcm-v4-wasm.js), bit for bit the JavaScript
// one at a quarter of the cost with SIMD -- on iq384 that is 8% of a core
// against 2%, on the thread that also draws the spectrum. Compiled once, as
// soon as this file loads, so that it is ready long before anybody has tuned
// to IQ: about 16 kB, a few milliseconds.
//
// Until it is ready, and wherever it cannot load at all (no WebAssembly, or a
// Content-Security-Policy without 'wasm-unsafe-eval'), IQ decodes in
// JavaScript exactly as before. Nothing waits on it.
let wasmRuntime = null;
loadPCMv4Wasm().then((rt) => { wasmRuntime = rt; }, () => {});

export class AudioConnection extends Emitter {
    /**
     * @param {{vfo?: number, primary?: boolean}} [opts]
     *   `vfo` is which of the session's audio streams this is: 0 the main one,
     *   1.. the extra VFOs listened to alongside it (radio/subReceivers.js).
     *   `primary` false marks one of those extras. A secondary is a lesser
     *   thing on the server — it lives on the main stream's session id and is
     *   reaped when that has gone — and it must not claim the session as its
     *   own here either: the server id in its `status` is its own session's,
     *   and /stats hoists the listener row matching the *main* one. Left to
     *   write it, the last secondary to connect would make somebody else's row
     *   look like yours. See setServerSessionId.
     */
    constructor({ vfo = 0, primary = true } = {}) {
        super();
        this.vfo = Math.max(0, Math.floor(Number(vfo)) || 0);
        this.primary = primary !== false;
        this.ws = null;
        this.state = 'idle';        // idle | connecting | open | reconnecting | rejected
        this.params = null;         // last successful connect params, for reconnect
        // 'opus' | 'pcm-zstd'. Kept off `params` because it is not part of the
        // tuning, and on the instance so a reconnect keeps it without the
        // caller having to remember.
        this.format = 'opus';
        // Reduced-depth IQ request in dB, or 0 for lossless. Like `format` it
        // rides on the instance so a reconnect keeps it, but unlike `format` it
        // can also be moved on a live socket -- see setMinMargin.
        this.minMargin = 0;
        // How much audio each binary message carries, in ms: 60 (efficiency,
        // the default) or 20 (latency). Rides on the instance like minMargin,
        // and can be moved on a live socket the same way -- see setPacketMs.
        this.packetMs = PACKET_MS_EFFICIENCY;
        this.pcm = new PCMStreamDecoder();
        // Version 4's decoder is stateful in a way version 3's is not: its
        // predictor carries the adaptation of every sample decoded so far. It
        // lives and dies with the socket for that reason, and reset() below is
        // what makes a reconnect a clean start rather than a desynchronised
        // one.
        this.pcmV4 = new PCMv4StreamDecoder();
        // IQ goes to the WebAssembly decoder instead, made the first time it is
        // needed. Which of the two a stream is on is decided where the stream
        // can change hands without losing anything; see _v4DecoderFor.
        this.pcmV4Wasm = null;
        this.v4Current = null;
        this.v4IQ = null;
        // What decoded the last version 4 packet -- 'js', 'wasm-simd' or
        // 'wasm-scalar' -- for the Stats panel. Not in v4Stats, whose every
        // field the panel subtracts as a counter.
        this.v4Decoder = null;
        // Opus headers are change-tracked from version 4 on, so this carries
        // forward whatever the last frame did not repeat. Same lifecycle as the
        // decoders above: one per socket, reset on reconnect.
        this.opusV4 = new OpusV4HeaderDecoder();
        this.closedByUser = false;
        // Whether the socket in hand ever reached open. This endpoint says most
        // of what it has to say *after* the upgrade — see _onMessage — but the
        // ban middleware and a malformed id are answered before it, and a
        // browser reports a refused upgrade as a bare 1006 with no status and no
        // reason, indistinguishable from the network dropping. See _onClose.
        this.opened = false;
        // A connect that has not reached `new WebSocket` yet, because it is
        // still waiting on /connection. Without it a second connect() during
        // that await opens a second socket and orphans the first — see the
        // guard in connect(), and socket-health.js for what an orphan costs.
        this.opening = false;
        // Set when there is reason to think the server has forgotten this id,
        // and consumed by the next connect() as one re-registration. Not a
        // standing flag: it is cleared as it is spent, so a retry that fails the
        // same way asks again and a retry that succeeds never asks at all.
        this.needsRegistration = false;
        this.attempts = 0;
        this.maxAttempts = 12;
        this.reconnectTimer = null;
        // When the socket in hand was created, and when it last heard anything.
        // Both are read by socket-health.js: the first bounds the handshake, the
        // second is what a probe watches for an answer.
        this.openedAt = 0;
        this.lastRxAt = 0;
        this.handshakeTimer = null;
        this._probeTimer = null;
        reviveOnWake(this);
        // Bytes taken off this socket, ever. Cumulative and never reset, so a
        // reader only has to take deltas — see the Receiver info panel, which
        // is the only thing that looks at it.
        this.bytesIn = 0;
        // What the version 4 lossless path has carried, ever: the bytes it took
        // against what the same samples would have been as raw 16-bit PCM, the
        // packets by how they were coded, and the time spent decoding them.
        // Cumulative like bytesIn and for the same reason — the Stats panel
        // takes deltas and averages them, and is the only thing that looks.
        this.v4Stats = {
            raw: 0, coded: 0, rice: 0, silent: 0, escape: 0, decodeMs: 0,
        };
        // The same first two figures for version 4 Opus, so the Stats panel can
        // say what Opus is saving on the same terms. `raw` is worked out from
        // the frame duration the TOC byte declares. The decode time is the
        // player's, because that is where Opus is decoded: AudioPlayer.opusStats.
        this.opusStats = { raw: 0, coded: 0, packets: 0 };
        // performance.now() of every ping not yet answered, oldest first. The
        // socket is ordered and a pong answers nothing but a ping, so the next
        // pong is the oldest ping's -- no id has to travel. Per socket, since a
        // ping on a socket that died is never answered.
        this.pingsOut = [];
        // How far behind capture the audio is arriving, as performance.now()
        // at arrival less the capture time of the packet's last sample. Not an
        // age until radio/serverClock.js says how the two clocks line up; kept
        // in this form so that is one addition when read rather than a clock
        // estimate per packet. Averaged over whole seconds -- see _noteArrival.
        this.arrival = { start: 0, sum: 0, n: 0, lag: null };
        // How the server last refused us, held only from the error message to
        // the close that follows it — see _onMessage and _onClose.
        this.lastFailure = null;
    }

    get connected() {
        return this.ws && this.ws.readyState === WebSocket.OPEN;
    }

    // Takes effect on the next connect: the server reads the format from the
    // URL and never changes it for the life of a socket.
    setFormat(format) {
        this.format = format === 'pcm-zstd' ? 'pcm-zstd' : 'opus';
        return this.format;
    }

    // Reduced-depth IQ: how far under the band's own noise floor the
    // quantisation floor is held, in dB. 0 is lossless.
    //
    // Unlike the format this costs no reconnect. The depth is chosen per packet
    // and the shift already travels in every packet, so the server applies a new
    // margin to the next one; when the socket is down it is simply carried into
    // the next connect URL.
    setMinMargin(dB) {
        // marginFromSlider rather than clampMargin, so anything at or above the
        // lossless position means lossless. Clamping instead would turn a
        // request for the top of the scale into 60 dB -- a lossy setting, where
        // the caller asked for none at all.
        this.minMargin = marginFromSlider(dB);
        // Unconditionally, like every other command here: send() is already the
        // one place that knows whether the socket can take a message, and a
        // second check against `state` is a second thing to get wrong. When the
        // socket is down the value simply rides the next connect URL instead.
        this.send({ type: 'set_min_margin', min_margin: this.minMargin });
        return this.minMargin;
    }

    // Packet length: 60 ms sends a third as many messages as 20, which is
    // most of what a listener costs the server to send, for up to 40 ms more
    // delay. Anything but 20 is taken as 60.
    //
    // No reconnect: the server batches from the next block. A server that
    // predates packet_ms ignores it and goes on sending 20 ms, which plays
    // exactly as before, since every packet's length is read from the packet
    // (the Opus TOC, or the PCM v4 sample count) and never assumed.
    setPacketMs(ms) {
        this.packetMs = ms === PACKET_MS_LATENCY ? PACKET_MS_LATENCY : PACKET_MS_EFFICIENCY;
        this.send({ type: 'set_packet_ms', packet_ms: this.packetMs });
        return this.packetMs;
    }

    async connect(params) {
        this.closedByUser = false;
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        // One socket per connection, always. `ws` is not assigned until after
        // the await below, so without this a second caller during the check
        // opens a second socket and the first is orphaned — silenced by
        // superseded(), never closed, and left in CONNECTING for ever if the
        // handshake had not landed yet. Two clicks on the power button, or the
        // idle watch resuming while a wake is already in flight, was enough.
        //
        // Before `params` is recorded, deliberately: the socket that is already
        // up is tuned to the old ones, and they are what a reconnect has to come
        // back to. The reconnect timer above is still cleared first — a caller
        // asking for a connection now should not be left waiting out a backoff.
        if (this.ws || this.opening) return true;
        this.opening = true;
        this.params = { ...params };
        // Whatever the last session announced does not describe this one.
        this._resetDecoders();

        // Spent here, whatever the check then answers: a re-registration that
        // was refused is not one to make again on the next attempt, and the
        // refusal itself is what settles whether there is a next attempt.
        const reregister = this.needsRegistration;
        this.needsRegistration = false;
        if (reregister) {
            this.emit('reregister', { message: 'Registering this session with the receiver again' });
        }
        const check = await connectionCheck({ reregister });
        // Cleared the moment the await is over and before anything can return,
        // so every path out of here leaves the flag matching reality: from here
        // down either a socket is assigned or there is none.
        this.opening = false;
        // Somebody let go while the check was in flight — powerOff, or the idle
        // watch stopping the receiver. Without this the socket opens anyway:
        // disconnect() has already closed a socket that did not exist yet and
        // set closedByUser on a connection that is about to clear it, so a
        // receiver that was stopped comes up streaming. The DX cluster socket
        // has always had this check.
        if (this.closedByUser) return false;
        if (!check.allowed) {
            // Three answers, not two — see lib/connectFailure.js. The /maximum/
            // test that used to live here read "rate limit exceeded" and "your
            // session has been terminated" as the same thing as a ban, so the
            // socket gave up permanently on a refusal that clears itself in
            // seconds, and the page had to be reloaded to get any audio at all.
            const fail = failureKind(check.reason, check.status);
            this._setState('rejected');
            this.emit('error', {
                kind: 'rejected', failure: fail, message: check.reason, status: check.status,
            });
            if (fail === 'retry') this._scheduleReconnect();
            return false;
        }

        const q = new URLSearchParams({
            frequency: String(Math.round(params.frequency)),
            mode: params.mode,
            bandwidthLow: String(Math.round(params.bandwidthLow)),
            bandwidthHigh: String(Math.round(params.bandwidthHigh)),
            user_session_id: getSessionId(),
            format: this.format,
            version: String(PROTOCOL_VERSION),
        });
        // A wide IQ preset keeps the preset's own edges. The server ignores
        // them here, but refuses a tune that carries them — see tune().
        if (isWideIQ(params.mode)) {
            q.delete('bandwidthLow');
            q.delete('bandwidthHigh');
        }
        // Omitted entirely when lossless, so the request looks exactly as it did
        // before the mode existed.
        if (this.minMargin > 0) q.set('min_margin', String(this.minMargin));
        // Omitted at 20 ms, which is what the server sends unasked.
        if (this.packetMs !== PACKET_MS_LATENCY) q.set('packet_ms', String(this.packetMs));
        // Only when it is not the main stream, so the main stream's URL is
        // exactly what it always was.
        if (this.vfo > 0) q.set('vfo', String(this.vfo));
        // A secondary is gated from its first packet. The main stream replays
        // its gate as a command on open, and a few hundred milliseconds of
        // unsquelched noise on connect is tolerable for one stream; for three
        // VFOs coming up together it is a burst of hiss in both ears.
        if (!this.primary && this.lastGate && this.lastGate.minSnr != null
            && this.lastGate.minSnr !== SQUELCH_SENTINEL) {
            q.set('min_snr', String(this.lastGate.minSnr));
        }
        const password = getBypassPassword();
        if (password) q.set('password', password);

        this._setState('connecting');
        let ws;
        try {
            ws = new WebSocket(`${wsBase()}/ws?${q}`);
        } catch (err) {
            this.emit('error', { kind: 'open-failed', message: String(err) });
            this._scheduleReconnect();
            return false;
        }
        ws.binaryType = 'arraybuffer';
        this.ws = ws;
        this.pingsOut = [];
        this.arrival = { start: 0, sum: 0, n: 0, lag: null };
        this.opened = false;
        this.openedAt = Date.now();
        this.lastRxAt = this.openedAt;
        // Nothing else in this client can see an upgrade that is never answered.
        // The whole reconnect machinery hangs off onclose, and a socket that
        // never opens never closes, so without a deadline the connection waits
        // for an event that is not coming — which is what leaves the row in
        // devtools Pending with no status and the page waiting on audio for
        // ever. See socket-health.js.
        clearTimeout(this.handshakeTimer);
        this.handshakeTimer = setTimeout(() => {
            this.handshakeTimer = null;
            if (this.ws !== ws || this.opened) return;
            this._revive('handshake');
        }, HANDSHAKE_TIMEOUT_MS);

        // Events from a socket that has since been replaced. Closing is not
        // instant — the handshake outlives the call — so a close-then-connect
        // (changing the audio format, or powering off and straight back on)
        // can land the old socket's close event after the new one is live,
        // where `this.ws = null` in _onClose would leave a connected stream
        // that send() refuses to write to. A plain disconnect leaves this.ws
        // null and still goes through, so nothing else changes.
        const superseded = () => this.ws && this.ws !== ws;

        ws.onopen = () => {
            if (superseded()) return;
            this.opened = true;
            clearTimeout(this.handshakeTimer);
            this.handshakeTimer = null;
            // The reconnect budget is deliberately *not* refilled here. The
            // server upgrades the socket before it decides whether it will have
            // us — the session is created afterwards — so a refusal arrives as
            // open-then-error-then-close, and clearing the count on the open
            // event reset the backoff on exactly the failure it exists for. A
            // rate-limited client then retried once a second for as long as the
            // page was up. _onMessage refills it instead, on the first packet:
            // audio arriving is proof rather than promise.
            this._setState('open');
            this.emit('open');
            // The server sends no unsolicited status for binary audio formats,
            // so ask for one — the UI should reflect what the server actually
            // tuned, not only what we requested.
            this.send({ type: 'get_status' });
            // No keepalive timer. Every message touches the session server
            // side, ping included, so a timer here would make the session
            // immortal and the operator's slot unreclaimable. The idle watch
            // pings on activity instead — see radio/idle.js.
        };
        ws.onmessage = (ev) => { if (!superseded()) this._onMessage(ev); };
        ws.onerror = () => {
            if (superseded()) return;
            this.emit('error', { kind: 'socket', message: 'audio socket error' });
        };
        ws.onclose = (ev) => { if (!superseded()) this._onClose(ev); };
        return true;
    }

    disconnect() {
        this.closedByUser = true;
        this.opening = false;
        this._disarm();
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        if (this.ws) {
            try { this.ws.close(1000, 'client'); } catch (e) { /* ignore */ }
        }
        this.ws = null;
        this._setState('idle');
    }

    // Is the socket still there? Asked by socket-health.js when the page comes
    // back from being hidden, asleep or offline, and never on a timer.
    checkAlive(timers) {
        return checkSocket(this, timers);
    }

    // Keepalive, sent when the operator does something rather than on a timer —
    // see radio/idle.js for why that distinction is the whole point.
    //
    // The pong carries the server's clock, which is the only way this page
    // measures its own against it -- see radio/serverClock.js. That rides on
    // pings sent for their own reason and never adds one.
    ping() {
        const sent = performance.now();
        if (!this.send({ type: 'ping' })) return false;
        this.pingsOut.push(sent);
        // Bounded, in case a server that never answers is followed by one that
        // does: a stale entry would pair every later pong with the wrong ping.
        if (this.pingsOut.length > 8) this.pingsOut.shift();
        return true;
    }

    // The last second's average arrival lag, in ms on performance.now() --
    // add serverClock()'s theta for an age. Null before a second of timed
    // packets, and once they have stopped: a figure from before the stream
    // stopped is not one about the stream now.
    get arrivalLag() {
        const a = this.arrival;
        if (a.lag == null || performance.now() - a.start > 3000) return null;
        return a.lag;
    }

    // Arrival lag per packet, averaged over a second and published a second at
    // a time. Per packet it jitters by however bursty the delivery is -- radiod
    // sends in bursts, and the network adds its own -- and a readout sampling
    // one packet a second would print that jitter as the figure.
    _noteArrival(captureMs, durSec) {
        if (captureMs == null) return;
        const now = performance.now();
        const a = this.arrival;
        a.sum += now - (captureMs + durSec * 1000);
        a.n += 1;
        if (now - a.start >= 1000) {
            a.lag = a.sum / a.n;
            a.start = now;
            a.sum = 0;
            a.n = 0;
        }
    }

    send(msg) {
        if (!this.connected) return false;
        this.ws.send(JSON.stringify(msg));
        return true;
    }

    // ---- commands -------------------------------------------------------

    tune({ frequency, mode, bandwidthLow, bandwidthHigh }) {
        const msg = { type: 'tune' };
        if (frequency != null) msg.frequency = Math.round(frequency);
        if (mode != null) msg.mode = mode;
        // Never with a wide IQ preset: websocket.go rejects the *whole* tune
        // when one carries edges, so the mode change would not happen at all.
        // The mode in force counts, not just the one being sent — a retune
        // inside iq96 is still in iq96.
        const wide = isWideIQ(mode != null ? mode : this.params && this.params.mode);
        if (bandwidthLow != null && !wide) msg.bandwidthLow = Math.round(bandwidthLow);
        if (bandwidthHigh != null && !wide) msg.bandwidthHigh = Math.round(bandwidthHigh);
        if (this.params) Object.assign(this.params, { frequency, mode, bandwidthLow, bandwidthHigh });
        return this.send(msg);
    }

    // Squelch. Uses the server-side audio gate rather than radiod's set_squelch,
    // matching v1 — see the note in constants.js. Pass SQUELCH_SENTINEL to
    // disable a threshold; omitted fields are left unchanged by the server.
    setAudioGate({ minSnr, minPower } = {}) {
        const msg = { type: 'set_audio_gate' };
        if (minSnr != null) msg.min_snr = minSnr;
        if (minPower != null) msg.min_power = minPower;
        if (msg.min_snr == null && msg.min_power == null) return false;
        // Remembered so a reconnect can restore the gate — a fresh session
        // starts with both thresholds disabled.
        this.lastGate = { minSnr, minPower };
        return this.send(msg);
    }

    setAGC(params) {
        return this.send({ type: 'set_agc', ...params });
    }

    requestAGC() {
        return this.send({ type: 'get_agc' });
    }

    setDSP(filter, enabled, params) {
        return this.send({ type: 'set_dsp', filter, enabled, params: params || {} });
    }

    // Adjusts parameters of the running filter without restarting it. Only
    // valid while a DSP insert is active.
    setDSPParams(params) {
        if (!params || Object.keys(params).length === 0) return false;
        return this.send({ type: 'set_dsp_params', params });
    }

    // Asks for the filter list and each filter's parameter schema.
    requestDSPFilters() {
        return this.send({ type: 'get_dsp_filters' });
    }

    setMuted(muted) {
        return this.send({ type: 'set_mute', muted });
    }

    // ---- internals ------------------------------------------------------

    _setState(state) {
        if (this.state === state) return;
        this.state = state;
        this.emit('state', state);
    }

    // Timers that belong to the socket in hand rather than to the connection.
    _disarm() {
        clearTimeout(this.handshakeTimer);
        clearTimeout(this._probeTimer);
        this.handshakeTimer = null;
        this._probeTimer = null;
    }

    // Let go of a socket that is not going to say anything for itself: a
    // handshake nothing answered, or one that was open when the machine went to
    // sleep and is half-open now. Neither will ever fire an event, so the close
    // is reported here — _onClose cannot run, because abandon() detaches the
    // handlers first, and it must: a browser that does eventually notice the
    // dead connection would otherwise land a close on whatever socket has
    // replaced this one by then.
    _revive(reason) {
        const ws = this.ws;
        if (!ws) return;
        this._disarm();
        abandon(ws);
        this.ws = null;
        this.opened = false;
        if (this.primary) setServerSessionId(null);
        this.emit('close', { code: 1006, reason, failure: null });
        if (this.closedByUser) {
            this._setState('idle');
            return;
        }
        this._scheduleReconnect();
    }

    _onMessage(ev) {
        // Any frame at all, including the pong below: what this timestamp is
        // for is answering "did the server say anything", not "was it useful".
        this.lastRxAt = Date.now();
        this.bytesIn += frameSize(ev.data);
        if (ev.data instanceof ArrayBuffer) {
            this._onBinary(ev.data);
            this.attempts = 0;
            return;
        }
        let msg;
        try {
            msg = JSON.parse(ev.data);
        } catch (err) {
            return;
        }
        if (msg.type === 'error') {
            // The server upgrades the socket and only then decides whether it
            // will have us — a session it has already reclaimed, a creation
            // rate limit — so a refusal arrives here rather than as a failed
            // handshake, and is followed by a close. Remembered so _onClose
            // knows whether that close is worth retrying: by itself it looks
            // like any other, and the clean code the server sends with it used
            // to mean "the operator asked for this" and stop everything.
            this.lastFailure = failureKind(msg.error, msg.status);
            this.emit('error', {
                kind: 'server', failure: this.lastFailure, message: msg.error, status: msg.status,
            });
            return;
        }
        if (msg.type === 'pong') {
            const sent = this.pingsOut.shift();
            // An older server sends a bare pong; the ping is still spent.
            if (sent != null && msg.serverTimeNs > 0) {
                addServerTimeSample(sent, performance.now(), msg.serverTimeNs / 1e6);
            }
            return;
        }
        // The server's own id for this session. Nothing here needs it, but
        // /stats does — see setServerSessionId.
        if (msg.type === 'status' && msg.sessionId && this.primary) setServerSessionId(msg.sessionId);
        if (msg.type === 'audio' && msg.data) {
            // JSON PCM fallback: base64 signed 16-bit little-endian.
            const raw = atob(msg.data);
            const bytes = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
            const pcm = new Int16Array(bytes.buffer);
            const channels = msg.channels || 1;
            const frames = Math.floor(pcm.length / channels);
            const planes = [];
            for (let c = 0; c < channels; c++) {
                const plane = new Float32Array(frames);
                for (let i = 0; i < frames; i++) plane[i] = pcm[i * channels + c] / 32768;
                planes.push(plane);
            }
            // Same proof as a binary frame, on the JSON fallback path — a
            // server with no Opus encoder must not be left on a backoff that
            // only the binary path can clear.
            this.attempts = 0;
            this.emit('pcm', { planes, sampleRate: msg.sampleRate || 12000, channels });
            return;
        }
        this.emit('message', msg);
    }

    _onBinary(buffer) {
        // Three shapes arrive here, and the frame itself has to say which it
        // is: the server picks the format PER PACKET, so a session negotiated
        // as Opus receives PCM the moment it tunes to IQ, and one that asked
        // for Opus from a server built without libopus receives PCM always.
        //
        // Both PCM magics are four bytes, which is not decoration: an Opus
        // frame begins with a timestamp, so the magic width is a false
        // positive rate. Two bytes would mistake one Opus frame in 65536 —
        // about one a minute at IQ packet rates, each one a click.
        if (isV4Frame(buffer)) {
            this._onPCMv4Binary(buffer);
            return;
        }
        if (this.format === 'pcm-zstd' || isZstdFrame(buffer)) {
            this._onPCMBinary(buffer);
            return;
        }

        // Opus. From version 4 the header is variable-length and carries only
        // what changed, so where the Opus packet starts has to be parsed rather
        // than assumed -- the fixed 21-byte offset below is the version 2 and 3
        // layout, and slicing at it would feed the decoder eight bytes of audio
        // as though they were metadata.
        if (PROTOCOL_VERSION >= 4) {
            const h = this.opusV4.decode(buffer);
            if (!h) return;
            this.emit('quality', h.signal);
            const data = new Uint8Array(buffer, h.bodyOffset);
            const sec = opusDurationSec(data);
            this._noteArrival(h.captureMs, sec);
            const st = this.opusStats;
            st.raw += Math.round(sec * h.sampleRate) * (h.channels || 1) * 2;
            st.coded += buffer.byteLength;
            st.packets++;
            this.emit('opus', {
                data,
                sampleRate: h.sampleRate,
                channels: h.channels,
                captureMs: h.captureMs,
            });
            return;
        }

        // The header layout is fixed by the version we request at connect time,
        // so it can be parsed unconditionally.
        if (buffer.byteLength <= HEADER_BYTES) return;
        const view = new DataView(buffer);
        const sampleRate = view.getUint32(8, true);
        const channels = view.getUint8(12) || 1;

        let basebandPower = view.getFloat32(13, true);
        let noisePower = view.getFloat32(17, true);
        // -999 is the server's "no channel status available" sentinel. On
        // version 3 the noise field is also -999 when radiod has reported no
        // usable filter edges, since N0 without a bandwidth cannot be scaled.
        if (!(basebandPower > -998)) basebandPower = null;
        if (!(noisePower > -998)) noisePower = null;
        this.emit('quality', { basebandPower, noisePower });

        this.emit('opus', {
            data: new Uint8Array(buffer, HEADER_BYTES),
            sampleRate,
            channels,
        });
    }

    // Version 4 lossless frames. Emits exactly what _onPCMBinary does, so
    // everything downstream — the player, the IQ spectrum tap, the browser-side
    // demodulator — is unaware of which version produced it.
    _onPCMv4Binary(buffer) {
        const t0 = performance.now();
        const dec = this._v4DecoderFor(buffer);
        const frame = dec.decode(buffer);
        if (!frame) return;
        this.v4Decoder = dec === this.pcmV4 ? 'js' : dec.backend;
        const st = this.v4Stats;
        st.decodeMs += performance.now() - t0;
        st.raw += frame.samples * 2;
        st.coded += buffer.byteLength;
        st[frame.kind]++;
        if (frame.signal) this.emit('quality', frame.signal);
        this.attempts = 0;
        const frames = frame.planes.length ? frame.planes[0].length : 0;
        this._noteArrival(frame.captureMs, frame.sampleRate ? frames / frame.sampleRate : 0);
        this.emit('pcm', {
            planes: frame.planes,
            sampleRate: frame.sampleRate,
            channels: frame.channels,
            captureMs: frame.captureMs,
        });
    }

    // Every per-socket decoder back to a clean start, and no stream in hand, so
    // the next socket's first packet picks its decoder afresh.
    _resetDecoders() {
        this.pcm.reset();
        this.pcmV4.reset();
        if (this.pcmV4Wasm) this.pcmV4Wasm.reset();
        this.v4Current = null;
        this.v4IQ = null;
        this.opusV4.reset();
    }

    // Which decoder takes this packet: the WebAssembly one for IQ when it has
    // loaded, the JavaScript one otherwise.
    //
    // Both are stateful -- the predictor carries every sample so far -- so a
    // stream can only change hands where neither side's state carries over.
    // That is the first packet after reset(), and a change between IQ and
    // audio on the live socket (a tune from usb to iq, say). The second is
    // safe because the server goes through the same boundary: the profile
    // follows the channel count, a new profile rebuilds its predictor from
    // cold (pcm_v4_stream.go), and a new channel count forces a full header --
    // metadata, absolute timestamp, sample count and signal quality
    // (pcm_v4_header.go, needsResync). So a freshly reset decoder reads that
    // packet exactly as the one in hand would have.
    //
    // A periodic resynchronisation is NOT such a point: it re-sends the header
    // but the predictor runs on through it. So a module that finishes loading
    // part way through an IQ stream waits for the next boundary, and the
    // stream finishes in JavaScript. Profiles 0 and 2 (the reduced-depth
    // shift, moved on a live socket by setMinMargin) are both IQ and stay on
    // one decoder, which follows a change between them itself.
    _v4DecoderFor(buffer) {
        if (buffer.byteLength < 5) return this.v4Current || this.pcmV4;
        const iq = isV4IQProfile(new Uint8Array(buffer, 4, 1)[0] & V4_PROFILE_MASK);
        if (this.v4Current && iq === this.v4IQ) return this.v4Current;
        let want = this.pcmV4;
        if (iq && wasmRuntime) {
            if (!this.pcmV4Wasm) {
                try {
                    this.pcmV4Wasm = new PCMv4WasmStreamDecoder(wasmRuntime);
                } catch (e) {
                    // The module could not give this connection a codec; it
                    // keeps the JavaScript decoder.
                }
            }
            if (this.pcmV4Wasm) want = this.pcmV4Wasm;
        }
        // Reset only on a change of hands: a decoder staying in place follows
        // the profile change itself, exactly as it did before there was a
        // choice, and one coming in may hold a stream from before.
        if (this.v4Current && want !== this.v4Current) want.reset();
        this.v4Current = want;
        this.v4IQ = iq;
        return want;
    }

    // Lossless frames, decoded into the same planar floats the JSON fallback
    // produces so the player has one PCM entry point rather than two.
    _onPCMBinary(buffer) {
        const frame = this.pcm.decode(buffer);
        if (!frame) return;
        // Only a full header carries it, and every packet in the modes v2
        // offers has one — but a minimal header must leave the meters showing
        // the last reading rather than blanking them.
        if (frame.signal) this.emit('quality', frame.signal);
        this.emit('pcm', {
            planes: frame.planes,
            sampleRate: frame.sampleRate,
            channels: frame.channels,
        });
    }

    _onClose(ev) {
        this.ws = null;
        this._disarm();
        // The session it belonged to is gone; a reconnect is given a new one.
        // A secondary never set it, and must not clear the main stream's.
        if (this.primary) setServerSessionId(null);
        const failure = this.lastFailure;
        this.lastFailure = null;
        const opened = this.opened;
        this.opened = false;
        this.emit('close', { code: ev.code, reason: ev.reason, failure });
        if (this.closedByUser) {
            this._setState('idle');
            return;
        }
        // A refusal the server explained a moment ago settles it, whatever code
        // it closed with. This is the case that reads as "the audio just stopped
        // and never came back": the server sends its error and then closes
        // cleanly, and a clean code was taken as the operator having asked to
        // stop — so a rate limit that clears in ten seconds ended the session
        // for good.
        if (failure) {
            // The server does not know this id — because it has forgotten it,
            // not because it has finished with it. One POST under the same id
            // fixes that, and the next attempt makes it. Until this existed the
            // two were one answer, so a receiver that restarted underneath a
            // listener left them looking at a dead page with a notice telling
            // them to press Listen.
            if (failure === 'reregister') this.needsRegistration = true;
            if (failure === 'retry' || failure === 'reregister') this._scheduleReconnect();
            else this._setState('idle');
            return;
        }
        // 1000 and 1001 with nothing said: a deliberate close from the other
        // end, or the page going away. Neither is ours to argue with.
        if (ev.code === 1000 || ev.code === 1001) {
            this._setState('idle');
            return;
        }
        // Nothing was ever open, and nothing was said. A refused upgrade looks
        // exactly like a pulled cable from in here — 1006, no status, no reason
        // — and one of the two is ours to mend, so the next attempt asks
        // /connection which it was. One POST per outage: the flag is spent by
        // that attempt and only set again by another close that never opened.
        if (!opened) this.needsRegistration = true;
        this._scheduleReconnect();
    }

    _scheduleReconnect() {
        if (this.reconnectTimer || !this.params || this.closedByUser) return;
        if (this.attempts >= this.maxAttempts) {
            this._setState('idle');
            // 'identity', not a plea to reload. Twelve failures over two
            // minutes is a session the server is not going to give back, and
            // the answer to that is a new one — which is what the receiver
            // stopping and being started again produces. Telling the operator
            // to reload was the client admitting it had no way back; it has one.
            this.emit('error', {
                kind: 'give-up',
                failure: 'identity',
                message: 'Lost the audio connection and could not get it back.',
            });
            return;
        }
        const delay = Math.min(30000, 1000 * Math.pow(1.6, this.attempts));
        this.attempts++;
        this._setState('reconnecting');
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect(this.params);
        }, delay);
    }
}
