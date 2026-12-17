// What the client asks the server for as its audio packet length (packet_ms).
//
// Efficiency, 60 ms, is the default and rides the connect URL. Latency is the
// 20 ms the server sends unasked, so it asks for nothing and the request is the
// one every client sent before packet_ms existed. A change on a live socket is
// a command, not a reconnect. And the Audio panel offers the choice only to a
// server that says it has both.

const assert = require('assert');
const {
    AudioConnection, PACKET_MS_EFFICIENCY, PACKET_MS_LATENCY, serverOffersPacketMs,
} = require('./.build/packetwire.cjs');

let pass = 0;
const t = (name, fn) => {
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
};
const at = async (name, fn) => {
    try { await fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
};

// Enough of a browser to reach the URL; see marginwire.test.js.
const store = new Map();
globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
};
const loc = { protocol: 'http:', host: 'test.invalid', hostname: 'test.invalid', href: 'http://test.invalid/' };
globalThis.location = loc;
globalThis.window = { location: loc, localStorage: globalThis.localStorage };
globalThis.fetch = () => Promise.reject(new Error('offline'));

let lastUrl = null;
class StubSocket {
    constructor(url) { lastUrl = url; throw new Error('no socket in this test'); }
}
StubSocket.OPEN = 1;
globalThis.WebSocket = StubSocket;

const TUNING = { frequency: 14074000, mode: 'usb', bandwidthLow: 50, bandwidthHigh: 2700 };

async function urlFor(setup) {
    const conn = new AudioConnection();
    if (setup) setup(conn);
    lastUrl = null;
    await conn.connect(TUNING);
    conn.disconnect();   // a failed connect schedules a retry; stop it
    assert.ok(lastUrl, 'no URL was built');
    return new URL(lastUrl.replace(/^ws/, 'http'));
}

t('a fresh connection is on efficiency', () => {
    assert.strictEqual(new AudioConnection().packetMs, PACKET_MS_EFFICIENCY);
});

t('anything but 20 is taken as efficiency', () => {
    const conn = new AudioConnection();
    conn.setPacketMs(PACKET_MS_LATENCY);
    assert.strictEqual(conn.packetMs, PACKET_MS_LATENCY);
    for (const v of [40, 0, undefined, null, '20', 1000]) {
        conn.setPacketMs(v);
        assert.strictEqual(conn.packetMs, PACKET_MS_EFFICIENCY, `setPacketMs(${v})`);
    }
});

t('the choice is offered only when the server lists both lengths', () => {
    assert.strictEqual(serverOffersPacketMs(null), false);
    assert.strictEqual(serverOffersPacketMs({}), false, 'a server from before packet_ms');
    assert.strictEqual(serverOffersPacketMs({ packet_ms: [20] }), false);
    assert.strictEqual(serverOffersPacketMs({ packet_ms: '20,60' }), false);
    assert.strictEqual(serverOffersPacketMs({ packet_ms: [20, 40, 60] }), true);
    assert.strictEqual(serverOffersPacketMs({ packet_ms: [20, 60] }), true);
});

(async () => {
    await at('the connect URL asks for 60 ms by default', async () => {
        const u = await urlFor();
        assert.strictEqual(u.searchParams.get('packet_ms'), '60');
        assert.strictEqual(u.searchParams.get('version'), '4');
    });

    await at('latency asks for nothing', async () => {
        const u = await urlFor((c) => c.setPacketMs(PACKET_MS_LATENCY));
        assert.strictEqual(u.searchParams.has('packet_ms'), false,
            `packet_ms=${u.searchParams.get('packet_ms')} was requested at 20 ms`);
    });

    await at('a change on a live socket is a command', async () => {
        const conn = new AudioConnection();
        const sent = [];
        conn.ws = { readyState: StubSocket.OPEN, send: (s) => sent.push(JSON.parse(s)) };
        conn.setPacketMs(PACKET_MS_LATENCY);
        conn.setPacketMs(PACKET_MS_EFFICIENCY);
        assert.deepStrictEqual(sent, [
            { type: 'set_packet_ms', packet_ms: 20 },
            { type: 'set_packet_ms', packet_ms: 60 },
        ]);
    });

    console.log(`\n${pass} passing`);
    process.exit(process.exitCode || 0);
})();
