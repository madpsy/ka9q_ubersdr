// UberSDR Bridge — Background Script (Event Page, Manifest V2)
//
// Responsibilities:
//   1. Maintain a registry of UberSDR tabs (registered by content_script.js)
//   2. Track which tab the user has selected as the "active" target
//   3. Relay commands from the popup to the selected tab's content script
//   4. Relay state updates from content scripts to the popup (if open)
//   5. Sync frequency/mode with flrig via XML-RPC (one direction, configurable)

'use strict';

// ── Tab Registry ───────────────────────────────────────────────────────────────
// Map<tabId, { sessionId, url, title, lastState }>

const registry = new Map();

// The tabId the user has chosen to control (persisted in storage).
let selectedTabId = null;

// A tab that should become selected as soon as it registers (set when the popup
// navigates to a new public instance).
let pendingSelectTabId = null;

// Map<tabId, profileInstanceState> — state to apply to a tab once it registers
// after being opened by popup:load_profile.
const pendingProfileStates = new Map();

// Last known state of the selected tab (used to populate popup on open).
let lastKnownState = null;

// ── Plugin master switch ───────────────────────────────────────────────────────
// When false the extension ignores ubersdr:register messages and stops flrig
// polling — effectively going dormant without needing to be uninstalled.
let pluginEnabled  = true;

// ── flrig settings ─────────────────────────────────────────────────────────────
let flrigEnabled    = false;
let flrigHost       = '127.0.0.1';
let flrigPort       = 12345;
// One way or the other, never both.
//
// Two-way sync is a feedback loop with a timer holding it apart: every push to
// flrig comes back as a change from flrig, so it needs an echo-suppression
// window, and anything that arrives inside that window — a real move on the
// rig, a VFO switch, a tab change — is indistinguishable from the echo and gets
// dropped. Picking a direction removes the loop instead of policing it.
let flrigDirection  = 'sdr-to-rig';   // 'sdr-to-rig' | 'rig-to-sdr'
let flrigConnected  = false;

// PTT mute: when true, the selected SDR tab is muted while the rig is transmitting.
// Default ON — most users want the SDR muted during TX.
let pttMuteEnabled = true;
let _lastPtt       = false;   // last known PTT state (false = RX, true = TX)

// Active VFO in flrig ('A' or 'B'). Kept in sync with flrig via rig.get_AB polls.
let flrigActiveVfo = 'A';

// Echo prevention — two independent pairs so the two directions don't interfere.
// _lastFlrigFreq/Mode: last values READ from flrig; only push to SDR when changed.
// _lastSdrFreq/Mode:   last values SENT to flrig from SDR; skip if unchanged.
let _lastFlrigFreq = null;
let _lastFlrigMode = null;
let _lastSdrFreq   = null;
let _lastSdrMode   = null;

// Cooldown: after pushing SDR→rig, suppress rig→SDR for a short window to
// prevent the round-trip echo (SDR tunes → flrig updates → poll reads back → SDR tunes again).
// How long after a VFO or tab switch nothing is written in either direction.
//
// Long enough for the newly selected tab to announce its state — which it does
// as soon as it becomes active — and no longer. Two seconds was chosen when
// this was an echo-suppression window for two-way sync; as a settle window it
// is just latency you feel after every switch.
const FLRIG_SWITCH_SETTLE_MS = 400;
let _flrigSwitchedAt = 0;   // when flrig or the selected tab last changed VFO

// Debounce for SDR→rig pushes: accumulate rapid freq/mode changes (e.g. page
// load burst, user dragging) and only push to flrig once things settle.
// Shortest gap between two writes to flrig. The first change goes out
// immediately; this only collapses a burst behind it.
const SDR_TO_RIG_MIN_GAP_MS = 40;
let _sdrToRigTimer = null;
let _sdrToRigBusy = false;
let _lastSdrToRigAt = 0;
let _pendingSdrFreq = null;
let _pendingSdrMode = null;

// ── Restore persisted settings on startup ─────────────────────────────────────

browser.storage.local.get([
    'selectedTabId', 'flrigEnabled', 'flrigHost', 'flrigPort', 'flrigDirection',
    'pluginEnabled', 'pttMuteEnabled',
]).then((stored) => {
    if (stored.selectedTabId   !== undefined) selectedTabId   = stored.selectedTabId;
    if (stored.flrigEnabled    !== undefined) flrigEnabled    = stored.flrigEnabled;
    if (stored.flrigHost       !== undefined) flrigHost       = stored.flrigHost;
    if (stored.flrigPort       !== undefined) flrigPort       = stored.flrigPort;
    // 'both' was an option until it was removed; anyone who had it selected is
    // moved to the direction that does what they most likely wanted.
    if (stored.flrigDirection !== undefined) {
        flrigDirection = stored.flrigDirection === 'both' ? 'sdr-to-rig' : stored.flrigDirection;
    }
    if (stored.pluginEnabled   !== undefined) pluginEnabled   = stored.pluginEnabled;
    if (stored.pttMuteEnabled  !== undefined) pttMuteEnabled = stored.pttMuteEnabled;
});

// ── Profiles ───────────────────────────────────────────────────────────────────
// Profiles are stored as an object keyed by profile name in storage.local under
// the key 'profiles'.  Each profile value is:
//   {
//     name:      string,
//     savedAt:   ISO timestamp,
//     instances: [{ url, vfo, freq, mode, bwLow, bwHigh }],
//   }
//
// The popup sends:
//   popup:save_profile   { name }          — snapshot current registry + state
//   popup:load_profile   { name }          — apply stored instance list
//   popup:delete_profile { name }          — remove a profile
//   popup:get_profiles                     — returns { profiles: { [name]: profile } }

async function getProfiles() {
    const stored = await browser.storage.local.get('profiles');
    return stored.profiles || {};
}

async function saveProfiles(profiles) {
    await browser.storage.local.set({ profiles });
}

// ── Tab lifecycle ──────────────────────────────────────────────────────────────

