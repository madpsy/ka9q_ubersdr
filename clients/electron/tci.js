'use strict';

// TCI — Expert Electronics' transceiver control protocol.
//
// Unlike flrig and rigctld, this one runs in the receiver window rather than in
// the main process: TCI is carried over a WebSocket, the main process has none
// (Electron 34 is on Node 20, which predates the global), and hand-rolling
// RFC 6455 to reach a protocol that asked to be implemented precisely is
// exactly the wrong trade. The renderer has a correct WebSocket already, and
// nothing forbids it opening one to localhost. So this file is browser code,
// bundled into receiver-preload.js.
//
// ── The protocol ──────────────────────────────────────────────────────────
//
// Text frames, each carrying one or more commands. A command is
//
//     name:arg1,arg2,…;      or, with no arguments,      name;
//
// and one frame may hold several, so a frame is split on ';' rather than
// assumed to be a single command.
//
// The server opens by describing itself and then says it is ready. In the order
// clients/python/tci_server.py sends them:
//
//     device:<name>;  protocol:<version>;  trx_count:<n>;
//     vfo_limits:<min>,<max>;  if_limits:<low>,<high>;
//     modulations_list:am,sam,dsb,lsb,usb,cw,nfm,wfm,digl,digu,spec,drm;
//     audio_samplerate:<hz>;  iq_samplerate:<hz>;
//     …per receiver: rx_enable, dds, vfo (per VFO), modulation, split_enable, trx…
//     ready;
//
// Nothing is sent by the client during the handshake — notably not `start;`,
// which is the *power* command and would switch a transceiver on.
//
// Afterwards the same messages arrive unsolicited whenever the radio changes,
// and the two worth acting on are:
//
//     vfo:<rx>,<vfo>,<hz>       the tuned frequency
//     modulation:<rx>,<mode>    the mode
//     trx:<rx>,<true|false>     PTT
//
// `dds` is deliberately *not* treated as the frequency, though the Python
// client does: dds is the panorama's centre and vfo is where the receiver is
// listening. Dragging the panorama on a SunSDR moves the former and not the
// latter, and following it would drag this receiver off frequency for a gesture
// that never retuned anything.
//
// ── Receivers, or slices ───────────────────────────────────────────────────
//
// TCI addresses several receivers, and sets no limit on how many. A SunSDR has
// two; AetherSDR, in front of a Flex, presents each slice as one. The first is
// the one a single-receiver sync means, and is what `frequency` and `mode`
// report. The first SLICES of them are also reported together, as `slices`, for
// putting each on a VFO of its own — see slicePatches.
//
// VFO 0 of each. A receiver's VFO 1 is its transmit side under split.

const DEFAULT_PORT = 40001;

// As many slices as there are VFOs to put them on: A, B, C and D.
const SLICE_VFOS = ['A', 'B', 'C', 'D'];
const SLICES = SLICE_VFOS.length;

// How long to wait for `ready;`. The handshake is a dozen small frames over a
// local socket; anything slower than this is not a TCI server.
const READY_MS = 5000;

// TCI's modulation names against v2's. `cw` has no sideband in TCI, so it reads
// as CW-upper and both of v2's CW modes write back to it — except to a radio
// that lists `cwr`, AetherSDR's name for CW-lower, which gets that for cwl.
//
// The data modes are sidebands with a convention attached: a slice on FT8 is in
// DIGU, and what hears the same thing here is USB. Read only — SDR_TO_TCI never
// writes one. Knowing DIGU for USB also keeps a receiver in USB from "correcting"
// the radio out of its data mode.
//
// `fm` is AetherSDR's too, and is a Flex's ordinary two-way FM: this receiver's
// nfm, where TCI's own wide FM is `wfm`.
//
// dsb, rtty, spec and drm are absent on purpose: they are read and shown as
// whatever the radio called them, but never mapped, so nothing tries to put
// this receiver into a mode it has no equivalent for.
const TCI_TO_SDR = {
    usb: 'usb', lsb: 'lsb',
    digu: 'usb', digl: 'lsb',
    cw: 'cwu', cwr: 'cwl',
    am: 'am', sam: 'sam',
    nfm: 'nfm', fm: 'nfm', wfm: 'fm',
};
const SDR_TO_TCI = {
    usb: 'usb', lsb: 'lsb',
    cwu: 'cw', cwl: 'cw',
    am: 'am', sam: 'sam',
    nfm: 'nfm', fm: 'wfm',
};

/**
 * Splits a frame into its commands.
 *
 * Exported because it is the whole of the wire format and worth pinning by
 * test: a frame may carry several commands, arguments are comma-separated, and
 * a command may have none at all.
 */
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

