'use strict';

// A TCI server: this receiver, offered to JTDX, WSJT-X, a logger, or anything
// else that speaks Expert Electronics' protocol.
//
// The mirror of tci.js. There, this client is a TCI *client* following a real
// radio; here it is the radio — it answers the handshake, reports the dial, and
// streams the receiver's audio, so software that only knows how to talk to a
// SunSDR can be pointed at a web SDR on the other side of the world.
//
// This is a control surface rather than a radio transport, and the page has a
// registry for exactly that (static/v2/src/controls/surfaces.js). SDR Control
// offers Off / FlexControl / MIDI, all of which a page can open by itself; a
// socket to listen on is not, so this registers itself and the panel renders
// what it asks for.
//
// ── The handshake ─────────────────────────────────────────────────────────
//
// A client connects and says nothing. The server describes itself, reports the
// state of every receiver, and finishes with `ready;` — the order below is the
// one clients/python/tci_server.py sends and which JTDX is known to accept:
//
//     device;  protocol;  receive_only;  trx_count;  channel_count;
//     vfo_limits;  if_limits;  modulations_list;
//     audio_samplerate;  iq_samplerate;
//     per receiver: rx_enable, dds, vfo×2, modulation, split_enable, trx;
//     ready;  start;
//
// Afterwards each side sends changes as they happen, in the same `name:args;`
// form. What arrives that this acts on is `vfo`/`dds` (retune), `if` (the VFO
// again, as an offset from `dds`: what SDC sends for a click), `modulation`
// (mode), and `audio_start`/`audio_stop`.
//
// ── Two receivers, one radio ───────────────────────────────────────────────
//
// `trx_count:2` is a lie of the useful sort, and the Python server tells it
// too: a UberSDR instance is one receiver, but clients written for a SunSDR
// expect a second and some will not start without one. RX1 is declared
// disabled and does nothing. Everything acted on is receiver 0.
//
// ── IQ ─────────────────────────────────────────────────────────────────────
//
// What SDC, ExpertSDR's own panorama clients and CW Skimmer's TCI front end
// actually want: the raw complex baseband, which they draw and decode
// themselves. The receiver has it already — the wide IQ presets (iq48 … iq384)
// stream exactly TCI's four IQ rates — so `iq_start` is a mode change on the
// page, and the samples come down the same audio tap with I on the left and Q
// on the right.
//
//     iq_samplerate:<hz>   picks the width; answered with the rate the client
//                          will really get, which is the widest this session
//                          is allowed that is no wider than it asked for
//     iq_start:0           acknowledged at once; the page then switches (or
//                          asks the operator first — see below), and frames
//                          flow from the moment the receiver is in IQ
//     iq_stop:0            the receiver goes back to the mode it came from
//
// TCI has no way to refuse anything: every command is answered with the state
// as it now stands. So a narrower rate is said with `iq_samplerate`, and a
// refusal — nothing wide allowed, or the operator saying no — with `iq_stop`.
// Every IQ frame's header carries its rate as well, and the first frame at a
// new rate is preceded by `iq_samplerate`, so a client is never left guessing.
//
// The page decides. It knows what this session is allowed, it owns the
// confirmation every route into IQ goes through, and the operator can tick a
// box to let TCI clients switch without being asked. All this server does is
// ask, and believe what the receiver then does.
//
// Receiver 0 only, as with everything else here. While the receiver is in a
// wide IQ mode there is no demodulated audio to give, so `audio_start` sends
// nothing until it leaves.
//
// ── Listening, in IQ ───────────────────────────────────────────────────────
//
// In IQ `dds` and `vfo` part company: one is the centre of the stream, the
// other the signal in it somebody is on. The page has the same two — the
// receiver's frequency, and the VFO selected in its IQ Demodulator panel — so
// while a client takes IQ its VFO 0 and that one are kept together, both ways,
// and so is the mode. A click in SDC is heard here; the VFO dragged here moves
// SDC's marker. The page's side is its `iqtune` command and `iqvfo` topic (API
// 1.11); a page without them is never heard from, and a click is only echoed.
//
// Everything sent that way is numbered, and the page's reports carry the last
// number it had dealt with. A dial being spun is a stream of these, and a
// report of where the VFO was three clicks ago would otherwise drag the
// client's marker back to it.

const { createWsServer } = require('./wsserver.js');

// Not TCI's own 40001: that is where a radio listens, and this client may be a
// TCI client and a TCI server at once — following a rig on 40001 while offering
// this receiver to a logger. The surface's field carries the same default (see
// receiver-preload.js), and the operator can set whatever they like.
const DEFAULT_PORT = 60001;

// What TCI clients expect audio at. The receiver's own rate depends on the
// mode (12 kHz for SSB), so this resamples rather than declaring the true rate:
// WSJT-X and JTDX have 48 kHz assumptions well beyond the handshake, and the
// Python server before this one declared 48 k and resampled to it as well.
const AUDIO_RATE = 48000;

// The most floats in one binary frame, audio or IQ. TCI's stream structure is a
// header and `uint8_t data[16384]` (TCI Protocol 2.1), and SDC takes it at its
// word: longer frames corrupt its heap, and it dies a second or so into the
// stream. The receiver's blocks are up to 60 ms, which is 11520
// floats at 96 kHz and past 4096 even as 48 kHz audio. Even, so I and Q (and
// left and right) are never parted.
const MAX_FRAME_FLOATS = 4096;

// Above this much unwritten audio the client is not keeping up. Roughly two
// thirds of a second at 48 kHz stereo float32 — long enough to ride out a
// scheduler hiccup, short enough that what does arrive is not minutes stale.
const BACKLOG_BYTES = 256 * 1024;

// The same allowance for IQ, in time rather than bytes: half a second of
// whatever rate is flowing. A fixed 256 KB is a sixth of a second at 192 kHz,
// which a busy machine eats in one scheduling hiccup, and dropping whole frames
// from a panorama is a visible stripe.
const IQ_BACKLOG_SEC = 0.5;

// IQ is sent evenly rather than as it arrives. The receiver's blocks are up to
// 60 ms, which at 384 kHz is a dozen frames back to back, and SDC has nowhere
// to put that many: it lights OVF over its waterfall and throws samples away,
// most of the time at that rate. A radio sends a frame as soon as it has one, so
// that is what clients are built for.
//
// This is how much may be waiting to go out before it is hurried along, and
// before it is simply sent: a block early, or two, after a stall.
const IQ_QUEUE_MS = 70;
const IQ_QUEUE_MAX_MS = 200;

// TCI's IQ rates, which are also the receiver's wide IQ presets one for one.
const IQ_RATES = [48000, 96000, 192000, 384000];

// How often a port somebody else has is tried again.
const PORT_RETRY_MS = 2000;

// What clients are told, at least, of how far their VFO may go from the centre.
const IF_LIMIT = 48000;

// How long a burst of IQ commands is given to settle before the page is asked.
// Clients send `iq_samplerate` and `iq_start` back to back, in either order and
// not always in one frame, and asking after each would be two mode changes —
// or two dialogs — for one request.
const IQ_SETTLE_MS = 150;

