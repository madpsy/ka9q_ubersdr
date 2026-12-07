// Panels a host has asked not to show.
//
// v2 already lets a panel decide it does not apply — `requires` in
// panels/registry.jsx, which is how the spot panels vanish on a receiver with
// no skimmer. That answers "does this receiver have the thing", and it needs a
// change in v2 for each new case.
//
// This answers a different question: whether the *client* wants the panel at
// all. The Android and iOS clients hide chat this way already, through a flag
// of its own — and every further panel meant a second flag, a second predicate
// and a release of both halves to switch one thing off.
//
//     window.ubersdrDesktop.hidePanels = ['games', 'shortcuts'];
//
// So hiding a panel in a client is now a line in that client. Nothing here
// needs to know why, which is the point: "no keyboard shortcuts panel on a
// phone" and "this build is for a kiosk" are the client's business.
//
// ── What it does not do ──────────────────────────────────────────────────────
//
// Declared by the host and never sniffed, exactly like the other flags on that
// object (see radio/media/support.js). A page cannot hide its own panels with
// it, and a receiver cannot hide them for somebody else: the object is written
// by the client's own preload before the page's first script and by nothing
// else.
//
// A hidden panel is *gone*, not collapsed — it leaves the dock, the layout
// menu and the mobile tabs alike, because a control that cannot be reached is
// worse than one that is absent.

/**
 * Is this page inside one of UberSDR's own applications?
 *
 * `window.ubersdrDesktop` is set by the desktop client's receiver preload and
 * by the mobile clients' document-start script, and by nothing in an ordinary
 * browser — so its presence is the question answered, not any field on it.
 *
 * What it is for is behaviour that only makes sense with a host: an app has its
 * own windows, its own panels and nowhere sensible to put a second browser tab,
 * so things that reach for one outside are answered inside instead. See the top
 * bar's callsign lookup.
 */
export function insideApp() {
    try {
        return typeof window !== 'undefined' && !!window.ubersdrDesktop;
    } catch (e) {
        return false;
    }
}

/**
 * Is `id` hidden by the host?
 *
 * `host` is `window.ubersdrDesktop` or anything shaped like it. Anything that
 * is not a list of names is "hides nothing": a client that sets this to a
 * string, or to true, has made a mistake, and the safe reading of a mistake
 * here is to show the interface rather than to lose parts of it silently.
 */
export function panelHiddenByHost(host, id) {
    if (!host || !id) return false;
    const list = host.hidePanels;
    if (!Array.isArray(list)) return false;
    const want = String(id).toLowerCase();
    return list.some((name) => typeof name === 'string' && name.toLowerCase() === want);
}

/** The same question, asked of the real host. */
export function hiddenByHost(id) {
    try {
        return panelHiddenByHost(typeof window !== 'undefined' ? window.ubersdrDesktop : null, id);
    } catch (e) {
        return false;
    }
}

/**
 * May a notice carrying a link be drawn here?
 *
 * The rule is fail-closed, and deliberately not the shape of the others in this
 * file: an ordinary browser allows one, and a *host* allows one only by saying
 * so.
 *
 * The mobile clients are the reason, and only for the link. A notice is the
 * operator's own words on somebody else's receiver, and one of the things it is
 * for is a donate button — which inside an iOS or Android app is a payment link
 * the stores require to go through their own billing. The apps open whichever
 * receiver the listener picked, so what appears in them is not something this
 * project chooses: any receiver in the directory could put any link there.
 *
 * The words alone are a different matter. "Antenna work this afternoon" breaks
 * no rule and is exactly what somebody in an app wants to know, so a notice with
 * no link is shown everywhere. Only the ones carrying a link are held back — and
 * every link, not the ones that look like payment: a donate button is a URL like
 * any other and there is no telling them apart from here.
 *
 * Expressed as an opt-out it would only take one future client forgetting a
 * flag. Expressed this way there is nothing for them to remember — the mobile
 * clients set nothing and no link can appear, and no receiver-side setting can
 * turn it on. The desktop client, which is ours and goes through no store, opts
 * in explicitly with `noticeLinks: true`.
 *
 * ── Why the user agent is asked as well ─────────────────────────────────────
 *
 * Because the flag's *absence* is what carries the rule, and absence is also
 * what a failed injection looks like. `window.ubersdrDesktop` is set by a
 * document-start script, and on Android that needs WebViewFeature
 * DOCUMENT_START_SCRIPT: a system WebView old enough to lack it gets no host
 * object at all, and ReceiverActivity logs the loss and carries on, because
 * everything else it costs is a convenience (autostart, share links, a saved
 * password). A payment link appearing in a store build is not a convenience,
 * so it must not depend on the same mechanism.
 *
 * The user agent does not: both clients set it on the WebView itself before
 * any page is loaded — `settings.setUserAgentString` on Android,
 * `applicationNameForUserAgent` on iOS — so the token is there whether or not
 * a script ever ran. Two independent signals, either of which is enough to
 * withhold the link. The desktop client's token is `UberSDR-Desktop/`, which
 * is deliberately not matched here: it says so with the flag.
 *
 * See clients/capacitor/src/useragent.js, which owns the token.
 */
