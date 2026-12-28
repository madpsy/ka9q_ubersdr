// The TCI server's port, on real sockets: taken, released, and switched off
// while either is happening. Each receiver window has a server of its own and
// they all want the same port, so a taken one is an everyday thing.
//
// Run: node clients/electron/test/tciport.test.js

const assert = require('assert');
const net = require('net');
const { TciServer } = require('../tciserver.js');

const tests = [];
const t = (name, fn) => tests.push([name, fn]);

const freePort = () => new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
        const { port } = s.address();
        s.close(() => resolve(port));
    });
});

/** A server whose timers run only when told to. */
function make(port) {
    const timers = new Set();
    const statuses = [];
    const s = new TciServer({
        port,
        host: '127.0.0.1',
        onStatus: (st) => statuses.push(st),
        defer: (fn) => { timers.add(fn); return () => timers.delete(fn); },
    });
    const later = () => { const due = [...timers]; timers.clear(); due.forEach((fn) => fn()); };
    return { s, statuses, timers, later };
}

const until = async (ok) => {
    for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(ok(), 'timed out');
};

/** What a client gets on connecting, up to `start;`. */
const greeting = (port) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    const got = [];
    ws.onmessage = (e) => { got.push(e.data); if (e.data === 'start;') { ws.close(); resolve(got); } };
    ws.onerror = () => reject(new Error('could not connect'));
});

t('a port another window has is taken over when that window closes', async () => {
    const port = await freePort();
    const a = make(port);
    const b = make(port);
    assert.strictEqual(await a.s.start(), true);
    assert.strictEqual(await b.s.start(), false);
    assert.match(b.statuses.at(-1).error, /already in use/);
    const said = b.statuses.length;
    b.later();                                  // still taken
    await until(() => b.timers.size === 1);
    assert.strictEqual(b.statuses.length, said, 'the same news is not repeated every time');
    a.s.stop();
    b.later();
    await until(() => b.s.server);
    assert.strictEqual(b.statuses.at(-1).running, true);
    assert.strictEqual(b.statuses.at(-1).error, null);
    assert.strictEqual(b.timers.size, 0);
    assert.ok((await greeting(port)).includes('ready;'), 'and it answers clients');
    b.s.stop();
});

t('switched off while waiting, it stops waiting', async () => {
    const port = await freePort();
    const a = make(port);
    const b = make(port);
    await a.s.start();
    await b.s.start();
    b.s.stop();
    assert.strictEqual(b.timers.size, 0);
    assert.strictEqual(b.statuses.at(-1).error, null, 'and complains no more');
    a.s.stop();
});

t('switched off while the port is opening, it does not stay open', async () => {
    const port = await freePort();
    const a = make(port);
    const starting = a.s.start();
    a.s.stop();
    assert.strictEqual(await starting, false);
    assert.strictEqual(a.s.server, null);
    const b = make(port);
    b.s.start();
    await until(() => { if (!b.s.server) b.later(); return b.s.server; });
    b.s.stop();
});

t('off and on again keeps the port', async () => {
    const port = await freePort();
    const a = make(port);
    for (let i = 0; i < 5; i++) {
        a.s.start();
        await until(() => { if (!a.s.server) a.later(); return a.s.server; });
        await greeting(port);
        a.s.stop();
    }
});

(async () => {
    let pass = 0;
    for (const [name, fn] of tests) {
        try { await fn(); pass++; console.log('  ok  ' + name); } catch (e) {
            console.log('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1;
        }
    }
    console.log(`\n${pass} passed`);
    process.exit();
})();
