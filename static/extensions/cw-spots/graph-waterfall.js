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
// Bounds the memory a wide band costs: seconds × bins, a byte each. 10 M cells
// is 10 MB — the widest default band, 80m at 2500 bins, still gets the hour.
const CW_WF_MAX_CELLS = 10e6;

// The palettes: a copy of the main v2 interface's (static/v2/src/lib/palettes.js
// — STOPS, and each palette's dial colour from MARKS), which this plain page
// cannot import. That file is the definition. Each stop is [position, r, g, b].
const CW_WF_PALETTES = {
    turbo: [
        [0.00, 48, 18, 59], [0.13, 70, 107, 227], [0.25, 54, 168, 237],
        [0.38, 42, 217, 184], [0.50, 118, 244, 112], [0.63, 200, 246, 56],
        [0.75, 253, 197, 39], [0.88, 245, 111, 25], [1.00, 122, 4, 3],
    ],
    viridis: [
        [0.00, 68, 1, 84], [0.25, 59, 82, 139], [0.50, 33, 145, 140],
        [0.75, 94, 201, 98], [1.00, 253, 231, 37],
    ],
    inferno: [
        [0.00, 0, 0, 4], [0.25, 87, 16, 110], [0.50, 188, 55, 84],
        [0.75, 249, 142, 9], [1.00, 252, 255, 164],
    ],
    magma: [
        [0.00, 0, 0, 4], [0.25, 81, 18, 124], [0.50, 183, 55, 121],
        [0.75, 252, 137, 97], [1.00, 252, 253, 191],
    ],
    classic: [
        [0.00, 0, 0, 0], [0.20, 0, 0, 140], [0.40, 0, 160, 220],
        [0.62, 240, 230, 60], [0.82, 240, 90, 30], [1.00, 255, 255, 255],
    ],
    mono: [
        [0.00, 4, 5, 8], [1.00, 245, 248, 255],
    ],
    ice: [
        [0.00, 4, 8, 16], [0.35, 12, 66, 104], [0.7, 62, 180, 208],
        [1.00, 226, 250, 255],
    ],
    radar: [
        [0.00, 2, 10, 5], [0.30, 6, 54, 24], [0.55, 12, 122, 46],
        [0.78, 46, 200, 78], [0.92, 130, 240, 132], [1.00, 226, 255, 226],
    ],
};

// The tuned-frequency line, in a hue each palette never reaches (v2's dial).
const CW_WF_PALETTE_MARK = {
    turbo: '#ff2ec4', viridis: '#ff4d4d', inferno: '#34e5ff', magma: '#34e5ff',
    classic: '#ff2ec4', mono: '#ffd166', ice: '#ffb020', radar: '#ffd166',
};

const CW_WF_PALETTE_DEFAULT = 'mono';
const CW_WF_PALETTE_KEY = 'ubersdr.cwgraph.palette';

function cwWfPaletteName(name) {
    return Object.prototype.hasOwnProperty.call(CW_WF_PALETTES, name) ? name : CW_WF_PALETTE_DEFAULT;
}

// The palette to start with: the one last chosen here, or else mono, which
// keeps the spots' SNR colours the only colour on the plot.
function cwWfSavedPalette() {
    try {
        const own = localStorage.getItem(CW_WF_PALETTE_KEY);
        if (own) return cwWfPaletteName(own);
    } catch (e) { /* private mode */ }
    return CW_WF_PALETTE_DEFAULT;
}

function cwWfSavePalette(name) {
    try { localStorage.setItem(CW_WF_PALETTE_KEY, name); } catch (e) { /* private mode */ }
}

// Contrast: where the colour scale starts and ends, against the two levels
// the waterfall tracks — the noise (its 10th percentile, and its median) and
// the strongest signals (the 99.9th percentile; a CW band is mostly noise).
//
//   low     starts well under the noise, so the noise is a dim texture, and
//           ends above the strongest signal, so nothing saturates.
//   medium  just under the noise, just over the strongest signal.
//   high    starts above most of the noise, so the background is black, and
//           ends short of the strongest signal, so a modest one reaches the
//           bright end of the palette: what makes a weak CW trace stand out.
//
// floor: from the 10th percentile, or for high from the median, since it is
// the bulk of the noise that has to go black. ceil: from the peak. span: the
// least the scale may cover, in dB, so a quiet band is not stretched until
// its noise looks like signals. gamma: below 1 lifts the bottom of the scale —
// high uses it so a signal a few dB out of the noise lands well up the
// palette, and since everything under the floor is already black, lifting the
// rest cannot bring the noise back.
const CW_WF_CONTRASTS = {
    low:    { from: 'p10', floor: -8, ceil: 6,   span: 45, gamma: 1 },
    medium: { from: 'p10', floor: -3, ceil: 3,   span: 30, gamma: 1 },
    high:   { from: 'p50', floor: 5,  ceil: -10, span: 18, gamma: 0.6 },
};
const CW_WF_CONTRAST_DEFAULT = 'high';
// Whether the Runners column lists the probable CW signals no spot names
// (cwWfFindTraces) as Unknown: on unless turned off. Off, a trace that a spot
// has named is still listed, by its callsign.
const CW_WF_UNKNOWNS_KEY = 'ubersdr.cwgraph.unknowns';

