// flrig's modes, and the DATA ones in particular.
//
// Icom's DATA modes have names of their own — USB-D, and USB-D1 to D3 on rigs
// with several. A name flrig.js does not know is a rig the receiver stops
// following; a name it would write is a rig taken off its data input. So: the
// real link and the real receiver-preload.js, between a flrig and a page that
// are both this file.

const assert = require('assert');
const http = require('http');
const Module = require('module');
const { FlrigLink, FLRIG_TO_SDR, SDR_TO_FLRIG } = require('../flrig.js');

let pass = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const PRELOAD = require.resolve('../receiver-preload.js');

/** Waits for `fn` to hold, so that a slow machine is not a failed test. */
async function until(fn, what) {
    const end = Date.now() + 3000;
    while (!fn()) {
        if (Date.now() > end) throw new Error(`never happened: ${what}`);
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => { setTimeout(r, 5); });
    }
}

/** A flrig on `mode`, and a receiver on `sdrMode`, synced in `direction`. */
async function sync(direction, mode, sdrMode) {
    const rig = { mode, frequency: 14074000, written: [], polls: 0 };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            const method = /<methodName>(.*?)</.exec(body)[1];
            let value = '';
            if (method === 'rig.get_vfo') value = String(rig.frequency);
            if (method === 'rig.get_mode') value = rig.mode;
            if (method === 'rig.get_ptt') { value = '0'; rig.polls += 1; }
            if (method === 'rig.set_mode') {
                rig.mode = /<string>(.*?)</.exec(body)[1];
                rig.written.push(rig.mode);
            }
            const tag = method === 'rig.get_ptt' ? 'int' : 'string';
            res.end(`<methodResponse><params><param><value><${tag}>${value}</${tag}></value></param></params></methodResponse>`);
        });
    });
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    const { port } = server.address();

    const page = {};
    const ipc = {};
    const sdr = { mode: sdrMode, frequency: 14074000 };
    const tunes = [];
    let link = null;
    const client = {
        on: (topic, fn) => { page[topic] = fn; },
        describe: () => ({ capabilities: ['tune'], receiver: { name: 'Test' } }),
        hello: () => Promise.resolve(),
        subscribe: () => Promise.resolve({}),
        command: (name, args) => {
            if (name === 'tune') { tunes.push(args); Object.assign(sdr, args); page.tuning({ ...sdr }); }
            return Promise.resolve({});
        },
    };
    const electron = {
        contextBridge: { exposeInMainWorld() {} },
        ipcRenderer: {
            on: (channel, fn) => { ipc[channel] = fn; },
            postMessage() {}, sendSync: () => null, invoke: () => Promise.resolve(null),
            // main.js's half of the radio link.
            send: (channel, args) => {
                if (channel === 'radio:start') {
                    link = new FlrigLink({ host: '127.0.0.1', port, onState: (s) => ipc['radio:state'](null, s) });
                    link.start();
                }
                if (channel === 'radio:set' && args.mode) link.setMode(args.mode);
            },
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
    page.announce();
    await new Promise((r) => { setImmediate(r); });
    page.tuning({ ...sdr });
    page.radiocontrol({
        transport: 'flrig', connect: true, direction,
        syncFrequency: true, syncMode: true, muteOnTx: false, config: { host: '127.0.0.1', port },
    });
    /** Until the rig has been read afresh, twice, so its last answer is in. */
    const settled = async () => { const n = rig.polls + 2; await until(() => rig.polls >= n, 'a poll'); };
    await settled();
    return {
        rig, sdr, tunes, settled,
        tuned(mode2) { sdr.mode = mode2; page.tuning({ ...sdr }); },
        close() { link.stop(); server.close(); server.closeAllConnections(); },
    };
}

t('every DATA mode is read as the mode it is a variant of, and none is written', () => {
    for (const mode of ['USB', 'LSB', 'AM', 'FM']) {
        for (const n of ['', '1', '2', '3']) {
            assert.strictEqual(FLRIG_TO_SDR[`${mode}-D${n}`], FLRIG_TO_SDR[mode], `${mode}-D${n}`);
        }
    }
    assert.ok(Object.values(SDR_TO_FLRIG).every((mode) => !mode.includes('-D')));
});

t('the receiver follows a rig into its DATA modes', async () => {
    const s = await sync('radio-to-sdr', 'LSB', 'lsb');
    try {
        for (const [mode, want] of [['USB-D1', 'usb'], ['LSB-D2', 'lsb'], ['AM-D', 'am'], ['FM-D3', 'fm'], ['USB-D', 'usb']]) {
            s.rig.mode = mode;
            await until(() => s.sdr.mode === want, `${mode} as ${want}`); // eslint-disable-line no-await-in-loop
        }
        assert.deepStrictEqual(s.rig.written, []);
    } finally { s.close(); }
});

t('USB to USB-D1 leaves the receiver as it was', async () => {
    const s = await sync('radio-to-sdr', 'USB', 'usb');
    try {
        const before = s.tunes.length;
        s.rig.mode = 'USB-D1';
        await s.settled();
        assert.strictEqual(s.tunes.length, before);
    } finally { s.close(); }
});

t('a receiver in USB does not take the rig out of USB-D1, but does move it to LSB', async () => {
    const s = await sync('sdr-to-radio', 'USB-D1', 'usb');
    try {
        s.tuned('usb');
        await s.settled();
        assert.deepStrictEqual(s.rig.written, []);
        s.tuned('lsb');
        await until(() => s.rig.mode === 'LSB', 'the rig in LSB');
    } finally { s.close(); }
});

(async () => {
    for (const [name, fn] of tests) {
        try { await fn(); console.log('ok    ' + name); pass++; } // eslint-disable-line no-await-in-loop
        catch (e) { console.log('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
    }
    console.log(`\n${pass} passed`);
    process.exit(process.exitCode || 0);
})();
