// A button that keeps going while it is held.
//
// For the step buttons: one press is one step, and holding is how you walk along a
// band. The first repeat waits, so a firm click is never two steps.

import { useCallback, useEffect, useRef } from '../react.js';

export const REPEAT_FIRST_MS = 400;
export const REPEAT_EVERY_MS = 90;

/**
 * @param action  what one step does. Returning false ends the hold: there is no
 *                more band that way, or the dial is locked.
 * @returns handlers to spread onto the button.
 */
export default function useRepeatPress(action) {
    // Through a ref: the hold outlives many renders, and each step has to start
    // from the frequency the last one reached.
    const act = useRef(action);
    act.current = action;
    const timer = useRef(null);

    const stop = useCallback(() => { clearTimeout(timer.current); timer.current = null; }, []);
    useEffect(() => stop, []);

    const tick = () => {
        timer.current = act.current() === false ? null : setTimeout(tick, REPEAT_EVERY_MS);
    };

    return {
        onPointerDown: (e) => {
            if (e.button) return;
            stop();
            if (act.current() === false) return;
            timer.current = setTimeout(tick, REPEAT_FIRST_MS);
        },
        onPointerUp: stop,
        onPointerCancel: stop,
        onPointerLeave: stop,
        // The keyboard only. A pointer's click has been dealt with on the way down,
        // and `detail` is 0 for Enter and Space alone.
        onClick: (e) => { if (!e.detail) act.current(); },
    };
}