// Whether the waterfall is wanted: on unless turned off.
const CW_WF_ON_KEY = 'ubersdr.cwgraph.waterfall';

function cwWfSavedWaterfall() {
    try { return localStorage.getItem(CW_WF_ON_KEY) !== 'off'; } catch (e) { return true; }
}

function cwWfSaveWaterfall(on) {
    try { localStorage.setItem(CW_WF_ON_KEY, on ? 'on' : 'off'); } catch (e) { /* private mode */ }
}

function cwWfSavedUnknowns() {
    try { return localStorage.getItem(CW_WF_UNKNOWNS_KEY) !== 'off'; } catch (e) { return true; }
}

function cwWfSaveUnknowns(on) {
    try { localStorage.setItem(CW_WF_UNKNOWNS_KEY, on ? 'on' : 'off'); } catch (e) { /* private mode */ }
}
const CW_WF_CONTRAST_KEY = 'ubersdr.cwgraph.contrast';

function cwWfContrastName(name) {
    return Object.prototype.hasOwnProperty.call(CW_WF_CONTRASTS, name) ? name : CW_WF_CONTRAST_DEFAULT;
}

function cwWfSavedContrast() {
    try { return cwWfContrastName(localStorage.getItem(CW_WF_CONTRAST_KEY)); } catch (e) { return CW_WF_CONTRAST_DEFAULT; }
}

function cwWfSaveContrast(name) {
    try { localStorage.setItem(CW_WF_CONTRAST_KEY, name); } catch (e) { /* private mode */ }
}

// RGB at position f (0–1) along a palette's stops.
function cwWfColourAt(stops, f) {
    if (f <= stops[0][0]) return stops[0].slice(1);
    for (let i = 1; i < stops.length; i++) {
        if (f <= stops[i][0]) {
            const a = stops[i - 1], b = stops[i];
            const t = (f - a[0]) / ((b[0] - a[0]) || 1);
            return [1, 2, 3].map(k => Math.round(a[k] + (b[k] - a[k]) * t));
        }
    }
    return stops[stops.length - 1].slice(1);
}

class CwWaterfallHistory {
    constructor(meta, palette, contrast) {
        this.meta = meta;
        this.palette = cwWfPaletteName(palette);
        this.contrast = cwWfContrastName(contrast);
        this.n = meta.bin_count;
        this.bw = meta.bin_bandwidth;
        // radiod's bins after the unwrap: bin n/2 is the centre frequency.
        this.firstHz = meta.center_frequency - (this.n / 2) * this.bw;
        // The top edge of the highest bin, where the image's row 0 starts.
        this.topHz = this.firstHz + (this.n - 0.5) * this.bw;
        this.cap = Math.max(60, Math.min(CW_WF_MAX_SECONDS, Math.floor(CW_WF_MAX_CELLS / this.n)));
        this.values = new Uint8Array(this.cap * this.n);
        this.seconds = new Float64Array(this.cap).fill(-1);
        // Each finished second's median level, dB: the noise the trace finder
        // (cwWfFindTraces) measures signals against. NaN until known.
        this.rowP50 = new Float32Array(this.cap).fill(NaN);
        // For the last CW_TRACE_WINDOW_S seconds only, each second's weakest
        // reading too, and how many frames it had: keying shows as the swing
        // between the two (cwWfFindTraces), a carrier's level does not move.
        this.recent = CW_TRACE_WINDOW_S;
        this.mins = new Uint8Array(this.recent * this.n);
        this.minSeconds = new Float64Array(this.recent).fill(-1);
        this.frames = new Uint8Array(this.recent);
        this.newest = -1;            // the latest second written
        // The seconds written or blanked since the view last looked — it
        // redraws only those (CwWaterfallImage.update).
        this.written = [];

        // Colour range, dB. colourVersion moves when it does, and the view
        // then recolours everything. The levels it is set from are tracked
        // whatever the contrast, so changing contrast needs no relearning.
        this.lo = null;
        this.hi = null;
        this.p10Ema = null;
        this.p50Ema = null;
        this.peakEma = null;
        this.rangeChangedAt = 0;
        this.lut = new Uint32Array(256);
        this.lutView = new Uint8Array(this.lut.buffer);
        this.colourVersion = 0;
    }

    // The bin whose centre is nearest a frequency (not clamped to the band).
    binOf(hz) {
        return Math.round((hz - this.firstHz) / this.bw);
    }

    // The ring slot of a second still held, or -1.
    slotOf(second) {
        const idx = ((second % this.cap) + this.cap) % this.cap;
        return this.seconds[idx] === second ? idx : -1;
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
        if (fresh) this.rowP50[idx] = NaN;
        const ri = second % this.recent;
        const rFresh = this.minSeconds[ri] !== second;
        this.minSeconds[ri] = second;
        this.frames[ri] = rFresh ? 1 : Math.min(255, this.frames[ri] + 1);
        const mins = this.mins, rBase = ri * n;
        for (let i = 0; i < n; i++) {
            const d = db[i];
            let v = Number.isFinite(d) ? Math.round(d) + CW_WF_DB_OFFSET : 0;
            v = v < 1 ? 0 : v > 255 ? 255 : v;
            if (fresh || v > this.values[base + i]) this.values[base + i] = v;
            if (rFresh || v < mins[rBase + i]) mins[rBase + i] = v;
        }
        this._wrote(second);
        return true;
    }

