// The HTTP cache is emptied once per new version (cacheversion.js), because
// what the app serves at a URL changes with its version and a cached copy from
// before can still look fresh to the browser. That is how 0.9.43 paired the
// app's hamlib.js with a receiver's cached hamlib.wasm. The cases: it clears
// on a new version and only then, and a failed clear is tried again rather
// than recorded as done.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { clearCacheOnNewVersion, MARKER } = require('../cacheversion.js');

let pass = 0;
const results = [];
const t = (name, fn) => results.push([name, fn]);

function counter() {
    const c = { n: 0, clear: async () => { c.n++; } };
    return c;
}

t('the first start clears, the second does not', async (dir) => {
    const c = counter();
    assert.strictEqual(await clearCacheOnNewVersion({ dir, version: '0.9.44', clear: c.clear }), true);
    assert.strictEqual(await clearCacheOnNewVersion({ dir, version: '0.9.44', clear: c.clear }), false);
    assert.strictEqual(c.n, 1);
});

t('a new version clears again', async (dir) => {
    const c = counter();
    await clearCacheOnNewVersion({ dir, version: '0.9.44', clear: c.clear });
    await clearCacheOnNewVersion({ dir, version: '0.9.45', clear: c.clear });
    assert.strictEqual(c.n, 2);
    assert.strictEqual(fs.readFileSync(path.join(dir, MARKER), 'utf8').trim(), '0.9.45');
});

t('so does going back to an older one', async (dir) => {
    const c = counter();
    await clearCacheOnNewVersion({ dir, version: '0.9.45', clear: c.clear });
    await clearCacheOnNewVersion({ dir, version: '0.9.44', clear: c.clear });
    assert.strictEqual(c.n, 2);
});

t('a failed clear is not recorded, and does not throw', async (dir) => {
    const warn = console.warn;
    console.warn = () => {};
    try {
        const failed = await clearCacheOnNewVersion({ dir, version: '0.9.44', clear: async () => { throw new Error('busy'); } });
        assert.strictEqual(failed, false);
    } finally {
        console.warn = warn;
    }
    assert.ok(!fs.existsSync(path.join(dir, MARKER)));
    const c = counter();
    assert.strictEqual(await clearCacheOnNewVersion({ dir, version: '0.9.44', clear: c.clear }), true);
    assert.strictEqual(c.n, 1);
});

(async () => {
    for (const [name, fn] of results) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cacheversion-'));
        try {
            await fn(dir);
            console.log('ok    ' + name);
            pass++;
        } catch (e) {
            console.log('FAIL  ' + name + '\n      ' + e.message);
            process.exitCode = 1;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log(`\n${pass} passed`);
})();
