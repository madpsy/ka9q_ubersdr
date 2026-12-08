// CW Spots Graph — waterfall view.
//
// The band's own spectrum, turned on its side and drawn behind the spots: time
// along the x axis, frequency up the y axis, the same two axes as the chart, so
// a CQ spot sits on the trace of the signal it was decoded from.
//
// The source is the server's per-band spectrum stream
// (/api/noisefloor/spectrum/stream?band=…), not the receiver window's
// waterfall. That one follows the operator's dial and zoom, which this page
// moves on every hover-tune; this one is a fixed FFT of the whole band — 200 Hz
// a bin by default — that nobody's tuning changes, and it costs the server
// nothing, being read from buffers the noise-floor monitor fills anyway. Every
// frame carries the server's timestamp, the clock the spots are stamped with,
// so the two line up on the time axis.
//
// History is kept from when the waterfall was turned on for a band: one column
// per second, the strongest reading in that second (so CW keying does not
// flicker), in a ring as long as the longest Max Age.
//
// No Chart.js here. A waterfall is an image with dots on it; this draws both,
// with axes, labels, the Runners column and a tooltip, on one canvas. What the
// two views share — the filtered spots, the runners and how the column is laid
// out, the tooltip text, tuning and lookups — is in graph.js, so they behave as
// one view drawn two ways.
//
// Loaded before graph.js. Its functions use graph.js's helpers (cwGraph…) only
// when called, by which time both scripts have run.

// ── The SPEC frame format ───────────────────────────────────────────────────
//
// A copy of static/v2/src/lib/specFrame.js (parseFrame, scaleOf, applyBody), as
// band_activity.html also carries one: this is a plain page with no build step
// and cannot import it. That file is the definition; see it for the format.

const CW_WF_FRAME_FULL = 0x03;
const CW_WF_FRAME_DELTA = 0x04;
const CW_WF_FRAME_V2_FULL = 0x05;
const CW_WF_FRAME_V2_DELTA = 0x06;

function cwWfParseFrame(u8) {
    if (!u8 || u8.length < 22) return null;
    if (u8[0] !== 0x53 || u8[1] !== 0x50 || u8[2] !== 0x45 || u8[3] !== 0x43) return null;
    const version = u8[4];
    const flags = u8[5];
    // The timestamp is a uint64 of nanoseconds; milliseconds fit a double.
    const tsAt = version === 2 ? 8 : 6;
    if (version === 2 && u8.length < 24) return null;
    if (version !== 1 && version !== 2) return null;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const lo = dv.getUint32(tsAt, true);
    const hi = dv.getUint32(tsAt + 4, true);
    const tsMs = (hi * 4294967296 + lo) / 1e6;
    return { version, flags, tsMs, body: u8.subarray(version === 2 ? 24 : 22) };
}

function cwWfScaleOf(body) {
    if (!body || body.length < 3 || body[2] === 0) return null;
    return { ref: ((body[0] | (body[1] << 8)) << 16) >> 16, step: body[2] };
}

// Folds a frame into `codes`: the array to keep, or null when the frame cannot
// be used (a delta with nothing under it, a wrong width, a malformed length).
function cwWfApplyBody(codes, frame, n) {
    const { flags, body } = frame;
    if (flags === CW_WF_FRAME_V2_FULL) {
        if (body.length - 3 !== n || !cwWfScaleOf(body)) return null;
        const next = codes && codes.length === n ? codes : new Uint8Array(n);
        next.set(body.subarray(3));
        return next;
    }
    if (flags === CW_WF_FRAME_FULL) {
        if (body.length !== n) return null;
        const next = codes && codes.length === n ? codes : new Uint8Array(n);
        next.set(body);
        return next;
    }
    if (flags === CW_WF_FRAME_V2_DELTA) {
        if (!codes) return null;
        const maskLen = (n + 7) >> 3;
        if (body.length < maskLen) return null;
        let expected = 0;
        for (let b = 0; b < maskLen; b++) {
            let m = body[b];
            while (m) { expected++; m &= m - 1; }
        }
        if (body.length !== maskLen + expected) return null;
        let vi = maskLen;
        for (let i = 0; i < n; i++) {
            if (body[i >> 3] & (1 << (i & 7))) codes[i] = body[vi++];
        }
        return codes;
    }
    if (flags === CW_WF_FRAME_DELTA) {
        if (!codes || body.length < 2) return null;
        const count = body[0] | (body[1] << 8);
        if (2 + count * 3 > body.length) return null;
        for (let i = 0; i < count; i++) {
            const off = 2 + i * 3;
            const idx = body[off] | (body[off + 1] << 8);
            if (idx < n) codes[idx] = body[off + 2];
        }
        return codes;
    }
    return null;
}

