// The TCI wire format, and what this client does with it.
//
// Pinned because the protocol is somebody else's and this has to match it
// exactly: a frame may carry several commands, `dds` is not the tuned
// frequency, and a mode TCI has no name for must not be sent as one.
//
// TciLink.onFrame needs no socket, so the semantics are testable without a
// server — which is the half worth testing, the WebSocket underneath being
// Chromium's rather than ours.

const assert = require('assert');
const { TciLink, parseFrame, slicePatches, TCI_TO_SDR, SDR_TO_TCI } = require('../tci.js');

let pass = 0;
const t = (name, fn) => {
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
};

/** A link with no socket: fed frames by hand, recording what it reports. */
function link() {
    const states = [];
    const l = new TciLink({ host: 'x', port: 1, onState: (s) => states.push(s) });
    return { l, states, last: () => states[states.length - 1] };
}

// --- the wire format ---------------------------------------------------------

t('a frame may carry several commands', () => {
    assert.deepStrictEqual(parseFrame('vfo:0,0,14074000;modulation:0,usb;'), [
        { name: 'vfo', args: ['0', '0', '14074000'] },
        { name: 'modulation', args: ['0', 'usb'] },
    ]);
});

t('a command may have no arguments at all', () => {
    assert.deepStrictEqual(parseFrame('ready;'), [{ name: 'ready', args: [] }]);
    assert.deepStrictEqual(parseFrame('start;stop;'), [
        { name: 'start', args: [] }, { name: 'stop', args: [] },
    ]);
});

t('names are matched without regard to case, and whitespace is ignored', () => {
    assert.deepStrictEqual(parseFrame('  VFO : 0 , 0 , 7100000 ; '), [
        { name: 'vfo', args: ['0', '0', '7100000'] },
    ]);
});

t('an empty or trailing-separator frame yields nothing', () => {
    assert.deepStrictEqual(parseFrame(''), []);
    assert.deepStrictEqual(parseFrame(';;'), []);
});

// --- what it takes from the radio -------------------------------------------

const HANDSHAKE = 'device:X;protocol:ExpertSDR3,1.9;trx_count:1;'
    + 'modulations_list:am,sam,dsb,lsb,usb,cw,nfm,wfm,digl,digu,spec,drm;'
    + 'dds:0,14100000;vfo:0,0,14074000;vfo:0,1,7100000;modulation:0,usb;trx:0,false;ready;';

t('nothing is reported until the radio says it is ready', () => {
    const { l, states } = link();
    l.onFrame('vfo:0,0,14074000;modulation:0,usb;');
    assert.deepStrictEqual(states, [], 'the handshake is not a state');
    l.onFrame('ready;');
    assert.strictEqual(states.length, 1);
});

t('the handshake leaves it connected, on the VFO and mode given', () => {
    const { l, last } = link();
    l.onFrame(HANDSHAKE);
    assert.strictEqual(last().connected, true);
    assert.strictEqual(last().frequency, 14074000);
    assert.strictEqual(last().sdrMode, 'usb');
    assert.strictEqual(last().tx, false);
});

t('dds is the panorama centre and is not the frequency', () => {
    // Dragging the panorama moves dds and not vfo; following it would take the
    // receiver off frequency for a gesture that never retuned anything.
    const { l, last } = link();
    l.onFrame(HANDSHAKE);
    l.onFrame('dds:0,18100000;');
    assert.strictEqual(last().frequency, 14074000, 'still where the VFO is');
});

t('the radio is its first receiver, on its first VFO', () => {
    const { l, last } = link();
    l.onFrame(HANDSHAKE);
    l.onFrame('vfo:0,1,21000000;');     // VFO B
    l.onFrame('vfo:1,0,28000000;');     // second receiver
    assert.strictEqual(last().frequency, 14074000);
    l.onFrame('vfo:0,0,10130000;');
    assert.strictEqual(last().frequency, 10130000);
});

t('PTT is read, and a third argument does not confuse it', () => {
    const { l, last } = link();
    l.onFrame(HANDSHAKE);
    l.onFrame('trx:0,true,tune;');
    assert.strictEqual(last().tx, true);
    l.onFrame('trx:0,false;');
    assert.strictEqual(last().tx, false);
});

t('an unchanged value is not reported again', () => {
    // The radio repeats itself; the panel should not re-render for it.
    const { l, states } = link();
    l.onFrame(HANDSHAKE);
    const n = states.length;
    l.onFrame('vfo:0,0,14074000;modulation:0,usb;');
    assert.strictEqual(states.length, n);
});

t('a mode with no equivalent here is shown but not mapped', () => {
    const { l, last } = link();
    l.onFrame(HANDSHAKE);
    l.onFrame('modulation:0,drm;');
    assert.strictEqual(last().mode, 'DRM', 'shown as the radio names it');
    assert.strictEqual(last().sdrMode, null, 'and never pushed at this receiver');
});

