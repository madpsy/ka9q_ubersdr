// The IQ demodulator's selected VFO, as something outside the page sees it.
//
// In an IQ mode the receiver's frequency is the centre of the stream, and what
// is being *listened to* is somewhere else inside it: a demodulator of
// lib/iqDemod.js, at an offset of its own. Another program drawing the same
// stream — SDC, over the desktop client's TCI server — has a VFO inside it
// too, and the two should be on the same signal. This is that one VFO, in
// absolute hertz, read and written; the page API's `iqvfo` topic and `iqtune`
// command are thin wrappers over it.
//
// The *selected* demodulator, of the six there may be: it is the one the
// panel's picture is aimed at and every control there acts on.
//
// Moving it does not start the demodulators. Starting them ducks the receiver's
// own sound and is the operator's to do; the setting is kept, so a demodulator
// started later starts there.

import { DEMOD_BY_ID, DEMOD_MODES, VFO_LABELS, demodSettings, iqHalfSpan, updateVfo } from './iqDemod.js';
import { isIQ } from '../radio/constants.js';

/** The modes it can be put in, which are the demodulator's and not the receiver's. */
export const IQ_VFO_MODES = DEMOD_MODES.map((m) => m.id);

/**
 * Where it is, with the receiver in `tuning`: `{vfo, frequency, offset, mode,
 * span, running}`. Outside IQ there is no such VFO, and all but `running` are
 * null.
 */
export function iqVfoState(tuning, running = false) {
    if (!tuning || !isIQ(tuning.mode)) {
        return { vfo: null, frequency: null, offset: null, mode: null, span: null, running: false };
    }
    const { vfos, active } = demodSettings();
    const v = vfos[active];
    return {
        vfo: VFO_LABELS[active],
        frequency: tuning.frequency + v.offsetHz,
        offset: v.offsetHz,
        mode: v.mode,
        span: iqHalfSpan() * 2,
        running: !!running,
    };
}

/**
 * Put it on `frequency`, in `mode`, or either, with the stream centred on
 * `centre`. Returns whether it could be: false for a frequency the stream does
 * not reach or a mode there is no demodulator for, with nothing changed.
 *
 * Inside the stream but too near its edge for the filter, it stops where the
 * filter still fits, as it does for the panel's own slider.
 */
export function tuneIQVfo(centre, { frequency = null, mode = null } = {}) {
    if (mode != null && !Object.prototype.hasOwnProperty.call(DEMOD_BY_ID, mode)) return false;
    const patch = {};
    if (frequency != null) {
        const offsetHz = Math.round(frequency - centre);
        if (!Number.isFinite(offsetHz) || Math.abs(offsetHz) > iqHalfSpan()) return false;
        patch.offsetHz = offsetHz;
    }
    if (mode != null) patch.mode = mode;
    const { vfos, active } = demodSettings();
    // Only a change is written: a write runs every demodulator back through its
    // settings, and a client may repeat itself.
    if (Object.keys(patch).some((k) => vfos[active][k] !== patch[k])) updateVfo(active, patch);
    return true;
}
