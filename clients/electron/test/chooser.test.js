// The chooser page, against a DOM small enough to read.
//
// The page cannot be opened here — this is Electron's renderer and there is no
// browser in a test run — so the document is stubbed to just the parts
// chooser.js uses. That is worth doing for one thing above all: the password
// dialog decides, from what the main process answers, whether a password has
// been saved or has to be carried to the connect that saves it. Getting that
// backwards loses the password silently, and it is the kind of wrong that only
// shows up on a receiver that actually needs one.
//
// The other half is cheaper and just as easy to break: every element the script
// reaches for by id has to exist in index.html.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0;
const t = (name, fn) => {
    try { fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
};
const ta = async (name, fn) => {
    try { await fn(); console.log('ok    ' + name); pass++; }
    catch (e) { console.log('FAIL  ' + name + '\n      ' + e.message); process.exitCode = 1; }
};

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'chooser', 'chooser.js'), 'utf8');
const MARKUP = fs.readFileSync(path.join(__dirname, '..', 'chooser', 'index.html'), 'utf8');

// --- the smallest document that runs it -----------------------------------------

class Node {
    constructor(tag) {
        this.tagName = String(tag).toUpperCase();
        this.children = [];
        this.parent = null;
        this.attributes = {};
        this.listeners = new Map();
        this._class = '';
        this._text = '';
        this.hidden = false;
        this.disabled = false;
        this.value = '';
        // Enough for the one thing that writes inline styles: the pull-to-refresh
        // gutter sets its own height. A bag of properties, not a CSSStyleDeclaration
        // — nothing here reads a computed anything.
        this.style = {};
        // What a list that has not been scrolled reports. The pull gesture arms
        // on it, so a test that means "scrolled down" has to say so.
        this.scrollTop = 0;
        this.classList = {
            add: (c) => { if (!this.has(c)) this._class = (this._class + ' ' + c).trim(); },
            remove: (c) => { this._class = this._class.split(/\s+/).filter((x) => x && x !== c).join(' '); },
            contains: (c) => this.has(c),
            toggle: (c, on) => (on ? this.classList.add(c) : this.classList.remove(c)),
        };
    }

    has(c) { return this._class.split(/\s+/).includes(c); }

    get className() { return this._class; }

    set className(v) { this._class = v || ''; }

    get textContent() {
        return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text;
    }

    set textContent(v) { this._text = v == null ? '' : String(v); this.children = []; }

    appendChild(child) { child.parent = this; this.children.push(child); return child; }

    insertBefore(child, before) {
        const at = this.children.indexOf(before);
        child.parent = this;
        this.children.splice(at < 0 ? this.children.length : at, 0, child);
        return child;
    }

    replaceChildren(...kids) { this.children = kids; }

    remove() {
        if (!this.parent) return;
        this.parent.children = this.parent.children.filter((c) => c !== this);
        this.parent = null;
    }

    /**
     * Enough serialisation for the one thing that uses it: a marker icon is a
     * string of HTML, and it is built from a node so that a callsign off the
     * wire is escaped rather than injected. That escaping is the assertion.
     */
    get outerHTML() {
        const tag = this.tagName.toLowerCase();
        const inner = this.children.length
            ? this.children.map((c) => c.outerHTML).join('')
            : String(this._text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        return `<${tag} class="${this._class}">${inner}</${tag}>`;
    }

    setAttribute(name, value) { this.attributes[name] = String(value); }

    getAttribute(name) { return this.attributes[name]; }

    removeAttribute(name) { delete this.attributes[name]; }

    addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
    }

    focus() { this.focused = true; }

    /** Fires on this node and then up the tree, as a bubbling event does. */
    dispatch(type, event = {}) {
        const ev = { type, target: this, preventDefault() {}, ...event };
        for (let node = this; node; node = node.parent) {
            for (const fn of node.listeners.get(type) || []) fn.call(node, ev);
        }
        return ev;
    }

    click() { return this.dispatch('click'); }

    /** Every node under this one, for the assertions. */
    all() {
        return this.children.flatMap((c) => [c, ...c.all()]);
    }

    find(pred) { return this.all().find(pred) || null; }

    text() { return this.textContent; }
}

function makeDocument(ids) {
    const byId = new Map();
    const body = new Node('body');
    for (const id of ids) {
        const node = new Node('div');
        node.id = id;
        byId.set(id, node);
        body.appendChild(node);
    }
    return {
        body,
        byId,
        createElement: (tag) => new Node(tag),
        createElementNS: (_ns, tag) => new Node(tag),
        getElementById: (id) => byId.get(id) || null,
        // No `head`: the map loads Leaflet by appending to it, and there is no
        // Leaflet — nor a layout to draw one in — under a stub document. The
        // load rejects on the missing property, which is the path the page takes
        // in a checkout that has not been through build.sh, and the one worth
        // exercising here.
    };
}

/**
 * A Leaflet that records what it was asked to draw.
 *
 * The map is a third of this page now and none of it can be seen from a stub
 * DOM, so what is checked instead is the call sequence: that the view is fitted
 * to every pin and the operator together, that it is refitted when the set
 * changes and left alone when it does not, and that selecting a receiver repaints
 * its pin and draws the path. The shapes matter as much as the calls — a marker's
 * getLatLng answers with an object, not the array it was given, and reading it as
 * an array is the kind of wrong that only shows up on a real map.
 */
function fakeLeaflet(log, doc) {
    const layers = new Set();
    return {
        layers,
        map(id, opts) {
            log.push(['map', id, opts]);
            return {
                _zoom: 2,
                _once: [],
                stop() { return this; },
                once(ev, fn) { assert.strictEqual(ev, 'moveend'); this._once.push(fn); return this; },
                // Arrives at once, unless a test holds it in flight to see what
                // happens before it does.
                setView(ll, z) {
                    log.push(['setView', ll, z]);
                    this._zoom = z;
                    if (!log.inFlight) this.arrive();
                    return this;
                },
                arrive() { log.map = this; for (const fn of this._once.splice(0)) fn(); },
                fitBounds(b, o) { log.push(['fitBounds', b.pts, o]); return this; },
                getZoom() { return this._zoom; },
                // A map in a hidden panel measures its container as nothing, and
                // Leaflet's own fitBounds arithmetic returns NaN for that.
                getSize() { return doc.getElementById('panel-dir').hidden ? { x: 0, y: 0 } : { x: 600, y: 400 }; },
                invalidateSize() {},
                removeLayer(l) { layers.delete(l); },
            };
        },
        tileLayer(url, o) { log.push(['tileLayer', url, o]); return { addTo(m) { layers.add(this); return this; } }; },
        divIcon(o) { return { html: o.html }; },
        latLngBounds(pts) { return { pts }; },
        terminator() { return { addTo() { return this; }, setTime() {} }; },
        polyline(pts, o) {
            log.push(['polyline', pts.length, o.color]);
            return { addTo() { layers.add(this); return this; } };
        },
        marker(ll, o) {
            return {
                icon: o.icon,
                // What it was built with, kept because one of its options is
                // load-bearing off the desk: see the remote-control block.
                opts: o,
                addTo() { layers.add(this); return this; },
                bindPopup(c) { this.popup = c; return this; },
                bindTooltip(c, opts) { this.tooltip = c; this.tooltipOpts = opts; return this; },
                openTooltip() { log.push(['openTooltip', ll]); return this; },
                closeTooltip() { log.push(['closeTooltip', ll]); return this; },
                openPopup() { log.push(['openPopup', ll]); return this; },
                // An L.LatLng, which is not the array it was constructed from.
                getLatLng() { return { lat: ll[0], lng: ll[1] }; },
                setIcon(icon) { this.icon = icon; log.push(['setIcon', ll, icon.html]); return this; },
                on(ev, fn) { (this.handlers || (this.handlers = {}))[ev] = fn; return this; },
                fire(ev) { if (this.handlers && this.handlers[ev]) this.handlers[ev](); return this; },
            };
        },
    };
}

/**
 * Loads chooser.js into a context. Its top-level function declarations land on
 * the context object, which is how the tests reach keyButton and describe.
 *
 * With `leaflet`, the document grows a head whose appended scripts load, and the
 * page finds a window.L waiting — the path a staged build takes. Without it there
 * is no head at all, which is the path a checkout that skipped build.sh takes.
 */
