// The TCI server: the handshake, the commands, the audio frame.
//
// This is the half a client sees, and a client is JTDX or WSJT-X — software
// that cannot be asked what it disliked. So the things it silently depends on
// are pinned here: the order and content of the greeting, `length` counting
// floats rather than frames, a data mode meaning SSB, and audio arriving at
// 48 kHz whatever rate the receiver runs at.
//
// No socket is needed for any of it. A fake connection records what was
// written, which is exactly what a client would have read.

const assert = require('assert');
const {
    TciServer, Resampler, audioHeader, iqHeader, parseFrame, grantIQRate, iqModeFor, iqRateOf,
    AUDIO_RATE, IQ_SETTLE_MS, IQ_LINGER_MS,
} = require('../tciserver.js');

let pass = 0;
const t = (name, fn) => {
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
};

/** A connection that only remembers: `sent` is text, `frames` is binary. */
function fake() {
    const conn = {
        sent: [],
        frames: [],
        socket: { writableLength: 0 },
        onmessage: null,
        onclose: null,
        close: () => {},
    };
    conn.text = (s) => { conn.sent.push(s); return true; };
    conn.binary = (buf) => { conn.frames.push(buf); return true; };
    return conn;
}

/** A server with a client attached, and whatever it told that client. */
function server(opts = {}) {
    const control = [];
    const s = new TciServer({ onControl: (c) => control.push(c), ...opts });
    const conn = fake();
    // `accept` is what a real connection goes through; `server` is set so the
    // audio path believes it is listening.
    s.server = { fake: true };
    s.accept(conn);
    return { s, conn, control, sent: conn.sent, frames: conn.frames };
}

/** A server greeted after adopting `range`, as main.js does before start(). */
function serverWithRange(range) {
    const s = new TciServer({});
    s.setTuningRange(range);
    const conn = fake();
    s.server = { fake: true };
    s.accept(conn);
    return { s, sent: conn.sent };
}

// --- the handshake -----------------------------------------------------------

t('the greeting ends with ready and start, in that order', () => {
    // A client waits for `ready;` before it will speak. Anything after it is
    // state it already has; anything missing before it may stop it starting.
    const { sent } = server();
    assert.strictEqual(sent[sent.length - 2], 'ready;');
    assert.strictEqual(sent[sent.length - 1], 'start;');
});

t('the greeting describes the device before its state', () => {
    const { sent } = server({ deviceName: 'UberSDR' });
    assert.deepStrictEqual(sent.slice(0, 10), [
        'device:UberSDR;',
        'protocol:ubersdr,1.0;',
        'receive_only:true;',
        'trx_count:2;',
        'channel_count:2;',
        'vfo_limits:10000,30000000;',
        'if_limits:-48000,48000;',
        'modulations_list:am,sam,dsb,lsb,usb,cw,nfm,wfm,digl,digu,spec,drm;',
        `audio_samplerate:${AUDIO_RATE};`,
        `iq_samplerate:${AUDIO_RATE};`,
    ]);
});

t('a second receiver is declared and disabled', () => {
    // Clients written for a SunSDR expect two; only the first does anything.
    const { sent } = server();
    assert.ok(sent.includes('rx_enable:0,true;'));
    assert.ok(sent.includes('rx_enable:1,false;'));
});

t('the greeting carries the dial as it stands', () => {
    const { s } = server();
    s.update({ frequency: 7074000, mode: 'lsb' });
    const conn = fake();
    s.accept(conn);
    assert.ok(conn.sent.includes('vfo:0,0,7074000;'));
    assert.ok(conn.sent.includes('dds:0,7074000;'));
    assert.ok(conn.sent.includes('modulation:0,lsb;'));
});

// --- commands from a client --------------------------------------------------

t('a client tuning retunes the receiver and is echoed', () => {
    const { s, conn, control, sent } = server();
    sent.length = 0;
    s.onText(conn, 'vfo:0,0,7074000;');
    assert.deepStrictEqual(control, [{ frequency: 7074000 }]);
    // Echoed back, which is how TCI confirms — a client that sets a frequency
    // and hears nothing assumes it did not take.
    assert.deepStrictEqual(sent, ['dds:0,7074000;', 'vfo:0,0,7074000;']);
});

t('dds is a retune too', () => {
    // The panorama centre and the tuned frequency are one and the same here,
    // and a client that only sends dds must still move the receiver.
    const { s, conn, control } = server();
    s.onText(conn, 'dds:0,10000000;');
    assert.deepStrictEqual(control, [{ frequency: 10000000 }]);
});

t('a data mode means SSB', () => {
    // How WSJT-X and JTDX ask for SSB. Refusing it means refusing the software
    // this exists for.
    const { s, conn, control } = server();
    s.onText(conn, 'modulation:0,digu;');
    assert.deepStrictEqual(control, [{ mode: 'usb' }]);
    s.onText(conn, 'modulation:0,digl;');
    assert.deepStrictEqual(control[1], { mode: 'lsb' });
});

t('a mode with no receiver equivalent is remembered, not acted on', () => {
    const { s, conn, control, sent } = server();
    sent.length = 0;
    s.onText(conn, 'modulation:0,drm;');
    assert.deepStrictEqual(control, [], 'nothing should have been retuned');
    assert.deepStrictEqual(sent, ['modulation:0,drm;'], 'but the client should be told it took');
});

t('several commands in one frame all run', () => {
    const { s, conn, control } = server();
    s.onText(conn, 'vfo:0,0,7100000;modulation:0,lsb;');
    assert.deepStrictEqual(control, [{ frequency: 7100000 }, { mode: 'lsb' }]);
});

t('the second receiver is not a receiver', () => {
    const { s, conn, control } = server();
    s.onText(conn, 'vfo:1,0,1000000;modulation:1,am;');
    assert.deepStrictEqual(control, []);
});

t('keying up is answered with a refusal', () => {
    // Receive only. A client that keys and is told nothing waits for a change
    // that never comes.
    const { s, conn, sent } = server();
    sent.length = 0;
    s.onText(conn, 'trx:0,true;');
    assert.deepStrictEqual(sent, ['trx:0,false;']);
});

t('a query is answered without changing anything', () => {
    const { s, conn, control, sent } = server();
    s.update({ frequency: 3573000 });
    sent.length = 0;
    s.onText(conn, 'vfo:0,0;dds:0;modulation:0;device;');
    assert.deepStrictEqual(control, []);
    assert.deepStrictEqual(sent, [
        'vfo:0,0,3573000;', 'dds:0,3573000;', 'modulation:0,usb;', 'device:UberSDR;',
    ]);
});

// --- the receiver moving under us --------------------------------------------

t('only changes are reported', () => {
    const { s, sent } = server();
    s.update({ frequency: 14074000, mode: 'usb' });
    sent.length = 0;
    s.update({ frequency: 14074000, mode: 'usb' });
    assert.deepStrictEqual(sent, [], 'a repeat is not a change');
});

t('receiver modes map to TCI names', () => {
    const { s, sent } = server();
    sent.length = 0;
    s.update({ mode: 'cwl' });
    s.update({ mode: 'nfm' });
    s.update({ mode: 'fm' });
    assert.deepStrictEqual(sent, ['modulation:0,cw;', 'modulation:0,nfm;', 'modulation:0,wfm;']);
});

t('a mode TCI cannot name leaves the client where it was', () => {
    const { s, sent } = server();
    s.update({ mode: 'usb' });
    sent.length = 0;
    s.update({ mode: 'spectrum' });
    assert.deepStrictEqual(sent, []);
    assert.strictEqual(s.mode, 'usb');
});

// --- audio -------------------------------------------------------------------

