// A radio's slices onto the page's VFOs: the receiver window's half of it.
//
// tci.test.js covers what the radio said and which VFO each slice belongs on.
// What is left is the wiring in receiver-preload.js — which way the sync runs,
// what the settings do while a link is up, a page too old to be asked — and
// that is where following one receiver and following four can get in each
// other's way.
//
// The real preload, run against a radio and a page that are both this file:
// Electron, the page's bridge client and the WebSocket are the only stand-ins.

const assert = require('assert');
const Module = require('module');

let pass = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

const PRELOAD = require.resolve('../receiver-preload.js');

/** One receiver window: the preload loaded afresh, with a page and a radio. */
async function openWindow({ capabilities = ['tune', 'vfotune'], refused = {} } = {}) {
    const commands = [];
    const handlers = {};
    const sockets = [];

    const client = {
        on: (topic, fn) => { handlers[topic] = fn; },
        describe: () => ({ capabilities, receiver: { name: 'Test' } }),
        hello: () => Promise.resolve(),
        subscribe: () => Promise.resolve({}),
        command: (name, args) => {
            commands.push([name, args]);
            if (name !== 'vfotune') return Promise.resolve({});
            const out = { applied: [], refused: [] };
            for (const { id } of args.vfos) {
                if (refused[id]) out.refused.push({ id, reason: refused[id] });
                else out.applied.push(id);
            }
            return Promise.resolve(out);
        },
    };
    const electron = {
        contextBridge: { exposeInMainWorld() {} },
        ipcRenderer: {
            on() {}, send() {}, postMessage() {}, sendSync: () => null, invoke: () => Promise.resolve(null),
        },
    };

    globalThis.window = { addEventListener() {} };
    globalThis.location = { pathname: '/v2/' };
    globalThis.localStorage = { length: 0, key: () => null, getItem: () => null, setItem() {} };
    globalThis.WebSocket = class {
        constructor(url) { this.url = url; this.readyState = 1; this.sent = []; sockets.push(this); }
        send(text) { this.sent.push(text); }
        close() { this.closed = true; }
    };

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

    let rc = {
        transport: 'tci', connect: true, direction: 'radio-to-sdr',
        syncFrequency: true, syncMode: true, muteOnTx: true,
        config: { host: '127.0.0.1', port: 50001, follow: 'all' },
    };
    handlers.announce();
    await settle();
    return {
        commands,
        sockets,
        socket: () => sockets[sockets.length - 1],
        /** The Radio Control panel, with these settings changed. */
        async settings(patch = {}) { rc = { ...rc, ...patch }; handlers.radiocontrol(rc); await settle(); },
        async tuned(tuning) { handlers.tuning(tuning); await settle(); },
        async radio(text) { sockets[sockets.length - 1].onmessage({ data: text }); await settle(); },
        /** What was asked of the page under `name` since the last look. */
        took(name) {
            const out = commands.filter(([n]) => n === name).map(([, args]) => args);
            commands.splice(0, commands.length, ...commands.filter(([n]) => n !== name));
            return out;
        },
        details() {
            const all = commands.filter(([n, a]) => n === 'radio' && a.action === 'status' && a.details !== undefined);
            return all.length ? all[all.length - 1][1].details : undefined;
        },
        tciProvider() {
            const all = commands.filter(([n, a]) => n === 'radio' && a.action === 'register' && a.provider.id === 'tci');
            return all[all.length - 1][1].provider;
        },
        async close() { await this.settings({ connect: false }); },
    };
}

const TWO_SLICES = 'modulations_list:usb,lsb,cw,cwr,am,fm,digu;'
    + 'vfo:0,0,14074000;modulation:0,digu;rx_enable:0,true;'
    + 'vfo:1,0,7030000;modulation:1,cw;rx_enable:1,true;trx:0,false;ready;';

t('the choice is offered to a page that can move its VFOs, and to no other', async () => {
    const now = await openWindow();
    const field = now.tciProvider().fields.find((f) => f.key === 'follow');
    assert.strictEqual(field.default, 'first', 'following one receiver stays the default');
    assert.deepStrictEqual(field.options.map((o) => o.value), ['first', 'all']);
    // The page cuts a label at 20 characters.
    for (const o of field.options) assert.ok(o.label.length <= 20, o.label);

    const old = await openWindow({ capabilities: ['tune'] });
    assert.deepStrictEqual(old.tciProvider().fields.map((f) => f.key), ['host', 'port']);
});

t('each slice goes to its own VFO, and the receiver is not tuned as well', async () => {
    const w = await openWindow();
    await w.settings();
    assert.strictEqual(w.socket().url, 'ws://127.0.0.1:50001');
    await w.radio(TWO_SLICES);
    assert.deepStrictEqual(w.took('vfotune'), [{
        vfos: [{ id: 'A', frequency: 14074000, mode: 'usb' }, { id: 'B', frequency: 7030000, mode: 'cwu' }],
    }]);
    await w.radio('vfo:1,0,7031000;');
    assert.deepStrictEqual(w.took('vfotune'), [{ vfos: [{ id: 'B', frequency: 7031000 }] }]);
    assert.deepStrictEqual(w.took('tune'), [], 'slice 1 would drag whichever VFO is in use');
    await w.close();
});