// ── The bands the receiver has a spectrum for ───────────────────────────────

let cwWfBandsPromise = null;

// { bands: Map(name → meta), reason } — reason set when there are none.
function cwWfLoadBands() {
    if (!cwWfBandsPromise) {
        cwWfBandsPromise = fetch('/api/noisefloor/config')
            .then(async (resp) => {
                if (!resp.ok) {
                    return { bands: new Map(), reason: 'This receiver does not run band spectrum monitoring' };
                }
                const cfg = await resp.json();
                const bands = new Map();
                for (const b of (cfg && cfg.bands) || []) {
                    if (b && b.name && b.bin_count > 0 && b.bin_bandwidth > 0 && b.center_frequency > 0) {
                        bands.set(String(b.name).toLowerCase(), b);
                    }
                }
                return { bands, reason: bands.size ? '' : 'This receiver has no band spectrum configured' };
            })
            .catch(() => ({ bands: new Map(), reason: 'Could not reach the band spectrum service' }));
    }
    return cwWfBandsPromise;
}

// ── History ─────────────────────────────────────────────────────────────────

// Values are kept as whole dB + 200 in a byte: −200 to +55 dBFS, 0 meaning no
// reading. A second's column is the strongest value seen in it.
const CW_WF_DB_OFFSET = 200;
// The longest Max Age is an hour; a minute more so its left edge is filled.
const CW_WF_MAX_SECONDS = 3660;
// Bounds the memory a wide band costs: seconds × bins, in bytes for the values
// and four times that for the image. 10 M cells is 40 MB of image at most — the
// widest default band, 80m at 2500 bins, still gets the full hour.
const CW_WF_MAX_CELLS = 10e6;

// The colour scale. The palette runs dark blue at the noise floor through cyan
// and yellow to red; the range follows the band, slowly, so the picture does
// not breathe (the same idea as v2's band spectrum, simpler).
const CW_WF_PALETTE = [
    [0.00, [4, 8, 24]],
    [0.20, [10, 40, 110]],
    [0.45, [0, 150, 200]],
    [0.65, [90, 220, 120]],
    [0.80, [250, 225, 30]],
    [0.92, [255, 120, 0]],
    [1.00, [255, 30, 30]],
];

function cwWfColourAt(f) {
    const p = CW_WF_PALETTE;
    if (f <= 0) return p[0][1];
    if (f >= 1) return p[p.length - 1][1];
    for (let i = 1; i < p.length; i++) {
        if (f <= p[i][0]) {
            const [f0, c0] = p[i - 1];
            const [f1, c1] = p[i];
            const t = (f - f0) / (f1 - f0);
            return [0, 1, 2].map(k => Math.round(c0[k] + (c1[k] - c0[k]) * t));
        }
    }
    return p[p.length - 1][1];
}

class CwWaterfallHistory {
    constructor(meta) {
        this.meta = meta;
        this.n = meta.bin_count;
        this.bw = meta.bin_bandwidth;
        // radiod's bins after the unwrap: bin n/2 is the centre frequency.
        this.firstHz = meta.center_frequency - (this.n / 2) * this.bw;
        // The top edge of the highest bin, where the image's row 0 starts.
        this.topHz = this.firstHz + (this.n - 0.5) * this.bw;
        this.cap = Math.max(60, Math.min(CW_WF_MAX_SECONDS, Math.floor(CW_WF_MAX_CELLS / this.n)));
        this.values = new Uint8Array(this.cap * this.n);
        this.seconds = new Float64Array(this.cap).fill(-1);
        this.newest = -1;            // the latest second written

        // The image: one pixel column per second, one row per bin, highest
        // frequency at the top. A ring like the values, x = second mod cap.
        this.image = document.createElement('canvas');
        this.image.width = this.cap;
        this.image.height = this.n;
        this.imageCtx = this.image.getContext('2d');
        this.column = this.imageCtx.createImageData(1, this.n);
        this.columnU32 = new Uint32Array(this.column.data.buffer);

        // Colour range, dB.
        this.lo = null;
        this.hi = null;
        this.loEma = null;
        this.hiEma = null;
        this.rangeChangedAt = 0;
        this.lut = new Uint32Array(256);
        this.lutView = new Uint8Array(this.lut.buffer);
    }

    // Where a frequency sits in the image, in rows from the top (fractional).
    rowOf(hz) {
        return (this.topHz - hz) / this.bw;
    }

