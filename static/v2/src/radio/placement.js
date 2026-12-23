// Putting one stream somewhere round the listener, for headphones, and taking it
// out again.
//
// A stream being placed has two ways to the output: the flat one it always had,
// a left/right pan, and one through a ConvolverNode holding what a head and a
// room do to a sound from that place (lib/dsp/spatial.js). This owns the choice
// between them. Both the main receiver (audio-player.js) and the extra VFOs
// (subReceivers.js) use it, so they are placed by the same thing.
//
//     input ─► …pan… ─► flat ─► out
//        └───► feed ─► ConvolverNode ─► out
//
// A convolver given a new response while it is playing clicks. So a move builds
// the new path beside the old and crossfades what goes *into* them: the old one
// is dropped only after its echoes have rung out, and none are cut short. With
// 3D off there is no convolver at all, and the flat path is what it always was.

import { placeResponse } from '../lib/dsp/spatial.js';
import { getHead } from './headData.js';

const LEAD_SEC = 0.005;
export const FADE_SEC = 0.04;

/** Whether this context can place a stream. Where it cannot, it stays panned. */
export function canPlace(ctx) {
    return !!ctx && typeof ctx.createConvolver === 'function' && typeof ctx.createBuffer === 'function';
}

/** Whether two places, or nulls, are the same one. */
export function samePlace(a, b) {
    if (!a || !b) return !a && !b;
    return a.x === b.x && a.y === b.y && a.echo === b.echo;
}

export class Placement {
    /**
     * @param ctx    the AudioContext all of these belong to
     * @param input  the node the stream comes from, before any panning
     * @param flat   a GainNode at the end of the flat path, already wired to `out`
     * @param out    where both go
     */
    constructor(ctx, { input, flat, out }) {
        this.ctx = ctx;
        this.input = input;
        this.flat = flat;
        this.out = out;
        this.place = null;
        this.path = null;           // the convolver path now fed, or null for flat
        this.leaving = new Set();   // paths ringing out
    }

    /**
     * Heard from `place` (lib/vfoPlace.js placeFor), or with null panned flat.
     * `now` skips the crossfade, for a stream nobody has heard yet.
     */
    set(place, { now = false } = {}) {
        const next = place && canPlace(this.ctx) && getHead() ? place : null;
        if (samePlace(next, this.place)) return;
        this.place = next;
        const old = this.path;
        this.path = next && this._build(next);
        const from = old ? old.feed : this.flat;
        const to = this.path ? this.path.feed : this.flat;
        if (now) {
            from.gain.value = 0;
            to.gain.value = 1;
            if (old) this._drop(old);
            return;
        }
        this._ramp(to.gain, 1);
        this._ramp(from.gain, 0);
        if (old) {
            this.leaving.add(old);
            // Longer than it takes: a timer and the audio clock do not agree to
            // the millisecond.
            old.timer = setTimeout(() => this._drop(old), 1000 * (2 * (LEAD_SEC + FADE_SEC) + old.seconds));
        }
    }

    /** Everything this made, let go of. The flat path is its owner's. */
    release() {
        if (this.path) this._drop(this.path);
        for (const p of [...this.leaving]) this._drop(p);
        this.path = null;
        this.place = null;
    }

    _build(place) {
        const { ctx } = this;
        const { left, right } = placeResponse(getHead(), place, ctx.sampleRate);
        const response = ctx.createBuffer(2, left.length, ctx.sampleRate);
        response.copyToChannel(left, 0);
        response.copyToChannel(right, 1);
        const conv = ctx.createConvolver();
        // Before the buffer, which is when it is read. The response is at the
        // level it is meant to be.
        conv.normalize = false;
        conv.buffer = response;
        const feed = ctx.createGain();
        feed.gain.value = 0;
        this.input.connect(feed);
        feed.connect(conv);
        conv.connect(this.out);
        return { conv, feed, seconds: left.length / ctx.sampleRate, timer: null };
    }

    // From wherever it is, which mid-crossfade is somewhere in between.
    _ramp(param, target) {
        const at = this.ctx.currentTime;
        const is = param.value;
        param.cancelScheduledValues(at);
        param.setValueAtTime(is, at);
        param.setValueAtTime(is, at + LEAD_SEC);
        param.linearRampToValueAtTime(target, at + LEAD_SEC + FADE_SEC);
    }

    _drop(path) {
        clearTimeout(path.timer);
        this.leaving.delete(path);
        // This one connection of the input's: the flat path hangs off it too.
        try { this.input.disconnect(path.feed); } catch (e) { /* context gone */ }
        try { path.feed.disconnect(); } catch (e) { /* ditto */ }
        try { path.conv.disconnect(); } catch (e) { /* ditto */ }
    }
}
