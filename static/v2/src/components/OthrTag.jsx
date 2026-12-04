// OTHR, in the spectrum's tag row: an over-the-horizon radar is in the audio,
// and the canceller (lib/othr/) has hold of it.
//
// Unlike NB and NR beside it this is not "the stage is on" — the stage being on
// with nothing to cancel is the normal case, and changes nothing you hear. The
// tag is the *finding*: it appears when a radar is locked and goes when it is
// let go, the way the audio classifier's tag names what the audio is. The
// tooltip carries the rest: the sweep rate, which radar uses it, how much is
// being taken out, for how long, and what the stage costs in delay.
//
// Polled from the player a couple of times a second, as the blanker's tag is.
// Clickable for the same reason AudioClassTag is: it is a setting of this page,
// and the tag is where somebody who does not want it is looking.

import React, { useEffect, useState } from '../react.js';
import { useRadio } from '../radio/RadioContext.jsx';
import { describeOthr } from '../lib/othr/processor.js';
import { isIQ } from '../radio/constants.js';
import { demodSettings, onDemodSettings, saveDemodSettings } from '../lib/iqDemod.js';

export default function OthrTag() {
    const { noise, player, actions, tuning } = useRadio();
    // Two switches, one per kind of stream: the Noise panel's for demodulated
    // audio, the IQ Demodulator panel's in an IQ mode. The tag follows the one
    // that applies, and a click turns that one off.
    const iq = isIQ(tuning.mode);
    const [, bump] = useState(0);
    useEffect(() => onDemodSettings(() => bump((n) => n + 1)), []);
    const on = iq ? demodSettings().othr.enabled : !!(noise.othr && noise.othr.enabled);
    const [found, setFound] = useState(null);
    // The browser closes an open tooltip whenever its text changes, and this
    // one's does twice a second. While the pointer is on the tag the text it
    // had then is held — AudioClassTag does the same.
    const [held, setHeld] = useState(null);

    useEffect(() => {
        if (!on) { setFound(null); return undefined; }
        const tick = () => setFound(describeOthr(player.othrStatus()));
        tick();
        const t = setInterval(tick, 500);
        return () => clearInterval(t);
    }, [on, player]);

    useEffect(() => {
        if (!found && held !== null) setHeld(null);
    }, [!found, held]);

    if (!found) return null;
    const hold = () => setHeld(found.title);
    const release = () => setHeld(null);
    return (
        <button
            type="button"
            className="tag tag--button tag--warn"
            title={held !== null ? held : found.title}
            onMouseEnter={hold}
            onMouseLeave={release}
            onFocus={hold}
            onBlur={release}
            onClick={() => (iq
                ? saveDemodSettings({ othr: { ...demodSettings().othr, enabled: false } })
                : actions.setNoise({ othr: { enabled: false } }))}
        >
            OTHR
        </button>
    );
}