// When the user switches to a browser tab that is a registered UberSDR instance,
// auto-select it in the extension (same effect as clicking it in the popup).
browser.tabs.onActivated.addListener(({ tabId }) => {
    if (!registry.has(tabId)) return;          // Not an UberSDR tab — ignore
    if (tabId === selectedTabId) return;        // Already selected — nothing to do

    selectedTabId = tabId;
    browser.storage.local.set({ selectedTabId: tabId });
    lastKnownState = registry.get(tabId).lastState;

    // Switch flrig to the VFO assigned to this tab.
    const tabVfo = registry.get(tabId).vfo || null;
    if (tabVfo && flrigEnabled && flrigConnected) {
        flrigSetAB(tabVfo).catch(() => {});
    }

    // Mute all other UberSDR tabs; unmute the newly active one.
    duckAllExcept(tabId);

    // Reset echo-prevention for the new tab context.
    // Clear _lastSdrFreq/Mode so they get re-seeded from flrig's actual current
    // frequency on the next rig→SDR push, preventing the SDR echo from writing
    // the wrong frequency back to flrig.
    _lastFlrigFreq = null;
    _lastFlrigMode = null;
    _lastSdrFreq = null;
    _lastSdrMode = null;
    // Activate the SDR→rig cooldown and cancel any pending debounce so stale
    // SDR state from the previous tab can't overwrite flrig after the switch.
    _flrigSwitchedAt = Date.now();
    if (_sdrToRigTimer) {
        clearTimeout(_sdrToRigTimer);
        _sdrToRigTimer = null;
    }

    broadcastRegistry();
    if (lastKnownState) {
        broadcastToPopup({ type: 'state:update', state: lastKnownState });
    }
    // Request a fresh snapshot from the newly active tab.
    browser.tabs.sendMessage(tabId, { type: 'cmd:get_state' }).catch(() => {});
});

browser.tabs.onRemoved.addListener((tabId) => {
    if (registry.has(tabId)) {
        registry.delete(tabId);
        if (selectedTabId === tabId) {
            selectedTabId = null;
            browser.storage.local.set({ selectedTabId: null });
        }
        if (registry.size === 0) lastKnownState = null;
        broadcastRegistry();
    }
});

// If a tab navigates away from UberSDR the content script will send a deregister
// message, but also clean up here just in case.
browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status === 'loading' && registry.has(tabId)) {
        registry.delete(tabId);
        if (selectedTabId === tabId) {
            selectedTabId = null;
            browser.storage.local.set({ selectedTabId: null });
        }
        if (registry.size === 0) lastKnownState = null;
        broadcastRegistry();
    }
});

// ── Message handler ────────────────────────────────────────────────────────────

