// admin.html — the Monitor tab's "Apply Auto-Calibration to Radiod".
//
// The calibration is stored as radiod's "reference" key: the front end's nominal clock
// (27 MHz for an RX888's Si5351, 38.4 MHz for a Hermes-Lite 2's crystal) times
// (1 + correction). radiod reads that key only from the hardware section, the one
// [global] "hardware =" names. The page used to find "reference" with a whole-file regex,
// so a config switched to an HL2 that still had its old [rx888] section read the RX888's
// 27 MHz against the HL2's 38.4 MHz nominal, and would have rewritten that inert line
// instead of the one radiod uses.
//
// admin.html is a plain browser page with no build step, so the functions under test are
// sliced out of the file that ships and run against stubs. Slicing by the names they
// define means a rename fails loudly here rather than quietly testing nothing.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const STATIC = path.join(__dirname, '..');

let pass = 0;
const t = (name, fn) => {
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
};
const tAsync = async (name, fn) => {
    try { await fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
};

/** Cut one declaration, starting at `opener`, out of `src`: it ends at the closing
 *  brace that is indented as it is. (Counting braces goes wrong at the first
 *  template inside a template.) */
function sliceBlock(src, opener, what) {
    const start = src.indexOf(opener);
    assert.ok(start >= 0, `${what}: "${opener}" not found`);
    const indent = src.slice(src.lastIndexOf('\n', start) + 1, start);
    assert.ok(/^ *$/.test(indent), `${what}: does not start its line`);
    const close = `\n${indent}}`;
    const end = src.indexOf(close, start);
    assert.ok(end > 0, `${what}: no closing brace`);
    return src.slice(start, end + close.length);
}

/** The inline <script> out of an HTML page. */
function inlineScript(file) {
    const html = fs.readFileSync(file, 'utf8');
    const blocks = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)];
    return blocks.map((m) => m[1]).join('\n');
}

/** One whole-line statement out of `src`, matched exactly. */
function sliceLine(src, re, what) {
    const m = src.match(re);
    assert.ok(m, `${what}: not found`);
    return m[0];
}

const ADMIN = inlineScript(path.join(STATIC, 'admin.html'));

// The calibration helpers, in the order the page defines them.
const HELPERS = [
    sliceLine(ADMIN, /^\s*const MAX_CALIBRATE = [^;\n]+;/m, 'MAX_CALIBRATE'),
    sliceBlock(ADMIN, 'const CALIBRATION_DEVICES', 'CALIBRATION_DEVICES') + ';',
    sliceBlock(ADMIN, 'function parseRadiodHz', 'parseRadiodHz'),
    sliceBlock(ADMIN, 'function radiodCalibrationTarget', 'radiodCalibrationTarget'),
    sliceBlock(ADMIN, 'function hl2RefIn', 'hl2RefIn'),
    sliceBlock(ADMIN, 'function calibrateToReference', 'calibrateToReference'),
    sliceBlock(ADMIN, 'function calibrationProblem', 'calibrationProblem'),
    sliceBlock(ADMIN, 'function setRadiodReference', 'setRadiodReference'),
].join('\n');

function helpers(extra = {}) {
    const ctx = { Math, isFinite, parseFloat, String, console, ...extra };
    vm.createContext(ctx);
    vm.runInContext(HELPERS, ctx);
    return ctx;
}

const H = helpers();
// A plain object of *this* realm, so deepStrictEqual can compare it.
const target = (text) => JSON.parse(JSON.stringify(H.radiodCalibrationTarget(text), (k, v) => (Number.isNaN(v) ? 'NaN' : v)));
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) < eps, `${msg || ''} ${a} vs ${b}`);

const RX888 = [
    '[global]',
    'hardware = rx888',
    'samprate = 12000',
    '',
    '[rx888]',
    'device = rx888',
    'samprate = 64800000',
    'reference = 27000270  # 10 ppm fast',
].join('\n');

const HL2 = [
    '[global]',
    'hardware = hl2',
    '',
    '[hl2]',
    'device = hl2',
    'reference = 38400384',
].join('\n');

