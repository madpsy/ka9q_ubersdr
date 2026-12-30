// admin-human.js — the Admin -> Human Check tab: what it says about the state, how it
// reads the statistics, and that admin.html has what the script needs.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const STATIC = path.join(__dirname, '..');
const H = require(path.join(STATIC, 'admin-human.js'));

let pass = 0;
const t = (name, fn) => {
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + (process.env.STACK ? e.stack : e.message)); process.exitCode = 1; }
};

t('the state: working only when somebody is really being checked', () => {
    const at = { last_contact: '2026-01-01T00:00:00Z' };
    const say = st => H.describeState(st, () => 'then');
    assert.strictEqual(say({ enabled: false, ...at }).tone, 'off');
    assert.match(say({ enabled: false }).text, /^Anybody can connect/);
    assert.match(say({ enabled: false, programs: { only: false } }).text, /^Anybody can connect/);
    assert.match(say({ enabled: false, programs: { only: true } }).text, /Other programs are refused/);
    assert.match(say({ enabled: false, suspended: true, programs: { only: true } }).text, /^Anybody can connect/);
    assert.strictEqual(say({ enabled: true, ...at }).tone, 'good');
    for (const st of [{}, { ...at, unregistered: true }, { ...at, suspended: true }, { ...at, failing_since: 'x' }]) {
        assert.strictEqual(say({ enabled: true, ...st }).tone, 'warn', JSON.stringify(st));
    }
    assert.match(say({ enabled: true, ...at, failing_since: 'x', unregistered: true }).text, /let in until it is back.*then/);
});

t('the ports that are not covered', () => {
    assert.strictEqual(H.uncoveredPorts({}), '');
    assert.strictEqual(H.uncoveredPorts({ uncovered_websdr: true }), 'WebSDR port');
    assert.strictEqual(H.uncoveredPorts({ uncovered_kiwisdr: true, uncovered_websdr: true }), 'KiwiSDR and WebSDR ports');
});

const count = o => ({ asked: 0, by_pass: 0, by_password: 0, by_address: 0, by_outage: 0, passed: 0, ...o });

t('buckets: hours are UTC, with the empty ones filled in', () => {
    const stats = { days: [], hours: [{ start: '2026-01-02T03', ...count({ asked: 4, by_pass: 1, by_outage: 2, passed: 1 }) }] };
    const now = new Date('2026-01-02T05:30:00Z');
    const b = H.buckets(stats, 1, now);
    assert.strictEqual(b.length, 6);
    assert.deepStrictEqual(b[3], { time: Date.parse('2026-01-02T03:00Z'), hourly: true, letIn: 3, asked: 4, passed: 1 });
    assert.strictEqual(b[5].asked, 0);
    assert.strictEqual(H.buckets(stats, 7, now).length, 6 * 24 + 6);
});

t('buckets: days, from the first one there is, but at least a week', () => {
    const now = new Date('2026-03-31T12:00:00Z');
    const day = start => ({ start, ...count({ asked: 1 }) });
    assert.strictEqual(H.buckets({ days: [day('2026-03-10'), day('2026-03-31')] }, 90, now).length, 22);
    assert.strictEqual(H.buckets({ days: [day('2026-03-31')] }, 365, now).length, 7);
    assert.strictEqual(H.buckets({ days: [] }, 30, now).length, 7);
    assert.strictEqual(H.buckets({ days: [day('2026-03-02')] }, 30, now).length, 30);
});

t('rows: no Ban button where a ban would hit everybody or nothing', () => {
    const g = o => ({ key: '', name: '', visitors: 1, never_opened: 1, gave_up: 0, ...o });
    const row = (kind, o) => H.describeRow(kind, g(o));
    assert.strictEqual(row('countries', { key: 'DE' }).name, H.flag('DE') + 'Germany');
    assert.strictEqual([...H.flag('DE')][0].codePointAt(0), 0x1F1E9);
    assert.deepStrictEqual(row('networks', { key: '15169', name: 'Google LLC' }), { name: 'Google LLC (AS15169)', ban: { kind: 'networks', key: '15169', name: 'Google LLC' } });
    assert.strictEqual(row('clients', { key: 'python-requests' }).ban.key, 'python-requests');
    assert.strictEqual(row('clients', { key: 'Headless Chrome' }).ban.key, 'HeadlessChrome');
    for (const [kind, o] of [['countries', {}], ['countries', { key: '*' }], ['networks', { key: '0' }], ['networks', { key: '*' }], ['clients', {}],
        ['clients', { key: 'Firefox' }], ['clients', { key: 'myapp', never_opened: 0 }]]) assert.strictEqual(row(kind, o).ban, null, kind + JSON.stringify(o));
    assert.strictEqual(H.describeRow('addresses', { ip: '2001:db8::/64' }).ban.key, '2001:db8::/64');
});