    // The dB reading at a second and frequency, or null.
    readingAt(second, hz) {
        const idx = ((second % this.cap) + this.cap) % this.cap;
        if (this.seconds[idx] !== second) return null;
        const bin = Math.round((hz - this.firstHz) / this.bw);
        if (bin < 0 || bin >= this.n) return null;
        const v = this.values[idx * this.n + bin];
        return v ? v - CW_WF_DB_OFFSET : null;
    }

    // One frame's dB values, at the server's time.
    add(tsMs, db) {
        const second = Math.floor(tsMs / 1000);
        if (this.newest >= 0 && second <= this.newest - this.cap) return false;

        if (second > this.newest) {
            if (this.newest >= 0) {
                // A second just finished: let it move the colour range.
                this._updateRange(this.newest);
                // Seconds with no frame (the stream dropped) are blanked, or
                // the ring would show what was there an hour ago.
                const gap = Math.min(this.cap, second - this.newest - 1);
                for (let k = 1; k <= gap; k++) this._clear(this.newest + k);
            }
            this.newest = second;
        }

        const idx = second % this.cap;
        const n = this.n;
        const base = idx * n;
        const fresh = this.seconds[idx] !== second;
        this.seconds[idx] = second;
        for (let i = 0; i < n; i++) {
            const d = db[i];
            let v = Number.isFinite(d) ? Math.round(d) + CW_WF_DB_OFFSET : 0;
            v = v < 1 ? 0 : v > 255 ? 255 : v;
            if (fresh || v > this.values[base + i]) this.values[base + i] = v;
        }
        if (this.lo !== null) this._paint(idx);
        return true;
    }

    _clear(second) {
        const idx = second % this.cap;
        this.seconds[idx] = -1;
        this.values.fill(0, idx * this.n, (idx + 1) * this.n);
        this.imageCtx.clearRect(idx, 0, 1, this.n);
    }

    _paint(idx) {
        const n = this.n;
        const base = idx * n;
        const out = this.columnU32;
        for (let i = 0; i < n; i++) out[n - 1 - i] = this.lut[this.values[base + i]];
        this.imageCtx.putImageData(this.column, idx, 0);
    }

    _repaintAll() {
        for (let idx = 0; idx < this.cap; idx++) {
            if (this.seconds[idx] >= 0) this._paint(idx);
        }
    }

    _buildLut() {
        const lo = this.lo, hi = this.hi;
        const bytes = this.lutView;
        bytes[0] = bytes[1] = bytes[2] = bytes[3] = 0;   // no reading: transparent
        for (let v = 1; v < 256; v++) {
            const db = v - CW_WF_DB_OFFSET;
            const [r, g, b] = cwWfColourAt((db - lo) / (hi - lo));
            bytes[v * 4] = r;
            bytes[v * 4 + 1] = g;
            bytes[v * 4 + 2] = b;
            bytes[v * 4 + 3] = 255;
        }
    }

    // The range is the noise floor (a low percentile) to just over the
    // strongest signals, each smoothed, and only moved in whole steps when the
    // smoothed value has drifted well away — so the history is recoloured
    // rarely, and never in a way you would notice as flicker.
    _updateRange(second) {
        const idx = second % this.cap;
        if (this.seconds[idx] !== second) return;
        const n = this.n;
        const vals = [];
        for (let i = 0; i < n; i++) {
            const v = this.values[idx * n + i];
            if (v) vals.push(v - CW_WF_DB_OFFSET);
        }
        if (vals.length < n * 0.1 || vals.length < 2) return;
        vals.sort((a, b) => a - b);
        const pct = f => vals[Math.min(vals.length - 1, Math.round(f * (vals.length - 1)))];
        // The ceiling from the very top: a CW band is mostly noise, and a
        // dozen signals in 1750 bins are under 1% of them, so even the 99.5th
        // percentile is still noise and every signal would saturate.
        const floor = pct(0.10) - 3;
        const ceil = pct(0.999) + 3;

        if (this.loEma === null) {
            this.loEma = floor;
            this.hiEma = ceil;
        } else {
            this.loEma += (floor - this.loEma) * 0.05;
            this.hiEma += (ceil - this.hiEma) * (ceil > this.hiEma ? 0.3 : 0.02);
        }
        const step = v => Math.round(v / 2) * 2;
        const lo = step(this.loEma);
        const hi = Math.max(step(this.hiEma), lo + 30);
        const now = Date.now();
        const first = this.lo === null;
        const drift = first ? Infinity : Math.max(Math.abs(this.loEma - this.lo), Math.abs(Math.max(this.hiEma, this.lo + 30) - this.hi));
        if (!first && (drift < 4 || now - this.rangeChangedAt < 5000)) return;
        this.lo = lo;
        this.hi = hi;
        this.rangeChangedAt = now;
        this._buildLut();
        this._repaintAll();
    }
}

