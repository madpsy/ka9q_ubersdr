// Icons drawn for one panel each.
//
// A docked panel's icon sits beside its name, but on a widget rail it is all
// there is, and two alike are two buttons nobody can tell apart. So every panel
// has its own. test/widgets.test.js checks that no two share one.
//
// Apart from components/icons.jsx because the keys of that map are a published
// contract that custom panels name icons from, and these are not on offer.

import React from '../react.js';
import { Svg } from './icons.jsx';

const dot = (cx, cy, r = 1.5) => <circle cx={cx} cy={cy} r={r} fill="currentColor" stroke="none" />;

export const PanelIcon = {
    // The I/Q plane with a constellation on it.
    Constellation: (p) => <Svg {...p}><path d="M12 3v18M3 12h18" />{dot(7.5, 7.5)}{dot(16.5, 7.5)}{dot(7.5, 16.5)}{dot(16.5, 16.5)}</Svg>,
    // A wave closing up as it comes.
    Doppler: (p) => <Svg {...p}><path d="M2 12c1.8-7 3.6-7 5.4 0s3.2 7 4.6 0 2.3-7 3.3 0 1.8 7 2.5 0 1.3-7 1.8 0 .9 5 2.4 0" /></Svg>,
    // An aircraft: HFDL is what they talk to the ground with.
    Plane: (p) => <Svg {...p}><path d="M13.8 10.2 5 7.5 3.4 9.1l7.3 4.2-3.2 3.3-2.6-.4-1.3 1.3 3.2 1.8 1.8 3.1 1.3-1.3-.4-2.6 3.3-3.2 4.2 7.3 1.6-1.6-2.7-8.8 3.7-3.7a2 2 0 0 0-2.8-2.8z" transform="translate(0 -1)" /></Svg>,
    // Noise, then quiet.
    Quiet: (p) => <Svg {...p}><path d="M2 12h1.2L4.6 6l2.2 12L9 4l2.2 15 1.6-7H22" /></Svg>,
    // An oscilloscope's screen.
    Scope: (p) => <Svg {...p}><rect x="2.5" y="4" width="19" height="16" rx="2.5" /><path d="M6 12c1.5-5.5 3-5.5 4.5 0s3 5.5 4.5 0 2-4 3-2" /></Svg>,
    // Somewhere far away.
    Globe: (p) => <Svg {...p}><circle cx="12" cy="12" r="9" /><path d="M3 12h18" /><path d="M12 3c5 5.5 5 12.5 0 18-5-5.5-5-12.5 0-18z" /></Svg>,
    // A mast, sending all the time.
    Beacon: (p) => <Svg {...p}><circle cx="12" cy="8" r="1.8" /><path d="M12 10v11M8 21h8" /><path d="M7.8 3.8a6 6 0 0 0 0 8.4M16.2 3.8a6 6 0 0 1 0 8.4" /></Svg>,
    // A rig: a dial, a display and an aerial.
    Transceiver: (p) => <Svg {...p}><rect x="2.5" y="8" width="19" height="11.5" rx="2" /><circle cx="8" cy="13.8" r="2.6" /><path d="M14 12h4.5M14 15.8h4.5M6 8l9-4.5" /></Svg>,
    // A bookmark with somebody in it: your own.
    OwnBookmark: (p) => <Svg {...p}><path d="M5.5 3h13v18.5L12 17l-6.5 4.5z" /><circle cx="12" cy="7.8" r="1.7" /><path d="M8.8 13.2a3.2 3.2 0 0 1 6.4 0" /></Svg>,
    Star: (p) => <Svg {...p}><path d="m12 3.5 2.6 5.4 5.9.8-4.3 4.1 1.1 5.9L12 16.8l-5.3 2.9 1.1-5.9L3.5 9.7l5.9-.8z" /></Svg>,
    // A screen divided up.
    Arrange: (p) => <Svg {...p}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16M9 14.5h12" /></Svg>,
    // A prompt.
    Terminal: (p) => <Svg {...p}><rect x="2.5" y="4" width="19" height="16" rx="2.5" /><path d="m6.5 9 3 3-3 3M12.5 15.5h5" /></Svg>,
    // Speech, as a recording of it looks.
    Speech: (p) => <Svg {...p}><path d="M3 10.5v3M7 7.5v9M11 3.5v17M15 8v8M18.5 10v4M21.5 11.5v1" /></Svg>,
    // A long strip with a dial, a display and keys on it.
    ControlBar: (p) => <Svg {...p}><rect x="2" y="7" width="20" height="10" rx="2" /><circle cx="6.5" cy="12" r="2" /><path d="M11 10.2h7.5M11 13.8h1.5M14 13.8h1.5M17 13.8h1.5" /></Svg>,
    // Upright faders.
    Equaliser: (p) => <Svg {...p}><path d="M6 3v9M6 16v5M12 3v3M12 10v11M18 3v10M18 17v4" /><circle cx="6" cy="14" r="2" /><circle cx="12" cy="8" r="2" /><circle cx="18" cy="15" r="2" /></Svg>,
    Monitor: (p) => <Svg {...p}><rect x="2.5" y="4" width="19" height="13" rx="2" /><path d="M12 17v3.5M8 20.5h8" /></Svg>,
    // A megaphone. The speaker it stands in for is, at this size, the Audio panel's.
    Megaphone: (p) => <Svg {...p}><path d="M4 9.5v4.5l3 .3L18 18.5V5L7 9.2z" /><path d="M7.5 14.5 9 20h2.5l-1.2-4.6" /><path d="M21 10v3.5" /></Svg>,
    // A page of entries.
    Entries: (p) => <Svg {...p}><path d="M6 3h8.5L19 7.5V21H6z" /><path d="M9 11h7M9 14.3h7M9 17.6h4" /></Svg>,
};

export default PanelIcon;
