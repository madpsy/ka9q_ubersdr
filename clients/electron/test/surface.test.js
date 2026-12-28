// The TCI server's client, onto the page: the receiver window's half of it.
//
// tciserver.test.js covers what a client said and what it is told. What is left
// is the wiring in receiver-preload.js — which of the page's commands a tune
// becomes, what the server hears back and in what order, and a page too old to
// have an IQ VFO to move.
//
// The real preload and the real server, between a client and a page that are
// both this file. The main process between them only passes messages on, so here
// that is a function call.

const assert = require('assert');
const Module = require('module');
const { TciServer } = require('../tciserver.js');

let pass = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

const PRELOAD = require.resolve('../receiver-preload.js');

/** A window with SDC on 96 kHz of IQ centred on 14.050 MHz. */
async function openWindow({ capabilities = ['tune', 'surfaceiq', 'iqtune'] } = {}) {
    const commands = [];
    const subscriptions = [];
    const topics = {};
    const main = {};
    const page = { center: 14050000, offset: 0, mode: 'usb', fail: false, hold: null };
    const state = () => ({
        vfo: '1', frequency: page.center + page.offset, offset: page.offset, mode: page.mode, span: 96000, running: true,
    });

    const client = {
        on: (topic, fn) => { topics[topic] = fn; },
        describe: () => ({ capabilities, receiver: { name: 'Test' } }),
        hello: () => Promise.resolve(),
        subscribe: (list) => {
            subscriptions.push(list);
            // As the page does: one unknown topic refuses the lot.
            if (list.includes('iqvfo') && !capabilities.includes('iqtune')) return Promise.reject(new Error('no live topic'));
            return Promise.resolve(list.includes('iqvfo') ? { iqvfo: state() } : {});
        },
        command: async (name, args) => {
            commands.push([name, args]);
            if (name !== 'iqtune') return {};
            if (page.fail) throw new Error('not in an IQ mode');
            if (args.center != null) page.center = args.center;
            if (args.frequency != null) page.offset = args.frequency - page.center;
            if (args.mode) page.mode = args.mode;
            const reply = state();
            if (page.hold) await page.hold;
            return reply;
        },
    };

    let server = null;
    const electron = {
        contextBridge: { exposeInMainWorld() {} },
        ipcRenderer: {
            on: (channel, fn) => { main[channel] = fn; },
            send: (channel, arg) => {
                if (channel === 'surface:update' && server) server.update(arg);
            },
            postMessage() {}, sendSync: () => null, invoke: () => Promise.resolve(null),
        },
    };

    globalThis.window = { addEventListener() {} };
    globalThis.location = { pathname: '/v2/' };
    globalThis.localStorage = { length: 0, key: () => null, getItem: () => null, setItem() {} };

    const load = Module._load;
    Module._load = function stub(request, ...rest) {
        if (request === 'electron') return electron;
        if (request === './ui/bridgeClient.cjs') return { createClient: () => client };
        return load.call(this, request, ...rest);
    };
    try {
        delete require.cache[PRELOAD];
        require(PRELOAD);
    } finally {
        Module._load = load;
    }

    server = new TciServer({ onControl: (patch) => main['surface:control'](null, patch), defer: (fn) => { fn(); return () => {}; } });
    server.server = { fake: true };
    const sent = [];
    const conn = { socket: { writableLength: 0 }, text: (s) => { sent.push(s); }, binary() {}, close() {} };
    server.accept(conn);

    topics.announce();
    await settle();
    topics.sdrcontrol({ surface: 'tci', running: true, config: {} });
    topics.tuning({ frequency: 14050000, mode: 'usb' });
    server.onText(conn, 'iq_samplerate:96000;iq_start:0;');
    topics.tuning({ frequency: 14050000, mode: 'iq96' });
    await settle();
    commands.length = 0;
    sent.length = 0;

    return {
        page, commands, sent, subscriptions, server,
        /** The client says something, and everything it leads to happens. */
        async says(text) { server.onText(conn, text); await settle(); },
        /** The operator moves the page's own VFO. */
        async drag(offset) { page.offset = offset; topics.iqvfo(state()); await settle(); },
        report: () => topics.iqvfo(state()),
        tuned: () => commands.filter(([n]) => n === 'iqtune' || n === 'tune'),
    };
}

t('a click in the client moves the page\'s IQ VFO, and the receiver stays', async () => {
    const w = await openWindow();
    await w.says('vfo:0,0,14032000;');
    assert.deepStrictEqual(w.tuned(), [['iqtune', { frequency: 14032000 }]]);
    assert.deepStrictEqual(w.sent, ['vfo:0,0,14032000;']);
    await w.says('modulation:0,cw;');
    assert.deepStrictEqual(w.tuned()[1], ['iqtune', { mode: 'cwu' }]);
});

t('the page\'s IQ VFO moves the client\'s, and nothing comes back', async () => {
    const w = await openWindow();
    await w.drag(-18000);
    assert.deepStrictEqual(w.sent, ['vfo:0,0,14032000;']);
    assert.deepStrictEqual(w.tuned(), []);
});

t('a new centre and the VFO go to the page together', async () => {
    const w = await openWindow();
    await w.says('vfo:0,0,14032000;');
    await w.says('dds:0,14040000;');
    assert.deepStrictEqual(w.tuned()[1], ['iqtune', { frequency: 14032000, center: 14040000 }]);
    assert.strictEqual(w.page.offset, -8000, 'still on the signal');
});

t('the page\'s word on an older click is not passed on over a newer one', async () => {
    const w = await openWindow();
    let release;
    w.page.hold = new Promise((resolve) => { release = resolve; });
    await w.says('vfo:0,0,14032000;');
    w.report();                         // the topic, before the reply
    await w.says('vfo:0,0,14033000;');
    release();
    await settle();
    assert.deepStrictEqual(w.sent, ['vfo:0,0,14032000;', 'vfo:0,0,14033000;']);
});

t('a click the page refuses is taken back', async () => {
    const w = await openWindow();
    w.page.fail = true;
    await w.says('vfo:0,0,14032000;');
    assert.deepStrictEqual(w.sent, ['vfo:0,0,14032000;', 'vfo:0,0,14050000;']);
    // But a retune still reaches the receiver, by the way that needs no IQ.
    await w.says('vfo:0,0,7030000;');
    assert.deepStrictEqual(w.tuned().pop(), ['tune', { frequency: 7030000 }]);
});

t('a page without the command is asked for nothing it has not got', async () => {
    const w = await openWindow({ capabilities: ['tune', 'surfaceiq'] });
    assert.ok(!w.subscriptions.some((l) => l.includes('iqvfo')));
    await w.says('vfo:0,0,14032000;modulation:0,cw;');
    assert.deepStrictEqual(w.tuned(), [], 'the mode above all: it would end the IQ');
    await w.says('vfo:0,0,7030000;');
    assert.deepStrictEqual(w.tuned(), [['tune', { frequency: 7030000 }]]);
});

(async () => {
    for (const [name, fn] of tests) {
        try { await fn(); console.log('ok    ' + name); pass++; }
        catch (e) { console.log('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
    }
    console.log(`\n${pass} passed`);
})();
