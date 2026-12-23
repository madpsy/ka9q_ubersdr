// What a head and a room do to a sound on its way to each ear: the arithmetic
// behind placing a VFO in a direction, for headphones.
//
// Panning says "left" by making one ear louder. A real sound on the left does
// two other things as well: it reaches the right ear later, and coloured by the
// head and the outer ears. And unless it is out in a field it arrives again and
// again off the walls, which is most of what makes it sound outside the
// listener's head rather than in it.
//
//   The head  is measured: MIT's KEMAR, a dummy with outer ears (Gardner and
//             Martin, 1994; ../../../hrtf/README.md). A calculated sphere was
//             tried first and is not enough — in front and behind come out the
//             same.
//   The room  is the one in Li, Schlieper and Peissig, "The Role of
//             Reverberation and Magnitude Spectra of Direct Parts in
//             Contralateral and Ipsilateral Ear Signals on Perceived
//             Externalization", Applied Sciences 9(3) 460, 2019: 31.6 m² by
//             3.2 m, the voice at 1.9 m, 260 ms of decay. Listeners there placed
//             speech outside the head with its echoes and inside without. The
//             4.5 × 7.02 m shape and where the listener sits are ours. The
//             walls' reflection is fitted to the decay, and every echo comes from
//             the images of the voice in the walls, so how loud and how late each
//             is follows from the room. Studies cited there found echoes past 80 to
//             100 ms add nothing, so they fade out from 80 and stop at 100.
//
// Every place comes out as loud as a plain pan would be, to a decibel or so:
// distance changes how much of what is heard is echo, and never a VFO's volume.
// Positions are metres from the middle of the head, x right and y ahead, level
// with the ears.

const C = 343;
const RAD = Math.PI / 180;

const SIZE = [4.5, 7.02, 3.2];
const SEAT = [2.1, 3.1, 1.2];
const REFLECTION = 0.753;
const ECHO_SEC = 0.1;
/** Where a voice stands unless it is moved, the distance it was measured at. */
export const HOME_M = 1.9;
/** As close as one can be brought. */
export const NEAR_M = 0.5;

// --- the head ------------------------------------------------------------------

/** kemar.bin as something to look directions up in. Throws on anything else. */
export function parseHead(buffer) {
    const dv = new DataView(buffer);
    if (buffer.byteLength < 24 || dv.getUint32(0, false) !== 0x55485254) throw new Error('not head data');
    if (dv.getUint32(4, true) !== 1) throw new Error('head data version not supported');
    const [fs, count, taps] = [8, 12, 16].map((at) => dv.getUint32(at, true));
    if (buffer.byteLength !== 24 + count * (12 + 4 * taps)) throw new Error('head data is incomplete');
    const scale = dv.getFloat32(20, true);
    const data = new Float32Array(count * 2 * taps);
    for (let i = 0, at = 24 + 12 * count; i < data.length; i++, at += 2) data[i] = dv.getInt16(at, true) * scale;
    // One ring of directions per elevation, from ahead round the right to behind.
    const rings = [];
    for (let i = 0; i < count; i++) {
        const at = 24 + 12 * i;
        const el = dv.getInt16(at, true);
        let ring = rings.find((r) => r.el === el);
        if (!ring) rings.push(ring = { el, dirs: [] });
        ring.dirs.push({
            az: dv.getInt16(at + 2, true),
            ears: [2 * i, 2 * i + 1],
            delays: [dv.getFloat32(at + 4, true), dv.getFloat32(at + 8, true)],
        });
    }
    rings.sort((a, b) => a.el - b.el);
    for (const { el, dirs } of rings) {
        dirs.sort((a, b) => a.az - b.az);
        // A ring that stops short of directly behind meets its own mirror image
        // there, so nothing jumps as a direction crosses the middle.
        const last = dirs[dirs.length - 1];
        if (el < 90 && last.az < 180) {
            dirs.push({ az: 360 - last.az, ears: [...last.ears].reverse(), delays: [...last.delays].reverse() });
        }
    }
    return { fs, taps, data, rings, rates: new Map() };
}

