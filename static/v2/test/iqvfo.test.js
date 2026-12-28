// The VFO being listened to inside an IQ stream, moved from outside.
//
// What a TCI client's click on a signal becomes (the page API's `iqtune`), and
// what it is told back (`iqvfo`). The thing to get right is which of two
// frequencies moves: the stream's centre, which is the receiver, or the place
// in it somebody is listening.

const assert = require('assert');

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const {
    ERR, addVfo, demodSettings, iqVfoState, resetDemodSettings, runCommand, setIQSpan, snapshotFor, updateVfo,
} = require('./.build/iqvfo.cjs');

let pass = 0;
const t = (name, fn) => {
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
};
const refuses = (code, fn) => assert.throws(fn, (e) => e.code === code);

/** A receiver in 96 kHz of IQ centred on 14.050 MHz, as the page finds it. */
function receiver({ mode = 'iq96', locked = false } = {}) {
    resetDemodSettings();
    setIQSpan(96000);
    const tuned = [];
    const tuning = { frequency: 14050000, mode, bandwidthLow: -48000, bandwidthHigh: 48000 };
    return {
        tuned,
        tuning,
        run: (args) => runCommand('iqtune', args, {
            // As React has it: a tune is not in `state` until the next render.
            state: () => ({ tuning }),
            actions: { tuneTo: (p) => tuned.push(p), tuneRefused: () => locked },
            iqDemodRunning: () => true,
        }),
    };
}
const offset = () => demodSettings().vfos[demodSettings().active].offsetHz;

t('a frequency in the stream moves the VFO and not the receiver', () => {
    const rx = receiver();
    assert.deepStrictEqual(rx.run({ frequency: 14032000 }), {
        vfo: '1', frequency: 14032000, offset: -18000, mode: 'usb', span: 96000, running: true,
    });
    assert.strictEqual(offset(), -18000);
    assert.deepStrictEqual(rx.tuned, []);
});

t('it is the selected VFO that moves', () => {
    const rx = receiver();
    addVfo();
    const first = demodSettings().vfos[0].offsetHz;
    assert.strictEqual(rx.run({ frequency: 14060000 }).vfo, '2');
    assert.strictEqual(demodSettings().vfos[0].offsetHz, first);
    assert.strictEqual(demodSettings().vfos[1].offsetHz, 10000);
});

t('a new centre is reckoned with, though the page has not caught up with it', () => {
    const rx = receiver();
    rx.run({ frequency: 14032000 });
    assert.strictEqual(rx.run({ frequency: 14032000, center: 14040000 }).frequency, 14032000);
    assert.deepStrictEqual(rx.tuned, [{ frequency: 14040000 }]);
    assert.strictEqual(offset(), -8000);
});

t('a VFO outside the stream is refused, and nothing moves', () => {
    const rx = receiver();
    rx.run({ frequency: 14032000 });
    refuses(ERR.BAD_ARGS, () => rx.run({ frequency: 14100000 }));
    refuses(ERR.BAD_ARGS, () => rx.run({ frequency: 14032000, center: 7050000 }));
    assert.strictEqual(offset(), -18000);
    assert.deepStrictEqual(rx.tuned, []);
});

t('at the edge it stops where the filter fits, and says so', () => {
    const rx = receiver();
    const at = rx.run({ frequency: 14098000 });      // the very edge, in USB
    assert.ok(at.offset < 48000 && at.offset > 40000, String(at.offset));
    assert.strictEqual(at.frequency, 14050000 + at.offset);
});

t('a mode is the demodulator\'s, and the receiver stays in IQ', () => {
    const rx = receiver();
    rx.run({ frequency: 14032000 });
    const at = rx.run({ mode: 'cwu' });
    assert.strictEqual(at.mode, 'cwu');
    assert.strictEqual(at.frequency, 14032000);
    assert.strictEqual(rx.run({ mode: 'dsb' }).mode, 'dsb');
    assert.deepStrictEqual(rx.tuned, []);
    for (const mode of ['fm', 'iq96', 'constructor', 7]) refuses(ERR.BAD_ARGS, () => rx.run({ mode }));
});

t('with the tuning locked, a new centre is not taken, nor half of it', () => {
    const rx = receiver({ locked: true });
    assert.strictEqual(rx.run({ frequency: 7032000, center: 7050000 }).frequency, 14050000);
    assert.deepStrictEqual(rx.tuned, []);
    // The lock is the receiver's. Listening elsewhere in the stream is free.
    assert.strictEqual(rx.run({ frequency: 14032000 }).frequency, 14032000);
    assert.strictEqual(rx.run({ frequency: 14033000, center: 14050000 }).frequency, 14033000);
});

t('out of IQ there is no such VFO', () => {
    const rx = receiver({ mode: 'usb' });
    refuses(ERR.UNSUPPORTED, () => rx.run({ frequency: 14051000 }));
    const none = { vfo: null, frequency: null, offset: null, mode: null, span: null, running: false };
    assert.deepStrictEqual(iqVfoState(rx.tuning, true), none);
    assert.deepStrictEqual(snapshotFor('iqvfo', {}), none, 'and the topic keeps its shape');
});

t('nonsense is refused', () => {
    const rx = receiver();
    for (const args of [{}, { frequency: 'x' }, { center: -1 }, { center: 1e12 }]) {
        refuses(ERR.BAD_ARGS, () => rx.run(args));
    }
});

t('the topic says where the panel\'s own VFO is', () => {
    const rx = receiver();
    updateVfo(0, { offsetHz: 5000 });
    assert.deepStrictEqual(snapshotFor('iqvfo', { iqVfo: iqVfoState(rx.tuning, true) }), {
        vfo: '1', frequency: 14055000, offset: 5000, mode: 'usb', span: 96000, running: true,
    });
});

process.on('exit', () => console.log(`\n${pass} passed`));