// How long an iq_stop is held before IQ is really torn down — the dialog
// withdrawn, the receiver put back. A client that stops and starts again
// inside this is carrying on, not leaving, and finds everything as it was.
//
// SDC is why. It restarts IQ whenever it is unhappy: no frames within about a
// second and a half of iq_start (which is all the time an operator gets to
// read a dialog), or a rate it did not ask for. Torn down at once, each
// restart withdrew the dialog and put up a new one, over and over, and a
// switch the operator had just accepted was undone half a second later.
const IQ_LINGER_MS = 3000;

// IQ requests are numbered across every server this process ever runs, not per
// server. Switching the surface off and on makes a new server, and an answer
// still on its way to the old one — on the page's topic, say — must not be
// mistaken for the answer to the new one's first question.
let iqRequests = 0;
const nextIQSeq = () => { iqRequests += 1; return iqRequests; };

// The same for what is sent to the page's IQ VFO, and for the same reason: the
// receiver window outlives this server, and still remembers the last one's.
let iqTunes = 0;
const nextIQTune = () => { iqTunes += 1; return iqTunes; };

/** The wide IQ preset for a TCI rate, or null. */
function iqModeFor(rate) {
    return IQ_RATES.includes(rate) ? `iq${rate / 1000}` : null;
}

/** The rate of a wide IQ preset, or null for anything else (plain `iq` included). */
function iqRateOf(mode) {
    const m = /^iq(48|96|192|384)$/.exec(String(mode || ''));
    return m ? Number(m[1]) * 1000 : null;
}

/**
 * The rate a client asking for `rate` will be given, from the wide IQ modes
 * this session may use.
 *
 * The widest allowed that is no wider than asked — a client asking for 192 kHz
 * on a receiver that offers 96 gets 96 — and failing that the narrowest one
 * offered at all. null when nothing wide is allowed. The page applies the same
 * rule (radio/constants.js grantWideIQ) and has the last word; this copy is so
 * `iq_samplerate` can be answered at once rather than after a round trip.
 */
function grantIQRate(rate, allowedModes) {
    const offered = (Array.isArray(allowedModes) ? allowedModes : [])
        .map(iqRateOf).filter(Boolean).sort((a, b) => a - b);
    if (!offered.length) return null;
    const fits = offered.filter((r) => r <= rate);
    return fits.length ? fits[fits.length - 1] : offered[0];
}

// Modulations, as TCI names them, in each direction.
//
// Deliberately not shared with tci.js: this is the other end of the
// conversation and the tables are not the same one. As a client, tci.js must
// never be *put into* digu or digl — there is no such receiver mode, and
// pretending otherwise would show a mode the operator cannot select. As a
// server it must accept both, because a client's data mode is how WSJT-X and
// JTDX ask for SSB, and refusing it means refusing the software this exists for.
const FROM_CLIENT = {
    usb: 'usb', lsb: 'lsb',
    digu: 'usb', digl: 'lsb',      // data modes are SSB with a convention attached
    cw: 'cwu',
    am: 'am', sam: 'sam',
    nfm: 'nfm', wfm: 'fm',
};
const TO_CLIENT = {
    usb: 'usb', lsb: 'lsb',
    cwu: 'cw', cwl: 'cw',
    am: 'am', sam: 'sam',
    nfm: 'nfm', fm: 'wfm',
};

// And the same two for the page's IQ demodulator, which is what a mode means
// while IQ is flowing. It has DSB, which the receiver does not, and no wide FM;
// its ECSS is synchronous AM on one sideband, so SAM is what TCI can call it.
const IQ_FROM_CLIENT = { ...FROM_CLIENT, dsb: 'dsb', wfm: null };
const IQ_TO_CLIENT = {
    usb: 'usb', lsb: 'lsb',
    cwu: 'cw', cwl: 'cw',
    am: 'am', sam: 'sam', ecss: 'sam', dsb: 'dsb',
    nfm: 'nfm',
};

// Declared to clients. Wider than what maps above, because the list is read as
// "what this radio is capable of" and a client that finds its usual mode
// missing may refuse to work at all; anything unmapped that arrives is simply
// not acted on.
const MODULATIONS = 'am,sam,dsb,lsb,usb,cw,nfm,wfm,digl,digu,spec,drm';

/**
 * Rate conversion, one block at a time.
 *
 * Linear interpolation, which for the 4× upsampling this actually does (12 kHz
 * to 48 kHz) is well-behaved: the images it leaves sit above 6 kHz, an octave
 * clear of anything a 3 kHz SSB channel contains, and every client this feeds
 * filters far below that. A windowed-sinc would be more correct and would cost
 * a dependency and a hundred lines to be inaudibly better.
 *
 * The state that matters is between blocks. Audio arrives in ~440-frame pieces
 * and the output rate does not divide them evenly, so the read position carries
 * over as a fraction and the last frame of each block is held to interpolate
 * against the first of the next. Dropping either — restarting at zero every
 * block — puts a discontinuity in at every boundary, which is a buzz at the
 * block rate rather than a rounding error.
 */
class Resampler {
    constructor(channels = 2) {
        this.channels = channels;
        this.prev = new Float32Array(channels);
        this.pos = 0;          // next output's position, in input frames
        this.primed = false;
    }

    reset() {
        this.prev = new Float32Array(this.channels);
        this.pos = 0;
        this.primed = false;
    }

    /**
     * `input` is interleaved, `frames` long. Returns interleaved output at
     * `outRate`, or `input` itself when the rates already agree.
     */
    process(input, frames, inRate, outRate) {
        if (!frames) return new Float32Array(0);
        if (inRate === outRate) {
            // Straight through, but the held frame still has to be right or a
            // later rate change starts from a stale sample.
            for (let c = 0; c < this.channels; c++) this.prev[c] = input[(frames - 1) * this.channels + c];
            this.primed = true;
            this.pos = 0;
            return input;
        }
        const step = inRate / outRate;
        const ch = this.channels;
        // The first block has no previous frame to interpolate from, so it
        // starts at the first real sample rather than half a step before it.
        if (!this.primed) { this.pos = 0; this.primed = true; }

        // Read positions run from -1 (the held frame) to frames-1 (the last one
        // in this block). Everything past that waits for the next block, which
        // is what makes the output length vary from block to block.
        const last = frames - 1;
        const count = this.pos > last ? 0 : Math.floor((last - this.pos) / step) + 1;
        const out = new Float32Array(count * ch);
        let pos = this.pos;
        for (let n = 0; n < count; n++, pos += step) {
            const i = Math.floor(pos);
            const frac = pos - i;
            for (let c = 0; c < ch; c++) {
                const a = i < 0 ? this.prev[c] : input[i * ch + c];
                const b = i + 1 <= last ? input[(i + 1) * ch + c] : a;
                out[n * ch + c] = a + (b - a) * frac;
            }
        }
        // Carry the read position into the next block's frame of reference, and
        // keep this block's last frame as that block's index -1.
        this.pos = pos - frames;
        for (let c = 0; c < ch; c++) this.prev[c] = input[last * ch + c];
        return out;
    }
}

