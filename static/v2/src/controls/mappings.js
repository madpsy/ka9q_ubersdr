// Mapping storage and dispatch for the control panels.
//
// A mapping is keyed by whatever the source calls its control — a FlexControl
// key like `dial_up`, a MIDI address like `176:0:14` — and holds the function
// to run plus an optional rate limit:
//
//   { function: 'freq_enc_1k', throttleMs: 100, mode: 'rate_limit' }
//
// That record is byte-for-byte v1's, and the export envelope is v1's too, so a
// mapping file moves between the two frontends in either direction. Mappings
// saved by the v1 extensions are adopted on first run for the same reason —
// someone who spent an evening learning twenty buttons should not have to do it
// again to try v2.

import { isEncoderFunction, runFunction } from './functions.js';
import { isCCKey } from './webmidi.js';
import { RC28_DEFAULT_MAPPINGS, RC28_DIAL_MAPPING, RC28_OLD_DIAL_MAPPING } from './rc28.js';
import { DEFAULT_LEDS, ledSettings } from './rc28leds.js';
import { TM2_DEFAULT_MAPPINGS } from './tm2.js';
import { DEFAULT_TM2_DISPLAY, E1_PAGES, E2_PAGES, tm2Settings } from './tm2display.js';
import { ECODER_DEFAULT_MAPPINGS, defaultEcoderSettings, ecoderSettings } from './ecoder.js';
import { DIAL_DEFAULT_MAPPINGS, upgradeDialTune } from './dial.js';
import { GAMEPAD_DEFAULT_MAPPINGS, rumbleSettings } from './gamepad.js';
import { saveFile } from '../lib/saveFile.js';

const STORE_KEY = 'ubersdr.v2.radioControl';

// v1's keys, read once when this panel has nothing of its own yet.
const V1_KEYS = {
    flexcontrol: { mappings: 'ubersdr_flexcontrol_mappings', step: 'ubersdr_flexcontrol_step_hz' },
    midi: { mappings: 'ubersdr_midi_mappings', step: 'ubersdr_midi_step_hz', device: 'ubersdr_midi_device' },
};

// The surfaces this page can open by itself, which are mutually exclusive: two
// things mapped to frequency would fight each other. Radio Sync is not among
// them — it is a panel of its own now, and may run alongside either.
//
// Not the whole list any more. A surface may also be registered from outside
// (controls/surfaces.js), and its id goes in the same setting, so anything
// validating this must ask the registry rather than only this array.
export const SURFACES = ['off', 'flexcontrol', 'rc28', 'tm2', 'ecoder', 'midi', 'gamepad', 'dial'];

/**
 * Whether a chosen surface is one this page opens itself, and so has mappings,
 * a learn mode and a piece of hardware behind it.
 *
 * Here rather than spelled out at the call site, because "not off" is the
 * obvious test and the wrong one: an externally provided surface is also not
 * off, and it has no `state[id]` at all — reading `state[id].mappings` for one
 * is not a degraded panel but a crash on mount, which is exactly what picking
 * TCI did the first time. Anything about to touch a surface's own settings
 * should ask this first.
 */
export function isMappedSurface(id) {
    return id === 'flexcontrol' || id === 'rc28' || id === 'tm2' || id === 'ecoder' || id === 'midi'
        || id === 'gamepad' || id === 'dial';
}

