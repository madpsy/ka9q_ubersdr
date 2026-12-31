// gpsdo-receiver.js — the GPSDO receiver dropdown shared by the setup wizard and
// admin's GPSDO tab.
//
// Run as shipped, in a sandbox with a stub DOM, fetch and EventSource. Pinned:
//
//   * **The detected receiver comes preselected**, from the health payload, and
//     both receivers are always offered.
//   * **Configure sends the chosen one's frequency**: 10 MHz for a Hermes-Lite 2,
//     27 MHz for an RX888, saved, then output 1 enabled.
//   * **The status line judges against this receiver**, not against 27 MHz.
//   * **A server too old to send presets** still gets them all, the RX888 first.
//   * **Both pages carry the elements** the script is handed.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const STATIC = path.join(__dirname, '..');
const SOURCE = fs.readFileSync(path.join(STATIC, 'gpsdo-receiver.js'), 'utf8');

let pass = 0;
let chain = Promise.resolve();
const t = (name, fn) => {
    chain = chain.then(async () => {
        try { await fn(); console.log('ok    ' + name); pass++; }
        catch (e) { console.log('FAIL  ' + name + '\n      ' + (process.env.STACK ? e.stack : e.message)); process.exitCode = 1; }
    });
};

function el() {
    return {
        textContent: '', title: '', disabled: false, value: '', innerHTML: '',
        style: {}, children: [],
        appendChild(c) { this.children.push(c); },
    };
}

// A fresh page: the script loaded, a stub for each element, and a record of
// what was posted and of the status stream.
function page() {
    const posted = [];
    const streams = [];
    class EventSource {
        constructor(url) { this.url = url; this.closed = false; streams.push(this); }
        close() { this.closed = true; }
    }
    const window = {};
    const ctx = {
        window,
        document: { createElement: () => el() },
        EventSource,
        setTimeout: () => 0,
        fetch: async (url, opts) => {
            posted.push({ url, body: JSON.parse(opts.body) });
            return { json: async () => ({ ok: true }) };
        },
    };
    vm.createContext(ctx);
    vm.runInContext(SOURCE, ctx);
    const els = { select: el(), button: el(), status: el(), message: el(), blink: el() };
    // A <select>'s value only takes an option that exists, as in a browser.
    let value = '';
    Object.defineProperty(els.select, 'value', {
        get: () => value,
        set: (v) => { if (els.select.children.some((o) => o.value === v)) value = v; },
    });
    return { G: window.GPSDOReceiver, els, posted, streams };
}

const HEALTH_HL2 = {
    receiver: { id: 'hl2', label: 'Hermes-Lite 2', frequency_hz: 10000000 },
    presets: [
        { id: 'rx888', label: 'RX888 Mk II', frequency_hz: 27000000 },
        { id: 'hl2', label: 'Hermes-Lite 2', frequency_hz: 10000000 },
    ],
};

const settle = () => new Promise((r) => setImmediate(r));

t('an HL2 comes preselected, with both receivers on offer', () => {
    const { G, els } = page();
    G.mount({ ...els, health: HEALTH_HL2 });
    assert.deepStrictEqual(els.select.children.map((o) => o.value), ['rx888', 'hl2']);
    assert.strictEqual(els.select.value, 'hl2');
    assert.match(els.select.children[1].textContent, /Hermes-Lite 2 \(10 MHz\) — this receiver/);
    assert.strictEqual(els.button.textContent, '⚙️ Configure for Hermes-Lite 2');
});

t('Configure sets 10 MHz for the HL2, saved, then enables the output', async () => {
    const { G, els, posted } = page();
    G.mount({ ...els, health: HEALTH_HL2 });
    els.button.onclick();
    await settle(); await settle(); await settle();
    assert.deepStrictEqual(posted.map((p) => p.url), ['/gpsdo/config/frequency', '/gpsdo/config/output1']);
    assert.deepStrictEqual(posted[0].body, { frequency_hz: 10000000, save: true });
    assert.deepStrictEqual(posted[1].body, { enabled: true });
    assert.match(els.message.textContent, /Configured for the Hermes-Lite 2 — 10 MHz/);
});

t('choosing the other receiver configures that one', async () => {
    const { G, els, posted } = page();
    G.mount({ ...els, health: HEALTH_HL2 });
    els.select.value = 'rx888';
    els.select.onchange();
    assert.strictEqual(els.button.textContent, '⚙️ Configure for RX888 Mk II');
    els.button.onclick();
    await settle(); await settle(); await settle();
    assert.deepStrictEqual(posted[0].body, { frequency_hz: 27000000, save: true });
});

t('the status line judges against this receiver', () => {
    const { G, els, streams } = page();
    G.mount({ ...els, health: HEALTH_HL2 });
    assert.strictEqual(streams[0].url, '/gpsdo/events');
    const send = (ds) => streams[0].onmessage({ data: JSON.stringify({ device_status: ds }) });

    send({ frequency_hz: 10000000, output1_enabled: true });
    assert.strictEqual(els.status.textContent, '10 MHz · ✅ output enabled');
    assert.strictEqual(els.status.style.color, '#2e7d32');
    assert.strictEqual(els.button.style.opacity, '0.5', 'already done, so the button is dimmed');

    send({ frequency_hz: 27000000, output1_enabled: true });
    assert.strictEqual(els.status.textContent, '27 MHz · ✅ output enabled · the Hermes-Lite 2 needs 10 MHz');
    assert.strictEqual(els.status.style.color, '#b71c1c');
    assert.strictEqual(els.button.style.opacity, '1');
});

t('close() ends the status stream', () => {
    const { G, els, streams } = page();
    G.mount({ ...els, health: HEALTH_HL2 }).close();
    assert.strictEqual(streams[0].closed, true);
});

t('with no presets from the server, all are offered and the RX888 is chosen', () => {
    const { G, els } = page();
    G.mount({ ...els, health: { enabled: true } });
    assert.deepStrictEqual(els.select.children.map((o) => o.value), ['rx888', 'hl2', 'web888']);
    assert.strictEqual(els.select.value, 'rx888');
    G.mount({ ...els, health: null });
    assert.strictEqual(els.select.value, 'rx888');
});

t('both pages have the elements they hand it, and load it', () => {
    const wizard = fs.readFileSync(path.join(STATIC, 'setup-wizard.html'), 'utf8');
    for (const id of ['gpsdo-receiver-select', 'gpsdo-configure-btn', 'gpsdo-blink-btn', 'gpsdo-config-status', 'gpsdo-action-msg']) {
        assert.ok(wizard.includes(`id="${id}"`), `wizard #${id}`);
    }
    assert.ok(wizard.indexOf('gpsdo-receiver.js') < wizard.indexOf('setup-wizard.js'), 'wizard loads it first');
    const admin = fs.readFileSync(path.join(STATIC, 'admin.html'), 'utf8');
    for (const id of ['gpsdoReceiverSelect', 'gpsdoConfigureBtn', 'gpsdoReceiverStatus', 'gpsdoReceiverMsg']) {
        assert.ok(admin.includes(`id="${id}"`), `admin #${id}`);
    }
    assert.ok(admin.includes('<script src="gpsdo-receiver.js"></script>'), 'admin loads it');
});

chain.then(() => {
    if (!process.exitCode) console.log(`all ${pass} gpsdo receiver tests passed`);
});