/** One live link to a TCI radio. Same surface as FlrigLink and RigctlLink. */
class TciLink {
    constructor({ host, port, onState }) {
        this.host = host || '127.0.0.1';
        this.port = Number(port) || DEFAULT_PORT;
        this.onState = onState;
        this.ws = null;
        this.stopped = false;
        this.failing = false;
        this.retry = null;
        this.readyTimer = null;

        // What the radio has told us. Reported as one state whenever any of it
        // changes, because the panel wants a picture rather than a diff.
        this.frequency = null;
        this.mode = null;
        this.tx = false;
        // Per receiver number: { frequency, mode, enabled }. `enabled` is null
        // until the radio says, and only a plain false takes one out of play.
        this.receivers = new Map();
        // The receivers transmitting — see onTrx.
        this.keyed = new Set();
        this.ready = false;
        // The modulations this radio admits to. A mode outside the list is
        // never sent: TCI has no reply to a command, so an unsupported one is
        // silently ignored, and knowing beforehand is the only way to avoid it.
        this.modulations = null;
    }

    start() {
        this.open();
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.retry);
        clearTimeout(this.readyTimer);
        this.retry = null;
        const ws = this.ws;
        this.ws = null;
        if (ws) {
            ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null;
            try { ws.close(); } catch (e) { /* already gone */ }
        }
    }

    open() {
        if (this.stopped || this.ws) return;
        let ws;
        try {
            ws = new WebSocket(`ws://${this.host}:${this.port}`);
        } catch (e) {
            this.fail(e.message || 'bad address');
            return;
        }
        this.ws = ws;
        // The handshake says what there is. A slice closed while the link was
        // down is simply not mentioned, and must not be remembered as open.
        this.receivers.clear();
        this.keyed.clear();
        this.tx = false;
        // Binary frames are audio and IQ, which this has no use for. Asking for
        // arraybuffer rather than the default Blob keeps them cheap to discard.
        ws.binaryType = 'arraybuffer';

        // `ready;` is the end of the handshake. A socket that opens and then
        // says nothing is something else listening on the port, and saying so
        // beats waiting for ever.
        this.readyTimer = setTimeout(() => {
            if (!this.ready) this.fail('no TCI handshake — is that a TCI server?');
        }, READY_MS);

        ws.onmessage = (event) => {
            if (typeof event.data !== 'string') return;   // audio/IQ
            this.onFrame(event.data);
        };
        ws.onerror = () => { /* close follows, and carries the outcome */ };
        ws.onclose = () => {
            if (this.stopped || this.ws !== ws) return;
            this.fail(this.ready ? 'connection closed' : 'could not connect');
        };
    }

    fail(message) {
        clearTimeout(this.readyTimer);
        const ws = this.ws;
        this.ws = null;
        this.ready = false;
        if (ws) {
            ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null;
            try { ws.close(); } catch (e) { /* already gone */ }
        }
        // Once per spell of failure, as the other links do.
        if (!this.failing) {
            this.failing = true;
            this.onState({ connected: false, tx: false, slices: [], error: `TCI: ${message}` });
        }
        // Retried at human speed: what is being waited for is a radio being
        // switched on, or an address being corrected.
        if (!this.stopped && !this.retry) {
            this.retry = setTimeout(() => { this.retry = null; this.open(); }, 1000);
        }
    }

    onFrame(text) {
        let changed = false;
        for (const { name, args } of parseFrame(text)) {
            switch (name) {
                case 'modulations_list':
                    this.modulations = new Set(args.map((m) => m.toLowerCase()));
                    break;
                case 'vfo':
                    // vfo:<rx>,<vfo>,<hz> — each receiver's first VFO.
                    if (args.length >= 3 && args[1] === '0') {
                        const hz = parseInt(args[2], 10);
                        if (Number.isFinite(hz) && this.setReceiver(args[0], { frequency: hz })) changed = true;
                    }
                    break;
                case 'modulation':
                    if (args.length >= 2 && this.setReceiver(args[0], { mode: args[1].toLowerCase() })) {
                        changed = true;
                    }
                    break;
                case 'rx_enable':
                    // A second receiver switched off, or a slice opened or
                    // closed. A closed one cannot still be transmitting.
                    if (args.length >= 2) {
                        const enabled = args[1].toLowerCase() === 'true';
                        if (this.setReceiver(args[0], { enabled })) changed = true;
                        if (!enabled && this.onTrx(args[0], false)) changed = true;
                    }
                    break;
                case 'trx':
                    // trx:<rx>,<true|false>[,<source>] — the third argument says
                    // what keyed it, and is not ours to care about.
                    if (args.length >= 2 && this.onTrx(args[0], args[1].toLowerCase() === 'true')) changed = true;
                    break;
                case 'ready':
                    clearTimeout(this.readyTimer);
                    this.ready = true;
                    this.failing = false;
                    changed = true;
                    break;
                default:
                    break;      // device, protocol, limits, sample rates, …
            }
        }
        if (changed && this.ready) this.report();
    }

    /**
     * Something about receiver `rx`. Returns whether it is news — which, for a
     * receiver past the ones followed, it never is.
     */
    setReceiver(rx, patch) {
        const n = /^\d+$/.test(rx) ? Number(rx) : -1;
        if (n < 0 || n >= SLICES) return false;
        const was = this.receivers.get(n) || { frequency: null, mode: null, enabled: null };
        if (Object.keys(patch).every((k) => was[k] === patch[k])) return false;
        this.receivers.set(n, { ...was, ...patch });
        // The first one is also the radio, to a sync that follows only one.
        if (n === 0) {
            if (patch.frequency !== undefined) this.frequency = patch.frequency;
            if (patch.mode !== undefined) this.mode = patch.mode;
        }
        return true;
    }

    /**
     * Receiver `rx` keyed or unkeyed. Returns whether the radio started or
     * stopped transmitting.
     *
     * Any receiver, not only the first and not only the ones followed: muting on
     * transmit is about the station's own signal, whichever slice sent it. One
     * transmitter, so a new one keyed replaces the last — a radio that moved
     * its transmit slice mid-over may never mention the old one again, and the
     * receiver would stay muted for good.
     */
    onTrx(rx, on) {
        if (on) { this.keyed.clear(); this.keyed.add(rx); }
        // A receiver number below zero is "none in particular": the transmit
        // slice has gone.
        else if (rx.startsWith('-')) this.keyed.clear();
        else this.keyed.delete(rx);
        const tx = this.keyed.size > 0;
        if (tx === this.tx) return false;
        this.tx = tx;
        return true;
    }

    /**
     * The receivers in play, in order: `{ rx, frequency, mode, sdrMode }`.
     * Those switched off, or not yet given a frequency, are left out.
     */
    slices() {
        return Array.from(this.receivers.entries())
            .filter(([, r]) => r.enabled !== false && r.frequency > 0)
            .sort(([a], [b]) => a - b)
            .map(([rx, r]) => ({
                rx,
                frequency: r.frequency,
                mode: r.mode ? r.mode.toUpperCase() : null,
                sdrMode: r.mode ? (TCI_TO_SDR[r.mode] || null) : null,
            }));
    }

    report() {
        this.onState({
            connected: true,
            error: null,
            frequency: this.frequency,
            mode: this.mode ? this.mode.toUpperCase() : null,
            sdrMode: this.mode ? (TCI_TO_SDR[this.mode] || null) : null,
            tx: this.tx,
            slices: this.slices(),
        });
    }

    send(command) {
        if (!this.ws || this.ws.readyState !== 1) return false;
        this.ws.send(command);
        return true;
    }

    setFrequency(hz) {
        // Receiver 0, VFO 0 — the one being followed.
        this.send(`vfo:0,0,${Math.round(Number(hz))};`);
        return Promise.resolve(true);
    }

    setMode(sdrMode) {
        const mode = sdrMode === 'cwl' && this.modulations && this.modulations.has('cwr')
            ? 'cwr' : SDR_TO_TCI[sdrMode];
        if (!mode) return Promise.resolve(false);
        // Refused quietly by the radio if it has no such modulation, and TCI
        // has no way to say so — hence the list from the handshake.
        if (this.modulations && !this.modulations.has(mode)) return Promise.resolve(false);
        this.send(`modulation:0,${mode};`);
        return Promise.resolve(true);
    }
}