    _clear(second) {
        const idx = second % this.cap;
        this.seconds[idx] = -1;
        this.rowP50[idx] = NaN;
        this.values.fill(0, idx * this.n, (idx + 1) * this.n);
        this._wrote(second);
    }

    _wrote(second) {
        const w = this.written;
        if (w[w.length - 1] !== second) w.push(second);
        // Nobody drained it (the view is hidden): it only needs to say
        // "everything", which an overflow does by its length.
        if (w.length > this.cap) w.splice(0, w.length - this.cap);
    }

    // The seconds written since the last call.
    drainWritten() {
        const w = this.written;
        this.written = [];
        return w;
    }

    // A new palette recolours everything, as a new range does.
    setPalette(name) {
        this.palette = cwWfPaletteName(name);
        if (this.lo === null) return;
        this._buildLut();
        this.colourVersion++;
    }

    // A new contrast moves the range at once, from the levels already known.
    setContrast(name) {
        this.contrast = cwWfContrastName(name);
        if (this.p10Ema === null) return;
        const t = this._target();
        this.lo = t.lo;
        this.hi = t.hi;
        this.rangeChangedAt = Date.now();
        this._buildLut();
        this.colourVersion++;
    }

    // The range the levels and the contrast ask for, unrounded.
    _targetExact() {
        const c = CW_WF_CONTRASTS[this.contrast];
        const lo = (c.from === 'p50' ? this.p50Ema : this.p10Ema) + c.floor;
        return { lo, hi: Math.max(this.peakEma + c.ceil, lo + c.span) };
    }

    // ...in whole 2 dB steps, which is what is applied.
    _target() {
        const t = this._targetExact();
        const step = v => Math.round(v / 2) * 2;
        const lo = step(t.lo);
        return { lo, hi: Math.max(step(t.hi), lo + CW_WF_CONTRASTS[this.contrast].span) };
    }