t('the audio header says what JTDX reads', () => {
    const h = audioHeader(0, 48000, 512);
    assert.strictEqual(h.length, 64);
    assert.strictEqual(h.readUInt32LE(0), 0);        // receiver
    assert.strictEqual(h.readUInt32LE(4), 48000);    // sample rate
    assert.strictEqual(h.readUInt32LE(8), 3);        // float32
    assert.strictEqual(h.readUInt32LE(12), 0);       // codec
    assert.strictEqual(h.readUInt32LE(16), 0);       // crc
    // Floats, not frames and not stereo pairs. A client reading this as pairs
    // plays the audio at double speed.
    assert.strictEqual(h.readUInt32LE(20), 512);
    assert.strictEqual(h.readUInt32LE(24), 1);       // RxAudioStream
    assert.ok(h.slice(28).every((b) => b === 0), 'reserved must be zero');
});

t('no audio goes out until a client asks for it', () => {
    const { s, conn, frames } = server();
    const pcm = new Float32Array(880);               // 440 stereo frames
    assert.strictEqual(s.pushAudio(pcm, 440, 12000), false);
    assert.strictEqual(frames.length, 0);
    s.onText(conn, 'audio_start:0;');
    assert.strictEqual(s.pushAudio(pcm, 440, 12000), true);
    assert.strictEqual(frames.length, 1);
    s.onText(conn, 'audio_stop:0;');
    assert.strictEqual(s.pushAudio(pcm, 440, 12000), false);
});

t('audio is resampled to 48 kHz whatever the receiver runs at', () => {
    const { s, conn, frames } = server();
    s.onText(conn, 'audio_start:0;');
    s.pushAudio(new Float32Array(880), 440, 12000);
    const frame = frames[0];
    assert.strictEqual(frame.readUInt32LE(4), 48000, 'the header must say 48 k');
    const floats = frame.readUInt32LE(20);
    assert.strictEqual((frame.length - 64) / 4, floats, 'header length must match the payload');
    // 440 frames at 12 k is 4× that at 48 k, stereo — give or take the frame
    // the resampler holds back to interpolate against next time.
    assert.ok(Math.abs(floats / 2 - 440 * 4) <= 4, `got ${floats / 2} frames`);
});

t('a client that cannot keep up is skipped, not queued behind', () => {
    const { s, conn, frames } = server();
    s.onText(conn, 'audio_start:0;');
    conn.socket.writableLength = 4 * 1024 * 1024;
    assert.strictEqual(s.pushAudio(new Float32Array(880), 440, 12000), false);
    assert.strictEqual(frames.length, 0);
    assert.strictEqual(s.dropped, 1);
});

t('the last client leaving stops the stream', () => {
    // Otherwise a client that connects, streams and vanishes leaves the tap
    // open for the next one, which then receives audio it never asked for.
    const { s, conn } = server();
    s.onText(conn, 'audio_start:0;');
    assert.ok(s.streaming.has(0));
    conn.onclose();
    assert.strictEqual(s.streaming.size, 0);
});

// --- resampling --------------------------------------------------------------

t('matching rates pass through untouched', () => {
    const r = new Resampler(2);
    const input = new Float32Array([1, -1, 2, -2, 3, -3]);
    assert.strictEqual(r.process(input, 3, 48000, 48000), input);
});

t('4x upsampling holds the rate over many blocks', () => {
    // The failure this guards against is a resampler that restarts each block:
    // it drifts, and the client's clock recovery hears it as a stream that is
    // slowly too slow.
    const r = new Resampler(2);
    let out = 0;
    for (let i = 0; i < 100; i++) out += r.process(new Float32Array(880), 440, 12000, 48000).length / 2;
    const expected = 440 * 100 * 4;
    assert.ok(Math.abs(out - expected) <= 4, `${out} frames, expected about ${expected}`);
});

t('interpolation is continuous across block boundaries', () => {
    // A ramp, fed in two pieces. If the resampler forgets the last frame of the
    // first piece, the seam shows up as a step — which is a click at the block
    // rate, once every 37 ms.
    const r = new Resampler(1);
    const ramp = (from, n) => Float32Array.from({ length: n }, (_, i) => from + i);
    const a = Array.from(r.process(ramp(0, 8), 8, 1000, 2000));
    const b = Array.from(r.process(ramp(8, 8), 8, 1000, 2000));
    const joined = a.concat(b);
    for (let i = 1; i < joined.length; i++) {
        assert.ok(Math.abs(joined[i] - joined[i - 1] - 0.5) < 1e-5,
            `step of ${joined[i] - joined[i - 1]} at ${i}`);
    }
});

t('downsampling works too', () => {
    // Not a case the receiver produces today, but the rate comes from the mode
    // and nothing here decides what the modes are.
    const r = new Resampler(2);
    const out = r.process(new Float32Array(2 * 480), 480, 48000, 12000);
    assert.ok(Math.abs(out.length / 2 - 120) <= 2, `${out.length / 2} frames`);
});

// --- the wire format ---------------------------------------------------------

t('parseFrame splits a frame into commands', () => {
    assert.deepStrictEqual(parseFrame('audio_start:0;trx:0,true;ready;'), [
        { name: 'audio_start', args: ['0'] },
        { name: 'trx', args: ['0', 'true'] },
        { name: 'ready', args: [] },
    ]);
});

// --- the tuning range a client is told ---------------------------------------
//
// vfo_limits is the only thing this server tells a third-party app about how far the
// dial may go, and clients bound their own dial by it. It used to be a flat 0-60000000,
// which was wrong in both directions: on a stock 64.8 Msps receiver it invited a client
// to dial 50 MHz and hear silence, and the 0 low edge contradicted the 10 kHz every
// other client honours.

t('the greeting advertises the receiver\'s range, not a fixed one', () => {
    const { sent } = serverWithRange({ min_frequency: 10000, max_frequency: 60000000 });
    assert.ok(sent.includes('vfo_limits:10000,60000000;'), sent.join('|'));
});

t('a receiver that says nothing is advertised as 10 kHz - 30 MHz', () => {
    for (const range of [undefined, null, {}, { max_frequency: 0 },
                         { max_frequency: null }, { max_frequency: '60000000' }]) {
        const { sent } = serverWithRange(range);
        assert.ok(sent.includes('vfo_limits:10000,30000000;'), JSON.stringify(range));
    }
});

t('each edge of the range falls back on its own', () => {
    const { sent } = serverWithRange({ max_frequency: 60000000 });
    assert.ok(sent.includes('vfo_limits:10000,60000000;'), sent.join('|'));
    const b = serverWithRange({ min_frequency: 50000 });
    assert.ok(b.sent.includes('vfo_limits:50000,30000000;'), b.sent.join('|'));
});

t('an inverted range is refused rather than advertised backwards', () => {
    // A client handed vfo_limits:60000000,10000 has no sane way to read it.
    const { sent } = serverWithRange({ min_frequency: 60000000, max_frequency: 10000 });
    assert.ok(sent.includes('vfo_limits:10000,30000000;'), sent.join('|'));
    const d = serverWithRange({ min_frequency: 30000000, max_frequency: 30000000 });
    assert.ok(d.sent.includes('vfo_limits:10000,30000000;'), d.sent.join('|'));
});

t('setTuningRange reports whether anything moved', () => {
    const s = new TciServer({});
    assert.strictEqual(s.setTuningRange({ min_frequency: 10000, max_frequency: 30000000 }), false);
    assert.strictEqual(s.setTuningRange({ min_frequency: 10000, max_frequency: 60000000 }), true);
});

t('6 m is inside what a 60 MHz receiver advertises', () => {
    const { s } = serverWithRange({ min_frequency: 10000, max_frequency: 60000000 });
    const sixMetreFT8 = 50313000;
    assert.ok(sixMetreFT8 >= s.minFrequency && sixMetreFT8 <= s.maxFrequency);
});


// --- IQ ----------------------------------------------------------------------
//
// What SDC, CW Skimmer and ExpertSDR's panorama clients ask for. The page owns
// the decision (what the session may use, whether the operator is asked), so
// these pin this end of it: what is asked of the page and when, what a client is
// told, and that the receiver is always put back.

