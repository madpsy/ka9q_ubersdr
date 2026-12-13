'use strict';

// The app's own log, kept so that somebody whose client misbehaves can send it.
//
// The desktop twin of clients/capacitor/android/.../AppLog.java, and the same
// shape for the same reason: the events that explain a receiver opening and
// closing go into a small file under userData that outlives the process, and
// the chooser's settings save it as a file for a problem report (see
// `report`). Nothing is shown in the app itself.
//
// Two files of at most MAX_BYTES each: when the current one fills it becomes
// the old one and the old one is dropped.
//
// What goes in: which receiver was opened (host and port, never a password),
// the main process's own warnings and errors, each receiver page's warnings and
// errors, renderer and GPU processes going, and an uncaught exception's stack.

const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');

const MAX_BYTES = 512 * 1024;
/** A page message longer than this is cut: one error, not a dump. */
const MAX_MESSAGE = 1000;

let dir = null;

const current = () => path.join(dir, 'app.log');
const previous = () => path.join(dir, 'app.1.log');

function write(level, message) {
    if (!dir) return;
    try {
        let size = 0;
        try { size = fs.statSync(current()).size; } catch { /* not there yet */ }
        if (size > MAX_BYTES) fs.renameSync(current(), previous());
        fs.appendFileSync(current(), `${new Date().toISOString()} ${level} ${message}\n`);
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
    const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
    return `UberSDR log, saved ${new Date().toISOString()}\n${describe(app)}\n\n`
        + '=== app log ===\n'
        + (dir ? read(previous()) + read(current()) : '(no log directory)\n');
}

module.exports = { init, info, warn, error, page, report, fileName };