/**
 * The 64-byte header in front of every audio frame.
 *
 * Sixteen little-endian uint32s, laid out as JTDX's `Data_Stream`
 * (TCITransceiver.hpp). `length` is the number of *floats*, not frames and not
 * stereo pairs — the field is easy to get wrong and a client reading half a
 * buffer hears the audio at double speed.
 */
function audioHeader(receiver, sampleRate, floats) {
    const header = Buffer.alloc(64);
    header.writeUInt32LE(receiver, 0);
    header.writeUInt32LE(sampleRate, 4);
    header.writeUInt32LE(3, 8);            // format: float32
    header.writeUInt32LE(0, 12);           // codec: none
    header.writeUInt32LE(0, 16);           // crc: unused
    header.writeUInt32LE(floats, 20);
    header.writeUInt32LE(1, 24);           // type: RxAudioStream
    return header;                         // 28..63 stay zero — reserved[9]
}

/**
 * The same header in front of an IQ frame.
 *
 * Type 0 is IqStream. `length` counts floats again — I and Q separately, so
 * twice the number of complex samples. Offset 28 is `channels` in TCI 1.9 and
 * later (reserved before it, so older clients ignore it) and is 2 for I and Q,
 * as clients/python/tci_server.py has always sent and CW Skimmer accepts.
 */
function iqHeader(receiver, sampleRate, floats) {
    const header = Buffer.alloc(64);
    header.writeUInt32LE(receiver, 0);
    header.writeUInt32LE(sampleRate, 4);
    header.writeUInt32LE(3, 8);            // format: float32
    header.writeUInt32LE(0, 12);           // codec: none
    header.writeUInt32LE(0, 16);           // crc: unused
    header.writeUInt32LE(floats, 20);
    header.writeUInt32LE(0, 24);           // type: IqStream
    header.writeUInt32LE(2, 28);           // channels: I and Q
    return header;
}

/** Interleaved float32 as TCI frames, none longer than a client has room for. */
function streamFrames(header, pcm, floats, sampleRate) {
    const out = [];
    for (let at = 0; at < floats; at += MAX_FRAME_FLOATS) {
        const n = Math.min(MAX_FRAME_FLOATS, floats - at);
        // A view of the right bytes: `pcm` may be part of a larger buffer.
        out.push(Buffer.concat([
            header(0, sampleRate, n),
            Buffer.from(pcm.buffer, pcm.byteOffset + at * 4, n * 4),
        ]));
    }
    return out;
}

/** Splits a frame into its commands. Same wire format as tci.js. */
function parseFrame(text) {
    const out = [];
    for (const part of String(text).split(';')) {
        const cmd = part.trim();
        if (!cmd) continue;
        const at = cmd.indexOf(':');
        if (at < 0) out.push({ name: cmd.toLowerCase(), args: [] });
        else {
            out.push({
                name: cmd.slice(0, at).trim().toLowerCase(),
                args: cmd.slice(at + 1).split(',').map((a) => a.trim()),
            });
        }
    }
    return out;
}

class TciServer {
    /**
     * `onControl` is how a client's command reaches the receiver: it is handed
     * `{ frequency }` or `{ mode }` in the page's own vocabulary, already
     * mapped out of TCI's. `onStatus` reports what to show in the panel.
     * While IQ flows it may carry `iq`, `{ seq, frequency?, mode? }`, for the
     * VFO being listened to inside the stream — with a `frequency` beside it
     * when the stream's centre moves as well.
     *
     * `onIQ` asks the page for IQ: it is handed `{ seq, asked }`, `asked` being
     * the wide IQ mode the client's rate names, and the page's answer comes
     * back through `iqResult` carrying the same `seq`. `defer` is the timer the
     * settle delay runs on, `(fn, ms) => cancel`; a test passes its own.
     */
    constructor({ port, host, deviceName, onControl, onStatus, onIQ, defer, clock } = {}) {
        this.port = Number(port) || DEFAULT_PORT;
        // Loopback by default. This hands out the receiver's audio and lets
        // whoever connects retune it, so it opens to the whole network only if
        // somebody says so.
        this.host = host || '127.0.0.1';
        this.deviceName = deviceName || 'UberSDR';
        this.onControl = onControl || (() => {});
        this.onStatus = onStatus || (() => {});
        this.onIQ = onIQ || (() => {});
        this.defer = defer || ((fn, ms) => {
            const timer = setTimeout(fn, ms);
            return () => clearTimeout(timer);
        });

        // The same for IQ's pace, kept apart because it runs all the time.
        this.clock = clock || {
            now: () => performance.now(),
            after: (fn, ms) => {
                const timer = setTimeout(fn, ms);
                return () => clearTimeout(timer);
            },
        };
        this.iqQueue = [];               // frames waiting their turn: { frame, ms }
        this.iqQueuedMs = 0;             // how long all of them last
        this.iqDue = 0;                  // when the first of them goes
        this.iqTimer = null;

        this.server = null;
        this.clients = new Set();
        this.error = null;

        // How far the receiver tunes, in Hz, as advertised to clients in greet().
        //
        // This is the one place the desktop client tells a third-party app (Expert SDR,
        // SDC, logging software) what the dial may reach, and they bound their own dial
        // by it. It used to be a flat 0-60000000, which was wrong in both directions: on
        // a stock 64.8 Msps receiver it invited clients to dial 50 MHz and hear silence,
        // and the 0 low edge contradicted the 10 kHz every other client honours.
        //
        // The fallback is the same contract the rest of the tree uses: until the range is
        // known, 10 kHz - 30 MHz. setTuningRange() adopts the receiver's own.
        this.minFrequency = 10000;
        this.maxFrequency = 30000000;

        // The receiver's state, as clients have been told it.
        this.frequency = 14074000;
        this.mode = 'usb';               // TCI's name for it
        this.tx = false;
        this.streaming = new Set();      // receivers with audio_start outstanding
        this.resampler = new Resampler(2);
        this.dropped = 0;                // audio frames skipped for a slow client

        // The receiver's own mode, in the page's vocabulary (`usb`, `iq96`…),
        // as last reported. `mode` above is what clients were told, and has no
        // word for IQ; this is what decides whether a block is audio or IQ.
        this.sdrMode = null;
        // Where a client in IQ is listening. In IQ the receiver's frequency is
        // the centre of the panorama and a click on a signal moves only this;
        // outside IQ the two are the same thing.
        this.vfoHz = null;
        // The page's IQ VFO as last reported, `{ seq, frequency, mode }` in its
        // own vocabulary, and the number of the last thing sent to it.
        this.pageVfo = null;
        this.iqTuneSeq = 0;

        // --- IQ ---
        this.iqRate = IQ_RATES[0];       // what clients last asked for
        this.allowedIQ = null;           // wide IQ modes this session may use; null until the page says
        this.iq = false;                 // iq_start outstanding on receiver 0
        this.iqSeq = 0;                  // the request the page is answering; any other answer is ignored
        this.iqCancel = null;            // the settle timer, while one runs
        this.iqOwned = null;             // the IQ mode this server put the receiver in
        this.modeBeforeIQ = null;        // what to put it back to
        this.wanted = false;             // started, whether or not the port is ours yet
        this.portRetry = null;           // the timer that tries a taken port again
        this.ifLimit = IF_LIMIT;         // clients' VFO limit either side of the centre
        this.iqSentRate = null;          // the rate clients were last told frames come at
        this.iqHeld = false;             // the client said iq_stop; kept for IQ_LINGER_MS
        this.iqLinger = null;            // the timer that ends a held IQ
        this.iqOutcome = null;           // the page's latest answer to iqSeq
        this.iqAskedRate = null;         // the rate that question was about
        // Per client, the last iq_samplerate it asked for and what it was told.
        // See setIQRate.
        this.iqAnswered = new WeakMap();
        // The operator has said no to IQ for these clients: took the receiver
        // out of it while they streamed, or turned the dialog down. Clients
        // asking again are acknowledged and nothing more — see askForIQ. Lifted
        // when the operator picks a wide IQ mode themselves, or the last
        // client leaves.
        this.iqVeto = false;
    }