/** Time that passes only when told to, running what falls due on the way. */
function fakeClock() {
    let at = 1000;
    let jobs = [];
    return {
        now: () => at,
        after(fn, ms) { const job = { fn, at: at + ms }; jobs.push(job); return () => { jobs = jobs.filter((x) => x !== job); }; },
        pass(ms) {
            const end = at + ms;
            for (;;) {
                const next = jobs.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
                if (!next) break;
                jobs = jobs.filter((x) => x !== next);
                at = Math.max(at, next.at);
                next.fn();
            }
            at = end;
        },
        waiting: () => jobs.length,
    };
}

/**
 * A server whose settle timer is in the test's hands, with a client attached
 * and the page's questions recorded. `settle()` runs the pending timer.
 */
function iqServer(opts = {}) {
    const control = [];
    const asks = [];
    const statuses = [];
    let timer = null;
    const clock = fakeClock();
    const s = new TciServer({
        onControl: (c) => control.push(c),
        onIQ: (q) => asks.push(q),
        onStatus: (st) => statuses.push(st),
        defer: (fn, ms) => {
            timer = { fn, ms };
            return () => { if (timer && timer.fn === fn) timer = null; };
        },
        clock,
        ...opts,
    });
    const conn = fake();
    s.server = { fake: true };
    s.accept(conn);
    const settle = () => {
        const t2 = timer;
        timer = null;
        if (t2) t2.fn();
        return !!t2;
    };
    return {
        s, conn, control, asks, statuses, settle, clock,
        sent: conn.sent, frames: conn.frames,
        pending: () => !!timer,
        delay: () => (timer ? timer.ms : null),
    };
}

/** `frames` interleaved I,Q pairs with recognisable values. */
function iqBlock(frames) {
    const out = new Float32Array(frames * 2);
    for (let i = 0; i < frames; i++) { out[i * 2] = i / 1000; out[i * 2 + 1] = -i / 1000; }
    return out;
}

t('the rate table is TCI\'s four and the presets\' four', () => {
    assert.strictEqual(iqModeFor(48000), 'iq48');
    assert.strictEqual(iqModeFor(384000), 'iq384');
    assert.strictEqual(iqModeFor(12000), null, 'plain IQ is not a TCI rate');
    assert.strictEqual(iqRateOf('iq192'), 192000);
    assert.strictEqual(iqRateOf('iq'), null, 'plain IQ is not a wide preset');
    assert.strictEqual(iqRateOf('usb'), null);
});

t('a rate is granted as the widest allowed no wider than asked', () => {
    assert.strictEqual(grantIQRate(192000, ['iq48', 'iq96']), 96000);
    assert.strictEqual(grantIQRate(96000, ['iq48', 'iq96', 'iq192']), 96000);
    assert.strictEqual(grantIQRate(48000, ['iq96', 'iq192']), 96000, 'more than asked beats nothing');
    assert.strictEqual(grantIQRate(192000, []), null);
    assert.strictEqual(grantIQRate(192000, ['iq', 'usb']), null, 'only wide presets count');
    assert.strictEqual(grantIQRate(192000, null), null);
});

t('the IQ header is type 0, two channels, counting floats', () => {
    const h = iqHeader(0, 192000, 700);
    assert.strictEqual(h.length, 64);
    assert.strictEqual(h.readUInt32LE(0), 0);
    assert.strictEqual(h.readUInt32LE(4), 192000);
    assert.strictEqual(h.readUInt32LE(8), 3, 'float32');
    assert.strictEqual(h.readUInt32LE(20), 700);
    assert.strictEqual(h.readUInt32LE(24), 0, 'IqStream');
    assert.strictEqual(h.readUInt32LE(28), 2, 'I and Q');
});

t('iq_samplerate is answered with what this session would grant', () => {
    const { s, conn, sent } = iqServer();
    s.update({ allowedIQModes: ['iq48', 'iq96'] });
    sent.length = 0;
    s.onText(conn, 'iq_samplerate:192000;');
    assert.deepStrictEqual(sent, ['iq_samplerate:96000;'], 'the client is told 96, not left assuming 192');
    sent.length = 0;
    s.onText(conn, 'iq_samplerate;');
    assert.deepStrictEqual(sent, ['iq_samplerate:96000;'], 'and a query says the same');
});

t('before the page has said what is allowed, the request is repeated back', () => {
    const { s, conn, sent } = iqServer();
    sent.length = 0;
    s.onText(conn, 'iq_samplerate:192000;');
    assert.deepStrictEqual(sent, ['if_limits:-96000,96000;', 'iq_samplerate:192000;']);
});

t('a rate that is not a TCI rate is answered with the one that stands', () => {
    const { s, conn, sent } = iqServer();
    s.onText(conn, 'iq_samplerate:96000;');
    sent.length = 0;
    s.onText(conn, 'iq_samplerate:44100;');
    assert.deepStrictEqual(sent, ['iq_samplerate:96000;']);
    assert.strictEqual(s.iqRate, 96000);
});

t('the greeting declares the rate a client would get', () => {
    const s = new TciServer({});
    s.update({ allowedIQModes: ['iq192'] });
    s.iqRate = 384000;
    const conn = fake();
    s.server = { fake: true };
    s.accept(conn);
    assert.ok(conn.sent.includes('iq_samplerate:192000;'), conn.sent.join('|'));
});

t('iq_start is acknowledged at once and the page asked once things settle', () => {
    const { s, conn, sent, asks, settle, delay } = iqServer();
    s.update({ mode: 'usb' });
    sent.length = 0;
    s.onText(conn, 'iq_samplerate:96000;iq_start:0;');
    assert.ok(sent.includes('iq_start:0;'), 'TCI acknowledges by echo');
    assert.deepStrictEqual(asks, [], 'not asked mid-burst');
    assert.strictEqual(delay(), IQ_SETTLE_MS);
    settle();
    assert.strictEqual(asks.length, 1);
    assert.strictEqual(asks[0].asked, 'iq96');
    assert.strictEqual(typeof asks[0].seq, 'number');
});

t('a rate arriving after iq_start is the one asked for, in one question', () => {
    // Clients send these in either order, and not always in one frame. Asking
    // after each would be two mode changes, or two dialogs.
    const { s, conn, asks, settle } = iqServer();
    s.onText(conn, 'iq_start:0;');
    s.onText(conn, 'iq_samplerate:192000;');
    settle();
    assert.deepStrictEqual(asks.map((a) => a.asked), ['iq192']);
});

t('asking for IQ opens the audio tap; stopping closes it', () => {
    const { s, conn, statuses, settle } = iqServer();
    s.onText(conn, 'iq_start:0;');
    settle();
    assert.strictEqual(statuses[statuses.length - 1].streaming, true);
    s.onText(conn, 'iq_stop:0;');
    settle();                           // the linger
    assert.strictEqual(statuses[statuses.length - 1].streaming, false);
});

t('IQ frames flow once the receiver is in IQ, at its own rate', () => {
    const { s, conn, sent, frames, settle } = iqServer();
    s.update({ mode: 'usb', frequency: 14100000 });
    s.onText(conn, 'iq_samplerate:96000;iq_start:0;');
    settle();
    // Not in IQ yet: nothing to send, and no audio either since none was asked.
    assert.strictEqual(s.pushAudio(iqBlock(240), 240, 12000), false);
    s.update({ mode: 'iq96' });
    sent.length = 0;
    const block = iqBlock(480);
    assert.strictEqual(s.pushAudio(block, 480, 96000), true);
    assert.deepStrictEqual(sent, ['iq_samplerate:96000;'], 'the rate is said before the first frame');
    const f = frames[frames.length - 1];
    assert.strictEqual(f.readUInt32LE(24), 0, 'an IQ frame, not audio');
    assert.strictEqual(f.readUInt32LE(4), 96000, 'not resampled');
    assert.strictEqual(f.readUInt32LE(20), 960, 'floats, I and Q counted separately');
    assert.strictEqual(f.length, 64 + 960 * 4);
    assert.strictEqual(f.readFloatLE(64 + 4 * 2), block[2], 'I of the second sample');
    assert.strictEqual(f.readFloatLE(64 + 4 * 3), block[3], 'Q of the second sample');
    sent.length = 0;
    s.pushAudio(iqBlock(480), 480, 96000);
    assert.deepStrictEqual(sent, [], 'and only once');
});

