// The human check: what is taken from the receiver and from the check's frame,
// how a statement becomes a pass, and what the place of the Start button does
// with it all.

const assert = require('assert');

const store = {};
const storage = (o) => ({
    getItem: (k) => (k in o ? o[k] : null),
    setItem: (k, v) => { o[k] = String(v); },
    removeItem: (k) => { delete o[k]; },
});
global.location = { protocol: 'http:', host: 'rx.test', search: '' };
global.sessionStorage = storage({});
global.localStorage = storage(store);
global.document = { documentElement: { dataset: { theme: 'light' } } };
let hearers = [];
global.addEventListener = (type, fn) => { if (type === 'message') hearers.push(fn); };
global.removeEventListener = (type, fn) => { hearers = hearers.filter((h) => h !== fn); };
let requests = [];
let answer = () => [200, {}];
global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body });
    const [status, data] = answer(url, body);
    return { status, json: async () => data };
};

const { human, session, HumanCheck, BrowserCheck, render, reset, walk } = require('./.build/humancheck.cjs');

let pass = 0;
const t = async (name, fn) => {
    hearers = []; requests = []; reset();
    try { await fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + e.stack); process.exitCode = 1; }
};
const settle = () => new Promise((r) => setTimeout(r, 5));

const ORIGIN = 'https://verify.test';
const wire = {
    allowed: false, code: 'human_check_required', reason: 'This receiver needs a human check.',
    human_challenge: { secret: 's1', challenge: 'c1', embed_url: `${ORIGIN}/embed?c=c1&i=t&v=l`, origin: ORIGIN, expires_in: 3600 },
};
const ch = human.parseChallenge(wire);

// Timers run by hand, for the parts that wait.
function withTimers(fn) {
    const real = [global.setTimeout, global.clearTimeout];
    const timers = new Map(); let n = 0;
    global.setTimeout = (f, ms) => { timers.set(++n, { f, ms }); return n; };
    global.clearTimeout = (id) => timers.delete(id);
    const fire = () => { const all = [...timers.values()]; timers.clear(); all.forEach((x) => x.f()); };
    const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    return Promise.resolve(fn({ timers, fire, flush })).finally(() => { [global.setTimeout, global.clearTimeout] = real; });
}

// The mounted component with a stand-in for its frame.
function mount(Component, calls = {}) {
    const got = { passed: [], failed: [] };
    const props = {
        challenge: ch,
        onPassed: (r) => got.passed.push(r),
        onFailed: (m) => got.failed.push(m),
        ...calls,
    };
    const r = render(Component, props, {});
    const frame = walk(r.tree).find((n) => n.type === 'iframe');
    const win = {};
    if (frame) frame.props.ref.current = { contentWindow: win };
    const say = (m, over = {}) => hearers.forEach((h) => h({
        source: win, origin: ORIGIN, data: { type: 'ubersdr-human', challenge: 'c1', ...m }, ...over,
    }));
    return { ...r, got, frame, say };
}

