'use strict';

// Shared settings for receiver windows, and the receiver's real address.
//
// Each receiver's proxy origin keeps its own localStorage — deliberately, so
// receivers don't trample each other. With "share settings" on, this preload
// bridges them: it runs before any page script, so it can seed this origin's
// `ubersdr.v2.*` keys from the shared snapshot while the v2 bundle has yet to
// read them, and afterwards it watches for changes and reports them back.
// The page itself is untouched — it reads and writes localStorage exactly as
// it does in a browser, unaware any of this happened.
//
// Only the /v2/ page takes part. The legacy popups (callsign lookup, map)
// share this origin's storage, so a poller there would be a duplicate of the
// parent window's; and the v1 pages' own keys are outside the prefix anyway.

const { contextBridge, ipcRenderer } = require('electron');
// Bundled in by build.sh, so this is inlined rather than required at run time.
const { TciLink, SLICE_VFOS, slicePatches } = require('./tci.js');
const { createSttBridge } = require('./sttbridge.js');

const PREFIX = 'ubersdr.v2.';
// The news panel's fetched-article cache: bulky, transient, and nothing about
// how the interface looks.
const SKIP_PREFIX = 'ubersdr.v2.news.cache.';
// What this receiver was doing, as opposed to how the operator likes their
// interface: frequency, mode, filter edges, where the spectrum is pointed, and
// the squelch. All of it belongs to one receiver.
//
// Not merely surprising to share — carrying a frequency across would tune a
// receiver to a band it may not even cover, and a squelch threshold set against
// one receiver's noise floor can gate another's audio to silence, which reads
// as a broken receiver rather than as a setting. Volume and the output device
// live in the same blob and are the price of excluding it whole; they are set
// once per receiver, where the tuning changes every minute.
const SKIP_EXACT = new Set([
    'ubersdr.v2.radio',
    // Which custom panels a receiver serves is a fact about *that* receiver, not
    // a preference to be adopted from another one. Copying it seeds the panel
    // registry from the wrong instance: the foreign panels are registered but
    // never shown (the enabled set they are gated on comes from the receiver
    // actually being talked to), while this receiver's own panels are missing
    // from the registry until the cache is rewritten — so a panel would not
    // appear until the second time the operator opened that receiver.
    //
    // The layout beside it is deliberately still shared: an arrangement is a
    // preference, and a placement for a panel this receiver does not have is
    // parked harmlessly rather than dropped.
    'ubersdr.v2.panels',
    // Which of the operator's page-load messages this browser has already been
    // shown. The ids are digests of one receiver's own wording (see
    // ui_config_notice.go), so they mean nothing anywhere else — and sharing
    // them does active harm rather than none: the list is pruned on each load
    // to the notices the receiver being opened actually offers, so carrying it
    // between them would have each receiver delete the other's record. A
    // "once" notice would come back every time the operator switched receiver,
    // which is the opposite of what it says.
    'ubersdr.v2.notices-seen',
]);

// Settings change at human speed; this is a copy of a few kilobytes.
const POLL_MS = 2000;

function shared(key) {
    return !!key && key.startsWith(PREFIX) && !key.startsWith(SKIP_PREFIX) && !SKIP_EXACT.has(key);
}

function read() {
    const map = {};
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!shared(key)) continue;
        map[key] = localStorage.getItem(key);
    }
    return map;
}

let timer = null;
let last = null;

function push() {
    const map = read();
    const serialised = JSON.stringify(map);
    if (serialised === last) return;
    last = serialised;
    ipcRenderer.send('prefs:push', map);
}

// `pushNow` seeds the snapshot from this window immediately — the window whose
// look is being adopted when sharing is switched on. Otherwise the baseline is
// what is here now, so only future changes are reported.
function start(pushNow) {
    if (timer) return;
    if (pushNow) push();
    else last = JSON.stringify(read());
    timer = setInterval(push, POLL_MS);
}

// --- the Radio Control transports this client offers -------------------------
//
// What the panel renders for each, and what each can keep in step. The panel
// knows nothing else about them: it draws the fields, remembers what was typed
// against the id, and says which one is chosen and whether the operator has
// asked to be connected. See static/v2/src/controls/radioProviders.js.
//
// Both are things a page cannot reach on its own — flrig answers XML-RPC with
// no CORS headers, rigctld is a raw socket — which is the whole reason this
// client has anything to offer here. The protocols live in the main process
// (flrig.js, rigctl.js, omnirig.js); this end only names them.
const PROVIDERS = [
    {
        id: 'flrig',
        label: 'FLRig',
        fields: [
            { key: 'host', label: 'Host', type: 'text', default: '127.0.0.1', placeholder: '127.0.0.1' },
            { key: 'port', label: 'Port', type: 'number', default: 12345 },
        ],
        capabilities: ['frequency', 'mode', 'ptt'],
    },
    {
        id: 'tci',
        label: 'TCI',
        fields: [
            { key: 'host', label: 'Host', type: 'text', default: '127.0.0.1', placeholder: '127.0.0.1' },
            { key: 'port', label: 'Port', type: 'number', default: 40001 },
            // Offered only by a page that can do it — see descriptorFor.
            {
                key: 'follow', label: 'Follow', type: 'choice', default: 'first',
                options: [
                    { value: 'first', label: 'First slice' },
                    { value: 'all', label: 'Slices → VFOs A–D' },
                ],
            },
        ],
        capabilities: ['frequency', 'mode', 'ptt'],
    },
    {
        id: 'rigctld',
        // Named for what somebody is running rather than for Hamlib, which is
        // also what the page's Serial transport is built on — two entries both
        // called Hamlib would be a menu you cannot choose from.
        label: 'rigctld',
        fields: [
            { key: 'host', label: 'Host', type: 'text', default: '127.0.0.1', placeholder: '127.0.0.1' },
            { key: 'port', label: 'Port', type: 'number', default: 4532 },
        ],
        capabilities: ['frequency', 'mode', 'ptt'],
    },
    // OmniRig is Windows-only, a COM server rather than a socket, and shared by
    // every program on the machine that wants the radio — which is its point.
    // No host or port: OmniRig has two rig slots, set up in its own window,
    // and this picks one. The protocol is omnirig.js and its helper process.
    ...(process.platform === 'win32' ? [{
        id: 'omnirig',
        label: 'OmniRig',
        // Choices rather than typed in (page API 1.8): there are two slots and
        // three VFO settings, and nothing else means anything. A page older
        // than 1.8 renders them as text boxes holding the same values, which
        // omnirig.js reads the same way.
        fields: [
            {
                key: 'rig', label: 'Rig', type: 'choice', default: 1,
                options: [{ value: 1, label: 'Rig 1' }, { value: 2, label: 'Rig 2' }],
            },
            {
                // Current follows whichever VFO the radio is receiving on, which
                // is the one that keeps up with the A/B button on the front panel.
                key: 'vfo', label: 'VFO', type: 'choice', default: 'current',
                options: [{ value: 'current', label: 'Current' }, { value: 'A' }, { value: 'B' }],
            },
        ],
        capabilities: ['frequency', 'mode', 'ptt'],
    }] : []),
];
const PROVIDER_IDS = PROVIDERS.map((p) => p.id);

