// Client-side audio filters: EQ, notches and a bandpass.
//
// These are v1's filters (static/filters.js), same designs and same numbers, so
// a receiver sounds the same in both frontends. Everything here is a plain
// description — the maths that turns a slider into a biquad's Q, and the
// preset tables — with buildChain() the only part that touches Web Audio. That
// split is deliberate: the parameter maths is where a mistake is inaudible
// until someone notices the notch is in the wrong place, so it is testable
// without an AudioContext.
//
// Chain order is the one that makes musical sense, and matches v1's intent:
//
//   in -> gate -> [bandpass] -> [notch] -> [EQ] -> makeup -> compressor
//      -> binaural or stereo widener -> out
//
// The gate goes first so nothing downstream has to work on noise it will only
// throw away, and the compressor goes after the EQ so it levels what you have
// actually shaped rather than fighting it. Binaural and the stereo widener are
// last, because they are the only stages that stop being mono and everything
// before them assumes one signal — and for the same reason only one of the two
// can run: see withImage.

import { quadratureSections } from '../lib/dsp/quadrature.js';

// EQ band centres, and the presets, exactly as v1 defines them.
export const EQ_FREQUENCIES = [60, 170, 310, 600, 1000, 1500, 2000, 2500, 3000, 4000, 6000, 8000];

export const EQ_PRESETS = {
    voice: { 60: -6, 170: -3, 310: 0, 600: 2, 1000: 3, 1500: 4, 2000: 4, 2500: 3, 3000: 2, 4000: 0, 6000: -3, 8000: -6 },
    cw: { 60: -12, 170: -12, 310: -6, 600: 6, 1000: 6, 1500: 0, 2000: -6, 2500: -9, 3000: -12, 4000: -12, 6000: -12, 8000: -12 },
    music: { 60: 4, 170: 3, 310: -2, 600: -3, 1000: -2, 1500: 0, 2000: 2, 2500: 3, 3000: 4, 4000: 3, 6000: 2, 8000: 1 },
};

export const EQ_GAIN_MIN = -12;
export const EQ_GAIN_MAX = 12;
export const MAX_NOTCHES = 5;

// Bandpass width limits. v1 stops at 1 kHz, which is fine for CW and digimodes
// but too narrow to use the filter for shaping a whole SSB passband — 3 kHz
// covers that without letting the width exceed what any mode carries.
export const BP_WIDTH_MIN = 20;
export const BP_WIDTH_MAX = 3000;
export const NOTCH_STAGES = 6;      // cascaded biquads per notch, as in v1

// Gate. A soft gate — one that ducks by a set amount rather than slamming to
// silence — is far kinder on SSB, where the noise between words is part of what
// tells you the band is still there. Hysteresis and a hold time stop it
// chattering on speech pauses.
export const GATE_HYSTERESIS_DB = 3;

// Compressor. The Web Audio node does the work; these are its parameters plus a
// makeup gain, which the node does not provide.
export const COMP_LIMITS = {
    threshold: { min: -60, max: 0 },
    ratio: { min: 1, max: 20 },
    attack: { min: 0, max: 100 },      // ms
    release: { min: 20, max: 1000 },   // ms
    knee: { min: 0, max: 40 },
    makeup: { min: 0, max: 24 },       // dB
};

export const FILTER_DEFAULTS = {
    gate: {
        enabled: false,
        threshold: -45,     // dBFS of the audio arriving at the gate
        depth: 25,          // dB it ducks by when closed (not silence)
        attack: 5,          // ms to open
        hold: 150,          // ms held open after the signal drops
        release: 250,       // ms to close
    },
    eq: { enabled: false, gains: EQ_FREQUENCIES.map(() => 0), makeup: 0 },
    notch: { enabled: false, items: [] },              // { center, width }
    bandpass: {
        enabled: false, center: 800, width: 200, stages: 4, autoQ: true, qMultiplier: 1,
    },
    compressor: {
        enabled: false,
        threshold: -28,
        ratio: 3,
        attack: 10,         // ms
        release: 250,       // ms
        knee: 12,
        makeup: 0,          // dB, manual only — auto starts from what it measures
        autoMakeup: true,
    },
    stereo: {
        enabled: false,
        width: 50,          // % of the delayed copy mixed in, +/- per side
        delay: 16,          // ms
    },
    binaural: { enabled: false },
};