export const DEFAULT_STATE = {
    surface: 'off',
    stepHz: 1000,
    // Per-surface field values for the ones registered from outside, keyed by
    // id, so switching away and back does not lose what was typed.
    surfaces: {},
    // `autoConnect` is off until asked for. Hardware that binds itself on page
    // load is how a knob left against the desk starts retuning a receiver
    // nobody is watching, so the operator turns it on per surface.
    flexcontrol: { mappings: {}, autoConnect: false },
    // The one surface that arrives mapped: its dial tunes out of the box. Only
    // a default — a saved table, even an empty one somebody cleared, wins.
    // `leds` is what its four lamps show — see controls/rc28leds.js.
    rc28: { mappings: RC28_DEFAULT_MAPPINGS, autoConnect: false, leds: DEFAULT_LEDS },
    // The ELAD TM-2. Arrives mapped the way ELAD's own software lays it out,
    // and `display` is what its LCD and backlight do — see controls/tm2.js
    // and controls/tm2display.js.
    tm2: { mappings: TM2_DEFAULT_MAPPINGS, autoConnect: false, display: DEFAULT_TM2_DISPLAY },
    // The Expert Electronics E-Coder. Arrives mapped by its own key inserts;
    // `settings` is its dial, knobs, Shift, key labels, LEDs and backlight —
    // see controls/ecoder.js.
    ecoder: { mappings: ECODER_DEFAULT_MAPPINGS, autoConnect: false, settings: defaultEcoderSettings() },
    midi: { mappings: {}, device: '', autoConnect: false },
    // The UberSDR Dial (Bluetooth). Arrives mapped: each knob page does what
    // the dial's chip says it does. See controls/dial.js.
    // `link`: how it is reached, 'bluetooth' or 'usb' (a cable, Web Serial).
    dial: { mappings: DIAL_DEFAULT_MAPPINGS, autoConnect: false, link: 'bluetooth' },
    // Arrives mapped, like the RC-28: a pad's layout is known in advance.
    // `device` is the pad's id string, remembered the way MIDI remembers a
    // name. `rumble` is the feedback — see controls/gamepad.js.
    gamepad: { mappings: GAMEPAD_DEFAULT_MAPPINGS, device: '', autoConnect: false, rumble: rumbleSettings() },
    radiosync: {
        rig: '', baud: 0, direction: 'sdr-to-radio', muteOnTx: true, recordDuringTx: false,
        // How long the mute outlasts the transmission, in ms. A rig that reports
        // TX only while the key is down — CW break-in on many backends — drops
        // out between every element, and the receiver's audio runs a buffer's
        // worth behind it anyway, so dropping the mute on the edge plays the
        // end of your own signal back. 0 is the edge itself.
        txHoldMs: 0,
        // The serial adapter the radio was last connected through, as
        // {usbVendorId, usbProductId}: what serial auto-connect looks for.
        port: null,
        syncFrequency: true, syncMode: true,
        // Which transport the panel is using. 'serial' is the one the page can
        // host itself (Web Serial + Hamlib); anything else is the id of a
        // provider registered from outside — see controls/radioProviders.js.
        transport: 'serial',
        // Whether the operator has asked to be connected. Only meaningful for a
        // provider: the serial link is opened by a button press, because
        // requestPort() needs a user gesture and cannot be resumed on load.
        connect: false,
        // Per-provider field values, keyed by provider id, so switching
        // transports and back does not lose what was typed.
        providers: {},
        // Whether to connect on its own when the page opens. Off by default: a
        // receiver that reaches for a rig nobody asked it to touch is a
        // surprise, and the serial transport cannot do it at all — opening a
        // port needs a user gesture the browser will not accept on load.
        autoConnect: false,
    },
};