browser.runtime.onMessage.addListener((msg, sender) => {
    if (!msg || !msg.type) return;

    switch (msg.type) {

        // ── Content script: this tab is an UberSDR instance ───────────────────
        case 'ubersdr:register': {
            const tabId = sender.tab ? sender.tab.id : null;
            if (!tabId) break;
            if (!pluginEnabled) break;   // Plugin disabled — ignore registration

            // Assign VFO: first tab gets A, second gets B, any further tabs get null
            // (unassigned — both VFOs already in use; user can reassign via dropdown).
            // If the tab is already registered (re-register), keep its existing VFO.
            const existingEntry = registry.has(tabId) ? registry.get(tabId) : null;
            const existingVfo   = existingEntry ? existingEntry.vfo : undefined; // undefined = not yet registered
            let assignedVfo;
            if (existingEntry) {
                // Re-registration: preserve whatever VFO was already assigned (including null).
                assignedVfo = existingVfo;
            } else {
                const usedVfos = new Set(
                    Array.from(registry.values()).map(e => e.vfo).filter(v => v != null)
                );
                assignedVfo = (!usedVfos.has('A')) ? 'A'
                            : (!usedVfos.has('B')) ? 'B'
                            : null; // Both VFOs taken — leave unassigned
            }

            registry.set(tabId, {
                tabId:        tabId,
                sessionId:    msg.sessionId,
                // The instance's public UUID and its operator's details, from
                // the page's announce. `receiver.id` is stable across sessions
                // and reloads, unlike sessionId, so it is what a saved profile
                // should recognise a receiver by.
                receiver:     msg.receiver || null,
                url:          msg.url,
                // The receiver's name, not the document title: v2 rewrites the
                // title on every turn of the dial, so a title-derived label
                // flickered and told you nothing the state row does not.
                title:        msg.title || sender.tab.title || msg.url,
                lastState:    null,
                vfo:          assignedVfo,
                audioStarted: !!msg.audioStarted,
            });

            // Auto-select if this tab was flagged as pending, or if there is no
            // currently selected tab.
            if (tabId === pendingSelectTabId || selectedTabId === null || !registry.has(selectedTabId)) {
                selectedTabId = tabId;
                pendingSelectTabId = null;
                browser.storage.local.set({ selectedTabId: tabId });
            }

            broadcastRegistry();

            // Ask the newly registered tab for a full state snapshot.
            browser.tabs.sendMessage(tabId, { type: 'cmd:get_state' }).catch(() => {});

            // Apply any pending profile state for this tab (opened by load_profile).
            if (pendingProfileStates.has(tabId)) {
                const inst = pendingProfileStates.get(tabId);
                pendingProfileStates.delete(tabId);
                // Apply VFO assignment.
                if (inst.vfo !== undefined && registry.has(tabId)) {
                    if (inst.vfo !== null) {
                        for (const [otherTabId, entry] of registry) {
                            if (otherTabId !== tabId && entry.vfo === inst.vfo) entry.vfo = null;
                        }
                    }
                    registry.get(tabId).vfo = inst.vfo;
                    broadcastRegistry();
                }
                // One tune carrying all three, sent immediately.
                //
                // The old code sent three separate commands behind a 1.5 second
                // timer, because v1's radioAPI took an unknowable amount of time
                // to finish assembling itself after the content script found it.
                // A registration now happens *because* the page announced
                // itself, so there is nothing left to wait for — and sending the
                // three together stops the receiver passing through
                // intermediate mode/passband pairs on the way to the profile.
                browser.tabs.sendMessage(tabId, {
                    type: 'cmd:tune',
                    freq: inst.freq,
                    mode: inst.mode,
                    low:  inst.bwLow,
                    high: inst.bwHigh,
                }).catch(() => {});
            }
            break;
        }

        // ── Content script: the Radio Control panel's settings ────────────────
        case 'ubersdr:radiocontrol': {
            // Derived here, as every other case does: `sender` is what says
            // which tab spoke, and only the selected one drives the link.
            const tabId = sender.tab ? sender.tab.id : null;
            if (!tabId) break;
            applyRadioControl(tabId, msg.rc);
            break;
        }

        // ── Content script: tab is navigating away ────────────────────────────
        case 'ubersdr:deregister': {
            const tabId = sender.tab ? sender.tab.id : null;
            if (!tabId) break;
            registry.delete(tabId);
            if (selectedTabId === tabId) {
                selectedTabId = null;
                browser.storage.local.set({ selectedTabId: null });
            }
            // Clear stale state when the registry is now empty so the popup
            // doesn't show old values the next time it is opened.
            if (registry.size === 0) {
                lastKnownState = null;
            }
            broadcastRegistry();
            break;
        }

        // ── Content script: the receiver started or stopped playing ──────────
        // v1 could only ever report the start, because it read a CSS class on
        // an overlay that is removed once. The page now says which, so a
        // receiver switched off stops being treated as live for flrig sync.
        case 'ubersdr:audio_started': {
            const tabId = sender.tab ? sender.tab.id : null;
            if (!tabId || !registry.has(tabId)) break;
            registry.get(tabId).audioStarted = msg.running !== false;
            broadcastRegistry();
            break;
        }

        // ── Content script: partial state update (freq/mode/bw changed) ───────
        case 'ubersdr:state': {
            const tabId = sender.tab ? sender.tab.id : null;
            if (!tabId || !registry.has(tabId)) break;

            const entry = registry.get(tabId);
            entry.lastState = { ...(entry.lastState || {}), ...msg.state };

            if (tabId === selectedTabId) {
                lastKnownState = entry.lastState;
                broadcastToPopup({ type: 'state:update', state: entry.lastState });

                // SDR → rig: only push if the receiver is actually playing and
                // the direction allows it.
                // Nothing is written for a moment after a VFO or tab switch: the
                // newly selected tab announces its state the instant it becomes
                // active, and flrig is now on the other VFO and should keep its
                // own frequency rather than be given that one.
                const inVfoCooldown = (Date.now() - _flrigSwitchedAt) < FLRIG_SWITCH_SETTLE_MS;
                // Only sync if this tab has a VFO assigned (null = unassigned / '—').
                const tabVfoForSync = entry.vfo || null;
                if (flrigEnabled && flrigConnected && entry.audioStarted && tabVfoForSync &&
                    flrigDirection === 'sdr-to-rig') {
                    if (!inVfoCooldown) pushSdrStateToFlrig(msg.state);
                }
            }
            break;
        }

        // ── Content script: full state snapshot (response to cmd:get_state) ───
        case 'ubersdr:state_snapshot': {
            const tabId = sender.tab ? sender.tab.id : null;
            if (!tabId || !registry.has(tabId)) break;

            const entry = registry.get(tabId);
            entry.lastState = msg.state;

            if (tabId === selectedTabId) {
                lastKnownState = msg.state;
                broadcastToPopup({ type: 'state:snapshot', state: msg.state });
            }
            break;
        }

        // ── Popup: request current registry + state ───────────────────────────
        case 'popup:get_registry': {
            return Promise.resolve({
                tabs:            registrySnapshot(),
                selectedTabId:   selectedTabId,
                lastState:       lastKnownState,
                flrigEnabled:    flrigEnabled,
                flrigHost:       flrigHost,
                flrigPort:       flrigPort,
                flrigDirection:  flrigDirection,
                flrigConnected:  flrigConnected,
                pluginEnabled:   pluginEnabled,
                pttMuteEnabled:  pttMuteEnabled,
                pttActive:       _lastPtt,
            });
        }

        // ── Popup: user selected a different tab ──────────────────────────────
        case 'popup:select_tab': {
            const newTabId = msg.tabId;
            if (registry.has(newTabId)) {
                selectedTabId = newTabId;
                browser.storage.local.set({ selectedTabId: newTabId });
                lastKnownState = registry.get(newTabId).lastState;

                // Switch flrig to the VFO assigned to this tab (if flrig connected
                // and this tab has a VFO assigned).
                // Always call flrigSetAB regardless of our cached flrigActiveVfo —
                // the radio may have been changed manually since the last poll.
                const tabVfo = registry.get(newTabId).vfo || null;
                if (tabVfo && flrigEnabled && flrigConnected) {
                    flrigSetAB(tabVfo).catch(() => {});
                }

                // Mute all other tabs; unmute the newly selected one.
                duckAllExcept(newTabId);

                // Bring the selected browser tab to the foreground.
                browser.tabs.update(newTabId, { active: true }).catch(() => {});

                // Reset echo-prevention for the new tab context.
                // Clear _lastSdrFreq/Mode so they get re-seeded from flrig's
                // actual current frequency on the next rig→SDR push, preventing
                // the SDR echo from writing the wrong frequency back to flrig.
                _lastFlrigFreq = null;
                _lastFlrigMode = null;
                _lastSdrFreq = null;
                _lastSdrMode = null;
                // Activate the SDR→rig cooldown and cancel any pending debounce
                // so stale SDR state from the previous tab can't overwrite flrig.
                _flrigSwitchedAt = Date.now();
                if (_sdrToRigTimer) {
                    clearTimeout(_sdrToRigTimer);
                    _sdrToRigTimer = null;
                }

                broadcastRegistry();
                // Push the cached state for the newly selected tab immediately.
                if (lastKnownState) {
                    broadcastToPopup({ type: 'state:update', state: lastKnownState });
                }
                // Also request a fresh snapshot from the tab.
                browser.tabs.sendMessage(newTabId, { type: 'cmd:get_state' }).catch(() => {});
            }
            break;
        }

        // ── Popup: flag a tab to become selected once it registers ────────────
        case 'popup:pending_select': {
            if (msg.tabId) pendingSelectTabId = msg.tabId;
            break;
        }

        // ── Popup / bridge: send a command to the selected tab ────────────────
        case 'popup:command': {
            forwardCommandToTab(msg.command);
            break;
        }

        // ── Popup: set VFO assignment for a tab ───────────────────────────────
        case 'popup:set_tab_vfo': {
            const { tabId, vfo } = msg;
            // vfo may be 'A', 'B', or null (unassign).
            if (tabId && registry.has(tabId) && (vfo === 'A' || vfo === 'B' || vfo === null)) {
                // If assigning a real VFO, unassign it from any other tab that currently
                // holds it — each VFO may only be assigned to one tab at a time.
                if (vfo !== null) {
                    for (const [otherTabId, entry] of registry) {
                        if (otherTabId !== tabId && entry.vfo === vfo) {
                            entry.vfo = null;
                        }
                    }
                }
                registry.get(tabId).vfo = vfo;
                broadcastRegistry();
                // If this is the selected tab and a real VFO was assigned, switch flrig.
                if (vfo && tabId === selectedTabId && flrigEnabled && flrigConnected) {
                    flrigSetAB(vfo);
                }
            }
            break;
        }

        // ── Popup: update flrig settings ──────────────────────────────────────
        case 'popup:set_flrig': {
            flrigEnabled   = !!msg.enabled;
            if (msg.host      !== undefined) flrigHost      = msg.host;
            if (msg.port      !== undefined) flrigPort      = msg.port;
            if (msg.direction === 'sdr-to-rig' || msg.direction === 'rig-to-sdr') {
                flrigDirection = msg.direction;
            }
            browser.storage.local.set({ flrigEnabled, flrigHost, flrigPort, flrigDirection });

            if (!flrigEnabled) {
                flrigConnected = false;
                broadcastToPopup({ type: 'flrig:status', connected: false, message: 'Disabled' });
            }
            // The panel is the other view of these settings; it follows.
            pushRadioConfig();
            break;
        }

        // ── Popup: enable / disable PTT-mute feature ──────────────────────────
        case 'popup:set_ptt_mute_enabled': {
            pttMuteEnabled = !!msg.enabled;
            browser.storage.local.set({ pttMuteEnabled });

            // If disabling PTT-mute while the rig is transmitting, unmute the SDR.
            if (!pttMuteEnabled && _lastPtt) {
                if (selectedTabId && registry.has(selectedTabId)) {
                    browser.tabs.sendMessage(selectedTabId, {
                        type: 'cmd:set_duck', ducked: false,
                    }).catch(() => {});
                }
            }
            break;
        }

        // ── Popup: enable / disable the entire plugin ─────────────────────────
        case 'popup:set_plugin_enabled': {
            pluginEnabled = !!msg.enabled;
            browser.storage.local.set({ pluginEnabled });

            if (!pluginEnabled) {
                // Clear the registry — stop tracking all tabs.
                registry.clear();
                selectedTabId = null;
                lastKnownState = null;
                browser.storage.local.set({ selectedTabId: null });

                // Stop flrig polling.
                stopFlrigPoll();
                flrigConnected = false;
                _lastPtt = false;
                broadcastToPopup({ type: 'flrig:status', connected: false, message: 'Plugin disabled' });
                broadcastToPopup({ type: 'ptt:status', active: false });
            } else {
                // Re-enable: restart flrig polling if configured.
                if (flrigEnabled) startFlrigPoll();

                // Ask every open tab to re-register so already-open UberSDR
                // instances are rediscovered without needing a page reload.
                // Non-UberSDR tabs will receive the message and ignore it
                // (their content scripts guard on initialised === true).
                browser.tabs.query({}).then((tabs) => {
                    for (const tab of tabs) {
                        browser.tabs.sendMessage(tab.id, { type: 'cmd:reregister' }).catch(() => {});
                    }
                });
            }

            // Broadcast empty registry so popup reflects the cleared state.
            broadcastRegistry();
            break;
        }

        // ── Popup: get all saved profiles ─────────────────────────────────────
        case 'popup:get_profiles': {
            return getProfiles().then(profiles => ({ profiles }));
        }

        // ── Popup: save current registry state as a named profile ─────────────
        case 'popup:save_profile': {
            const profileName = (msg.name || '').trim();
            if (!profileName) break;
            return getProfiles().then(async (profiles) => {
                // Snapshot every registered tab's URL, VFO assignment, and last
                // known radio state (freq, mode, bwLow, bwHigh).
                const instances = Array.from(registry.values()).map(e => ({
                    url:   e.url,
                    vfo:   e.vfo || null,
                    freq:  e.lastState ? e.lastState.freq  : null,
                    mode:  e.lastState ? e.lastState.mode  : null,
                    bwLow: e.lastState ? e.lastState.bwLow : null,
                    bwHigh:e.lastState ? e.lastState.bwHigh: null,
                }));
                profiles[profileName] = {
                    name:      profileName,
                    savedAt:   new Date().toISOString(),
                    instances,
                };
                await saveProfiles(profiles);
                return { ok: true, profiles };
            });
        }

        // ── Popup: delete a named profile ─────────────────────────────────────
        case 'popup:delete_profile': {
            const profileName = (msg.name || '').trim();
            if (!profileName) break;
            return getProfiles().then(async (profiles) => {
                delete profiles[profileName];
                await saveProfiles(profiles);
                return { ok: true, profiles };
            });
        }

        // ── Popup: load a named profile ───────────────────────────────────────
        // For each instance in the profile:
        //   • If a tab with that URL is already open, apply freq/mode/bw to it.
        //   • Otherwise open a new tab and queue the state to apply once it registers.
        case 'popup:load_profile': {
            const profileName = (msg.name || '').trim();
            if (!profileName) break;
            return getProfiles().then(async (profiles) => {
                const profile = profiles[profileName];
                if (!profile) return { ok: false, error: 'Profile not found' };

                for (const inst of profile.instances) {
                    // Find an already-open tab with this URL (exact match).
                    const existingEntry = Array.from(registry.values()).find(e => e.url === inst.url);

                    if (existingEntry) {
                        const tabId = existingEntry.tabId;
                        // Apply VFO assignment.
                        if (inst.vfo !== undefined) {
                            if (inst.vfo !== null) {
                                // Unassign the VFO from any other tab first.
                                for (const [otherTabId, entry] of registry) {
                                    if (otherTabId !== tabId && entry.vfo === inst.vfo) {
                                        entry.vfo = null;
                                    }
                                }
                            }
                            existingEntry.vfo = inst.vfo;
                        }
                        // Apply freq/mode/bw.
                        if (inst.freq  != null) browser.tabs.sendMessage(tabId, { type: 'cmd:set_freq',      freq: inst.freq }).catch(() => {});
                        if (inst.mode  != null) browser.tabs.sendMessage(tabId, { type: 'cmd:set_mode',      mode: inst.mode }).catch(() => {});
                        if (inst.bwLow != null && inst.bwHigh != null) {
                            browser.tabs.sendMessage(tabId, { type: 'cmd:set_bandwidth', low: inst.bwLow, high: inst.bwHigh }).catch(() => {});
                        }
                    } else {
                        // Open a new tab; store the desired state so it can be
                        // applied once the content script registers.
                        const tab = await browser.tabs.create({ url: inst.url, active: false }).catch(() => null);
                        if (tab) {
                            pendingProfileStates.set(tab.id, inst);
                        }
                    }
                }

                broadcastRegistry();
                return { ok: true };
            });
        }

        default:
            break;
    }
});