// An RX888 config switched to an HL2, with the old section left behind -- and ahead.
const HL2_STALE_RX888 = [
    '[global]',
    'hardware = hl2',
    '',
    '[rx888]',
    'device = rx888',
    'reference = 27000000.000  # Auto-calibrated: 0 + 0',
    '',
    '[hl2]',
    'device = hl2',
].join('\n');

// =============================================================================
// parseRadiodHz
// =============================================================================

t('parseRadiodHz: plain numbers, decimals and exponents', () => {
    assert.strictEqual(H.parseRadiodHz('27000000'), 27e6);
    assert.strictEqual(H.parseRadiodHz(' 38400001.920 '), 38400001.92);
    assert.strictEqual(H.parseRadiodHz('2.7e7'), 27e6);
});

t('parseRadiodHz: the k/m/g suffixes radiod accepts', () => {
    near(H.parseRadiodHz('38.4m'), 38.4e6, 1e-6);
    near(H.parseRadiodHz('27M'), 27e6, 1e-6);
    near(H.parseRadiodHz('27000k'), 27e6, 1e-6);
});

t('parseRadiodHz: anything else is NaN, not a partial number', () => {
    for (const bad of ['', 'abc', '27 MHz', '27000000x', '1.2.3']) {
        assert.ok(Number.isNaN(H.parseRadiodHz(bad)), JSON.stringify(bad));
    }
});

// =============================================================================
// radiodCalibrationTarget
// =============================================================================

t('target: an RX888 reads against 27 MHz', () => {
    const tg = target(RX888);
    assert.strictEqual(tg.section, 'rx888');
    assert.strictEqual(tg.device, 'rx888');
    assert.strictEqual(tg.nominal, 27e6);
    assert.strictEqual(tg.referenceLine, 7);
    near(tg.calibrate, 1e-5, 1e-12);
});

t('target: an HL2 reads against its 38.4 MHz crystal', () => {
    const tg = target(HL2);
    assert.strictEqual(tg.device, 'hl2');
    assert.strictEqual(tg.label, 'Hermes-Lite 2');
    assert.strictEqual(tg.nominal, 38.4e6);
    near(tg.calibrate, 1e-5, 1e-12);
});

t('target: no hardware key means [rx888], as radiod defaults', () => {
    const tg = target('[rx888]\nreference = 27000000\n');
    assert.strictEqual(tg.section, 'rx888');
    assert.strictEqual(tg.nominal, 27e6);
    assert.strictEqual(tg.calibrate, 0);
});

t('target: the device key, not the section name, decides the driver', () => {
    const tg = target('[global]\nhardware = shack\n[shack]\ndevice = hl2\nreference = 38400384\n');
    assert.strictEqual(tg.section, 'shack');
    assert.strictEqual(tg.device, 'hl2');
    near(tg.calibrate, 1e-5, 1e-12);
});

t('target: a reference in a section radiod does not read is ignored', () => {
    // The bug: this used to read 27 MHz against the HL2 nominal, about -297000 ppm.
    const tg = target(HL2_STALE_RX888);
    assert.strictEqual(tg.device, 'hl2');
    assert.strictEqual(tg.sectionFound, true);
    assert.strictEqual(tg.referenceLine, -1, 'the [rx888] line is not the HL2\'s');
    assert.strictEqual(tg.calibrate, 0);
});

t('target: a reference in [global] is ignored too', () => {
    const tg = target('[global]\nhardware = hl2\nreference = 27000000\n[hl2]\ndevice = hl2\n');
    assert.strictEqual(tg.referenceLine, -1);
    assert.strictEqual(tg.calibrate, 0);
});

t('target: commented-out lines do not count; inline comments are stripped', () => {
    const tg = target('[global]\nhardware = hl2\n[hl2]\n# reference = 38500000\nreference = 38400384 # fast\n');
    assert.strictEqual(tg.referenceLine, 4);
    near(tg.calibrate, 1e-5, 1e-12);
});

t('target: section and key names are case-insensitive, as radiod reads them', () => {
    const tg = target('[GLOBAL]\nHardware = HL2\n[Hl2]\nDevice = HL2\nReference = 38400384\n');
    assert.strictEqual(tg.device, 'hl2');
    assert.strictEqual(tg.referenceLine, 4);
    near(tg.calibrate, 1e-5, 1e-12);
});