    // --- lifecycle ----------------------------------------------------------

    start() {
        if (this.server) return Promise.resolve(true);
        this.wanted = true;
        if (this.portRetry) { this.portRetry(); this.portRetry = null; }
        const was = this.error;
        this.error = null;
        return new Promise((resolve) => {
            const server = createWsServer({ onConnection: (conn) => this.accept(conn) });
            server.once('error', (err) => {
                // The common one by far is EADDRINUSE — another TCI server, or
                // a second copy of this app. Said plainly, because "listen
                // EADDRINUSE 127.0.0.1:60001" is not what the operator needs to
                // read in a panel.
                this.error = err.code === 'EADDRINUSE'
                    ? `port ${this.port} is already in use — waiting for it`
                    : err.message;
                try { server.close(); } catch (e) { /* never listened */ }
                if (!this.wanted) { this.error = null; resolve(false); return; }
                // Often this app's own doing: another receiver's window has the
                // port, and the operator is about to close it. Given up on, the
                // client would find nobody there until the surface was switched
                // off and on.
                if (err.code === 'EADDRINUSE') {
                    this.portRetry = this.defer(() => { this.portRetry = null; this.start(); }, PORT_RETRY_MS);
                }
                if (this.error !== was) this.report();
                resolve(false);
            });
            server.listen(this.port, this.host, () => {
                // Switched off, or started twice, while the port was opening.
                if (!this.wanted || this.server) {
                    server.close();
                    resolve(!!this.server);
                    return;
                }
                this.server = server;
                this.report();
                resolve(true);
            });
        });
    }

    stop() {
        // Before the clients go, so the receiver is put back where it was:
        // switching the surface off must not leave it streaming IQ to nobody.
        this.endIQ({ tell: false });
        this.wanted = false;
        this.error = null;
        if (this.portRetry) { this.portRetry(); this.portRetry = null; }
        const server = this.server;
        this.server = null;
        for (const conn of Array.from(this.clients)) conn.close(1001, 'server stopping');
        this.clients.clear();
        this.streaming.clear();
        this.resampler.reset();
        if (server) {
            server.removeAllListeners('error');
            try {
                server.close();
                // An upgraded socket stays on the http server's books for ever,
                // so `close` alone leaves the port held by connections that
                // have been told to go. Without this, switching the surface off
                // and on again fails with "already in use".
                server.closeAllConnections?.();
            } catch (e) { /* not listening */ }
        }
        this.report();
    }

    status() {
        // Said in the panel while it is happening, because it is the one thing
        // a TCI client does that changes the receiver under the operator's
        // hands — the mode, the speakers, the bandwidth.
        const iqRate = this.iq ? iqRateOf(this.sdrMode) : null;
        let detail = null;
        if (this.server) {
            detail = `listening on ${this.host}:${this.port}`;
            if (iqRate) detail += ` · sending IQ at ${iqRate / 1000} kHz`;
            else if (this.iq) detail += ' · IQ requested';
            // The one thing the operator can fix and the client will not say:
            // it asked for a width this receiver does not give them. Some
            // clients (SDC) keep restarting until it matches.
            if (this.iq && this.iqVeto && !iqRate) {
                detail += ' · the client wants IQ; pick an IQ width to give it';
            }
            const granted = this.iq && !this.iqVeto ? this.reportedIQRate() : null;
            if (granted && granted !== this.iqRate) {
                detail += ` · the client asked for ${this.iqRate / 1000} kHz;`
                    + ` set it to ${granted / 1000} kHz`;
            }
        }
        return {
            running: !!this.server,
            clients: this.clients.size,
            error: this.error,
            detail,
            // Whether anyone has actually asked for audio or IQ. Said out loud
            // so the tap on the page's audio can be opened only while it is
            // wanted — a server nobody is streaming from should cost the
            // receiver nothing per block. IQ comes down the same tap.
            streaming: this.streaming.size > 0 || this.iq,
        };
    }

    report() {
        try { this.onStatus(this.status()); } catch (e) { /* not ours to fix */ }
    }

    // --- clients ------------------------------------------------------------

    accept(conn) {
        this.clients.add(conn);
        conn.onmessage = (data, isText) => {
            // Binary from a client is transmit audio, and this receiver has no
            // transmitter. Discarded rather than refused: a client that streams
            // it unasked is not misbehaving, it is being a client.
            if (isText) this.onText(conn, data);
        };
        conn.onclose = () => {
            this.clients.delete(conn);
            // Audio is per-server rather than per-client, so the last one out
            // turns it off. Otherwise a client that connects, streams and
            // vanishes leaves the tap open for ever.
            if (!this.clients.size) {
                this.iqVeto = false;
                this.streaming.clear();
                this.resampler.reset();
                // And the receiver goes back to listening: a client that asked
                // for IQ and then crashed must not leave it in IQ for ever.
                this.endIQ({ tell: false });
            }
            this.report();
        };
        this.greet(conn);
        this.report();
    }

    /**
     * Adopt the receiver's tuning range, from /api/description's `tuning_range`.
     *
     * Each edge falls back on its own, `> 0` so a 0 or a null cannot become a limit, and
     * an inverted range is refused wholesale rather than advertised backwards. Returns
     * whether anything moved.
     *
     * Only affects clients that connect afterwards: TCI has no message for revising
     * vfo_limits mid-session, so an already-connected client keeps what it was greeted
     * with. That is why main.js sets this before the server is started.
     */
    setTuningRange(range) {
        const r = range || {};
        const pick = (v, was) =>
            (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : was);
        const min = pick(r.min_frequency, this.minFrequency);
        const max = pick(r.max_frequency, this.maxFrequency);
        if (max <= min) return false;
        const changed = min !== this.minFrequency || max !== this.maxFrequency;
        this.minFrequency = min;
        this.maxFrequency = max;
        return changed;
    }