const MOBILE_APP_UA = /UberSDR-(Android|iOS)\//i;

function mobileAppUserAgent() {
    try {
        return MOBILE_APP_UA.test((navigator && navigator.userAgent) || '');
    } catch (e) {
        return false;
    }
}

export function noticeLinksAllowedByHost() {
    try {
        if (typeof window === 'undefined') return true;
        // An app, whatever else did or did not happen at document start.
        if (mobileAppUserAgent()) return false;
        const host = window.ubersdrDesktop;
        if (!host) return true;
        return host.noticeLinks === true;
    } catch (e) {
        // Whatever this is, it is not a browser a link can be offered in safely.
        return false;
    }
}

// ── Controllers a host can drive ─────────────────────────────────────────────
//
// The SDR control panel offers every controller a desktop browser might reach:
// serial (FlexControl), HID (RC-28), MIDI, gamepads and the Dial over Bluetooth
// or USB. Inside a phone's WebView most of those APIs do not exist, so the
// panel was hidden outright — and with it the one controller an app can offer
// on its own, the Dial over Bluetooth (clients/capacitor/src/hostbluetooth.js).
//
//     window.ubersdrDesktop.controlSurfaces = ['dial'];
//     window.ubersdrDesktop.dialLinks = ['bluetooth'];
//     window.ubersdrDesktop.bridgeSwitch = false;
//
// `controlSurfaces` lists the ones this page opens itself that the host can
// carry. 'off' is always offered, and so is any surface something else
// registers over the page API (controls/surfaces.js): the host registering one
// is its own statement that it can. `dialLinks` does the same for the Dial's
// two ways in. `bridgeSwitch: false` drops the "Browser bridge" switch: inside
// an app there is no extension to allow, and the app's own scripts ride the
// same bridge, so switching it off would only break the app.
//
// Absent or malformed, everything is offered — the same safe reading as
// hidePanels: a mistake shows the interface rather than losing parts of it.

function hostList(host, key) {
    if (!host) return null;
    const list = host[key];
    if (!Array.isArray(list)) return null;
    return list.filter((s) => typeof s === 'string').map((s) => s.toLowerCase());
}

/** May the panel offer surface `id` (one of controls/mappings.js SURFACES)? */
export function surfaceOfferedByHost(host, id) {
    if (!id || id === 'off') return true;
    const list = hostList(host, 'controlSurfaces');
    return !list || list.includes(String(id).toLowerCase());
}

/** The Dial's links the host offers, in the panel's order. */
export function dialLinksOfferedByHost(host) {
    const all = ['bluetooth', 'usb'];
    const list = hostList(host, 'dialLinks');
    if (!list) return all;
    const offered = all.filter((l) => list.includes(l));
    return offered.length ? offered : all;
}

/**
 * The link the Dial is reached by: the saved choice, unless the host does not
 * offer it — a USB choice made in a browser and carried into an app by shared
 * settings would otherwise leave the Dial on a link that cannot work, with no
 * picker to change it.
 */
export function dialLinkForHost(host, saved) {
    const want = saved === 'usb' ? 'usb' : 'bluetooth';
    const offered = dialLinksOfferedByHost(host);
    return offered.includes(want) ? want : offered[0];
}

export function bridgeSwitchHiddenByHost(host) {
    return !!host && host.bridgeSwitch === false;
}

/**
 * Does the page answer bridge clients? The operator's switch (bridge/settings.js),
 * unless the host has hidden it, and then always.
 *
 * A hidden switch cannot be turned back on, so a stored "off" behind it would
 * be permanent, and the host hides it precisely because its own scripts need
 * the bridge. That "off" can easily be there: set before the host hid the
 * switch (the desktop client used to show it), or restored from a
 * backup made in a browser. Turned off in the desktop client, it took away
 * every surface and rig link the client registers (TCI, FLRig, rigctld,
 * OmniRig) and its Panels menu, with nothing on screen saying why.
 */
export function bridgeOnForHost(host, settings) {
    if (bridgeSwitchHiddenByHost(host)) return true;
    return !settings || settings.enabled !== false;
}

function realHost() {
    try {
        return typeof window !== 'undefined' ? window.ubersdrDesktop : null;
    } catch (e) {
        return null;
    }
}

export const surfaceOffered = (id) => surfaceOfferedByHost(realHost(), id);
export const dialLinksOffered = () => dialLinksOfferedByHost(realHost());
export const dialLinkFor = (saved) => dialLinkForHost(realHost(), saved);
export const bridgeSwitchHidden = () => bridgeSwitchHiddenByHost(realHost());
export const bridgeOn = (settings) => bridgeOnForHost(realHost(), settings);