/**
 * Which ear leads when a mode is heard binaurally: +1 the right, for a signal
 * above the dial, −1 the left, for one below it, and 0 where binaural means
 * nothing. The same rule as the IQ panel's B (lib/iqDemod.js), so a sideband
 * sits on the same side whichever of the two is demodulating it.
 *
 * Only the single-sideband modes. Their audio is one sideband moved to zero, so
 * the pair made from it is a phasing receiver's I and Q — see
 * lib/dsp/quadrature.js. AM's envelope and FM's audio are not a sideband's, and
 * SAM's binaural is its two sidebands apart, which the server has already
 * added together by the time the audio gets here.
 */
export function binauralSign(mode) {
    switch (mode) {
        case 'usb':
        case 'cwu':
            return 1;
        case 'lsb':
        case 'cwl':
            return -1;
        default:
            return 0;
    }
}

/**
 * A spec with its stereo image settled for the mode it is playing in.
 *
 * Binaural and the widener each make a stereo pair out of one signal, and
 * neither survives being fed the other's. So where binaural acts the widener
 * stands aside, and where it cannot — `sign` 0 — binaural does, and the widener
 * is heard. Both settings are only read here, never written, so each comes back
 * with the mode that suits it.
 *
 * With `placed`, the receiver is one of several VFOs placed in 3D
 * (radio/placement.js) and neither acts: a direction is made of the same
 * differences between the ears that they are, and would scramble theirs.
 */
export function withImage(spec, sign, placed = false) {
    const on = !!(spec.binaural && spec.binaural.enabled && sign && !placed);
    return {
        ...spec,
        binaural: { ...spec.binaural, enabled: on, sign },
        stereo: { ...spec.stereo, enabled: !on && !placed && !!(spec.stereo && spec.stereo.enabled) },
    };
}

// Auto makeup, from the reduction the compressor is *actually* applying.
//
// The obvious version — estimate it from threshold and ratio — assumes the
// audio peaks at 0 dBFS. Real audio here peaks nearer -20, so the compressor
// barely works while the estimate hands back double-digit gain, and enabling
// the compressor distorted instantly. DynamicsCompressorNode reports its live
// reduction, so use that: it cannot over-boost, because it only gives back what
// was taken.
//
// A little under unity (90%) leaves headroom, and the cap is there for the
// pathological case of a fully-limited signal.
export const MAKEUP_FACTOR = 0.9;
export const MAKEUP_MAX_DB = 12;

// Two different numbers, which is the point.
//
// CEILING_DB is where the safety limiter stands. MAKEUP_TARGET_DB is what auto
// makeup aims for, and it sits well below: aiming at the ceiling means the
// limiter is engaged continuously, and a brickwall that never lets go is
// exactly what audible distortion sounds like. Five decibels of daylight
// between them leaves the limiter to catch transients, which is its job.
export const CEILING_DB = -1;
export const MAKEUP_TARGET_DB = -6;

export function makeupFromReduction(reductionDb) {
    // `reduction` is negative dB (or 0 when nothing is being compressed).
    if (!Number.isFinite(reductionDb)) return 0;
    const give = Math.max(0, -reductionDb) * MAKEUP_FACTOR;
    return Math.min(MAKEUP_MAX_DB, give);
}

/**
 * The next makeup value, given what the compressor took and what the output is
 * actually peaking at.
 *
 * Reduction alone is not enough. It says how much the compressor pulled the
 * peaks down, not how much room is left above them: a signal already near full
 * scale has none, and handing back "what was taken" then clips. So the
 * reduction sets the ambition and the measured peak sets the limit, and the
 * limit wins.
 *
 * Asymmetric on purpose: back off fast, come back slowly. Distortion is
 * immediate and obvious; a slow recovery is inaudible.
 */
