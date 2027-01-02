'use strict';

// Chooser page logic. Everything talks to the main process through the
// window.ubersdr surface exposed by preload.js; the DOM is built with
// createElement throughout so instance-supplied strings are never markup.
//
// Three tabs, because the three lists answer different questions and only one
// of them is ever the question at hand: saved receivers ("back to the one I
// use"), the local network ("the box in the shack"), and the public directory
// ("somewhere else in the world"). Stacked in one column they made the page a
// scroll, and the directory — the longest list, and the only one with a map —
// sat below two hundred pixels of the other two.

const api = window.ubersdr;

const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
};

const byId = (id) => document.getElementById(id);

let builtinAvailable = false;
// Whether the host offers a choice of frontend at all.
//
// The desktop client does: its bundle and an instance's server can drift apart,
// and both are equally reachable from a desktop, so which to run is a real
// question per receiver. A host that ships one UI and only ever runs that one
// says so here (clients/capacitor), and the picker is not drawn — a disabled
// control on every row would be answering a question nobody can ask. Absent
// means yes, so a host that says nothing behaves as it always has.
let uiChoice = true;
// Whether a saved receiver's details are worth a press-and-hold.
//
// Off unless a host asks for it. On a desktop the row already carries what it
// can and the rest is a right-click away in the window it opens; on a phone
// there is no hover, no title attribute and no room on the row, so the address
// a receiver is actually reached at — the one thing needed to check a saved
// entry is the one you meant — has nowhere to be seen at all.
let rowDetails = false;
let sortBy = 'used';

// How the saved list is ordered.
//
// By use, because the question this page answers is "where do I listen", and
// the answer is a receiver somebody keeps coming back to rather than whichever
// one they happened to open last — one evening spent trying receivers from the
// directory would otherwise bury a daily driver under a dozen one-offs.
//
// Recency is the tie-break, not the rule: it is what separates entries that are
// level (including every entry saved before counting existed, which start at
// zero together), and it keeps the order stable rather than arbitrary. Somebody
// who does want the old behaviour has the picker beside the heading.
const SORTS = {
    used: (a, b) => (b.useCount || 0) - (a.useCount || 0)
        || (b.lastUsed || '').localeCompare(a.lastUsed || ''),
    recent: (a, b) => (b.lastUsed || '').localeCompare(a.lastUsed || ''),
};

// ---- row rendering ---------------------------------------------------------

// Primary/secondary line format follows the TUI picker: "CALLSIGN · Name",
// then "Location · host · n/m free · SNR · vX".
function describe(row) {
    let primary = row.label || row.name || `${row.host}:${row.port}`;
    if (row.callsign && !primary.toUpperCase().includes(row.callsign.toUpperCase())) {
        primary = `${row.callsign} · ${primary}`;
    }
    const parts = [];
    if (row.location) parts.push(row.location);
    parts.push(`${row.tls ? 'https' : 'http'}://${row.host}:${row.port}`);
    if (row.availableClients >= 0 && row.maxClients > 0) {
        parts.push(`${row.availableClients}/${row.maxClients} free`);
    }
    if (row.snr > 0) parts.push(`SNR ${row.snr} dB`);
    if (row.version) parts.push(`v${row.version}`);
    // Saved receivers only; LAN and directory rows have no count to show.
    // Silent at zero rather than reading "0 visits", which would be a claim
    // about a receiver saved before counting existed — those have been visited
    // an unknown number of times, not none.
    if (row.useCount > 0) parts.push(`${row.useCount} ${row.useCount === 1 ? 'visit' : 'visits'}`);
    return { primary, secondary: parts.join(' · ') };
}

function makeRow(row, actions) {
    const div = el('div', 'row');
    const info = el('div', 'info');
    const { primary, secondary } = describe(row);
    const primaryEl = el('div', 'primary', primary);
    if (row.running) primaryEl.appendChild(el('span', 'live', '● connected'));
    info.appendChild(primaryEl);
    info.appendChild(el('div', 'secondary', secondary));
    div.appendChild(info);
    const actionBox = el('div', 'actions');
    for (const action of actions) actionBox.appendChild(action);
    div.appendChild(actionBox);
    return div;
}

function connectButton(desc, statusEl) {
    const btn = el('button', null, desc.running ? 'Show' : 'Connect');
    btn.addEventListener('click', async () => {
        btn.disabled = true;
        const res = await api.connect(desc);
        btn.disabled = false;
        if (!res.ok) showStatus(statusEl, res.error, true);
        else refreshSaved();
    });
    return btn;
}

// ---- the password key ------------------------------------------------------
//
// Optional, and rarely wanted: most receivers ask for nothing, so this is an
// icon rather than a field on every row — a box marked "password" beside two
// hundred directory entries would suggest they all need one. The icon lights up
// where a password is set, which is the one thing worth seeing at a glance.
//
// What it holds is v2's bypass password (see static/v2/src/radio/session.js).
// In a browser it is typed into the start overlay and forgotten when the tab
// closes; the desktop client's saved list exists so that things are not typed
// twice, so here it is kept — in the OS keychain where the platform has one.

const SVG_NS = 'http://www.w3.org/2000/svg';

function keyIcon() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const bow = document.createElementNS(SVG_NS, 'circle');
    bow.setAttribute('cx', '8');
    bow.setAttribute('cy', '15.5');
    bow.setAttribute('r', '4');
    const blade = document.createElementNS(SVG_NS, 'path');
    blade.setAttribute('d', 'M10.9 12.6 20.5 3M18 5.5l2.5 2.5M15 8.5l2 2');
    svg.appendChild(bow);
    svg.appendChild(blade);
    return svg;
}

// One modal at a time, and Escape closes it — a dialog that can be stacked or
// stranded is a dialog somebody has to close by quitting the app.
let openModal = null;

function closeModal() {
    if (!openModal) return;
    openModal.remove();
    openModal = null;
}

/**
 * The shell every dialog on this page shares: a backdrop that closes on Escape
 * or a click outside, and one modal box inside it.
 *
 * @param {Node[]} content  the body of the dialog, top to bottom
 * @returns {Node} the modal, so a caller can go on appending to it
 */
function showModal(content) {
    closeModal();
    const backdrop = el('div', 'modal-backdrop');
    const modal = el('div', 'modal');
    for (const node of content) modal.appendChild(node);

    backdrop.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') { event.preventDefault(); closeModal(); }
    });
    // A click on the page behind it, not one that started inside and ended out.
    backdrop.addEventListener('mousedown', (event) => {
        if (event.target === backdrop) closeModal();
    });

    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);
    openModal = backdrop;
    return modal;
}

// ---- settings --------------------------------------------------------------
//
// Everything here is about what happens *after* a receiver is chosen, which is
// why none of it is a tab: the tabs are four ways of finding one.
//
// The host decides what it can offer, through `appInfo()`: `appSettings` — a
// phone can open the operating system's own page for the app and a desktop has
// no such page — and `logs`, a log the host keeps and can save. A control the
// host cannot honour is left out rather than shown disabled, because a switch
// that does nothing when pressed is worse than one that is not there.

/** One row: a title, a sentence about it, and the control on the right. */
function settingRow(title, note, control) {
    const row = el('div', 'set-row');
    const text = el('div', 'set-text');
    text.appendChild(el('div', 'set-title', title));
    if (note) text.appendChild(el('div', 'set-note', note));
    row.appendChild(text);
    const box = el('div', 'set-control');
    box.appendChild(control);
    row.appendChild(box);
    return row;
}

/**
 * A destructive button that asks first, in place.
 *
 * The second press is the confirmation — no second dialog on top of this one,
 * which the modal helper could not stack anyway, and no "are you sure" that has
 * to be read to find out what it is about. It goes back to its first state if
 * it is not pressed again, so a stray tap cannot be left armed.
 */
function dangerButton(label, arm, run) {
    const btn = el('button', 'danger', label);
    let armed = false;
    let timer = null;
    btn.addEventListener('click', async () => {
        if (!armed) {
            armed = true;
            btn.textContent = arm;
            timer = setTimeout(() => { armed = false; btn.textContent = label; }, 4000);
            return;
        }
        clearTimeout(timer);
        armed = false;
        btn.disabled = true;
        btn.textContent = 'Done';
        await run();
        setTimeout(() => { btn.disabled = false; btn.textContent = label; }, 1200);
    });
    return btn;
}

/** A heading over a run of settings. */
function settingGroup(title) {
    return el('div', 'set-group', title);
}