/**
 * A transport's settings as the link is started with them: each of its fields,
 * from the panel or else the field's default.
 *
 * Anything missing, empty or zero takes the default, as the host and port always
 * have — a cleared host is 127.0.0.1, and the panel's number input sends 0 for a
 * cleared box. A choice takes one of its own values or its default; a value
 * saved while it was still a text box ('2' for Rig 2) is matched by its text,
 * so a setting made before the buttons existed is kept. Built in field order,
 * so the same settings always make the same string for the comparison below.
 */
function linkSettings(spec, config) {
    const out = {};
    for (const f of spec.fields) {
        const v = config ? config[f.key] : undefined;
        if (f.type === 'choice') {
            const o = f.options.find((opt) => String(opt.value) === String(v ?? '').trim());
            out[f.key] = o ? o.value : f.default;
        } else if (f.type === 'number') {
            out[f.key] = Number(v) || f.default;
        } else {
            out[f.key] = String(v || f.default).trim();
        }
    }
    return out;
}

// The panel's settings as they last arrived, and the rig as flrig last reported
// it. Both are needed on every event: a tune has to know which way the sync is
// meant to run, and a poll has to know whether to push what it found.
let rc = null;
let rig = { frequency: null, mode: null, sdrMode: null, tx: false, connected: false };
// The receiver's own dial, as last reported. Kept whichever way the sync runs,
// because it is what a link coming up has to be brought into line with.
let tuning = null;
let bridge = null;
let wanted = false;             // whether a link should be up for the current settings
let selected = null;            // the transport of ours the panel is showing, if any
// What that link should be, as a string to compare by value — the transport and
// where it points. null when none is wanted; a change to it is what starts,
// moves or stops the link.
let target = null;
let lastSentToRig = { frequency: null, mode: null };
let lastPushedToSdr = { frequency: null, mode: null };
let ducked = false;
// Transports found to have no PTT — plenty of Hamlib backends cannot read it.
const droppedPtt = new Set();
// What each slice's VFO was last sent (tci.js slicePatches), and the VFOs the
// page would not put where their slice is, as id -> why.
const lastSlices = new Map();
const refusedVfos = new Map();

/**
 * A transport as it should be offered *now*.
 *
 * Through one function because it is registered from two places — once per
 * announce, and again the moment a rig turns out to lack PTT — and the announce
 * is the more frequent of the two. Building the descriptor from the constant in
 * that path put the capability straight back every time the page re-announced,
 * so the switch it was meant to remove reappeared a second later.
 */
function descriptorFor(spec) {
    let out = spec;
    if (droppedPtt.has(out.id)) out = { ...out, capabilities: out.capabilities.filter((c) => c !== 'ptt') };
    // Slices onto VFOs needs the page's `vfotune`, and a page served by a
    // receiver can be older than that. There the setting is not offered, and
    // the first slice is followed as it always was.
    if (!pageHas('vfotune')) out = { ...out, fields: out.fields.filter((f) => f.key !== 'follow') };
    return out;
}

/** Whether the page there now has a capability. */
function pageHas(capability) {
    const info = bridge && bridge.describe();
    return !!(info && Array.isArray(info.capabilities) && info.capabilities.includes(capability));
}

/** Whether every slice is to be followed, each on its own VFO. */
function followingSlices() {
    return selected === 'tci' && !!target && JSON.parse(target).follow === 'all' && pageHas('vfotune');
}

// Rounded before comparing: flrig reports whole hertz and the receiver tunes in
// whole hertz, but a rig whose last digit dithers would otherwise trade writes
// with the receiver forever.
const sameFreq = (a, b) => a != null && b != null && Math.abs(a - b) < 2;

// Reported against whichever transport is selected: a status for one the panel
// is not showing would be a readout nobody asked for.
function report(patch) {
    if (!bridge || !selected) return;
    bridge.command('radio', { action: 'status', id: selected, ...patch }).catch(() => {});
}

/** Settings changed, or arrived for the first time. */
function onRadioControl(next) {
    if (!next) return;
    rc = next;
    selected = PROVIDER_IDS.includes(next.transport) ? next.transport : null;
    const shouldRun = !!selected && next.connect;

    // Keyed on where the link should point, not merely on whether one is
    // wanted. Watching the boolean alone meant a correction could not be
    // applied: a refused connection leaves the intent switched on, so editing
    // the port afterwards changed nothing and the link went on polling the
    // address that had just failed. The only way out was to select another
    // transport and come back, which is not a thing anyone should have to
    // discover.
    const spec = PROVIDERS.find((p) => p.id === selected);
    const nextTarget = shouldRun
        ? JSON.stringify({ kind: selected, ...linkSettings(spec, next.config) })
        : null;
    if (nextTarget === target) { onSettingsOnly(); return; }
    const wasRunning = target !== null;
    target = nextTarget;
    wanted = shouldRun;

    // Moved rather than stopped: drop the old link before opening the new one,
    // or two pollers talk to two flrigs and the readout alternates.
    if (wasRunning && shouldRun) stopLink();

    if (!shouldRun) {
        if (wasRunning) stopLink();
        // Whatever the rig was doing stops being true the moment the link goes.
        rig = { frequency: null, mode: null, sdrMode: null, tx: false, connected: false };
        lastSentToRig = { frequency: null, mode: null };
        lastPushedToSdr = { frequency: null, mode: null };
        lastSlices.clear();
        refusedVfos.clear();
        if (ducked) { ducked = false; command('duck', { ducked: false }); }
        report({
            connected: false, busy: false, frequency: null, mode: null, tx: false, error: null,
            rig: null, details: null,
        });
        return;
    }
    // Another radio's slices, or the same one asked for afresh.
    lastSlices.clear();
    refusedVfos.clear();
    // The last radio's name goes with it: moving from Rig 1 to Rig 2 would
    // otherwise show Rig 1's model until Rig 2 first answered.
    report({ busy: true, error: null, rig: null, details: null });
    startLink(JSON.parse(target));
}