    greet(conn) {
        const lines = [
            `device:${this.deviceName};`,
            'protocol:ubersdr,1.0;',
            // No transmitter, and clients that respect this stop offering to
            // key one.
            'receive_only:true;',
            'trx_count:2;',
            'channel_count:2;',
            `vfo_limits:${this.minFrequency},${this.maxFrequency};`,
            // How far from the centre a client may put its VFO.
            `if_limits:-${this.ifLimit},${this.ifLimit};`,
            `modulations_list:${MODULATIONS};`,
            `audio_samplerate:${AUDIO_RATE};`,
            `iq_samplerate:${this.reportedIQRate()};`,
        ];
        for (const rx of [0, 1]) {
            lines.push(`rx_enable:${rx},${rx === 0 ? 'true' : 'false'};`);
            lines.push(`dds:${rx},${this.frequency};`);
            lines.push(`vfo:${rx},0,${rx === 0 ? this.listenHz() : this.frequency};`);
            lines.push(`vfo:${rx},1,${this.frequency};`);
            lines.push(`modulation:${rx},${this.mode};`);
            lines.push('split_enable:' + rx + ',false;');
            lines.push(`trx:${rx},false;`);
        }
        lines.push('ready;');
        // The power state. `start` here is the server saying it is switched on,
        // which is not the same command a client sends to switch it on.
        lines.push('start;');
        for (const line of lines) conn.text(line);
    }

    broadcast(text) {
        for (const conn of Array.from(this.clients)) conn.text(text);
    }

    // --- commands from clients ----------------------------------------------

    onText(conn, message) {
        for (const { name, args } of parseFrame(message)) {
            try {
                this.handle(conn, name, args);
            } catch (e) { /* a malformed command is not worth a dropped client */ }
        }
    }

    handle(conn, name, args) {
        const rx = args.length ? parseInt(args[0], 10) : 0;
        switch (name) {
            case 'vfo':
                // vfo:<rx>,<vfo>,<hz> to set; vfo:<rx>,<vfo> to ask.
                if (args.length >= 3) this.tuneFromClient(rx, parseInt(args[1], 10), parseInt(args[2], 10));
                else if (args.length >= 2) {
                    const hz = rx === 0 && parseInt(args[1], 10) === 0 ? this.listenHz() : this.frequency;
                    conn.text(`vfo:${rx},${args[1]},${hz};`);
                }
                break;
            case 'dds':
                // The panorama's centre. Outside IQ this receiver has no
                // separate centre — it is tuned where it is listening — so the
                // two move together, which is also how the Python server
                // behaves. In IQ it is the centre of what is being sent.
                if (args.length >= 2) this.tuneCentre(rx, parseInt(args[1], 10));
                else conn.text(`dds:${rx},${this.frequency};`);
                break;
            case 'if':
                // if:<rx>,<vfo>,<offset> to set; if:<rx>,<vfo> to ask.
                this.offsetFromClient(conn, rx, args);
                break;
            case 'modulation':
                if (args.length >= 2) this.modeFromClient(rx, String(args[1]).toLowerCase());
                else conn.text(`modulation:${rx},${this.mode};`);
                break;
            case 'audio_start':
                this.streaming.add(rx);
                this.resampler.reset();
                this.broadcast(`audio_start:${rx};`);
                this.report();
                break;
            case 'audio_stop':
                this.streaming.delete(rx);
                this.broadcast(`audio_stop:${rx};`);
                this.report();
                break;
            case 'trx':
                // A receiver cannot transmit. Answered rather than ignored, so
                // a client that keys up is told immediately that it did not.
                this.broadcast(`trx:${rx},false;`);
                break;
            case 'rx_smeter':
                // args: rx, channel. Reported in dBm; the signal level is not
                // plumbed through to here, so this is the floor rather than a
                // number invented to look plausible.
                conn.text(`rx_smeter:${rx},${args[1] || 0},-127;`);
                break;
            case 'device':
                conn.text(`device:${this.deviceName};`);
                break;
            case 'protocol':
                conn.text('protocol:ubersdr,1.0;');
                break;
            case 'rx_enable':
                conn.text(`rx_enable:${rx},${rx === 0 ? 'true' : 'false'};`);
                break;
            case 'split_enable':
                conn.text(`split_enable:${rx},false;`);
                break;
            case 'start':
            case 'stop':
                // Power. There is nothing to switch off, and answering keeps a
                // client that waits for the echo from hanging.
                this.broadcast(`${name};`);
                break;
            case 'iq_samplerate':
                // iq_samplerate:<hz> to set, bare to ask. Not per receiver:
                // TCI has one IQ rate for the whole radio.
                if (args.length >= 1 && args[0] !== '') this.setIQRate(parseInt(args[0], 10), conn);
                else conn.text(`iq_samplerate:${this.reportedIQRate()};`);
                break;
            case 'iq_start':
                // The second receiver is declared disabled, and a disabled
                // receiver streams nothing — said, rather than left hanging.
                if (rx === 0) this.startIQ();
                else conn.text(`iq_stop:${rx};`);
                break;
            case 'iq_stop':
                if (rx === 0) this.holdIQ();
                else conn.text(`iq_stop:${rx};`);
                break;
            default:
                break;
        }
    }

    tuneFromClient(rx, vfo, hz) {
        if (rx !== 0 || !Number.isFinite(hz)) return;
        // VFO B is the transmit VFO under split. Followed in the state so a
        // client reading it back gets what it wrote, but it never retunes
        // anything.
        if (vfo !== 0) { this.broadcast(`vfo:${rx},${vfo},${hz};`); return; }
        // In IQ, a click on a signal inside the panorama is the client choosing
        // where to listen within what it already has. Retuning for it would
        // re-centre the stream and throw the whole panorama sideways under the
        // operator's pointer, every click. So it is only echoed.
        const span = this.iqActiveRate();
        if (span && Math.abs(hz - this.frequency) <= span / 2) {
            if (hz === this.listenHz()) return;
            this.vfoHz = hz;
            this.broadcast(`vfo:0,0,${hz};`);
            this.onControl({ iq: this.iqTune({ frequency: hz }) });
            return;
        }
        // Outside it, or not in IQ: a real retune, centred where it was asked.
        const offset = this.vfoHz !== null && this.vfoHz !== hz;
        this.vfoHz = null;
        if (hz === this.frequency) {
            if (offset) this.broadcast(`vfo:0,0,${hz};`);
            return;
        }
        this.frequency = hz;
        // Echoed to everyone including the sender, which is how TCI confirms.
        this.broadcast(`dds:0,${hz};`);
        this.broadcast(`vfo:0,0,${hz};`);
        this.retune(hz);
    }

    /**
     * `if`: the VFO as an offset from the centre, which is how SDC says where
     * in its panorama was clicked. Always answered with the offset as it stands.
     *
     * Only while IQ flows. Outside it the receiver is tuned where it listens,
     * so there is nothing to be offset from. Nor between an iq_stop and the
     * iq_start that follows: SDC sends `if:0,0,0` with every start, a default
     * and not a click, and it would pull the operator's VFO to the centre.
     */
    offsetFromClient(conn, rx, args) {
        const vfo = args.length > 1 ? parseInt(args[1], 10) : 0;
        const offset = args.length > 2 ? parseInt(args[2], 10) : NaN;
        const span = this.iqHeld ? null : this.iqActiveRate();
        if (rx === 0 && vfo === 0 && span && Math.abs(offset) <= span / 2) {
            this.tuneFromClient(rx, vfo, this.frequency + offset);
        }
        const now = rx === 0 && vfo === 0 ? this.listenHz() - this.frequency : 0;
        conn.text(`if:${rx},${vfo},${now};`);
    }