// ── Helpers ────────────────────────────────────────────────────────────────────

function registrySnapshot() {
    return Array.from(registry.values()).map(e => ({
        tabId:        e.tabId,
        sessionId:    e.sessionId,
        receiver:     e.receiver || null,
        url:          e.url,
        title:        e.title,
        selected:     e.tabId === selectedTabId,
        lastState:    e.lastState,
        vfo:          e.vfo || null,   // null = unassigned (both VFOs in use)
        audioStarted: !!e.audioStarted,
    }));
}

// Forward a command object to the currently selected UberSDR tab.
function forwardCommandToTab(command) {
    if (!selectedTabId || !registry.has(selectedTabId)) {
        console.warn('[UberSDR Bridge] No selected tab to forward command to');
        return;
    }
    browser.tabs.sendMessage(selectedTabId, command).catch((err) => {
        console.warn('[UberSDR Bridge] Failed to send command to tab:', err);
    });
}

// Mute every registered tab except activeTabId (which gets unmuted).
// Only acts when there are 2+ tabs — single-tab setups are left alone.
// Uses browser tab-level mute (instant, OS mixer) for fastest response.
// Through the page rather than the browser mixer.
//
// Tab mute was chosen for "instant response" against v1, whose mute flushed the
// audio queue; v2's is a 15 ms gain ramp, so there was nothing left to win. And
// a tab mute is invisible to the page — the receiver went on showing itself
// unmuted with nothing coming out of it.
//
// Ducking rather than muting: this is the extension deciding you are not
// listening to that tab, not the operator muting it, and it must not overwrite
// the mute they chose (which their browser remembers).
function duckAllExcept(activeTabId) {
    if (registry.size < 2) return;
    for (const [tabId] of registry) {
        browser.tabs.sendMessage(tabId, {
            type: 'cmd:set_duck', ducked: tabId !== activeTabId,
        }).catch(() => {});
    }
}