// Where each transport's protocol actually runs.
//
// TCI is a WebSocket, which this side has and the main process does not, so it
// lives here; flrig and rigctld are HTTP and raw TCP, which only the main
// process can open. Either way what comes back is the same state object, and
// nothing below this point knows the difference.
let tci = null;

function startLink({ kind, ...settings }) {
    stopLink();
    if (kind !== 'tci') {
        ipcRenderer.send('radio:start', { kind, ...settings });
        return;
    }
    const { host, port } = settings;
    tci = new TciLink({ host, port, onState: onRigState });
    tci.start();
}

function stopLink() {
    if (tci) { tci.stop(); tci = null; }
    ipcRenderer.send('radio:stop');
}

function setOnRig(patch) {
    if (!tci) { ipcRenderer.send('radio:set', patch); return; }
    if (patch.frequency != null) tci.setFrequency(patch.frequency);
    if (patch.mode) tci.setMode(patch.mode);
}

/** Settings changed without the link needing to move — a direction flip, say. */
function onSettingsOnly() {
    syncToRig();
    if (!followingSlices() || !rig.connected) return;
    pushSlices();
    report({ details: sliceDetails() });
}

/**
 * Every slice onto its VFO, where the radio leads.
 *
 * Through `vfotune` rather than `tune`: that is the receiver, and three of the
 * four are not it. The page knows which VFO is which — the one in use retunes
 * the receiver, one being listened to retunes its own stream, and a parked one
 * is simply stored — so nothing here has to follow the operator switching
 * between them.
 */
function pushSlices() {
    if (!rc || rc.direction !== 'radio-to-sdr') {
        // The receiver leads. Whatever was sent before is out of date by the
        // time the radio leads again, and should be sent afresh then.
        lastSlices.clear();
        refusedVfos.clear();
        return;
    }
    const vfos = slicePatches(rig.slices || [], lastSlices, rc);
    if (!vfos.length) return;
    command('vfotune', { vfos }).then((r) => {
        if (!r) return;
        const before = JSON.stringify([...refusedVfos]);
        for (const id of r.applied || []) refusedVfos.delete(id);
        for (const { id, reason } of r.refused || []) refusedVfos.set(id, reason);
        if (JSON.stringify([...refusedVfos]) !== before && rig.connected) report({ details: sliceDetails() });
    });
}

// Why the page left a VFO where it was, in words.
const NOT_MOVED = { range: 'outside this receiver’s range', locked: 'tuning is locked' };

/** The lines under the readout: which slice is on which VFO, and where. */
function sliceDetails() {
    if (!rc || rc.direction !== 'radio-to-sdr') {
        return [{ label: 'Slices', value: 'Set Direction to Radio → SDR to follow them' }];
    }
    return (rig.slices || []).map((s) => {
        const id = SLICE_VFOS[s.rx];
        const why = NOT_MOVED[refusedVfos.get(id)];
        return {
            label: `Slice ${s.rx + 1} → VFO ${id}`,
            value: [`${(s.frequency / 1e6).toFixed(6)} MHz`, s.mode, why].filter(Boolean).join(' · '),
        };
    });
}

function command(name, args) {
    if (!bridge) return Promise.resolve(null);
    return bridge.command(name, args).catch(() => null);
}

/** The receiver was tuned. Remembered whichever way the sync runs. */
function onTuning(t) {
    if (t) tuning = t;
    syncToRig();
    // Told to whatever is connected to us as well: a TCI client keeps its own
    // dial, and a receiver that moved without saying so leaves it wrong.
    pushToSurface();
}

/**
 * Bring the rig into line with the receiver, where that is the way sync runs.
 *
 * Called when the receiver moves, and also the moment a link comes up or the
 * direction is changed to this one — which is the part that was missing. Waiting
 * for the receiver to move next meant switching sync on did nothing at all: the
 * rig sat wherever it had been until somebody happened to touch the dial, and
 * a mode that was already right on the receiver was never sent, so the rig
 * stayed in the wrong one indefinitely.
 *
 * The guards below are what keep it from being a loop rather than a sync: never
 * send what was last sent, and never send what the rig is already on.
 */
function syncToRig() {
    if (!wanted || !rig.connected || !tuning) return;
    if (!rc || rc.direction !== 'sdr-to-radio') return;

    const patch = {};
    if (rc.syncFrequency && tuning.frequency
        && !sameFreq(tuning.frequency, lastSentToRig.frequency)
        && !sameFreq(tuning.frequency, rig.frequency)) {
        patch.frequency = tuning.frequency;
        lastSentToRig.frequency = tuning.frequency;
    }
    if (rc.syncMode && tuning.mode && tuning.mode !== lastSentToRig.mode
        && tuning.mode !== rig.sdrMode) {
        patch.mode = tuning.mode;
        lastSentToRig.mode = tuning.mode;
    }
    if (patch.frequency != null || patch.mode) setOnRig(patch);
}

/**
 * What the rig is doing, from whichever transport is carrying it.
 *
 * One path for all three: flrig and rigctld arrive over IPC from the main
 * process, TCI straight from the WebSocket in this window, and everything
 * downstream — the panel's readout, the mute on transmit, the sync — is the
 * same either way.
 */