t('target: the last reference in the section is the one radiod uses', () => {
    const tg = target('[global]\nhardware = hl2\n[hl2]\nreference = 38400000\nreference = 38400384\n');
    assert.strictEqual(tg.referenceLine, 4);
    near(tg.calibrate, 1e-5, 1e-12);
});

t('target: a suffixed reference reads as a frequency', () => {
    const tg = target('[global]\nhardware = hl2\n[hl2]\nreference = 38.4m\n');
    near(tg.calibrate, 0, 1e-15);
});

t('target: an unknown driver has no nominal and no calibration', () => {
    const tg = target('[global]\nhardware = airspy\n[airspy]\nreference = 27000270\n');
    assert.strictEqual(tg.device, 'airspy');
    assert.strictEqual(tg.nominal, null);
    assert.strictEqual(tg.calibrate, 0);
});

t('target: no hardware section at all', () => {
    const tg = target('[global]\nhardware = hl2\n');
    assert.strictEqual(tg.sectionFound, false);
    assert.strictEqual(tg.headerLine, -1);
    assert.strictEqual(tg.referenceLine, -1);
});

t('target: the nominal is not left behind by an earlier parse', () => {
    // The old page kept the nominal in a global that each parse overwrote.
    target(HL2);
    assert.strictEqual(target(RX888).nominal, 27e6);
    assert.strictEqual(target(HL2).nominal, 38.4e6);
});

// ref-in: what an HL2's ADC clock is locked to, read as hermeslite2's hl2.c reads it.
const hl2With = (refIn, reference = '38400000') =>
    `[global]\nhardware = hl2\n[hl2]\ndevice = hl2\nref-in = ${refIn}\nreference = ${reference}\n`;

t('target: an HL2 without ref-in runs from its crystal', () => {
    assert.strictEqual(target(HL2).refIn, 'crystal');
});

t('target: ref-in spellings the driver accepts', () => {
    const cases = {
        '10m': '10m', '10': '10m', '10MHz': '10m', '10M': '10m',
        '76.8m': '76.8m', '76.8': '76.8m', '76.8M': '76.8m',
        crystal: 'crystal', off: 'crystal', Internal: 'crystal',
    };
    for (const [value, want] of Object.entries(cases)) {
        assert.strictEqual(target(hl2With(value)).refIn, want, value);
    }
});

t('target: a ref-in the driver rejects is null, with the value kept for the message', () => {
    const tg = target(hl2With('gps'));
    assert.strictEqual(tg.refIn, null);
    assert.strictEqual(tg.refInValue, 'gps');
});

t('target: ref-in counts only in an HL2\'s own section', () => {
    // An RX888 has no such key; and an HL2 reads it from its section only.
    assert.strictEqual(target('[global]\nhardware = rx888\n[rx888]\nref-in = 10m\n').refIn, 'crystal');
    assert.strictEqual(target('[global]\nhardware = hl2\nref-in = 10m\n[hl2]\ndevice = hl2\n').refIn, 'crystal');
    assert.strictEqual(target('[global]\nhardware = hl2\n[rx888]\nref-in = 10m\n[hl2]\n').refIn, 'crystal');
});

// =============================================================================
// calibrateToReference
// =============================================================================

t('calibrateToReference: round-trips with the target\'s reading, per front end', () => {
    for (const [text, nominal] of [[RX888, 27e6], [HL2, 38.4e6]]) {
        const tg = H.radiodCalibrationTarget(text);
        near(H.calibrateToReference(tg.calibrate, tg.nominal), tg.referenceHz, 1e-6);
        assert.strictEqual(H.calibrateToReference(0, nominal), nominal);
    }
});

// =============================================================================
// calibrationProblem
// =============================================================================

const problem = (text, delta) => H.calibrationProblem(H.radiodCalibrationTarget(text), delta);

t('problem: a sensible correction on either front end is fine', () => {
    assert.strictEqual(problem(RX888, 5e-8), null);
    assert.strictEqual(problem(HL2, -5e-8), null);
    assert.strictEqual(problem(HL2_STALE_RX888, 5e-8), null, 'the stale [rx888] line does not get in the way');
});

