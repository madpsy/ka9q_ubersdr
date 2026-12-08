'use strict';

// The HTTP cache is emptied once, on the first start of each new version.
//
// What this app serves at a URL changes with its version, and the browser does
// not know that. The case that made this necessary: up to 0.9.42 the receiver
// served /hamlib/*, and from 0.9.43 the app serves the bundled copy at the same
// URLs. The receiver had sent hamlib.wasm with only a Last-Modified, which
// Chromium turns into days of heuristic freshness, so after the update the
// window fetched the app's new hamlib.js but took the receiver's old wasm from
// its cache without asking. The pair did not link ("Import __syscall_pipe2 ...
// requires a callable") and the Radio Control panel had no rigs.
//
// proxy.js now marks every such URL no-cache whichever side serves it, which
// keeps it from happening again. This deals with what is already in the cache
// from before: entries still considered fresh are never revalidated, so
// headers alone cannot reach them. Once per version is enough, because only a
// new version changes what the app serves.

const fs = require('fs');
const path = require('path');

const MARKER = 'cache-version';

/**
 * Empties the cache with `clear()` if this is the first start of `version`.
 * The marker is written only after the clear succeeds, so a failed clear is
 * tried again next start. Never throws: a cache that could not be cleared is
 * not a reason to fail to start.
 *
 * @param {object} opts
 * @param {string} opts.dir           userData
 * @param {string} opts.version       app.getVersion()
 * @param {() => Promise<void>} opts.clear  session.clearCache
 * @returns {Promise<boolean>} whether it cleared
 */
async function clearCacheOnNewVersion({ dir, version, clear }) {
    const file = path.join(dir, MARKER);
    let last = null;
    try {
        last = fs.readFileSync(file, 'utf8').trim();
    } catch {
        // First start, or first start of a version that predates this file.
    }
    if (last === version) return false;
    try {
        await clear();
        fs.writeFileSync(file, version + '\n');
        return true;
    } catch (err) {
        console.warn(`could not clear the HTTP cache for ${version}: ${err.message}`);
        return false;
    }
}

module.exports = { clearCacheOnNewVersion, MARKER };