function onRigState(state) {
    // A rig that turns out to have no PTT: offer the transport again
    // without that capability, so the panel stops showing a mute-on-
    // transmit switch that nothing will ever trip. Registering the same id
    // replaces the descriptor and leaves its status alone.
    if (state.pttAvailable === false && selected && !droppedPtt.has(selected)) {
        droppedPtt.add(selected);
        const spec = PROVIDERS.find((p) => p.id === selected);
        if (spec) command('radio', { action: 'register', provider: descriptorFor(spec) });
    }
    const wasConnected = rig.connected;
    rig = { ...rig, ...state };
    report({
        connected: !!state.connected,
        busy: false,
        frequency: state.frequency ?? null,
        mode: state.mode || null,
        tx: !!state.tx,
        error: state.error || null,
        // The model and the lines of detail (page API 1.8). Only OmniRig knows
        // them so far; null from the others clears whatever it last said.
        rig: state.rig || null,
        details: state.connected && followingSlices() ? sliceDetails() : (state.details || null),
    });
    if (!state.connected) return;

    // Mute while the rig transmits. `duck` rather than `mute`, so it leaves
    // the operator's own mute alone — see the page API.
    if (rc && rc.muteOnTx && !!state.tx !== ducked) {
        ducked = !!state.tx;
        command('duck', { ducked });
    }

    // The link has just come up, and the receiver leads: bring the rig to
    // it rather than waiting for the next time somebody turns the dial.
    if (!wasConnected && state.connected) syncToRig();

    // All of them, each to its own VFO — and not the first one to the receiver
    // as well, which may be on another VFO.
    if (followingSlices()) { pushSlices(); return; }

    if (!rc || rc.direction !== 'radio-to-sdr') return;

    // The rig leads. Only what changed, and only what the panel asked to
    // follow — and never straight back what we just sent, which is what
    // makes this a sync rather than a loop.
    const patch = {};
    if (rc.syncFrequency && state.frequency
        && !sameFreq(state.frequency, lastPushedToSdr.frequency)) {
        patch.frequency = state.frequency;
        lastPushedToSdr.frequency = state.frequency;
    }
    if (rc.syncMode && state.sdrMode && state.sdrMode !== lastPushedToSdr.mode) {
        patch.mode = state.sdrMode;
        lastPushedToSdr.mode = state.sdrMode;
    }
    // One tune, not two: sending frequency and mode separately walks the
    // receiver through an intermediate pair, which is audible.
    if (patch.frequency != null || patch.mode) command('tune', patch);

    // A rig that has only just connected has nothing to compare against, so
    // the first poll is a starting point rather than a change.
    if (!wasConnected && !patch.frequency) lastPushedToSdr.frequency = state.frequency ?? null;
}

function startRadio(client) {
    bridge = client;

    ipcRenderer.on('radio:state', (_event, state) => onRigState(state));

    // The window is going away: drop the link rather than leaving it polling a
    // rig for a page that no longer exists.
    window.addEventListener('pagehide', () => {
        stopLink();
        stopSurface();
        if (!bridge) return;
        for (const id of PROVIDER_IDS) {
            bridge.command('radio', { action: 'unregister', id }).catch(() => {});
        }
        bridge.command('surface', { action: 'unregister', id: SURFACE.id }).catch(() => {});
    });
}

// --- the control surface this client offers ----------------------------------
//
// The mirror of the transports above. Those are rigs this receiver follows;
// this is this receiver offered *as* a rig — a TCI server that JTDX, WSJT-X or
// a logger connects to, retunes, and takes audio from.
//
// SDR Control shows it beside FlexControl and MIDI, which are USB devices a
// page can open by itself. A listening socket is not, which is why this is
// registered from here rather than built into the page. The protocol is in
// tciserver.js, in the main process, since that is where a socket can be.
const SURFACE = {
    id: 'tci',
    label: 'TCI',
    description: 'Offers this receiver over TCI — point JTDX, WSJT-X, SDC or a logger at it. '
        + 'Audio for decoders; IQ for panoramas and skimmers.',
    fields: [
        // Loopback by default. This hands out the receiver's audio and lets
        // whoever connects retune it; 0.0.0.0 opens that to the network, and
        // should be a decision rather than a default.
        { key: 'host', label: 'Listen on', type: 'text', default: '127.0.0.1', placeholder: '127.0.0.1' },
        // Not TCI's usual 40001. That is the port a *radio* listens on, and
        // this client can be a TCI client at the same time as it is a TCI
        // server — Radio Control pointed at a real rig on 40001 while SDR
        // Control offers this receiver to a logger. Sharing the number would
        // mean the two fighting over it the first time somebody used both.
        { key: 'port', label: 'Port', type: 'number', default: 60001 },
    ],
    // Asks for the receiver's sound as well as its controls.
    audio: true,
};

// Off by default. A TCI client asking for IQ changes the receiver's mode, its
// speakers and what it costs whoever runs it, so unless the operator says
// otherwise each request goes through the same "Use IQ mode?" confirmation as
// any other route into IQ. Ticked, a client may switch on its own — but only to
// the width it asked for; anything narrower is still put to the operator.
const AUTO_IQ_FIELD = {
    key: 'autoIQ',
    label: 'Let clients switch to IQ',
    type: 'toggle',
    default: false,
    hint: 'A TCI client asking for IQ (SDC, CW Skimmer) switches the receiver without the '
        + 'confirmation. A narrower width than it asked for is still put to you first.',
};

/**
 * The descriptor to register, for the page that is there.
 *
 * The switch only for a page that says it can act on it (the `surfaceiq`
 * capability, API 1.9). An older page would render an unknown field type as a
 * text box with "false" in it, and has no `iq` action to honour it with — so
 * there it is not offered, and an IQ request is simply answered with no.
 */
function surfaceFor(info) {
    const caps = (info && Array.isArray(info.capabilities)) ? info.capabilities : [];
    return caps.includes('surfaceiq') ? { ...SURFACE, fields: [...SURFACE.fields, AUTO_IQ_FIELD] } : SURFACE;
}

