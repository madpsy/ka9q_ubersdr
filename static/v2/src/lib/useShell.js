// Which layout is in force, and which of its docks are drawn as widgets.
//
// Hooks over lib/shellPref.js and lib/widgets.js, shared because four things have
// to agree on the answer: the shell that draws it, the layout that decides what
// "show me that panel" means, the top bar, and the Display panel offering it.

import { useEffect, useMemo, useState } from '../react.js';
import { useDisplay } from '../display/DisplayContext.jsx';
import { onShell, readShell, resolveShell } from './shellPref.js';
import { MOBILE_QUERY, useMediaQuery, useTelevision } from './useMediaQuery.js';
import { widgetsInForce } from './widgets.js';

/** 'full' or 'minimal' — see resolveShell for how the three answers combine. */
export function useShellInForce() {
    const narrow = useMediaQuery(MOBILE_QUERY);
    // The third answer, and the only one of the three that is a default rather
    // than a measurement: a television has room for the docks and no way to
    // work them. See resolveShell.
    const tv = useTelevision();
    const [shell, setShell] = useState(readShell);
    useEffect(() => onShell(setShell), []);
    return resolveShell(shell, narrow, tv);
}

/** Which edges are being drawn as rails of icons, `{ left, bottom, right }`. None on a phone. */
export function useWidgetSides() {
    const { dockStyle } = useDisplay();
    const shell = useShellInForce();
    return useMemo(() => widgetsInForce(dockStyle, shell), [dockStyle, shell]);
}