// Send a message to the popup if it is currently open.
function broadcastToPopup(msg) {
    browser.runtime.sendMessage(msg).catch(() => {
        // Popup is not open — ignore.
    });
}

// Broadcast a registry update that always includes the current selectedTabId.
function broadcastRegistry() {
    broadcastToPopup({ type: 'registry:updated', tabs: registrySnapshot(), selectedTabId });
    syncRadioOffers();
}

// Which tab is offered the FLRig transport, kept in step with which tab is
// selected. Driven from here because every path that changes the selection —
// the popup, a browser tab becoming active, flrig switching VFO, a tab closing
// — ends in a broadcastRegistry(), and hooking each of them separately is how
// one gets missed.
let _radioOfferedTo = null;
function syncRadioOffers() {
    if (_radioOfferedTo === selectedTabId) return;
    const previous = _radioOfferedTo;
    _radioOfferedTo = selectedTabId;
    // Withdrawn first: for a moment otherwise two panels both offer a link
    // only one of them can have.
    if (previous != null && registry.has(previous)) offerRadioTo(previous, false);
    if (selectedTabId != null && registry.has(selectedTabId)) offerRadioTo(selectedTabId, true);
}

// ── flrig XML-RPC ──────────────────────────────────────────────────────────────
// flrig exposes an XML-RPC server (default port 12345).
// We communicate via fetch() POST to http://host:port/RPC2.

function xmlrpcCall(method, params) {
    const paramXml = params.map(p => {
        // Allow explicit type hints: { __type: 'double'|'int'|'string', value: v }
        if (p !== null && typeof p === 'object' && p.__type) {
            if (p.__type === 'double') return `<param><value><double>${p.value}</double></value></param>`;
            if (p.__type === 'int')    return `<param><value><int>${p.value}</int></value></param>`;
            return `<param><value><string>${p.value}</string></value></param>`;
        }
        if (typeof p === 'number') {
            return Number.isInteger(p)
                ? `<param><value><int>${p}</int></value></param>`
                : `<param><value><double>${p}</double></value></param>`;
        }
        return `<param><value><string>${p}</string></value></param>`;
    }).join('');

    const body = `<?xml version="1.0"?><methodCall><methodName>${method}</methodName><params>${paramXml}</params></methodCall>`;

    return fetch(`http://${flrigHost}:${flrigPort}/RPC2`, {
        method:  'POST',
        headers: { 'Content-Type': 'text/xml' },
        body:    body,
    }).then(res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
    }).then(xml => {
        return parseXmlrpcResponse(xml);
    });
}

function parseXmlrpcResponse(xml) {
    // Extract the value from a simple XML-RPC response.
    // Handles <string>, <double>, <int>, <i4>, <boolean>, <array>,
    // and bare <value>text</value> (no type tag — flrig sometimes omits it).
    const faultMatch = xml.match(/<fault>/);
    if (faultMatch) {
        const msgMatch = xml.match(/<name>faultString<\/name>\s*<value><string>([^<]*)<\/string>/);
        throw new Error(msgMatch ? msgMatch[1] : 'XML-RPC fault');
    }

    // Array response (e.g. get_bw returns [bw2, bw1])
    if (xml.includes('<array>')) {
        const values = [];
        const re = /<value>(?:<(?:string|double|int|i4)>)?([^<]*)(?:<\/(?:string|double|int|i4)>)?<\/value>/g;
        let m;
        while ((m = re.exec(xml)) !== null) {
            values.push(m[1]);
        }
        return values;
    }

    const dblMatch  = xml.match(/<value><double>([^<]*)<\/double><\/value>/);
    if (dblMatch)  return parseFloat(dblMatch[1]);
    const intMatch  = xml.match(/<value><(?:int|i4)>([^<]*)<\/(?:int|i4)><\/value>/);
    if (intMatch)  return parseInt(intMatch[1], 10);
    const boolMatch = xml.match(/<value><boolean>([^<]*)<\/boolean><\/value>/);
    if (boolMatch) return boolMatch[1] === '1';
    const strMatch  = xml.match(/<value><string>([^<]*)<\/string><\/value>/);
    if (strMatch)  return strMatch[1];
    // Bare value with no type tag — treat as string (flrig sometimes does this)
    const bareMatch = xml.match(/<value>([^<]+)<\/value>/);
    if (bareMatch) return bareMatch[1];
    return null;
}

// Mode mapping between flrig (uppercase) and UberSDR (lowercase)
const FLRIG_TO_SDR = {
    'USB': 'usb', 'LSB': 'lsb',
    'CW':  'cwu', 'CWR': 'cwl', 'CWL': 'cwl',
    'AM':  'am',  'SAM': 'sam',
    'FM':  'fm',  'NFM': 'nfm', 'WFM': 'fm',
    'RTTY': 'usb', 'PSK31': 'usb', 'FT8': 'usb',
    // The DATA modes (Icom's -D, numbered on rigs with several), read as the
    // mode they are a variant of. Never written: see isDataVariant.
    'USB-D': 'usb', 'USB-D1': 'usb', 'USB-D2': 'usb', 'USB-D3': 'usb',
    'LSB-D': 'lsb', 'LSB-D1': 'lsb', 'LSB-D2': 'lsb', 'LSB-D3': 'lsb',
    'AM-D':  'am',  'AM-D1':  'am',  'AM-D2':  'am',  'AM-D3':  'am',
    'FM-D':  'fm',  'FM-D1':  'fm',  'FM-D2':  'fm',  'FM-D3':  'fm',
};
const SDR_TO_FLRIG = {
    'usb': 'USB', 'lsb': 'LSB',
    'cwu': 'CW',  'cwl': 'CWR',
    'am':  'AM',  'sam': 'SAM',
    'fm':  'FM',  'nfm': 'NFM',
};