t('no frame is longer than TCI\'s 4096 floats, and none of it is lost', () => {
    // SDC's buffer is exactly that: a longer frame crashes it.
    const joined = (list) => {
        const out = [];
        for (const f of list) {
            const n = f.readUInt32LE(20);
            assert.ok(n > 0 && n <= 4096, `${n} floats`);
            assert.strictEqual(n % 2, 0, 'I and Q stay together');
            assert.strictEqual(f.length, 64 + n * 4);
            for (let i = 0; i < n; i++) out.push(f.readFloatLE(64 + i * 4));
        }
        return out;
    };
    const { s, conn, frames, settle, clock } = iqServer();
    s.onText(conn, 'iq_samplerate:96000;iq_start:0;');
    settle();
    s.update({ mode: 'iq96' });
    // 60 ms, in a view that does not start at the front of its buffer.
    const whole = new Float32Array(11530);
    whole.set(iqBlock(5760), 10);
    const block = whole.subarray(10);
    s.pushAudio(block, 5760, 96000);
    clock.pass(60);
    assert.strictEqual(frames.length, 3);
    assert.deepStrictEqual(joined(frames), Array.from(block));

    const a = server();
    a.s.onText(a.conn, 'audio_start:0;');
    a.s.pushAudio(new Float32Array(1440), 720, 12000);
    assert.ok(a.frames.length > 1);
    assert.ok(Math.abs(joined(a.frames).length / 2 - 2880) <= 4);
});

/** A server sending `rate` to a client, and when each frame reached it. */
function streaming(rate) {
    const x = iqServer();
    x.s.onText(x.conn, `iq_samplerate:${rate};iq_start:0;`);
    x.settle();
    x.s.update({ mode: `iq${rate / 1000}` });
    const times = [];
    const { binary } = x.conn;
    x.conn.binary = (buf) => { times.push(x.clock.now()); return binary(buf); };
    const block = iqBlock(rate * 0.06);
    return { ...x, times, block: () => x.s.pushAudio(block, block.length / 2, rate) };
}
const sentPairs = (frames) => frames.reduce((n, f) => n + f.readUInt32LE(20) / 2, 0);

t('a block goes out evenly, not all at once', () => {
    // SDC loses samples otherwise: a dozen frames at a time at 384 kHz.
    const { clock, times, frames, block } = streaming(384000);
    for (let i = 0; i < 50; i++) { block(); clock.pass(60); }
    assert.strictEqual(sentPairs(frames), 50 * 23040, 'all of it');
    const gaps = times.slice(1).map((x, i) => x - times[i]);
    assert.ok(Math.min(...gaps) >= 1, `closest pair ${Math.min(...gaps)} ms`);
    assert.ok(Math.max(...gaps) <= 6.5, `widest gap ${Math.max(...gaps)} ms`);
});

t('blocks arriving unevenly leave no standing delay', () => {
    const { s, clock, frames, block } = streaming(192000);
    let n = 0;
    // Late then early by up to 45 ms, and three at once now and again.
    for (let i = 0; i < 200; i++) {
        block(); n++;
        if (i % 50 === 20) { block(); block(); n += 2; clock.pass(120); }
        clock.pass(i % 2 ? 105 : 15);
        assert.ok(s.iqQueuedMs <= 200, `${s.iqQueuedMs} ms waiting`);
    }
    for (let i = 0; i < 20; i++) { block(); n++; clock.pass(60); }
    assert.ok(s.iqQueuedMs <= 60, `${s.iqQueuedMs} ms still waiting`);
    clock.pass(200);
    assert.strictEqual(sentPairs(frames), n * 11520, 'and nothing lost');
    assert.strictEqual(clock.waiting(), 0);
});

t('a long stall is caught up at once', () => {
    const { s, clock, frames, block } = streaming(96000);
    for (let i = 0; i < 20; i++) block();
    assert.ok(s.iqQueuedMs <= 200);
    clock.pass(300);
    assert.strictEqual(sentPairs(frames), 20 * 5760);
});

t('nothing waiting is sent after iq_stop, or at the old rate', () => {
    const { s, conn, clock, frames, block } = streaming(384000);
    block();
    let n = frames.length;
    s.onText(conn, 'iq_stop:0;');
    clock.pass(500);
    assert.strictEqual(frames.length, n);
    s.onText(conn, 'iq_start:0;');
    block();
    s.update({ mode: 'iq96' });
    n = frames.length;
    s.pushAudio(iqBlock(5760), 5760, 96000);
    clock.pass(500);
    assert.ok(frames.slice(n).every((f) => f.readUInt32LE(4) === 96000));
    s.pushAudio(iqBlock(5760), 5760, 96000);
    s.server = { removeAllListeners() {}, close() {} };
    s.stop();
    assert.strictEqual(clock.waiting(), 0);
});

t('a change of width is announced before its first frame', () => {
    const { s, conn, sent, settle } = iqServer();
    s.onText(conn, 'iq_start:0;');
    settle();
    s.update({ mode: 'iq96' });
    s.pushAudio(iqBlock(100), 100, 96000);
    s.update({ mode: 'iq192' });
    sent.length = 0;
    s.pushAudio(iqBlock(100), 100, 192000);
    assert.deepStrictEqual(sent, ['if_limits:-96000,96000;', 'iq_samplerate:192000;']);
});

t('the tail of the previous mode is not sent as IQ', () => {
    const { s, conn, frames, settle } = iqServer();
    s.onText(conn, 'iq_start:0;');
    settle();
    s.update({ mode: 'iq96' });
    const before = frames.length;
    assert.strictEqual(s.pushAudio(iqBlock(240), 240, 12000), false);
    assert.strictEqual(frames.length, before);
});

t('IQ nobody asked for is sent to nobody — not even as audio', () => {
    // The operator chose IQ themselves while a decoder takes audio: the I/Q
    // pair resampled into a decoder is broadband noise.
    const { s, conn, frames } = iqServer();
    s.onText(conn, 'audio_start:0;');
    s.update({ mode: 'iq96' });
    assert.strictEqual(s.pushAudio(iqBlock(240), 240, 96000), false);
    assert.strictEqual(frames.length, 0);
});

t('audio resumes as audio once the receiver leaves IQ', () => {
    const { s, conn, frames } = iqServer();
    s.onText(conn, 'audio_start:0;');
    s.update({ mode: 'iq96' });
    s.update({ mode: 'usb' });
    assert.strictEqual(s.pushAudio(new Float32Array(480), 240, 12000), true);
    assert.strictEqual(frames[frames.length - 1].readUInt32LE(24), 1, 'RxAudioStream');
});

t('a switch the page made is undone on iq_stop', () => {
    const { s, conn, control, asks, sent, settle } = iqServer();
    s.update({ mode: 'lsb' });
    s.onText(conn, 'iq_start:0;');
    settle();
    s.iqResult({ seq: asks[0].seq, outcome: 'switched', mode: 'iq48' });
    s.update({ mode: 'iq48' });
    sent.length = 0;
    s.onText(conn, 'iq_stop:0;');
    assert.ok(sent.includes('iq_stop:0;'), 'acknowledged at once');
    assert.deepStrictEqual(control.slice(-1), [], 'but nothing undone while the client may be restarting');
    settle();
    assert.deepStrictEqual(control[control.length - 1], { mode: 'lsb' }, 'back where it was');
    assert.strictEqual(sent.filter((x) => x === 'iq_stop:0;').length, 1, 'and told once, not twice');
});

t('the switch is owned even if the answer arrives after the mode', () => {
    // The tuning topic and the command's reply race each other.
    const { s, conn, control, settle } = iqServer();
    s.update({ mode: 'usb' });
    s.onText(conn, 'iq_start:0;');
    settle();
    s.update({ mode: 'iq48' });
    s.onText(conn, 'iq_stop:0;');
    settle();
    assert.deepStrictEqual(control[control.length - 1], { mode: 'usb' });
});

