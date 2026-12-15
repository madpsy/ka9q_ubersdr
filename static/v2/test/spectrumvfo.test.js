// The spectrum socket's vfo parameter: absent for the main spectrum, so the
// request is byte-for-byte what it was before tiles, and set for a tile.

const assert = require('assert');

const sockets = [];
global.window = global;
global.crypto = require('crypto').webcrypto;
global.location = { protocol: 'https:', host: 'sdr.test', search: '' };
global.sessionStorage = { getItem: () => null, setItem: () => {} };
global.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
global.fetch = () => Promise.resolve({ status: 200, json: () => Promise.resolve({ allowed: true, vfos: 4 }) });
global.WebSocket = class {
    constructor(url) { this.url = url; this.readyState = 0; sockets.push(this); }
    close() { this.readyState = 3; }
    send() {}
};
global.WebSocket.OPEN = 1;

const { SpectrumConnection } = require('./.build/spectrum.cjs');

let pass = 0;
const ta = async (name, fn) => {
    try { await fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
};

const query = (ws) => new URL(ws.url.replace(/^wss?:/, 'https:')).searchParams;

(async () => {
    await ta('the main spectrum sends no vfo at all', async () => {
        const c = new SpectrumConnection();
        await c.connect({ frequency: 7.1e6, binBandwidth: 10 });
        const q = query(sockets[sockets.length - 1]);
        assert.strictEqual(q.has('vfo'), false);
        assert.strictEqual(c.vfo, 0);
        c.disconnect();
    });

    await ta('a tile names its vfo, and still passes its starting view', async () => {
        const c = new SpectrumConnection({ vfo: 2 });
        await c.connect({ frequency: 14.2e6, binBandwidth: 5 });
        const q = query(sockets[sockets.length - 1]);
        assert.strictEqual(q.get('vfo'), '2');
        assert.strictEqual(q.get('frequency'), '14200000');
        assert.strictEqual(q.get('bin_bandwidth'), '5');
        c.disconnect();
    });

    await ta('a nonsense vfo is the main spectrum, never a malformed request', async () => {
        for (const vfo of [0, -1, 1.5, 'x', null]) {
            const c = new SpectrumConnection({ vfo });
            await c.connect();
            assert.strictEqual(query(sockets[sockets.length - 1]).has('vfo'), false, `vfo ${vfo}`);
            c.disconnect();
        }
    });

    console.log(`\n${pass} passed`);
})();