t('a data mode is the sideband it is carried on', () => {
    // A slice on FT8 is in DIGU. Shown as that, heard here in USB.
    const { l, last } = link();
    l.onFrame(HANDSHAKE);
    for (const [tci, sdr] of [['digu', 'usb'], ['digl', 'lsb'], ['cwr', 'cwl'], ['fm', 'nfm']]) {
        l.onFrame(`modulation:0,${tci};`);
        assert.strictEqual(last().mode, tci.toUpperCase());
        assert.strictEqual(last().sdrMode, sdr);
    }
});

// --- several receivers, or slices --------------------------------------------

// As AetherSDR greets a client with two slices open: `rx_enable` after the rest,
// and `trx` for the transmit slice alone.
const AETHER = 'vfo_limits:30000,54000000;if_limits:-48000,48000;trx_count:2;channels_count:2;'
    + 'device:AetherSDR;receive_only:false;'
    + 'modulations_list:usb,lsb,cw,cwr,am,sam,dsb,fm,nfm,digu,digl,rtty;protocol:ExpertSDR3,2.1;'
    + 'vfo:0,0,14074000;vfo:0,1,14074000;dds:0,14100000;modulation:0,digu;rx_enable:0,true;'
    + 'vfo:1,0,7030000;vfo:1,1,14074000;dds:1,7050000;modulation:1,cw;rx_enable:1,true;'
    + 'trx:0,false;ready;';
const at = (s) => s.slices.map((x) => [x.rx, x.frequency, x.sdrMode]);

t('every slice is reported, each on its own frequency and mode', () => {
    const { l, last } = link();
    l.onFrame(AETHER);
    assert.deepStrictEqual(last().slices, [
        { rx: 0, frequency: 14074000, mode: 'DIGU', sdrMode: 'usb' },
        { rx: 1, frequency: 7030000, mode: 'CW', sdrMode: 'cwu' },
    ]);
    l.onFrame('vfo:1,0,7035000;');
    assert.deepStrictEqual(at(last()), [[0, 14074000, 'usb'], [1, 7035000, 'cwu']]);
    assert.strictEqual(last().frequency, 14074000, 'and the radio is still the first');
});

t('a slice opening and closing comes and goes', () => {
    const { l, last } = link();
    l.onFrame(AETHER);
    l.onFrame('rx_enable:2,true;');
    assert.strictEqual(last().slices.length, 2, 'nowhere to put it until it has a frequency');
    l.onFrame('vfo:2,0,3700000;modulation:2,lsb;');
    assert.deepStrictEqual(at(last())[2], [2, 3700000, 'lsb']);
    l.onFrame('rx_enable:1,false;');
    assert.deepStrictEqual(last().slices.map((s) => s.rx), [0, 2], 'the others keep their numbers');
});

t('a second receiver that is switched off is not a slice', () => {
    // A SunSDR reports RX2 whether it is on or not.
    const { l, last } = link();
    l.onFrame('rx_enable:0,true;vfo:0,0,14074000;modulation:0,usb;'
        + 'rx_enable:1,false;vfo:1,0,7100000;modulation:1,lsb;ready;');
    assert.deepStrictEqual(last().slices.map((s) => s.rx), [0]);
    l.onFrame('rx_enable:1,true;');
    assert.deepStrictEqual(at(last())[1], [1, 7100000, 'lsb']);
});

t('there are four, and a fifth is not news', () => {
    const { l, last, states } = link();
    l.onFrame(AETHER);
    l.onFrame('vfo:2,0,3700000;vfo:3,0,1840000;');
    assert.strictEqual(last().slices.length, 4);
    const n = states.length;
    l.onFrame('vfo:4,0,28074000;modulation:4,usb;vfo:-1,0,1;vfo:x,0,1;');
    assert.strictEqual(states.length, n);
});

t('transmitting on any slice is the radio transmitting', () => {
    const { l, last } = link();
    l.onFrame(AETHER);
    l.onFrame('trx:1,true;');
    assert.strictEqual(last().tx, true);
    l.onFrame('trx:0,false;');
    assert.strictEqual(last().tx, true, 'the first one not transmitting is not news');
    l.onFrame('trx:1,false;');
    assert.strictEqual(last().tx, false);
});

t('a transmit slice that moves or closes does not leave it transmitting', () => {
    const { l, last } = link();
    l.onFrame(AETHER);
    l.onFrame('trx:0,true;trx:1,true;trx:1,false;');
    assert.strictEqual(last().tx, false, 'moved');
    l.onFrame('trx:1,true;');
    l.onFrame('rx_enable:1,false;');
    assert.strictEqual(last().tx, false, 'closed');
    l.onFrame('trx:0,true;');
    l.onFrame('trx:-1,false;');
    assert.strictEqual(last().tx, false, 'no transmit slice at all');
});