t('a receiver already in IQ when asked is left in IQ', () => {
    const { s, conn, control, asks, settle } = iqServer();
    s.update({ mode: 'iq96' });
    s.onText(conn, 'iq_samplerate:96000;iq_start:0;');
    settle();
    s.iqResult({ seq: asks[0].seq, outcome: 'active', mode: 'iq96' });
    s.onText(conn, 'iq_stop:0;');
    assert.deepStrictEqual(control, [], 'the operator put it there');
});

t('an operator who changes mode meanwhile is not overruled', () => {
    const { s, conn, control, sent, settle } = iqServer();
    s.update({ mode: 'usb' });
    s.onText(conn, 'iq_start:0;');
    settle();
    s.update({ mode: 'iq48' });
    sent.length = 0;
    s.update({ mode: 'am' });   // the operator leaves IQ
    assert.ok(sent.includes('iq_stop:0;'), 'the client is told its IQ stopped');
    assert.strictEqual(s.iq, false);
    assert.deepStrictEqual(control, [], 'and nothing is put back over their choice');
});

t('a declined dialog ends IQ and tells the client', () => {
    const { s, conn, control, asks, sent, settle, statuses } = iqServer();
    s.update({ mode: 'usb' });
    s.onText(conn, 'iq_start:0;');
    settle();
    s.iqResult({ seq: asks[0].seq, outcome: 'asking', mode: 'iq48' });
    assert.strictEqual(s.iq, true, 'still waiting on the operator');
    sent.length = 0;
    s.iqResult({ seq: asks[0].seq, outcome: 'declined' });
    assert.deepStrictEqual(sent, ['iq_stop:0;']);
    assert.deepStrictEqual(control, [], 'nothing to put back');
    assert.strictEqual(statuses[statuses.length - 1].streaming, false);
});

t('refused, locked, unavailable and superseded are all a no', () => {
    for (const outcome of ['refused', 'locked', 'unavailable', 'superseded', 'error']) {
        const { s, conn, asks, sent, settle } = iqServer();
        s.onText(conn, 'iq_start:0;');
        settle();
        sent.length = 0;
        s.iqResult({ seq: asks[0].seq, outcome });
        assert.deepStrictEqual(sent, ['iq_stop:0;'], outcome);
    }
});

t('a different width turned down while streaming keeps the one flowing', () => {
    const { s, conn, asks, sent, settle } = iqServer();
    s.onText(conn, 'iq_samplerate:96000;iq_start:0;');
    settle();
    s.update({ mode: 'iq96' });
    s.onText(conn, 'iq_samplerate:192000;');
    settle();
    sent.length = 0;
    s.iqResult({ seq: asks[1].seq, outcome: 'declined' });
    assert.strictEqual(s.iq, true, 'asked to change width, not to stop');
    assert.deepStrictEqual(sent, ['if_limits:-48000,48000;', 'iq_samplerate:96000;'], 'and told the rate it still has');
});

t('a stale answer is ignored', () => {
    const { s, conn, asks, sent, settle } = iqServer();
    s.onText(conn, 'iq_samplerate:96000;iq_start:0;');
    settle();
    s.onText(conn, 'iq_samplerate:192000;');
    settle();
    sent.length = 0;
    s.iqResult({ seq: asks[0].seq, outcome: 'declined' });
    assert.strictEqual(s.iq, true);
    assert.deepStrictEqual(sent, []);
});

t('an answer while a new question is settling is ignored', () => {
    // The dialog dismissed just as the client asked for a new rate: the new
    // request must not be lost to the old answer.
    const { s, conn, asks, settle, pending } = iqServer();
    s.onText(conn, 'iq_start:0;');
    settle();
    s.onText(conn, 'iq_samplerate:96000;');
    assert.ok(pending());
    s.iqResult({ seq: asks[0].seq, outcome: 'declined' });
    assert.strictEqual(s.iq, true);
    settle();
    assert.strictEqual(asks[asks.length - 1].asked, 'iq96');
});

t('request numbers never repeat across servers', () => {
    // A surface switched off and on is a new server, and an answer still on its
    // way to the old one must not be mistaken for the new one's.
    const a = iqServer();
    a.s.onText(a.conn, 'iq_start:0;');
    a.settle();
    const b = iqServer();
    b.s.onText(b.conn, 'iq_start:0;');
    b.settle();
    assert.notStrictEqual(a.asks[0].seq, b.asks[0].seq);
});

t('iq_stop withdraws a dialog still on screen', () => {
    const { s, conn, asks, settle } = iqServer();
    s.onText(conn, 'iq_start:0;');
    settle();
    s.iqResult({ seq: asks[0].seq, outcome: 'asking', mode: 'iq48' });
    s.onText(conn, 'iq_stop:0;');
    settle();
    const last = asks[asks.length - 1];
    assert.strictEqual(last.asked, null, 'confirming it later would put the receiver in IQ for nobody');
});

t('iq_stop before the question was even put asks nothing', () => {
    const { s, conn, asks, settle, pending, delay } = iqServer();
    s.onText(conn, 'iq_start:0;iq_stop:0;');
    assert.strictEqual(delay(), IQ_LINGER_MS, 'the settle timer is cancelled; only the linger runs');
    assert.ok(settle());
    assert.ok(!pending());
    assert.ok(asks.every((a) => a.asked === null));
});

t('the last client leaving puts the receiver back', () => {
    const { s, conn, control, settle } = iqServer();
    s.update({ mode: 'cwu' });
    s.onText(conn, 'iq_start:0;');
    settle();
    s.update({ mode: 'iq192' });
    conn.onclose();
    assert.strictEqual(s.iq, false);
    assert.deepStrictEqual(control[control.length - 1], { mode: 'cwu' });
});

t('stopping the server puts the receiver back', () => {
    const { s, conn, control, settle } = iqServer();
    s.update({ mode: 'usb' });
    s.onText(conn, 'iq_start:0;');
    settle();
    s.update({ mode: 'iq96' });
    s.server = { removeAllListeners() {}, close() {} };
    s.stop();
    assert.deepStrictEqual(control[control.length - 1], { mode: 'usb' });
});

t('the second receiver has no IQ, and says so', () => {
    const { s, conn, sent, asks, settle } = iqServer();
    sent.length = 0;
    s.onText(conn, 'iq_start:1;');
    settle();
    assert.deepStrictEqual(sent, ['iq_stop:1;']);
    assert.deepStrictEqual(asks, []);
});

t('in IQ, a click inside the panorama moves the VFO and not the receiver', () => {
    const { s, conn, control, sent, settle } = iqServer();
    s.update({ mode: 'usb', frequency: 14050000 });
    s.onText(conn, 'iq_samplerate:96000;iq_start:0;');
    settle();
    s.update({ mode: 'iq96' });
    control.length = 0;
    sent.length = 0;
    s.onText(conn, 'vfo:0,0,14030000;');
    // No `frequency`, which would be a retune: the panorama would jump under the
    // pointer. The page is told where in the stream to listen instead.
    assert.deepStrictEqual(control, [{ iq: { seq: s.iqTuneSeq, frequency: 14030000 } }]);
    assert.deepStrictEqual(sent, ['vfo:0,0,14030000;']);
    sent.length = 0;
    s.onText(conn, 'vfo:0,0;');
    assert.deepStrictEqual(sent, ['vfo:0,0,14030000;'], 'and reads back where it was put');
});

t('in IQ, a click sent as an offset moves the VFO too', () => {
    // SDC's click: `if`, not `vfo`.
    const { s, conn, control, sent, settle } = iqServer();
    s.update({ mode: 'usb', frequency: 14050000 });
    s.onText(conn, 'iq_samplerate:96000;if:0,0,0;iq_start:0;');
    settle();
    s.update({ mode: 'iq96' });
    control.length = 0;
    sent.length = 0;
    s.onText(conn, 'if:0,0,-7916;');
    assert.deepStrictEqual(control, [{ iq: { seq: s.iqTuneSeq, frequency: 14042084 } }]);
    assert.deepStrictEqual(sent, ['vfo:0,0,14042084;', 'if:0,0,-7916;']);
    control.length = 0;
    sent.length = 0;
    s.onText(conn, 'if:0,0;if:0,0,60000;if:0,0,x;if:1,0,500;if:0,1,500;');
    assert.deepStrictEqual(control, [], 'asking, or a place outside the stream, moves nothing');
    assert.deepStrictEqual(sent, ['if:0,0,-7916;', 'if:0,0,-7916;', 'if:0,0,-7916;', 'if:1,0,0;', 'if:0,1,0;']);
});