t('problem: an unknown driver is refused, not given a 27 MHz guess', () => {
    const p = problem('[global]\nhardware = airspy\n[airspy]\n', 5e-8);
    assert.ok(p && p.includes('airspy'), p);
});

t('problem: no hardware section is refused', () => {
    const p = problem('[global]\nhardware = hl2\n', 5e-8);
    assert.ok(p && p.includes('[hl2]'), p);
});

t('problem: an unreadable reference is refused', () => {
    const p = problem('[global]\nhardware = hl2\n[hl2]\nreference = fast\n', 5e-8);
    assert.ok(p && p.includes('38400000'), p);
});

t('problem: a reference meant for another radio is named as such', () => {
    // An RX888's 27 MHz in the HL2's own section.
    const p = problem('[global]\nhardware = hl2\n[hl2]\nreference = 27000000\n', 5e-8);
    assert.ok(p, 'refused');
    assert.ok(p.includes('different radio'), p);
    assert.ok(p.includes('reference = 38400000'), p);
});

t('problem: a total beyond 100 ppm is refused as a misidentified signal', () => {
    const p = problem(HL2, 1e-4);
    assert.ok(p && p.includes('misidentified'), p);
    assert.strictEqual(problem(HL2, NaN) !== null, true);
});

t('problem: an HL2 locked to 10 MHz has nothing to calibrate', () => {
    const p = problem(hl2With('10m'), 5e-8);
    assert.ok(p && p.includes('nothing to calibrate'), p);
    assert.ok(p.includes('leave reference at 38400000'), p);
    // With no reference line at all it is the same answer.
    const q = problem('[global]\nhardware = hl2\n[hl2]\nref-in = 10m\n', 5e-8);
    assert.ok(q && q.includes('leave reference at 38400000'), q);
});

t('problem: a crystal calibration left in place under a 10 MHz lock is called out', () => {
    // The driver applies reference whatever the clock source, so this would put the
    // receiver 0.26 ppm off even though the clock itself is exact.
    const p = problem(hl2With('10m', '38400010'), 5e-8);
    assert.ok(p && p.includes('should be 38400000, not 38400010'), p);
});

t('problem: an HL2 clocked from another HL2 can be calibrated', () => {
    assert.strictEqual(problem(hl2With('76.8m'), 5e-8), null);
});

t('problem: a ref-in radiod will not start with is named', () => {
    const p = problem(hl2With('gps'), 5e-8);
    assert.ok(p && p.includes('ref-in = gps') && p.includes('crystal, 10m or 76.8m'), p);
});

t('problem: just inside the limit is allowed', () => {
    // HL2 sits at +10 ppm; adding +89 ppm stays under 100.
    assert.strictEqual(problem(HL2, 89e-6), null);
});

// =============================================================================
// setRadiodReference
// =============================================================================

t('set: replaces the hardware section\'s line, keeping its indent', () => {
    const text = '[global]\nhardware = hl2\n[hl2]\n  reference = 38400384  # Auto-calibrated: old\n';
    const out = H.setRadiodReference(text, 38400001.92, 'new');
    assert.strictEqual(out, '[global]\nhardware = hl2\n[hl2]\n  reference = 38400001.920  # new\n');
});

t('set: adds a line under the header when the section has none', () => {
    const out = H.setRadiodReference(HL2_STALE_RX888, 38400001.92, 'added');
    const lines = out.split('\n');
    assert.strictEqual(lines[lines.indexOf('[hl2]') + 1], 'reference = 38400001.920  # added');
    assert.ok(out.includes('reference = 27000000.000  # Auto-calibrated: 0 + 0'), 'the [rx888] line is untouched');
    assert.strictEqual(H.radiodCalibrationTarget(out).referenceHz, 38400001.92, 'and radiod would read the new one');
});

t('set: leaves every other line alone', () => {
    const out = H.setRadiodReference(RX888, 27000135, 'c');
    const before = RX888.split('\n');
    const after = out.split('\n');
    assert.strictEqual(after.length, before.length);
    after.forEach((line, i) => { if (i !== 7) assert.strictEqual(line, before[i], `line ${i}`); });
});