export function nextMakeupDb({ current, reductionDb, peakDb, ceilingDb = MAKEUP_TARGET_DB }) {
    const want = makeupFromReduction(reductionDb);

    // How much this could change and still land on the ceiling. With no peak
    // reading yet, trust the reduction alone.
    const allowed = Number.isFinite(peakDb) ? current + (ceilingDb - peakDb) : want;
    const target = Math.max(0, Math.min(MAKEUP_MAX_DB, Math.min(want, allowed)));

    const rate = target < current ? 0.5 : 0.08;
    return current + (target - current) * rate;
}

// Whether the gate should be open, given the level now and whether it was open
// a moment ago. The hysteresis is what stops it chattering around the
// threshold; `hold` is applied by the caller, which knows the clock.
export function gateOpen(levelDb, threshold, wasOpen) {
    if (!Number.isFinite(levelDb)) return wasOpen;
    return wasOpen ? levelDb > threshold - GATE_HYSTERESIS_DB : levelDb > threshold;
}

// RMS of a byte time-domain frame, in dBFS. -Infinity for digital silence.
export function frameLevelDb(wave) {
    let sum = 0;
    for (let i = 0; i < wave.length; i++) {
        const v = (wave[i] - 128) / 128;
        sum += v * v;
    }
    const rms = Math.sqrt(sum / wave.length);
    return rms > 0 ? 20 * Math.log10(rms) : -Infinity;
}

// v1's Q for a bandpass stage: centre over width, scaled by half the stage
// count so adding stages sharpens gradually rather than in jumps.
export function bandpassQ({ center, width, stages, autoQ, qMultiplier }) {
    const base = Math.max(0.7, (Math.abs(center) / Math.max(1, width)) * (stages / 2));
    return autoQ ? base : base * qMultiplier;
}

// v1's Q for a notch: the divisor of 3 spreads the width control across six
// cascaded stages, so a wider setting really is a wider notch.
export function notchQ(center, width) {
    return Math.max(0.7, Math.abs(center) / Math.max(1, width * 3));
}

// Applying a preset also pulls the makeup gain down, since a preset that boosts
// several bands would otherwise clip. v1 compensates by 70% of the average
// positive band gain.
export function presetMakeup(preset) {
    const boosts = EQ_FREQUENCIES.map((f) => preset[f]).filter((g) => g > 0);
    if (!boosts.length) return 0;
    const avg = boosts.reduce((a, b) => a + b, 0) / boosts.length;
    const compensation = Math.min(0, -avg * 0.7);
    return Math.max(EQ_GAIN_MIN, Math.min(EQ_GAIN_MAX, Math.round(compensation * 2) / 2));
}

export function presetGains(name) {
    const preset = EQ_PRESETS[name];
    if (!preset) return null;
    return { gains: EQ_FREQUENCIES.map((f) => preset[f]), makeup: presetMakeup(preset) };
}

// Which preset the current sliders match, or null — so the panel can show what
// is loaded rather than just "custom".
export function detectPreset(gains) {
    for (const [name, preset] of Object.entries(EQ_PRESETS)) {
        if (EQ_FREQUENCIES.every((f, i) => gains[i] === preset[f])) return name;
    }
    return null;
}

// The bandpass centre can only sit inside the audio the mode actually carries,
// which is what v1's updateBandpassSliderRanges works out.
export function bandpassRange(window) {
    return {
        min: Math.max(50, Math.round(window.startFreq)),
        max: Math.max(Math.max(50, Math.round(window.startFreq)) + 10, Math.round(window.endFreq)),
    };
}

/**
 * What the graph looks like, as opposed to what it is set to.
 *
 * Two specs with the same shape can be swapped by retuning the nodes that are
 * already there. Anything that changes the shape — a section switched on, a
 * notch added, a different number of bandpass stages — needs a rebuild.
 */