t('a wide stream lets the client\'s VFO go as far as it reaches', () => {
    // Told 48 kHz either way in a 192 kHz panorama, SDC recentres the receiver
    // for a click further out.
    const { s, conn, control, sent, settle } = iqServer();
    s.update({ mode: 'usb', frequency: 14040000 });
    s.onText(conn, 'iq_samplerate:192000;iq_start:0;');
    settle();
    s.update({ mode: 'iq192' });
    assert.strictEqual(sent.filter((x) => x === 'if_limits:-96000,96000;').length, 1, 'said once');
    control.length = 0;
    s.onText(conn, 'if:0,0,71518;');
    assert.deepStrictEqual(control, [{ iq: { seq: s.iqTuneSeq, frequency: 14111518 } }]);
    const late = fake();
    s.accept(late);
    assert.ok(late.sent.includes('if_limits:-96000,96000;'), 'and to whoever joins');
    // Never less than it always was, and back to that when the stream narrows.
    s.onText(conn, 'iq_samplerate:48000;');
    assert.ok(sent.includes('if_limits:-48000,48000;'));
});

t('the offset a client sends with every start leaves the VFO alone', () => {
    const { s, conn, control, sent, settle } = iqServer();
    s.update({ mode: 'usb', frequency: 14050000 });
    s.onText(conn, 'if:0,0,0;iq_start:0;');
    settle();
    s.update({ mode: 'iq96' });
    s.onText(conn, 'if:0,0,-5000;');
    control.length = 0;
    sent.length = 0;
    s.onText(conn, 'iq_stop:0;if:0,0,0;iq_start:0;');
    assert.deepStrictEqual(control, []);
    assert.ok(sent.includes('if:0,0,-5000;'), 'and the client is told where it is');
});

t('a client starting IQ on a receiver already in it is told where the VFO is', () => {
    const { s, conn, sent } = iqServer();
    s.update({ mode: 'iq96', frequency: 14050000 });
    s.update({ iqVfo: { seq: s.iqTuneSeq, frequency: 14042000, mode: 'cwu' } });
    sent.length = 0;
    s.onText(conn, 'if:0,0,0;iq_start:0;');
    assert.ok(sent.includes('vfo:0,0,14042000;'), sent.join(' '));
});

t('outside IQ there is no offset, and asking for one does not retune', () => {
    const { s, conn, control, sent } = iqServer();
    s.update({ mode: 'usb', frequency: 14050000 });
    sent.length = 0;
    s.onText(conn, 'if:0,0,1500;');
    assert.deepStrictEqual(control, []);
    assert.deepStrictEqual(sent, ['if:0,0,0;']);
});

t('in IQ, a VFO outside the span retunes the centre to it', () => {
    const { s, conn, control, settle } = iqServer();
    s.update({ mode: 'usb', frequency: 14050000 });
    s.onText(conn, 'iq_samplerate:48000;iq_start:0;');
    settle();
    s.update({ mode: 'iq48' });
    control.length = 0;
    s.onText(conn, 'vfo:0,0,14100000;');   // 50 kHz away, span ±24 kHz
    // And the page's own VFO comes to it, rather than staying as far off the new
    // centre as it was off the old one.
    assert.deepStrictEqual(control, [
        { frequency: 14100000, iq: { seq: s.iqTuneSeq, frequency: 14100000 } }]);
});

t('in IQ, dds moves the centre and keeps a VFO still inside it', () => {
    const { s, conn, control, sent, settle } = iqServer();
    s.update({ mode: 'usb', frequency: 7050000 });
    s.onText(conn, 'iq_samplerate:96000;iq_start:0;');
    settle();
    s.update({ mode: 'iq96' });
    s.onText(conn, 'vfo:0,0,7040000;');
    control.length = 0;
    sent.length = 0;
    s.onText(conn, 'dds:0,7060000;');
    assert.deepStrictEqual(control, [
        { frequency: 7060000, iq: { seq: s.iqTuneSeq, frequency: 7040000 } }]);
    assert.deepStrictEqual(sent, ['dds:0,7060000;'], 'the VFO stays on its signal');
    sent.length = 0;
    s.onText(conn, 'dds:0,7200000;');
    assert.deepStrictEqual(sent, ['dds:0,7200000;', 'vfo:0,0,7200000;'], 'until it falls outside');
});

t('leaving IQ brings the VFO back to the receiver', () => {
    const { s, conn, sent, settle } = iqServer();
    s.update({ mode: 'usb', frequency: 7050000 });
    s.onText(conn, 'iq_samplerate:96000;iq_start:0;');
    settle();
    s.update({ mode: 'iq96' });
    s.onText(conn, 'vfo:0,0,7040000;');
    sent.length = 0;
    s.onText(conn, 'iq_stop:0;');
    settle();
    assert.ok(sent.includes('vfo:0,0,7050000;'), sent.join('|'));
});

// --- the VFO the page listens to inside the stream ---------------------------

/** A client taking 96 kHz of IQ, centred on 14.050 MHz, with nothing sent yet. */
function inIQ() {
    const w = iqServer();
    w.s.update({ mode: 'usb', frequency: 14050000 });
    w.s.onText(w.conn, 'iq_samplerate:96000;iq_start:0;');
    w.settle();
    w.s.update({ mode: 'iq96' });
    w.control.length = 0;
    w.sent.length = 0;
    /** The page saying where its VFO is, having dealt with everything so far. */
    w.page = (frequency, mode = 'usb', seq = w.s.iqTuneSeq) => w.s.update({ iqVfo: { seq, frequency, mode } });
    return w;
}

t('in IQ, the page moving its VFO moves the client\'s', () => {
    const { page, sent, control } = inIQ();
    page(14032000);
    assert.deepStrictEqual(sent, ['vfo:0,0,14032000;'], 'the marker and not the panorama');
    page(14032000);
    assert.strictEqual(sent.length, 1, 'said once');
    assert.deepStrictEqual(control, [], 'and never sent back to the page');
});

t('in IQ, a client\'s own click coming back from the page is no news', () => {
    const { s, conn, page, sent } = inIQ();
    s.onText(conn, 'vfo:0,0,14032000;');
    sent.length = 0;
    page(14032000);
    assert.deepStrictEqual(sent, []);
});

t('in IQ, a report from before the latest click does not drag the marker back', () => {
    const { s, conn, page, sent } = inIQ();
    s.onText(conn, 'vfo:0,0,14032000;');
    const first = s.iqTuneSeq;
    s.onText(conn, 'vfo:0,0,14033000;');
    sent.length = 0;
    page(14032000, 'usb', first);
    assert.deepStrictEqual(sent, []);
    // Nor when something else arrives while it is the last thing heard.
    s.update({ frequency: 14050000, mode: 'iq96' });
    assert.deepStrictEqual(sent, []);
    page(14033000);
    assert.deepStrictEqual(sent, []);
});

t('in IQ, where the page really put the VFO is what the client is told', () => {
    // Too near the edge for the filter: the page stops it short.
    const { s, conn, page, sent } = inIQ();
    s.onText(conn, 'vfo:0,0,14098000;');
    sent.length = 0;
    page(14095300);
    assert.deepStrictEqual(sent, ['vfo:0,0,14095300;']);
});