t('four slices reach four VFOs, and a fifth goes nowhere', async () => {
    const w = await openWindow();
    await w.settings();
    await w.radio('vfo:0,0,1840000;vfo:1,0,3573000;vfo:2,0,7074000;vfo:3,0,14074000;vfo:4,0,21074000;ready;');
    const [{ vfos }] = w.took('vfotune');
    assert.deepStrictEqual(vfos.map((v) => [v.id, v.frequency]),
        [['A', 1840000], ['B', 3573000], ['C', 7074000], ['D', 14074000]]);
    await w.close();
});

t('the first slice alone is followed as it always was', async () => {
    const w = await openWindow();
    await w.settings({ config: { host: '127.0.0.1', port: 50001, follow: 'first' } });
    await w.radio(TWO_SLICES);
    assert.deepStrictEqual(w.took('tune'), [{ frequency: 14074000, mode: 'usb' }]);
    await w.radio('vfo:1,0,7031000;');
    assert.deepStrictEqual(w.took('tune'), []);
    assert.deepStrictEqual(w.took('vfotune'), []);
    assert.strictEqual(w.details(), null);
    await w.close();
});

t('a page too old for it follows the first slice, whatever was saved', async () => {
    const w = await openWindow({ capabilities: ['tune'] });
    await w.settings();
    await w.radio(TWO_SLICES);
    assert.deepStrictEqual(w.took('vfotune'), []);
    assert.deepStrictEqual(w.took('tune'), [{ frequency: 14074000, mode: 'usb' }]);
    await w.close();
});

t('with the receiver leading no VFO is moved, and the panel says why', async () => {
    const w = await openWindow();
    await w.settings({ direction: 'sdr-to-radio' });
    await w.radio(TWO_SLICES);
    assert.deepStrictEqual(w.took('vfotune'), []);
    assert.match(w.details()[0].value, /Radio → SDR/);
    // The dial still goes to the first slice, as it does without this.
    await w.tuned({ frequency: 14080000, mode: 'usb' });
    assert.deepStrictEqual(w.socket().sent, ['vfo:0,0,14080000;'], 'and DIGU is left alone');

    // Turned round, the VFOs come into line at once rather than at the next
    // turn of the radio's dial — and again if it is turned round again.
    await w.settings({ direction: 'radio-to-sdr' });
    assert.strictEqual(w.took('vfotune')[0].vfos.length, 2);
    await w.settings({ direction: 'sdr-to-radio' });
    await w.settings({ direction: 'radio-to-sdr' });
    assert.strictEqual(w.took('vfotune')[0].vfos.length, 2);
    await w.close();
});

t('the sync switches apply to every slice', async () => {
    const w = await openWindow();
    await w.settings({ syncMode: false });
    await w.radio(TWO_SLICES);
    assert.deepStrictEqual(w.took('vfotune'), [{
        vfos: [{ id: 'A', frequency: 14074000 }, { id: 'B', frequency: 7030000 }],
    }]);
    await w.settings({ syncMode: true });
    assert.deepStrictEqual(w.took('vfotune'), [{ vfos: [{ id: 'A', mode: 'usb' }, { id: 'B', mode: 'cwu' }] }]);
    await w.close();
});

t('transmitting on the second slice mutes the receiver', async () => {
    const w = await openWindow();
    await w.settings();
    await w.radio(TWO_SLICES);
    await w.radio('trx:1,true;');
    assert.deepStrictEqual(w.took('duck'), [{ ducked: true }]);
    await w.radio('trx:1,false;');
    assert.deepStrictEqual(w.took('duck'), [{ ducked: false }]);
    await w.close();
});

t('the panel lists where each slice went, and one that could not go', async () => {
    const w = await openWindow({ refused: { B: 'range' } });
    await w.settings();
    await w.radio('vfo:0,0,14074000;modulation:0,digu;vfo:1,0,144300000;modulation:1,usb;ready;');
    assert.deepStrictEqual(w.details().map((d) => d.label), ['Slice 1 → VFO A', 'Slice 2 → VFO B']);
    assert.strictEqual(w.details()[0].value, '14.074000 MHz · DIGU');
    assert.match(w.details()[1].value, /^144\.300000 MHz · USB · outside/);
    await w.close();
});

t('asking for all of them while connected starts the link afresh', async () => {
    const w = await openWindow();
    await w.settings({ config: { host: '127.0.0.1', port: 50001, follow: 'first' } });
    await w.radio(TWO_SLICES);
    const first = w.socket();
    await w.settings({ config: { host: '127.0.0.1', port: 50001, follow: 'all' } });
    assert.ok(first.closed, 'the old link is not left polling beside the new one');
    assert.strictEqual(w.sockets.length, 2);
    await w.radio(TWO_SLICES);
    assert.strictEqual(w.took('vfotune')[0].vfos.length, 2);
    await w.close();
});

(async () => {
    for (const [name, fn] of tests) {
        try { await fn(); console.log('ok    ' + name); pass++; }
        catch (e) { console.log('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
    }
    console.log(`\n${pass} passed`);
})();