async function showSettings() {
    const [info, state] = await Promise.all([api.appInfo(), api.chooser()]);

    // Three parts rather than one list, because this page is the one that grows:
    // every setting anybody adds lands here, and a dialog that is simply a tall
    // column puts its title off the top and its Done button off the bottom the
    // moment it outgrows a screen. The title and the way out stay put; the rows
    // between them scroll.
    const modal = showModal([]);
    modal.classList.add('modal--sheet');
    const head = el('div', 'modal__head');
    head.appendChild(el('h3', null, 'Settings'));
    const body = el('div', 'modal__body');
    const foot = el('div', 'modal__foot');
    modal.append(head, body, foot);

    // Everything below appends to the scrolling middle.
    const add = (node) => body.appendChild(node);

    // Where the interface settings live. The wording is what it *does* rather
    // than the word "scope": "shared" and "per receiver" are the two answers
    // somebody has in mind before they open this.
    const scope = el('select');
    for (const [value, label] of [['shared', 'Shared'], ['receiver', 'Per receiver']]) {
        const option = el('option', null, label);
        option.value = value;
        scope.appendChild(option);
    }
    scope.value = state.prefsScope === 'receiver' ? 'receiver' : 'shared';
    scope.addEventListener('change', () => api.setChooser({ prefsScope: scope.value }));
    add(settingGroup('Interface'));
    add(settingRow(
        'Panels and settings',
        'Shared: every receiver opens with the same layout, filters and display '
        + 'settings. Per receiver: each keeps its own. The two are stored apart, so '
        + 'switching shows what that side last held — and takes effect on the next '
        + 'receiver you open.',
        scope,
    ));

    const auto = el('input', 'switch');
    auto.type = 'checkbox';
    auto.setAttribute('role', 'switch');
    auto.checked = state.autoConnect === true;
    auto.addEventListener('change', () => api.setChooser({ autoConnect: auto.checked }));
    // The receiver layout, where choosing is worth offering: room for both
    // layouts, on a machine that cannot comfortably work the docks. This is
    // v2's own setting, reached through the host — see
    // static/v2/src/lib/shellPref.js, which is also where the same rule about
    // when to offer it lives, and these are its queries written out.
    //
    // A phone has room for one layout, and a machine with a hovering pointer is
    // what the docks are *for*, so on either of those this row would be a
    // control that changes nothing anybody would see. What is left is a
    // touchscreen — a tablet — and a machine with no pointer at all, which is a
    // television.
    //
    // Room for the docks in *some* orientation, not in this one: a tablet
    // crosses the breakpoint every time it is turned over, and a row that came
    // and went with the orientation would be missing exactly when somebody in
    // portrait went looking for it. Same rule and same queries as v2 — see
    // SHELL_ROOM_QUERY there.
    const touch = window.matchMedia('(any-pointer: coarse)').matches;
    const roomy = window.matchMedia('(min-width: 901px), (min-height: 901px)').matches;
    const hover = window.matchMedia('(hover: hover) and (pointer: fine)').matches;
    // Which way this row *opens* on a machine nobody has answered for — the
    // default v2 will apply, so that the control says what the next receiver
    // will actually do rather than "Full" over a receiver drawing the other
    // one. The pointer query and the Fire TV model token, which is the short
    // half of v2's isTelevision(); the long half is a list of smart-TV names
    // this page has no reason to carry, because a television reaching this
    // dialog at all is one of the apps, and both of those run on a stick.
    const tv = window.matchMedia('(pointer: none)').matches
        || /;\s*AFT[A-Z0-9]*[\s;)]/.test(navigator.userAgent);
    if (api.prefGet && roomy && (touch || !hover)) {
        const stored = await api.prefGet('ubersdr.v2.shell').catch(() => null);
        const layout = el('select');
        for (const [value, label] of [['full', 'Full'], ['minimal', 'Simple']]) {
            const option = el('option', null, label);
            option.value = value;
            layout.appendChild(option);
        }
        layout.value = stored === 'minimal' || stored === 'full'
            ? stored
            : (tv ? 'minimal' : 'full');
        layout.addEventListener('change', () => api.prefSet('ubersdr.v2.shell', layout.value));
        add(settingRow(
            'Receiver layout',
            'Full: panels docked either side of the spectrum. Simple: one panel at a '
            + 'time over a full-width waterfall, as a phone gets — and what a television '
            + 'opens with, the docks being more than four arrow keys can work. Takes '
            + 'effect on the next receiver you open, and can also be changed in its '
            + 'Display panel.',
            layout,
        ));
    }

    // Whether the operator's system shows the receiver's media controls.
    //
    // v2's own setting, reached through the host like the layout above, and one
    // field of a blob that holds three others — so this reads it, changes the
    // one, and writes the rest back untouched.
    //
    // It is offered here because the blob is *shared*: turned off on one
    // receiver it is off on every other, and the only way back is the Media
    // Session panel inside a receiver whose controls have already stopped
    // working. On a phone that is a lock screen with no frequency, no artwork
    // and dead skip buttons, and nothing anywhere saying why.
    if (api.prefGet) {
        let media = {};
        try { media = JSON.parse(await api.prefGet('ubersdr.v2.media')) || {}; }
        catch (e) { media = {}; }
        const lock = el('input', 'switch');
        lock.type = 'checkbox';
        lock.setAttribute('role', 'switch');
        // Absent means v2's own default, which it decides per platform — see
        // defaultEnabled in static/v2/src/radio/media/support.js. Only an
        // explicit false is off, which is the rule v2 reads it by too, so an
        // untouched setting is left untouched rather than written on sight.
        lock.checked = media.enabled !== false;
        lock.addEventListener('change', () => {
            media.enabled = lock.checked;
            api.prefSet('ubersdr.v2.media', JSON.stringify(media));
        });
        add(settingRow(
            'Media controls',
            'Show the receiver in the system’s own media controls — the lock screen on '
            + 'a phone — with its frequency, mode and the operator’s photo, and answer '
            + 'the play, pause and skip buttons there. Takes effect on the next receiver '
            + 'you open, and can also be changed in its Media Session panel.',
            lock,
        ));
    }

    add(settingGroup('Starting up'));
    add(settingRow(
        'Open the last receiver on launch',
        'Straight into the one you used last, without stopping here. The chooser is '
        + 'still behind it — stopping the receiver comes back to this page.',
        auto,
    ));

    if (info.appSettings || info.logs) add(settingGroup('This device'));
    if (info.appSettings) {
        const open = el('button', 'ghost', 'Open');
        open.addEventListener('click', () => api.openAppSettings().catch(() => {}));
        add(settingRow(
            'Notifications',
            'Asked for once, and the answer is remembered by the system rather than by '
            + 'this app — so changing your mind is done in the system’s own settings.',
            open,
        ));
    }

    // The app's log, saved as a file rather than shown here: what it is for is
    // sending to somebody with a problem report, and a phone screen of
    // timestamps helps nobody read it. The host keeps it (AppLog.java on
    // Android, applog.js on the desktop) and says where the file went; the
    // answer replaces the note so it is visible without another dialog.
    if (info.logs && api.saveLogs) {
        const save = el('button', 'ghost', 'Download');
        const note = 'What the app recorded about connecting, the receiver page’s errors and '
            + 'any crash — to send with a problem report. It names the receivers you '
            + 'connected to and nothing else, and stays on this device until you save it.'
            + (info.logShare ? ' Download also opens the share sheet, to send it straight away.' : '');
        const row = settingRow('Logs', note, save);
        const noteEl = row.querySelector('.set-note');
        save.addEventListener('click', async () => {
            save.disabled = true;
            save.textContent = 'Saving…';
            let res;
            try { res = await api.saveLogs(); } catch (err) { res = { ok: false, error: err.message }; }
            // `shared`: the host also opened its share sheet with the log
            // attached (Android), so the note says where the copy went and
            // that the sheet is the quick way to send it.
            let said;
            if (!res || !res.ok) {
                said = `Could not save the log: ${(res && res.error) || 'unknown error'}`;
            } else if (res.saveError) {
                said = `Could not save it to Downloads (${res.saveError}), but it can still be sent `
                    + 'from the share sheet.';
            } else {
                said = `Saved ${res.name} to ${res.where || 'Downloads'}.`
                    + (res.shared ? ' Choose an app in the share sheet to send it.' : '');
            }
            noteEl.textContent = said;
            save.textContent = 'Download';
            save.disabled = false;
        });
        add(row);
    }

    const danger = el('div', 'set-danger');
    danger.appendChild(settingRow(
        'Reset settings',
        'Puts the interface back as it came: layout, panels, filters and display '
        + 'settings, in both of the stores above. Your saved receivers are not touched.',
        dangerButton('Reset', 'Press again', () => api.resetPrefs()),
    ));
    danger.appendChild(settingRow(
        'Forget all receivers',
        'Removes every saved receiver and the passwords stored with them. The list '
        + 'itself, not the settings — these are two different regrets.',
        dangerButton('Forget all', 'Press again', async () => {
            await api.clearReceivers();
            refreshSaved();
        }),
    ));
    add(danger);

    // What used to be along the bottom of the chooser, on the page that is
    // actually about the app rather than under the list of receivers.
    //
    // Including the warning, which is the half worth keeping: a build with no
    // interface staged still runs, and every receiver then opens with whatever
    // UI it serves — which is a surprising thing to discover from the outside
    // and impossible to guess at.
    const about = el('div', 'set-about');
    about.appendChild(el('div', null, `UberSDR ${info.version || ''}`.trim()));
    about.appendChild(el('div', null, info.builtinAvailable
        ? `interface: ${info.buildInfo || 'staged'}`
        : 'no interface staged (run build.sh) — receivers open with the UI they serve'));

    // The same policy the stores link to, reachable from inside the app.
    //
    // An ordinary link, because both hosts already send an external URL to the
    // system browser — Electron through setWindowOpenHandler, the mobile
    // clients through the plugin's launchIntent — so nothing here has to know
    // that a chooser window is not a browser.
    const links = el('div', 'set-links');
    const privacy = el('a', null, 'Privacy policy');
    privacy.href = 'https://ubersdr.org/privacy-client.html';
    privacy.target = '_blank';
    privacy.rel = 'noopener';
    links.appendChild(privacy);
    about.appendChild(links);
    add(about);

    const done = el('button', null, 'Done');
    done.addEventListener('click', closeModal);
    foot.appendChild(done);
    done.focus();
}

/**
 * @param {object} row     the receiver — a saved entry, or a LAN/directory row
 * @param {function} done  called with the new hasPassword once it is settled
 */
function askPassword(row, done) {
    const { primary } = describe(row);

    const input = document.createElement('input');
    input.type = 'password';
    input.placeholder = row.hasPassword ? 'Saved — type to replace' : 'Password';
    input.autocomplete = 'off';

    const note = el('div', 'modal-note');
    note.hidden = true;

    const modal = showModal([
        el('h3', null, 'Password'),
        el('p', 'modal-target', primary),
        el('p', null,
            'Optional. A bypass password given to you by this receiver’s operator — it '
            + 'is sent to this receiver only, and is used automatically every time you connect.'),
        input,
        note,
    ]);

    const actions = el('div', 'modal-actions');
    const clear = el('button', 'danger', 'Clear');
    // Nothing to clear on a receiver that has none: a button that cannot do
    // anything is one somebody clicks to find out.
    clear.disabled = !row.hasPassword;
    const cancel = el('button', 'ghost', 'Cancel');
    const save = el('button', null, 'Save');

    const settle = async (password) => {
        save.disabled = true;
        clear.disabled = true;
        const res = await api.setPassword({
            id: row.id, host: row.host, port: row.port, tls: row.tls,
        }, password);
        if (!res.saved) {
            // Not a saved receiver yet — one from the scan or the directory.
            // It travels with the connect that creates the entry.
            row.password = password;
        }
        row.hasPassword = !!password;
        closeModal();
        if (done) done(row.hasPassword);
    };

    save.addEventListener('click', () => {
        const value = input.value.trim();
        if (!value) {
            note.textContent = 'Enter a password, or use Clear to remove the one saved.';
            note.hidden = false;
            input.focus();
            return;
        }
        settle(value);
    });
    clear.addEventListener('click', () => settle(''));
    cancel.addEventListener('click', closeModal);

    actions.appendChild(clear);
    actions.appendChild(el('span', 'modal-spacer'));
    actions.appendChild(cancel);
    actions.appendChild(save);
    modal.appendChild(actions);

    input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') { event.preventDefault(); save.click(); }
    });
    input.focus();
}

