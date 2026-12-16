// The three control sources, held outside React.
//
// This exists because of what a v2 panel is: moving one between docks, floating
// it, or opening it on a phone unmounts and remounts the component. If the
// sources lived in that component, a dock drag would close the serial port
// mid-QSO, drop the CAT link, and — for Radio Sync — throw away a 14 MB wasm
// module that then has to be fetched again.
//
// So they are module singletons with a lifetime tied to the *choice of source*,
// not to the panel's mount state. Hardware is released when the operator picks
// a different surface or presses Disconnect, and at no other time. A collapsed
// or hidden panel keeps its connection, which is the behaviour you want from a
// rig that is tracking your receiver.
//
// FlexControl, the RC-28, the TM-2, the E-Coder, MIDI and a game controller are the mapped surfaces and exclude each
// other — two of them mapped to frequency would fight. Radio Sync excludes neither: it is a
// panel of its own and can run alongside whichever surface is chosen.

import { FlexControl, flexKeyLabel } from './flexcontrol.js';
import { MIDIControl, midiKeyLabel } from './webmidi.js';
import { GamepadControl, gamepadKeyLabel } from './gamepad.js';
import { RC28Control, rc28KeyLabel } from './rc28.js';
import { TM2Control, tm2KeyLabel } from './tm2.js';
import { ECoderControl, ecoderKeyLabel } from './ecoder.js';
import { DialControl, dialKeyLabel } from './dial.js';
import { RadioSync } from './radiosync.js';

let flex = null;
let midi = null;
let rc28 = null;
let tm2 = null;
let ecoder = null;
let gamepad = null;
let dial = null;
let sync = null;

export function getFlex() {
    if (!flex) flex = new FlexControl();
    return flex;
}

export function getRc28() {
    if (!rc28) rc28 = new RC28Control();
    return rc28;
}

// The ELAD TM-2 over WebHID — see controls/tm2.js.
export function getTm2() {
    if (!tm2) tm2 = new TM2Control();
    return tm2;
}

// The Expert Electronics E-Coder over WebHID — see controls/ecoder.js.
export function getEcoder() {
    if (!ecoder) ecoder = new ECoderControl();
    return ecoder;
}

export function getGamepad() {
    if (!gamepad) gamepad = new GamepadControl();
    return gamepad;
}

// The UberSDR Dial over Web Bluetooth — see controls/dial.js.
export function getDial() {
    if (!dial) dial = new DialControl();
    return dial;
}

export function getMidi() {
    if (!midi) midi = new MIDIControl();
    return midi;
}

// Created on demand, and creating it downloads nothing — `ensureLoaded()` is
// what fetches Hamlib, and only the Radio Sync UI calls it.
export function getSync() {
    if (!sync) sync = new RadioSync();
    return sync;
}

export function getSurface(id) {
    if (id === 'midi') return getMidi();
    if (id === 'rc28') return getRc28();
    if (id === 'tm2') return getTm2();
    if (id === 'ecoder') return getEcoder();
    if (id === 'gamepad') return getGamepad();
    if (id === 'dial') return getDial();
    return getFlex();
}

// How a surface names one of its controls, for the mapping table and the log.
export function surfaceKeyLabel(id) {
    if (id === 'midi') return midiKeyLabel;
    if (id === 'rc28') return rc28KeyLabel;
    if (id === 'tm2') return tm2KeyLabel;
    if (id === 'ecoder') return ecoderKeyLabel;
    if (id === 'gamepad') return gamepadKeyLabel;
    if (id === 'dial') return dialKeyLabel;
    return flexKeyLabel;
}

// Releases the mapped surface that is not `keep`. Called when the chosen
// surface changes, so at most one of them is ever claimed. Radio Sync is
// untouched — it is nobody's alternative now. Safe to call for a surface that
// was never created: nothing is instantiated here.
export function releaseSurfaceExcept(keep) {
    if (keep !== 'flexcontrol' && flex) flex.disconnect();
    if (keep !== 'midi' && midi) midi.close();
    if (keep !== 'rc28' && rc28) rc28.disconnect();
    if (keep !== 'tm2' && tm2) tm2.disconnect();
    if (keep !== 'ecoder' && ecoder) ecoder.disconnect();
    if (keep !== 'gamepad' && gamepad) gamepad.close();
    if (keep !== 'dial' && dial) dial.disconnect();
}