t('in IQ, a change of band is followed whichever half arrives first', () => {
    for (const vfoFirst of [true, false]) {
        const { s, page, sent } = inIQ();
        page(14032000);
        const parts = [() => page(7032000), () => s.update({ frequency: 7050000, mode: 'iq96' })];
        if (!vfoFirst) parts.reverse();
        for (const p of parts) p();
        assert.strictEqual(s.listenHz(), 7032000, `vfo first: ${vfoFirst}`);
        assert.strictEqual(sent.filter((l) => l.startsWith('vfo')).pop(), 'vfo:0,0,7032000;');
    }
});

t('in IQ, a client\'s mode is the listening VFO\'s, and the stream goes on', () => {
    // Sent to the receiver it would take it out of IQ, and end the very stream
    // the client is drawing.
    const { s, conn, control, sent } = inIQ();
    s.onText(conn, 'modulation:0,cw;');
    assert.deepStrictEqual(control, [{ iq: { seq: s.iqTuneSeq, mode: 'cwu' } }]);
    assert.deepStrictEqual(sent, ['modulation:0,cw;']);
    s.onText(conn, 'modulation:0,dsb;');
    assert.strictEqual(control[1].iq.mode, 'dsb', 'which the receiver has not got');
    s.onText(conn, 'modulation:0,wfm;');
    assert.strictEqual(control.length, 2, 'and there is no wide FM to give');
});

t('in IQ, the page\'s mode is the client\'s, unless it already means that', () => {
    const { s, conn, page, sent } = inIQ();
    page(14050000, 'cwl');
    assert.deepStrictEqual(sent, ['modulation:0,cw;']);
    s.onText(conn, 'modulation:0,digu;');
    sent.length = 0;
    page(14050000, 'usb');
    assert.deepStrictEqual(sent, [], 'DIGU is USB here, and stays DIGU there');
    page(14050000, 'ecss');
    assert.deepStrictEqual(sent, ['modulation:0,sam;']);
});

t('a client on audio is not moved by the page\'s IQ VFO', () => {
    // WSJT-X, on a receiver its operator has put into IQ by hand.
    const { s, conn, sent, control } = server();
    s.update({ frequency: 14074000, mode: 'usb' });
    s.onText(conn, 'audio_start:0;');
    s.update({ mode: 'iq96' });
    sent.length = 0;
    control.length = 0;
    s.update({ iqVfo: { seq: 0, frequency: 14080000, mode: 'cwu' } });
    assert.deepStrictEqual(sent, []);
    s.onText(conn, 'vfo:0,0,14076000;modulation:0,lsb;');
    assert.deepStrictEqual(control, [{ frequency: 14076000 }, { mode: 'lsb' }]);
});

t('back out of IQ, the client is on the receiver\'s dial and mode again', () => {
    const { s, conn, page, sent, settle } = inIQ();
    page(14032000, 'cwu');
    sent.length = 0;
    s.onText(conn, 'iq_stop:0;');
    settle();
    s.update({ iqVfo: { seq: s.iqTuneSeq, frequency: null, mode: null } });
    s.update({ frequency: 14050000, mode: 'usb' });
    assert.ok(sent.includes('vfo:0,0,14050000;'), sent.join('|'));
    assert.ok(sent.includes('modulation:0,usb;'), sent.join('|'));
});

// --- clients that will not take no for an answer (SDC) ----------------------
//
// Seen on the wire from SDC set to 96 kHz on a receiver that allows 48: it
// answers every iq_samplerate that is not its own by asking again; it restarts
// IQ (iq_stop, then iq_start half a second later) after about a second and a
// half without frames, and on any rate it did not ask for.

t('a refused rate is answered once, not every time it is asked again', () => {
    const { s, conn, sent } = iqServer();
    s.update({ mode: 'usb', allowedIQModes: ['iq48'] });
    sent.length = 0;
    s.onText(conn, 'iq_samplerate:96000;');
    assert.deepStrictEqual(sent, ['iq_samplerate:48000;']);
    for (let i = 0; i < 50; i++) s.onText(conn, 'iq_samplerate:96000;');
    assert.deepStrictEqual(sent, ['iq_samplerate:48000;'], 'no reply for the loop to feed on');
});

t('a rate the session grants is still echoed every time', () => {
    const { s, conn, sent } = iqServer();
    s.update({ mode: 'usb', allowedIQModes: ['iq48', 'iq96'] });
    sent.length = 0;
    s.onText(conn, 'iq_samplerate:96000;iq_samplerate:96000;');
    assert.deepStrictEqual(sent, ['iq_samplerate:96000;', 'iq_samplerate:96000;'], 'TCI confirms by echo');
});

t('a refused rate is answered again once the answer would differ', () => {
    const { s, conn, sent } = iqServer();
    s.update({ mode: 'usb', allowedIQModes: ['iq48'] });
    s.onText(conn, 'iq_samplerate:96000;');
    sent.length = 0;
    s.update({ allowedIQModes: ['iq48', 'iq96'] });
    s.onText(conn, 'iq_samplerate:96000;');
    assert.deepStrictEqual(sent, ['iq_samplerate:96000;']);
});

t('a second client asking the same is answered too', () => {
    const { s, conn, sent } = iqServer();
    s.update({ mode: 'usb', allowedIQModes: ['iq48'] });
    s.onText(conn, 'iq_samplerate:96000;');
    const other = fake();
    s.accept(other);
    sent.length = 0;
    s.onText(other, 'iq_samplerate:96000;');
    assert.ok(other.sent.includes('iq_samplerate:48000;'));
});

t('the panel tells the operator what rate to set the client to', () => {
    const { s, conn, statuses } = iqServer();
    s.update({ mode: 'usb', allowedIQModes: ['iq48'] });
    s.onText(conn, 'iq_samplerate:96000;iq_start:0;');
    assert.match(statuses[statuses.length - 1].detail, /asked for 96 kHz; set it to 48 kHz/);
});

t('a client restarting IQ keeps the dialog it is waiting on', () => {
    const { s, conn, asks, sent, settle, delay } = iqServer();
    s.update({ mode: 'usb', allowedIQModes: ['iq48'] });
    s.onText(conn, 'iq_start:0;iq_samplerate:96000;');
    settle();
    s.iqResult({ seq: asks[0].seq, outcome: 'asking', mode: 'iq48' });
    sent.length = 0;
    s.onText(conn, 'iq_stop:0;');
    assert.deepStrictEqual(sent, ['iq_stop:0;'], 'acknowledged');
    assert.strictEqual(delay(), IQ_LINGER_MS);
    s.onText(conn, 'iq_start:0;');
    assert.ok(sent.includes('iq_start:0;'));
    assert.strictEqual(delay(), null, 'nothing pending: no teardown, no new question');
    assert.strictEqual(asks.length, 1, 'the dialog on screen was neither withdrawn nor asked again');
    // And the operator's answer to it still counts.
    s.iqResult({ seq: asks[0].seq, outcome: 'switched', mode: 'iq48' });
    s.update({ mode: 'iq48' });
    assert.strictEqual(s.iq, true);
});

t('a client restarting IQ gets frames again at once, and no rate it has been told', () => {
    const { s, conn, asks, sent, frames, settle } = iqServer();
    s.update({ mode: 'usb', allowedIQModes: ['iq48'] });
    s.onText(conn, 'iq_start:0;iq_samplerate:96000;');
    settle();
    s.iqResult({ seq: asks[0].seq, outcome: 'switched', mode: 'iq48' });
    s.update({ mode: 'iq48' });
    assert.ok(s.pushAudio(iqBlock(960), 960, 48000));
    s.onText(conn, 'iq_stop:0;');
    const before = frames.length;
    assert.strictEqual(s.pushAudio(iqBlock(960), 960, 48000), false, 'nothing sent while stopped');
    assert.strictEqual(frames.length, before);
    s.onText(conn, 'iq_start:0;');
    sent.length = 0;
    assert.ok(s.pushAudio(iqBlock(960), 960, 48000), 'flowing again, no question asked');
    assert.strictEqual(asks.length, 1);
    assert.ok(!sent.includes('iq_samplerate:48000;'), 'told once already');
});