function readJSON(key) {
    try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

// Pulls v1's mappings across the first time this panel runs. Only ever fills
// gaps: once v2 has a mapping of its own for a source, v1 is left alone and the
// two drift independently, which is what you want if someone is running both.
function adoptV1(state) {
    for (const [source, keys] of Object.entries(V1_KEYS)) {
        if (Object.keys(state[source].mappings).length) continue;
        const m = readJSON(keys.mappings);
        if (m && typeof m === 'object') state[source].mappings = m;
    }
    if (state.stepHz === DEFAULT_STATE.stepHz) {
        const step = Number(localStorage.getItem(V1_KEYS.flexcontrol.step) || localStorage.getItem(V1_KEYS.midi.step));
        if (Number.isFinite(step) && step > 0) state.stepHz = step;
    }
    if (!state.midi.device) {
        state.midi.device = localStorage.getItem(V1_KEYS.midi.device) || '';
    }
    return state;
}

// Fills in the encoder flag for CCs that could only ever be encoders.
//
// v1 has no such flag: its `freq_enc_*` cases treat every value as a detent, so
// a mapping written by v1 — or by v2 before this — says nothing about the
// control being endless. Read as a fader those messages arrive as positions,
// the function refuses them, and the wheel does nothing at all. An explicit
// `false` is the operator having pressed the switch and is left alone; only an
// absent flag is filled in.
export function normaliseMidiMappings(mappings) {
    let changed = false;
    const out = {};
    for (const [key, m] of Object.entries(mappings || {})) {
        if (m && m.relative === undefined && isCCKey(key) && isEncoderFunction(m.function)) {
            out[key] = { ...m, relative: true };
            changed = true;
        } else {
            out[key] = m;
        }
    }
    return changed ? out : mappings;
}

// The dial's first default let one report in ten through — see
// RC28_OLD_DIAL_MAPPING. A row still exactly that was never chosen by anybody,
// so it becomes today's default; a row somebody changed is theirs and stays.
function upgradeRc28Dial(mappings) {
    if (!mappings || typeof mappings !== 'object') return mappings;
    const old = RC28_OLD_DIAL_MAPPING;
    let out = mappings;
    for (const key of ['dial_up', 'dial_down']) {
        const m = mappings[key];
        if (m && m.function === old.function && m.throttleMs === old.throttleMs && m.mode === old.mode
            && Object.keys(m).length === 3) {
            out = { ...out, [key]: RC28_DIAL_MAPPING };
        }
    }
    return out;
}

// The TM-2's first defaults, before noise reduction was mappable and before a
// small knob's hold was per page. Same rule as the RC-28's dial: a row still
// exactly what shipped was never chosen by anybody, so it becomes today's
// default; a row somebody changed is theirs and stays.
const TM2_OLD_DEFAULTS = {
    f2_tap: 'dsp_toggle',
    f2_hold: 'squelch_toggle',
    e1_nr_up: 'dsp_next',
    e1_nr_down: 'dsp_prev',
};
const TM2_OLD_HOLDS = { e1: 'mute_toggle', e2: 'filter_reset' };

function isPlainDefault(m, fn) {
    return !!m && m.function === fn && m.throttleMs === 0 && m.mode === 'none' && Object.keys(m).length === 3;
}

// The page-less `e1_hold` and `e2_hold` are no longer sent — the driver sends
// `e1_vol_hold` and so on — so a saved one would go dead. Still the old
// default, it gives way to each page's new default; changed, it is copied to
// every page of its knob, so it goes on doing what it did whichever page the
// knob is on. A page's own hold already saved wins either way.
export function upgradeTm2Mappings(mappings) {
    if (!mappings || typeof mappings !== 'object') return mappings;
    let out = mappings;
    const set = (key, m) => {
        if (out === mappings) out = { ...mappings };
        out[key] = m;
    };
    for (const [key, fn] of Object.entries(TM2_OLD_DEFAULTS)) {
        if (isPlainDefault(mappings[key], fn) && TM2_DEFAULT_MAPPINGS[key]) set(key, TM2_DEFAULT_MAPPINGS[key]);
    }
    for (const [knob, fn] of Object.entries(TM2_OLD_HOLDS)) {
        const old = mappings[`${knob}_hold`];
        if (!old) continue;
        const keep = !isPlainDefault(old, fn);
        for (const page of knob === 'e1' ? E1_PAGES : E2_PAGES) {
            const key = `${knob}_${page}_hold`;
            if (mappings[key]) continue;
            const m = keep ? old : TM2_DEFAULT_MAPPINGS[key];
            if (m) set(key, m);
        }
        if (out === mappings) out = { ...mappings };
        delete out[`${knob}_hold`];
    }
    return out;
}

export function loadState() {
    const saved = readJSON(STORE_KEY);
    const state = {
        ...DEFAULT_STATE,
        ...(saved || {}),
        flexcontrol: { ...DEFAULT_STATE.flexcontrol, ...((saved && saved.flexcontrol) || {}) },
        rc28: { ...DEFAULT_STATE.rc28, ...((saved && saved.rc28) || {}) },
        tm2: { ...DEFAULT_STATE.tm2, ...((saved && saved.tm2) || {}) },
        ecoder: { ...DEFAULT_STATE.ecoder, ...((saved && saved.ecoder) || {}) },
        midi: { ...DEFAULT_STATE.midi, ...((saved && saved.midi) || {}) },
        gamepad: { ...DEFAULT_STATE.gamepad, ...((saved && saved.gamepad) || {}) },
        dial: { ...DEFAULT_STATE.dial, ...((saved && saved.dial) || {}) },
        radiosync: { ...DEFAULT_STATE.radiosync, ...((saved && saved.radiosync) || {}) },
        surfaces: { ...((saved && saved.surfaces) || {}) },
    };
    // The connect intent is not a preference; it is what is being asked for
    // right now, and on a fresh page that is exactly the auto-connect setting.
    // Persisting it as it was would make every reload reopen a link somebody
    // had closed, and would connect on startup with the toggle switched off.
    state.radiosync.connect = !!state.radiosync.autoConnect;
    // Until the split there was one `source` covering all three, Radio Sync
    // included. A saved 'radiosync' therefore names no surface at all: the sync
    // panel now stands on its own and needs no flag, so it simply drops.
    if (saved && saved.surface === undefined && typeof saved.source === 'string') {
        state.surface = saved.source === 'radiosync' ? 'off' : saved.source;
    }
    delete state.source;
    // Only a shape check: an id that is not one of the built-ins may be a
    // surface something else registers, which has not happened yet at load.
    // The panel says so if nothing claims it — see SDRControlPanel.
    if (typeof state.surface !== 'string' || !state.surface) state.surface = 'off';
    // Its own merge, one level down: a blob saved before a setting existed has
    // a `leds` without it, and the spread above would take that whole.
    state.rc28.leds = ledSettings(state.rc28.leds);
    state.tm2.display = tm2Settings(state.tm2.display);
    state.ecoder.settings = ecoderSettings(state.ecoder.settings);
    state.rc28.mappings = upgradeRc28Dial(state.rc28.mappings);
    state.tm2.mappings = upgradeTm2Mappings(state.tm2.mappings);
    state.gamepad.rumble = rumbleSettings(state.gamepad.rumble);
    state.dial.mappings = upgradeDialTune(state.dial.mappings);
    const out = saved ? state : adoptV1(state);
    out.midi.mappings = normaliseMidiMappings(out.midi.mappings);
    return out;
}

export function saveState(state) {
    try {
        localStorage.setItem(STORE_KEY, JSON.stringify(state));
    } catch (e) {
        /* private browsing, quota — the panel still works for this session */
    }
}

// --- the shared store -------------------------------------------------------
//
// One saved blob, two panels: SDR Control owns `surface`, `stepHz` and the
// mapping tables, Radio Control owns `radiosync`. If each held its own copy in
// component state, whichever saved last would write back a stale version of the
// other's half — picking a rig would silently undo a mapping learned a moment
// earlier. So the state lives here and both panels subscribe.

let current = null;
const listeners = new Set();

export function controlState() {
    if (!current) current = loadState();
    return current;
}

export function onControlState(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

// Takes a patch or a reducer, same shape as a React setState.
export function updateControlState(patch) {
    const prev = controlState();
    current = typeof patch === 'function' ? patch(prev) : { ...prev, ...patch };
    saveState(current);
    for (const fn of Array.from(listeners)) fn(current);
    return current;
}

// Encoders repeat as fast as the hardware can send, so they get a rate limit by
// default and everything else does not. v1 picks the same 100 ms.
export function defaultThrottle(functionId) {
    return functionId.startsWith('freq_enc') || functionId === 'zoom_dial'
        ? { throttleMs: 100, mode: 'rate_limit' }
        : { throttleMs: 0, mode: 'none' };
}

// Runs mapped functions and enforces their rate limits. One per source; the
// source hands it a normalised event and it decides whether anything happens.
export class Dispatcher {
    constructor() {
        this.mappings = {};
        this.last = {};
        this.onResult = null;   // (key, functionId, ok) — for the message log
    }

    setMappings(mappings) {
        this.mappings = mappings || {};
    }

    // `ctx` is the radio facade from RadioControlPanel. Returns the mapping that
    // fired, or null.
    handle(key, ev, ctx) {
        const mapping = this.mappings[key];
        if (!mapping) return null;

        if (mapping.mode === 'rate_limit' && mapping.throttleMs > 0) {
            const now = Date.now();
            if (now - (this.last[key] || 0) < mapping.throttleMs) return null;
            this.last[key] = now;
        }

        let ok = false;
        try {
            ok = runFunction(mapping.function, ev, ctx);
        } catch (err) {
            ok = false;
        }
        if (this.onResult) this.onResult(key, mapping.function, ok);
        return mapping;
    }
}

// --- import / export --------------------------------------------------------
//
// v1's envelope, unchanged: { version, source, exported, mappings }.

export function exportMappings(source, mappings) {
    const payload = {
        version: 1,
        // v1's names for the two it has; the RC-28 is v2's alone and goes by its id.
        source: source === 'midi' ? 'midi-control' : source,
        exported: new Date().toISOString(),
        mappings,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    saveFile(blob, `${source}-mappings-${new Date().toISOString().slice(0, 10)}.json`);
    return Object.keys(mappings).length;
}

// Resolves to the mappings object, or rejects with a message fit to show. The
// file's `source` is not enforced: the two surfaces share a function catalogue,
// and the keys simply will not match if the file came from the other one — a
// harmless no-op that is easier to see than a modal asking to confirm.
export function importMappings(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('Could not read the file'));
        reader.onload = (e) => {
            let data;
            try {
                data = JSON.parse(e.target.result);
            } catch (err) {
                reject(new Error('Not a valid JSON file'));
                return;
            }
            if (!data || typeof data.mappings !== 'object' || data.mappings === null) {
                reject(new Error('No “mappings” object in that file'));
                return;
            }
            resolve(data.mappings);
        };
        reader.readAsText(file);
    });
}