// The key the page tags a handed-over audio port with. The string is
// static/v2/src/controls/surfaces.js's `EVENT_AUDIO_PORT`; it cannot be
// imported here, because that is an ES module in the page's bundle and this is
// a CommonJS preload.
const EVENT_AUDIO_PORT = 'ubersdr.audio-port';

let sc = null;              // the panel's settings for this surface
let surfaceTarget = null;   // where the server should be listening, or null
let audioOpen = false;      // whether the page is currently tapping audio for us
// The wide IQ modes this session may use, from the `session` topic. Passed to
// the server so it can answer `iq_samplerate` with the truth straight away.
let allowedIQModes = null;
// The last IQ answer passed on, so the same one arriving again on the topic is
// not sent twice.
let lastIQResult = null;
// Where the page listens inside an IQ stream, from its `iqvfo` topic, and the
// number of the last thing a TCI client sent it — see tciserver.js.
let iqVfo = null;
let iqVfoSeq = 0;

/** SDR Control's settings changed, or arrived for the first time. */
function onSdrControl(next) {
    if (!next) return;
    sc = next;
    // An answer to an IQ request that came later than the command's reply — the
    // operator answering the dialog. Passed on whether or not anything else
    // here changed.
    if (next.iq) forwardIQResult(next.iq);
    const shouldRun = next.surface === SURFACE.id && next.running;
    const config = next.config || {};
    // Keyed on where it should listen, for the same reason the radio link is:
    // a port that was refused has to be correctable by editing it, and
    // watching only "should it run" makes that a no-op.
    const target = shouldRun ? JSON.stringify({
        host: String(config.host || '127.0.0.1'),
        port: Number(config.port) || 60001,
    }) : null;
    if (target === surfaceTarget) return;
    surfaceTarget = target;

    if (!shouldRun) { stopSurface(); return; }
    const info = bridge && bridge.describe();
    ipcRenderer.send('surface:start', {
        id: SURFACE.id,
        config: JSON.parse(target),
        name: (info && info.receiver && info.receiver.name) || 'UberSDR',
    });
    // Whatever the receiver is doing now, so a client connecting before the
    // next time somebody turns the dial is still told the truth.
    pushToSurface();
    onIQVfo();
}

function stopSurface() {
    surfaceTarget = null;
    setAudio(false);
    ipcRenderer.send('surface:stop');
}

/** The receiver's dial, onto the surface. */
function pushToSurface() {
    if (!surfaceTarget || !tuning) return;
    ipcRenderer.send('surface:update', {
        frequency: tuning.frequency,
        mode: tuning.mode,
        ...(allowedIQModes ? { allowedIQModes } : {}),
    });
}

/** The page's IQ VFO moved, or its reply says where one was put. */
function onIQVfo(next) {
    if (next) iqVfo = next;
    if (!surfaceTarget || !iqVfo) return;
    ipcRenderer.send('surface:update', {
        iqVfo: { seq: iqVfoSeq, frequency: iqVfo.frequency, mode: iqVfo.mode },
    });
}

/**
 * A TCI client tuning us.
 *
 * `patch.iq` is for the VFO listened to inside an IQ stream; a `frequency`
 * beside it is the stream's new centre, and goes in the same command because
 * the page keeps the VFO as an offset from it. A page without `iqtune` still
 * has its receiver retuned. The rest it cannot do, and a mode is not sent to
 * the receiver instead: that would take it out of IQ.
 */
function onSurfaceControl(patch) {
    if (!patch) return;
    const { iq, frequency, mode } = patch;
    if (iq && pageHas('iqtune')) {
        command('iqtune', {
            ...(iq.frequency != null ? { frequency: iq.frequency } : {}),
            ...(iq.mode ? { mode: iq.mode } : {}),
            ...(frequency != null ? { center: frequency } : {}),
        }).then((state) => {
            iqVfoSeq = Math.max(iqVfoSeq, iq.seq);
            // Said either way: refused, the VFO is still where it was, and the
            // client has already been told it moved.
            onIQVfo(state);
            // Out of IQ by the time it arrived, say. The receiver is still to go
            // where the client sent it.
            if (!state && frequency != null) command('tune', { frequency });
        });
        return;
    }
    if (frequency != null || mode) {
        command('tune', { ...(frequency != null ? { frequency } : {}), ...(mode ? { mode } : {}) });
    }
}

/** The session changed — in particular, what IQ it may use. */
function onSession(session) {
    if (!session || !Array.isArray(session.allowedIQModes)) return;
    const next = session.allowedIQModes.filter((m) => typeof m === 'string');
    if (allowedIQModes && next.join() === allowedIQModes.join()) return;
    allowedIQModes = next;
    if (surfaceTarget) ipcRenderer.send('surface:update', { allowedIQModes });
}

/** An IQ answer, onto the server — once per distinct answer. */
function forwardIQResult(result) {
    if (!result || typeof result.seq !== 'number') return;
    const key = `${result.seq}:${result.outcome}:${result.mode || ''}`;
    if (key === lastIQResult) return;
    lastIQResult = key;
    ipcRenderer.send('surface:iq-result', {
        seq: result.seq,
        outcome: String(result.outcome || ''),
        mode: result.mode || null,
    });
}

/**
 * Open or close the page's audio tap.
 *
 * Only while a client is actually streaming. The tap interleaves every block
 * the receiver plays, and doing that for a server nobody has connected to is
 * work the receiver pays for and no one hears.
 */
function setAudio(on) {
    if (on === audioOpen) return;
    audioOpen = on;
    if (!bridge) return;
    bridge.command('audio', on ? { action: 'start', id: SURFACE.id } : { action: 'stop' })
        .catch(() => { audioOpen = false; });
}