t('a restart that asks for a different rate is a new question', () => {
    const { s, conn, asks, settle } = iqServer();
    s.update({ mode: 'usb', allowedIQModes: ['iq48', 'iq96'] });
    s.onText(conn, 'iq_samplerate:48000;iq_start:0;');
    settle();
    s.iqResult({ seq: asks[0].seq, outcome: 'asking', mode: 'iq48' });
    s.onText(conn, 'iq_stop:0;iq_samplerate:96000;iq_start:0;');
    assert.ok(settle());
    assert.strictEqual(asks[asks.length - 1].asked, 'iq96');
});

t('a client that stops and stays stopped is let go after the linger', () => {
    const { s, conn, control, asks, sent, settle } = iqServer();
    s.update({ mode: 'usb' });
    s.onText(conn, 'iq_start:0;');
    settle();
    s.iqResult({ seq: asks[0].seq, outcome: 'switched', mode: 'iq48' });
    s.update({ mode: 'iq48' });
    s.onText(conn, 'iq_stop:0;');
    assert.strictEqual(s.iq, true, 'held');
    settle();
    assert.strictEqual(s.iq, false);
    assert.deepStrictEqual(control[control.length - 1], { mode: 'usb' });
    assert.strictEqual(sent.filter((x) => x === 'iq_stop:0;').length, 1);
});

// --- the operator's choice beats the client's ---------------------------------

t('a client cannot put the receiver back into IQ the operator left', () => {
    // Seen with SDC: the operator went from IQ 96 to plain IQ, the client was
    // told IQ stopped, restarted two seconds later, and the switch put the
    // receiver straight back into IQ 96.
    const { s, conn, control, asks, sent, settle } = iqServer();
    s.update({ mode: 'iq96', allowedIQModes: ['iq48', 'iq96'] });
    s.onText(conn, 'iq_samplerate:96000;iq_start:0;');
    settle();
    s.iqResult({ seq: asks[0].seq, outcome: 'active', mode: 'iq96' });
    s.update({ mode: 'iq' });                // the operator, to plain IQ
    assert.ok(sent.includes('iq_stop:0;'));
    const asked = asks.filter((a) => a.asked).length;
    sent.length = 0;
    s.onText(conn, 'iq_start:0;');
    assert.ok(sent.includes('iq_start:0;'), 'acknowledged');
    settle();
    assert.strictEqual(asks.filter((a) => a.asked).length, asked, 'no question, no switch');
    assert.deepStrictEqual(control, []);
    assert.strictEqual(s.pushAudio(iqBlock(240), 240, 12000), false, 'and no frames from plain IQ');
});

t('the operator picking an IQ width again gives the waiting client its frames', () => {
    const { s, conn, asks, frames, settle } = iqServer();
    s.update({ mode: 'iq96', allowedIQModes: ['iq48', 'iq96'] });
    s.onText(conn, 'iq_samplerate:96000;iq_start:0;');
    settle();
    s.iqResult({ seq: asks[0].seq, outcome: 'active', mode: 'iq96' });
    s.update({ mode: 'usb' });
    s.onText(conn, 'iq_start:0;');
    settle();
    s.update({ mode: 'iq48' });              // the operator again
    assert.ok(s.pushAudio(iqBlock(960), 960, 48000));
    assert.strictEqual(frames[frames.length - 1].readUInt32LE(4), 48000);
    assert.strictEqual(s.iqVeto, false);
});

t('a client is not put back into the dialog the operator declined', () => {
    const { s, conn, asks, settle } = iqServer();
    s.update({ mode: 'usb', allowedIQModes: ['iq48'] });
    s.onText(conn, 'iq_samplerate:96000;iq_start:0;');
    settle();
    s.iqResult({ seq: asks[0].seq, outcome: 'declined' });
    const asked = asks.filter((a) => a.asked).length;
    for (let i = 0; i < 3; i++) {
        s.onText(conn, 'iq_start:0;');
        settle();
        s.onText(conn, 'iq_stop:0;');
        settle();
    }
    assert.strictEqual(asks.filter((a) => a.asked).length, asked);
});

t('the panel says the client is waiting on the operator', () => {
    const { s, conn, asks, statuses, settle } = iqServer();
    s.update({ mode: 'usb', allowedIQModes: ['iq48'] });
    s.onText(conn, 'iq_samplerate:48000;iq_start:0;');
    settle();
    s.iqResult({ seq: asks[0].seq, outcome: 'declined' });
    s.onText(conn, 'iq_start:0;');
    assert.match(statuses[statuses.length - 1].detail, /pick an IQ width/);
});

t('a new session starts with no refusal held against it', () => {
    const { s, conn, asks, settle } = iqServer();
    s.update({ mode: 'usb', allowedIQModes: ['iq48'] });
    s.onText(conn, 'iq_start:0;');
    settle();
    s.iqResult({ seq: asks[0].seq, outcome: 'declined' });
    conn.onclose();
    const next = fake();
    s.accept(next);
    const before = asks.filter((a) => a.asked).length;
    s.onText(next, 'iq_start:0;');
    settle();
    assert.strictEqual(asks.filter((a) => a.asked).length, before + 1);
});

t('a client that does not like the width the operator chose is told it, once', () => {
    // The operator went from IQ 96 to IQ 48 with SDC streaming at 96. SDC asks
    // for 96 again on every rate that is not its own.
    const { s, conn, asks, sent, settle } = iqServer();
    s.update({ mode: 'iq96', allowedIQModes: ['iq48', 'iq96'] });
    s.onText(conn, 'iq_samplerate:96000;iq_start:0;');
    settle();
    s.iqResult({ seq: asks[0].seq, outcome: 'active', mode: 'iq96' });
    s.update({ mode: 'iq48' });
    s.pushAudio(iqBlock(960), 960, 48000);
    assert.ok(sent.includes('iq_samplerate:48000;'));
    sent.length = 0;
    const asked = asks.length;
    s.onText(conn, 'iq_samplerate:96000;');
    assert.deepStrictEqual(sent, ['iq_samplerate:48000;'], 'not its own rate echoed back');
    s.onText(conn, 'iq_samplerate:96000;iq_samplerate:96000;');
    assert.deepStrictEqual(sent, ['iq_samplerate:48000;'], 'and then quiet');
    assert.strictEqual(asks.length, asked, 'the operator\'s width stands');
    assert.strictEqual(settle(), false);
});

t('the last client leaving during the linger ends IQ at once', () => {
    const { s, conn, control, asks, settle, pending } = iqServer();
    s.update({ mode: 'usb' });
    s.onText(conn, 'iq_start:0;');
    settle();
    s.iqResult({ seq: asks[0].seq, outcome: 'switched', mode: 'iq48' });
    s.update({ mode: 'iq48' });
    s.onText(conn, 'iq_stop:0;');
    conn.onclose();
    assert.strictEqual(s.iq, false);
    assert.ok(!pending(), 'the linger is cancelled with it');
    assert.deepStrictEqual(control[control.length - 1], { mode: 'usb' });
});

t('the panel says IQ is flowing, and at what rate', () => {
    const { s, conn, statuses, settle } = iqServer();
    s.onText(conn, 'iq_start:0;');
    assert.match(statuses[statuses.length - 1].detail, /IQ requested/);
    settle();
    s.update({ mode: 'iq192' });
    assert.match(statuses[statuses.length - 1].detail, /sending IQ at 192 kHz/);
});

t('a slow client is skipped by time, not a fixed size', () => {
    const { s, conn, frames, settle } = iqServer();
    s.onText(conn, 'iq_start:0;');
    settle();
    s.update({ mode: 'iq192' });
    // 400 KB backlog: over the audio limit, under half a second at 192 kHz.
    conn.socket.writableLength = 400 * 1024;
    assert.strictEqual(s.pushAudio(iqBlock(100), 100, 192000), true);
    conn.socket.writableLength = 1024 * 1024;
    const before = frames.length;
    assert.strictEqual(s.pushAudio(iqBlock(100), 100, 192000), false);
    assert.strictEqual(frames.length, before);
});

process.on('exit', () => console.log(`\n${pass} passed`));
