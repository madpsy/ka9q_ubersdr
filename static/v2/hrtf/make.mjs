// Makes kemar.bin from MIT's KEMAR measurements. See README.md.
//
//     node make.mjs <folder holding the unpacked compact.zip>
//
// Each measured response becomes a minimum-phase filter and a delay, which can
// then be placed at any time and mixed with its neighbours without combing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FS = 44100;
const N = 1024;
const TAPS = 128;
const root = process.argv[2];
if (!root) { console.error('usage: node make.mjs <compact folder>'); process.exit(2); }

const dirs = [];
for (const file of fs.readdirSync(root, { recursive: true })) {
    const m = /H(-?\d+)e(\d+)a\.wav$/.exec(file);
    if (!m) continue;
    const b = fs.readFileSync(path.join(root, file));
    if (b.readUInt16LE(22) !== 2 || b.readUInt32LE(24) !== FS || b.readUInt16LE(34) !== 16) throw new Error(`unexpected format: ${file}`);
    const at = b.indexOf('data') + 8;
    const ears = [new Float64Array(N), new Float64Array(N)];
    for (let i = 0; i < Math.min(128, (b.length - at) >> 2); i++) {
        for (let e = 0; e < 2; e++) ears[e][i] = b.readInt16LE(at + 4 * i + 2 * e) / 32768;
    }
    dirs.push({ el: Number(m[1]), az: Number(m[2]), ears });
}
if (dirs.length !== 368) throw new Error(`expected 368 directions, found ${dirs.length}`);
dirs.sort((a, b) => a.el - b.el || a.az - b.az);

function fft(re, im, inverse) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
    }
    for (let len = 2; len <= n; len <<= 1) {
        const a = ((inverse ? 2 : -2) * Math.PI) / len;
        for (let i = 0; i < n; i += len) {
            for (let k = 0; k < len / 2; k++) {
                const [c, s, p, q] = [Math.cos(a * k), Math.sin(a * k), i + k, i + k + len / 2];
                const x = re[q] * c - im[q] * s;
                const y = re[q] * s + im[q] * c;
                re[q] = re[p] - x; im[q] = im[p] - y;
                re[p] += x; im[p] += y;
            }
        }
    }
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}
const magnitude = (x) => {
    const re = Float64Array.from(x);
    const im = new Float64Array(N);
    fft(re, im);
    return re.map((v, k) => Math.hypot(v, im[k]));
};
// The minimum-phase filter with this magnitude, by folding the cepstrum.
const minimumPhase = (mag) => {
    const re = mag.map((v) => Math.log(Math.max(v, 1e-5)));
    const im = new Float64Array(N);
    fft(re, im, true);
    for (let k = 1; k < N / 2; k++) { re[k] *= 2; re[N - k] = 0; im[k] *= 2; im[N - k] = 0; }
    fft(re, im);
    const a = re.map((v, k) => Math.exp(v) * Math.cos(im[k]));
    const b = re.map((v, k) => Math.exp(v) * Math.sin(im[k]));
    fft(a, b, true);
    return a;
};

// What every direction has in common is taken out: mostly the ear canal, which
// the listener's own ears and headphones already add. Held level outside
// 200 Hz to 15 kHz, where the measurement runs out.
const common = new Float64Array(N);
let weight = 0;
for (const d of dirs) {
    const w = Math.cos((d.el * Math.PI) / 180) / dirs.filter((x) => x.el === d.el).length + 1e-6;
    weight += 2 * w;
    d.mags = d.ears.map(magnitude);
    for (const m of d.mags) m.forEach((v, k) => { common[k] += w * v * v; });
}
const bin = (hz) => Math.round((hz * N) / FS);
const level = common.map((_, k) => {
    const kk = Math.min(bin(15000), Math.max(bin(200), Math.min(k, N - k)));
    return 1 / Math.sqrt(common[kk] / weight);
});

const phaseAt = (x, hz) => {
    let c = 0; let s = 0;
    for (let n = 0; n < 256; n++) { c += x[n] * Math.cos((2 * Math.PI * hz * n) / FS); s += x[n] * Math.sin((2 * Math.PI * hz * n) / FS); }
    return { phase: Math.atan2(-s, c), power: c * c + s * s };
};
const smooth = (x) => { let y = 0; let z = 0; return x.map((v) => { y += 0.2 * (v - y); z += 0.2 * (y - z); return z; }); };
// The delay that carries the minimum-phase filter onto the measurement: roughly,
// where the two line up, then settled on the phase from 300 to 1000 Hz, where
// timing between the ears counts most.
function delayOf(measured, twin) {
    const [a, b] = [smooth(measured), smooth(twin)];
    const match = (s) => { let q = 0; for (let n = Math.max(0, s); n < 256; n++) q += a[n] * b[n - s]; return q; };
    let at = 0;
    for (let s = 1; s < 80; s++) if (match(s) > match(at)) at = s;
    const [l, c, r] = [match(at - 1), match(at), match(at + 1)];
    const rough = (at + (0.5 * (l - r)) / (l - 2 * c + r)) / FS;
    let num = 0; let den = 0;
    for (let hz = 300; hz <= 1000; hz += 25) {
        const w = 2 * Math.PI * hz;
        const m = phaseAt(measured, hz);
        const x = m.phase - phaseAt(twin, hz).phase + w * rough;
        num -= Math.atan2(Math.sin(x), Math.cos(x)) * w * m.power;
        den += w * w * m.power;
    }
    return rough + num / den;
}

let peak = 0;
for (const d of dirs) {
    d.taps = d.mags.map((m) => minimumPhase(m.map((v, k) => v * level[k])).slice(0, TAPS)
        .map((v, n) => (n < TAPS - 16 ? v : v * 0.5 * (1 + Math.cos((Math.PI * (n - TAPS + 16)) / 16)))));
    d.delays = d.ears.map((e, i) => delayOf(e, minimumPhase(d.mags[i])));
    for (const t of d.taps) for (const v of t) peak = Math.max(peak, Math.abs(v));
}

// Little-endian: 'UHRT', version, rate, directions, taps, scale; then for each
// direction elevation, azimuth (degrees) and the two delays (seconds); then the
// taps, left ear then right.
const HEAD = 24;
const out = Buffer.alloc(HEAD + dirs.length * (12 + 4 * TAPS));
out.write('UHRT', 0, 'latin1');
[1, FS, dirs.length, TAPS].forEach((v, i) => out.writeUInt32LE(v, 4 + 4 * i));
out.writeFloatLE(peak / 32767, 20);
dirs.forEach((d, i) => {
    const at = HEAD + 12 * i;
    out.writeInt16LE(d.el, at); out.writeInt16LE(d.az, at + 2);
    out.writeFloatLE(d.delays[0], at + 4); out.writeFloatLE(d.delays[1], at + 8);
    d.taps.forEach((t, e) => t.forEach((v, n) => out.writeInt16LE(Math.round((v / peak) * 32767), HEAD + 12 * dirs.length + 2 * ((2 * i + e) * TAPS + n))));
});
const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'kemar.bin');
fs.writeFileSync(file, out);
console.log(`${file}: ${dirs.length} directions, ${out.length} bytes`);