    _buildLut() {
        const lo = this.lo, hi = this.hi;
        const stops = CW_WF_PALETTES[this.palette];
        const gamma = CW_WF_CONTRASTS[this.contrast].gamma;
        const bytes = this.lutView;
        bytes[0] = bytes[1] = bytes[2] = bytes[3] = 0;   // no reading: transparent
        for (let v = 1; v < 256; v++) {
            const db = v - CW_WF_DB_OFFSET;
            let t = (db - lo) / (hi - lo);
            if (gamma !== 1) t = t <= 0 ? 0 : Math.pow(Math.min(1, t), gamma);
            const [r, g, b] = cwWfColourAt(stops, t);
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
        // The peak from the very top: a CW band is mostly noise, and a dozen
        // signals in 1750 bins are under 1% of them, so even the 99.5th
        // percentile is still noise and every signal would saturate.
        const p10 = pct(0.10), p50 = pct(0.50), peak = pct(0.999);
        this.rowP50[idx] = p50;

        if (this.p10Ema === null) {
            this.p10Ema = p10;
            this.p50Ema = p50;
            this.peakEma = peak;
        } else {
            this.p10Ema += (p10 - this.p10Ema) * 0.05;
            this.p50Ema += (p50 - this.p50Ema) * 0.05;
            this.peakEma += (peak - this.peakEma) * (peak > this.peakEma ? 0.3 : 0.02);
        }
        const exact = this._targetExact();
        const t = this._target();
        const now = Date.now();
        const first = this.lo === null;
        const drift = first ? Infinity : Math.max(Math.abs(exact.lo - this.lo), Math.abs(exact.hi - this.hi));
        if (!first && (drift < 4 || now - this.rangeChangedAt < 5000)) return;
        this.lo = t.lo;
        this.hi = t.hi;
        this.rangeChangedAt = now;
        this._buildLut();
        this.colourVersion++;
    }
}

// ── Probable CW signals nobody has spotted ──────────────────────────────────
//
// What the eye picks out of the waterfall: a narrow trace that keeps coming
// back on one frequency. The Runners column lists them as "Unknown" where no
// spot has named them yet (CwWaterfallView._unknownRunners).
//
// A bin is on in a second when it is CW_TRACE_ON_DB over that second's median
// (the band's noise; a CW band is mostly noise) and narrow: the run of
// neighbouring bins on with it is no wider than CW_TRACE_MAX_WIDTH_HZ, which
// leaves out the clicks and crashes that light up a stretch of band at once,
// SSB and the wider digital modes. A trace is a bin on for CW_TRACE_MIN_DUTY
// of the last CW_TRACE_WINDOW_S, last on within CW_TRACE_RECENT_S, and keyed.
//
// Keyed is what tells a station from a carrier (a birdie, an unmodulated
// signal) and from the narrow digital modes, and it is told two ways. Where
// the server sends several frames a second (its poll period is
// spectrum.background_poll_period_ms), the keying shows within each second:
// while it is on, a station's level swings between key down and the spaces,
// by 20 dB and more on air, where a carrier's moves a few dB and a digital
// mode's a few more. So the swing, averaged over the seconds on, must reach
// CW_TRACE_MIN_SWING_DB. With a frame a second there is no swing to see, as
// the strongest reading of a second is all there is; the stops between overs
// and CQs have to do: off for at least CW_TRACE_MIN_OFF of the history held
// (up to CW_TRACE_HISTORY_S), where a carrier never stops.
//
// Neighbouring bins that qualify are one trace, at the strongest bin, its
// frequency refined between bins from its neighbours' levels.

const CW_TRACE_ON_DB = 8;
const CW_TRACE_MAX_WIDTH_HZ = 600;
const CW_TRACE_WINDOW_S = 60;
const CW_TRACE_MIN_DUTY = 0.2;
const CW_TRACE_RECENT_S = 20;
const CW_TRACE_HISTORY_S = 600;
const CW_TRACE_MIN_OFF = 0.02;
const CW_TRACE_MIN_SWING_DB = 13;
// Fewer frames than this in a second, or seconds measured in the window, and
// the swing is not used.
const CW_TRACE_SWING_FRAMES = 3;
const CW_TRACE_SWING_SECONDS = 5;

// The probable CW signals between two frequencies, as of the last finished
// second: [{ frequency, snr (dB over the noise while on), swing (dB, or null
// where not measured), duty (of the last window), lastOn (the second last
// heard), bin }], low to high.
function cwWfFindTraces(hist, loHz, hiHz) {
    const out = [];
    if (!hist || hist.newest < 1) return out;
    const n = hist.n, bw = hist.bw;
    const maxRun = Math.max(1, Math.round(CW_TRACE_MAX_WIDTH_HZ / bw));
    const b0 = Math.max(1, hist.binOf(loHz));
    const b1 = Math.min(n - 2, hist.binOf(hiHz));
    if (b1 < b0) return out;
    const width = b1 - b0 + 1;
    // A second's narrow bins, over the range and as far again as a run can
    // reach either side of it, so a run is measured whole.
    const s0 = Math.max(0, b0 - maxRun), s1 = Math.min(n - 1, b1 + maxRun);
    const narrow = new Uint8Array(n);

    const end = hist.newest - 1;   // the newest second is still filling
    const histFrom = end - Math.min(CW_TRACE_HISTORY_S, hist.cap) + 1;
    const winFrom = end - CW_TRACE_WINDOW_S + 1;
    const onWin = new Uint16Array(width), offAll = new Uint16Array(width);
    const lastOn = new Float64Array(width).fill(-Infinity);
    const snrSum = new Float32Array(width);
    const swingSum = new Float32Array(width), swingN = new Uint16Array(width);
    // Each bin's own level and its neighbours', summed over the seconds it
    // was on, for the frequency between bins.
    const lvl = new Float32Array(width * 3);
    let heldWin = 0, heldAll = 0;

    for (let sec = histFrom; sec <= end; sec++) {
        const idx = hist.slotOf(sec);
        if (idx < 0) continue;
        const p50 = hist.rowP50[idx];
        if (!Number.isFinite(p50)) continue;
        const inWin = sec >= winFrom;
        heldAll++;
        if (inWin) heldWin++;
        const base = idx * n;
        const thr = p50 + CW_TRACE_ON_DB + CW_WF_DB_OFFSET;
        const vals = hist.values;
        // This second's weakest readings, if they are held and say anything.
        const ri = sec % hist.recent;
        const mBase = inWin && hist.minSeconds[ri] === sec && hist.frames[ri] >= CW_TRACE_SWING_FRAMES ? ri * n : -1;
        const mins = hist.mins;
        narrow.fill(0, s0, s1 + 1);
        for (let b = s0; b <= s1;) {
            if (vals[base + b] < thr) { b++; continue; }
            let e = b;
            while (e + 1 <= s1 && vals[base + e + 1] >= thr) e++;
            if (e - b + 1 <= maxRun) narrow.fill(1, b, e + 1);
            b = e + 1;
        }
        for (let b = b0; b <= b1; b++) {
            const v = vals[base + b];
            const k = b - b0;
            if (!narrow[b]) { offAll[k]++; continue; }
            if (!inWin) continue;
            onWin[k]++;
            lastOn[k] = sec;
            snrSum[k] += v - thr + CW_TRACE_ON_DB;
            if (mBase >= 0 && mins[mBase + b]) {
                swingSum[k] += v - mins[mBase + b];
                swingN[k]++;
            }
            lvl[k * 3] += vals[base + b - 1];
            lvl[k * 3 + 1] += v;
            lvl[k * 3 + 2] += vals[base + b + 1];
        }
    }
    if (heldWin < 10) return out;

    const keyed = k => swingN[k] >= CW_TRACE_SWING_SECONDS
        ? swingSum[k] / swingN[k] >= CW_TRACE_MIN_SWING_DB
        : offAll[k] >= CW_TRACE_MIN_OFF * heldAll;
    const qualifies = k => onWin[k] >= CW_TRACE_MIN_DUTY * heldWin
        && lastOn[k] >= end - CW_TRACE_RECENT_S
        && keyed(k);
    let k = 0;
    while (k < width) {
        if (!qualifies(k)) { k++; continue; }
        // A run of qualifying bins, a one-bin gap allowed: one signal.
        let best = k, j = k;
        while (j + 1 < width && (qualifies(j + 1) || (j + 2 < width && qualifies(j + 2)))) {
            j += qualifies(j + 1) ? 1 : 2;
            if (snrSum[j] / onWin[j] > snrSum[best] / onWin[best]) best = j;
        }
        const a = lvl[best * 3], c = lvl[best * 3 + 1], e = lvl[best * 3 + 2];
        const den = a - 2 * c + e;
        const frac = den < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - e) / den)) : 0;
        const bin = best + b0;
        out.push({
            frequency: hist.firstHz + (bin + frac) * bw,
            snr: snrSum[best] / onWin[best],
            swing: swingN[best] ? swingSum[best] / swingN[best] : null,
            duty: onWin[best] / heldWin,
            lastOn: lastOn[best],
            bin,
        });
        k = j + 1;
    }
    return out;
}

