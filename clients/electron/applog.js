'use strict';

// The app's own log, kept so that somebody whose client misbehaves can send it.
//
// The desktop twin of clients/capacitor/android/.../AppLog.java, and the same
// shape for the same reason: the events that explain a receiver opening and
// closing go into a small file under userData that outlives the process, and
// the chooser's settings save it as a file for a problem report (see
// `report`). Nothing is shown in the app itself.
//
// One log per session, and only the last three: this one (app.log) and the two
// before it (app.1.log, app.2.log). Each launch shifts them along and drops the
// oldest, so nothing further back is kept — the same rule as Android, where the
// reason for keeping two back is spelled out (AppLog.java). A session is also
// capped at MAX_BYTES; one that reaches it loses its oldest half, because the
// end is where the failure is.
//
// What goes in: which receiver was opened (host and port, never a password),
// the main process's own warnings and errors, each receiver page's warnings and
// errors, renderer and GPU processes going, and an uncaught exception's stack.

const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');

/** The most one session's log may hold. */
const MAX_BYTES = 256 * 1024;
/** A page message longer than this is cut: one error, not a dump. */
const MAX_MESSAGE = 1000;

let dir = null;

/** The log of the session `back` launches ago: 0 is this one. */
const sessionFile = (back) => path.join(dir, back ? `app.${back}.log` : 'app.log');
const KEPT = 3;

/** Cut this session's log down to its newest half, from the start of a line. */
function keepNewestHalf() {
    const all = fs.readFileSync(sessionFile(0));
    let from = all.length - MAX_BYTES / 2;
    if (from <= 0) return;
    while (from < all.length && all[from - 1] !== 0x0a) from++;
    fs.writeFileSync(sessionFile(0), Buffer.concat([
        Buffer.from(`(the start of this session was cut: it passed ${MAX_BYTES / 1024} KB)\n`),
        all.subarray(from),
    ]));
}

function write(level, message) {
    if (!dir) return;
    try {
        let size = 0;
        try { size = fs.statSync(sessionFile(0)).size; } catch { /* not there yet */ }
        if (size > MAX_BYTES) keepNewestHalf();
        fs.appendFileSync(sessionFile(0), `${new Date().toISOString()} ${level} ${message}\n`);
    } catch {
        // A log that cannot be written must not take anything else down.
    }
}

const info = (message) => write('I', message);
const warn = (message) => write('W', message);
const error = (message) => write('E', message);

/** One of a page's console messages, cut to a sensible length. */
function page(level, message, source, line) {
    let text = String(message == null ? '' : message);
    if (text.length > MAX_MESSAGE) text = `${text.slice(0, MAX_MESSAGE)}…`;
    write(level, `page: ${text}${source ? ` (${source}:${line})` : ''}`);
}

/** The app, the machine and the runtime, on one line. */
function describe(app) {
    return `app ${app.getVersion()}${app.isPackaged ? '' : ' (unpackaged)'}, `
        + `Electron ${process.versions.electron}, Chromium ${process.versions.chrome}, `
        + `${process.platform} ${os.release()} ${process.arch}`;
}

/**
 * Start logging into `logDir`, and copy the main process's own warnings and
 * errors into it as they are printed.
 *
 * The console is wrapped rather than replaced: everything still reaches the
 * terminal as before, and the copy is on the way past.
 */
function init(app, logDir) {
    dir = logDir;
    try { fs.mkdirSync(dir, { recursive: true }); } catch { dir = null; return; }

    // A new session: each kept one moves back a place, and the oldest goes.
    for (let back = KEPT - 1; back >= 0; back--) {
        try {
            if (back === KEPT - 1) fs.rmSync(sessionFile(back), { force: true });
            else if (fs.existsSync(sessionFile(back))) fs.renameSync(sessionFile(back), sessionFile(back + 1));
        } catch { /* a log that cannot be moved is not worth failing to start over */ }
    }

    for (const [name, level] of [['warn', 'W'], ['error', 'E']]) {
        const original = console[name].bind(console);
        console[name] = (...args) => {
            write(level, util.format(...args));
            original(...args);
        };
    }

    // `uncaughtExceptionMonitor` rather than `uncaughtException`: it sees the
    // error without handling it, so the process still fails as it would have.
    process.on('uncaughtExceptionMonitor', (err) => {
        error(`uncaught exception: ${err && err.stack ? err.stack : err}`);
    });

    info(`app started: ${describe(app)}`);
}

/** The name a saved report goes by, unique to the second. */
function fileName() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `ubersdr-log-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
        + `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.txt`;
}

/** Everything there is to send, as one text document. */
function report(app) {
    const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return '(none)\n'; } };
    const titles = ['this session', 'previous session', 'two sessions ago'];
    let out = `UberSDR log, saved ${new Date().toISOString()}\n${describe(app)}\n`;
    if (!dir) return `${out}\n(no log directory)\n`;
    for (let back = KEPT - 1; back >= 0; back--) out += `\n=== ${titles[back]} ===\n${read(sessionFile(back))}`;
    return out;
}

module.exports = { init, info, warn, error, page, report, fileName };