    /**
     * Send the receiver to `hz`. In IQ that is the centre, and the VFO listened
     * to goes with it to wherever the client has just been told it is: the page
     * keeps an offset, which would otherwise carry it along by the same amount.
     */
    retune(hz) {
        this.onControl(this.iqActiveRate()
            ? { frequency: hz, iq: this.iqTune({ frequency: this.listenHz() }) }
            : { frequency: hz });
    }

    /** Something for the page's IQ VFO, numbered. */
    iqTune(patch) {
        this.iqTuneSeq = nextIQTune();
        return { seq: this.iqTuneSeq, ...patch };
    }

    /**
     * Clients' VFO and mode, brought to where the page's IQ VFO is. Only while
     * IQ flows to them: otherwise they are on the receiver's own dial, and what
     * the page would listen to in a stream nobody here is taking is no news.
     *
     * Nor is a report from before the page had dealt with the latest thing sent
     * to it: that is where the VFO was.
     */
    followPageVfo() {
        const span = this.iqActiveRate();
        if (!span || !this.pageVfo || this.pageVfo.seq < this.iqTuneSeq) return;
        const { frequency, mode } = this.pageVfo;
        if (Math.abs(frequency - this.frequency) <= span / 2 && frequency !== this.listenHz()) {
            this.vfoHz = frequency;
            this.broadcast(`vfo:0,0,${frequency};`);
        }
        // Not when the client's own name for it already means that: DIGU is USB
        // here, and saying so would put its data mode out.
        const name = IQ_TO_CLIENT[mode];
        if (name && name !== this.mode && IQ_FROM_CLIENT[this.mode] !== mode) {
            this.mode = name;
            this.broadcast(`modulation:0,${name};`);
        }
    }

    /** `dds` from a client: the centre moves, and the receiver with it. */
    tuneCentre(rx, hz) {
        if (rx !== 0 || !Number.isFinite(hz)) return;
        if (!this.moveCentre(hz)) return;
        this.retune(hz);
    }

    /**
     * The receiver's frequency is now `hz`, whoever moved it. Tells clients,
     * and says whether anything changed.
     *
     * The listening VFO stays put while it is still inside the IQ span — a
     * panorama dragged a little keeps the signal the operator was on — and
     * otherwise comes back to the centre, which is where it always is outside IQ.
     */
    moveCentre(hz) {
        if (hz === this.frequency) return false;
        this.frequency = hz;
        this.broadcast(`dds:0,${hz};`);
        const span = this.iqActiveRate();
        if (!span || this.vfoHz === null || Math.abs(this.vfoHz - hz) > span / 2) {
            this.vfoHz = null;
            this.broadcast(`vfo:0,0,${hz};`);
        }
        return true;
    }

    /** Where receiver 0's VFO A is, as a client should be told it. */
    listenHz() {
        return this.vfoHz !== null ? this.vfoHz : this.frequency;
    }

    /** The IQ rate actually flowing to clients, or null when it is not. */
    iqActiveRate() {
        return this.iq ? iqRateOf(this.sdrMode) : null;
    }

    // --- IQ -------------------------------------------------------------------

    /**
     * The rate to tell a client it has, or will have: what it asked for, as
     * this session would grant it. Before the page has said what is allowed
     * there is nothing to narrow by, and the request is repeated back — the
     * frames correct it if the page grants less.
     */
    reportedIQRate() {
        // What is actually flowing, when something is: the operator may have
        // picked another width than the client asked for, and the client is
        // told the truth rather than its own request back.
        const flowing = this.iqActiveRate();
        if (flowing) return flowing;
        const granted = this.allowedIQ ? grantIQRate(this.iqRate, this.allowedIQ) : null;
        return granted || this.iqRate;
    }

    announceIQRate(rate) {
        this.iqSentRate = rate;
        // The VFO may go as far as the stream does, and TCI sends the limits
        // again when the rate changes. Held at 48 kHz, SDC answers
        // a click further out in a wide panorama by moving the centre — the
        // whole picture jumps, for a signal it already had.
        const limit = Math.max(IF_LIMIT, rate / 2);
        if (limit !== this.ifLimit) {
            this.ifLimit = limit;
            this.broadcast(`if_limits:-${limit},${limit};`);
        }
        this.broadcast(`iq_samplerate:${rate};`);
    }

    /**
     * A client's iq_samplerate. Not one of TCI's four, or more than this
     * session allows: answered with what it will get, which is the only "no"
     * the protocol has.
     *
     * Answered once. A client that asks again for the same rate it was just
     * refused gets silence: SDC answers every reply that is not its own rate by
     * asking again, three milliseconds later, for as long as both sides keep it
     * up — five hundred commands a second, and the panel unusable. It has been
     * told; telling it again changes nothing.
     */
    setIQRate(rate, conn = null) {
        const valid = IQ_RATES.includes(rate);
        const changed = valid && rate !== this.iqRate;
        if (valid) this.iqRate = rate;
        // A new rate is answered with what it will be granted — the frames
        // follow once the receiver has switched. The same rate again is
        // answered with what is flowing: if that differs, the operator chose
        // it, and SDC asking again for its own must not be echoed back as if
        // it had been given (it would then be told the real rate by the next
        // frame, and ask again, for ever).
        const flowing = this.iqActiveRate();
        const told = changed || !flowing
            ? ((this.allowedIQ && grantIQRate(this.iqRate, this.allowedIQ)) || this.iqRate)
            : flowing;
        const last = conn ? this.iqAnswered.get(conn) : null;
        const repeat = last && last.asked === rate && last.told === told && told !== rate;
        if (conn) this.iqAnswered.set(conn, { asked: rate, told });
        if (!repeat) this.announceIQRate(told);
        // While streaming, a new rate is a new width to switch to. A held
        // stream asks when, and if, it resumes.
        if (this.iq && !this.iqHeld && changed) this.askForIQ();
        if (changed) this.report();
    }

    /**
     * iq_stop. Acknowledged and the frames stop at once; the rest — the dialog
     * withdrawn, the receiver put back — waits IQ_LINGER_MS for a client that
     * is only restarting. See IQ_LINGER_MS.
     */
    holdIQ() {
        this.dropIQQueue();
        this.broadcast('iq_stop:0;');
        if (!this.iq || this.iqHeld) return;
        this.iqHeld = true;
        // A question not yet put is not put: resuming asks it.
        if (this.iqCancel) { this.iqCancel(); this.iqCancel = null; }
        this.iqLinger = this.defer(() => {
            this.iqLinger = null;
            this.endIQ({ tell: false });
        }, IQ_LINGER_MS);
        this.report();
    }

    /** Whether the page's latest answer still stands: a dialog up, or IQ granted. */
    iqAnswerStands() {
        if (this.iqCancel || this.iqAskedRate !== this.iqRate) return false;
        if (this.iqOutcome === 'asking') return true;
        return (this.iqOutcome === 'switched' || this.iqOutcome === 'active') && !!iqRateOf(this.sdrMode);
    }