// What a receiver asks for before it lets somebody in, as icons beside its
// callsign — the same two, in the same order, as the web directory. Beside the
// callsign rather than on the key: the key says what is saved here, and these
// say what the receiver wants, which stays true once a password is saved.
//
// Each shape is [tag, attributes]; a stroked one is drawn as a line, the rest
// are filled.
const ENTRY_MARKS = [
    {
        // A person with a tick.
        wanted: (row) => row.humanCheck,
        className: 'human-mark',
        label: 'Requires human verification',
        viewBox: '0 0 22 16',
        width: 17,
        shapes: [
            ['circle', { cx: 7, cy: 4.2, r: 3.7 }],
            ['path', { d: 'M0 16v-1.5a5.5 5.5 0 0 1 5.5-5.5h3a5.5 5.5 0 0 1 5.5 5.5V16z' }],
            ['path', {
                d: 'M14.2 6.6l2.3 2.4 4.3-4.9',
                fill: 'none',
                stroke: 'currentColor',
                'stroke-width': 2.2,
                'stroke-linecap': 'round',
                'stroke-linejoin': 'round',
            }],
        ],
    },
    {
        // A padlock.
        wanted: (row) => row.passwordOnly,
        className: 'password-mark',
        label: 'Requires a password',
        viewBox: '0 0 14 16',
        width: 11,
        shapes: [
            ['path', { d: 'M3.5 7.5V4.6a3.5 3.5 0 0 1 7 0v2.9', fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }],
            ['rect', { x: 1, y: 7, width: 12, height: 9, rx: 1.6 }],
        ],
    },
];

const entryMarksOf = (row) => ENTRY_MARKS.filter((mark) => mark.wanted(row));

function entryMark({ className, label, viewBox, width, shapes }) {
    const node = el('span', `entry-mark ${className}`);
    node.title = label;
    node.setAttribute('role', 'img');
    node.setAttribute('aria-label', label);
    const svg = document.createElementNS(SVG_NS, 'svg');
    const attrs = { viewBox, width, height: 12, fill: 'currentColor', 'aria-hidden': 'true' };
    for (const [name, value] of Object.entries(attrs)) svg.setAttribute(name, value);
    for (const [tag, shape] of shapes) {
        const part = document.createElementNS(SVG_NS, tag);
        for (const [name, value] of Object.entries(shape)) part.setAttribute(name, value);
        svg.appendChild(part);
    }
    node.appendChild(svg);
    return node;
}

function keyButton(row, done) {
    const btn = el('button', 'ghost key-btn');
    // Explicit, because this one sits inside the address form, and a button in a
    // form with no type is a submit button — clicking the key would connect.
    btn.type = 'button';
    btn.appendChild(keyIcon());
    const label = () => {
        btn.classList.toggle('set', !!row.hasPassword);
        btn.title = row.hasPassword
            ? 'A password is saved for this receiver — click to change or clear it'
            : `Set a password for this receiver (${row.passwordOnly ? 'it requires one' : 'optional'})`;
        btn.setAttribute('aria-label', btn.title);
    };
    label();
    btn.addEventListener('click', () => askPassword(row, () => {
        label();
        if (done) done();
    }));
    return btn;
}

function showStatus(node, text, isError) {
    if (!node) return;
    node.textContent = text || '';
    if (node.classList.contains('status')) {
        node.hidden = !text;
        node.classList.toggle('error', !!isError);
    }
}

// ---- geography -------------------------------------------------------------
//
// Ported from static/v2/src/lib/callsign.js rather than imported: the chooser is
// a plain page with no bundler, and these are two short functions with no
// dependencies. Both are the same arithmetic the web UI uses, so a distance read
// here and one read in a receiver window agree.