// The filters are wanted at the context's rate and at fractions of a sample.
// Each is made once, when first asked for: a room asks for most of them.
function atRate(head, rate) {
    let r = head.rates.get(rate);
    if (r) return r;
    const steps = Math.max(1, Math.round(192000 / rate));
    const cut = Math.min(rate, head.fs);
    const half = 16 / cut;
    const pre = Math.ceil(half * rate);
    const len = pre + Math.ceil((head.taps / head.fs + half) * rate) + 1;
    const weights = [];
    for (let s = 0; s < steps; s++) {
        for (let n = 0; n < len; n++) {
            const t = (n - pre - s / steps) / rate;
            const from = Math.max(0, Math.ceil((t - half) * head.fs));
            const to = Math.min(head.taps, Math.floor((t + half) * head.fs) + 1);
            const w = new Float32Array(Math.max(0, to - from));
            for (let m = from; m < to; m++) {
                const x = (t - m / head.fs) * cut;
                const sinc = Math.abs(x) < 1e-9 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
                w[m - from] = sinc * (0.5 + 0.5 * Math.cos((Math.PI * x) / 16)) * (cut / rate);
            }
            weights.push({ from, w });
        }
    }
    r = { steps, pre, len, weights, made: new Map() };
    head.rates.set(rate, r);
    return r;
}

function filterFor(head, r, ear, step) {
    const key = ear * r.steps + step;
    let h = r.made.get(key);
    if (h) return h;
    h = new Float32Array(r.len);
    const at = ear * head.taps;
    for (let n = 0; n < r.len; n++) {
        const { from, w } = r.weights[step * r.len + n];
        let y = 0;
        for (let m = 0; m < w.length; m++) y += head.data[at + from + m] * w[m];
        h[n] = y;
    }
    r.made.set(key, h);
    return h;
}

// The measured directions round (el, az), az from 0 to 180, and how much of
// each. An echo takes the nearest; the voice itself is worth mixing four.
function around(head, el, az, mix) {
    const { rings } = head;
    let i = 0;
    while (i < rings.length - 2 && rings[i + 1].el <= el) i++;
    const up = Math.max(0, Math.min(1, (el - rings[i].el) / (rings[i + 1].el - rings[i].el)));
    if (!mix) {
        const { dirs } = rings[up < 0.5 ? i : i + 1];
        return [[dirs.reduce((b, d) => (Math.abs(d.az - az) < Math.abs(b.az - az) ? d : b)), 1]];
    }
    const out = [];
    for (const [{ dirs }, share] of [[rings[i], 1 - up], [rings[i + 1], up]]) {
        if (!share) continue;
        const j = Math.max(1, dirs.findIndex((d) => d.az >= az));
        const [a, b] = [dirs[j - 1] || dirs[0], dirs[j] || dirs[dirs.length - 1]];
        const w = b.az === a.az ? 0 : Math.max(0, Math.min(1, (az - a.az) / (b.az - a.az)));
        out.push([a, share * (1 - w)], [b, share * w]);
    }
    return out.filter(([, w]) => w > 0);
}

// One arrival from (x, y, z), `at` samples in, added into both ears.
function arrive(head, r, out, rate, at, gain, x, y, z, mix) {
    const el = Math.asin(Math.max(-1, Math.min(1, z / Math.hypot(x, y, z)))) / RAD;
    const dirs = around(head, el, Math.abs(Math.atan2(x, y)) / RAD, mix);
    for (let e = 0; e < 2; e++) {
        const from = x < 0 ? 1 - e : e;   // measured on the right; the left is its mirror
        let t = at;
        for (const [d, w] of dirs) t += w * d.delays[from] * rate;
        let n0 = Math.floor(t);
        let step = Math.round((t - n0) * r.steps);
        if (step === r.steps) { step = 0; n0++; }
        n0 -= r.pre;
        for (const [d, w] of dirs) {
            const h = filterFor(head, r, d.ears[from], step);
            const n1 = Math.min(r.len, out[e].length - n0);
            for (let n = Math.max(0, -n0); n < n1; n++) out[e][n0 + n] += gain * w * h[n];
        }
    }
}

// --- the room ------------------------------------------------------------------