function startSurface(client) {
    // The port itself, handed over by the page. Passed straight to the main
    // process rather than read here: the samples are for the TCI server, and
    // relaying them through this window would be a copy per block for nothing.
    window.addEventListener('message', (event) => {
        if (event.source !== window) return;
        const data = event.data;
        if (!data || data[EVENT_AUDIO_PORT] !== SURFACE.id) return;
        const port = event.ports && event.ports[0];
        if (port) ipcRenderer.postMessage('surface:audio-port', null, [port]);
    });

    // A client retuning us. The same `tune` the radio link uses when the rig
    // leads, and for the same reason both go through the page: it owns the
    // receiver, and nothing here should be second-guessing what it can do.
    ipcRenderer.on('surface:control', (_event, patch) => onSurfaceControl(patch));

    // A TCI client asking for IQ (or withdrawing the ask, `asked: null`). The
    // page decides and answers; anything that stops it answering at all — an
    // older page without the action, a page mid-reload — is a "no", so the
    // client is told IQ is not coming rather than left waiting for it.
    ipcRenderer.on('surface:iq', (_event, req) => {
        if (!req || typeof req.seq !== 'number') return;
        if (!bridge) { forwardIQResult({ seq: req.seq, outcome: 'unavailable' }); return; }
        bridge.command('surface', { action: 'iq', id: SURFACE.id, seq: req.seq, asked: req.asked || null })
            .then((r) => forwardIQResult({ ...(r || {}), seq: req.seq }))
            .catch(() => forwardIQResult({ seq: req.seq, outcome: 'unavailable' }));
    });

    ipcRenderer.on('surface:status', (_event, status) => {
        if (!status) return;
        setAudio(!!status.streaming && !!status.running);
        client.command('surface', {
            action: 'status',
            id: SURFACE.id,
            running: !!status.running,
            clients: status.clients,
            detail: status.detail,
            error: status.error,
        }).catch(() => {});
    });
}

// --- the Layout menu's end of the page API ----------------------------------
//
// The native Layout menu is a bridge client, exactly like a browser extension
// would be: it subscribes to the `layout` topic and sends `panel` commands. The
// bridge is built for this — CustomEvents on window, which cross from an
// isolated world into the page because they travel through the DOM, so no
// MAIN-world injection and no second copy of the wire format here.
//
// The client library is the page's own, bundled to CJS at staging time. Absent
// when the UI has never been built, in which case there is simply no menu.
// A panel icon, as something a native menu can show.
//
// The page sends SVG markup; nativeImage does not read SVG, so it is drawn to a
// canvas here — the preload shares the page's DOM, and the main process has no
// renderer to do it in. PNG data URLs go up with the layout, cached by panel id
// because the icons never change while a page is open.
//
// One flat colour, because a menu is drawn by the desktop theme and there is no
// way to ask which way round it is: `currentColor` would resolve to nothing
// useful outside a page. Mid-grey is the compromise that stays legible on a
// light menu and a dark one alike — macOS could do better with a template
// image, but not GTK.
const ICON_COLOUR = '#8a93a6';
const ICON_PX = 32;
const iconCache = new Map();

function rasteriseIcon(id, svg) {
    if (iconCache.has(id)) return Promise.resolve(iconCache.get(id));
    if (!svg) { iconCache.set(id, null); return Promise.resolve(null); }
    return new Promise((resolve) => {
        // Two things the markup needs before it is a document rather than a
        // fragment of a page:
        //
        //   * `xmlns`. Inline in HTML an <svg> needs none; loaded through an
        //     Image it is a standalone document and without it nothing parses.
        //   * one width and height. The icons already carry 16×16, and simply
        //     prepending another pair produces duplicate attributes — which is
        //     a fatal XML error, so the image fails to load and every panel
        //     silently ends up with no icon.
        //
        // Only the opening tag is touched: several of these icons are drawn
        // from <rect>s, whose own width and height must survive.
        const sized = svg
            .replace(/currentColor/g, ICON_COLOUR)
            .replace(/^<svg[^>]*>/, (tag) => tag
                .replace(/\s(?:width|height)="[^"]*"/g, '')
                .replace('<svg', `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_PX}" height="${ICON_PX}"`));
        const img = new Image();
        const done = (value) => { iconCache.set(id, value); resolve(value); };
        img.onload = () => {
            try {
                const canvas = document.createElement('canvas');
                canvas.width = ICON_PX;
                canvas.height = ICON_PX;
                canvas.getContext('2d').drawImage(img, 0, 0, ICON_PX, ICON_PX);
                done(canvas.toDataURL('image/png'));
            } catch (e) { done(null); }
        };
        img.onerror = () => done(null);
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(sized);
    });
}

/**
 * The layout, with every icon drawn into a PNG the menu can use — the panels'
 * and the groups' alike.
 *
 * Group ids are namespaced in the cache: a group of one carries its panel's id
 * (the Multipad is its own group), and the two would otherwise share an entry.
 */
function withIcons(layout) {
    const panels = layout.panels || [];
    const groups = layout.groups || [];
    return Promise.all([
        ...panels.map((p) => rasteriseIcon(p.id, p.icon)),
        ...groups.map((g) => rasteriseIcon('group:' + g.id, g.icon)),
    ]).then((icons) => ({
        ...layout,
        panels: panels.map((p, i) => {
            // The markup has done its job; only the picture travels on.
            const { icon, ...rest } = p;
            return { ...rest, iconPng: icons[i] };
        }),
        groups: groups.map((g, i) => {
            const { icon, ...rest } = g;
            return { ...rest, iconPng: icons[panels.length + i] };
        }),
    }));
}