// ── The stream ──────────────────────────────────────────────────────────────

class CwWaterfallStream {
    constructor(meta, onUpdate) {
        this.meta = meta;
        this.history = new CwWaterfallHistory(meta);
        this.onUpdate = onUpdate;
        this.codes = null;
        this.scale = null;
        this.db = new Float32Array(meta.bin_count);
        this.state = 'connecting';     // connecting | live | error (retrying) | closed (refused)
        this.offsets = [];             // server − client clock, ms, recent frames
        this.clockOffset = 0;
        this.source = null;
    }

    start() {
        if (this.source) return;
        if (this.state === 'closed') this.state = 'connecting';
        const url = `/api/noisefloor/spectrum/stream?band=${encodeURIComponent(this.meta.name)}&version=2`;
        this.source = new EventSource(url);
        this.source.addEventListener('spectrum', e => this._onFrame(e));
        this.source.onerror = () => {
            // EventSource reconnects by itself; a new connection starts with a
            // full frame, so the codes held are dropped until it arrives.
            // A refusal (an error status, or a fourth stream from this address
            // turned away) closes it for good instead.
            this.codes = null;
            if (this.source && this.source.readyState === EventSource.CLOSED) this.state = 'closed';
            else if (this.state !== 'live') this.state = 'error';
            this.onUpdate();
        };
    }

    stop() {
        if (this.source) this.source.close();
        this.source = null;
        this.codes = null;
        if (this.state === 'closed') this.state = 'connecting';
    }

    _onFrame(e) {
        if (e.lastEventId && e.lastEventId !== this.meta.name) return;
        let bin;
        try { bin = atob(e.data); } catch (err) { return; }
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        const frame = cwWfParseFrame(u8);
        if (!frame) return;

        const n = this.meta.bin_count;
        if (frame.flags === CW_WF_FRAME_V2_FULL) this.scale = cwWfScaleOf(frame.body);
        if (frame.flags === CW_WF_FRAME_FULL) this.scale = null;
        const codes = cwWfApplyBody(this.codes, frame, n);
        if (!codes) return;
        this.codes = codes;

        const scale = this.scale;
        const db = this.db;
        if (scale) {
            for (let i = 0; i < n; i++) db[i] = (scale.ref + codes[i] * scale.step) / 100;
        } else {
            // Version 1: code − 256, where code 0 is a missing bin.
            for (let i = 0; i < n; i++) db[i] = codes[i] ? codes[i] - 256 : NaN;
        }

        // The server's clock against ours: the least-delayed of recent frames.
        this.offsets.push(frame.tsMs - Date.now());
        if (this.offsets.length > 20) this.offsets.shift();
        this.clockOffset = Math.max(...this.offsets);

        this.history.add(frame.tsMs, db);
        this.state = 'live';
        this.onUpdate();
    }

    // Now, on the server's clock.
    now() {
        return Date.now() + this.clockOffset;
    }
}

// ── The view ────────────────────────────────────────────────────────────────

const CW_WF_LEFT = 78;            // y labels and title
const CW_WF_BOTTOM = 40;          // x labels and title
const CW_WF_TOP = 10;
const CW_WF_RIGHT = 10;           // beyond the plot, with no Runners column
const CW_WF_DOT_R = 4;
const CW_WF_HIT_R = 8;
const CW_WF_FONT = "10px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Twemoji Flags', sans-serif";
const CW_WF_AXIS_FONT = "11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";

function cwWfNiceStep(span, maxTicks, steps) {
    for (const s of steps) if (span / s <= maxTicks) return s;
    return steps[steps.length - 1];
}

const CW_WF_FREQ_STEPS = [50, 100, 200, 250, 500, 1e3, 2e3, 2.5e3, 5e3, 10e3, 20e3, 25e3, 50e3, 100e3, 200e3, 250e3, 500e3, 1e6];
const CW_WF_TIME_STEPS = [5e3, 10e3, 15e3, 30e3, 60e3, 120e3, 300e3, 600e3, 900e3, 1800e3, 3600e3];