// Whether the rig's mode is the DATA version of `flrigMode` — USB-D1 for USB.
// Writing USB to a rig in USB-D1 changes nothing the receiver hears and takes
// the rig off its data input.
function isDataVariant(rigMode, flrigMode) {
    return String(rigMode).startsWith(flrigMode + '-D');
}

async function flrigGetFreq() {
    const val = await xmlrpcCall('rig.get_vfo', []);
    return Math.round(parseFloat(val));
}

async function flrigSetFreq(hz) {
    // flrig expects frequency as a <double>, not <int>.
    // Use explicit type hint so xmlrpcCall always serialises as <double>.
    await xmlrpcCall('rig.set_vfo', [{ __type: 'double', value: parseFloat(hz) }]);
}

async function flrigGetMode() {
    return await xmlrpcCall('rig.get_mode', []);
}

async function flrigSetMode(flrigMode) {
    await xmlrpcCall('rig.set_mode', [flrigMode]);
}

async function flrigGetPtt() {
    const val = await xmlrpcCall('rig.get_ptt', []);
    return !!val;
}

async function flrigGetAB() {
    // Returns 'A' or 'B' — the currently active VFO in flrig.
    const val = await xmlrpcCall('rig.get_AB', []);
    return (val === 'B') ? 'B' : 'A';
}

async function flrigSetAB(vfo) {
    const v = (vfo === 'B') ? 'B' : 'A';
    await xmlrpcCall('rig.set_AB', [v]);
    flrigActiveVfo = v;
}

// Push SDR state changes → flrig (sdr-to-rig direction).
//
// Leading edge: the first change goes out immediately, and further changes
// inside the coalescing window are collapsed into one trailing write. A
// trailing-only debounce meant every tune waited for the dial to be still
// before the rig moved, which is a lag you feel on a single click; collapsing
// is only needed for a drag or a page-load burst, and this still does that.
//
// `_sdrToRigBusy` matters as much as the window: XML-RPC writes must not
// interleave, or a set_vfo and a set_mode can reach the rig in the wrong order.
function pushSdrStateToFlrig(state) {
    // Short-circuit: only act if freq or mode is present in this update.
    if (state.freq === undefined && state.mode === undefined) return;

    // Accumulate the latest values into pending slots.
    if (state.freq !== undefined) _pendingSdrFreq = state.freq;
    if (state.mode !== undefined) _pendingSdrMode = state.mode;

    const since = Date.now() - _lastSdrToRigAt;
    if (!_sdrToRigBusy && since >= SDR_TO_RIG_MIN_GAP_MS) {
        flushSdrToFlrig();
        return;
    }
    // One trailing flush is enough — it will pick up whatever the pending slots
    // hold by the time it runs, which is the latest value either way.
    if (_sdrToRigTimer) return;
    _sdrToRigTimer = setTimeout(flushSdrToFlrig, Math.max(0, SDR_TO_RIG_MIN_GAP_MS - since));
}

async function flushSdrToFlrig() {
    if (_sdrToRigTimer) {
        clearTimeout(_sdrToRigTimer);
        _sdrToRigTimer = null;
    }
    if (_sdrToRigBusy) return;
    _sdrToRigBusy = true;
    _lastSdrToRigAt = Date.now();

    const freq = _pendingSdrFreq;
    const mode = _pendingSdrMode;
    try {
        // Ensure flrig is on the correct VFO for the selected tab before writing.
        // Skip if the tab has no VFO assigned (null = unassigned). Uses the
        // cached flrigActiveVfo rather than asking: the poll refreshes it every
        // cycle, so a stale cache risks one wrong write at most.
        if (selectedTabId && registry.has(selectedTabId)) {
            const tabVfo = registry.get(selectedTabId).vfo || null;
            if (tabVfo && tabVfo !== flrigActiveVfo) {
                console.log('[UberSDR Bridge] switching flrig to VFO', tabVfo);
                await flrigSetAB(tabVfo);
                // Settle window starts now, so the poll does not push the new
                // VFO's existing frequency back before the correct value lands.
                _flrigSwitchedAt = Date.now();
                // Seed the last-seen values with the new VFO's, so the poll does
                // not read them as a change and tune the page to them.
                try {
                    const newVfoFreq = await flrigGetFreq();
                    const newVfoMode = await flrigGetMode();
                    _lastFlrigFreq = Math.round(newVfoFreq);
                    _lastFlrigMode = newVfoMode;
                } catch (_) {
                    _lastFlrigFreq = null;
                    _lastFlrigMode = null;
                    console.warn('[UberSDR Bridge] could not read the new VFO from flrig');
                }
            }
        }
        if (freq !== null && freq !== undefined) {
            // Only write what the rig is not already on (1 Hz resolution).
            if (_lastSdrFreq === null || freq !== _lastSdrFreq) {
                _lastSdrFreq = freq;
                await flrigSetFreq(freq);
            }
        }
        if (mode !== null && mode !== undefined) {
            const flrigMode = SDR_TO_FLRIG[mode.toLowerCase()];
            if (flrigMode && flrigMode !== _lastSdrMode) {
                _lastSdrMode = flrigMode;
                // Asked rather than remembered: the poll's last reading can be
                // from before a write of ours. A rig that will not say is
                // written to, as it always was.
                const rigMode = await flrigGetMode().catch(() => null);
                if (!isDataVariant(rigMode, flrigMode)) await flrigSetMode(flrigMode);
            }
        }
    } catch (err) {
        console.warn('[UberSDR Bridge] flrig write failed:', err);
        // flrig not reachable — the reconnect loop will pick it up.
    } finally {
        _sdrToRigBusy = false;
        _lastSdrToRigAt = Date.now();
        // Anything that arrived while the write was in flight goes now.
        if (_pendingSdrFreq !== freq || _pendingSdrMode !== mode) {
            _sdrToRigTimer = setTimeout(flushSdrToFlrig, SDR_TO_RIG_MIN_GAP_MS);
        }
    }
}

// Poll flrig — always runs when connected (for display + optional rig-to-sdr push)
// ── the Radio Control panel's FLRig transport ─────────────────────────────────
//
// The panel offers flrig beside Serial because this extension can reach it and
// a page cannot. What the operator types there is the setting — there is one
// flrig and one selected tab, so the alternative was two places to set a host
// and a rule about which wins. The popup keeps showing the same values because
// they are the same values: the panel writes through to storage below.