function startLayoutBridge() {
    let createClient;
    try {
        // eslint-disable-next-line global-require
        ({ createClient } = require('./ui/bridgeClient.cjs'));
    } catch { return; }

    const client = createClient(window, { id: 'electron-menu' });
    const push = (layout) => {
        if (!layout) return;
        withIcons(layout)
            .then((withPictures) => ipcRenderer.send('layout:changed', withPictures))
            // An icon is a nicety; the menu is not.
            .catch(() => ipcRenderer.send('layout:changed', layout));
    };

    // Subscribing is driven by `announce`, not by the reply to `hello`.
    //
    // A preload runs before any of the page's own scripts, so at this point
    // there is nothing to talk to yet — a bare `hello` would time out against a
    // page that was merely still starting, and the menu would never appear. The
    // host announces itself when it mounts, and again whenever the descriptor
    // changes, and an announce means "reset and re-subscribe" (see
    // BRIDGE_API.md), which covers first mount, a reload, and the operator
    // switching the bridge back on in the Page API panel alike.
    //
    // `hello` is still sent, to prompt an announce out of a page that was
    // already up before this ran. Its rejection is not interesting: the
    // announce is the answer, and it may simply arrive later.
    const resubscribe = () => {
        client.subscribe(['layout', 'radiocontrol', 'sdrcontrol', 'tuning', 'session'])
            .then((state) => {
                push(state && state.layout);
                onSession(state && state.session);
                // The reply carries a snapshot of each topic. Seeding the dial
                // from it matters: the topic only emits on a *change*, so
                // without this the receiver's current frequency and mode are
                // unknown until somebody moves them — and a link coming up has
                // nothing to bring the rig into line with.
                if (state && state.tuning) tuning = state.tuning;
                // Re-offered on every announce, because an announce means the
                // page reset — after a reload the registry is empty and a
                // transport that only registered once would have vanished.
                Promise.all(PROVIDERS.map((spec) => client.command(
                    'radio', { action: 'register', provider: descriptorFor(spec) },
                )))
                    .then(() => onRadioControl(state && state.radiocontrol))
                    .catch(() => { /* an older page, without transports */ });
                // Offered on every announce for the same reason: the page's
                // registry is empty after a reload.
                //
                // What is deliberately *not* done here is restarting the
                // server. An announce is not only a reload — it is also the
                // descriptor changing, which happens when the receiver's audio
                // starts, and tearing the socket down for that drops every
                // connected client mid-stream. So the settings are simply
                // re-applied, and `onSdrControl` no-ops when nothing moved. A
                // real reload runs this preload afresh, with nothing to keep.
                client.command('surface', { action: 'register', surface: surfaceFor(client.describe()) })
                    .then(() => {
                        onSdrControl(state && state.sdrcontrol);
                        // The registry the status was reported into is a new
                        // one, so a server that is already running has to say
                        // what it is doing again or the panel shows nothing.
                        ipcRenderer.send('surface:report');
                    })
                    .catch(() => { /* an older page, without surfaces */ });
            })
            .catch(() => { /* the next announce will bring us back */ });
        // On its own: a page refuses the whole of a subscription naming a topic
        // it does not have, and one older than 1.11 does not have this.
        if (pageHas('iqtune')) {
            client.subscribe(['iqvfo'])
                .then((state) => onIQVfo(state && state.iqvfo))
                .catch(() => { /* likewise */ });
        } else iqVfo = null;
    };
    client.on('announce', resubscribe);
    client.on('layout', push);
    client.on('radiocontrol', onRadioControl);
    client.on('sdrcontrol', onSdrControl);
    client.on('tuning', onTuning);
    client.on('iqvfo', onIQVfo);
    client.on('session', onSession);
    client.hello().catch(() => { /* not up yet — its announce will arrive */ });

    startRadio(client);
    startSurface(client);

    // The menu asking for a change. Failures are reported back so the menu can
    // put its tick where the page actually is rather than where it asked to be.
    ipcRenderer.on('layout:panel', (_event, req) => {
        client.command('panel', req.args)
            .then(() => ipcRenderer.send('layout:done', { id: req.id, ok: true }))
            .catch((err) => ipcRenderer.send('layout:done', { id: req.id, ok: false, error: err.message }));
    });
}

// The page's "Browser bridge" switch, put back on if it was saved off.
//
// This window declares `bridgeSwitch: false`, and a page from 2026-12 on reads
// a hidden switch as on whatever is stored (lib/hostPanels.js bridgeOnForHost).
// A page a receiver serves can be older than that: it hides the switch on our
// word yet still honours the stored "off", which would leave TCI and Radio
// Control dead with no switch left to fix them. So the stored value is
// corrected here, before the page's first script reads it.
const BRIDGE_KEY = 'ubersdr.v2.bridge';

function clearBridgeOff() {
    try {
        const saved = JSON.parse(localStorage.getItem(BRIDGE_KEY));
        if (saved && typeof saved === 'object' && saved.enabled === false) {
            localStorage.setItem(BRIDGE_KEY, JSON.stringify({ ...saved, enabled: true }));
        }
    } catch { /* absent or unreadable: the page's default, which is on */ }
}