const slice = (rx, frequency, sdrMode) => ({ rx, frequency, mode: 'X', sdrMode });

t('slices go to VFOs A to D, and only what moved is sent', () => {
    const last = new Map();
    const s = [slice(0, 14074000, 'usb'), slice(1, 7030000, 'cwu')];
    assert.deepStrictEqual(slicePatches(s, last), [
        { id: 'A', frequency: 14074000, mode: 'usb' }, { id: 'B', frequency: 7030000, mode: 'cwu' },
    ]);
    assert.deepStrictEqual(slicePatches(s, last), []);
    s[1] = slice(1, 7031000, 'cwu');
    assert.deepStrictEqual(slicePatches(s, last), [{ id: 'B', frequency: 7031000 }]);
    // Slice 2 closes and slice 4 is still on D, not shuffled down.
    assert.deepStrictEqual(slicePatches([s[0], slice(3, 3700000, 'lsb')], last),
        [{ id: 'D', frequency: 3700000, mode: 'lsb' }]);
    assert.deepStrictEqual(slicePatches(s, last), [{ id: 'B', frequency: 7031000, mode: 'cwu' }],
        'opened again, it is sent afresh');
});

t('a mode with no equivalent leaves the VFO in the one it has', () => {
    const last = new Map();
    slicePatches([slice(0, 14074000, 'usb')], last);
    assert.deepStrictEqual(slicePatches([slice(0, 14080000, null)], last), [{ id: 'A', frequency: 14080000 }]);
    assert.deepStrictEqual(slicePatches([slice(0, 14080000, 'usb')], last), []);
});

t('the sync switches choose what is sent, and turning one on sends it', () => {
    const last = new Map();
    const s = [slice(0, 14074000, 'usb')];
    assert.deepStrictEqual(slicePatches(s, last, { syncFrequency: true, syncMode: false }),
        [{ id: 'A', frequency: 14074000 }]);
    assert.deepStrictEqual(slicePatches(s, last, { syncFrequency: true, syncMode: true }),
        [{ id: 'A', mode: 'usb' }]);
    assert.deepStrictEqual(slicePatches(s, last, { syncFrequency: false, syncMode: false }), []);
    assert.deepStrictEqual(slicePatches(s, last), [{ id: 'A', frequency: 14074000, mode: 'usb' }]);
});

// --- what it sends back ------------------------------------------------------

t('the mode tables agree with each other where both have a name', () => {
    // Names that are only ever read: the data modes, and AetherSDR's own two.
    const readOnly = ['digu', 'digl', 'cwr', 'fm'];
    for (const [tci, sdr] of Object.entries(TCI_TO_SDR)) {
        if (readOnly.includes(tci)) continue;
        assert.strictEqual(SDR_TO_TCI[sdr], tci, `${tci} → ${sdr} → ${SDR_TO_TCI[sdr]}`);
    }
    // TCI has one CW; both of this receiver's map onto it.
    assert.strictEqual(SDR_TO_TCI.cwu, 'cw');
    assert.strictEqual(SDR_TO_TCI.cwl, 'cw');
});

t('a mode the radio never listed is not sent', async () => {
    // TCI answers nothing at all, so an unsupported modulation is silently
    // ignored by the radio. The list from the handshake is the only warning.
    const { l } = link();
    const sent = [];
    l.send = (c) => { sent.push(c); return true; };
    l.onFrame('modulations_list:lsb,usb,cw;ready;');
    assert.strictEqual(await l.setMode('sam'), false, 'sam is not on this radio');
    assert.strictEqual(await l.setMode('usb'), true);
    assert.deepStrictEqual(sent, ['modulation:0,usb;']);
});

t('frequency and mode are sent for receiver 0, VFO 0', async () => {
    const { l } = link();
    const sent = [];
    l.send = (c) => { sent.push(c); return true; };
    l.onFrame(HANDSHAKE);
    await l.setFrequency(10130000.4);
    await l.setMode('cwl');
    assert.deepStrictEqual(sent, ['vfo:0,0,10130000;', 'modulation:0,cw;']);
});

t('CW-lower goes out by name to a radio that has one', async () => {
    const { l } = link();
    const sent = [];
    l.send = (c) => { sent.push(c); return true; };
    l.onFrame(AETHER);
    await l.setMode('cwl');
    await l.setMode('cwu');
    assert.deepStrictEqual(sent, ['modulation:0,cwr;', 'modulation:0,cw;']);
});

console.log(`\n${pass} passed`);
