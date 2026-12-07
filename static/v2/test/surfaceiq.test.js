// A surface's client asking for IQ: the desktop client's TCI server passing on
// SDC's or CW Skimmer's `iq_start`.
//
// The page is the one that decides — what this session may use, and whether the
// operator is asked first — so these pin the decision, the words the operator
// reads, and the rule that matters most: a surface cannot skip the confirmation
// by saying it may. Only the operator's own switch in SDR Control does that.

const assert = require('assert');
const {
    runCommand, registerSurface, resetSurfaces, normaliseSurface, setSurfaceIQ, surfaceIQ,
    unregisterSurface, decideSurfaceIQ, describeIQ, offersOtherWidth, requestLine,
    sdrControlSnapshot, sessionSnapshot, grantWideIQ, wideIQRate, ERR, createBlockJoiner,
} = require('./.build/surfaceiq.cjs');

let pass = 0;
const t = (name, fn) => {
    resetSurfaces();
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
};

const refuses = (code, fn) => {
    try {
        fn();
    } catch (e) {
        assert.strictEqual(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`);
        return e;
    }
    throw new Error(`expected ${code}, but it succeeded`);
};

const TCI = {
    id: 'tci',
    label: 'TCI',
    audio: true,
    fields: [
        { key: 'port', label: 'Port', type: 'number', default: 60001 },
        { key: 'autoIQ', label: 'Let clients switch to IQ', type: 'toggle', default: false },
    ],
};

/**
 * A command context: the operator's SDR Control settings, and an `externalIQ`
 * action that records what it was asked and answers with `reply`.
 */
function ctxFor({ chosen = 'tci', config = {}, reply = { outcome: 'asking', mode: 'iq96' } } = {}) {
    const calls = [];
    return {
        calls,
        ctx: {
            state: () => ({ tuning: { mode: 'usb' } }),
            actions: {
                externalIQ: (req) => { calls.push(req); return reply; },
            },
            surfaceSettings: (id) => ({ chosen: chosen === id, config: id === chosen ? config : {} }),
        },
    };
}

// --- granting a width ---------------------------------------------------------

t('each wide preset knows its rate', () => {
    assert.strictEqual(wideIQRate('iq48'), 48000);
    assert.strictEqual(wideIQRate('iq384'), 384000);
    assert.strictEqual(wideIQRate('iq'), null, 'plain IQ is not a wide preset');
    assert.strictEqual(wideIQRate('usb'), null);
});

t('the widest allowed no wider than asked is granted', () => {
    assert.strictEqual(grantWideIQ('iq192', ['iq48', 'iq96']), 'iq96');
    assert.strictEqual(grantWideIQ('iq96', ['iq48', 'iq96', 'iq192']), 'iq96');
    assert.strictEqual(grantWideIQ('iq384', ['iq192', 'iq48']), 'iq192', 'order of the list does not matter');
});

t('failing that, the narrowest allowed — and nothing when nothing is', () => {
    assert.strictEqual(grantWideIQ('iq48', ['iq192', 'iq96']), 'iq96');
    assert.strictEqual(grantWideIQ('iq96', []), null);
    assert.strictEqual(grantWideIQ('iq96', undefined), null);
    assert.strictEqual(grantWideIQ('usb', ['iq96']), null, 'only a wide preset can be asked for');
});

// --- the decision -------------------------------------------------------------

const decide = (over) => decideSurfaceIQ({
    asked: 'iq96', source: 'TCI', allowed: ['iq48', 'iq96'], current: 'usb', auto: false, locked: false,
    ...over,
});

t('without the switch, the operator is asked', () => {
    const d = decide();
    assert.strictEqual(d.outcome, 'asking');
    assert.strictEqual(d.mode, 'iq96');
    assert.deepStrictEqual(d.prompt, { mode: 'iq96', asked: 'iq96', source: 'TCI' });
});

t('with the switch, exactly what was asked is switched to without a word', () => {
    const d = decide({ auto: true });
    assert.deepStrictEqual(d, { outcome: 'switched', mode: 'iq96' });
});

t('a different width is put to the operator even with the switch on', () => {
    // They agreed to a client switching to what it asked for, not to whatever
    // this session happens to allow.
    const d = decide({ asked: 'iq192', auto: true });
    assert.strictEqual(d.outcome, 'asking');
    assert.strictEqual(d.mode, 'iq96');
    assert.strictEqual(d.prompt.asked, 'iq192');
});

t('already there is simply active', () => {
    assert.deepStrictEqual(decide({ current: 'iq96' }), { outcome: 'active', mode: 'iq96' });
    // Even when it was narrowed to get there: no dialog to repeat what stands.
    assert.deepStrictEqual(decide({ asked: 'iq192', current: 'iq96' }), { outcome: 'active', mode: 'iq96' });
});

t('nothing wide allowed is refused, with a notice saying why', () => {
    const d = decide({ allowed: [] });
    assert.strictEqual(d.outcome, 'refused');
    assert.strictEqual(d.mode, null);
    assert.deepStrictEqual(d.prompt, { mode: null, asked: 'iq96', source: 'TCI', refused: true });
});

t('the tuning lock holds, and puts nothing on screen', () => {
    const d = decide({ locked: true, auto: true });
    assert.deepStrictEqual(d, { outcome: 'locked', mode: null });
});

t('a request for something that is not a wide preset is refused quietly', () => {
    for (const asked of ['iq', 'usb', '', null, 'iq1000']) {
        assert.deepStrictEqual(decide({ asked }), { outcome: 'refused', mode: null }, String(asked));
    }
});

// --- what the operator reads ----------------------------------------------------

t('a preset is named with its span', () => {
    assert.strictEqual(describeIQ('iq96'), 'IQ 96 (±48 kHz)');
    assert.strictEqual(describeIQ('iq384'), 'IQ 384 (±192 kHz)');
});

t('the operator is told who is asking', () => {
    assert.strictEqual(requestLine({ mode: 'iq96', asked: 'iq96', source: 'TCI' }),
        'A TCI client is asking for IQ 96 (±48 kHz).');
});

t('a narrower width says what was asked and what is on offer', () => {
    const line = requestLine({ mode: 'iq96', asked: 'iq192', source: 'TCI' });
    assert.match(line, /asked for IQ 192 \(±96 kHz\)/);
    assert.match(line, /widest you can use is IQ 96 \(±48 kHz\)/);
    assert.match(line, /client will be told so/);
});

t('a wider width than asked is the nearest, not the widest', () => {
    const line = requestLine({ mode: 'iq96', asked: 'iq48', source: 'TCI' });
    assert.match(line, /nearest you can use is IQ 96/);
});

t('a refusal says the client has been answered', () => {
    const line = requestLine({ mode: null, asked: 'iq192', source: 'TCI', refused: true });
    assert.match(line, /does not offer wide IQ to you/);
    assert.match(line, /told IQ is not available/);
});

t('the operator\'s own click needs no introduction', () => {
    assert.strictEqual(requestLine({ mode: 'iq96' }), null);
    assert.strictEqual(requestLine(null), null);
    assert.strictEqual(offersOtherWidth({ mode: 'iq96' }), false);
});

t('the dialog offers another width only when it is one', () => {
    assert.strictEqual(offersOtherWidth({ mode: 'iq96', asked: 'iq192', source: 'TCI' }), true);
    assert.strictEqual(offersOtherWidth({ mode: 'iq96', asked: 'iq96', source: 'TCI' }), false);
    assert.strictEqual(offersOtherWidth({ mode: null, asked: 'iq96', source: 'TCI', refused: true }), false);
});

// --- a surface's switch -------------------------------------------------------

t('a toggle field is a switch, off unless it says exactly true', () => {
    const s = normaliseSurface({
        id: 'tci',
        fields: [
            { key: 'a', type: 'toggle', default: true },
            { key: 'b', type: 'toggle', default: 'true' },
            { key: 'c', type: 'toggle' },
        ],
    });
    assert.deepStrictEqual(s.fields.map((f) => [f.type, f.default]),
        [['toggle', true], ['toggle', false], ['toggle', false]]);
});

t('a field may carry a hint, cut to length', () => {
    const s = normaliseSurface({
        id: 'tci',
        fields: [{ key: 'a', type: 'toggle', hint: 'x'.repeat(400) }, { key: 'b' }],
    });
    assert.strictEqual(s.fields[0].hint.length, 160);
    assert.strictEqual(s.fields[1].hint, '');
});

// --- the registry's answer ----------------------------------------------------

t('an answer is kept per surface and goes with it', () => {
    registerSurface(TCI);
    assert.strictEqual(surfaceIQ('tci'), null, 'nothing until there is an answer');
    setSurfaceIQ('tci', { seq: 4, outcome: 'switched', mode: 'iq96' });
    assert.deepStrictEqual(surfaceIQ('tci'), { seq: 4, outcome: 'switched', mode: 'iq96' });
    unregisterSurface('tci');
    assert.strictEqual(surfaceIQ('tci'), null);
});

t('an answer for a surface nobody registered is dropped', () => {
    assert.strictEqual(setSurfaceIQ('ghost', { seq: 1, outcome: 'switched' }), null);
    assert.strictEqual(surfaceIQ('ghost'), null);
});

// --- the command --------------------------------------------------------------

t('the command hands the action what the operator set, and replies at once', () => {
    registerSurface(TCI);
    const { ctx, calls } = ctxFor({ config: { autoIQ: true } });
    const r = runCommand('surface', { action: 'iq', id: 'tci', seq: 9, asked: 'iq192' }, ctx);
    assert.deepStrictEqual(r, { seq: 9, outcome: 'asking', mode: 'iq96' });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].asked, 'iq192');
    assert.strictEqual(calls[0].auto, true);
    assert.strictEqual(calls[0].source, 'TCI', 'named as the surface calls itself');
});

t('a surface cannot vouch for itself', () => {
    // `auto` in the arguments is ignored: only the operator's switch counts.
    registerSurface(TCI);
    const { ctx, calls } = ctxFor({ config: { autoIQ: false } });
    runCommand('surface', { action: 'iq', id: 'tci', seq: 1, asked: 'iq96', auto: true }, ctx);
    assert.strictEqual(calls[0].auto, false);
    const truthy = ctxFor({ config: { autoIQ: 'true' } });
    runCommand('surface', { action: 'iq', id: 'tci', seq: 2, asked: 'iq96' }, truthy.ctx);
    assert.strictEqual(truthy.calls[0].auto, false, 'a switch is true, not truthy');
});

t('a surface the operator has not chosen is refused without asking', () => {
    registerSurface(TCI);
    const { ctx, calls } = ctxFor({ chosen: 'midi' });
    const r = runCommand('surface', { action: 'iq', id: 'tci', seq: 3, asked: 'iq96' }, ctx);
    assert.deepStrictEqual(r, { seq: 3, outcome: 'refused', mode: null });
    assert.strictEqual(calls.length, 0);
});

t('withdrawing is allowed even when not chosen — it only takes a dialog away', () => {
    registerSurface(TCI);
    const { ctx, calls } = ctxFor({ chosen: 'off', reply: { outcome: 'withdrawn', mode: null } });
    const r = runCommand('surface', { action: 'iq', id: 'tci', seq: 5, asked: null }, ctx);
    assert.strictEqual(r.outcome, 'withdrawn');
    assert.strictEqual(calls[0].asked, null);
});

t('a later answer lands in the registry with the request\'s number', () => {
    registerSurface(TCI);
    const { ctx, calls } = ctxFor();
    runCommand('surface', { action: 'iq', id: 'tci', seq: 12, asked: 'iq96' }, ctx);
    calls[0].onSettle('declined', null);
    assert.deepStrictEqual(surfaceIQ('tci'), { seq: 12, outcome: 'declined', mode: null });
    calls[0].onSettle('switched', 'iq96');
    assert.deepStrictEqual(surfaceIQ('tci'), { seq: 12, outcome: 'switched', mode: 'iq96' });
});

t('the command refuses what it cannot act on', () => {
    const { ctx } = ctxFor();
    refuses(ERR.BAD_ARGS, () => runCommand('surface', { action: 'iq', id: 'tci', seq: 1, asked: 'iq96' }, ctx));
    registerSurface(TCI);
    refuses(ERR.BAD_ARGS, () => runCommand('surface', { action: 'iq', id: 'tci', asked: 'iq96' }, ctx));
    refuses(ERR.UNSUPPORTED, () => runCommand('surface', { action: 'iq', id: 'tci', seq: 1, asked: 'iq96' },
        { ...ctx, actions: {} }));
});

t('an unknown action names iq among the ones there are', () => {
    const { ctx } = ctxFor();
    const e = refuses(ERR.BAD_ARGS, () => runCommand('surface', { action: 'nope' }, ctx));
    assert.match(e.message, /\biq\b/);
});

// --- the topics ---------------------------------------------------------------

t('sdrcontrol carries the answer for a surface something else provides', () => {
    const snap = sdrControlSnapshot({
        controlSettings: { surface: 'tci', surfaces: { tci: { autoIQ: true } } },
        surfaceIQ: { seq: 2, outcome: 'switched', mode: 'iq96' },
    });
    assert.deepStrictEqual(snap.iq, { seq: 2, outcome: 'switched', mode: 'iq96' });
    assert.strictEqual(snap.config.autoIQ, true);
});

t('and nothing for a built-in one, or before there is an answer', () => {
    assert.strictEqual(sdrControlSnapshot({
        controlSettings: { surface: 'midi' }, surfaceIQ: { seq: 1, outcome: 'switched' },
    }).iq, null);
    assert.strictEqual(sdrControlSnapshot({ controlSettings: { surface: 'tci' } }).iq, null);
});

t('session lists the wide IQ this session may use', () => {
    assert.deepStrictEqual(sessionSnapshot({ allowedIQModes: ['iq48', 'iq96', 7] }).allowedIQModes,
        ['iq48', 'iq96']);
    assert.deepStrictEqual(sessionSnapshot({}).allowedIQModes, [], 'empty, not missing, until known');
});

// --- the samples, on their way out ---------------------------------------------
//
// IQ comes down the same audio port as sound. The wide presets arrive in
// packets of under 2 ms, and a message per packet is the trip's overhead paid
// hundreds of times a second — so they are joined, without disturbing a single
// sample or mixing two rates in one block.

/** Records what the joiner emits. */
function joined(minSec) {
    const out = [];
    const j = createBlockJoiner((pcm, frames, rate) => out.push({ pcm: Array.from(pcm), frames, rate }), minSec);
    return { j, out };
}

/** A packet of `frames` whose I counts up from `from` and Q counts down. */
const packet = (frames, from = 0) => [
    Float32Array.from({ length: frames }, (_, i) => from + i),
    Float32Array.from({ length: frames }, (_, i) => -(from + i)),
];

t('a 20 ms packet goes straight through', () => {
    const { j, out } = joined(0.02);
    j.push(packet(240), 240, 12000);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].frames, 240);
    assert.strictEqual(out[0].rate, 12000);
    assert.deepStrictEqual(out[0].pcm.slice(0, 4), [0, -0, 1, -1], 'I then Q');
});

t('short IQ packets are joined into 20 ms blocks, every sample in order', () => {
    const { j, out } = joined(0.02);
    // IQ 192: 20 ms is 3840 frames; packets of 350.
    let at = 0;
    for (let n = 0; n < 23; n++) { j.push(packet(350, at), 350, 192000); at += 350; }
    assert.ok(out.length >= 2, `${out.length} blocks`);
    for (const b of out) assert.ok(b.frames >= 3840, `a block of ${b.frames}`);
    j.flush();
    const all = out.flatMap((b) => b.pcm);
    assert.strictEqual(all.length, 23 * 350 * 2, 'nothing lost or doubled');
    for (let i = 0; i < 23 * 350; i++) {
        if (all[i * 2] !== i || all[i * 2 + 1] !== -i) throw new Error(`sample ${i} out of place`);
    }
});

t('a change of rate sends what is held before the first new packet', () => {
    const { j, out } = joined(0.02);
    j.push(packet(100), 100, 96000);
    j.push(packet(100, 100), 100, 192000);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].rate, 96000);
    assert.strictEqual(out[0].frames, 100);
    j.flush();
    assert.strictEqual(out[1].rate, 192000, 'no block mixes two rates');
});

t('a block handed out is never written again', () => {
    // It is posted to another process, and may still be on its way.
    const seen = [];
    const j = createBlockJoiner((pcm) => seen.push(pcm), 0.02);
    for (let n = 0; n < 30; n++) j.push(packet(350, n * 350), 350, 192000);
    const first = Array.from(seen[0]);
    for (let n = 0; n < 30; n++) j.push(packet(350, 99999), 350, 192000);
    assert.deepStrictEqual(Array.from(seen[0]), first);
});

t('mono is sent as two equal channels', () => {
    const { j, out } = joined(0.02);
    j.push([Float32Array.from([0.5, 0.25])], 2, 100);
    assert.deepStrictEqual(out[0].pcm, [0.5, 0.5, 0.25, 0.25]);
});

process.on('exit', () => console.log(`\n${pass} passed`));