    startIQ() {
        if (this.iqHeld) {
            // Back within the linger: the same request, carried on. Asked
            // again only if there is no answer still standing — otherwise the
            // dialog the operator is reading would be pulled from under them.
            this.iqHeld = false;
            if (this.iqLinger) { this.iqLinger(); this.iqLinger = null; }
            this.broadcast('iq_start:0;');
            if (!this.iqAnswerStands()) this.askForIQ();
            this.report();
            return;
        }
        if (!this.iq) {
            this.iq = true;
            this.iqSentRate = null;
            this.vfoHz = null;
            // Where to go back to afterwards — unless the receiver is in a wide
            // IQ mode already, in which case the operator put it there and
            // that is where it stays.
            this.modeBeforeIQ = iqRateOf(this.sdrMode) ? null : this.sdrMode;
            this.iqOwned = null;
        }
        // Acknowledged at once, as TCI does everything. The frames follow when
        // the receiver is in IQ, which may be after the operator has answered
        // a dialog; until then a client simply has nothing to draw yet.
        this.broadcast('iq_start:0;');
        // Already in IQ: the page may have its VFO anywhere in the stream, and
        // need not say so again until it moves.
        this.followPageVfo();
        this.askForIQ();
        this.report();
    }

    /**
     * Ask the page, once things have settled.
     *
     * The counter moves when the question is actually put, so an answer to an
     * older one — a dialog dismissed just as the client asked for a new rate —
     * is recognisably stale and ignored.
     */
    askForIQ() {
        if (this.iqCancel) this.iqCancel();
        this.iqCancel = null;
        // The operator has said no (see iqVeto). Asking again would be a
        // dialog every time the client restarts, or with the switch on, the
        // receiver yanked back into IQ under the operator's hands.
        if (this.iqVeto) { this.report(); return; }
        this.iqCancel = this.defer(() => {
            this.iqCancel = null;
            if (!this.iq) return;
            this.iqSeq = nextIQSeq();
            this.iqOutcome = null;
            this.iqAskedRate = this.iqRate;
            try { this.onIQ({ seq: this.iqSeq, asked: iqModeFor(this.iqRate) }); } catch (e) { /* not ours */ }
        }, IQ_SETTLE_MS);
    }

    /**
     * The page's answer: `{ seq, outcome, mode }`.
     *
     *   switched   the receiver is going into `mode`, no questions asked
     *   active     it is in `mode` already
     *   asking     the operator has been asked; another answer will follow
     *   declined   the operator said no
     *   refused    nothing wide enough is allowed (the operator was shown why)
     *   anything else — locked tuning, a page that could not be reached — is a
     *   no as well
     *
     * A no while a wide IQ mode is already flowing keeps that one — the client
     * asked to change width and was turned down, not to stop — and says the
     * rate it is still getting. Otherwise IQ ends, and the client is told so.
     */
    iqResult(r) {
        if (!r || r.seq !== this.iqSeq || this.iqCancel || !this.iq) return;
        const outcome = String(r.outcome || '');
        this.iqOutcome = outcome;
        if (outcome === 'switched' || outcome === 'active') {
            // Only a switch this asked for is this server's to undo later.
            if (outcome === 'switched' && iqRateOf(r.mode)) this.iqOwned = r.mode;
            this.report();
            return;
        }
        if (outcome === 'asking') return;
        const flowing = iqRateOf(this.sdrMode);
        if (flowing) { this.announceIQRate(flowing); return; }
        // A no from the operator, or one they were shown: not asked again.
        // Unavailable, superseded and the like are not the operator's, and a
        // later request may fare better.
        if (outcome === 'declined' || outcome === 'refused' || outcome === 'locked') this.iqVeto = true;
        this.endIQ({ tell: true });
    }

    /**
     * IQ is over: the client stopped it, went away, was refused, or the server
     * is stopping. `tell` sends `iq_stop` to whoever is still connected.
     *
     * The receiver goes back to the mode it was in — but only if it is still in
     * the one this put it in. An operator who has picked a mode since has
     * picked it, and a receiver that was in IQ before any client asked stays
     * there.
     */
    endIQ({ tell }) {
        if (this.iqCancel) { this.iqCancel(); this.iqCancel = null; }
        if (this.iqLinger) { this.iqLinger(); this.iqLinger = null; }
        this.dropIQQueue();
        // A held stream's client was told by the iq_stop that started the
        // hold; it still hears where its VFO went, below.
        const held = this.iqHeld;
        this.iqHeld = false;
        this.iqOutcome = null;
        this.iqAskedRate = null;
        const was = this.iq;
        this.iq = false;
        if (!was) return;
        // Any answer still on its way is to a question nobody is asking now —
        // and a dialog still on screen is withdrawn, or confirming it later
        // would put the receiver into IQ for nobody.
        this.iqSeq = nextIQSeq();
        try { this.onIQ({ seq: this.iqSeq, asked: null }); } catch (e) { /* not ours */ }
        if (tell && !held) this.broadcast('iq_stop:0;');
        if (this.iqOwned && this.sdrMode === this.iqOwned && this.modeBeforeIQ) {
            try { this.onControl({ mode: this.modeBeforeIQ }); } catch (e) { /* not ours */ }
        }
        if ((tell || held) && this.vfoHz !== null && this.vfoHz !== this.frequency) {
            this.broadcast(`vfo:0,0,${this.frequency};`);
        }
        this.vfoHz = null;
        this.iqOwned = null;
        this.modeBeforeIQ = null;
        this.iqSentRate = null;
        this.report();
    }

    /** The receiver's mode moved from `was` to `now` (page names). */
    onModeChanged(was, now) {
        const wasRate = iqRateOf(was);
        const nowRate = iqRateOf(now);
        // The operator picking a wide IQ mode is a yes, whatever they said
        // before: a client still wanting IQ gets it from here on.
        if (nowRate && !wasRate && this.iqVeto) {
            this.iqVeto = false;
            if (this.iq) { this.vfoHz = null; this.report(); }
            return;
        }
        if (!this.iq) return;
        if (wasRate && !nowRate) {
            // And a client that asks again is not to put it back.
            this.iqVeto = true;
            // Out of IQ, and not by this server — endIQ clears `iq` before it
            // restores anything. The operator chose to listen: nothing to put
            // back, and the client is told its IQ has stopped.
            this.iqOwned = null;
            this.endIQ({ tell: true });
            return;
        }
        if (!nowRate) return;
        if (!wasRate) {
            // Into IQ while a client wants it: listening starts at the centre,
            // and if the receiver was elsewhere before, this is the switch
            // that was asked for — even if its answer has not arrived yet.
            this.vfoHz = null;
            if (this.modeBeforeIQ) this.iqOwned = now;
        } else if (this.iqOwned) {
            // From one width to another. Still this server's to undo.
            this.iqOwned = now;
        }
        this.report();
    }

    modeFromClient(rx, mode) {
        if (rx !== 0 || mode === this.mode) return;
        // In IQ the mode is the listening VFO's. The receiver's is IQ, and
        // changing that would end the stream the client is drawing.
        const inIQ = !!this.iqActiveRate();
        const sdrMode = (inIQ ? IQ_FROM_CLIENT : FROM_CLIENT)[mode];
        // Kept even when it maps to nothing, so a client that sets `drm` and
        // reads it back is not told it failed — but nothing is retuned.
        this.mode = mode;
        this.broadcast(`modulation:0,${mode};`);
        if (sdrMode) this.onControl(inIQ ? { iq: this.iqTune({ mode: sdrMode }) } : { mode: sdrMode });
    }