function cwWfTimeLabel(ms, step) {
    const d = new Date(ms);
    const p = v => String(v).padStart(2, '0');
    const hm = `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
    return step < 60e3 ? `${hm}:${p(d.getUTCSeconds())}` : hm;
}

class CwWaterfallView {
    constructor(graph, canvas) {
        this.graph = graph;
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d');
        this.stream = null;
        this.message = '';
        this.pending = false;
        this.pointer = null;          // { x, y } in CSS px, while over the canvas
        this.hovered = null;          // the spot under the pointer
        this.dots = [];
        this.labelBoxes = [];
        this.runnerBoxes = [];
        this.plot = null;

        canvas.addEventListener('mousemove', e => this._onMove(e));
        canvas.addEventListener('mouseleave', () => this._onLeave());
        canvas.addEventListener('click', e => this._onClick(e));
        if (window.ResizeObserver) {
            new ResizeObserver(() => this.render()).observe(canvas);
        }
    }

    // Start showing a band's spectrum, or carry on with the one running.
    setBand(meta) {
        if (this.stream && this.stream.meta.name === meta.name) {
            // A refused stream stays refused until the toggle is used (retry),
            // or every spot arriving would ask again.
            if (this.stream.state !== 'closed') this.stream.start();
            return;
        }
        this.stopStream();
        this.stream = new CwWaterfallStream(meta, () => this.render());
        this.stream.start();
        this.render();
    }

    // The toggle was turned on: ask again if the receiver refused last time.
    retry() {
        if (this.stream && this.stream.state === 'closed') this.stream.stop();
    }

    // Stop receiving. The history is kept, so turning the waterfall back on for
    // the same band carries on from it (with a gap); another band starts afresh.
    stopStream() {
        if (this.stream) this.stream.stop();
    }

    dropBand() {
        this.stopStream();
        this.stream = null;
    }

    render() {
        if (this.pending) return;
        this.pending = true;
        requestAnimationFrame(() => {
            this.pending = false;
            if (this.canvas.offsetParent === null) return;   // hidden
            this._draw();
        });
    }

    // ── Geometry ────────────────────────────────────────────────────────────

    // The plot runs right up to the Runners column, so the waterfall meets the
    // column's leaders and each one points straight along the trace of the
    // signal it names. The right edge is now. (The chart leaves room there for
    // the newest spots' labels; here a label that would cross the edge goes on
    // the other side of its dot instead.)
    _layout(w, h) {
        const runners = this.graph.showRunners;
        const right = runners ? CW_RUNNER_COL_W - 4 : CW_WF_RIGHT;
        const top = runners ? CW_RUNNER_HEAD_H : CW_WF_TOP;
        return {
            left: CW_WF_LEFT,
            top,
            right: Math.max(CW_WF_LEFT + 50, w - right),
            bottom: Math.max(top + 50, h - CW_WF_BOTTOM),
            width: w,
            height: h,
        };
    }

    // The frequency range: the spots on screen with a margin, as the chart
    // fits them — or, before there are any, the whole band, so there is
    // something to see.
    _freqRange(spots) {
        let lo = Infinity, hi = -Infinity;
        for (const s of spots) {
            if (s.frequency < lo) lo = s.frequency;
            if (s.frequency > hi) hi = s.frequency;
        }
        if (!Number.isFinite(lo)) {
            const h = this.stream && this.stream.history;
            if (h) return { lo: h.firstHz - h.bw / 2, hi: h.topHz };
            return { lo: 0, hi: 1 };
        }
        const pad = Math.max((hi - lo) * 0.08, 1000);
        return { lo: lo - pad, hi: hi + pad };
    }

    // ── Drawing ─────────────────────────────────────────────────────────────

    _draw() {
        const canvas = this.canvas;
        const dpr = window.devicePixelRatio || 1;
        const w = canvas.clientWidth, h = canvas.clientHeight;
        if (!w || !h) return;
        if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
        }
        const ctx = this.ctx;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);

        const graph = this.graph;
        const spots = graph.getFilteredSpots();
        const plot = this._layout(w, h);
        this.plot = plot;
        const now = this.stream ? this.stream.now() : Date.now();
        const t1 = now;
        const t0 = now - graph.ageFilter * 60e3;
        const f = this._freqRange(spots);
        const xOf = t => plot.left + (t - t0) / (t1 - t0) * (plot.right - plot.left);
        const yOf = hz => plot.bottom - (hz - f.lo) / (f.hi - f.lo) * (plot.bottom - plot.top);
        this.xOf = xOf;
        this.yOf = yOf;
        this.tOf = x => t0 + (x - plot.left) / (plot.right - plot.left) * (t1 - t0);
        this.hzOf = y => f.lo + (plot.bottom - y) / (plot.bottom - plot.top) * (f.hi - f.lo);

        // The plot's background, then the waterfall.
        ctx.fillStyle = '#0b0b0b';
        ctx.fillRect(plot.left, plot.top, plot.right - plot.left, plot.bottom - plot.top);
        ctx.save();
        ctx.beginPath();
        ctx.rect(plot.left, plot.top, plot.right - plot.left, plot.bottom - plot.top);
        ctx.clip();
        this._drawWaterfall(ctx, plot, t0, t1, f);
        this._drawGrid(ctx, plot, t0, t1, f, xOf, yOf);
        this._drawTuned(ctx, plot, yOf);
        ctx.restore();

        this._drawAxes(ctx, plot, t0, t1, f, xOf, yOf);
        this._drawSpots(ctx, plot, spots, xOf, yOf);
        if (graph.showRunners) {
            this.runnerBoxes = cwGraphDrawRunners(ctx, {
                list: graph.getRunners(),
                yOf,
                area: plot,
                x0: w - CW_RUNNER_COL_W + 4,
                headY: CW_RUNNER_HEAD_H / 2,
                activeSpot: this.hovered,
                tuned: graph.currentFrequency,
                font: CW_WF_FONT,
            });
        } else {
            this.runnerBoxes = [];
        }
        this._drawStatus(ctx, plot);
        this._drawReadout(ctx, plot);
        if (this.hovered) this._drawTooltip(ctx, w, h);
    }

    _drawWaterfall(ctx, plot, t0, t1, f) {
        const hist = this.stream && this.stream.history;
        if (!hist || hist.newest < 0 || hist.lo === null) return;

        // Rows of the image for the frequency range, clamped to the band; the
        // destination is moved to match, so off-band space stays empty.
        const rTop = hist.rowOf(f.hi), rBottom = hist.rowOf(f.lo);
        const sy0 = Math.max(0, rTop), sy1 = Math.min(hist.n, rBottom);
        if (sy1 <= sy0) return;
        const yAt = r => plot.top + (r - rTop) / (rBottom - rTop) * (plot.bottom - plot.top);
        const dy0 = yAt(sy0), dy1 = yAt(sy1);

        // Seconds on screen that the ring still holds. One pixel column a
        // second; a run that wraps round the ring's end is drawn in two.
        const s0 = Math.max(Math.floor(t0 / 1000), hist.newest - hist.cap + 1);
        const s1 = hist.newest;
        if (s1 < s0) return;
        const xAt = s => plot.left + (s * 1000 - t0) / (t1 - t0) * (plot.right - plot.left);

        ctx.imageSmoothingEnabled = false;
        let s = s0;
        while (s <= s1) {
            const idx = s % hist.cap;
            const run = Math.min(s1 - s + 1, hist.cap - idx);
            ctx.drawImage(hist.image, idx, sy0, run, sy1 - sy0, xAt(s), dy0, xAt(s + run) - xAt(s), dy1 - dy0);
            s += run;
        }
        // The next frame is always a moment away; the newest second is held
        // out to now rather than leaving an empty strip at the edge — unless
        // the stream has stalled, which should show.
        const edge = xAt(s1 + 1), nowX = plot.right;
        if (nowX > edge && t1 - (s1 + 1) * 1000 < 5000) {
            const idx = s1 % hist.cap;
            ctx.drawImage(hist.image, idx, sy0, 1, sy1 - sy0, edge, dy0, nowX - edge, dy1 - dy0);
        }
    }

    _drawGrid(ctx, plot, t0, t1, f, xOf, yOf) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (const t of this._timeTicks(plot, t0, t1).ticks) {
            const x = Math.round(xOf(t)) + 0.5;
            ctx.moveTo(x, plot.top);
            ctx.lineTo(x, plot.bottom);
        }
        for (const hz of this._freqTicks(plot, f).ticks) {
            const y = Math.round(yOf(hz)) + 0.5;
            ctx.moveTo(plot.left, y);
            ctx.lineTo(plot.right, y);
        }
        ctx.stroke();
    }

    // Where the receiver is listening.
    _drawTuned(ctx, plot, yOf) {
        const hz = this.graph.currentFrequency;
        if (hz == null) return;
        const y = yOf(hz);
        if (y < plot.top || y > plot.bottom) return;
        ctx.save();
        ctx.strokeStyle = 'rgba(0, 230, 118, 0.7)';
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(plot.left, Math.round(y) + 0.5);
        ctx.lineTo(plot.right, Math.round(y) + 0.5);
        ctx.stroke();
        ctx.restore();
    }

    _timeTicks(plot, t0, t1) {
        const max = Math.max(2, Math.floor((plot.right - plot.left) / 80));
        const step = cwWfNiceStep(t1 - t0, max, CW_WF_TIME_STEPS);
        const ticks = [];
        for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) ticks.push(t);
        return { step, ticks };
    }

    _freqTicks(plot, f) {
        const max = Math.max(2, Math.floor((plot.bottom - plot.top) / 36));
        const step = cwWfNiceStep(f.hi - f.lo, max, CW_WF_FREQ_STEPS);
        const ticks = [];
        for (let hz = Math.ceil(f.lo / step) * step; hz <= f.hi; hz += step) ticks.push(hz);
        return { step, ticks };
    }

    _drawAxes(ctx, plot, t0, t1, f, xOf, yOf) {
        ctx.save();
        ctx.strokeStyle = '#444';
        ctx.strokeRect(plot.left + 0.5, plot.top + 0.5, plot.right - plot.left - 1, plot.bottom - plot.top - 1);
        ctx.fillStyle = '#aaa';
        ctx.font = CW_WF_AXIS_FONT;

        const tt = this._timeTicks(plot, t0, t1);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        for (const t of tt.ticks) {
            const label = cwWfTimeLabel(t, tt.step);
            const half = ctx.measureText(label).width / 2;
            const x = xOf(t);
            if (x - half < 0 || x + half > plot.width) continue;   // no half labels at the edges
            ctx.fillText(label, x, plot.bottom + 5);
        }
        ctx.fillText('Time (UTC)', (plot.left + plot.right) / 2, plot.bottom + 22);

        const ft = this._freqTicks(plot, f);
        const dp = ft.step < 1000 ? 4 : 3;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        for (const hz of ft.ticks) ctx.fillText((hz / 1e6).toFixed(dp), plot.left - 6, yOf(hz));
        ctx.save();
        ctx.translate(14, (plot.top + plot.bottom) / 2);
        ctx.rotate(-Math.PI / 2);
        ctx.textAlign = 'center';
        ctx.fillText('Frequency (MHz)', 0, 0);
        ctx.restore();
        ctx.restore();
    }

    _drawSpots(ctx, plot, spots, xOf, yOf) {
        const graph = this.graph;
        // Oldest first, so the newest is on top — of the dots and the labels.
        const order = spots.slice().sort((a, b) => a.timestamp - b.timestamp);
        this.dots = [];
        this.labelBoxes = [];
        ctx.save();
        for (const spot of order) {
            const x = xOf(spot.timestamp.getTime()), y = yOf(spot.frequency);
            if (x < plot.left - CW_WF_DOT_R || x > plot.right + CW_WF_DOT_R || y < plot.top || y > plot.bottom) continue;
            const r = spot === this.hovered ? CW_WF_DOT_R + 2 : CW_WF_DOT_R;
            ctx.beginPath();
            ctx.arc(x, y, r, 0, Math.PI * 2);
            ctx.fillStyle = cwGraphSnrColour(spot.snr);
            ctx.fill();
            ctx.lineWidth = 1;
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.8)';
            ctx.stroke();
            this.dots.push({ x, y, spot });
        }
        if (graph.showLabels) {
            ctx.font = CW_WF_FONT;
            ctx.textBaseline = 'middle';
            ctx.textAlign = 'left';
            for (const d of this.dots) {
                const text = cwGraphTooltipTitle(d.spot);
                const tw = ctx.measureText(text).width;
                const bw = tw + 8, bh = 14, by = d.y - 7;
                let bx = d.x + 6;
                if (bx + bw > plot.right) bx = d.x - 6 - bw;
                ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
                ctx.beginPath();
                if (ctx.roundRect) ctx.roundRect(bx, by, bw, bh, 3); else ctx.rect(bx, by, bw, bh);
                ctx.fill();
                const tuned = graph.currentFrequency != null && Math.abs(d.spot.frequency - graph.currentFrequency) <= 10;
                ctx.fillStyle = tuned ? '#00e676' : '#ffffff';
                ctx.fillText(text, bx + 4, d.y);
                this.labelBoxes.push({ x: bx, y: by, w: bw, h: bh, spot: d.spot });
            }
        }
        ctx.restore();
    }

    _drawStatus(ctx, plot) {
        let text = '';
        const band = this.graph.bandFilter;
        if (this.message) text = this.message;
        else if (!this.stream || this.stream.state === 'connecting') text = `Waiting for the ${band} band spectrum…`;
        else if (this.stream.state === 'error') text = `The ${band} band spectrum is not available right now — retrying`;
        else if (this.stream.state === 'closed') text = `The receiver refused the ${band} band spectrum — turn the waterfall off and on to try again`;
        else if (this.stream.history.lo === null) text = 'Collecting the band spectrum…';
        if (!text) return;
        ctx.save();
        ctx.font = CW_WF_AXIS_FONT;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        const tw = ctx.measureText(text).width;
        const cx = (plot.left + plot.right) / 2;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
        ctx.fillRect(cx - tw / 2 - 8, plot.top + 8, tw + 16, 20);
        ctx.fillStyle = '#ddd';
        ctx.fillText(text, cx, plot.top + 12);
        ctx.restore();
    }

    // Under the pointer: the frequency, the time, and the waterfall's reading.
    _drawReadout(ctx, plot) {
        const p = this.pointer;
        if (!p || this.hovered) return;
        if (p.x < plot.left || p.x > plot.right || p.y < plot.top || p.y > plot.bottom) return;
        const hz = this.hzOf(p.y), t = this.tOf(p.x);
        let text = `${(hz / 1e6).toFixed(4)} MHz  ${cwWfTimeLabel(t, 1)}`;
        const hist = this.stream && this.stream.history;
        const db = hist ? hist.readingAt(Math.floor(t / 1000), hz) : null;
        if (db != null) text += `  ${db} dBFS`;
        ctx.save();
        ctx.font = CW_WF_AXIS_FONT;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        const tw = ctx.measureText(text).width;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
        ctx.fillRect(plot.left + 6, plot.top + 6, tw + 12, 18);
        ctx.fillStyle = '#ddd';
        ctx.fillText(text, plot.left + 12, plot.top + 9);
        ctx.restore();
    }

    // Chart.js's tooltip, drawn the same way: title, lines, an SNR border.
    _drawTooltip(ctx, w, h) {
        const spot = this.hovered;
        const anchor = this.dots.find(d => d.spot === spot) || this.pointer;
        if (!anchor) return;
        const title = cwGraphTooltipTitle(spot);
        const lines = cwGraphTooltipLines(spot);
        ctx.save();
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.font = `bold 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Twemoji Flags', sans-serif`;
        let tw = ctx.measureText(title).width;
        ctx.font = `12px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif`;
        for (const l of lines) tw = Math.max(tw, ctx.measureText(l).width);
        const bw = tw + 16, bh = 10 + 16 * (lines.length + 1) + 2;
        let x = anchor.x + 12, y = anchor.y - bh / 2;
        if (x + bw > w - 4) x = anchor.x - 12 - bw;
        y = Math.max(4, Math.min(h - bh - 4, y));
        ctx.fillStyle = 'rgba(0, 0, 0, 0.8)';
        ctx.strokeStyle = cwGraphSnrColour(spot.snr);
        ctx.lineWidth = 2;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(x, y, bw, bh, 6); else ctx.rect(x, y, bw, bh);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#fff';
        ctx.font = `bold 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Twemoji Flags', sans-serif`;
        ctx.fillText(title, x + 8, y + 6);
        ctx.font = `12px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif`;
        lines.forEach((l, i) => ctx.fillText(l, x + 8, y + 6 + 16 * (i + 1) + 2));
        ctx.restore();
    }

    // ── Pointer ─────────────────────────────────────────────────────────────

    // The spot under a point: a dot first (the nearest, within reach), then a
    // callsign label, then a runner — the same order as the chart.
    hitAt(x, y) {
        let best = null, bestD = CW_WF_HIT_R * CW_WF_HIT_R;
        for (let i = this.dots.length - 1; i >= 0; i--) {
            const d = this.dots[i];
            const dd = (d.x - x) ** 2 + (d.y - y) ** 2;
            if (dd <= bestD) { best = d.spot; bestD = dd; }
        }
        if (best) return best;
        const inBox = b => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
        for (let i = this.labelBoxes.length - 1; i >= 0; i--) {
            if (inBox(this.labelBoxes[i])) return this.labelBoxes[i].spot;
        }
        const r = this.runnerBoxes.find(inBox);
        return r ? r.spot : null;
    }

    _pos(e) {
        const r = this.canvas.getBoundingClientRect();
        return { x: e.clientX - r.left, y: e.clientY - r.top };
    }

    _onMove(e) {
        this.pointer = this._pos(e);
        const spot = this.hitAt(this.pointer.x, this.pointer.y);
        this.hovered = spot;
        this.canvas.style.cursor = spot ? 'pointer' : 'crosshair';
        const graph = this.graph;
        if (spot && graph.hoverTune) {
            // Only when the spot changes — not on every pixel of movement.
            if (spot.frequency !== graph._lastHoverFrequency) {
                graph._lastHoverFrequency = spot.frequency;
                graph.tuneToSpot(spot);
            }
        } else if (!spot) {
            graph._lastHoverFrequency = null;
        }
        this.render();
    }

    _onLeave() {
        this.pointer = null;
        this.hovered = null;
        this.graph._lastHoverFrequency = null;
        this.render();
    }

    _onClick(e) {
        const p = this._pos(e);
        const spot = this.hitAt(p.x, p.y);
        if (spot) this.graph.tuneToSpotClick(spot);
    }
}
