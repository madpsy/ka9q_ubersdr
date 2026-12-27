// admin.html shows text that visitors choose: user agents, web requests, chat names,
// host names. None of it may become markup or code in the operator's browser.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const file = process.env.ADMIN_HTML || path.join(__dirname, '..', 'admin.html');
const html = fs.readFileSync(file, 'utf8');
const lines = html.split('\n');

let pass = 0;
const t = (name, fn) => {
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + (process.env.STACK ? e.stack : e.message)); process.exitCode = 1; }
};

// The source of a function declared in the page's main script.
function source(name) {
    const from = html.indexOf(`        function ${name}(`);
    assert.ok(from > 0, name + ' is not in admin.html');
    return html.slice(from, html.indexOf('\n        }\n', from) + 11);
}
const ctx = () => {
    const c = vm.createContext({});
    vm.runInContext(['escapeHtml', 'jsArg', 'rdnsShort', 'renderClientTypeCell'].map(source).join('\n') + '\nconst CLIENT_TYPE_BADGE = {};', c);
    return c;
};
const undo = s => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
const BAD = `"'><img src=x onerror=alert(1)>&#39;);alert(1);('\\`;

t('there is one escapeHtml, and it handles quotes', () => {
    // A second one further down replaces the first without any warning.
    assert.strictEqual(html.match(/function escapeHtml\(/g).length, 1);
    const { escapeHtml } = ctx();
    assert.ok(!/[<>"']/.test(escapeHtml(BAD)));
    assert.strictEqual(undo(escapeHtml(BAD)), BAD);
    assert.deepStrictEqual([null, undefined, 0, false].map(escapeHtml), ['', '', '0', 'false']);
});

t('jsArg: a handler gets the text as it was, and only as text', () => {
    const { jsArg } = ctx();
    for (const s of [BAD, "O'Brien & Sons", '/a?b="c"', '', '\n</script>']) {
        const attr = jsArg(s);
        assert.ok(!/[<>"']/.test(attr), attr);
        let got; // what the browser runs is the attribute with the entities undone
        vm.runInNewContext(`f(${undo(attr)})`, { f: (...a) => { got = a; }, alert: () => assert.fail('ran') });
        assert.deepStrictEqual([...got], [s]);
    }
});

t('a row of the sessions list keeps hostile text as text', () => {
    const end = html.indexOf('${actionButtons}</td>`;');
    const from = html.lastIndexOf('row.innerHTML = `', end) + 'row.innerHTML = '.length;
    const c = ctx();
    Object.assign(c, { userAgent: BAD, chatUsername: BAD, clientType: '' });
    for (const k of ['ipDisplay', 'firstSeenDisplay', 'dailyTimeDisplay', 'audioThroughput', 'spectrumThroughput',
        'dxClusterThroughput', 'cpuNormDisplay', 'details', 'actionButtons']) c[k] = '';
    const row = vm.runInContext(html.slice(from, end + '${actionButtons}</td>`'.length), c);
    assert.ok(row.includes('&lt;img'));
    assert.ok(!row.includes('<img'));
    assert.ok(!row.includes(`"'>`));
});

// Text from outside: from the visitor, or looked up about them.
const OUTSIDE = /\b(user_?agent(Short)?|uri|referer|client_?ip|source_?ip|reverse_?dns|chat_?username|hostname|organization|org_name|isp|viaLabel|(log|mcp)\.(method|id)|idDisplay|user_?session_?id|sessionID|ban\.(ip|reason|banned_by|pattern))\b/i;

t('text from outside is never put into markup as it is', () => {
    const bad = [];
    lines.forEach((l, i) => {
        if (!/<\/?[a-z][^>]*>|title="/i.test(l)) return; // no markup on this line
        for (const [, expr] of l.matchAll(/\$\{([^{}]*)\}/g)) {
            const used = expr.replace(/"[^"]*"|'[^']*'/g, '').replace(/^[^?]*\?(?!\.|\?)/, ''); // not a mere condition
            if (OUTSIDE.test(used) && !/\b(escapeHtml|escape|jsArg|renderClientTypeCell)\(/.test(used)) bad.push(`${i + 1}: ${expr}`);
        }
    });
    assert.deepStrictEqual(bad, []);
});

t('no inline handler has escapeHtml text inside a string', () => {
    // The browser undoes the escaping before it runs the code: that is what jsArg is for.
    const bad = lines.map((l, i) => [i + 1, l]).filter(([, l]) => /\son[a-z]+="[^"]*'\$\{\s*escapeHtml\(/.test(l));
    assert.deepStrictEqual(bad.map(([n]) => n), []);
});

console.log(`\n${pass} passed`);