/**
 * What has to be sent to the page to put each slice on its VFO: a list of
 * `{ id, frequency?, mode? }` for the page API's `vfotune`, empty when nothing
 * moved. The first receiver goes to A, the second to B, and so on.
 *
 * `last` is a Map this keeps, of what each was last sent. Only differences go
 * out, so a VFO the operator has moved by hand stays moved until its slice next
 * does — the way following one receiver has always worked. A slice that closed
 * is forgotten and its VFO left where it is; opened again, it is sent afresh.
 *
 * `syncFrequency` and `syncMode` are the panel's switches. What is not being
 * synced is forgotten too, so switching one on brings the VFOs into line there
 * and then rather than at the next turn of the dial.
 */
function slicePatches(slices, last, { syncFrequency = true, syncMode = true } = {}) {
    const open = new Set(slices.map((s) => s.rx));
    for (const rx of Array.from(last.keys())) if (!open.has(rx)) last.delete(rx);

    const out = [];
    for (const { rx, frequency, sdrMode } of slices) {
        const id = SLICE_VFOS[rx];
        if (!id) continue;
        const was = last.get(rx) || {};
        const patch = {};
        if (syncFrequency && frequency !== was.frequency) patch.frequency = frequency;
        // A mode with no equivalent here leaves the VFO in the one it has, and
        // what was last sent alone with it.
        if (syncMode && sdrMode && sdrMode !== was.mode) patch.mode = sdrMode;
        last.set(rx, {
            frequency: syncFrequency ? frequency : undefined,
            mode: syncMode ? (sdrMode || was.mode) : undefined,
        });
        if (Object.keys(patch).length) out.push({ id, ...patch });
    }
    return out;
}

module.exports = {
    TciLink, parseFrame, slicePatches, TCI_TO_SDR, SDR_TO_TCI, SLICE_VFOS, DEFAULT_PORT,
};