export function shapeKey(spec) {
    return [
        spec.gate && spec.gate.enabled ? 'g' : '',
        spec.bandpass.enabled ? `b${spec.bandpass.stages}` : '',
        spec.notch.enabled ? `n${Math.min(MAX_NOTCHES, spec.notch.items.length)}` : '',
        spec.eq.enabled ? 'e' : '',
        spec.compressor && spec.compressor.enabled ? (spec.compressor.autoMakeup ? 'ca' : 'cm') : '',
        spec.stereo && spec.stereo.enabled ? 's' : '',
        spec.binaural && spec.binaural.enabled ? 'q' : '',
    ].join('|');
}

/**
 * Retune an existing chain to a new spec of the same shape.
 *
 * Rebuilding the graph on every slider move tore the audio: disconnecting the
 * chain drops whatever was in flight, and the new nodes start from silence. All
 * of these are AudioParams, so they can be moved smoothly instead — quickly
 * enough to feel immediate, slowly enough not to click.
 */
const GLIDE = 0.02;   // seconds; a param ramp this short is inaudible

export function applyParams(chain, spec, ctx) {
    const at = ctx.currentTime;
    const parts = chain.parts;
    const set = (param, value) => {
        if (!Number.isFinite(value)) return;
        param.setTargetAtTime(value, at, GLIDE);
    };

    if (parts.bandpass.length) {
        const q = bandpassQ(spec.bandpass);
        for (const f of parts.bandpass) {
            set(f.frequency, Math.abs(spec.bandpass.center));
            set(f.Q, q);
        }
    }

    parts.notches.forEach((stages, i) => {
        const n = spec.notch.items[i];
        if (!n) return;
        const q = notchQ(n.center, n.width);
        for (const f of stages) {
            set(f.frequency, Math.abs(n.center));
            set(f.Q, q);
        }
    });

    parts.eq.forEach((f, i) => set(f.gain, spec.eq.gains[i] || 0));
    if (parts.eqMakeup) set(parts.eqMakeup.gain, Math.pow(10, (spec.eq.makeup || 0) / 20));

    if (parts.comp) {
        const c = spec.compressor;
        set(parts.comp.threshold, c.threshold);
        set(parts.comp.ratio, c.ratio);
        set(parts.comp.knee, c.knee);
        // Attack and release are k-rate and cannot be ramped; they are also
        // never audible as a step, since they only change how the next
        // envelope is followed.
        parts.comp.attack.value = Math.max(0, c.attack) / 1000;
        parts.comp.release.value = Math.max(1, c.release) / 1000;
        // Auto makeup is driven by the meter loop; only touch it when manual.
        if (!c.autoMakeup && parts.compMakeup) {
            set(parts.compMakeup.gain, Math.pow(10, c.makeup / 20));
        }
    }

    if (parts.stereo) {
        const w = Math.max(0, Math.min(1, spec.stereo.width / 100));
        const norm = 1 / (1 + w);
        set(parts.stereo.delay.delayTime, Math.max(0.001, Math.min(0.1, spec.stereo.delay / 1000)));
        set(parts.stereo.dry.gain, norm);
        set(parts.stereo.wet.gain, w * norm);
        set(parts.stereo.wetInv.gain, -w * norm);
    }

    // USB to LSB and back: the image crosses over rather than jumping.
    if (parts.binaural) set(parts.binaural.gain, -spec.binaural.sign);

    // The gate's thresholds are read by the player's timer, not by a node.
    if (chain.gate && spec.gate) chain.gate.spec = spec.gate;
}

