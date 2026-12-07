// A request for IQ from outside the page — a TCI client, through the desktop
// client's surface — and what to do about it.
//
// Pure, so the decision and the words the operator reads are tested without a
// receiver: RadioContext's `externalIQ` action carries the decision out, and
// components/IQConfirm.jsx says it.

import { MODE_BY_ID, grantWideIQ, isWideIQ } from '../radio/constants.js';

/**
 * What to do when `source` asks for the wide IQ preset `asked`.
 *
 *   allowed  the wide presets this session may use
 *   current  the receiver's mode now
 *   auto     the operator lets this source switch without being asked
 *   locked   the tuning lock is on
 *
 * Returns `{ outcome, mode }`, plus `prompt` when the operator is to be shown
 * something:
 *
 *   locked    the lock is on; nothing happens, as for any other tune
 *   refused   not a wide preset, or nothing wide is allowed — with a notice
 *             when the request was a real one, so the operator can see why
 *   active    already there
 *   switched  allowed, exactly as asked, and the operator said not to ask
 *   asking    the confirmation, saying who asked and — when it is narrower or
 *             wider than asked — what they are being offered instead
 *
 * A different width from the one requested is always put to the operator,
 * even with `auto` on: they agreed to a client switching to what it asked for,
 * not to whatever this session happens to allow.
 */
export function decideSurfaceIQ({ asked, source, allowed, current, auto, locked }) {
    if (!isWideIQ(asked)) return { outcome: 'refused', mode: null };
    if (locked) return { outcome: 'locked', mode: null };
    const mode = grantWideIQ(asked, allowed);
    if (!mode) {
        return {
            outcome: 'refused',
            mode: null,
            prompt: { mode: null, asked, source, refused: true },
        };
    }
    if (current === mode) return { outcome: 'active', mode };
    if (auto && mode === asked) return { outcome: 'switched', mode };
    return { outcome: 'asking', mode, prompt: { mode, asked, source } };
}

/** A preset's name and width, as the dialogs say them: "IQ 96 (±48 kHz)". */
export function describeIQ(mode) {
    const def = MODE_BY_ID[mode];
    if (!def) return mode ? String(mode) : 'IQ';
    return `${def.label} (±${(def.high - def.low) / 2000} kHz)`;
}

/**
 * The line that introduces a request from outside the page, or null for one
 * the operator made themselves, which needs no introduction.
 */
export function requestLine(prompt) {
    if (!prompt || !prompt.source) return null;
    const who = `A ${prompt.source} client`;
    const asked = describeIQ(prompt.asked);
    if (prompt.refused) {
        return `${who} asked for ${asked}, but this receiver does not offer wide IQ to you. `
            + 'It has been told IQ is not available.';
    }
    if (prompt.asked && prompt.asked !== prompt.mode) {
        const wider = (MODE_BY_ID[prompt.mode] && MODE_BY_ID[prompt.asked])
            && (MODE_BY_ID[prompt.mode].high > MODE_BY_ID[prompt.asked].high);
        return wider
            ? `${who} asked for ${asked}, which this receiver does not offer you. `
                + `The nearest you can use is ${describeIQ(prompt.mode)}, and the client will be told so.`
            : `${who} asked for ${asked}, which this receiver does not offer you. `
                + `The widest you can use is ${describeIQ(prompt.mode)}, and the client will be told so.`;
    }
    return `${who} is asking for ${asked}.`;
}

/** Whether a prompt offers a different width from the one asked for. */
export function offersOtherWidth(prompt) {
    return !!(prompt && prompt.source && prompt.asked && prompt.mode && prompt.asked !== prompt.mode);
}