(async () => {
    await t('a challenge is only taken from a refusal that is about the check', () => {
        assert.strictEqual(ch.secret, 's1');
        assert.strictEqual(human.parseChallenge({ ...wire, code: 'full' }), null);
        assert.strictEqual(human.parseChallenge({ ...wire, human_challenge: undefined }), null);
        assert.strictEqual(human.parseChallenge(null), null);
        assert.ok(human.challengeUsable(ch));
        assert.ok(!human.challengeUsable(ch, ch.until - 60000), 'nearly over');
        assert.ok(!human.challengeUsable(null));
    });

    await t('the pass is kept, sent with /connection, and dropped when it is over', async () => {
        answer = () => [403, wire];
        const r = await session.connectionCheck();
        assert.ok(r.human && !r.allowed);
        assert.ok(!('human_pass' in requests[0].body));
        session.setHumanPass('p1', 60);
        answer = () => [200, { allowed: true }];
        const ok = await session.connectionCheck();
        assert.strictEqual(requests[1].body.human_pass, 'p1');
        assert.strictEqual(ok.human, null);
        assert.strictEqual(session.getHumanPass(Date.now() + 61000), '');
        // The desktop client copies ubersdr.v2.* from receiver to receiver.
        assert.ok(Object.keys(store).length && Object.keys(store).every((k) => !k.startsWith('ubersdr.v2.')));
        session.setHumanPass('', 0);
        assert.strictEqual(Object.keys(store).length, 0);
    });

    await t('the frame gets the theme, and a statement is handed in once', async () => {
        const m = mount(HumanCheck);
        assert.strictEqual(m.frame.props.src, `${ORIGIN}/embed?c=c1&i=t&v=l&theme=light`);
        answer = () => [200, { pass: 'p2', expires_in: 100 }];
        m.say({ event: 'ready' });
        m.say({ event: 'interactive' });
        m.say({ event: 'done', statement: { sig: 'x' } });
        m.say({ event: 'done', statement: { sig: 'x' } });
        await settle();
        assert.deepStrictEqual(requests, [{ url: '/api/human/verify', body: { secret: 's1', statement: { sig: 'x' } } }]);
        assert.deepStrictEqual(m.got, { passed: [{ ok: true, pass: 'p2', forSec: 100 }], failed: [] });
        m.cleanups.forEach((f) => f());
        assert.strictEqual(hearers.length, 0);
    });

    await t('nobody but our frame is listened to', async () => {
        const m = mount(HumanCheck);
        const done = { event: 'done', statement: {} };
        m.say(done, { source: {} });
        m.say(done, { origin: 'https://elsewhere.test' });
        m.say({ ...done, challenge: 'other' });
        m.say(done, { data: null });
        m.say(done, { data: 'text' });
        await settle();
        assert.strictEqual(requests.length, 0);
        m.cleanups.forEach((f) => f());
    });

    await t('a frame that fails, is refused, or never loads says so', async () => {
        let m = mount(HumanCheck);
        m.say({ event: 'error', code: 'x' });
        assert.strictEqual(m.got.failed.length, 1);
        m.cleanups.forEach((f) => f()); reset();

        // Cloudflare's box tries again by itself after some errors, so those
        // only count when they keep coming, or when it gets there after all.
        m = mount(HumanCheck);
        m.say({ event: 'error', code: '600010' });
        m.say({ event: 'error', code: '600010' });
        assert.strictEqual(m.got.failed.length, 0);
        m.say({ event: 'error', code: '600010' });
        assert.match(m.got.failed[0], /VPN.*\(600010\)/);
        m.cleanups.forEach((f) => f()); reset();
        m = mount(HumanCheck);
        answer = () => [200, { pass: 'p', expires_in: 1 }];
        m.say({ event: 'error', code: '300030' });
        m.say({ event: 'done', statement: {} });
        await settle();
        assert.deepStrictEqual([m.got.passed.length, m.got.failed.length], [1, 0]);
        m.cleanups.forEach((f) => f()); reset();
        assert.match(human.errorMessage('script-blocked'), /ad blocker.*VPN.*\(script-blocked\)/);
        for (const code of ['110200', 'script-blocked', 'attest-403', 'attest-network', 'unsupported', '']) {
            assert.ok(!human.errorRetries(code), code);
        }

        for (const [status, words] of [[410, /too long/], [403, /did not accept/]]) {
            m = mount(HumanCheck);
            answer = () => [status, {}];
            m.say({ event: 'done', statement: {} });
            await settle();
            assert.match(m.got.failed[0], words);
            assert.strictEqual(m.got.passed.length, 0);
            m.cleanups.forEach((f) => f()); reset();
        }

        await withTimers(({ fire }) => {
            m = mount(HumanCheck);
            fire();
            assert.match(m.got.failed[0], /did not load/);
            m.cleanups.forEach((f) => f()); reset();
            m = mount(HumanCheck);
            m.say({ event: 'ready' });
            fire();
            assert.strictEqual(m.got.failed.length, 0, 'once there, it may take as long as it takes');
            m.cleanups.forEach((f) => f());
        });
    });

    await t('a receiver that stopped asking counts as passed, without a pass', async () => {
        const m = mount(HumanCheck);
        answer = () => [200, { not_needed: true }];
        m.say({ event: 'done', statement: {} });
        await settle();
        assert.deepStrictEqual(m.got.passed, [{ ok: true, pass: '', forSec: 0 }]);
        m.cleanups.forEach((f) => f());
    });

    await t('an app waits for its browser, through silence, and stops when told', () => withTimers(async ({ timers, fire, flush }) => {
        assert.strictEqual(human.browserCheckUrl(ch, 'https://rx.example/'), 'https://rx.example/human?c=c1');
        const m = mount(BrowserCheck);
        answer = () => [202, { pending: true }];
        fire(); await flush();
        answer = () => { throw new Error('offline'); };
        fire(); await flush();
        assert.deepStrictEqual(m.got, { passed: [], failed: [] });
        assert.ok(!('statement' in requests[0].body));
        answer = () => [200, { pass: 'p3', expires_in: 9 }];
        fire(); await flush();
        assert.strictEqual(m.got.passed[0].pass, 'p3');
        assert.strictEqual(timers.size, 0);
        m.cleanups.forEach((f) => f()); reset();

        const gone = mount(BrowserCheck);
        gone.cleanups.forEach((f) => f());
        assert.strictEqual(timers.size, 0);
        reset();

        const late = mount(BrowserCheck);
        answer = () => [410, {}];
        fire(); await flush();
        assert.match(late.got.failed[0], /too long/);
        assert.strictEqual(timers.size, 0);
    }));

    console.log(`\n${pass} passed`);
})();