function load(api, { ids, leaflet } = {}) {
    const document = makeDocument(ids || [...MARKUP.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    const log = [];
    const ctx = {
        document,
        window: { ubersdr: api },
        console: { log() {}, error() {} },
        setTimeout,
        clearTimeout,
        // The LAN tab keeps looking while it is open and stops on the way out,
        // so the pair has to exist here — see chooser.js, startLanScan.
        setInterval: () => 0,
        clearInterval: () => {},
    };
    if (leaflet) {
        ctx.window.L = fakeLeaflet(log, document);
        // Synchronous, so the whole build stays in microtasks and one turn of
        // the macrotask queue still drains the page's startup. Both directions
        // are recorded: a stylesheet has to go in ahead of the page's own or
        // Leaflet's colours and fonts win on document order.
        const head = [];
        document.head = {
            order: head,
            appendChild: (node) => { head.push(node); if (node.onload) node.onload(); return node; },
            prepend: (node) => { head.unshift(node); if (node.onload) node.onload(); return node; },
        };
    }
    ctx.globalThis = ctx;
    ctx.log = log;
    vm.createContext(ctx);
    vm.runInContext(SOURCE, ctx);
    return ctx;
}

// An api that records what it was asked and answers as the main process would.
function fakeApi(overrides = {}) {
    const calls = [];
    return {
        calls,
        appInfo: async () => ({ builtinAvailable: true, buildInfo: 'test', electron: '0' }),
        saved: async () => [],
        directory: async () => [],
        lan: async () => [],
        sort: async () => 'used',
        setSort: async (v) => v,
        chooser: async () => ({}),
        setChooser: async (patch) => { calls.push(['setChooser', patch]); return patch; },
        home: async () => null,
        resolve: async () => ({ ok: false, error: 'not used here' }),
        connect: async (desc) => { calls.push(['connect', desc]); return { ok: true }; },
        update: async () => {},
        remove: async () => {},
        onChanged: () => {},
        setPassword: async (target, password) => {
            calls.push(['setPassword', target, password]);
            return { ok: true, saved: true, hasPassword: !!password };
        },
        ...overrides,
    };
}

const SAVED = { id: 'abc', label: 'Shack', host: 'rx.example', port: 8080, tls: true };
const FOUND = { name: 'Somebody else', host: 'lan.local', port: 80, tls: false };

// The dialog, as it currently stands in the document.
const dialog = (ctx) => ctx.document.body.find((n) => n.has('modal-backdrop'));
const button = (root, label) => root.find((n) => n.tagName === 'BUTTON' && n.textContent === label);
const field = (root) => root.find((n) => n.tagName === 'INPUT' && n.type === 'password');
const text = (root) => root.find((n) => n.tagName === 'INPUT' && n.type === 'text');

// --- the page's own scaffolding -----------------------------------------------------

const DECLARED = new Set([...MARKUP.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));

t('every element the script reaches for exists in the page', () => {
    // A renamed id fails at load in a way nothing else here would catch: the
    // page comes up and one control silently does nothing.
    const wanted = [...SOURCE.matchAll(/\bbyId\('([^']+)'\)/g)].map((m) => m[1]);
    assert.ok(wanted.length > 5, 'found no lookups to check — has the script changed shape?');
    for (const id of new Set(wanted)) assert.ok(DECLARED.has(id), `#${id} is not in index.html`);
});

t('and so does every element it reaches for by a built-up id', () => {
    // The tabs and the sort chips are addressed as `tab-${name}` and friends,
    // which the scan above cannot see. They are the ones most likely to be
    // half-renamed, because renaming one means renaming four.
    for (const tab of ['saved', 'lan', 'dir', 'custom']) {
        for (const id of [`tab-${tab}`, `tab-${tab}-count`, `panel-${tab}`]) {
            assert.ok(DECLARED.has(id), `#${id} is not in index.html`);
        }
    }
    for (const sort of ['distance', 'listeners', 'snr', 'name']) {
        assert.ok(DECLARED.has(`dir-sort-${sort}`), `#dir-sort-${sort} is not in index.html`);
    }
});

// --- the key ------------------------------------------------------------------------

t('a receiver with no password gets a key that says so', () => {
    const ctx = load(fakeApi());
    const btn = ctx.keyButton({ ...SAVED });
    assert.ok(btn.has('key-btn'));
    // The one beside the address box is inside a form, where a button with no
    // type is a submit button — the key would connect instead of asking.
    assert.strictEqual(btn.type, 'button');
    assert.ok(!btn.has('set'), 'not lit');
    assert.match(btn.title, /^Set a password/);
    assert.ok(btn.find((n) => n.tagName === 'SVG'), 'and it is an icon, not a word');
});

t('a receiver with one gets a key that is lit', () => {
    const ctx = load(fakeApi());
    const btn = ctx.keyButton({ ...SAVED, hasPassword: true });
    assert.ok(btn.has('set'));
    assert.match(btn.title, /change or clear/);
});

t('the key opens one dialog, naming the receiver it is for', () => {
    const ctx = load(fakeApi());
    const btn = ctx.keyButton({ ...SAVED });
    btn.click();
    const box = dialog(ctx);
    assert.ok(box, 'no dialog');
    assert.ok(box.textContent.includes('Shack'), box.textContent);
    // Clicking again replaces it rather than stacking a second one.
    btn.click();
    assert.strictEqual(ctx.document.body.all().filter((n) => n.has('modal-backdrop')).length, 1);
});

ta('saving sends the password to the main process and lights the key', async () => {
    const api = fakeApi();
    const ctx = load(api);
    const row = { ...SAVED };
    const btn = ctx.keyButton(row);
    btn.click();
    field(dialog(ctx)).value = ' hunter2 ';
    button(dialog(ctx), 'Save').click();
    await new Promise(setImmediate);

    const [call] = api.calls;
    assert.strictEqual(call[0], 'setPassword');
    assert.strictEqual(call[1].id, 'abc', 'addressed by id where there is one');
    assert.strictEqual(call[2], 'hunter2', 'and trimmed — a pasted password brings spaces');
    assert.strictEqual(row.hasPassword, true);
    assert.ok(btn.has('set'));
    assert.strictEqual(dialog(ctx), null, 'and the dialog is gone');
});

ta('clearing sends an empty password and puts the key out', async () => {
    const api = fakeApi({
        setPassword: async (target, password) => ({ ok: true, saved: true, hasPassword: !!password }),
    });
    const ctx = load(api);
    const row = { ...SAVED, hasPassword: true };
    const btn = ctx.keyButton(row);
    btn.click();
    button(dialog(ctx), 'Clear').click();
    await new Promise(setImmediate);
    assert.strictEqual(row.hasPassword, false);
    assert.ok(!btn.has('set'));
});

t('there is nothing to clear on a receiver that has no password', () => {
    const ctx = load(fakeApi());
    ctx.keyButton({ ...SAVED }).click();
    assert.strictEqual(button(dialog(ctx), 'Clear').disabled, true);
});

t('an empty box is a mistake, not a way to clear it', () => {
    // Save with nothing typed would otherwise read as "remove the password",
    // which is not what the button says.
    const api = fakeApi();
    const ctx = load(api);
    ctx.keyButton({ ...SAVED, hasPassword: true }).click();
    button(dialog(ctx), 'Save').click();
    assert.strictEqual(api.calls.length, 0);
    assert.ok(dialog(ctx), 'and the dialog stays open');
    assert.match(dialog(ctx).find((n) => n.has('modal-note')).textContent, /Clear/);
});

t('cancel and escape both leave without saving', () => {
    const api = fakeApi();
    const ctx = load(api);
    const btn = ctx.keyButton({ ...SAVED });
    btn.click();
    field(dialog(ctx)).value = 'hunter2';
    button(dialog(ctx), 'Cancel').click();
    assert.strictEqual(dialog(ctx), null);

    btn.click();
    field(dialog(ctx)).dispatch('keydown', { key: 'Escape' });
    assert.strictEqual(dialog(ctx), null);
    assert.strictEqual(api.calls.length, 0);
});

ta('Enter in the box saves, because that is what Enter does in a one-field dialog', async () => {
    const api = fakeApi();
    const ctx = load(api);
    ctx.keyButton({ ...SAVED }).click();
    const input = field(dialog(ctx));
    input.value = 'hunter2';
    input.dispatch('keydown', { key: 'Enter' });
    await new Promise(setImmediate);
    assert.deepStrictEqual(api.calls[0].slice(0, 1), ['setPassword']);
    assert.strictEqual(api.calls[0][2], 'hunter2');
});

// --- a receiver that is not saved yet -------------------------------------------------

ta('a password for an unsaved receiver is kept for the connect that saves it', async () => {
    // The LAN scan and the directory: there is no entry to attach it to until
    // the connect creates one, and the main process says so.
    const api = fakeApi({
        setPassword: async (target, password) => {
            api.calls.push(['setPassword', target, password]);
            return { ok: true, saved: false, hasPassword: !!password };
        },
    });
    const ctx = load(api);
    const row = { ...FOUND };
    const btn = ctx.keyButton(row);
    btn.click();
    field(dialog(ctx)).value = 'hunter2';
    button(dialog(ctx), 'Save').click();
    await new Promise(setImmediate);

    assert.strictEqual(api.calls[0][1].id, undefined, 'addressed by host and port');
    assert.strictEqual(api.calls[0][1].host, 'lan.local');
    assert.strictEqual(row.password, 'hunter2', 'held for the connect');
    assert.strictEqual(row.hasPassword, true);
    assert.ok(btn.has('set'), 'and the key is lit either way');

    // ...and the connect button on the same row carries it.
    const connect = ctx.connectButton(row, null);
    connect.click();
    await new Promise(setImmediate);
    const sent = api.calls.find((c) => c[0] === 'connect');
    assert.strictEqual(sent[1].password, 'hunter2');
});

t('the key beside the address box names whatever is typed there', () => {
    // No row to take a name from, and it changes under the button: read at the
    // moment the dialog opens, by mouse or by keyboard.
    const ctx = load(fakeApi());
    ctx.document.getElementById('add-input').value = ' rx.example:8080 ';
    const key = ctx.document.getElementById('add-form').children
        .find((n) => n.has && n.has('key-btn'));
    assert.ok(key, 'no key in the address form');
    key.click();
    assert.ok(dialog(ctx).textContent.includes('rx.example:8080'), dialog(ctx).textContent);
});

ta('a saved receiver does not resend a password it already has', async () => {
    // Its connect is by id; the password is in the store, not in the page.
    const api = fakeApi();
    const ctx = load(api);
    ctx.connectButton({ id: 'abc', running: false }, null).click();
    await new Promise(setImmediate);
    const sent = api.calls.find((c) => c[0] === 'connect');
    assert.strictEqual(sent[1].password, undefined);
    assert.strictEqual(sent[1].id, 'abc');
});

// --- the tabs -----------------------------------------------------------------------

// Everything the startup sequence awaits is an already-resolved promise, so one
// turn of the macrotask queue drains the whole chain — including the map build,
// which fails on the stub document's missing `head` and is caught.
const settled = () => new Promise(setImmediate);

const tabOpen = (ctx) => ['saved', 'lan', 'dir']
    .find((tab) => !ctx.document.getElementById(`panel-${tab}`).hidden) || null;

ta('with nothing saved the page opens on the public directory', async () => {
    // Which is the only tab that can have anything in it for a new install —
    // opening on an empty saved list would be opening on an empty page.
    const ctx = load(fakeApi());
    await settled();
    assert.strictEqual(tabOpen(ctx), 'dir');
});

ta('with something saved it opens there instead', async () => {
    const ctx = load(fakeApi({ saved: async () => [{ ...SAVED }] }));
    await settled();
    assert.strictEqual(tabOpen(ctx), 'saved');
});

ta('and a tab chosen last time beats both', async () => {
    const ctx = load(fakeApi({
        saved: async () => [{ ...SAVED }],
        chooser: async () => ({ tab: 'lan' }),
    }));
    await settled();
    assert.strictEqual(tabOpen(ctx), 'lan');
});

ta('the local network tab keeps what it has found when a pass misses it', async () => {
    // mDNS answers a browse with whatever happened to be announcing in those
    // three seconds, which on a phone is regularly nothing. Dropping the rows
    // on that would make a receiver that is plainly there blink in and out of
    // the list.
    let pass = 0;
    const api = fakeApi({ lan: async () => (pass++ === 0 ? [{ ...FOUND }] : []) });
    const ctx = load(api, { });
    await settled();
    ctx.document.getElementById('tab-lan').click();
    await settled();
    assert.strictEqual(ctx.document.getElementById('lan-list').children.length, 1,
        'the first pass did not list what it found');

    await ctx.scanLan();
    assert.strictEqual(ctx.document.getElementById('lan-list').children.length, 1,
        'a pass that found nothing emptied the list');
    assert.strictEqual(ctx.document.getElementById('lan-status').textContent, '1 found');
});

ta('an empty local network says it is still looking, and nothing else', async () => {
    // It used to say "none found" and point at install-ubersdr-mdns.sh — a
    // verdict after one sample, and advice nobody holding a phone can act on.
    const ctx = load(fakeApi());
    await settled();
    ctx.document.getElementById('tab-lan').click();
    await settled();
    // Exactly this, and in particular not a verdict with advice attached.
    assert.strictEqual(ctx.document.getElementById('lan-status').textContent, 'searching…');
});

ta('choosing a tab shows one panel, and is remembered', async () => {
    const api = fakeApi();
    const ctx = load(api);
    await settled();
    ctx.document.getElementById('tab-saved').click();
    assert.strictEqual(tabOpen(ctx), 'saved');
    assert.ok(ctx.document.getElementById('tab-saved').has('active'));
    assert.ok(!ctx.document.getElementById('tab-dir').has('active'));
    // Field by field rather than deepStrictEqual: the patch was built inside the
    // vm and carries that realm's Object prototype, which is not this one's.
    const [, patch] = api.calls.filter((c) => c[0] === 'setChooser').pop();
    assert.strictEqual(patch.tab, 'saved');
});

// --- where the operator says they are -----------------------------------------------

t('a location is a locator or a coordinate pair, and nothing else', () => {
    const ctx = load(fakeApi());
    // Centre of the subsquare, which is the only honest point in a 100-km box.
    const grid = ctx.parsePlace(' io91wm ');
    assert.ok(Math.abs(grid.lat - 51.5208) < 0.001, `lat ${grid.lat}`);
    assert.ok(Math.abs(grid.lon - -0.125) < 0.001, `lon ${grid.lon}`);
    assert.strictEqual(grid.label, 'IO91WM');

    // Comma, space, or both: a pair arrives from a map, a GPS and a config file
    // in three different shapes.
    for (const text of ['51.507, -0.128', '51.507,-0.128', '51.507 -0.128']) {
        const pair = ctx.parsePlace(text);
        assert.ok(pair, text);
        assert.strictEqual(pair.lat, 51.507);
        assert.strictEqual(pair.lon, -0.128);
    }

    for (const bad of ['', 'somewhere', '51.507', 'ZZ99', '95, 0', '0, 200', '51.5, x']) {
        assert.strictEqual(ctx.parsePlace(bad), null, `accepted "${bad}"`);
    }
});

// --- the public directory -----------------------------------------------------------

const HERE = { lat: 51.5, lon: -0.12, city: 'London', country: 'UK', source: 'geoip' };

// Fresh conditions, or the badges and the SNR sort read as absent — which is
// exactly what a fixture with a hardcoded date would test by accident.
const fresh = () => new Date().toISOString();

const DIR = [
    {
        uuid: 'far', callsign: 'VK2ABC', name: 'Sydney loop', location: 'Sydney, Australia',
        host: 'vk2.example', port: 443, tls: true, lat: -33.87, lon: 151.21,
        countryCode: 'au', online: true, availableClients: 2, maxClients: 8, snr: 20,
        avgBandSnr: 25, conditionsAt: fresh(),
        bandConditions: { '20m': 25, '40m': 8, '10m': 2 },
    },
    {
        uuid: 'near', callsign: 'G4XYZ', name: 'Woking dipole', location: 'Woking, UK',
        host: 'g4xyz.example', port: 443, tls: true, lat: 51.32, lon: -0.56,
        countryCode: 'gb', online: true, availableClients: 0, maxClients: 4, snr: 12,
        avgBandSnr: 9, conditionsAt: fresh(), bandConditions: { '20m': 9 },
    },
    {
        uuid: 'dead', callsign: 'W1DED', name: 'Boston vertical', location: 'Boston, USA',
        host: 'w1ded.example', port: 443, tls: true, lat: 42.36, lon: -71.06,
        countryCode: 'us', online: false, availableClients: 8, maxClients: 8, snr: 40,
        avgBandSnr: 40, conditionsAt: fresh(), bandConditions: { '20m': 40 },
    },
];

const callsigns = (ctx) => ctx.document.getElementById('dir-list').children
    .map((row) => row.find((n) => n.has('call')).textContent);

const dirApi = (overrides) => fakeApi({ directory: async () => DIR.map((r) => ({ ...r })), ...overrides });

ta('the directory sorts by distance once it knows where you are', async () => {
    const ctx = load(dirApi({ home: async () => HERE }));
    await settled();
    // Woking before Sydney, and the offline one last however good it sounds.
    assert.deepStrictEqual(callsigns(ctx), ['G4XYZ', 'VK2ABC', 'W1DED']);
    assert.ok(ctx.document.getElementById('dir-sort-distance').has('active'));
});

ta('and by conditions when it does not', async () => {
    // Distance is not a sort that can quietly do nothing: with no position the
    // button is disabled and the list falls back to what it can measure.
    const ctx = load(dirApi());
    await settled();
    assert.deepStrictEqual(callsigns(ctx), ['VK2ABC', 'G4XYZ', 'W1DED']);
    assert.strictEqual(ctx.document.getElementById('dir-sort-distance').disabled, true);
    assert.ok(ctx.document.getElementById('dir-sort-snr').has('active'));
});

ta('users puts the busiest first, whatever it is hearing', async () => {
    // Busy is a different question from loud, and this order asks the first: the
    // one with nineteen of its twenty slots taken leads a receiver hearing forty
    // times better with nobody on it. The count is the cap less what is left, so
    // an instance that reports neither has no answer and sinks past both.
    const rows = [
        { ...DIR[1], uuid: 'quiet', callsign: 'QUIET', availableClients: 8, maxClients: 8, snr: 40, avgBandSnr: 40 },
        { ...DIR[1], uuid: 'mute', callsign: 'MUTE', availableClients: -1, maxClients: 0, snr: 30, avgBandSnr: 30 },
        { ...DIR[1], uuid: 'busy', callsign: 'BUSY', availableClients: 1, maxClients: 20, snr: 1, avgBandSnr: 1 },
    ];
    const ctx = load(dirApi({ directory: async () => rows.map((r) => ({ ...r })) }));
    await settled();
    ctx.document.getElementById('dir-sort-listeners').click();
    assert.deepStrictEqual(callsigns(ctx), ['BUSY', 'QUIET', 'MUTE']);
});

ta('the lit chip is the direction control, and says which way it points', async () => {
    const ctx = load(dirApi());
    await settled();
    const snr = ctx.document.getElementById('dir-sort-snr');
    const name = ctx.document.getElementById('dir-sort-name');
    // Conditions is where a chooser with no position opens, best first.
    assert.strictEqual(snr.getAttribute('data-dir'), 'desc');
    assert.deepStrictEqual(callsigns(ctx), ['VK2ABC', 'G4XYZ', 'W1DED']);

    snr.click();
    assert.strictEqual(snr.getAttribute('data-dir'), 'asc');
    // Turned round, and the offline one still last: reversing the order is not
    // licence to promote a receiver that is not there.
    assert.deepStrictEqual(callsigns(ctx), ['G4XYZ', 'VK2ABC', 'W1DED']);

    // Only the chip doing the sorting carries a direction.
    assert.strictEqual(name.getAttribute('data-dir'), undefined);
    name.click();
    assert.strictEqual(snr.getAttribute('data-dir'), undefined);
    assert.strictEqual(name.getAttribute('data-dir'), 'asc');
});

ta('a chip that was not lit opens on its own way round, not the last one used', async () => {
    // Reversing one order must not reverse the next: "Z to A" is not what
    // pressing Name after turning Conditions upside down should mean.
    const ctx = load(dirApi());
    await settled();
    ctx.document.getElementById('dir-sort-snr').click();          // desc -> asc
    ctx.document.getElementById('dir-sort-name').click();
    assert.strictEqual(ctx.document.getElementById('dir-sort-name').getAttribute('data-dir'), 'asc');
    assert.deepStrictEqual(callsigns(ctx), ['G4XYZ', 'VK2ABC', 'W1DED']);
    ctx.document.getElementById('dir-sort-name').click();         // asc -> desc
    assert.deepStrictEqual(callsigns(ctx), ['VK2ABC', 'G4XYZ', 'W1DED']);
});

ta('reversed, the receivers with no answer still sink', async () => {
    // The trap in turning a comparator round: negating `a - b` floats the rows
    // with no value to the top, so "quietest first" would open on the instances
    // that report no slots at all. They are not quiet, they are unknown.
    const rows = [
        { ...DIR[1], uuid: 'busy', callsign: 'BUSY', availableClients: 1, maxClients: 20 },
        { ...DIR[1], uuid: 'mute', callsign: 'MUTE', availableClients: -1, maxClients: 0 },
        { ...DIR[1], uuid: 'quiet', callsign: 'QUIET', availableClients: 8, maxClients: 8 },
    ];
    const ctx = load(dirApi({ directory: async () => rows.map((r) => ({ ...r })) }));
    await settled();
    const chip = ctx.document.getElementById('dir-sort-listeners');
    chip.click();
    assert.deepStrictEqual(callsigns(ctx), ['BUSY', 'QUIET', 'MUTE']);
    chip.click();
    assert.deepStrictEqual(callsigns(ctx), ['QUIET', 'BUSY', 'MUTE']);
});

ta('the direction is saved with the sort, and comes back with it', async () => {
    const api = dirApi();
    const ctx = load(api);
    await settled();
    ctx.document.getElementById('dir-sort-listeners').click();
    ctx.document.getElementById('dir-sort-listeners').click();
    // Field by field: the patch is built inside the page's context, so it does
    // not share a prototype with an object literal written out here.
    const [, patch] = api.calls.filter((c) => c[0] === 'setChooser').pop();
    assert.strictEqual(patch.dirSort, 'listeners');
    assert.strictEqual(patch.dirDir, 'asc');

    const back = load(dirApi({ chooser: async () => ({ dirSort: 'listeners', dirDir: 'asc' }) }));
    await settled();
    assert.strictEqual(back.document.getElementById('dir-sort-listeners').getAttribute('data-dir'), 'asc');
});

ta('a stored sort from before the chips had directions runs its own way', async () => {
    const ctx = load(dirApi({ chooser: async () => ({ dirSort: 'listeners' }) }));
    await settled();
    assert.strictEqual(ctx.document.getElementById('dir-sort-listeners').getAttribute('data-dir'), 'desc');
});

// --- refresh, and where you are ----------------------------------------------
//
// GeoIP is looked up once per run and remembered, which is right for a desktop
// on a fixed connection and wrong for a handset that has walked out of the
// house. Refresh is the way back.

// A home that answers differently the second time it is asked, and counts.
const movingHome = (first, second) => {
    const calls = [];
    return {
        calls,
        home: async (opts) => {
            calls.push(opts || null);
            return calls.length > 1 ? second : first;
        },
    };
};

ta('refresh asks where you are again, and says so', async () => {
    const moving = movingHome(null, HERE);
    const ctx = load(dirApi({ home: moving.home }));
    await settled();
    // Nowhere to measure from, so the distance sort is not offered.
    assert.strictEqual(ctx.document.getElementById('dir-sort-distance').disabled, true);

    ctx.document.getElementById('dir-refresh').click();
    await settled();
    assert.deepStrictEqual(moving.calls[0], null, 'the load asks plainly');
    assert.strictEqual(moving.calls[1].refresh, true, 'refresh asks for a fresh lookup');
    assert.strictEqual(ctx.document.getElementById('dir-sort-distance').disabled, false,
        'and the sort it enables comes with it');
    assert.match(ctx.document.getElementById('home-status').textContent, /London/);
});

ta('a position that has not moved does not disturb the sort', async () => {
    // The ordinary refresh: same answer, so nothing about the list's order or
    // the map's fit is invalidated and neither is touched.
    const moving = movingHome(HERE, HERE);
    const ctx = load(dirApi({ home: moving.home }));
    await settled();
    ctx.document.getElementById('dir-sort-name').click();
    ctx.document.getElementById('dir-sort-name').click();     // Z to A
    const before = callsigns(ctx);

    ctx.document.getElementById('dir-refresh').click();
    await settled();
    assert.strictEqual(ctx.document.getElementById('dir-sort-name').getAttribute('data-dir'), 'desc');
    assert.deepStrictEqual(callsigns(ctx), before);
});

ta('losing the position takes the distance sort with it', async () => {
    const moving = movingHome(HERE, null);
    const ctx = load(dirApi({ home: moving.home }));
    await settled();
    assert.ok(ctx.document.getElementById('dir-sort-distance').has('active'), 'opens on distance');

    ctx.document.getElementById('dir-refresh').click();
    await settled();
    const distance = ctx.document.getElementById('dir-sort-distance');
    assert.strictEqual(distance.disabled, true);
    assert.ok(!distance.has('active'), 'and the sort has moved off it');
    // Conditions is where setDirSort falls back to, at its own way round rather
    // than at whichever way distance happened to be pointing.
    assert.strictEqual(ctx.document.getElementById('dir-sort-snr').getAttribute('data-dir'), 'desc');
});

ta('the directory is still refreshed when the lookup throws', async () => {
    // The position is a garnish on this button; the list is the point of it.
    let asked = 0;
    const ctx = load(dirApi({
        home: async () => { asked += 1; if (asked > 1) throw new Error('offline'); return HERE; },
    }));
    await settled();
    ctx.document.getElementById('dir-refresh').click();
    await settled();
    assert.match(ctx.document.getElementById('dir-status').textContent, /3 receivers/);
    assert.match(ctx.document.getElementById('home-status').textContent, /London/,
        'and the position it already had is kept');
});

// --- pull to refresh ---------------------------------------------------------

// One finger, at a height. `touches` is what the handlers read.
const at = (y) => ({ touches: [{ clientY: y }] });

/** Drag the directory list from 0 down to `to`, and let go. */
const pull = async (ctx, to, { release = true } = {}) => {
    const list = ctx.document.getElementById('dir-list');
    list.dispatch('touchstart', at(0));
    list.dispatch('touchmove', at(to));
    if (release) list.dispatch('touchend', {});
    await settled();
    return ctx.document.getElementById('dir-pull');
};

ta('pulling the list open past its trip point refreshes it', async () => {
    const moving = movingHome(null, HERE);
    const ctx = load(dirApi({ home: moving.home }));
    await settled();

    // Twice the trip point of finger travel, the gutter following at half speed.
    await pull(ctx, 140);
    assert.strictEqual(moving.calls.length, 2, 'the same refresh the button runs');
    assert.strictEqual(moving.calls[1].refresh, true);
    // ...and unwound afterwards, whatever it showed while it was open.
    assert.strictEqual(ctx.document.getElementById('dir-pull').style.height, '0px');
    assert.strictEqual(ctx.document.getElementById('dir-pull').textContent, '');
});

ta('a short pull springs back and refreshes nothing', async () => {
    const moving = movingHome(HERE, HERE);
    const ctx = load(dirApi({ home: moving.home }));
    await settled();

    const gutter = await pull(ctx, 40);      // 20px of gutter, under the 48 trip
    assert.strictEqual(moving.calls.length, 1, 'the load, and nothing since');
    assert.strictEqual(gutter.style.height, '0px');
});

ta('the gutter says which of the two a release would be', async () => {
    const ctx = load(dirApi());
    await settled();
    const gutter = await pull(ctx, 40, { release: false });
    assert.strictEqual(gutter.textContent, 'Pull to refresh');
    ctx.document.getElementById('dir-list').dispatch('touchmove', at(140));
    assert.strictEqual(gutter.textContent, 'Release to refresh');
    assert.strictEqual(gutter.style.height, '64px', 'and stops following at its maximum');
});

ta('a list that is not at its top scrolls, and does not pull', async () => {
    const moving = movingHome(HERE, HERE);
    const ctx = load(dirApi({ home: moving.home }));
    await settled();
    ctx.document.getElementById('dir-list').scrollTop = 40;

    const gutter = await pull(ctx, 140);
    assert.strictEqual(gutter.style.height, undefined, 'never touched');
    assert.strictEqual(moving.calls.length, 1);
});

ta('a drag that goes up first is a scroll for the rest of its life', async () => {
    // The flick that ends where it started: without disarming on the upward
    // move, its return leg would pull the gutter open mid-scroll.
    const moving = movingHome(HERE, HERE);
    const ctx = load(dirApi({ home: moving.home }));
    await settled();
    const list = ctx.document.getElementById('dir-list');

    list.dispatch('touchstart', at(0));
    list.dispatch('touchmove', at(-30));
    list.dispatch('touchmove', at(140));
    list.dispatch('touchend', {});
    await settled();
    assert.strictEqual(ctx.document.getElementById('dir-pull').style.height, '0px');
    assert.strictEqual(moving.calls.length, 1);
});

ta('two fingers are not a pull', async () => {
    const moving = movingHome(HERE, HERE);
    const ctx = load(dirApi({ home: moving.home }));
    await settled();
    const list = ctx.document.getElementById('dir-list');

    list.dispatch('touchstart', { touches: [{ clientY: 0 }, { clientY: 30 }] });
    list.dispatch('touchmove', at(140));
    list.dispatch('touchend', {});
    await settled();
    assert.strictEqual(moving.calls.length, 1);
});

ta('the filter reads places and countries, not just callsigns', async () => {
    const ctx = load(dirApi({ home: async () => HERE }));
    await settled();
    const box = ctx.document.getElementById('dir-filter');
    box.value = 'sydney';
    box.dispatch('input');
    assert.deepStrictEqual(callsigns(ctx), ['VK2ABC']);
    assert.match(ctx.document.getElementById('dir-status').textContent, /1 of 3/);
});

ta('a row carries distance, free slots and the bands worth trying', async () => {
    const ctx = load(dirApi({ home: async () => HERE }));
    await settled();
    const row = ctx.document.getElementById('dir-list').children[0];   // G4XYZ, nearest
    assert.match(row.find((n) => n.has('drow-meta')).textContent, /Woking, UK/);
    // ~36 km from the fixture's home; the exact figure is the haversine's.
    assert.match(row.find((n) => n.has('drow-meta')).textContent, /\d+ km/);
    const users = row.find((n) => n.has('users'));
    assert.strictEqual(users.textContent, '0/4');
    assert.ok(users.has('full'), 'no free slots is worth seeing before connecting');
    // 20m at 9 dB is fair and shown; nothing else on that receiver clears it.
    const bands = row.find((n) => n.has('bands')).children.map((b) => b.textContent);
    assert.deepStrictEqual(bands, ['20']);
});

ta('a receiver that requires a password says so beside its callsign', async () => {
    const ctx = load(fakeApi({
        directory: async () => [{ ...DIR[0], passwordOnly: true }, { ...DIR[1], passwordOnly: false }, DIR[2]],
    }), { leaflet: true });
    await settled();
    const rows = ctx.document.getElementById('dir-list').children;
    const byCall = (c) => rows.find((r) => r.find((n) => n.has('call')).textContent === c);

    const top = byCall('VK2ABC').find((n) => n.has('drow-top')).children;
    const mark = top[top.findIndex((n) => n.has('call')) + 1];
    assert.ok(mark.has('password-mark'), 'directly to the right of the callsign');
    assert.strictEqual(mark.title, 'Requires a password');
    assert.match(byCall('VK2ABC').find((n) => n.has('key-btn')).title, /requires one/);

    for (const open of ['G4XYZ', 'W1DED']) {   // said no, and did not say
        assert.strictEqual(byCall(open).find((n) => n.has('password-mark')), null, open);
        assert.match(byCall(open).find((n) => n.has('key-btn')).title, /optional/);
    }

    // The map's card says it in words too, for a screen with no tooltips.
    const card = ctx.cardFor({ ...DIR[0], passwordOnly: true }, true);
    assert.ok(card.find((n) => n.has('popup-title')).find((n) => n.has('password-mark')));
    assert.ok(card.find((n) => n.has('popup-fact') && n.textContent === 'Requires a password'));
    assert.strictEqual(ctx.cardFor(DIR[1], true).find((n) => n.has('password-mark')), null);
});

ta('a receiver that wants a human check says so, ahead of the padlock', async () => {
    const ctx = load(fakeApi({
        directory: async () => [
            { ...DIR[0], humanCheck: true, passwordOnly: true }, { ...DIR[1], humanCheck: true }, DIR[2],
        ],
    }), { leaflet: true });
    await settled();
    const titles = {};
    for (const row of ctx.document.getElementById('dir-list').children) {
        const top = row.find((n) => n.has('drow-top')).children;
        const at = top.findIndex((n) => n.has('call'));
        titles[top[at].textContent] = top.slice(at + 1).filter((n) => n.has('entry-mark')).map((n) => n.title);
        // The check is done on the receiver's own page: it is not a password.
        if (top[at].textContent === 'G4XYZ') assert.match(row.find((n) => n.has('key-btn')).title, /optional/);
    }
    assert.deepStrictEqual(titles, {
        VK2ABC: ['Requires human verification', 'Requires a password'],
        G4XYZ: ['Requires human verification'],
        W1DED: [],
    });
    const card = ctx.cardFor({ ...DIR[1], humanCheck: true }, true);
    assert.ok(card.find((n) => n.has('popup-title')).find((n) => n.has('human-mark')));
    assert.ok(card.find((n) => n.has('popup-fact') && n.textContent === 'Requires human verification'));
});

ta('stale conditions are not drawn as conditions', async () => {
    // An instance that stopped reporting an hour ago is not a receiver hearing
    // 40 dB on 20m; it is a receiver nobody has heard from.
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const ctx = load(fakeApi({
        directory: async () => [{ ...DIR[0], conditionsAt: old }],
    }));
    await settled();
    const row = ctx.document.getElementById('dir-list').children[0];
    assert.deepStrictEqual(row.find((n) => n.has('bands')).children, []);
    assert.strictEqual(row.find((n) => n.has('badge') && !n.has('users')), null);
});

ta('a receiver picked from the list connects with everything it needs', async () => {
    const api = dirApi();
    const ctx = load(api);
    await settled();
    const row = ctx.document.getElementById('dir-list').children[0];
    button(row, 'Connect').click();
    await settled();
    const sent = api.calls.find((c) => c[0] === 'connect')[1];
    assert.strictEqual(sent.host, 'vk2.example');
    assert.strictEqual(sent.port, 443);
    assert.strictEqual(sent.tls, true);
    // And not an id: a directory row's uuid is the directory's, not the store's,
    // and main.js reads `id` as "already saved under this one".
    assert.strictEqual(sent.id, undefined);
});

ta('receivers the directory knows nothing about still sort somewhere', async () => {
    // Two rows both missing the thing being sorted on must compare equal. The
    // obvious sentinel is Infinity, and Infinity - Infinity is NaN, which sorts
    // arbitrarily — and "no position" and "stale conditions" are both ordinary.
    const blank = (uuid) => ({
        uuid, callsign: `Q${uuid}`, name: 'Nothing known', location: '',
        host: `${uuid}.example`, port: 443, tls: true, lat: null, lon: null,
        online: true, availableClients: 1, maxClients: 2, snr: 0,
        avgBandSnr: null, bandConditions: null, conditionsAt: '',
    });
    const ctx = load(fakeApi({
        directory: async () => [blank('a'), blank('b'), blank('c'), ...DIR.map((r) => ({ ...r }))],
        home: async () => HERE,
    }));
    await settled();
    assert.deepStrictEqual(callsigns(ctx), ['G4XYZ', 'VK2ABC', 'Qa', 'Qb', 'Qc', 'W1DED']);
    ctx.document.getElementById('dir-sort-snr').click();
    assert.deepStrictEqual(callsigns(ctx), ['VK2ABC', 'G4XYZ', 'Qa', 'Qb', 'Qc', 'W1DED']);
});

ta('typing a location saves it and the list starts measuring from it', async () => {
    // The one that matters here: GeoIP is often wrong by a county and sometimes
    // by a country, and a distance column measured from the wrong place is worse
    // than no distance column.
    let stored = null;
    const api = dirApi({
        setChooser: async (patch) => {
            if ('home' in patch) stored = patch.home;
            return patch;
        },
        home: async () => (stored ? { ...stored, source: 'manual' } : null),
    });
    const ctx = load(api);
    await settled();
    assert.strictEqual(ctx.document.getElementById('dir-sort-distance').disabled, true);

    ctx.document.getElementById('home-set').click();
    text(dialog(ctx)).value = 'IO91wm';
    button(dialog(ctx), 'Save').click();
    await settled();

    assert.ok(stored, 'nothing was stored');
    assert.strictEqual(stored.label, 'IO91WM');
    assert.strictEqual(dialog(ctx), null, 'and the dialog is gone');
    assert.match(ctx.document.getElementById('home-status').textContent, /IO91WM/);
    assert.strictEqual(ctx.document.getElementById('dir-sort-distance').disabled, false);
    assert.deepStrictEqual(callsigns(ctx), ['G4XYZ', 'VK2ABC', 'W1DED'], 'and is sorted by it');
});

ta('a location that is not one is refused, and nothing is saved', async () => {
    const api = dirApi();
    const ctx = load(api);
    await settled();
    api.calls.length = 0;
    ctx.document.getElementById('home-set').click();
    text(dialog(ctx)).value = 'somewhere near Woking';
    button(dialog(ctx), 'Save').click();
    await settled();
    assert.ok(dialog(ctx), 'the dialog stays open');
    assert.match(dialog(ctx).find((n) => n.has('modal-note')).textContent, /IO91wm/);
    assert.strictEqual(api.calls.filter((c) => c[0] === 'setChooser').length, 0);
});

// --- the map ------------------------------------------------------------------------

const drawn = (ctx, call) => ctx.log.filter((l) => l[0] === call);

ta('the view is fitted to every receiver and to you', async () => {
    // Not centred on one of them at a guessed zoom: the map is next to a list of
    // the same receivers, and one that opens without some of them on it reads as
    // a map of a different set.
    const ctx = load(dirApi({ home: async () => HERE }), { leaflet: true });
    await settled();
    const [fit] = drawn(ctx, 'fitBounds');
    assert.ok(fit, 'never fitted');
    assert.strictEqual(fit[1].length, 4, 'three receivers and the operator');
    // Element by element: the array was built inside the vm and carries that
    // realm's Array prototype, which deepStrictEqual counts as a difference.
    assert.strictEqual(fit[1][3][0], HERE.lat, 'the operator is a corner of it');
    assert.strictEqual(fit[1][3][1], HERE.lon);
    assert.ok(fit[2].maxZoom, 'and it will not fly to a rooftop for a single pin');
});

ta('and refitted when the set changes, but not otherwise', async () => {
    // A refit on every minute's refresh would drag the map back from wherever it
    // had been panned to; never refitting would leave a filtered list beside a
    // map of everything.
    const ctx = load(dirApi({ home: async () => HERE }), { leaflet: true });
    await settled();
    assert.strictEqual(drawn(ctx, 'fitBounds').length, 1);

    ctx.renderDirectory();
    await settled();
    assert.strictEqual(drawn(ctx, 'fitBounds').length, 1, 'the same pins refitted');

    const box = ctx.document.getElementById('dir-filter');
    box.value = 'sydney';
    box.dispatch('input');
    await settled();
    const fits = drawn(ctx, 'fitBounds');
    assert.strictEqual(fits.length, 2, 'a filter did not refit');
    assert.strictEqual(fits[1][1].length, 2, 'the one left, and you');
});

ta('two receivers at one address are both clickable', async () => {
    // Directory entries do share coordinates — a site with two radios, or an
    // operator who gave both instances the same position. Drawn at one point,
    // the second is a pin nobody can reach.
    const twin = { ...DIR[1], uuid: 'twin', callsign: 'G4XYZ2' };
    const ctx = load(fakeApi({
        directory: async () => [{ ...DIR[1] }, twin],
    }), { leaflet: true });
    await settled();
    const rows = ctx.document.getElementById('dir-list').children;
    rows[0].dispatch('click');
    const first = drawn(ctx, 'setView').pop();
    rows[1].dispatch('click');
    const second = drawn(ctx, 'setView').pop();
    assert.notDeepStrictEqual(first[1], second[1], 'both pins are at the same point');
});

ta('picking a receiver rings its pin and draws the path to it', async () => {
    const ctx = load(dirApi({ home: async () => HERE }), { leaflet: true });
    await settled();
    const rows = ctx.document.getElementById('dir-list').children;
    rows[0].dispatch('click');

    const lit = drawn(ctx, 'setIcon').filter((l) => l[2].includes('pin--selected'));
    assert.strictEqual(lit.length, 1, 'one pin lit');
    // A curve, because that is the path — a straight line on a Mercator map
    // between two distant points is not where the signal went.
    const [path] = drawn(ctx, 'polyline');
    assert.ok(path, 'no path drawn');
    assert.ok(path[1] > 2, `a great circle, not a straight line (${path[1]} points)`);

    rows[1].dispatch('click');
    const icons = drawn(ctx, 'setIcon');
    assert.strictEqual(icons.filter((l) => l[2].includes('pin--selected')).length, 2);
    assert.ok(!icons[icons.length - 2][2].includes('pin--selected'), 'and the first is put out');
});

ta('hovering a pin says what it is, without buttons it cannot reach', async () => {
    // A tooltip goes as the pointer leaves the pin, so Connect on one would be a
    // button nobody can get to. The facts are the point of the hover; the buttons
    // are the point of the click.
    const ctx = load(dirApi({ home: async () => HERE }), { leaflet: true });
    await settled();
    const pin = [...ctx.window.L.layers].find((l) => l.tooltip);
    assert.ok(pin, 'no pin bound a tooltip');
    const said = pin.tooltip.textContent;
    assert.match(said, /km away/, 'the hover card carries the distance');
    assert.match(said, /slots free/);
    assert.strictEqual(pin.tooltip.find((n) => n.tagName === 'BUTTON'), null, 'and no buttons');
    assert.ok(pin.popup.find((n) => n.tagName === 'BUTTON'), 'which the click card does have');

    // Both at once would be the same card drawn twice, one over the other.
    pin.fire('popupopen');
    assert.ok(drawn(ctx, 'closeTooltip').length, 'the tooltip stayed under the popup');
});

ta("Leaflet's stylesheet goes in ahead of the page's own", async () => {
    // Not a nicety. chooser.css overrides leaflet.css at equal specificity — the
    // popup colours, the zoom buttons, and the font-family on .leaflet-container
    // that everything inside the map inherits, flag face included. Equal
    // specificity is settled by document order, so a sheet appended after ours
    // silently wins all of it: white popups, and flags back to letters in boxes
    // on Windows.
    const ctx = load(dirApi(), { leaflet: true });
    await settled();
    const [first] = ctx.document.head.order;
    assert.ok(first, 'nothing was loaded');
    assert.strictEqual(first.rel, 'stylesheet', 'the stylesheet is not first');
    assert.match(first.href, /leaflet\.css$/);
});

ta('a tab nobody has opened does not fetch Leaflet', async () => {
    // The directory list loads whichever tab the page opened on, so the map tab
    // is instant when it is reached — but drawing it while the panel is shut
    // costs 150 KB for a tab that may never be opened, and there is nothing to
    // draw on either way.
    const ctx = load(dirApi({ saved: async () => [{ ...SAVED }] }), { leaflet: true });
    await settled();
    assert.strictEqual(tabOpen(ctx), 'saved');
    assert.strictEqual(drawn(ctx, 'map').length, 0, 'a map was built for a shut tab');
    assert.ok(callsigns(ctx).length, 'though the list behind it is ready');

    ctx.document.getElementById('tab-dir').click();
    await settled();
    assert.strictEqual(drawn(ctx, 'map').length, 1, 'and built when the tab is opened');
});

ta('a map built behind a shut tab is fitted when the tab is opened', async () => {
    // The bug this guards: a hidden panel measures as zero, and Leaflet's
    // getBoundsZoom subtracts the padding from that, divides by a negative and
    // takes its log — so the zoom comes back NaN and the map lands somewhere
    // arbitrary. Worse, it stayed there, because the fit had "happened".
    const ctx = load(dirApi({
        saved: async () => [{ ...SAVED }],
        chooser: async () => ({ tab: 'saved' }),
        home: async () => HERE,
    }), { leaflet: true });
    await settled();

    // Force the map into existence while its panel is shut, as an earlier
    // startup did by drawing the directory regardless of the tab.
    await ctx.ensureMap();
    await settled();
    assert.strictEqual(drawn(ctx, 'fitBounds').length, 0, 'fitted against a container of no size');

    ctx.document.getElementById('tab-dir').click();
    await settled();
    const fits = drawn(ctx, 'fitBounds');
    assert.strictEqual(fits.length, 1, 'never fitted once the panel had a size');
    assert.strictEqual(fits[0][1].length, 4, 'and to every pin, plus you');
});

ta('hovering a row raises its pin, and lets go of it', async () => {
    // Which dot is this row? — the question a map beside a list exists to
    // answer, and hunting the pins for the one that says "Woking, UK" is the
    // work it was supposed to save.
    const ctx = load(dirApi({ home: async () => HERE }), { leaflet: true });
    await settled();
    const rows = ctx.document.getElementById('dir-list').children;
    // Counted from here: the map sets a view of its own while it is being built.
    const moves = drawn(ctx, 'setView').length;

    rows[0].dispatch('mouseenter');
    assert.strictEqual(drawn(ctx, 'openTooltip').length, 1, 'no pin raised');

    rows[0].dispatch('mouseleave');
    assert.strictEqual(drawn(ctx, 'closeTooltip').length, 1, 'and it stayed up after the pointer left');

    // Hovering is not a reason to move the map — a pointer crossing the list on
    // its way somewhere else would drag the view through half the world.
    assert.strictEqual(drawn(ctx, 'setView').length, moves);

    // A receiver the directory has no position for has no pin to raise, and
    // hovering its row is not an error.
    const bare = load(fakeApi({
        directory: async () => [{ ...DIR[0], lat: null, lon: null }],
    }), { leaflet: true });
    await settled();
    bare.document.getElementById('dir-list').children[0].dispatch('mouseenter');
    assert.strictEqual(drawn(bare, 'openTooltip').length, 0);
});

ta('the card waits for the map to arrive, and only the last pick gets one', async () => {
    const ctx = load(dirApi(), { leaflet: true });
    await settled();
    const rows = ctx.document.getElementById('dir-list').children;
    rows[0].dispatch('click');                      // arrives; gives us the map
    const before = drawn(ctx, 'openPopup').length;
    assert.strictEqual(before, 1);

    ctx.log.inFlight = true;
    rows[1].dispatch('click');
    rows[2].dispatch('click');
    assert.strictEqual(drawn(ctx, 'openPopup').length, before, 'not while it is moving');
    ctx.log.map.arrive();
    const opened = drawn(ctx, 'openPopup').slice(before);
    assert.strictEqual(opened.length, 1);
    assert.deepStrictEqual(opened[0][1], drawn(ctx, 'setView').pop()[1]);
});

ta('a callsign from the directory cannot become markup on a pin', async () => {
    // A marker icon is a string of HTML, and every callsign on it comes off the
    // wire. Built from a node and serialised, so the escaping is the DOM's.
    const ctx = load(fakeApi({
        directory: async () => [{ ...DIR[0], callsign: '<img src=x onerror=alert(1)>' }],
    }), { leaflet: true });
    await settled();
    ctx.document.getElementById('dir-list').children[0].dispatch('click');
    const [icon] = drawn(ctx, 'setIcon');
    assert.ok(icon[2].includes('&lt;img'), icon[2]);
    assert.ok(!icon[2].includes('<img'), 'unescaped markup reached the icon');
});

ta('no Leaflet is a missing map, not a missing directory', async () => {
    // What a checkout that has not run build.sh gets — and what the stub
    // document reproduces, having no head to append a script to.
    const ctx = load(dirApi());
    await settled();
    assert.strictEqual(ctx.document.getElementById('dir-map').hidden, true);
    assert.strictEqual(ctx.document.getElementById('map-fallback').hidden, false);
    assert.strictEqual(callsigns(ctx).length, 3, 'and the list is all still there');
});

// --- a remote control ---------------------------------------------------------------
//
// The same page runs on a television: the Android build is sideloaded onto Fire
// TV sticks, where the only input is a D-pad and the WebView delivers it as the
// four arrow keys and enter. Nothing else. That turns two ordinary-looking
// choices into structural ones — nothing on the page may swallow an arrow key,
// because an arrow key is how you leave anything, and anything worth pressing
// has to be somewhere focus can actually land.
//
// Neither is visible from a stub DOM as *behaviour*, so what is checked is the
// shape that produces it: the options the map and its pins are built with, and
// the handlers the rows carry.

ta('the map does not swallow the arrow keys', async () => {
    const ctx = load(dirApi(), { leaflet: true });
    await settled();
    const [built] = drawn(ctx, 'map');
    assert.ok(built, 'no map was built');
    assert.strictEqual(built[2].keyboard, false,
        "Leaflet's keyboard handler pans on the arrows and calls preventDefault and "
        + 'stopPropagation on every one — on a remote that is a trap with no way out, '
        + 'because there is no Tab to leave by and Back closes the app');
});

ta('and neither does a pin', async () => {
    // A marker with keyboard on is a tab stop carrying role="button", and there
    // is one per receiver in the directory. Turning the map's own handler off
    // and leaving these on trades a trap for a field of several hundred
    // identical stops to cross.
    const ctx = load(dirApi(), { leaflet: true });
    await settled();
    const pins = [...ctx.window.L.layers].filter((l) => l.opts);
    assert.strictEqual(pins.length, DIR.length, 'no pins drawn');
    for (const pin of pins) assert.strictEqual(pin.opts.keyboard, false);
});

ta('a row in the directory is somewhere focus can land', async () => {
    // Before this the only focusable things in the list were the two buttons at
    // the foot of each row, so arrowing down it skipped everything the row
    // actually says and the pin on the map never moved.
    const ctx = load(dirApi(), { leaflet: true });
    await settled();
    const rows = ctx.document.getElementById('dir-list').children;
    assert.ok(rows.length, 'no rows to land on');
    for (const row of rows) assert.strictEqual(row.tabIndex, 0, 'the row is not a focus stop');
});

ta('and enter on one connects to it', async () => {
    // The centre button of a remote is the only one it has, and on a lit row it
    // means "this one". Picking alone left the operator a second trip, into the
    // row's buttons, to do what they pressed it for.
    const api = dirApi({ home: async () => HERE });
    const ctx = load(api, { leaflet: true });
    await settled();
    const [row] = ctx.document.getElementById('dir-list').children;
    row.dispatch('keydown', { key: 'Enter' });
    await settled();
    assert.strictEqual(api.calls.filter(([c]) => c === 'connect').length, 1, 'enter did not connect');
});

ta('arriving on a row picks it, so the map follows the focus', async () => {
    const ctx = load(dirApi({ home: async () => HERE }), { leaflet: true });
    await settled();
    const [row] = ctx.document.getElementById('dir-list').children;
    row.dispatch('focus');
    assert.ok(row.has('selected'), 'the row was not picked');
    assert.strictEqual(drawn(ctx, 'openPopup').length, 1, 'and the map did not follow it');
});

ta('space picks it, and does not also scroll the list', async () => {
    const api = dirApi();
    const ctx = load(api, { leaflet: true });
    await settled();
    const [row] = ctx.document.getElementById('dir-list').children;
    let prevented = false;
    row.dispatch('keydown', { key: ' ', preventDefault: () => { prevented = true; } });
    assert.ok(row.has('selected'), 'the row was not picked');
    assert.ok(prevented, 'space is the browser\'s page-down until somebody says otherwise');
    assert.ok(!api.calls.some(([c]) => c === 'connect'), 'and it connected, which a click does not');
});

// --- the D-pad in the directory ------------------------------------------------
//
// On a Fire TV focus moves by geometry, and a click listener counts as a place
// to land — which Leaflet gives the map and every pin. From the sort chips the
// map was nearer than the list, so the D-pad jumped straight over it. The
// directory routes its own arrows now; these hold it to never handing one on.

const press = (node, key, extra = {}) => {
    let prevented = false;
    node.dispatch('keydown', { key, preventDefault: () => { prevented = true; }, ...extra });
    return prevented;
};
const DIR_SORT_IDS = ['dir-sort-distance', 'dir-sort-listeners', 'dir-sort-snr', 'dir-sort-name'];

const unfocus = (ctx) => { for (const n of ctx.document.body.all()) n.focused = false; };

ta('down and up walk the rows', async () => {
    const ctx = load(dirApi(), { leaflet: true });
    await settled();
    const rows = ctx.document.getElementById('dir-list').children;
    assert.ok(rows.length >= 2, 'need two rows to walk');
    assert.ok(press(rows[0], 'ArrowDown'), 'down was handed on');
    assert.ok(rows[1].focused, 'down did not reach the next row');
    unfocus(ctx);
    assert.ok(press(rows[1], 'ArrowUp'), 'up was handed on');
    assert.ok(rows[0].focused, 'up did not reach the row above');
});

ta('up off the top row goes back to the lit sort chip, not the map', async () => {
    const ctx = load(dirApi(), { leaflet: true });
    await settled();
    const [row] = ctx.document.getElementById('dir-list').children;
    assert.ok(press(row, 'ArrowUp'));
    const lit = DIR_SORT_IDS.map((id) => ctx.document.getElementById(id)).find((n) => n.has('active'));
    assert.ok(lit && lit.focused, 'focus did not go back to the sort chips');
});

ta('down off the bottom row stays put rather than falling off the list', async () => {
    const ctx = load(dirApi(), { leaflet: true });
    await settled();
    const rows = ctx.document.getElementById('dir-list').children;
    const last = rows[rows.length - 1];
    assert.ok(press(last, 'ArrowDown'), 'an arrow handed on is an arrow sent to the map');
    assert.ok(!ctx.document.body.all().some((n) => n.focused), 'focus went somewhere');
});

ta('right and left walk a row: the row, its key, its Connect', async () => {
    const ctx = load(dirApi(), { leaflet: true });
    await settled();
    const [row] = ctx.document.getElementById('dir-list').children;
    const key = row.find((n) => n.has('key-btn'));
    const connect = button(row, 'Connect');
    assert.ok(press(row, 'ArrowRight') && key.focused, 'right from the row missed the key');
    unfocus(ctx);
    assert.ok(press(key, 'ArrowRight') && connect.focused, 'right from the key missed Connect');
    unfocus(ctx);
    assert.ok(press(connect, 'ArrowRight'), 'right off the end was handed on — to the map');
    assert.ok(!connect.focused && !row.focused && !key.focused);
    assert.ok(press(key, 'ArrowLeft') && row.focused, 'left from the key missed the row');
    unfocus(ctx);
    assert.ok(press(row, 'ArrowLeft'), 'left off the row was handed on');
});

ta('an arrow on a row button still does not press the row', async () => {
    const api = dirApi();
    const ctx = load(api, { leaflet: true });
    await settled();
    const rows = ctx.document.getElementById('dir-list').children;
    const connect = button(rows[0], 'Connect');
    assert.ok(press(connect, 'ArrowDown') && rows[1].focused, 'down from Connect missed the next row');
    assert.ok(!api.calls.some(([c]) => c === 'connect'));
});

ta('a modified arrow, and any other key, is left alone', async () => {
    const ctx = load(dirApi(), { leaflet: true });
    await settled();
    const [row] = ctx.document.getElementById('dir-list').children;
    for (const mod of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey']) {
        assert.ok(!press(row, 'ArrowDown', { [mod]: true }), `${mod}+ArrowDown was taken`);
    }
    for (const key of ['Escape', 'a', 'Tab']) assert.ok(!press(row, key), `${key} was taken`);
    assert.ok(!row.has('selected'), 'and none of them picked it either');
});

ta('down from a sort chip lands in the list', async () => {
    // The move the browser would not make: the list is a scroller of its own,
    // and the map beside it was the nearer target.
    const ctx = load(dirApi(), { leaflet: true });
    await settled();
    const [first] = ctx.document.getElementById('dir-list').children;
    for (const id of [...DIR_SORT_IDS, 'dir-refresh']) {
        unfocus(ctx);
        assert.ok(press(ctx.document.getElementById(id), 'ArrowDown'), `${id} handed down on`);
        assert.ok(first.focused, `down from ${id} missed the list`);
    }
});

ta('...on the receiver already picked, when there is one', async () => {
    const ctx = load(dirApi(), { leaflet: true });
    await settled();
    const rows = ctx.document.getElementById('dir-list').children;
    rows[1].dispatch('click');
    unfocus(ctx);
    press(ctx.document.getElementById('dir-sort-name'), 'ArrowDown');
    assert.ok(rows[1].focused && !rows[0].focused);
});

ta('the chips stop at their ends, since past Refresh is the map', async () => {
    const ctx = load(dirApi(), { leaflet: true });
    await settled();
    const refresh = ctx.document.getElementById('dir-refresh');
    const name = ctx.document.getElementById('dir-sort-name');
    assert.ok(press(refresh, 'ArrowRight'), 'right off Refresh was handed on');
    assert.ok(!ctx.document.body.all().some((n) => n.focused));
    assert.ok(press(refresh, 'ArrowLeft') && name.focused, 'left from Refresh missed Name');
    // Up is not ours: the filter and the tabs are above, and the browser finds
    // both without help.
    assert.ok(!press(name, 'ArrowUp'));
});

ta('down from the filter is the chips, and its caret keeps left and right', async () => {
    const ctx = load(dirApi(), { leaflet: true });
    await settled();
    const filter = ctx.document.getElementById('dir-filter');
    assert.ok(press(filter, 'ArrowDown'));
    assert.ok(DIR_SORT_IDS.some((id) => {
        const n = ctx.document.getElementById(id);
        return n.focused && n.has('active');
    }), 'down from the filter missed the lit chip');
    filter.value = 'abc';
    filter.selectionStart = 1;
    assert.ok(!press(filter, 'ArrowRight'), 'the caret lost right mid-word');
    filter.selectionStart = 3;
    assert.ok(press(filter, 'ArrowRight'), 'right at the end was handed on — to the map');
});

ta('a press meant for Connect is not also a press on the row', async () => {
    // keydown bubbles and the button is inside the row, so the row's handler
    // sees this one. Only the row being the focused element means the row was
    // what was pressed — which is why the guard is on target rather than on
    // hunting upwards for an enclosing button the way the click handler does.
    const ctx = load(dirApi({ home: async () => HERE }), { leaflet: true });
    await settled();
    const [row] = ctx.document.getElementById('dir-list').children;
    const connect = button(row, 'Connect');
    assert.ok(connect, 'no Connect button on the row');
    connect.dispatch('keydown', { key: 'Enter' });
    assert.ok(!row.has('selected'), 'the row was picked by a press meant for the button');
    assert.strictEqual(drawn(ctx, 'openPopup').length, 0, 'and the map moved for it');
});

ta('the focus ring is drawn, wherever it lands', async () => {
    // On a desktop a missing ring is a gap; on a television it is the whole
    // interface, because the ring *is* the cursor. `:focus-visible` rather than
    // `:focus` so it stays the keyboard's, and the two inputs are named again
    // because they set `outline: none` at a specificity a bare pseudo-class
    // cannot reach — a rule that loses is the same as no rule at all.
    const css = fs.readFileSync(path.join(__dirname, '..', 'chooser', 'chooser.css'), 'utf8')
        // Comments out of the way first: they sit between the last `}` and the
        // selector, so to a rule-shaped regex they *are* part of the selector.
        .replace(/\/\*[\s\S]*?\*\//g, '');
    const ringing = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
        .filter(([, , body]) => /outline:\s*\d/.test(body))
        .flatMap(([, sel]) => sel.split(',').map((x) => x.trim()));
    assert.ok(ringing.length, 'nothing draws a focus ring');
    assert.ok(ringing.includes(':focus-visible'), 'no ring for focus in general');
    for (const kind of ['text', 'password']) {
        assert.ok(
            ringing.includes(`input[type="${kind}"]:focus-visible`),
            `the ${kind} input still answers with outline: none, which wins on specificity`,
        );
    }
    // Not `:focus`, which would leave a ring on every button a mouse has
    // touched. The inputs keep a `:focus` rule of their own and it is a border
    // colour, not an outline — which is what the filter above separates them by.
    assert.ok(!ringing.some((sel) => /:focus\b(?!-visible)/.test(sel)),
        'a :focus rule draws a ring for the pointer too');
});

// Printed on the way out, so the async cases above are counted whichever order
// they settle in — the same shape as wsserver.test.js.
process.on('exit', () => console.log(`\n${pass} passed`));