t('full names: only a program that nobody passed with can be banned, by exactly that name', () => {
    const p = o => ({ name: 'python-requests', agent: 'python-requests/2.31', visitors: 1, never_opened: 1, gave_up: 0, asked: 1, ...o });
    const stats = { programs: [p(), p({ agent: 'python-requests/2.32' }), p({ name: '', agent: '' }), p({ name: 'Chrome', agent: 'Mozilla/5.0 x Chrome/1' })] };
    assert.strictEqual(H.versionsOf(stats, 'python-requests').length, 2);
    assert.strictEqual(H.versionsOf(stats, '').length, 0);
    assert.strictEqual(H.versionsOf({}, 'x').length, 0, 'an older verify service');
    assert.strictEqual(H.describeProgram(p()).ban.key, 'python-requests/2.31');
    assert.strictEqual(H.describeProgram(p({ never_opened: 0 })).ban, null);
    assert.strictEqual(H.describeProgram(stats.programs[3]).ban, null);
    const nasty = 'a.b (+http://x) [y]^$|\\{1}*?';
    assert.ok(new RegExp(H.exactPattern(nasty)).test(nasty));
    assert.ok(!new RegExp(H.exactPattern('app/1.0')).test('app/1.01') && !new RegExp(H.exactPattern('app/1.0')).test('app/1x0'));
    assert.ok(new RegExp(H.exactPattern('é'.repeat(200))).test('é'.repeat(200) + ' and the rest'));
});

t('approving a program that was refused: its name without the version', () => {
    for (const [agent, want] of [['mytool/1.2 (x, y)', 'mytool/'], ['QSO One M7XXN', 'QSO One M7XXN'], ['a, b/1', ''], ['node', 'node'], ['', ''], ['Mozilla/5.0 (compatible)', '']]) {
        assert.strictEqual(H.nameToAllow(agent), want, agent);
    }
    assert.strictEqual(H.addName('', 'mytool/'), 'mytool/');
    assert.strictEqual(H.addName('GQRX,MyTool/', 'mytool/'), 'GQRX, MyTool/');
    assert.strictEqual(H.addName('GQRX', 'mytool/'), 'GQRX, mytool/');
});

t('what may not be a browser', () => {
    const chrome = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
    const safari = 'Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.0 Mobile/15E148 Safari/604.1';
    for (const [agent, headers] of [[chrome, 'lang fetch ch'], [chrome, 'lang fetch'], [safari, 'lang'], [chrome.replace('140', '72'), 'lang']]) {
        assert.strictEqual(H.oddBrowser(agent, headers), '', agent + headers);
    }
    for (const [agent, headers] of [[chrome, ''], [chrome, 'lang'], ['curl/8.7.1', 'lang fetch ch'], ['', ''], [chrome.replace('Chrome', 'HeadlessChrome'), 'lang fetch ch']]) {
        assert.notStrictEqual(H.oddBrowser(agent, headers), '', agent + headers);
    }
});

t('an address passed, gave up or never opened it', () => {
    assert.strictEqual(H.addressResult({ asked: 3, shown: 1, passed: 1 }), 'Passed');
    assert.strictEqual(H.addressResult({ asked: 3, shown: 1, passed: 0 }), 'Gave up');
    assert.strictEqual(H.addressResult({ asked: 3, shown: 0, passed: 0 }), 'Never opened it');
});

t('names from outside cannot become markup', () => {
    assert.strictEqual(H.esc('<img src=x onerror="a">\'&'), '&#60;img src=x onerror=&#34;a&#34;&#62;&#39;&#38;');
});

t('the config page does not undo what was switched here', () => {
    const c = { server: { listen: ':8080', human_check: { pass_hours: 5 } } };
    H.updateConfigCopy(c, { enabled: true });
    assert.deepStrictEqual(c, { server: { listen: ':8080', human_check: { pass_hours: 5, enabled: true } } });
    const empty = {};
    H.updateConfigCopy(empty, { enabled: true });
    assert.deepStrictEqual(empty, {}, 'a config that was not loaded must stay empty');
});

t('admin.html has the tab, its button group and the functions that are called', () => {
    const html = fs.readFileSync(path.join(STATIC, 'admin.html'), 'utf8');
    for (const s of ['src="admin-human.js"', "switchTab('human')", 'id="humanTab"', 'id="humanCheckRoot"', 'id="humanButtons"', 'id="newBanUAPattern"',
        'id="bannedUserAgentsSection"', 'function banCountry(', 'function banASNFromModal(', 'function quickBanIP(', 'let currentConfig']) {
        assert.ok(html.includes(s), s);
    }
});

t('config.yaml.example has help for every setting', () => {
    const src = fs.readFileSync(path.join(STATIC, 'config-help.js'), 'utf8');
    const from = src.indexOf('function parseYamlComments');
    const parse = vm.runInNewContext('(' + src.slice(from, src.indexOf('\n    }\n', from) + 6) + ')');
    const help = parse(fs.readFileSync(path.join(STATIC, '../config/config.yaml.example'), 'utf8'));
    for (const [key, want] of [['', /keeps out scripts/], ['.enabled', /Turn the check on/], ['.verify_url', /Address of the verify service/], ['.pass_hours', /asked again/], ['.approved_apps_only', /Only let in web browsers/], ['.also_allow', /More apps to approve/]]) {
        assert.match(String(help['server.human_check' + key]), want, key);
    }
});

console.log(`\n${pass} passed`);
