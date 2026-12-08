// Where the receiver window's files come from.
//
// The proxy serves some paths from the app and forwards the rest to the
// receiver, and getting that split wrong fails quietly: a file the app should
// have served still arrives, just from the receiver, in whatever version that
// server has. Hamlib is the case that prompted this. The bundled UI's Radio
// Control panel loads it from /hamlib/, outside /v2, so for a long time the
// bundled UI was driving the receiver's Hamlib and nothing looked wrong. The
// worklets, the Opus decoder and the libraries the bundle loads from the root
// had the same problem, and are served from the same staged ui/root/.
//
// A fake receiver answers every request it gets with "upstream:<path>", so
// each case can say which side served it.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { InstanceProxy } = require('../proxy.js');

let pass = 0;
const results = [];
const t = (name, fn) => results.push([name, fn]);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-test-'));
const uiDir = path.join(tmp, 'ui', 'v2');
const rootDir = path.join(tmp, 'ui', 'root');
const hamlibDir = path.join(rootDir, 'hamlib');
fs.mkdirSync(path.join(uiDir, 'dist'), { recursive: true });
fs.mkdirSync(hamlibDir, { recursive: true });
fs.mkdirSync(path.join(rootDir, 'fonts'), { recursive: true });
fs.writeFileSync(path.join(rootDir, 'pcm-recorder-worklet.js'), 'bundled worklet');
fs.writeFileSync(path.join(rootDir, 'opus-decoder.min.js'), 'bundled opus');
fs.writeFileSync(path.join(rootDir, 'fonts', 'twemoji-flags.woff2'), 'bundled font');
fs.writeFileSync(path.join(uiDir, 'index.html'), 'bundled index');
fs.writeFileSync(path.join(uiDir, 'dist', 'v2.js'), 'bundled v2');
fs.writeFileSync(path.join(hamlibDir, 'hamlib.js'), 'bundled hamlib.js');
fs.writeFileSync(path.join(hamlibDir, 'hamlib.wasm'), 'bundled hamlib.wasm');
// Outside both served directories, for the traversal cases.
fs.writeFileSync(path.join(tmp, 'secret.txt'), 'secret');

const upstream = http.createServer((req, res) => {
    res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Cache-Control': 'public, max-age=86400',
        Expires: 'Wed, 01 Jan 2031 00:00:00 GMT',
    });
    res.end('upstream:' + req.url);
});

async function withProxy(opts, fn) {
    const proxy = new InstanceProxy({
        host: '127.0.0.1',
        port: upstream.address().port,
        tls: false,
        uiDir,
        rootDir,
        builtin: true,
        localPort: 0,
        ...opts,
    });
    await proxy.start();
    try {
        await fn(`http://127.0.0.1:${proxy.localPort}`, proxy);
    } finally {
        proxy.stop();
    }
}

const get = async (url, init) => {
    const res = await fetch(url, init);
    return { status: res.status, type: res.headers.get('content-type'), body: await res.text() };
};

t('the bundled UI gets the bundled Hamlib, as application/wasm', () => withProxy({}, async (o) => {
    const js = await get(o + '/hamlib/hamlib.js');
    assert.strictEqual(js.body, 'bundled hamlib.js');
    assert.ok(js.type.startsWith('text/javascript'), js.type);
    // WebAssembly.instantiateStreaming refuses any other type.
    const wasm = await get(o + '/hamlib/hamlib.wasm');
    assert.strictEqual(wasm.body, 'bundled hamlib.wasm');
    assert.strictEqual(wasm.type, 'application/wasm');
    assert.strictEqual((await get(o + '/v2/')).body, 'bundled index');
}));

// The receiver's own UI belongs with the receiver's own Hamlib, since both
// came from the same server build.
t("the receiver's own UI gets the receiver's Hamlib", () => withProxy({ builtin: false }, async (o) => {
    assert.strictEqual((await get(o + '/hamlib/hamlib.wasm')).body, 'upstream:/hamlib/hamlib.wasm');
    assert.strictEqual((await get(o + '/v2/')).body, 'upstream:/v2/');
}));

t('switching modes moves Hamlib with the UI', () => withProxy({}, async (o, proxy) => {
    proxy.setBuiltin(false);
    assert.strictEqual((await get(o + '/hamlib/hamlib.js')).body, 'upstream:/hamlib/hamlib.js');
    proxy.setBuiltin(true);
    assert.strictEqual((await get(o + '/hamlib/hamlib.js')).body, 'bundled hamlib.js');
}));

// If a build could not stage Hamlib, the panel should still work the way it
// did before the client shipped its own copy.
t('a file the build did not stage comes from the receiver', () => withProxy({}, async (o) => {
    assert.strictEqual((await get(o + '/hamlib/hamlib-serial-bridge.js')).body,
        'upstream:/hamlib/hamlib-serial-bridge.js');
}));

t('with nothing staged at all, every root-level request goes to the receiver', () =>
    withProxy({ rootDir: null }, async (o) => {
        assert.strictEqual((await get(o + '/hamlib/hamlib.js')).body, 'upstream:/hamlib/hamlib.js');
        assert.strictEqual((await get(o + '/opus-decoder.min.js')).body, 'upstream:/opus-decoder.min.js');
    }));