t('set: repeated runs do not pile up comments', () => {
    let text = HL2;
    for (let i = 0; i < 3; i++) text = H.setRadiodReference(text, 38400000 + i, `run ${i}`);
    assert.strictEqual(text.match(/reference/g).length, 1);
    assert.ok(text.endsWith('reference = 38400002.000  # run 2'));
});

t('set: no hardware section gives null, not a line somewhere else', () => {
    assert.strictEqual(H.setRadiodReference('[global]\nhardware = hl2\n', 38.4e6, 'x'), null);
});

// =============================================================================
// showAutoCalibrationModal / applyAutoCalibration, end to end against stubs
// =============================================================================

// 10 one-minute points at -0.5 Hz on 10 MHz: -0.05 ppm slow, so a +0.05 ppm correction.
const FREQ_REF = { enabled: true, expected_frequency: 10e6, detected_frequency: 10e6 - 0.5 };
const HISTORY = { history: Array.from({ length: 10 }, () => ({ frequency_offset: -0.5, snr: 30 })) };

function pageSandbox(radiodConfig, { confirms = () => true } = {}) {
    const els = {};
    const el = (id) => (els[id] = els[id] || { id, innerHTML: '', value: '', style: {}, disabled: false, focus() {} });
    const alerts = [];
    const ctx = {
        ...helpers(),
        Math, isFinite, parseFloat, String, Promise, console,
        document: { getElementById: (id) => el(id) },
        showAlert: (msg, kind) => alerts.push({ msg, kind }),
        confirm: (msg) => confirms(msg),
        setTimeout: (fn) => fn(),
        authenticatedFetch: async (url) => {
            const body = {
                '/api/frequency-reference': FREQ_REF,
                '/api/frequency-reference/history/minute': HISTORY,
                '/admin/radiod-config': { config: radiodConfig },
            }[url];
            assert.ok(body, 'unexpected fetch ' + url);
            return { ok: true, status: 200, json: async () => body };
        },
        closeAutoCalibrationModal: () => {},
        switchTab: () => {},
        radiodEditingEnabled: true,
        enableRadiodEditing: () => {},
        updateRadiodSamprateWarning: () => {},
        saveRadiodConfigAndRestart: async () => { throw new Error('must not restart in tests'); },
        currentRadiodConfig: '',
    };
    vm.createContext(ctx);
    vm.runInContext([
        HELPERS,
        sliceLine(ADMIN, /^\s*let calculatedCalibrationValue = null;/m, 'calculatedCalibrationValue'),
        sliceLine(ADMIN, /^\s*let calibrationData = null;/m, 'calibrationData'),
        sliceBlock(ADMIN, 'async function showAutoCalibrationModal', 'showAutoCalibrationModal'),
        sliceBlock(ADMIN, 'async function applyAutoCalibration', 'applyAutoCalibration'),
    ].join('\n'), ctx);
    el('radiodConfigEditor').value = radiodConfig;
    ctx._els = els;
    ctx._alerts = alerts;
    ctx._errors = () => alerts.filter((a) => a.kind === 'error').map((a) => a.msg);
    return ctx;
}