// ── The picture at screen size ──────────────────────────────────────────────
//
// What is drawn is not the history itself but a copy of it shrunk to the
// plot's own pixels, for two reasons:
//
//  * No trace is lost when zoomed out. Where several bins share a row of
//    pixels, the row takes the strongest of them, and where several seconds
//    share a column, so does the column. Shrinking the history with drawImage
//    instead keeps one bin in so many, and a one-bin CW trace can fall
//    between them and vanish.
//  * The scroll is smooth. The main waterfall slides each new row in rather
//    than stepping by whole pixels; here the picture moves continuously with
//    the clock, a fraction of a pixel at a time, which only shows if those
//    fractions are blended. Rows match the screen's pixel rows exactly, so the
//    blending only ever acts along time: frequency stays sharp, and a carrier
//    stays a one-pixel line.
//
// Columns are buckets of whole seconds fixed to the clock (bucket b holds
// seconds b·k … b·k+k−1), at least a pixel wide, so a bucket keeps its
// contents as it scrolls — only the newest one changes. They are laid out in
// one unbroken run, x = b − base, not a ring: the blend reads the columns
// either side of each one, and at a ring's wrap point it reads past the
// canvas edge and draws a dark seam. The run is twice the window long, so it
// is moved back (base advanced, and redrawn) about once per window length.
class CwWaterfallImage {
    constructor() {
        this.canvas = document.createElement('canvas');
        this.ctx = this.canvas.getContext('2d');
        this.key = '';
        this.k = 1;
        this.width = 0;
        this.rows = 0;
        this.rowLo = null;           // per pixel row, the bins it covers
        this.rowHi = null;
        this.built = null;           // per column, the bucket it holds (or -1)
        this.base = null;            // the bucket in column 0
        this.colourVersion = -1;
        this.column = null;
        this.columnU32 = null;
        this.columnMax = null;
    }

    // Brings the picture up to date for a plot `rows` device pixels tall
    // spanning f.lo–f.hi, showing `windowS` seconds across `colsPx` device
    // pixels. Rebuilds everything when any of that changed; otherwise redraws
    // only buckets with seconds written since.
    update(hist, f, rows, colsPx, windowS, bStart, bEnd, kOverride) {
        const k = kOverride || this.bucketSeconds(windowS, colsPx);
        const width = 2 * (Math.ceil(windowS / k) + 2);
        const key = [f.lo, f.hi, rows, k, width, hist.firstHz, hist.n].join('|');
        const written = hist.drainWritten();
        let all = false;
        if (key !== this.key) {
            this.key = key;
            this.k = k;
            this._resize(hist, f, rows, width);
            all = true;
        }
        if (this.colourVersion !== hist.colourVersion) {
            this.colourVersion = hist.colourVersion;
            all = true;
        }
        // Room for the newest bucket and one more after it (see below).
        if (this.base === null || bStart < this.base || bEnd + 1 >= this.base + this.width) {
            this.base = bStart - 1;
            all = true;
        }
        if (all || written.length >= hist.cap) {
            this.built.fill(-1);
            this.ctx.clearRect(0, 0, this.width, this.rows);
        } else {
            for (const second of written) {
                const x = Math.floor(second / k) - this.base;
                if (x >= 0 && x < this.width) this.built[x] = -1;
            }
        }
        for (let b = bStart; b <= bEnd; b++) {
            if (this.built[b - this.base] !== b) this._paint(hist, b, b - this.base);
        }
        // The column after the newest holds a copy of it until its own
        // seconds arrive, so the blend at the right edge mixes the newest
        // with itself rather than with nothing.
        const next = bEnd + 1 - this.base;
        this.ctx.clearRect(next, 0, 1, this.rows);
        this.ctx.drawImage(this.canvas, next - 1, 0, 1, this.rows, next, 0, 1, this.rows);
        this.built[next] = -1;
    }

    // Where bucket b is in the picture.
    xOf(b) {
        return b - this.base;
    }

    // Seconds per column: the fewest whole seconds that make a column at
    // least a device pixel wide.
    bucketSeconds(windowS, colsPx) {
        return Math.max(1, Math.ceil(windowS / Math.max(1, colsPx)));
    }