// A few centimetres of unevenness per wall image, or bare parallel walls ring.
// By the image, so it stays the same however the voice moves.
function uneven(i, j, k) {
    let q = Math.imul(i + 64, 73856093) ^ Math.imul(j + 64, 19349663) ^ Math.imul(k + 64, 83492791);
    q = Math.imul(q ^ (q >>> 15), 2246822519);
    q = Math.imul(q ^ (q >>> 13), 3266489917);
    return ((q ^ (q >>> 16)) >>> 0) / 2 ** 31 - 1;
}

const image = (n, size, from, seat) => (n % 2 ? (n + 1) * size - from : n * size + from) - seat;

function echoes(head, r, x, y, rate, at, length) {
    const out = [new Float32Array(length), new Float32Array(length)];
    const from = [x + SEAT[0], y + SEAT[1], SEAT[2]];
    const direct = Math.hypot(x, y);
    const [I, J, K] = SIZE.map((s) => Math.ceil((direct + ECHO_SEC * C) / s) + 1);
    for (let i = -I; i <= I; i++) {
        const ix = image(i, SIZE[0], from[0], SEAT[0]);
        for (let j = -J; j <= J; j++) {
            const iy = image(j, SIZE[1], from[1], SEAT[1]);
            for (let k = -K; k <= K; k++) {
                const bounces = Math.abs(i) + Math.abs(j) + Math.abs(k);
                if (!bounces) continue;
                const iz = image(k, SIZE[2], from[2], SEAT[2]);
                const far = Math.hypot(ix, iy, iz);
                const t = (far + (bounces > 1 ? 0.08 * uneven(i, j, k) : 0) - direct) / C;
                if (t <= 0 || t >= ECHO_SEC) continue;
                const late = t / ECHO_SEC;
                const fade = late <= 0.8 ? 1 : 0.5 + 0.5 * Math.cos((Math.PI * (late - 0.8)) / 0.2);
                arrive(head, r, out, rate, at + t * rate, (fade * REFLECTION ** bounces * HOME_M) / far, ix, iy, iz, false);
            }
        }
    }
    // Walls that only ever add pile up bass no room has. Two poles at 100 Hz.
    const a = Math.exp((-2 * Math.PI * 100) / rate);
    for (const e of out) {
        for (let pass = 0; pass < 2; pass++) {
            let was = 0;
            let v = 0;
            for (let n = 0; n < e.length; n++) { v = a * (v + e[n] - was); was = e[n]; e[n] = v; }
        }
    }
    return out;
}

// How loud speech comes out of a response: its energy, weighted roughly as
// speech is spread, above 150 Hz and falling from 600.
function loudness(ears, rate) {
    const lp = 1 - Math.exp((-2 * Math.PI * 600) / rate);
    const hp = Math.exp((-2 * Math.PI * 150) / rate);
    let sum = 0;
    for (const e of ears) {
        let [x1, y, y1, w, z] = [0, 0, 0, 0, 0];
        for (let n = 0; n < e.length; n++) {
            y = hp * (y + e[n] - x1); x1 = e[n];
            w = hp * (w + y - y1); y1 = y;
            z += lp * (w - z);
            sum += z * z;
        }
    }
    return Math.sqrt(sum);
}

/**
 * The two ears' impulse responses for a sound at `place`: `{x, y}` in metres
 * and `echo`, how much of the room is heard, 0 none and 1 as it was measured.
 */
export function placeResponse(head, { x, y, echo = 0 }, rate) {
    const r = atRate(head, rate);
    const at = r.pre + 1;
    const length = at + r.len + Math.ceil((0.002 + (echo > 0 ? ECHO_SEC : 0)) * rate);
    const ears = [new Float32Array(length), new Float32Array(length)];
    arrive(head, r, ears, rate, at, HOME_M / Math.hypot(x, y), x, y, 0, true);
    if (echo > 0) {
        echoes(head, r, x, y, rate, at, length).forEach((e, i) => {
            for (let n = 0; n < length; n++) ears[i][n] += echo * e[n];
        });
    }
    const one = new Float32Array(Math.ceil(0.05 * rate));
    one[0] = 1;
    const level = loudness([one], rate) / loudness(ears, rate);
    for (const e of ears) for (let n = 0; n < length; n++) e[n] *= level;
    return { left: ears[0], right: ears[1] };
}