// Builds the node chain for a spec and returns { input, output } to splice in.
// Returns null when nothing is enabled, so the caller can bypass entirely
// rather than paying for a chain of no-ops.
export function buildChain(ctx, spec) {
    const nodes = [];
    let gate = null;
    // Node references by section, so a slider move can retune what is already
    // playing instead of rebuilding the graph underneath it — see applyParams.
    const parts = { bandpass: [], notches: [], eq: [], eqMakeup: null, comp: null, compMakeup: null, stereo: null, binaural: null };

    // Gate first: an analyser to watch the level, and a gain the player drives.
    if (spec.gate && spec.gate.enabled) {
        const watch = ctx.createAnalyser();
        watch.fftSize = 1024;
        const duck = ctx.createGain();
        duck.gain.value = 1;
        nodes.push(watch, duck);
        gate = { watch, duck, spec: spec.gate, open: true, since: 0 };
    }

    if (spec.bandpass.enabled) {
        const q = bandpassQ(spec.bandpass);
        for (let i = 0; i < spec.bandpass.stages; i++) {
            const f = ctx.createBiquadFilter();
            f.type = 'bandpass';
            f.frequency.value = Math.abs(spec.bandpass.center);
            f.Q.value = q;
            nodes.push(f);
            parts.bandpass.push(f);
        }
    }

    if (spec.notch.enabled) {
        for (const n of spec.notch.items.slice(0, MAX_NOTCHES)) {
            const q = notchQ(n.center, n.width);
            const stages = [];
            parts.notches.push(stages);
            for (let i = 0; i < NOTCH_STAGES; i++) {
                const f = ctx.createBiquadFilter();
                f.type = 'notch';
                f.frequency.value = Math.abs(n.center);
                f.Q.value = q;
                nodes.push(f);
                stages.push(f);
            }
        }
    }

    if (spec.eq.enabled) {
        EQ_FREQUENCIES.forEach((freq, i) => {
            const f = ctx.createBiquadFilter();
            f.type = 'peaking';
            f.frequency.value = freq;
            f.Q.value = 1.0;
            f.gain.value = spec.eq.gains[i] || 0;
            nodes.push(f);
            parts.eq.push(f);
        });
        const makeup = ctx.createGain();
        makeup.gain.value = Math.pow(10, (spec.eq.makeup || 0) / 20);
        nodes.push(makeup);
        parts.eqMakeup = makeup;
    }

    let compressor = null;
    if (spec.compressor && spec.compressor.enabled) {
        const c = spec.compressor;
        const comp = ctx.createDynamicsCompressor();
        comp.threshold.value = c.threshold;
        comp.ratio.value = c.ratio;
        comp.attack.value = Math.max(0, c.attack) / 1000;
        comp.release.value = Math.max(1, c.release) / 1000;
        comp.knee.value = c.knee;
        const makeup = ctx.createGain();
        // Auto starts at unity and follows the measured reduction; manual is
        // whatever the slider says.
        makeup.gain.value = c.autoMakeup ? 1 : Math.pow(10, c.makeup / 20);

        nodes.push(comp, makeup);
        parts.comp = comp;
        parts.compMakeup = makeup;
        if (c.autoMakeup) compressor = { node: comp, makeup, db: 0 };
    }

    // Stereo widener, last. Everything upstream is one signal; this is where it
    // stops being one. A delayed copy is added to one side and subtracted from
    // the other, which is the classic mono-to-stereo trick: at these delays the
    // ear reads it as space rather than as an echo, and the two sides still sum
    // back to the original if something downstream folds to mono.
    //
    // Normalised by 1/(1+w). Without it each side can reach (1+w) times the
    // input — 3.5 dB at 50% width, 6 dB at 100% — which lands past full scale
    // however carefully the stages before it were levelled. It also means
    // sweeping the width changes the image without changing the loudness.
    let stereoTail = null;
    if (spec.stereo && spec.stereo.enabled) {
        const input = ctx.createGain();
        const delay = ctx.createDelay(0.1);
        delay.delayTime.value = Math.max(0.001, Math.min(0.1, spec.stereo.delay / 1000));

        const w = Math.max(0, Math.min(1, spec.stereo.width / 100));
        const norm = 1 / (1 + w);

        const dry = ctx.createGain();
        dry.gain.value = norm;
        const wet = ctx.createGain();
        wet.gain.value = w * norm;
        const wetInv = ctx.createGain();
        wetInv.gain.value = -w * norm;
        const merger = ctx.createChannelMerger(2);

        input.connect(dry);
        dry.connect(merger, 0, 0);
        dry.connect(merger, 0, 1);
        input.connect(delay);
        delay.connect(wetInv);
        delay.connect(wet);
        wetInv.connect(merger, 0, 0);
        wet.connect(merger, 0, 1);

        stereoTail = { input, output: merger, extra: [delay, dry, wet, wetInv] };
        parts.stereo = { delay, dry, wet, wetInv };
    }

    // Binaural, in the widener's place and never beside it (withImage): the two
    // all-pass paths of lib/dsp/quadrature.js, one to each ear. Native filter
    // nodes rather than a ScriptProcessor running QuadraturePair: the same
    // arithmetic with no buffer of its own, so it adds no delay and costs no
    // JavaScript.
    //
    // Neither path changes the level of any tone, so there is nothing to
    // normalise. A transient can still come out a different shape, and so a
    // little taller, which is what the limiter after it is for.
    const binaural = !!(spec.binaural && spec.binaural.enabled);
    if (binaural) {
        const input = ctx.createGain();
        // One signal in. The stream arrives as a duplicated pair, and without
        // this every section would be run twice on the same samples.
        input.channelCount = 1;
        input.channelCountMode = 'explicit';
        const run = (sections) => {
            const made = sections.map(({ b, a }) => ctx.createIIRFilter(b, a));
            made.reduce((from, to) => { from.connect(to); return to; }, input);
            return made;
        };
        const paths = quadratureSections();
        const i = run(paths.i);
        const q = run(paths.q);
        const side = ctx.createGain();
        side.gain.value = -spec.binaural.sign;
        const merger = ctx.createChannelMerger(2);
        i[i.length - 1].connect(merger, 0, 0);
        q[q.length - 1].connect(side);
        side.connect(merger, 0, 1);

        stereoTail = { input, output: merger, extra: [...i, ...q, side] };
        parts.binaural = side;
    }

    if (!nodes.length && !stereoTail) return null;

    // What auto makeup measures: the output peak. An analyser reads the two
    // sides averaged, which for the widener is the signal it was given; for a
    // pair 90° apart it is 3 dB short of either ear, and makeup would hand
    // those 3 dB out. So with binaural it goes ahead of the pair, where the
    // level is each ear's.
    const meter = ctx.createAnalyser();
    meter.fftSize = 1024;
    if (binaural) nodes.push(meter);

    for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1]);

    let input = nodes[0];
    let output = nodes.length ? nodes[nodes.length - 1] : null;
    if (stereoTail) {
        if (output) output.connect(stereoTail.input);
        else input = stereoTail.input;
        output = stereoTail.output;
        nodes.push(stereoTail.input, stereoTail.output, ...stereoTail.extra);
    }

    // The limiter belongs at the very end, after every stage that can add
    // gain — including the widener, which used to sit downstream of it and
    // could therefore undo it. A brickwall just under full scale, so nothing
    // here can buzz, whatever the sliders are set to. It takes both sides down
    // together, so it cannot pull an image off centre.
    //
    // Deliberately not a hard brickwall: a soft knee and a gentler ratio are
    // far less audible on the occasions it does engage, and auto makeup is
    // aiming 5 dB below it anyway so it should rarely have to.
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = CEILING_DB;
    limiter.knee.value = 6;
    limiter.ratio.value = 12;
    limiter.attack.value = 0.005;
    limiter.release.value = 0.2;

    if (!binaural) {
        output.connect(meter);
        nodes.push(meter);
        output = meter;
    }
    output.connect(limiter);
    nodes.push(limiter);
    output = limiter;

    if (compressor) compressor.meter = meter;

    return { input, output, nodes, gate, compressor, parts, shape: shapeKey(spec) };
}