(async () => {
    await tAsync('modal: an HL2 preview is in 38.4 MHz terms', async () => {
        const s = pageSandbox(HL2);
        await s.showAutoCalibrationModal();
        assert.deepStrictEqual(s._errors(), []);
        assert.strictEqual(s._els.autoCalibrationModal.style.display, 'block');
        const html = s._els.autoCalibrationContent.innerHTML;
        // +10 ppm existing, +0.05 ppm more: 38.4e6 * (1 + 10.05e-6) = 38400385.92
        assert.ok(html.includes('reference = 38400384.000'), 'existing reference shown');
        assert.ok(html.includes('reference = 38400385.920'), 'new reference shown');
        assert.ok(html.includes('Hermes-Lite 2 nominal 38.4 MHz'), 'nominal named');
        assert.ok(html.includes('reference = 38400000</code>'), 'reset tip uses the HL2 nominal');
    });

    await tAsync('modal: an RX888 preview is still in 27 MHz terms', async () => {
        const s = pageSandbox(RX888);
        await s.showAutoCalibrationModal();
        const html = s._els.autoCalibrationContent.innerHTML;
        // 27e6 * (1 + 10.05e-6) = 27000271.35
        assert.ok(html.includes('reference = 27000271.350'), html.match(/reference = [\d.]+/g));
        assert.ok(html.includes('RX888 nominal 27.0 MHz'));
    });

    await tAsync('modal: a 27 MHz reference in the HL2 section is refused before the preview', async () => {
        const s = pageSandbox('[global]\nhardware = hl2\n[hl2]\nreference = 27000000\n');
        await s.showAutoCalibrationModal();
        const errors = s._errors();
        assert.strictEqual(errors.length, 1);
        assert.ok(errors[0].includes('different radio'), errors[0]);
        assert.notStrictEqual(s._els.autoCalibrationModal && s._els.autoCalibrationModal.style.display, 'block');
    });

    await tAsync('modal: an HL2 locked to 10 MHz is refused before the preview', async () => {
        const s = pageSandbox(hl2With('10m'));
        await s.showAutoCalibrationModal();
        const errors = s._errors();
        assert.strictEqual(errors.length, 1);
        assert.ok(errors[0].includes('locked to a 10 MHz reference'), errors[0]);
        assert.notStrictEqual(s._els.autoCalibrationModal && s._els.autoCalibrationModal.style.display, 'block');
    });

    await tAsync('modal: an HL2 clocked from another HL2 is previewed, with a note saying so', async () => {
        const s = pageSandbox(hl2With('76.8m'));
        await s.showAutoCalibrationModal();
        assert.deepStrictEqual(s._errors(), []);
        const html = s._els.autoCalibrationContent.innerHTML;
        assert.ok(html.includes('Clock from another HL2'), 'note shown');
        assert.ok(html.includes('ref-in = 76.8m'), 'with the setting it is about');
    });

    await tAsync('modal: no clock-source note on a crystal-clocked HL2 or an RX888', async () => {
        for (const config of [HL2, RX888]) {
            const s = pageSandbox(config);
            await s.showAutoCalibrationModal();
            assert.ok(!s._els.autoCalibrationContent.innerHTML.includes('Clock from another HL2'));
        }
    });

    await tAsync('modal: the sign explanation no longer claims the oscillator is sped up', async () => {
        const s = pageSandbox(HL2);
        await s.showAutoCalibrationModal();
        const html = s._els.autoCalibrationContent.innerHTML;
        assert.ok(!html.includes('speed the oscillator up'));
        assert.ok(html.includes("the reference is the clock's true frequency") || html.includes("The reference is the clock's true frequency"));
    });

    await tAsync('modal: an unreadable radiod config stops rather than guessing a nominal', async () => {
        const s = pageSandbox(HL2);
        s.authenticatedFetch = async (url) => (url === '/admin/radiod-config'
            ? { ok: false, status: 500, json: async () => ({}) }
            : { ok: true, status: 200, json: async () => (url.endsWith('minute') ? HISTORY : FREQ_REF) });
        await s.showAutoCalibrationModal();
        assert.ok(s._errors().some((e) => e.includes('radiod config')), s._errors());
        assert.notStrictEqual(s._els.autoCalibrationModal && s._els.autoCalibrationModal.style.display, 'block');
    });

    await tAsync('apply: writes the HL2 section and leaves the stale [rx888] line alone', async () => {
        // Accept everything except "save & restart now".
        const s = pageSandbox(HL2_STALE_RX888, { confirms: (msg) => !msg.includes('save and restart') });
        await s.showAutoCalibrationModal();
        assert.deepStrictEqual(s._errors(), []);
        await s.applyAutoCalibration();
        assert.deepStrictEqual(s._errors(), []);
        const out = s._els.radiodConfigEditor.value;
        assert.ok(out.includes('reference = 27000000.000  # Auto-calibrated: 0 + 0'), '[rx888] untouched');
        const tg = H.radiodCalibrationTarget(out);
        assert.ok(tg.referenceLine > out.split('\n').indexOf('[hl2]'), 'new line is in [hl2]');
        // 38.4e6 * (1 + 0.05e-6) = 38400001.92
        assert.strictEqual(tg.referenceHz, 38400001.92);
    });

    await tAsync('apply: replaces an existing RX888 reference cumulatively', async () => {
        const s = pageSandbox(RX888, { confirms: (msg) => !msg.includes('save and restart') });
        await s.showAutoCalibrationModal();
        await s.applyAutoCalibration();
        assert.deepStrictEqual(s._errors(), []);
        const out = s._els.radiodConfigEditor.value;
        assert.strictEqual(out.match(/^reference/gm).length, 1);
        assert.strictEqual(H.radiodCalibrationTarget(out).referenceHz, 27000271.35);
    });

    await tAsync('apply: re-checks the editor text, which may have changed since the preview', async () => {
        const s = pageSandbox(HL2, { confirms: (msg) => !msg.includes('save and restart') });
        await s.showAutoCalibrationModal();
        // The user breaks the reference by hand before applying.
        s._els.radiodConfigEditor.value = '[global]\nhardware = hl2\n[hl2]\nreference = 27000000\n';
        await s.applyAutoCalibration();
        assert.ok(s._errors().some((e) => e.startsWith('Refusing to apply') && e.includes('different radio')), s._errors());
        assert.strictEqual(s._els.radiodConfigEditor.value, '[global]\nhardware = hl2\n[hl2]\nreference = 27000000\n', 'unchanged');
    });

    await tAsync('apply: a 10 MHz lock added in the editor after the preview is refused', async () => {
        const s = pageSandbox(HL2, { confirms: (msg) => !msg.includes('save and restart') });
        await s.showAutoCalibrationModal();
        s._els.radiodConfigEditor.value = hl2With('10m');
        await s.applyAutoCalibration();
        assert.ok(s._errors().some((e) => e.startsWith('Refusing to apply') && e.includes('10 MHz')), s._errors());
        assert.strictEqual(s._els.radiodConfigEditor.value, hl2With('10m'), 'unchanged');
    });

    // ---- a Web-888: GPS corrects its clock, and it has one sample rate
    const WEB888 = '[global]\nhardware = web888\n[web888]\ndevice = web888\nsamprate = 64800000\n';

    t('a Web-888 is not calibrated here, and the message says why', () => {
        const tg = H.radiodCalibrationTarget(WEB888);
        assert.strictEqual(tg.device, 'web888');
        const why = H.calibrationProblem(tg, 1e-6);
        assert.ok(/Web-888/.test(why) && /GPS/.test(why), why);
    });

    t('sample rate: a Web-888 is fixed at 64.8 MSPS, with no switch to 129.6', () => {
        const src = fs.readFileSync(path.join(STATIC, 'admin.html'), 'utf8');
        const ctx = {};
        vm.createContext(ctx);
        vm.runInContext(src.match(/const RATE_HALF = .*/)[0].replace('const', 'var') + '\n'
            + src.match(/const RATE_FULL = .*/)[0].replace('const', 'var') + '\n'
            + src.match(/const FIXED_RATES = .*/)[0].replace('const', 'var') + '\n'
            + ['radiodFrontendDevice', 'readRx888Samprate', 'radiodToggleTarget']
                .map((n) => sliceBlock(src, `function ${n}(`, n)).join('\n'), ctx);
        const rx = '[global]\nhardware = rx888\n[rx888]\nsamprate = 64800000\n';
        assert.strictEqual(ctx.FIXED_RATES[ctx.radiodFrontendDevice(WEB888)], 64800000);
        assert.strictEqual(ctx.radiodToggleTarget(WEB888), null);
        assert.strictEqual(ctx.radiodToggleTarget(WEB888 + '[rx888]\nsamprate = 64800000\n'), null, 'an unused [rx888]');
        assert.strictEqual(ctx.FIXED_RATES[ctx.radiodFrontendDevice(rx)], undefined);
        assert.strictEqual(ctx.radiodToggleTarget(rx), 129600000);
    });

    console.log(`\n${pass} passed${process.exitCode ? ', some FAILED' : ''}`);
})();