    // --- the receiver, changing under us ------------------------------------

    /**
     * The receiver was tuned, or its mode changed, or the rig it is following
     * keyed up. Only differences go out — a client is entitled to assume a
     * message means something moved.
     */
    update({ frequency, mode, tx, allowedIQModes, iqVfo } = {}) {
        // First, so a mode arriving in the same update is judged against it.
        if (Array.isArray(allowedIQModes)) {
            this.allowedIQ = allowedIQModes.filter((m) => iqRateOf(m));
        }
        if (Number.isFinite(frequency)) this.moveCentre(frequency);
        if (mode) {
            const sdrMode = String(mode).toLowerCase();
            const was = this.sdrMode;
            this.sdrMode = sdrMode;
            if (sdrMode !== was) this.onModeChanged(was, sdrMode);
            const tciMode = TO_CLIENT[sdrMode];
            // A receiver mode with no TCI name (the digital modes, spectrum)
            // leaves the client on the last one it was told, which is closer to
            // the truth than any substitute would be.
            if (tciMode && tciMode !== this.mode) {
                this.mode = tciMode;
                this.broadcast(`modulation:0,${tciMode};`);
            }
        }
        if (iqVfo) {
            this.pageVfo = Number.isFinite(iqVfo.frequency)
                ? { seq: Number(iqVfo.seq) || 0, frequency: iqVfo.frequency, mode: iqVfo.mode || null }
                : null;
        }
        // Whatever moved, because the page says where the VFO is and where the
        // receiver is separately: after a change of band the first to arrive is
        // outside a stream still thought to be on the old one.
        this.followPageVfo();
        if (tx !== undefined && !!tx !== this.tx) {
            this.tx = !!tx;
            this.broadcast(`trx:0,${this.tx};`);
        }
    }

    /**
     * Audio from the receiver: interleaved stereo float32 at whatever rate the
     * mode runs at.
     *
     * Resampled to 48 kHz and sent as binary frames, each with its header. A
     * client too slow to drain what it has already been sent is
     * skipped rather than queued behind: audio being fed to a decoder is worth
     * nothing late, and a growing kernel buffer is how a stalled client takes
     * the whole process's memory with it.
     */
    pushAudio(pcm, frames, sampleRate) {
        if (!this.server || !this.clients.size) return false;
        if (!frames || !Number.isFinite(sampleRate) || sampleRate <= 0) return false;
        // In a wide IQ mode the tap carries I and Q, not sound: it goes to a
        // client that asked for IQ, and to nobody as audio — resampled and
        // played, it would be broadband noise in somebody's decoder.
        if (iqRateOf(this.sdrMode)) return this.iq && !this.iqHeld ? this.pushIQ(pcm, frames, sampleRate) : false;
        if (!this.streaming.has(0)) return false;

        const resampled = this.resampler.process(pcm, frames, sampleRate, AUDIO_RATE);
        if (!resampled.length) return false;

        const out = streamFrames(audioHeader, resampled, resampled.length, AUDIO_RATE);

        let sent = false;
        for (const conn of Array.from(this.clients)) {
            if (conn.socket.writableLength > BACKLOG_BYTES) { this.dropped++; continue; }
            for (const frame of out) conn.binary(frame);
            sent = true;
        }
        return sent;
    }

    /**
     * I and Q, interleaved, at the stream's own rate — not resampled: the rate
     * is the panorama's width, and a client is told it rather than handed a
     * different one.
     *
     * Blocks at a rate that is not an IQ rate are the tail of the mode the
     * receiver just left and are dropped. A rate different from the last one
     * announced is announced before its first frame, so a client that reads
     * the rate from the text side rather than the header still sees the
     * truth when the width changes.
     *
     * Frames leave at the stream's own pace: see IQ_QUEUE_MS.
     */
    pushIQ(pcm, frames, sampleRate) {
        if (!IQ_RATES.includes(sampleRate)) return false;
        const floats = Math.min(frames * 2, pcm.length);
        if (!floats) return false;
        if (sampleRate !== this.iqSentRate) {
            // What is left at the old rate would arrive after the new one was
            // announced.
            this.dropIQQueue();
            this.announceIQRate(sampleRate);
        }

        if (!this.iqQueue.length) this.iqDue = Math.max(this.iqDue, this.clock.now());
        for (const frame of streamFrames(iqHeader, pcm, floats, sampleRate)) {
            const ms = ((frame.length - 64) / 8 / sampleRate) * 1000;
            this.iqQueue.push({ frame, ms });
            this.iqQueuedMs += ms;
        }
        return this.pumpIQ();
    }

    /**
     * Send the IQ frames whose time has come, and come back for the next.
     *
     * Each takes as long as it lasts, less a tenth while more than a block is
     * waiting, so a queue that built up over a late block or a slower clock
     * drains instead of becoming a standing delay. A timer that comes late
     * sends all it owes, which is still a few frames rather than the block.
     */
    pumpIQ() {
        if (this.iqTimer) { this.iqTimer(); this.iqTimer = null; }
        const now = this.clock.now();
        let sent = false;
        while (this.iqQueue.length) {
            // Far too much waiting: out at once, and not counted as its turn.
            const hurry = this.iqQueuedMs > IQ_QUEUE_MAX_MS;
            if (!hurry && this.iqDue > now) break;
            const { frame, ms } = this.iqQueue.shift();
            if (!hurry) this.iqDue += this.iqQueuedMs > IQ_QUEUE_MS ? ms * 0.9 : ms;
            this.iqQueuedMs -= ms;
            if (this.sendIQ(frame)) sent = true;
        }
        if (this.iqQueue.length) {
            this.iqTimer = this.clock.after(() => { this.iqTimer = null; this.pumpIQ(); },
                Math.max(1, this.iqDue - now));
        } else {
            this.iqQueuedMs = 0;
        }
        return sent;
    }

    dropIQQueue() {
        if (this.iqTimer) { this.iqTimer(); this.iqTimer = null; }
        this.iqQueue = [];
        this.iqQueuedMs = 0;
        this.iqDue = 0;
    }

    /** One IQ frame to every client keeping up. */
    sendIQ(frame) {
        const limit = Math.max(BACKLOG_BYTES, frame.readUInt32LE(4) * 2 * 4 * IQ_BACKLOG_SEC);
        let sent = false;
        for (const conn of Array.from(this.clients)) {
            if (conn.socket.writableLength > limit) { this.dropped++; continue; }
            conn.binary(frame);
            sent = true;
        }
        return sent;
    }
}

module.exports = {
    TciServer, Resampler, MAX_FRAME_FLOATS, audioHeader, iqHeader, parseFrame, grantIQRate, iqModeFor, iqRateOf,
    FROM_CLIENT, TO_CLIENT, AUDIO_RATE, DEFAULT_PORT, IQ_RATES, IQ_SETTLE_MS, IQ_LINGER_MS,
};