if (location.pathname.startsWith('/v2')) {
    startLayoutBridge();

    const context = ipcRenderer.sendSync('window:context') || {};

    // What the page is *told* about its host.
    //
    // `upstreamOrigin`: this window's origin is the local proxy, so the share
    // button's `location.origin` is no address of the receiver at all. This is —
    // the one this client dialled, LAN address or public hostname, whichever the
    // operator of this copy actually connects to. See lib/share.js.
    //
    // `autoStart`: the start overlay exists because a browser suspends an
    // AudioContext that was not created from a user gesture. This client runs
    // with that requirement switched off (main.js sets autoplay-policy), so
    // there is nothing for the press to satisfy — and somebody who picked this
    // receiver in the chooser has already said what the button asks. See
    // components/StartOverlay.jsx, which starts itself when it sees this.
    //
    // A host flag rather than a seeded storage key, which is how the password
    // below travels. The password is a value the page would otherwise have
    // prompted for, so seeding where the page already looks is exactly right.
    // This is a statement about the browser the page is running in, and only
    // the host can make it: in an ordinary browser the gesture rule still
    // applies, and a page that could switch this on for itself would start into
    // silence.
    //
    // Read-only, and nothing that can act on the main process — a receiver
    // serves its operator's own pages, and this window is the one place that
    // must not become a way for a page to reach the desktop.
    // See onControllerActive below.
    let padActive = true;
    try { padActive = ipcRenderer.sendSync('pad:is-active') !== false; } catch { /* stays true */ }
    const padListeners = new Set();
    ipcRenderer.on('pad:active', (_event, on) => {
        padActive = !!on;
        for (const fn of padListeners) {
            try { fn(padActive); } catch { /* as above */ }
        }
    });

    try {
        contextBridge.exposeInMainWorld('ubersdrDesktop', {
            upstreamOrigin: context.upstreamOrigin || null,
            autoStart: true,
            // A page-load notice carrying a link may be drawn here.
            //
            // Stated rather than assumed, because the page's rule is that a host
            // allows one only by saying so — see lib/hostPanels.js. The mobile
            // clients say nothing and so show only the link-free ones: one of
            // the things a notice is for is a donate button, and inside an app
            // that is a payment link the stores require to go through their own
            // billing. This client is downloaded rather than published to a
            // store, so the question does not arise.
            noticeLinks: true,
            // No "Browser bridge" switch in SDR Control. This client's own
            // preload is a bridge client: the TCI surface, the Radio Control
            // transports and the Panels menu all register and talk through it,
            // so switching it off broke all of them, and the switch said only
            // that it was for browser extensions. See lib/hostPanels.js, and
            // clearBridgeOff below for a page too old to take this as "on".
            bridgeSwitch: false,
            // Speech-to-text on this computer, for the Speech-to-Text
            // extension's "On this device" — whisper.cpp in a helper process
            // (stt.js), since Chromium's own on-device recogniser cannot be
            // used in Electron. The contract is the page's
            // (extensions/whisper/engines/host.js); sttbridge.js is this end.
            //
            // The other thing here that reaches the main process, and it is
            // narrow in the same way the stats below are: the page hands over
            // audio and gets text back from a program this app ships. Nothing
            // it passes names a file, a URL or a command.
            //
            // Choosing between, downloading and deleting the models pinned in
            // whisper/models.json acts on this computer beyond the window, so
            // those calls are on the object only for this client's own bundled
            // page (`sttModels`), never for a page the receiver served — and
            // the main process checks the same again at every call
            // (sttModelsAllowed in main.js). Without them the page simply
            // offers no choice of model.
            //
            // Declared only where it will work — the helper for this platform
            // and the shipped models are present (window:context says) — and
            // decided now, synchronously: the page looks for `stt` once, as it
            // renders, and a build without the helper should simply have no
            // local mode rather than one that fails at Start. No `translate`
            // beside it: Whisper only translates into English, from the audio,
            // which is not what the page asks a translator for, so the page
            // says itself that lines are shown as spoken.
            ...(context.stt ? { stt: createSttBridge({ ipc: ipcRenderer, win: window, models: !!context.sttModels }) } : {}),
            // Whether a game controller should drive this window. Every
            // visible window gets the pad's input, so the main process picks
            // one — the receiver focused last — and the page's driver ignores
            // the pad everywhere else (static/v2/src/controls/gamepad.js).
            // Called now with the answer and again whenever it changes. Takes
            // a callback and sends nothing, so it is as narrow as the rest.
            onControllerActive(fn) {
                if (typeof fn !== 'function') return;
                padListeners.add(fn);
                try { fn(padActive); } catch { /* the page's own fault */ }
            },
            // The UberSDR Dial's "connect automatically" over Bluetooth.
            // Electron's getDevices() is always empty (bluetooth.js says why),
            // so the page asks here instead: the main process arms this window
            // to take the dial last picked in this app without a picker, then
            // calls the page's window.__ubersdrDialAutoConnect with a user
            // gesture so that it can make the request. Resolves true when that
            // request was made, false when there is no remembered dial or the
            // page had no hook. Takes nothing, so it is as narrow as the rest.
            bluetoothAutoConnect() {
                return ipcRenderer.invoke('bluetooth:auto-connect').then((r) => r === true, () => false);
            },
        });
    } catch { /* nothing here is worth failing the whole preload for */ }

    // What this app is costing the machine, for the stats readout over the
    // waterfall — the contract is static/v2/src/lib/appStats.js, and the mobile
    // clients answer the same one through their own hosts.
    //
    // The one thing here that reaches the main process, and it is worth being
    // exact about why that is acceptable where the rest is not. It takes no
    // argument, so there is nothing for a page to put in it; it returns two
    // numbers about this application's own processes; and it can do nothing but
    // read them. What must not exist in this window is a route from the
    // operator's own pages to the desktop, and a function that answers "37% and
    // 412 MB" is not one.
    //
    // Pull, not push. `read()` hands back the previous second's answer and asks
    // for the next, so a window whose operator never opens the readout never
    // measures anything — and CPU is a rate, which has to be averaged over an
    // interval before it means anything anyway.
    let appStats = null;
    try {
        contextBridge.exposeInMainWorld('ubersdrAppStats', {
            read() {
                ipcRenderer.invoke('app:load')
                    .then((s) => { appStats = s && (s.cpu != null || s.mem != null) ? s : null; })
                    .catch(() => { /* the window is going away */ });
                return appStats;
            },
        });
    } catch { /* as above */ }

    // The saved bypass password, put where the page already looks for one
    // (static/v2/src/radio/session.js reads `ubersdr.v2.password` from session
    // storage) rather than handed over as a value. The same seeding trick the
    // shared settings below use, and for the same reason: this runs before the
    // page's first script, so what the overlay finds on load is what the chooser
    // was told, and nothing has to know it came from here.
    //
    // Session storage, not local, exactly as in a browser: the window is where
    // it lives, the store is where it is kept. A password removed in the chooser
    // is then gone from the next load rather than surviving in the page.
    //
    // Not written through when empty — an operator who typed one into the
    // overlay for this sitting should keep it for the reload.
    if (context.password) {
        try { sessionStorage.setItem('ubersdr.v2.password', context.password); } catch { /* private mode */ }
    }

    const seed = ipcRenderer.sendSync('prefs:seed');
    if (seed && seed.prefs) {
        // Overwrite, don't clear: a key this receiver has and the snapshot
        // lacks is a feature the template receiver never used, not a
        // difference in how the shared ones are set.
        try {
            for (const [key, value] of Object.entries(seed.prefs)) {
                // Filtered on the way in as well as on the way out: a
                // snapshot written by an older build could hold a key this
                // one has since decided is the receiver's own business.
                if (shared(key)) localStorage.setItem(key, value);
            }
        } catch { /* quota — the page still boots on its own settings */ }
    }

    // After the seeding, since the bridge setting is one of the shared keys and
    // an "off" saved in any window arrives with the snapshot; and before
    // `start`, which takes what is here now as its baseline.
    clearBridgeOff();

    // No snapshot yet (nothing has ever been opened): the first window in
    // becomes the template, not the first window somebody happens to change a
    // setting in.
    if (seed) start(!seed.prefs);
}
