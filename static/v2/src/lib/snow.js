// The snow on the start overlay at Christmas: when it falls, how it falls and how it
// settles. No drawing here and no DOM — that is components/StartSnow.jsx.

/** 23rd to 26th December, by the clock of whoever is looking. */
export function isSnowDay(date = new Date()) {
    return date.getMonth() === 11 && date.getDate() >= 23 && date.getDate() <= 26;
}

// Width of one column of the drift, and how deep it may get. Shallow on purpose: it lies
// on the card's edge, above everything that has to be read.
export const COLUMN = 4;
export const DEEPEST = 20;

// How much steeper than its neighbour a column may be before snow slides off it. Fresh
// snow holds quite a slope; without this the drift is a bar chart.
const SLOPE = 1.6;

/**
 * What is lying on the card: a depth for each column of its width.
 *
 * Each column has its own limit — nothing at the ends, where the corners are round and
 * snow would fall off, and an uneven middle, so a full drift is not a slab. `hat` is how
 * much of the right-hand end is under one, and stays bare.
 */
export function makeDrift(width, hat = 0) {
    const n = Math.max(2, Math.round(width / COLUMN) + 1);
    const limit = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const x = i * COLUMN;
        const end = Math.max(0, Math.min(1, Math.min(x - 8, (n - 1) * COLUMN - 8 - hat - x) / 46));
        const lumps = 0.78 + 0.13 * Math.sin(x / 37 + 1) + 0.09 * Math.sin(x / 16);
        limit[i] = DEEPEST * Math.sin(end * Math.PI / 2) * lumps;
    }
    return { depth: new Float32Array(n), limit };
}

/** Depth at a distance along the card. */
export function driftDepth(bank, x) {
    const i = Math.round(x / COLUMN);
    return i >= 0 && i < bank.depth.length ? bank.depth[i] : 0;
}

/** A flake of radius `r` lands `x` along the card, spread over its neighbours. */
export function settleFlake(bank, x, r) {
    const { depth, limit } = bank;
    const at = Math.round(x / COLUMN);
    for (let k = -3; k <= 3; k++) {
        const i = at + k;
        if (i < 0 || i >= depth.length) continue;
        // Slower as it nears its limit, so the drift eases to a stop.
        const room = limit[i] > 0 ? Math.max(0, 1 - depth[i] / limit[i]) : 0;
        depth[i] += r * 0.4 * (1 - Math.abs(k) / 4) * room;
    }
    for (let i = Math.max(1, at - 6); i <= Math.min(depth.length - 1, at + 6); i++) {
        const over = depth[i] - depth[i - 1];
        if (Math.abs(over) <= SLOPE) continue;
        const move = (Math.abs(over) - SLOPE) / 2 * Math.sign(over);
        depth[i] = Math.min(limit[i], depth[i] - move);
        depth[i - 1] = Math.min(limit[i - 1], depth[i - 1] + move);
    }
}

// From this radius a flake is near enough to be seen as a crystal, and is one of these
// many designs. Smaller ones are specks: six arms in seven pixels are a smudge.
export const CRYSTAL_FROM = 4;
export const DESIGNS = 5;

/** How many flakes suit an area: enough to be snowing, few enough for a phone. */
export const flakeCount = (w, h) => Math.round(Math.min(170, Math.max(40, w * h / 8000)));

/** A new flake, from just above the top; or anywhere, for the ones already falling. */
export function makeFlake(w, h, anywhere = false, random = Math.random) {
    // Mostly small. The big ones are the near ones, so they fall faster too.
    const near = random() ** 1.7;
    return {
        x: random() * w,
        y: anywhere ? random() * h : -12 - random() * 30,
        r: near < 0.2 ? 1 + near * 7 : 4 + near * 7,
        fall: 26 + near * 42 + random() * 10,
        sway: 6 + random() * 16,
        rate: 0.5 + random() * 0.9,
        phase: random() * Math.PI * 2,
        alpha: 0.5 + near * 0.45,
        design: Math.floor(random() * DESIGNS),
        angle: random() * Math.PI,
        spin: (random() - 0.5) * 1.1,
        landed: false,
    };
}

/**
 * Move everything on by `dt` seconds. `card` is where the card is on screen; a flake
 * that comes down on its top edge joins the drift, and sinks into it before it goes. One
 * that drifts in at the side passes behind, which is the drawing's business.
 */
export function snowfall(flakes, bank, card, w, h, dt, random = Math.random) {
    for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i];
        f.phase += f.rate * dt;
        f.x += Math.cos(f.phase) * f.sway * dt;
        f.y += f.fall * dt;
        f.angle += f.spin * dt;
        if (card && f.x > card.left && f.x < card.right && f.y < card.bottom) {
            const under = f.y - (card.top - driftDepth(bank, f.x - card.left));
            if (!f.landed && under >= 0 && under < 12) {
                f.landed = true;
                settleFlake(bank, f.x - card.left, f.r);
            }
            if (f.landed && f.y - f.r > card.top) {
                flakes[i] = makeFlake(w, h, false, random);
                continue;
            }
        }
        if (f.y > h + 12) flakes[i] = makeFlake(w, h, false, random);
    }
}