t('the other root-level files come with the bundled UI too', () => withProxy({}, async (o) => {
    const worklet = await get(o + '/pcm-recorder-worklet.js');
    assert.strictEqual(worklet.body, 'bundled worklet');
    assert.ok(worklet.type.startsWith('text/javascript'), worklet.type);
    assert.strictEqual((await get(o + '/opus-decoder.min.js')).body, 'bundled opus');
    const font = await get(o + '/fonts/twemoji-flags.woff2');
    assert.strictEqual(font.body, 'bundled font');
    assert.strictEqual(font.type, 'font/woff2');
}));

t("and with the receiver's UI they are the receiver's", () => withProxy({ builtin: false }, async (o) => {
    assert.strictEqual((await get(o + '/pcm-recorder-worklet.js')).body, 'upstream:/pcm-recorder-worklet.js');
    assert.strictEqual((await get(o + '/fonts/twemoji-flags.woff2')).body, 'upstream:/fonts/twemoji-flags.woff2');
}));

// Only files are served locally. The root itself, directories, the API and
// anything not staged are the receiver's, and so is a query string on one of
// those.
t('everything not staged is still the receiver\'s', () => withProxy({}, async (o) => {
    for (const url of ['/', '/fonts', '/fonts/', '/hamlib/', '/api/description', '/images/logo.png',
        '/rotator.html?x=1', '/leaflet.js']) {
        assert.strictEqual((await get(o + url)).body, 'upstream:' + url, url);
    }
}));

// The service worker is refused before any of this, staged or not.
t('/sw.js is still refused', () => withProxy({}, async (o) => {
    fs.writeFileSync(path.join(rootDir, 'sw.js'), 'bundled sw');
    try {
        assert.strictEqual((await get(o + '/sw.js')).status, 404);
    } finally {
        fs.rmSync(path.join(rootDir, 'sw.js'));
    }
}));

t('a query string does not stop a staged file being served', () => withProxy({}, async (o) => {
    assert.strictEqual((await get(o + '/hamlib/hamlib.js?v=3')).body, 'bundled hamlib.js');
}));

t('only a staged path is served locally, not one that merely starts like it', () => withProxy({}, async (o) => {
    assert.strictEqual((await get(o + '/hamlibx/hamlib.js')).body, 'upstream:/hamlibx/hamlib.js');
    assert.strictEqual((await get(o + '/hamlib')).body, 'upstream:/hamlib');
}));

// The cache must never answer a staged URL without asking: the same URL is
// the app's file with the built-in UI and the receiver's with its own, and
// the receiver sends hamlib.wasm with only a Last-Modified, which Chromium
// treats as fresh for days. A cached receiver wasm then met the app's
// hamlib.js after an update (LinkError: "__syscall_pipe2" ... requires a
// callable). The fake receiver here sends `public, max-age=86400` on purpose.
t("a staged file from the receiver is no-cache too; anything else keeps the receiver's headers",
    () => withProxy({ builtin: false }, async (o) => {
        const staged = await fetch(o + '/hamlib/hamlib.wasm');
        assert.strictEqual(staged.headers.get('cache-control'), 'no-cache');
        assert.strictEqual(staged.headers.get('expires'), null);
        const other = await fetch(o + '/images/logo.png');
        assert.strictEqual(other.headers.get('cache-control'), 'public, max-age=86400');
    }));

t('and served from the app it is no-cache', () => withProxy({}, async (o) => {
    assert.strictEqual((await fetch(o + '/hamlib/hamlib.wasm')).headers.get('cache-control'), 'no-cache');
}));

// A local file is only ever served to GET or HEAD. Anything else goes to the
// receiver, which decides for itself.
t('HEAD is answered locally, other methods are not', () => withProxy({}, async (o) => {
    const head = await fetch(o + '/hamlib/hamlib.wasm', { method: 'HEAD' });
    assert.strictEqual(head.status, 200);
    assert.strictEqual(head.headers.get('content-type'), 'application/wasm');
    assert.strictEqual((await get(o + '/hamlib/hamlib.js', { method: 'POST', body: 'x' })).body,
        'upstream:/hamlib/hamlib.js');
}));

// A traversal must never reach the local disk. Sent to the receiver instead,
// it is just a path on someone else's server.
t('no spelling of .. reads the local disk', () => withProxy({}, async (o) => {
    for (const url of ['/hamlib/%2e%2e/%2e%2e/secret.txt', '/hamlib/..%2f..%2fsecret.txt',
        '/hamlib/%2e%2e%2f%2e%2e%2fv2%2findex.html', '/v2/%2e%2e/%2e%2e/secret.txt', '/hamlib/%zz',
        '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/%2e%2e%2fv2%2findex.html']) {
        const r = await get(o + url);
        assert.ok(!r.body.startsWith('secret') && !r.body.startsWith('bundled'), `${url} -> ${r.body}`);
    }
}));

(async () => {
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    for (const [name, fn] of results) {
        try {
            await fn();
            console.log('ok    ' + name);
            pass++;
        } catch (e) {
            console.log('FAIL  ' + name + '\n      ' + e.message);
            process.exitCode = 1;
        }
    }
    upstream.close();
    upstream.closeAllConnections?.();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`\n${pass} passed`);
})();