    _resize(hist, f, rows, width) {
        this.width = width;
        this.rows = rows;
        this.canvas.width = width;
        this.canvas.height = rows;
        this.built = new Float64Array(width).fill(-1);
        this.base = null;
        this.column = this.ctx.createImageData(1, rows);
        this.columnU32 = new Uint32Array(this.column.data.buffer);
        this.columnMax = new Uint8Array(rows);

        // Row y covers the frequencies between its top and bottom edges; it
        // takes every bin whose centre lies there, or — zoomed in, where a bin
        // spans several rows — the one bin nearest its middle.
        this.rowLo = new Int32Array(rows);
        this.rowHi = new Int32Array(rows);
        const hzAt = y => f.hi - (y / rows) * (f.hi - f.lo);
        for (let y = 0; y < rows; y++) {
            const top = hzAt(y), bottom = hzAt(y + 1);
            let lo = Math.ceil((bottom - hist.firstHz) / hist.bw);
            let hi = Math.floor((top - hist.firstHz) / hist.bw);
            if (hi < lo) lo = hi = hist.binOf((top + bottom) / 2);
            lo = Math.max(0, lo);
            hi = Math.min(hist.n - 1, hi);
            this.rowLo[y] = lo;
            this.rowHi[y] = hi;          // hi < lo: outside the band, left empty
        }
    }

    _paint(hist, b, slot) {
        const rows = this.rows, n = hist.n;
        const max = this.columnMax;
        max.fill(0);
        let any = false;
        for (let s = b * this.k, end = s + this.k; s < end; s++) {
            const idx = hist.slotOf(s);
            if (idx < 0) continue;
            any = true;
            const base = idx * n;
            const vals = hist.values;
            for (let y = 0; y < rows; y++) {
                let m = max[y];
                for (let i = this.rowLo[y], hi = this.rowHi[y]; i <= hi; i++) {
                    const v = vals[base + i];
                    if (v > m) m = v;
                }
                max[y] = m;
            }
        }
        if (any && hist.lo !== null) {
            const out = this.columnU32, lut = hist.lut;
            for (let y = 0; y < rows; y++) out[y] = lut[max[y]];
            this.ctx.putImageData(this.column, slot, 0);
        } else {
            this.ctx.clearRect(slot, 0, 1, rows);
        }
        this.built[slot] = b;
    }
}

// ── The stream ──────────────────────────────────────────────────────────────

class CwWaterfallStream {
    constructor(meta, palette, contrast, onUpdate) {
        this.meta = meta;
        this.history = new CwWaterfallHistory(meta, palette, contrast);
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

const CW_WF_LEFT = 52;            // y labels; their "MHz" heads the column
const CW_WF_BOTTOM = 20;          // x labels; their "UTC" sits in the corner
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
        this.image = new CwWaterfallImage();
        this.palette = cwWfSavedPalette();
        this.contrast = cwWfSavedContrast();
        this.looping = false;
        this.drawnAt = 0;            // the time at the right edge, last draw
        // Probable CW signals no spot has named (_unknownRunners), found once
        // a second rather than on every frame.
        this.unknowns = [];
        this.unknownsAt = null;      // the second and range they were found for
        // Never in the RTTY graph (CW_GRAPH_MODE.unknowns): the finder looks
        // for keying, and RTTY is not keyed.
        this.showUnknowns = CW_GRAPH_MODE.unknowns && cwWfSavedUnknowns();

        canvas.addEventListener('mousemove', e => this._onMove(e));
        canvas.addEventListener('mouseleave', () => this._onLeave());
        canvas.addEventListener('click', e => this._onClick(e));
        if (window.ResizeObserver) {
            new ResizeObserver(() => this.render()).observe(canvas);
        }
    }

    // Start showing a band's spectrum, or carry on with the one running.
    setBand(meta) {
        this._loop();
        if (this.stream && this.stream.meta.name === meta.name) {
            // A refused stream stays refused until the toggle is used (retry),
            // or every spot arriving would ask again.
            if (this.stream.state !== 'closed') this.stream.start();
            return;
        }
        this.stopStream();
        this.stream = new CwWaterfallStream(meta, this.palette, this.contrast, () => this.render());
        this.stream.start();
        this.image = new CwWaterfallImage();
        this.unknowns = [];
        this.unknownsAt = null;
        this.render();
    }

    setPalette(name) {
        this.palette = cwWfPaletteName(name);
        cwWfSavePalette(this.palette);
        if (this.stream) this.stream.history.setPalette(this.palette);
        this.render();
    }

    setContrast(name) {
        this.contrast = cwWfContrastName(name);
        cwWfSaveContrast(this.contrast);
        if (this.stream) this.stream.history.setContrast(this.contrast);
        this.render();
    }