/** Offer or withdraw the transport in a tab. */
function offerRadioTo(tabId, offer) {
    if (tabId == null) return;
    browser.tabs.sendMessage(tabId, { type: 'cmd:radio_offer', offer: !!offer }).catch(() => {});
}

/**
 * Our settings, for the panel in the selected tab.
 *
 * Sent when they changed *here* — the popup — so the panel follows. Never in
 * response to the panel changing them, which would be telling it what it just
 * told us; the page drops an identical write anyway, but a loop that only
 * terminates by luck is not one worth having.
 */
function pushRadioConfig() {
    if (selectedTabId == null || !registry.has(selectedTabId)) return;
    browser.tabs.sendMessage(selectedTabId, {
        type: 'cmd:radio_configure',
        patch: {
            config: { host: flrigHost, port: flrigPort },
            connect: !!flrigEnabled,
            // The panel's vocabulary, not ours.
            direction: flrigDirection === 'rig-to-sdr' ? 'radio-to-sdr' : 'sdr-to-radio',
            muteOnTx: !!pttMuteEnabled,
            // Enabling flrig from the popup is choosing it, so the panel should
            // be showing it. Switching it off leaves the choice alone.
            ...(flrigEnabled ? { select: true } : {}),
        },
    }).catch(() => {});
}

/** What flrig is doing, for the panel's readout in the selected tab. */
function pushRadioStatus(status) {
    if (selectedTabId == null || !registry.has(selectedTabId)) return;
    browser.tabs.sendMessage(selectedTabId, { type: 'cmd:radio_status', status }).catch(() => {});
}

/**
 * The panel changed something. Applied here and persisted, so the popup and the
 * panel are two views of one setting rather than two settings.
 *
 * Only from the selected tab: another tab's panel is describing a link it does
 * not have.
 */
async function applyRadioControl(tabId, rc) {
    if (!rc || tabId !== selectedTabId) return;
    if (rc.transport !== 'flrig') {
        // Switched to Serial, or to somebody else's transport. Ours stops.
        if (flrigEnabled) {
            flrigEnabled = false;
            stopFlrigPoll();
            flrigConnected = false;
            await browser.storage.local.set({ flrigEnabled: false });
            broadcastToPopup({ type: 'flrig:status', connected: false, message: 'Disabled' });
            pushRadioStatus({ connected: false, busy: false, error: null });
        }
        return;
    }

    const host = String((rc.config && rc.config.host) || '127.0.0.1');
    const port = Number((rc.config && rc.config.port) || 12345);
    const direction = rc.direction === 'radio-to-sdr' ? 'rig-to-sdr' : 'sdr-to-rig';
    const moved = host !== flrigHost || port !== flrigPort;

    flrigHost = host;
    flrigPort = port;
    flrigDirection = direction;
    pttMuteEnabled = rc.muteOnTx !== false;
    await browser.storage.local.set({
        flrigHost: host, flrigPort: port, flrigDirection: direction, pttMuteEnabled,
    });
    const tellPopup = () => broadcastToPopup({
        type: 'flrig:settings',
        host, port, direction, pttMuteEnabled,
        enabled: flrigEnabled, connected: flrigConnected,
    });
    // Once now, so an address or a direction lands immediately...
    tellPopup();

    if (rc.connect && (!flrigEnabled || !flrigConnected || moved)) {
        if (moved && flrigConnected) { stopFlrigPoll(); flrigConnected = false; }
        flrigEnabled = true;
        await browser.storage.local.set({ flrigEnabled: true });
        pushRadioStatus({ busy: true, error: null });
        await flrigConnect();
        // ...and again once it has settled, because the popup's own switch and
        // status line follow `enabled` and `connected`, not the address.
        tellPopup();
    } else if (!rc.connect && flrigEnabled) {
        flrigEnabled = false;
        stopFlrigPoll();
        flrigConnected = false;
        await browser.storage.local.set({ flrigEnabled: false });
        broadcastToPopup({ type: 'flrig:status', connected: false, message: 'Disabled' });
        pushRadioStatus({ connected: false, busy: false, error: null });
        tellPopup();
    }
}