/** Great-circle distance in km (haversine on a 6371 km sphere). */
function distanceKm(fromLat, fromLon, toLat, toLon) {
    if ([fromLat, fromLon, toLat, toLon].some((v) => !Number.isFinite(v))) return null;
    const rad = (d) => (d * Math.PI) / 180;
    const dp = rad(toLat - fromLat);
    const dl = rad(toLon - fromLon);
    const a = Math.sin(dp / 2) ** 2
        + Math.cos(rad(fromLat)) * Math.cos(rad(toLat)) * Math.sin(dl / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * A great-circle path between two points, as [lat, lon] pairs for a polyline.
 *
 * Drawn as a curve because it is one: a straight line on a Mercator map between
 * two distant points is not the path the signal took, and on HF the difference
 * is most of what makes a receiver on the far side of the world interesting.
 * The same interpolation the web UI's callsign map uses, so the two draw the
 * same arc between the same two stations.
 */
function geodesicPoints(lat1, lon1, lat2, lon2, steps = 64) {
    const rad = (d) => (d * Math.PI) / 180;
    const deg = (r) => (r * 180) / Math.PI;
    const p1 = rad(lat1);
    const l1 = rad(lon1);
    const p2 = rad(lat2);
    const l2 = rad(lon2);
    const d = 2 * Math.asin(Math.sqrt(
        Math.sin((p2 - p1) / 2) ** 2
        + Math.cos(p1) * Math.cos(p2) * Math.sin((l2 - l1) / 2) ** 2,
    ));
    // The same point twice: one vertex, and no division by a sine of nothing.
    if (!d || !Number.isFinite(d)) return [[lat1, lon1]];
    const pts = [];
    for (let i = 0; i <= steps; i++) {
        const f = i / steps;
        const A = Math.sin((1 - f) * d) / Math.sin(d);
        const B = Math.sin(f * d) / Math.sin(d);
        const x = A * Math.cos(p1) * Math.cos(l1) + B * Math.cos(p2) * Math.cos(l2);
        const y = A * Math.cos(p1) * Math.sin(l1) + B * Math.cos(p2) * Math.sin(l2);
        const z = A * Math.sin(p1) + B * Math.sin(p2);
        pts.push([deg(Math.atan2(z, Math.sqrt(x * x + y * y))), deg(Math.atan2(y, x))]);
    }
    return pts;
}

/** A 4- or 6-character Maidenhead locator as the centre of its square. */
function maidenheadToLatLon(locator) {
    if (typeof locator !== 'string') return null;
    const loc = locator.trim().toUpperCase();
    if (!/^[A-R]{2}[0-9]{2}([A-X]{2})?$/.test(loc)) return null;

    let lon = -180 + (loc.charCodeAt(0) - 65) * 20 + parseInt(loc[2], 10) * 2;
    let lat = -90 + (loc.charCodeAt(1) - 65) * 10 + parseInt(loc[3], 10) * 1;

    if (loc.length >= 6) {
        lon += (loc.charCodeAt(4) - 65) * (2 / 24);
        lat += (loc.charCodeAt(5) - 65) * (1 / 24);
        // Centre of the subsquare rather than its corner.
        lon += 1 / 24;
        lat += 0.5 / 24;
    } else {
        lon += 1;
        lat += 0.5;
    }
    return { lat, lon };
}

/** A two-letter country code as its flag, the way the web UI draws one. */
function countryFlag(code) {
    if (!code || code.length !== 2) return '';
    return String.fromCodePoint(...[...code.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

/**
 * What the operator typed into the location box: "51.5, -0.12" or "IO91wm".
 * Returns a position with a label of its own, or null.
 */
function parsePlace(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return null;

    const grid = maidenheadToLatLon(trimmed);
    if (grid) return { ...grid, label: trimmed.toUpperCase() };

    // Comma, whitespace or both — a pair copied out of a map, a GPS or a config
    // file arrives in all three shapes.
    const pair = trimmed.split(/[,\s]+/).filter(Boolean);
    if (pair.length !== 2) return null;
    const lat = Number(pair[0]);
    const lon = Number(pair[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
    return { lat, lon, label: `${lat.toFixed(3)}, ${lon.toFixed(3)}` };
}

// ---- what we know about a saved receiver ------------------------------------

/** The address this receiver is actually reached at. */
function urlOf(row) {
    const scheme = row.tls ? 'https' : 'http';
    const bare = row.port === (row.tls ? 443 : 80);
    const host = String(row.host || '').includes(':') ? `[${row.host}]` : row.host;
    return `${scheme}://${host}${bare ? '' : `:${row.port}`}`;
}

function whenLabel(iso) {
    if (!iso) return 'never';
    const then = new Date(iso);
    if (Number.isNaN(then.getTime())) return 'never';
    const mins = Math.round((Date.now() - then.getTime()) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins} min ago`;
    const hours = Math.round(mins / 60);
    if (hours < 24) return `${hours} h ago`;
    return then.toLocaleDateString();
}

/**
 * Everything the chooser holds about one saved receiver.
 *
 * Facts rather than controls: the row already has the buttons, and a dialog
 * that could also disconnect or forget would be a second place to do both. The
 * address is the point of it — a saved entry names itself by callsign and
 * location, which is not enough to tell two receivers apart when somebody has
 * added the same station twice by two different names.
 */
function showDetails(row) {
    const rows = [
        ['Address', urlOf(row)],
        ['Callsign', row.callsign || '—'],
        ['Location', row.location || '—'],
        ['Version', row.version || '—'],
        ['Password', row.hasPassword ? 'saved' : 'none'],
        ['Certificate', row.insecureTLS ? 'self-signed, trusted here' : 'verified normally'],
        ['Visits', String(row.useCount || 0)],
        ['Last used', whenLabel(row.lastUsed)],
        // The origin its settings live under, which is why the port is kept and
        // not reassigned — see the store.
        ['Local port', String(row.localPort || '—')],
    ];

    const list = el('div', 'details');
    for (const [label, value] of rows) {
        const line = el('div', 'details__row');
        line.appendChild(el('span', 'details__key', label));
        line.appendChild(el('span', 'details__val', value));
        list.appendChild(line);
    }

    const modal = showModal([
        el('h3', null, describe(row).primary),
        list,
    ]);

    const actions = el('div', 'modal-actions');
    actions.appendChild(el('div', 'modal-spacer'));
    const close = el('button', null, 'Close');
    close.addEventListener('click', closeModal);
    actions.appendChild(close);
    modal.appendChild(actions);
}

/**
 * Press and hold, for a touchscreen with nowhere to put a tooltip.
 *
 * Cancelled by movement, because the list scrolls: a hold that survived a drag
 * would open a dialog every time somebody flicked past a row. `contextmenu` is
 * suppressed for the same press — Android raises its own text-selection menu at
 * about the same moment, and two things answering one gesture is neither.
 */
function onHold(node, fn) {
    let timer = null;
    let from = null;
    const stop = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        from = null;
    };
    node.addEventListener('pointerdown', (event) => {
        if (event.pointerType === 'mouse') return;
        from = { x: event.clientX, y: event.clientY };
        timer = setTimeout(() => { timer = null; fn(); }, 450);
    });
    node.addEventListener('pointermove', (event) => {
        if (!from) return;
        if (Math.abs(event.clientX - from.x) + Math.abs(event.clientY - from.y) > 10) stop();
    });
    node.addEventListener('pointerup', stop);
    node.addEventListener('pointercancel', stop);
    node.addEventListener('contextmenu', (event) => {
        if (from || timer) event.preventDefault();
    });
}

// ---- saved receivers -------------------------------------------------------

async function refreshSaved() {
    const list = byId('saved-list');
    const entries = await api.saved();
    entries.sort(SORTS[sortBy] || SORTS.used);
    list.replaceChildren();
    setCount('saved', entries.length);

    // The tab goes away with the list. Saved is the one tab that is empty
    // rather than merely slow — nothing saved yet, or everything forgotten —
    // and the other three are each a way of filling it, so an empty Saved tab
    // offers nothing to do from a page whose whole job is offering things to
    // do. It comes back on its own: this runs on every change to the list.
    byId('tab-saved').hidden = entries.length === 0;
    // Standing on it when it goes is possible — the last receiver deleted from
    // the row it is on, or the whole list forgotten from settings — and leaves
    // an empty panel under no tab. Somewhere is better than nowhere, and the
    // directory is where somebody with nothing saved starts anyway.
    if (!entries.length && activeTab === 'saved') showTab('dir');

    for (const entry of entries) {
        let uiSelect = null;
        if (uiChoice) {
            uiSelect = el('select');
            for (const [value, label] of [['builtin', 'built-in UI'], ['remote', "instance's UI"]]) {
                const opt = el('option', null, label);
                opt.value = value;
                uiSelect.appendChild(opt);
            }
            uiSelect.value = entry.ui === 'remote' || !builtinAvailable ? 'remote' : 'builtin';
            uiSelect.disabled = !builtinAvailable;
            uiSelect.title = builtinAvailable
                ? 'Which frontend to run: the bundle shipped with this app, or the one the instance serves'
                : 'No bundled UI staged — run build.sh to enable the built-in option';
            uiSelect.addEventListener('change', () => api.update(entry.id, { ui: uiSelect.value }));
        }

        const remove = el('button', 'danger', 'Remove');
        remove.addEventListener('click', async () => {
            await api.remove(entry.id);
            refreshSaved();
        });

        const status = byId('add-status');
        const rowEl = makeRow(entry, [
            keyButton(entry),
            uiSelect,
            connectButton({ id: entry.id, running: entry.running }, status),
            remove,
        ].filter(Boolean));
        if (rowDetails) onHold(rowEl, () => showDetails(entry));
        list.appendChild(rowEl);
    }
    return entries.length;
}

// ---- LAN discovery ---------------------------------------------------------
//
// A rolling scan, rather than one shot reported as a verdict.
//
// mDNS is not a question with an answer so much as a signal that comes and
// goes. A browse can return nothing with the receiver sitting right there —
// the announcement has not been repeated yet, Wi-Fi has just woken, the phone
// has moved between access points, or the local-network permission the first
// browse exists to ask for has not been granted at the moment it asks. One
// sample of that reported as "none found" is wrong more often than it is right.
//
// It used to be reported that way, and with advice to go and run
// install-ubersdr-mdns.sh, which is worse than nothing on a phone: there is no
// shell to run it in, it is the *receiver's* machine that would need it anyway,
// and the receiver it is telling you about usually turns up a few seconds
// later. So the tab simply keeps looking while it is open, and says only what
// it has.
//
// What it has found stays found. Rows accumulate in `lanFound` rather than
// being replaced each pass, so a receiver that answered once does not flicker
// out of the list because the next browse happened to miss it — the same
// bargain the saved list makes, and the right one here: something you can see
// and connect to beats an empty list that is momentarily more truthful.

const LAN_RESCAN_MS = 5000;

// host:port -> row, in the order first seen. A Map, so a receiver that answers
// every pass is updated in place rather than listed again.
const lanFound = new Map();
let lanTimer = null;
let lanScanning = false;
// What the list was last drawn from. Redrawing only on a real change keeps a
// five-second timer from rebuilding the rows under somebody's finger.
let lanDrawn = '';

const lanKey = (row) => `${row.host}:${row.port}`;

function renderLan() {
    const list = byId('lan-list');
    list.replaceChildren();
    for (const row of lanFound.values()) {
        list.appendChild(makeRow(row, [
            keyButton(row),
            connectButton(row, byId('add-status')),
        ]));
    }
    setCount('lan', lanFound.size);
}

async function scanLan() {
    // One at a time, and not at all while nobody can see the result: a browse
    // costs a multicast round trip and three seconds of radio.
    if (lanScanning || document.hidden) return;
    lanScanning = true;
    const status = byId('lan-status');
    try {
        for (const row of await api.lan()) lanFound.set(lanKey(row), row);
        const drawn = JSON.stringify([...lanFound.values()]);
        if (drawn !== lanDrawn) {
            lanDrawn = drawn;
            renderLan();
        }
        status.textContent = lanFound.size ? `${lanFound.size} found` : 'searching…';
    } catch (err) {
        // Said, but not dwelt on: the next pass is seconds away, and whatever
        // has already been found is still on the screen and still connectable.
        status.textContent = lanFound.size
            ? `${lanFound.size} found`
            : `scan failed: ${err.message}`;
    }
    lanScanning = false;
}

function startLanScan() {
    if (lanTimer) return;
    scanLan();
    lanTimer = setInterval(scanLan, LAN_RESCAN_MS);
}

function stopLanScan() {
    clearInterval(lanTimer);
    lanTimer = null;
}

// ---- the map ---------------------------------------------------------------
//
// Leaflet and OpenStreetMap tiles, the same pairing the web UI's start and
// callsign maps use — so a receiver seen here and the same receiver seen from
// inside a session look alike.
//
// The library is loaded on demand from files staged beside this page rather than
// bundled into it: it is 150 KB that only this one tab wants, and a run that
// never opens the directory never reads it off disk. Its absence is survivable
// and says so — a checkout that has not been through build.sh still lists every
// receiver, it just cannot draw them.

const TILE_URL = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
const LEAFLET_JS = 'vendor/leaflet.js';
const LEAFLET_CSS = 'vendor/leaflet.css';
const TERMINATOR_JS = 'vendor/L.Terminator.js';

// What a click on a list row zooms to, if the map is not already closer in.
const PICK_ZOOM = 7;
// As close as fitting will go on its own. Without it a filter narrowed to one
// receiver fits a single point and lands on its rooftop, which says less about
// where it is than a view of the country it is in.
const FIT_MAX_ZOOM = 8;

/**
 * Append a script, or prepend a stylesheet.
 *
 * The direction matters for the sheet. Leaflet's own CSS styles its popups white
 * with dark text, its zoom buttons white, and — the one that reaches furthest —
 * sets a font-family on `.leaflet-container`, which is where the flag face would
 * otherwise be inherited from. chooser.css overrides all three at equal
 * specificity, and equal specificity is settled by document order, so a sheet
 * appended to the head after ours quietly wins every one of them.
 *
 * Prepending puts the library first, which is where a library belongs: the page's
 * own sheet is the one that should have the last word about the page.
 */
function loadAsset(tag, attrs) {
    return new Promise((resolve, reject) => {
        const node = document.createElement(tag);
        node.onload = () => resolve();
        node.onerror = () => reject(new Error(`failed to load ${attrs.src || attrs.href}`));
        for (const [key, value] of Object.entries(attrs)) node[key] = value;
        if (tag === 'link') document.head.prepend(node);
        else document.head.appendChild(node);
    });
}

let map = null;
let mapReady = null;          // the in-flight or settled build, so it happens once
let mapFailed = false;
let terminator = null;
// key -> { marker, row, pos: [lat, lon] }. The row and the position are kept
// beside the marker rather than read back off it: the icon has to be rebuilt
// when the selection moves, and the position it was actually drawn at may be a
// nudge off the row's own (see spread).
const markers = new Map();
let homeMarker = null;
let homePath = null;          // the great circle to whichever row is selected
// What the current view was fitted to. The map refits when the set of pins
// changes — first load, a filter typed, a receiver appearing or going away — and
// not otherwise, so a view somebody has panned to survives the minute's refresh.
let fittedTo = '';
// A fit asked for but not yet possible: { ends, signature }. See fitView.
let pendingFit = null;
// The rows the map is showing, so opening the tab can draw them without the
// list being rebuilt underneath the scroll position.
let shownRows = [];

/** A stable identity for a directory row, for markers and selection. */
const keyOf = (row) => row.uuid || `${row.host}:${row.port}`;

async function buildMap() {
    await Promise.all([
        loadAsset('link', { rel: 'stylesheet', href: LEAFLET_CSS }),
        loadAsset('script', { src: LEAFLET_JS, async: false }),
    ]);
    const L = window.L;
    if (!L) throw new Error('leaflet loaded but defined nothing');

    map = L.map('dir-map', {
        // On, unlike the maps inside the web UI. Those sit in scrolling columns,
        // where a wheel that zoomed would trap the pointer on its way past; this
        // one is a whole column of a page that does not scroll at all — the list
        // beside it does its own — so there is nothing for the wheel to do
        // instead, and a map that ignores it reads as a picture. It also gives
        // trackpad pinch back, which Chromium delivers as ctrl+wheel.
        scrollWheelZoom: true,
        attributionControl: false,
        worldCopyJump: true,
        // Off, and this one is not a nicety. Leaflet's keyboard handler makes
        // the container a tab stop and then binds the four arrows to panning —
        // preventDefault and stopPropagation on every one of them. On a desktop
        // that is survivable, because Tab still leaves; on a remote control it
        // is a dead end. A Fire TV delivers its D-pad to the WebView as arrow
        // keys and nothing else, so focus reaching the map was focus staying on
        // the map until the app was killed.
        //
        // Nothing is lost by turning it off: this map is a picker, not a thing
        // to explore. Choosing a receiver from it is choosing a row, the list
        // beside it is the keyboard's way in, and select() already drives the
        // view from there.
        keyboard: false,
    }).setView([25, 0], 2);

    L.tileLayer(TILE_URL, { maxZoom: 19 }).addTo(map);

    // Grey where it is night, which on HF is half the reason to look at a map
    // of receivers at all. Best-effort: the map is worth having without it.
    try {
        await loadAsset('script', { src: TERMINATOR_JS, async: false });
        if (L.terminator) {
            terminator = L.terminator({ fillOpacity: 0.28, color: '#000', weight: 1 }).addTo(map);
            setInterval(() => { if (terminator) terminator.setTime(); }, 60000);
        }
    } catch { /* no terminator, and nothing else lost */ }

    return map;
}

/**
 * The map, built on first use and resized on every return to the tab.
 *
 * The resize is not optional: the panel is `hidden` until its tab is chosen, so
 * a map built while it was hidden measured its container as nothing and drew a
 * single tile in the corner.
 */
async function ensureMap() {
    if (mapFailed) return null;
    if (!mapReady) {
        mapReady = buildMap().catch((err) => {
            mapFailed = true;
            byId('dir-map').hidden = true;
            byId('map-fallback').hidden = false;
            byId('map-fallback').textContent = `No map: ${err.message}`;
            return null;
        });
    }
    const m = await mapReady;
    if (m) {
        m.invalidateSize();
        // The container may only now have acquired a size — see fitView.
        fitView(m);
    }
    return m;
}

/**
 * Fit the view to the pins, once the map is in a position to measure them.
 *
 * A Leaflet map in a hidden panel measures its container as nothing, and fitting
 * to nothing is not a no-op: getBoundsZoom subtracts the padding from a zero
 * size, divides by a negative, and takes the log of it, so the zoom comes back
 * NaN and the map lands somewhere arbitrary. It then stays there, because as far
 * as the code was concerned the fit had happened.
 *
 * So the fit is held until the container has a size, and retried on the way into
 * the tab. Nothing else about drawing needs the map to be visible; this is the
 * one measurement that does.
 */
function fitView(m) {
    if (!pendingFit) return;
    const size = m.getSize();
    if (!size.x || !size.y) return;
    m.fitBounds(window.L.latLngBounds(pendingFit.ends), {
        padding: [30, 30],
        maxZoom: FIT_MAX_ZOOM,
    });
    fittedTo = pendingFit.signature;
    pendingFit = null;
}

function pinIcon(L, row) {
    const wrap = el('div', 'pin-wrap');
    const classes = ['pin'];
    if (!row.online) classes.push('pin--offline');
    if (keyOf(row) === selected) classes.push('pin--selected');
    wrap.appendChild(el('div', classes.join(' ')));
    if (row.callsign) wrap.appendChild(el('div', 'pin-label', row.callsign));
    // A dot, so the anchor is its centre rather than a point at the bottom.
    return L.divIcon({
        html: wrap.outerHTML,
        className: 'pin-icon',
        iconSize: [20, 20],
        iconAnchor: [10, 10],
        popupAnchor: [0, -10],
    });
}

/**
 * What a pin says about its receiver.
 *
 * Two audiences, one card. On hover it is a tooltip — the answer to "what is
 * this one", which is the question a map of forty-five identical dots mostly
 * raises — and there it stops at the facts: a tooltip vanishes as the pointer
 * leaves the pin, so a button on one is a button that cannot be reached. On a
 * click it is a popup, which stays, and there the same card carries Connect and
 * the password key.
 *
 * @param {boolean} actions  whether to append the buttons.
 */
function cardFor(row, actions) {
    const box = el('div', 'popup');
    const title = el('div', 'popup-title');
    const flag = countryFlag(row.countryCode);
    if (flag) title.appendChild(el('span', 'flag', flag));
    title.appendChild(el('span', null, row.callsign || row.name));
    for (const mark of entryMarksOf(row)) title.appendChild(entryMark(mark));
    box.appendChild(title);
    if (row.name && row.name !== row.callsign) box.appendChild(el('div', 'popup-name', row.name));

    const facts = [];
    if (row.location) facts.push(row.location);
    if (Number.isFinite(row.distance)) facts.push(`${Math.round(row.distance)} km away`);
    if (row.availableClients >= 0 && row.maxClients > 0) {
        facts.push(`${row.availableClients} of ${row.maxClients} slots free`);
    }
    if (row.grid) facts.push(row.grid);
    // In words as well as icons: this card is where a touchscreen, which has no
    // tooltips, gets to read what the icons on the row mean.
    for (const mark of entryMarksOf(row)) facts.push(mark.label);
    if (!row.online) facts.push('Offline');
    for (const fact of facts) box.appendChild(el('div', 'popup-fact', fact));

    if (actions) {
        const buttons = el('div', 'popup-actions');
        buttons.appendChild(keyButton(row));
        buttons.appendChild(connectButton(row, byId('add-status')));
        box.appendChild(buttons);
    }
    return box;
}

/** Two receivers at one address: spiral them apart so both can be clicked. */
function spread(rows) {
    const used = new Map();
    return rows.map((row) => {
        const at = `${row.lat.toFixed(4)},${row.lon.toFixed(4)}`;
        const n = used.get(at) || 0;
        used.set(at, n + 1);
        if (!n) return [row.lat, row.lon];
        const angle = n * 60 * (Math.PI / 180);
        const r = 0.0006 * (Math.floor(n / 6) + 1);
        return [row.lat + r * Math.cos(angle), row.lon + r * Math.sin(angle)];
    });
}

async function drawMarkers(rows) {
    shownRows = rows;
    // The directory list loads whichever tab the page opened on, so that the map
    // tab is instant when it is reached. Drawing it is a different matter: with
    // the panel hidden there is nothing to draw on, and building a map to find
    // that out fetches 150 KB for a tab nobody has opened. showTab draws when it
    // opens one.
    if (!mapReady && activeTab !== 'dir') return;
    const m = await ensureMap();
    if (!m) return;
    const L = window.L;

    for (const pin of markers.values()) m.removeLayer(pin.marker);
    markers.clear();

    const placed = rows.filter((row) => row.lat != null && row.lon != null);
    const points = spread(placed);
    placed.forEach((row, i) => {
        // keyboard: false for the reason the map itself carries, plus one of
        // its own. A marker with it on is a tab stop, and there are as many
        // markers as the directory has receivers with coordinates — several
        // hundred — so the map would go from swallowing focus to being a field
        // of identical stops to cross. The rows are the list of receivers;
        // these are where they are.
        const marker = L.marker(points[i], { icon: pinIcon(L, row), keyboard: false })
            .addTo(m)
            .bindPopup(cardFor(row, true), { closeButton: true, minWidth: 190 })
            .bindTooltip(cardFor(row, false), {
                direction: 'top',
                offset: [0, -12],
                className: 'pin-tip',
                opacity: 1,
            });
        marker.on('click', () => select(keyOf(row), { fromMap: true }));

        // The hover card and the click card are the same card, so showing both
        // at once would be the receiver's details drawn twice, one over the
        // other. The popup is the one that was asked for, so it wins.
        let popupOpen = false;
        marker.on('popupopen', () => { popupOpen = true; marker.closeTooltip(); });
        marker.on('popupclose', () => { popupOpen = false; });
        marker.on('tooltipopen', () => { if (popupOpen) marker.closeTooltip(); });

        markers.set(keyOf(row), { marker, row, pos: points[i] });
    });

    if (homeMarker) { m.removeLayer(homeMarker); homeMarker = null; }
    if (home) {
        homeMarker = L.marker([home.lat, home.lon], {
            icon: L.divIcon({
                html: el('div', 'home-pin').outerHTML,
                className: 'pin-icon',
                iconSize: [20, 20],
                iconAnchor: [10, 10],
            }),
            // Under the receivers: it is the reference point, not a destination.
            zIndexOffset: -1000,
            interactive: false,
        }).addTo(m);
    }

    drawPath();

    // Everything on screen at once, the operator included. Refitted whenever the
    // set of pins changes — the first load, a filter typed, a receiver appearing
    // or dropping out — and left alone otherwise, so a view somebody has panned
    // or zoomed to survives the next refresh.
    // At least one receiver, not merely something to fit: the map is drawn once
    // as the tab opens and again when the directory answers, and the first of
    // those has only the home pin to work with. Fitting to that would zoom to
    // the operator's own town for a moment and then jump out — one view change
    // where there should be none. Until there are receivers the map stays on the
    // world it opened with, which is also the honest picture of a directory that
    // is empty or did not load.
    const ends = home ? [...points, [home.lat, home.lon]] : points;
    const signature = ends.map((p) => `${p[0].toFixed(3)},${p[1].toFixed(3)}`).join(' ');
    if (points.length && signature !== fittedTo) pendingFit = { ends, signature };
    fitView(m);
}

/**
 * The path from the operator to the receiver they have picked out.
 *
 * The web UI's callsign map draws exactly this between a station and the
 * receiver hearing it, and it is the same question here: a directory row says
 * "16994 km" and this is what 16994 km looks like. One at a time rather than one
 * per receiver — forty-five arcs from one point is a sunburst, not a map.
 */
function drawPath() {
    if (!map) return;
    if (homePath) { map.removeLayer(homePath); homePath = null; }
    const pin = selected ? markers.get(selected) : null;
    if (!home || !pin) return;
    // Blue, and dashed the way the start overlay dashes its own you-to-receiver
    // line — which is the same line this is. Red would read as a receiver that
    // is down, since that is what red means on these pins.
    homePath = window.L.polyline(geodesicPoints(home.lat, home.lon, pin.pos[0], pin.pos[1]), {
        color: '#4c8dff',
        weight: 2,
        opacity: 0.7,
        dashArray: '5, 10',
        interactive: false,
    }).addTo(map);
}

/**
 * Show one receiver in both halves of the tab: highlighted in the list, and
 * open on the map.
 *
 * @param {boolean} fromMap  set when the pin was clicked. The list still scrolls
 *                           to the row — that is the half that has to catch up —
 *                           but the map is left where it is: Leaflet is already
 *                           opening the popup, and panning under a pointer that
 *                           has just landed on a pin moves the map out from
 *                           under the next click.
 */
/**
 * Hovering a row, which points at its pin.
 *
 * The list and the map are two views of one set, and the connection between a
 * row and a dot is the thing a map like this has to make obvious — reading
 * "Woking, UK" and then hunting the pins for the one that means it is the work
 * the map was supposed to save. So the row raises the pin's own card, the same
 * one hovering the pin raises.
 *
 * Not a pan, though the pin may be off screen: a pointer crossing a list on its
 * way somewhere else would drag the map through half the world. Clicking is what
 * moves the view.
 */
function hoverRow(key, on) {
    const pin = markers.get(key);
    if (!pin) return;
    if (on) pin.marker.openTooltip();
    else pin.marker.closeTooltip();
}

function select(key, { fromMap } = {}) {
    const was = selected;
    selected = key;
    for (const [rowKey, node] of rowNodes) node.classList.toggle('selected', rowKey === key);
    const node = rowNodes.get(key);
    if (node && node.scrollIntoView) node.scrollIntoView({ block: 'nearest' });

    // Only the two pins that changed, rather than a redraw of all of them: the
    // ring moves off one and onto another, and rebuilding forty-five icons to
    // say so would close the popup Leaflet is in the middle of opening.
    for (const pinKey of new Set([was, key])) {
        const pin = pinKey && markers.get(pinKey);
        if (pin) pin.marker.setIcon(pinIcon(window.L, pin.row));
    }
    drawPath();

    const pin = markers.get(key);
    if (pin && !fromMap && map) {
        // The card opens once the map has arrived, not as it sets off. Leaflet
        // pans to make room for a card, and measured mid-flight that came out
        // wrong: on a phone's short map the top of it, callsign and all, was
        // left above the edge. Stopped first, so that the end of an earlier
        // flight is not taken for the end of this one.
        map.stop();
        map.once('moveend', () => {
            const now = markers.get(key);
            if (selected === key && now) now.marker.openPopup();
        });
        map.setView(pin.pos, Math.max(map.getZoom(), PICK_ZOOM), { animate: true });
    }
}

// ---- public directory ------------------------------------------------------

const BANDS = ['160m', '80m', '60m', '40m', '30m', '20m', '17m', '15m', '12m', '10m'];

// The directory's own thresholds (collector/static/instances.js), so a band that
// reads "good" on the web directory reads "good" here.
const FAIR = 6;
function conditionClass(snr) {
    if (snr < FAIR) return 'poor';
    if (snr < 20) return 'fair';
    if (snr < 30) return 'good';
    return 'excellent';
}

// Band conditions are a measurement, and a measurement has a shelf life. The
// directory refreshes them every few minutes; half an hour without one means
// the instance stopped reporting, and badges from before that are a picture of
// a propagation that has since moved on.
const STALE_MS = 30 * 60 * 1000;
function conditionsFresh(row) {
    if (!row.bandConditions || !row.conditionsAt) return false;
    const at = Date.parse(row.conditionsAt);
    return Number.isFinite(at) && Date.now() - at < STALE_MS;
}

let directoryRows = [];
let dirSort = 'snr';
let dirDir = 'desc';
let home = null;
let selected = null;
const rowNodes = new Map();

/**
 * How many people are on a receiver now.
 *
 * The directory reports the cap and what is left of it, never the count itself,
 * so this is the difference. `available_clients` is -1 where an instance does
 * not report it and the cap is 0 where it has none, and neither of those is a
 * quiet receiver — they are receivers with no answer, which sink like every
 * other missing value here.
 */
function users(row) {
    return row.availableClients >= 0 && row.maxClients > 0
        ? row.maxClients - row.availableClients
        : null;
}

/**
 * The four orders, each as the one value it reads off a row.
 *
 * A comparator per sort would have been four comparators to turn round when the
 * chips became toggles, and turning a comparator round is where the missing
 * values go wrong: negating `a - b` floats every row with no answer to the top,
 * so "furthest away" would open on the receivers nobody knows the position of.
 * A value each, compared and sunk in one place below, cannot drift that way.
 *
 * `dir` is which way round the order runs when the chip is first pressed — the
 * answer people want without asking. Nearest and A-to-Z read up; busiest and
 * best-conditions read down. The two labels are the chip's tooltip, one per
 * direction, because "Users" alone does not say which end it starts from.
 */
const ORDERS = {
    distance: {
        of: (row) => row.distance,
        dir: 'asc',
        asc: 'Nearest first',
        desc: 'Furthest first',
    },
    listeners: {
        of: users,
        dir: 'desc',
        asc: 'Quietest first',
        desc: 'Busiest first',
    },
    snr: {
        of: (row) => row.conditionSnr,
        dir: 'desc',
        asc: 'Poorest conditions first',
        desc: 'Best conditions first',
    },
    name: {
        of: (row) => row.callsign || row.name,
        dir: 'asc',
        asc: 'A to Z',
        desc: 'Z to A',
    },
};

// Offline receivers sink to the bottom of every order. They are still listed —
// an instance that is down for the evening is one somebody may still be looking
// for — but no sort of "where do I listen tonight" puts them first.
function bySort(key, dir) {
    const order = ORDERS[key] || ORDERS.snr;
    const flip = dir === 'desc' ? -1 : 1;
    const inner = (a, b) => {
        const av = order.of(a);
        const bv = order.of(b);
        // Rows with no value sink whichever way the arrow points: a receiver the
        // directory has no position for is not the furthest away, and one whose
        // band conditions have gone stale is not the worst-sounding — both are
        // receivers there is no answer for, and reversing the order does not
        // turn a blank into an extreme. Two of them compare equal, which is also
        // what keeps `null - null` out of the arithmetic below.
        if (av == null || bv == null) return av == null ? (bv == null ? 0 : 1) : -1;
        const cmp = typeof av === 'string' ? av.localeCompare(bv) : av - bv;
        // The raw wideband SNR breaks ties, as it always has, and is not turned
        // round with the rest: it is the tiebreak rather than the question.
        return cmp * flip || b.snr - a.snr;
    };
    return (a, b) => (a.online === b.online ? inner(a, b) : (a.online ? -1 : 1));
}

/** Per-row values that depend on where the operator is, or on the clock. */
function annotate(rows) {
    for (const row of rows) {
        row.distance = home && row.lat != null && row.lon != null
            ? distanceKm(home.lat, home.lon, row.lat, row.lon)
            : null;
        row.conditionSnr = conditionsFresh(row) ? row.avgBandSnr : null;
    }
    return rows;
}

function bandBadges(row) {
    const box = el('div', 'bands');
    if (!conditionsFresh(row)) return box;
    for (const band of BANDS) {
        const snr = row.bandConditions[band];
        if (typeof snr !== 'number' || snr < FAIR) continue;
        const badge = el('span', `band ${conditionClass(snr)}`, band.replace('m', ''));
        badge.title = `${band}: ${snr.toFixed(1)} dB`;
        box.appendChild(badge);
    }
    return box;
}

function directoryRow(row) {
    const div = el('div', 'drow');
    if (keyOf(row) === selected) div.classList.add('selected');

    const top = el('div', 'drow-top');
    const dot = el('span', `dot ${row.online ? 'online' : 'offline'}`);
    dot.title = row.online ? 'Online' : 'Offline';
    top.appendChild(dot);
    const flag = countryFlag(row.countryCode);
    if (flag) {
        const flagEl = el('span', 'flag', flag);
        flagEl.title = row.countryName || row.countryCode.toUpperCase();
        top.appendChild(flagEl);
    }
    top.appendChild(el('span', 'call', row.callsign || row.name));
    for (const mark of entryMarksOf(row)) top.appendChild(entryMark(mark));
    top.appendChild(el('span', 'spacer'));

    if (row.conditionSnr != null) {
        const snr = el('span', `badge ${conditionClass(row.conditionSnr)}`, `${row.conditionSnr.toFixed(1)} dB`);
        snr.title = 'Average FT8 SNR across the HF bands — the directory’s measure of '
            + 'how well this receiver is hearing right now.';
        top.appendChild(snr);
    }
    if (row.maxClients > 0) {
        const free = row.availableClients > 0;
        const users = el('span', `badge users ${free ? 'free' : 'full'}`,
            `${row.availableClients}/${row.maxClients}`);
        users.title = free
            ? `${row.availableClients} of ${row.maxClients} listener slots free`
            : 'No free listener slots';
        top.appendChild(users);
    }
    div.appendChild(top);

    if (row.name && row.name !== row.callsign) {
        div.appendChild(el('div', 'drow-name', `${row.name} ${row.daylight ? '☀️' : '🌙'}`));
    }

    const meta = [];
    if (row.location) meta.push(row.location);
    if (Number.isFinite(row.distance)) meta.push(`${Math.round(row.distance)} km`);
    if (row.version) meta.push(`v${row.version}`);
    // A directory entry that filled none of these in gets no line, rather than
    // an empty one that reads as a gap in the card.
    if (meta.length) div.appendChild(el('div', 'drow-meta', meta.join(' · ')));

    const foot = el('div', 'drow-foot');
    foot.appendChild(bandBadges(row));
    foot.appendChild(el('span', 'spacer'));
    const key = keyButton(row);
    const connect = connectButton(row, byId('add-status'));
    foot.appendChild(key);
    foot.appendChild(connect);
    div.appendChild(foot);

    // The row is a target as well as a card, but only where it is not a button:
    // a click meant for Connect must not also move the map out from under it.
    div.addEventListener('click', (event) => {
        if (event.target && event.target.closest && event.target.closest('button')) return;
        select(keyOf(row));
    });
    // ...and a stop for whoever has no pointer at all. Until now the only
    // focusable things in this list were the two buttons at the foot of each
    // row, so arrowing down it skipped everything a row actually says and the
    // pin on the map never moved. The row is the receiver; make it the stop.
    //
    // Arriving on it picks it, so the map follows the focus down the list the
    // way it follows a click. Enter on it connects: on a remote the centre
    // button is the only one there is, and "this one" is what it means once a
    // row is lit. Space still only picks, as a click on the row does.
    //
    // The guard is `target === div` rather than the click handler's hunt for an
    // enclosing button, and is the stricter of the two on purpose: enter on a
    // focused Connect button raises a keydown that bubbles through here, and
    // only the row being the focused element means the row is what was pressed.
    div.tabIndex = 0;
    div.addEventListener('focus', () => select(keyOf(row)));
    div.addEventListener('keydown', (event) => {
        if (listArrow(event, div, [div, key, connect])) return;
        if (event.target !== div) return;
        if (event.key !== 'Enter' && event.key !== ' ') return;
        // Space scrolls a page that is not ours to scroll otherwise.
        event.preventDefault();
        if (event.key === 'Enter' && !connect.disabled) connect.click();
        else select(keyOf(row));
    });
    // enter/leave rather than over/out: these do not bubble, so crossing the
    // badges and buttons inside the row is not a stream of leaving and arriving
    // again, which would flicker the pin's card on and off under the pointer.
    div.addEventListener('mouseenter', () => hoverRow(keyOf(row), true));
    div.addEventListener('mouseleave', () => hoverRow(keyOf(row), false));
    return div;
}

// ---- the directory by remote control --------------------------------------
//
// The arrows are routed by hand here rather than left to the browser, because
// the browser gets it wrong. A Fire TV's WebView moves focus by geometry
// (spatial navigation), and it counts anything with a click listener as a
// place to land — which Leaflet makes the map and every one of its pins. From
// the sort chips the map is the nearest thing in reach, and the list, a
// scroller of its own, never was: the D-pad went from the chips straight over
// it. So inside the directory column every arrow is answered here and none is
// passed on, and the map is only ever reached by pointing at it.

const nextRow = (row, dir) => {
    const rows = Array.from(byId('dir-list').children);
    return rows[rows.indexOf(row) + dir] || null;
};

// Where the D-pad enters the list: the receiver already picked, if it is in
// the list as filtered, otherwise the top of it.
function focusList() {
    const node = (selected && rowNodes.get(selected)) || byId('dir-list').children[0];
    if (node) node.focus();
}

/**
 * An arrow pressed on a row, or on one of its two buttons.
 *
 * Up and down walk the rows, and up off the first one goes back to the sort
 * chips it came from. Left and right walk the row itself — the row, its key,
 * its Connect — and stop at either end. Every arrow is taken, even one that
 * goes nowhere, since one handed back is one the browser sends to the map.
 * Returns whether it was an arrow, so the caller knows the key is spent.
 */
function listArrow(event, div, stops) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
    const at = stops.indexOf(event.target);
    if (at < 0) return false;
    let to = null;
    switch (event.key) {
    case 'ArrowDown': to = nextRow(div, 1); break;
    case 'ArrowUp': to = nextRow(div, -1) || byId(`dir-sort-${dirSort}`); break;
    case 'ArrowRight': to = stops[at + 1] || null; break;
    case 'ArrowLeft': to = stops[at - 1] || null; break;
    default: return false;
    }
    event.preventDefault();
    if (to) to.focus();
    return true;
}

/**
 * An arrow pressed on the sort chips, or on the filter above them.
 *
 * Down from either is the list, which is the move the browser would not make.
 * Along the chips, left and right stop at the ends rather than falling off
 * them: past the Refresh button is the map. Up is left alone — above the chips
 * is the filter and above that the tabs, and the browser finds both unaided.
 * In the filter, left and right are the caret's until it reaches an end.
 */
function toolbarArrow(event) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target;
    const chips = [...DIR_SORTS.map((name) => byId(`dir-sort-${name}`)), byId('dir-refresh')]
        .filter((btn) => !btn.disabled || btn === target);
    const filter = byId('dir-filter');
    if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (target === filter) byId(`dir-sort-${dirSort}`).focus();
        else focusList();
        return;
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const dir = event.key === 'ArrowRight' ? 1 : -1;
    if (target === filter) {
        const caret = filter.selectionStart;
        const end = dir > 0 ? String(filter.value).length : 0;
        if (caret == null || caret === end) event.preventDefault();
        return;
    }
    const at = chips.indexOf(target);
    if (at < 0) return;
    event.preventDefault();
    const to = chips[at + dir];
    if (to) to.focus();
}

function renderDirectory() {
    const filter = byId('dir-filter').value.trim().toLowerCase();
    const list = byId('dir-list');
    const status = byId('dir-status');
    const rows = annotate(directoryRows).filter((row) => {
        if (!filter) return true;
        return [row.name, row.callsign, row.location, row.countryName, row.grid, row.host]
            .some((field) => field && field.toLowerCase().includes(filter));
    });
    rows.sort(bySort(dirSort, dirDir));

    // A redraw replaces every row, and focus on a row that is gone is focus on
    // nothing — a remote then has nowhere to move from. So a list that had it
    // gets it back, on the same receiver if that one is still here.
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const hadFocus = !!(active && active !== list && list.contains && list.contains(active));
    list.replaceChildren();
    rowNodes.clear();
    for (const row of rows) {
        const node = directoryRow(row);
        rowNodes.set(keyOf(row), node);
        list.appendChild(node);
    }
    if (hadFocus) focusList();
    status.textContent = `${rows.length}${filter ? ` of ${directoryRows.length}` : ''} receivers`;
    setCount('dir', directoryRows.length);
    // Not awaited: the list is the answer and the map is the illustration, so
    // the pins land whenever Leaflet is ready and the rows never wait for them.
    drawMarkers(rows).catch(() => { /* ensureMap has already said so on the page */ });
}

async function loadDirectory() {
    const status = byId('dir-status');
    status.textContent = 'loading…';
    try {
        directoryRows = await api.directory();
        renderDirectory();
    } catch (err) {
        status.textContent = `directory unavailable: ${err.message}`;
    }
}

/**
 * The Refresh button: the directory, and where you are with it.
 *
 * GeoIP is otherwise looked up once for the run and remembered — see api.home,
 * where the reasoning is that a machine's connection does not change under it.
 * On a handset it does: leaving the house takes it off Wi-Fi and onto a mobile
 * network somewhere else entirely, and a lookup that failed at launch for want
 * of a network stays failed. Both leave every distance in the list measured from
 * the wrong place, or from nowhere, with no way back short of restarting.
 *
 * So the button asks again. It is the only thing that does — a person pressing
 * Refresh is asking to be brought up to date, which is exactly the moment the
 * extra request is worth making, and nothing here is on a timer.
 *
 * Nothing to ask when the position was typed in: api.home answers from the store
 * and never reaches the network, so this is one call either way.
 */
async function refreshDirectory() {
    const before = home;
    home = await api.home({ refresh: true }).catch(() => home);
    if (!sameHome(before, home)) {
        showHome();
        // A new reference point invalidates both things measured from it: every
        // distance in the list, and the fit, which had the old position as one
        // of its corners. The same pair askHome resets, for the same reason.
        fittedTo = '';
        // Distance may have just become available — or, if the lookup came back
        // empty this time, unavailable. setDirSort is where that button's state
        // lives, and it drops the sort itself when there is nowhere to measure
        // from. Not persisted: a sort the operator did not choose should not be
        // written down as one they did.
        //
        // The direction rides along only where the sort survives. Distance
        // falling back to conditions is a different question being asked, and
        // "nearest last" does not mean "worst conditions first".
        const dropped = dirSort === 'distance' && !home;
        setDirSort(dirSort, { persist: false, dir: dropped ? null : dirDir });
    }
    return loadDirectory();
}

/**
 * Pull down at the top of a list to refresh it.
 *
 * The gesture a phone already teaches: the refresh button is a 34 px target in
 * a corner of a toolbar, and the thumb is on the list. Touch only, and not by
 * checking for one — `touchstart` is the arming event, so a mouse never gets
 * near this and the desktop keeps the behaviour it has.
 *
 * ── Not fighting the scroller ────────────────────────────────────────────────
 *
 * Armed only where the list is already at its top, and disarmed the moment the
 * finger goes up rather than down: past that point the drag is an ordinary
 * scroll and must be left alone for the rest of its life, which is why `from`
 * is cleared rather than merely ignored. Without that, a flick that started
 * upwards and drifted back down would pull the gutter open mid-scroll.
 *
 * `touchmove` is registered non-passively because it calls preventDefault, and
 * it must: otherwise the engine takes the same drag as an overscroll and paints
 * its own glow behind a gesture that already has feedback of its own.
 *
 * The finger moves twice as far as the gutter opens. Damping is what makes a
 * pull feel like a pull rather than a drawer, and it is also the margin of
 * safety: at half speed the trip point is a deliberate 96 px of travel, which is
 * not somewhere a scroll flick ends up by accident.
 */
function pullToRefresh(list, gutter, run) {
    const MAX = 64;     // as far as the gutter will open
    const TRIP = 48;    // and how far down is a refresh
    let from = null;    // where the finger started, or null for "not ours"
    let open = 0;
    let busy = false;

    const draw = (px, text) => {
        open = px;
        gutter.style.height = `${px}px`;
        gutter.textContent = text;
    };
    const reset = () => {
        from = null;
        gutter.classList.remove('is-pulling');
        draw(0, '');
    };

    list.addEventListener('touchstart', (event) => {
        // One finger: a pinch is not a pull. And nothing while the last one is
        // still being served — the gutter is showing that, and a second refresh
        // on top of it would replace the list under the finger.
        if (busy || event.touches.length !== 1 || list.scrollTop > 0) return;
        from = event.touches[0].clientY;
    }, { passive: true });

    list.addEventListener('touchmove', (event) => {
        if (from === null) return;
        const dy = event.touches[0].clientY - from;
        if (dy <= 0) { reset(); return; }
        event.preventDefault();
        gutter.classList.add('is-pulling');
        const px = Math.min(MAX, dy / 2);
        draw(px, px >= TRIP ? 'Release to refresh' : 'Pull to refresh');
    }, { passive: false });

    list.addEventListener('touchend', async () => {
        if (from === null) return;
        const tripped = open >= TRIP;
        from = null;
        gutter.classList.remove('is-pulling');
        if (!tripped) { draw(0, ''); return; }
        // Held open while the request is out, so that a refresh which answers
        // instantly is still visible as having happened — the list redrawing
        // with the same rows in the same order otherwise looks like a gesture
        // that did nothing.
        busy = true;
        draw(TRIP, 'Refreshing…');
        try {
            await run();
        } finally {
            busy = false;
            reset();
        }
    });

    // A gesture taken away — a call arriving, a system edge swipe — is not a
    // refusal to refresh, but it is not a request either. Left alone while one
    // is in flight: cancel says nothing about the request, and clearing the
    // gutter would strand `busy`.
    list.addEventListener('touchcancel', () => { if (!busy) reset(); });
}

/** Whether two answers from api.home mean the same place. */
function sameHome(a, b) {
    if (!a || !b) return !a && !b;
    return a.lat === b.lat && a.lon === b.lon && a.source === b.source;
}

const DIR_SORTS = ['distance', 'listeners', 'snr', 'name'];
const DIR_DIRS = ['asc', 'desc'];

/** The other way round. */
const flipped = (dir) => (dir === 'desc' ? 'asc' : 'desc');

/**
 * Pick the order, and which way round it runs.
 *
 * `dir` absent means the sort's own default — what pressing a chip that is not
 * already lit should give you. The lit chip passes the opposite of what it has,
 * which is the toggle.
 */
function setDirSort(key, { persist = true, dir = null } = {}) {
    // Distance is meaningless without a position to measure from, and a sort
    // that silently does nothing is worse than one that is visibly unavailable.
    if (key === 'distance' && !home) key = 'snr';
    dirSort = DIR_SORTS.includes(key) ? key : 'snr';
    dirDir = DIR_DIRS.includes(dir) ? dir : ORDERS[dirSort].dir;
    for (const name of DIR_SORTS) {
        const btn = byId(`dir-sort-${name}`);
        const on = name === dirSort;
        btn.classList.toggle('active', on);
        // The arrow is drawn from this attribute rather than from a glyph in the
        // markup, so the chip's label stays one text node — the page reads and
        // measures those — and an unlit chip carries no direction at all: it is
        // not sorting anything, and an arrow on it would say it was.
        if (on) btn.setAttribute('data-dir', dirDir);
        else btn.removeAttribute('data-dir');
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        if (name === 'distance' && !home) {
            btn.disabled = true;
            btn.title = 'Set your location to sort by distance';
        } else {
            if (name === 'distance') btn.disabled = false;
            // The lit one says what pressing it again does; the rest say what
            // pressing them once would give.
            btn.title = on
                ? `${ORDERS[name][dirDir]} — press again to reverse`
                : ORDERS[name][ORDERS[name].dir];
        }
    }
    if (persist) api.setChooser({ dirSort, dirDir });
}

// ---- where the operator is -------------------------------------------------

function homeLabel() {
    // Says which of the two it is, because they fail differently: a GeoIP answer
    // that is wrong by a county is worth correcting, and no answer at all means
    // the lookup could not place this connection — a private address behind a
    // proxy or a tunnel, which no amount of retrying will fix. Both are the same
    // button away, and neither should read as the map being broken.
    if (!home) return 'Your IP address could not be placed — set your location to see distances';
    if (home.source === 'manual') return `You: ${home.label || `${home.lat.toFixed(2)}, ${home.lon.toFixed(2)}`}`;
    const place = [home.city, home.country].filter(Boolean).join(', ');
    return `You: ${place || `${home.lat.toFixed(2)}, ${home.lon.toFixed(2)}`} (from your IP address)`;
}

function showHome() {
    byId('home-status').textContent = homeLabel();
}

/**
 * Setting it by hand.
 *
 * Offered because the automatic answer is GeoIP and GeoIP is often wrong by a
 * county and occasionally wrong by a country — a VPN, a mobile network, a rural
 * ISP that registers its whole range to a city. Distance sorting is only worth
 * having if the point it measures from is right.
 */
function askHome() {
    const input = document.createElement('input');
    input.type = 'text';
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.placeholder = 'IO91wm  or  51.507, -0.128';
    if (home && home.source === 'manual') input.value = home.label || `${home.lat}, ${home.lon}`;

    const note = el('div', 'modal-note');
    note.hidden = true;

    const modal = showModal([
        el('h3', null, 'Your location'),
        el('p', null,
            'A Maidenhead locator or a latitude and longitude. It is used on this '
            + 'machine only — to draw you on the map and to measure how far away '
            + 'each receiver is — and is never sent anywhere.'),
        input,
        note,
    ]);

    const actions = el('div', 'modal-actions');
    const clear = el('button', 'danger', 'Use my IP address');
    clear.disabled = !(home && home.source === 'manual');
    const cancel = el('button', 'ghost', 'Cancel');
    const save = el('button', null, 'Save');

    const settle = async (place) => {
        save.disabled = true;
        clear.disabled = true;
        await api.setChooser({ home: place });
        home = await api.home();
        closeModal();
        showHome();
        // A new reference point: every distance in the list is now wrong, and so
        // is the fit, which had the old position as one of its corners.
        fittedTo = '';
        // Typing in a location is an act with one purpose, so it lands on the
        // sort it was for — nearest first, which is what it was typed in to get.
        // Clearing it leaves the sort alone, direction and all, beyond distance
        // itself, which setDirSort drops for want of anywhere to measure from.
        setDirSort(place ? 'distance' : dirSort, place ? {} : { dir: dirDir });
        renderDirectory();
    };

    save.addEventListener('click', () => {
        const place = parsePlace(input.value);
        if (!place) {
            note.textContent = 'Not a locator or a coordinate pair — try IO91wm, or 51.507, -0.128.';
            note.hidden = false;
            input.focus();
            return;
        }
        settle(place);
    });
    clear.addEventListener('click', () => settle(null));
    cancel.addEventListener('click', closeModal);

    actions.appendChild(clear);
    actions.appendChild(el('span', 'modal-spacer'));
    actions.appendChild(cancel);
    actions.appendChild(save);
    modal.appendChild(actions);

    input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') { event.preventDefault(); save.click(); }
    });
    input.focus();
}

// ---- tabs ------------------------------------------------------------------

const TABS = ['saved', 'dir', 'lan', 'custom'];
let activeTab = 'dir';

function setCount(tab, n) {
    byId(`tab-${tab}-count`).textContent = n > 0 ? ` ${n}` : '';
}

function showTab(name, { persist = true } = {}) {
    activeTab = TABS.includes(name) ? name : 'dir';
    for (const tab of TABS) {
        const btn = byId(`tab-${tab}`);
        const on = tab === activeTab;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
        byId(`panel-${tab}`).hidden = !on;
    }
    // Deferred until the tab is first opened rather than run at startup: an
    // mDNS browse takes three seconds and the directory is a network round
    // trip, and neither is worth doing for somebody who came here to click the
    // receiver they always use. Stopped again on the way out for the same
    // reason — see startLanScan.
    if (activeTab === 'lan') startLanScan();
    else stopLanScan();
    // Building it, drawing whatever the list is already showing, and fitting the
    // view now that the panel has a size to measure — all of which drawMarkers
    // does, and none of which can happen while the tab is shut.
    if (activeTab === 'dir') {
        drawMarkers(shownRows).catch(() => { /* already said so on the page */ });
    }
    // The tab is one field with one control on it, and somebody who opened it
    // came to type. Not focused on the way *out* of it, which is why this is
    // here rather than in the click handler: showTab also runs at startup, for
    // the tab that was open last.
    if (activeTab === 'custom') byId('add-input').focus();
    if (persist) api.setChooser({ tab: activeTab });
}

// ---- manual add ------------------------------------------------------------

// A password for a receiver that does not exist yet: typed against the address
// in the box, carried into the connect that saves it. Kept here rather than
// asked for afterwards because a receiver that wants a password wants it on the
// first connection, and being bounced to the start overlay to find that out is
// the long way round.
//
// Its label is read rather than stored: the dialog names the receiver it is for,
// and for this one that is whatever is in the address box at the moment the key
// is used — by mouse or by keyboard, which is why it is not copied on a click.
const manualPending = {};
Object.defineProperty(manualPending, 'label', {
    get: () => byId('add-input').value.trim() || 'New receiver',
});

async function addManual() {
    const input = byId('add-input');
    const btn = byId('add-btn');
    const status = byId('add-status');
    const text = input.value.trim();
    if (!text) return;
    const password = manualPending.password || undefined;

    const done = (connected) => {
        showStatus(status, connected.ok ? '' : connected.error, !connected.ok);
        if (connected.ok) {
            input.value = '';
            delete manualPending.password;
            manualPending.hasPassword = false;
        }
        refreshSaved();
    };

    btn.disabled = true;
    showStatus(status, `probing ${text}…`);
    const res = await api.resolve(text);
    if (res.ok) {
        done(await api.connect({ ...res.row, password }));
    } else if (res.certError) {
        // Self-signed (or otherwise untrusted) certificate: make accepting it
        // an explicit click, scoped to this one receiver.
        showStatus(status, `${res.error} — `, true);
        const trust = el('button', null, 'Trust this receiver anyway');
        trust.addEventListener('click', async () => {
            trust.disabled = true;
            const retry = await api.resolve(text, { insecureTLS: true });
            if (!retry.ok) return showStatus(status, retry.error, true);
            done(await api.connect({ ...retry.row, insecureTLS: true, password }));
        });
        status.appendChild(trust);
    } else {
        showStatus(status, res.error, true);
    }
    btn.disabled = false;
}

// ---- startup ---------------------------------------------------------------

byId('add-form').addEventListener('submit', (event) => {
    event.preventDefault();
    addManual();
});
byId('add-form').insertBefore(keyButton(manualPending), byId('add-btn'));
byId('lan-scan').addEventListener('click', scanLan);
byId('saved-sort').addEventListener('change', async (event) => {
    sortBy = await api.setSort(event.target.value);
    event.target.value = sortBy;
    refreshSaved();
});
byId('dir-refresh').addEventListener('click', refreshDirectory);
// The same refresh the button runs, including the second look at where you are:
// a pull is the phone's way of asking the question the button asks.
pullToRefresh(byId('dir-list'), byId('dir-pull'), refreshDirectory);
byId('dir-filter').addEventListener('input', renderDirectory);
byId('dir-filter').addEventListener('keydown', toolbarArrow);
for (const id of [...DIR_SORTS.map((name) => `dir-sort-${name}`), 'dir-refresh']) {
    byId(id).addEventListener('keydown', toolbarArrow);
}
byId('home-set').addEventListener('click', askHome);
for (const tab of TABS) byId(`tab-${tab}`).addEventListener('click', () => showTab(tab));
for (const name of DIR_SORTS) {
    byId(`dir-sort-${name}`).addEventListener('click', () => {
        // The lit chip is the direction control: pressing it again turns the
        // order round rather than re-applying the order it already has.
        setDirSort(name, name === dirSort ? { dir: flipped(dirDir) } : {});
        renderDirectory();
    });
}
api.onChanged(refreshSaved);

(async () => {
    const info = await api.appInfo();
    builtinAvailable = info.builtinAvailable;
    uiChoice = info.uiChoice !== false;
    rowDetails = info.rowDetails === true;
    sortBy = await api.sort();
    byId('saved-sort').value = sortBy;
    byId('settings-open').addEventListener('click', showSettings);

    const state = await api.chooser();
    const savedCount = await refreshSaved();

    // Straight to the last receiver, if that was asked for.
    //
    // After the saved list has been drawn rather than before it: this page is
    // what the operator comes back to when they stop the receiver, and it
    // should already be a chooser by then rather than a blank waiting to fill
    // in.
    //
    // A link beats the setting, and asking the host is the only way to know in
    // time. A link names a receiver somebody asked for *now*; the setting names
    // the one they asked for last time. On a cold start the two race — the link
    // may still be looking its receiver up in the directory — so "is a receiver
    // open yet?" answers no and both would open, one over the top of the other.
    // The host knows from the Intent or the opened URL, before anything has
    // resolved. Hosts that cannot say answer false and keep the old behaviour.
    const linked = api.linkPending ? await api.linkPending().catch(() => false) : false;
    if (state.autoConnect && savedCount && !linked) {
        const entries = await api.saved();
        const last = entries.slice().sort(SORTS.recent)[0];
        if (last && !entries.some((row) => row.running)) {
            // Failures are the chooser's own: a receiver that has gone away
            // since, or one that now wants a password, must leave somebody on
            // this page reading why rather than looking at nothing.
            const res = await api.connect(last);
            if (!res.ok) showStatus(byId('add-status'), res.error, true);
            else refreshSaved();
        }
    }

    // The directory unless there is a saved list to open on, which is the whole
    // point of having one — and the directory is where somebody with nothing
    // saved has to start anyway. A tab chosen last time overrides both, except
    // for the one case where honouring it opens on nothing: "saved" outlives the
    // receivers it was chosen for, and forgetting the last of them leaves the
    // setting behind pointing at an empty list.
    const wanted = state.tab === 'saved' && !savedCount ? null : state.tab;
    showTab(wanted || (savedCount ? 'saved' : 'dir'), { persist: false });

    // Before the first render, so the first list already carries distances and
    // the map opens where the operator is rather than jumping there a moment
    // later. Never throws — the whole tab works without it.
    home = await api.home().catch(() => null);
    showHome();
    setDirSort(state.dirSort || (home ? 'distance' : 'snr'), {
        persist: false,
        // Absent for a file written before the chips had directions, and for
        // one whose sort has always run its own way — both mean the default.
        dir: state.dirDir || null,
    });
    loadDirectory();
})();