    setShowUnknowns(on) {
        if (!CW_GRAPH_MODE.unknowns) return;
        this.showUnknowns = !!on;
        cwWfSaveUnknowns(this.showUnknowns);
        if (this.hovered && this.hovered.unknown && !this.showUnknowns) this.hovered = null;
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

    // Something changed: draw on the next animation frame.
    render() {
        this.pending = true;
        this._loop();
    }

    // While the view is showing, every animation frame asks whether the
    // picture has moved far enough to be worth drawing — a fifth of a device
    // pixel — so a one-minute window scrolls at the display's rate and an
    // hour, which moves a pixel every few seconds, is drawn about once a
    // second. Anything else that changes calls render().
    _loop() {
        if (this.looping) return;
        this.looping = true;
        const tick = () => {
            if (!this.graph.waterfallActive() || !this.stream) {
                this.looping = false;
                return;
            }
            requestAnimationFrame(tick);
            if (this.canvas.offsetParent === null) return;   // hidden: map view
            const plot = this.plot;
            const now = this.stream.now();
            let due = this.pending || !plot;
            if (!due) {
                const pxPerMs = (plot.right - plot.left) * (window.devicePixelRatio || 1) / (this.graph.ageFilter * 60e3);
                due = (now - this.drawnAt) * pxPerMs >= 0.2;
            }
            if (!due) return;
            this.pending = false;
            this._draw();
        };
        requestAnimationFrame(tick);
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
        // Room for the column headings, "MHz" and "Runners", either way.
        const top = CW_RUNNER_HEAD_H;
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
    // fits them, never narrower than the minimum span (cwGraphFreqWindow, in
    // graph.js) — or, before there are any, that span by the dial or at the
    // band's bottom edge (cwGraphIdleWindow). The whole band only for one
    // that window cannot place.
    _freqRange(spots) {
        let lo = Infinity, hi = -Infinity;
        for (const s of spots) {
            if (s.frequency < lo) lo = s.frequency;
            if (s.frequency > hi) hi = s.frequency;
        }
        if (!Number.isFinite(lo)) {
            const idle = cwGraphIdleWindow(this.graph.bandFilter, this.graph.currentFrequency);
            if (idle) return idle;
            const h = this.stream && this.stream.history;
            if (h) return { lo: h.firstHz - h.bw / 2, hi: h.topHz };
            return { lo: 0, hi: 1 };
        }
        const pad = Math.max((hi - lo) * 0.08, 1000);
        return cwGraphFreqWindow(lo - pad, hi + pad, this.graph.bandFilter);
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
        this.drawnAt = now;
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
        this._drawWaterfall(ctx, plot, t0, t1, f, dpr);
        this._drawGrid(ctx, plot, t0, t1, f, xOf, yOf);
        this._drawTuned(ctx, plot, yOf);
        ctx.restore();

        this._drawAxes(ctx, plot, t0, t1, f, xOf, yOf);
        this._drawSpots(ctx, plot, spots, xOf, yOf);
        if (graph.showRunners) {
            this.runnerBoxes = cwGraphDrawRunners(ctx, {
                list: this._columnList(f),
                yOf,
                area: plot,
                x0: w - CW_RUNNER_COL_W + 4,
                maxRight: w,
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

    // What the Runners column lists: the runners, then the traces found that
    // are not runners (_unknownRunners). The runners come first because a
    // full column keeps the front of its list, so an Unknown gives way to a
    // callsign. The Unknowns toggle hides only the Unknowns: a trace a spot
    // has named stays, as a runner would.
    _columnList(f) {
        const runners = this.graph.getRunners();
        if (!CW_GRAPH_MODE.unknowns) return runners;
        const traces = this._unknownRunners(runners, f);
        return runners.concat(this.showUnknowns ? traces : traces.filter(u => !u.unknown));
    }

    // The probable CW signals (cwWfFindTraces) on screen that are not already
    // runners. One within CW_UNKNOWN_NEAR_HZ of a runner is that runner and is
    // left out; one near any other spot on screen (a station signing DE, or
    // heard in a QSO) is listed as that spot, the newest there, so the column
    // names it as soon as anything has; the rest are Unknown.
    //
    // An Unknown is shaped like a spot, so the column, the tooltip and tuning
    // take it as it is, with `unknown` set — and kept as the same object while
    // the trace lasts, so hovering one stays on it. Found again each second,
    // or sooner when the spots change.
    _unknownRunners(runners, f) {
        const hist = this.stream && this.stream.history;
        if (!hist || hist.newest < 0) return [];
        const spots = this.graph.getFilteredSpots({ anyCalls: true });
        const key = `${hist.newest}:${Math.round(f.lo)}:${Math.round(f.hi)}:${spots.length}:${runners.length}`;
        if (this.unknownsAt === key) return this.unknowns;
        this.unknownsAt = key;

        const CW_UNKNOWN_NEAR_HZ = 300;
        const near = (hz, t) => Math.abs(hz - t.frequency) <= CW_UNKNOWN_NEAR_HZ;
        const calls = new Set(runners.map(r => String(r.dx_call).toUpperCase()));
        const others = spots
            .filter(s => s.dx_call && !calls.has(s.dx_call.toUpperCase()))
            .sort((a, b) => b.timestamp - a.timestamp);
        const prev = this.unknowns.filter(u => u.unknown);
        const list = [];
        for (const t of cwWfFindTraces(hist, f.lo, f.hi)) {
            if (runners.some(r => near(r.frequency, t))) continue;
            const spot = others.find(s => near(s.frequency, t));
            if (spot) {
                const call = spot.dx_call.toUpperCase();
                if (calls.has(call)) continue;   // named already, nearer another trace
                calls.add(call);
                list.push(spot);
                continue;
            }
            const same = prev.find(u => Math.abs(u.frequency - t.frequency) <= hist.bw);
            const u = same || { unknown: true, dx_call: '', mode: 'CW', band: this.graph.bandFilter };
            // Held while the estimate only wanders, so once tuned to, it stays
            // the tuned one (green) rather than flickering in and out.
            const hz = Math.round(t.frequency / 10) * 10;
            if (!same || Math.abs(hz - u.frequency) > hist.bw / 4) u.frequency = hz;
            u.snr = Math.round(t.snr);
            u.duty = t.duty;
            u.timestamp = new Date(t.lastOn * 1000);
            list.push(u);
        }
        this.unknowns = list;
        return list;
    }

    _drawWaterfall(ctx, plot, t0, t1, f, dpr) {
        const hist = this.stream && this.stream.history;
        if (!hist || hist.newest < 0 || hist.lo === null) return;

        const rows = Math.max(1, Math.round((plot.bottom - plot.top) * dpr));
        const colsPx = Math.max(1, Math.round((plot.right - plot.left) * dpr));
        const windowS = (t1 - t0) / 1000;
        const img = this.image;
        const k = img.bucketSeconds(windowS, colsPx);
        // The buckets on screen, back to the oldest second still held.
        const oldest = Math.max(Math.floor(t0 / 1000), hist.newest - hist.cap + 1);
        const bStart = Math.floor(oldest / k);
        const bEnd = Math.floor(hist.newest / k);
        if (bEnd < bStart) return;
        img.update(hist, f, rows, colsPx, windowS, bStart, bEnd, k);

        const xAt = sec => plot.left + (sec * 1000 - t0) / (t1 - t0) * (plot.right - plot.left);
        const h = plot.bottom - plot.top;
        // Blended along time only: the rows are the screen's own, drawn at
        // scale 1, so the blend has nothing to mix between them.
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        const run = bEnd - bStart + 1;
        ctx.drawImage(img.canvas, img.xOf(bStart), 0, run, rows, xAt(bStart * k), plot.top, xAt((bEnd + 1) * k) - xAt(bStart * k), h);
        // The next frame is always a moment away; the newest bucket is held
        // out to now rather than leaving an empty strip at the edge — unless
        // the stream has stalled, which should show.
        const edge = xAt((bEnd + 1) * k);
        if (plot.right > edge && t1 - (hist.newest + 1) * 1000 < 5000) {
            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(img.canvas, img.xOf(bEnd), 0, 1, rows, edge, plot.top, plot.right - edge, h);
        }
    }

    _drawGrid(ctx, plot, t0, t1, f, xOf, yOf) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        // The time lines move with the waterfall, so they are not snapped to
        // the pixel grid: snapped, they would step a pixel at a time while it
        // glides. The frequency lines stand still and are snapped, to be crisp.
        for (const t of this._timeTicks(plot, t0, t1).ticks) {
            const x = xOf(t);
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

    // Where the receiver is listening (in the RTTY graph, the mark tone it is
    // tuned for: graph.js listeningAt).
    _drawTuned(ctx, plot, yOf) {
        const hz = this.graph.currentFrequency;
        if (hz == null) return;
        const y = yOf(hz);
        if (y < plot.top || y > plot.bottom) return;
        ctx.save();
        ctx.strokeStyle = CW_WF_PALETTE_MARK[this.palette] || '#00e676';
        ctx.globalAlpha = 0.8;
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
            // No half labels at the edges: one fades in as it comes in and out
            // as it leaves, rather than popping.
            const room = Math.min(x - half, plot.width - (x + half));
            if (room <= 0) continue;
            ctx.globalAlpha = Math.min(1, room / 16);
            ctx.fillText(label, x, plot.bottom + 5);
        }
        ctx.globalAlpha = 1;
        const ft = this._freqTicks(plot, f);
        const dp = cwGraphFreqDecimals(ft.step / 1e6);
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        for (const hz of ft.ticks) ctx.fillText((hz / 1e6).toFixed(dp), plot.left - 6, yOf(hz));
        ctx.restore();
        // The axes' titles are only their units, in the corners: they cost
        // the plot no room.
        cwGraphDrawUnits(ctx, { x: plot.left - 6, headY: CW_RUNNER_HEAD_H / 2, timeY: plot.bottom + 5 });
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
        // An Unknown is tuned to by a click only: it is not a spot, and
        // hovering down the column should not land on one.
        if (spot && graph.hoverTune && !spot.unknown) {
            // Only when the spot changes — not on every pixel of movement.
            if (spot.frequency !== graph._lastHoverFrequency) {
                graph._lastHoverFrequency = spot.frequency;
                graph.tuneToSpot(spot);
            }
        } else if (!spot || spot.unknown) {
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
        if (!spot) return;
        // An Unknown has no callsign to look up: clicking it only tunes, with
        // no lookup whatever the Lookup box says.
        if (spot.unknown) this.graph.tuneToSpot(spot);
        else this.graph.tuneToSpotClick(spot);
    }
}
