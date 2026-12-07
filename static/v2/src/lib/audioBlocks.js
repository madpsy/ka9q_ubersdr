// Interleaving the receiver's audio for something outside the page, a block at
// a time.
//
// The page API's audio port (bridge/BridgeHost.jsx) posts one message per
// block. Every mode but the wide IQ presets arrives in radiod's 20 ms packets
// and goes straight through. The wide presets do not: IQ 192 arrives as about
// 550 packets a second of 1.8 ms each, and in the desktop client every one of
// them is a structured clone, an IPC hop to the main process and a WebSocket
// frame to a TCI client — the overhead of the trip, paid 550 times a second,
// for a few hundred samples each. So short packets are joined up to
// MIN_BLOCK_SEC first, the same length the player joins them to for the same
// reason.
//
// A change of rate is a boundary: the block in hand is sent as it is before
// the first packet at the new rate, so no block ever mixes two rates.

import { MIN_BLOCK_SEC } from '../radio/constants.js';

/**
 * `emit(interleaved, frames, sampleRate)` receives each finished block as a
 * Float32Array of its own — safe to post, never reused. Mono is sent as two
 * equal channels rather than as half a stereo frame.
 *
 * Returns `push(planes, frames, sampleRate)` and `flush()`.
 */
export function createBlockJoiner(emit, minSec = MIN_BLOCK_SEC) {
    let held = null;       // Float32Array being filled, interleaved
    let heldFrames = 0;
    let heldRate = 0;

    const flush = () => {
        if (!heldFrames) return;
        const out = held.slice(0, heldFrames * 2);
        const frames = heldFrames;
        heldFrames = 0;
        emit(out, frames, heldRate);
    };

    const interleave = (planes, frames, into, at) => {
        const left = planes[0];
        const right = planes.length > 1 ? planes[1] : planes[0];
        for (let i = 0; i < frames; i++) {
            into[(at + i) * 2] = left[i];
            into[(at + i) * 2 + 1] = right[i];
        }
    };

    const push = (planes, frames, sampleRate) => {
        if (!frames || !planes || !planes.length) return;
        if (sampleRate !== heldRate) { flush(); heldRate = sampleRate; }
        const want = Math.ceil(sampleRate * minSec);
        // Long enough already, with nothing waiting: straight through, as
        // every 20 ms packet does.
        if (!heldFrames && frames >= want) {
            const out = new Float32Array(frames * 2);
            interleave(planes, frames, out, 0);
            emit(out, frames, sampleRate);
            return;
        }
        const need = (heldFrames + frames) * 2;
        if (!held || held.length < need) {
            const grown = new Float32Array(Math.max(need, want * 2 * 2));
            if (held && heldFrames) grown.set(held.subarray(0, heldFrames * 2));
            held = grown;
        }
        interleave(planes, frames, held, heldFrames);
        heldFrames += frames;
        if (heldFrames >= want) flush();
    };

    return { push, flush };
}