async function pollFlrigToSdr() {
    try {
        // Check if flrig has switched VFO (user pressed A/B on the radio).
        // If so, auto-select the tab assigned to that VFO.
        const currentVfo = await flrigGetAB();
        if (currentVfo !== flrigActiveVfo) {
            console.log('[UberSDR Bridge] flrig switched to VFO', currentVfo);
            flrigActiveVfo = currentVfo;

            // Always reset echo prevention on VFO switch — _lastFlrigFreq was
            // tracking the old VFO's frequency and must not be used to gate
            // pushes for the new VFO.  Do this unconditionally, before any
            // tab-switch logic, so the rig→SDR push below uses a clean slate.
            _lastFlrigFreq = null;
            _lastFlrigMode = null;
            _lastSdrFreq   = null;
            _lastSdrMode   = null;
            _flrigSwitchedAt = Date.now();
            if (_sdrToRigTimer) {
                clearTimeout(_sdrToRigTimer);
                _sdrToRigTimer = null;
            }

            // Seed _lastFlrigFreq/_lastFlrigMode with the new VFO's current values
            // so the first post-cooldown poll doesn't see freqChanged=true and
            // immediately push the new VFO's existing frequency to the SDR tab.
            // (The cooldown suppresses the push during the seed fetch, so there's
            // no race: the seed will be in place before the cooldown expires.)
            try {
                const seedFreq = await flrigGetFreq();
                const seedMode = await flrigGetMode();
                _lastFlrigFreq = Math.round(seedFreq);
                _lastFlrigMode = seedMode;
            } catch (_) {
                // Leave as null — the cooldown will still suppress the first push
                console.warn('[UberSDR Bridge] could not read flrig after its VFO changed');
            }

            // Find the tab assigned to this VFO and auto-select it.
            // Only consider tabs with an explicit VFO assignment (null = unassigned / '—').
            const matchingTab = Array.from(registry.values()).find(e => e.vfo === currentVfo);
            if (matchingTab && matchingTab.tabId !== selectedTabId) {
                selectedTabId = matchingTab.tabId;
                browser.storage.local.set({ selectedTabId });
                lastKnownState = matchingTab.lastState;
                // Mute all other tabs; unmute the one now active.
                duckAllExcept(selectedTabId);
                // Bring the matching browser tab to the foreground.
                browser.tabs.update(selectedTabId, { active: true }).catch(() => {});
                broadcastRegistry();
                broadcastToPopup({ type: 'vfo:switched', vfo: currentVfo, tabId: selectedTabId });
                if (lastKnownState) broadcastToPopup({ type: 'state:update', state: lastKnownState });
                console.log('[UberSDR Bridge] following flrig to the tab on VFO', currentVfo);
            }
        }

        const [freqRaw, modeRaw] = await Promise.all([
            flrigGetFreq(),
            flrigGetMode(),
        ]);

        const freq    = Math.round(freqRaw);
        const sdrMode = FLRIG_TO_SDR[modeRaw] || null;

        // PTT is fetched separately so that rigs which don't support rig.get_ptt
        // don't break the poll loop — a failure here is silently ignored.
        let pttNow = _lastPtt;
        try {
            pttNow = !!(await flrigGetPtt());
        } catch (_) {
            // rig doesn't support get_ptt — leave pttNow as last known value
        }

        // Handle PTT state transitions — mute/unmute the selected SDR tab.
        if (pttNow !== _lastPtt) {
            _lastPtt = pttNow;
            broadcastToPopup({ type: 'ptt:status', active: pttNow });

            if (pttMuteEnabled && selectedTabId && registry.has(selectedTabId)) {
                // TX → quiet; RX → audible. Ducked, not muted: the operator's
                // own mute setting is theirs, and a transmission that ended
                // badly must not leave the receiver silent for good.
                browser.tabs.sendMessage(selectedTabId, {
                    type: 'cmd:set_duck', ducked: pttNow,
                }).catch(() => {});
            }
        }

        // Always broadcast raw flrig values to the popup for display.
        broadcastToPopup({ type: 'flrig:state', freq, mode: modeRaw, vfo: flrigActiveVfo, ptt: pttNow });
        pushRadioStatus({
            connected: true, busy: false, error: null,
            frequency: freq, mode: modeRaw, tx: pttNow,
        });

        // Only push to SDR if direction allows it.
        if (flrigDirection === 'rig-to-sdr') {
            // Nothing is pushed for a moment after flrig or the selected tab
            // changes VFO: the reading in hand is the old VFO's, and writing it
            // to the receiver now would tune it somewhere neither is.
            if ((Date.now() - _flrigSwitchedAt) < FLRIG_SWITCH_SETTLE_MS) return;

            // Only send to SDR when flrig value has actually changed (1 Hz resolution)
            const freqChanged = _lastFlrigFreq === null || freq !== _lastFlrigFreq;
            const modeChanged = sdrMode !== null && modeRaw !== _lastFlrigMode;

            const wasSdrMode  = FLRIG_TO_SDR[_lastFlrigMode] || null;

            if (freqChanged) _lastFlrigFreq = freq;
            if (modeChanged) _lastFlrigMode = modeRaw;

            if (selectedTabId && registry.has(selectedTabId)) {
                const selTabVfo = (registry.get(selectedTabId).vfo || 'A');
                if (freqChanged) {
                    if (selTabVfo !== flrigActiveVfo) {
                        console.warn('[UberSDR Bridge] sending flrig\'s frequency to the tab on VFO',
                            selTabVfo, 'while flrig is on VFO', flrigActiveVfo);
                    }
                    // Also stamp _lastSdrFreq so the SDR echo via ubersdr:state
                    // doesn't immediately push this value back to flrig.
                    _lastSdrFreq = freq;
                    forwardCommandToTab({ type: 'cmd:set_freq', freq });
                }
                // Not for USB to USB-D1: the page is on the right mode already,
                // and setting it again would put its filter back to the default.
                if (modeChanged && sdrMode !== wasSdrMode) {
                    _lastSdrMode = modeRaw;
                    forwardCommandToTab({ type: 'cmd:set_mode', mode: sdrMode });
                }
            }
        }
    } catch (err) {
        throw err; // Let the reconnect loop handle it
    }
}

// ── flrig reconnect / poll loop ────────────────────────────────────────────────

const FLRIG_RECONNECT_INTERVAL_MS = 10000;
// Gap between the end of one poll cycle and the start of the next.
const FLRIG_POLL_GAP_MS = 25;

let flrigPollTimer     = null;
let _flrigPollStopped  = true;
let flrigReconnectTimer = null;

async function flrigConnect() {
    if (!flrigEnabled || !pluginEnabled) return;
    try {
        // Use system.listMethods as a connection test (standard XML-RPC introspection)
        await xmlrpcCall('system.listMethods', []);
        flrigConnected = true;
        // Reset last-seen so the first poll after (re)connect always syncs
        _lastFlrigFreq = null;
        _lastFlrigMode = null;
        // Read the current VFO from flrig on connect
        try { flrigActiveVfo = await flrigGetAB(); } catch (_) { flrigActiveVfo = 'A'; }
        broadcastToPopup({ type: 'flrig:status', connected: true, message: 'Connected' });
        pushRadioStatus({ connected: true, busy: false, error: null });
        startFlrigPoll();
    } catch (err) {
        flrigConnected = false;
        broadcastToPopup({ type: 'flrig:status', connected: false, message: `Unreachable: ${err.message}` });
        pushRadioStatus({ connected: false, busy: false, error: `flrig unreachable: ${err.message}` });
    }
}

// Polls as fast as flrig will answer, and no faster.
//
// The gap is measured from the *end* of one cycle to the start of the next
// rather than being a fixed tick. A cycle is four XML-RPC calls, and flrig
// answers some of them from the radio over CAT — on a slow serial link a cycle
// can outlast a fixed interval, and setInterval would then start the next one
// on top of the last. Overlapping polls interleave their reads, queue up on
// flrig, and get slower the longer you leave them; a self-scheduling loop
// simply runs at whatever rate the rig can sustain.
function startFlrigPoll() {
    stopFlrigPoll();
    _flrigPollStopped = false;

    const cycle = async () => {
        flrigPollTimer = null;
        if (_flrigPollStopped || !flrigEnabled || !flrigConnected || !pluginEnabled) return;
        try {
            await pollFlrigToSdr();
        } catch (err) {
            flrigConnected = false;
            stopFlrigPoll();
            broadcastToPopup({ type: 'flrig:status', connected: false, message: 'Lost connection' });
            pushRadioStatus({ connected: false, busy: false, error: 'flrig: lost connection' });
            return;
        }
        if (_flrigPollStopped) return;
        flrigPollTimer = setTimeout(cycle, FLRIG_POLL_GAP_MS);
    };

    cycle();
}

function stopFlrigPoll() {
    _flrigPollStopped = true;
    if (flrigPollTimer) {
        clearTimeout(flrigPollTimer);
        flrigPollTimer = null;
    }
}

// Reconnect loop: every 10s, if enabled but not connected, try to connect.
setInterval(async () => {
    if (pluginEnabled && flrigEnabled && !flrigConnected) {
        await flrigConnect();
    }
}, FLRIG_RECONNECT_INTERVAL_MS);
