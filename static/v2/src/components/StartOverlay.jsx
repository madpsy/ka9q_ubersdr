// The front door — v1's audio-start overlay, in v2's clothes.
//
// It exists for a reason the browser imposes: an AudioContext started without a
// user gesture is suspended, so *something* has to be pressed before there is
// any audio. v1 makes that unavoidable moment useful, and this keeps the same
// contents: whose receiver this is, the operator's own description of it, and
// the way in — plus the links that only matter before you are listening.
//
// It also asks `/connection` on load rather than at the first press, so a full
// or barred receiver says so up front instead of after a click that fails. That
// is v1's checkConnectionOnLoad, including the bypass password: a rejection
// offers the box, and a password that works is remembered for the session.
//
// Dismissed for the session once you start. It is not a tour and not a notice:
// there is nothing to acknowledge, so it does not reappear while the tab is open.
// The one exception is a receiver that asks for its human check again.

import React, { useEffect, useRef, useState } from '../react.js';
import { useRadio } from '../radio/RadioContext.jsx';
import { shellChoosable, writeShell } from '../lib/shellPref.js';
import { Button, Icon } from './ui.jsx';
import { connectionCheck, getBypassPassword, setBypassPassword, setHumanPass } from '../radio/session.js';
import { browserCheckUrl, challengeUsable } from '../lib/humanCheck.js';
import HumanCheck, { BrowserCheck } from './HumanCheck.jsx';
import { HOVER_QUERY, MOBILE_QUERY, SHELL_ROOM_QUERY, TOUCH_QUERY, useMediaQuery, useTelevision } from '../lib/useMediaQuery.js';
import {
    AndroidAppModal, IosAppModal, PasswordModal, UberSdrAppModal, VibeSdrModal,
} from './StartExtras.jsx';
import { hasMobileApp, isAndroid, isIOS, vibesdrUri } from '../lib/appLinks.js';
// The same question the top bar's callsign lookup asks, answered in one place.
// What it is used for here is leaving out the "Open in App" link, which in an
// app would offer to open the receiver that is open — a QR code to scan with
// the device holding it. VibeSDR's link stays, because that is a different app
// and handing this receiver to it is still something to want.
import { insideApp } from '../lib/hostPanels.js';
import StartMap from './StartMap.jsx';
import { SantaHat, StartSnow } from './StartSnow.jsx';
import { isSnowDay } from '../lib/snow.js';

// The pages v1 links from this overlay. Both open in a new tab, as v1's do.
//
// `/session_stats.html` is the D3 world map with the session history and
// country totals — the one v1's overlay button opens. It works from here
// because /stats needs no session: you simply are not on it yet.
const LISTENER_STATS = '/session_stats.html';
const DIRECTORY = 'https://instances.ubersdr.org/';

// Whether the host says audio may start without a press.
//
// Only the desktop client sets it, and only because it can: the overlay exists
// for the browser rule that an AudioContext not created from a user gesture is
// suspended, and that client runs with the rule switched off. A page cannot
// decide this for itself — in an ordinary browser it would start into silence —
// so it is read from the host and never from anything the page can write.
//
// See clients/electron/receiver-preload.js, which exposes it.
const hostAutoStart = () => {
    try { return !!(window.ubersdrDesktop && window.ubersdrDesktop.autoStart); } catch (e) { return false; }
};

export default function StartOverlay() {
    const { running, serverInfo, actions, humanNeeded } = useRadio();
    const [check, setCheck] = useState(null);      // null until /connection answers
    const [password, setPassword] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [started, setStarted] = useState(false);
    const [dialog, setDialog] = useState(null);   // 'vibesdr' | 'app' | 'ios' | 'android' | 'password' | null
    // The human check, while it stands where the button was: { shell, challenge, browser }.
    const [proving, setProving] = useState(null);
    const [humanError, setHumanError] = useState('');
    const autoStarted = useRef(false);
    const buttonRef = useRef(null);
    const cardRef = useRef(null);
    const [snowing] = useState(() => isSnowDay());
    const mobile = useMediaQuery(MOBILE_QUERY);
    // What to call the gesture. `any-pointer`, like every other touch decision
    // here, and not `pointer`: an iPad with a keyboard case attached reports a
    // *fine* primary pointer, so asking how the machine is usually driven told
    // a tablet to click. Asking whether a finger is available at all is both
    // simpler and true — the button can be tapped either way.
    const tapNotClick = useMediaQuery(TOUCH_QUERY);
    // Room for the docks in some orientation — see SHELL_ROOM_QUERY.
    const roomy = useMediaQuery(SHELL_ROOM_QUERY);
    // Can a pointer be rested on this at all? The question that separates a
    // desktop from the two machines the docks were not drawn for — see
    // shellChoosable — and a television answers no to it whatever else it says
    // about itself.
    const tv = useTelevision();
    const hover = useMediaQuery(HOVER_QUERY);

    // Up here rather than beside the button it belongs to, because the effect
    // below is a second caller and hooks run before this component's early
    // return. One definition either way: the press and the desktop client's
    // automatic start are the same act and must stay so.
    // `shell` is written before powering on rather than left to the operator to
    // find later: this is the one moment the question has an obvious answer, and
    // the layout it chooses is the one the receiver then opens into.
    const start = (shell) => {
        if (shell) writeShell(shell);
        setStarted(true);
        actions.powerOn();
    };

    // The press of a start button. On a receiver that only lets people listen,
    // the check comes first and starts the receiver when it is passed; everywhere
    // else this is start() and nothing more.
    const begin = async (shell) => {
        // An unanswered /connection only holds up a receiver that has a check.
        const known = check || (serverInfo && !serverInfo.human_check ? { allowed: true } : null);
        if (known && known.allowed) { start(shell); return; }
        actions.primeAudio();
        setHumanError('');
        let r = known;
        // Pressed before the answer was in, or after a failure or a long wait,
        // which need a new challenge.
        if (!r || !challengeUsable(r.human) || humanError) {
            setBusy(true);
            r = await connectionCheck();
            setBusy(false);
            // Not a refusal to show for good: the button must stay.
            if (r.status === 429) { setHumanError('Too many tries. Please wait a minute.'); return; }
            setCheck(r);
        }
        if (r.allowed) start(shell);
        else if (r.human) setProving({ shell, challenge: r.human });
    };

    const humanPassed = async ({ pass, forSec }) => {
        if (pass) setHumanPass(pass, forSec);
        const { shell } = proving;
        const r = await connectionCheck();
        setProving(null);
        if (r.status === 429) { setHumanError('Too many tries. Please wait a minute.'); return; }
        setCheck(r);
        if (r.allowed) start(shell);
        else if (r.human) setHumanError('The receiver did not accept the check.');
    };

    const humanFailed = (message) => {
        setProving(null);
        setHumanError(message);
    };

    // For an app in which the frame does not work. The browser does the check for
    // the same challenge, and the app hears of it from the receiver.
    const proveInBrowser = () => {
        const challenge = check && check.human;
        if (!challengeUsable(challenge)) { begin(); return; }
        actions.primeAudio();
        setHumanError('');
        window.open(browserCheckUrl(challenge, window.ubersdrDesktop.upstreamOrigin), '_blank', 'noopener');
        setProving({ challenge, browser: true });
    };

    // A pass can run out during a long visit. That is only noticed when the
    // connection drops as well, and then the way back in is here.
    useEffect(() => {
        if (!humanNeeded) return undefined;
        let cancelled = false;
        setCheck(null);
        setProving(null);
        setStarted(false);
        connectionCheck().then((r) => { if (!cancelled) setCheck(r); });
        return () => { cancelled = true; };
    }, [humanNeeded]);

    // Asked once on load, and again only when a password is submitted. The
    // endpoint is rate limited per IP, and the answer does not change on its
    // own — a receiver that was full stays full until somebody leaves, which
    // pressing Start will discover anyway.
    //
    // connectionCheck rather than checkConnection: the cached one. Asking
    // /connection also *registers* the id it asks about, so this is not only a
    // question — it is the registration the session will run under, and powerOn
    // and all three sockets then share it instead of paying for it again. The
    // raw call skips the cache, which is what made a page load cost two
    // requests out of the ten a minute this IP is allowed. Submitting a
    // password still asks afresh: setBypassPassword drops the cached answer,
    // because it was given for different credentials.
    useEffect(() => {
        let cancelled = false;
        connectionCheck().then((r) => { if (!cancelled) setCheck(r); });
        return () => { cancelled = true; };
    }, []);

    // Focused, so Return starts — v1's button title promises exactly that, and
    // a focused button gets it from the browser without a key handler that
    // could fire from somewhere else later.
    useEffect(() => {
        const el = buttonRef.current;
        if (el) el.focus();
    }, [check]);

    // The desktop client starts on its own.
    //
    // Waits for /connection rather than starting on mount: a full or barred
    // receiver keeps its reason and its password box instead of being driven
    // into a refusal. By then the client has already seeded any saved bypass
    // password, so a receiver that would have said no has usually said yes —
    // which is what makes "with or without a password" one path rather than two.
    //
    // Once. `started` latches and this component returns null from then on, so
    // powering off deliberately does not bounce you straight back in.
    useEffect(() => {
        // Nor after the receiver has asked for its check in the middle of a visit:
        // if it did so again at once, this would go round for ever.
        if (started || !check || humanNeeded || !hostAutoStart()) return;
        if (check.allowed) start();
        else if (check.human && !autoStarted.current) {
            // Once: after a failure it is the listener's turn to press.
            autoStarted.current = true;
            begin();
        }
    }, [check, started]);

    if (running || started) return null;

    const rx = (serverInfo && serverInfo.receiver) || {};
    const allowed = !check || check.allowed || !!check.human;
    const bypassed = !!getBypassPassword();
    // Only instances registered with the directory have one, and without it
    // there is nothing for the app to connect to — so no button, as in v1.
    const publicUuid = (serverInfo && serverInfo.public_uuid) || '';
    const inApp = insideApp();

    // On a phone the VibeSDR link goes straight to the app: that dialog is a QR
    // code, which exists to get the URI onto a *different* device, and this is
    // that device. UberSDR's own button is the one below and no longer works
    // this way — see openInApp.
    //
    // Nothing is torn down before leaving, unlike v1's version of this — v1
    // drops its sockets on the way out because the receiver is already running
    // by the time the button exists, and here it has not started: this overlay
    // *is* the thing standing between the page and its first connection.
    //
    // Whether to follow the link or to offer the dialog is a question about the
    // *device*, not about the width of its screen. `mobile` is a media query —
    // right for a phone, wrong for every tablet, which has the app and a wide
    // screen and was being offered a desktop dialog because of it.
    const appHere = hasMobileApp();
    // Which mobile platform, for the two dialogs that differ only in where the
    // app comes from — the App Store, or the APK. See IosAppModal and
    // AndroidAppModal.
    const ios = isIOS();
    const android = isAndroid();
    // Where the two layouts are both possible: room for the docks on a machine
    // that cannot comfortably work them. See the buttons.
    const bothOffered = shellChoosable({ touch: tapNotClick, roomy, hover });

    // Which layout each of the two buttons starts with.
    //
    // Not a constant pair, because the big button is the one somebody presses
    // without reading it and it has to be the right answer for the machine.
    // That is the docks everywhere the docks can be worked, and the simple
    // layout on a television — the same answer resolveShell gives when nobody
    // has chosen, which is what this button would otherwise silently overrule:
    // it *writes* what it starts, so on a television a press meant as "begin"
    // was a press that stored "docks, forever" and there is no undoing a stored
    // answer by pressing the same button again.
    const primaryShell = tv ? 'minimal' : 'full';
    const altShell = tv ? 'full' : 'minimal';
    const ALT_LABEL = {
        minimal: 'simple layout',
        full: 'full layout',
    };
    const ALT_TITLE = {
        minimal: 'Start with the tabbed layout — one panel at a time over a full-width waterfall, as a phone gets',
        full: 'Start with the docked layout — panels either side of the spectrum, as a desktop gets',
    };

    const vibesdr = () => {
        if (appHere) { window.location.href = vibesdrUri(publicUuid); return; }
        setDialog('vibesdr');
    };

    // Every platform gets a dialog rather than the link on its own, and mobile
    // no longer excepted: following an unclaimed scheme does nothing anywhere,
    // says nothing anywhere, and a phone has no second window in which to
    // notice — the tap simply appears not to work. What each dialog adds is the
    // way to fix that, which is the only thing that differs between them: a
    // store page, an APK, or an installer.
    //
    // It costs a tap on a device that does have the app. That is the trade, and
    // it is the right way round: the tap is one somebody makes knowing what it
    // does, where the silence was a dead end nothing on screen explained.
    const openInApp = () => {
        if (ios) { setDialog('ios'); return; }
        if (android) { setDialog('android'); return; }
        setDialog('app');
    };

    const submitPassword = async (e) => {
        e.preventDefault();
        const pw = password.trim();
        if (!pw) { setError('Enter the password.'); return; }
        setBusy(true);
        setError('');
        // Stored before the check, because that is where the check reads
        // it from — and cleared again if it is refused, so a wrong one is not
        // left to fail every later request.
        setBypassPassword(pw);
        const r = await connectionCheck();
        setBusy(false);
        if (r.allowed) {
            setCheck(r);
            return;
        }
        setBypassPassword('');
        setError('That password was not accepted.');
    };

    return (
        <>
        <div className={`start${snowing ? ' start--snow' : ''}`} role="dialog" aria-label="Start listening">
            <div className="start__card" ref={cardRef}>
                {snowing && <SantaHat />}
                <div className="start__who">
                    {rx.callsign && <div className="start__call">{rx.callsign}</div>}
                    {rx.name && <div className="start__name">{rx.name}</div>}
                    {rx.location && <div className="start__where">{rx.location}</div>}
                </div>

                {/* The operator's own blurb, as markup — the same field v1
                    renders here and the Receiver info panel shows. */}
                {serverInfo && serverInfo.description && (
                    <div
                        className="prose start__blurb"
                        dangerouslySetInnerHTML={{ __html: serverInfo.description }}
                    />
                )}

                {/* Where it is, where you are, and how far apart — v1 puts the
                    same map here, and it is the question everybody has before
                    they press anything. */}
                <StartMap receiver={rx} handheld={tapNotClick} />

                {allowed ? (
                    <>
                        {proving ? (
                            proving.browser
                                ? <BrowserCheck challenge={proving.challenge} onPassed={humanPassed} onFailed={humanFailed} />
                                : <HumanCheck challenge={proving.challenge} onPassed={humanPassed} onFailed={humanFailed} />
                        ) : (
                            <button
                                ref={buttonRef}
                                type="button"
                                className="start__go"
                                title={tapNotClick ? 'Start listening' : 'Press Return to start'}
                                disabled={busy}
                                onClick={() => begin(primaryShell)}
                            >
                                <Icon.Power size={34} />
                                <span>{humanError ? 'Try again' : (tapNotClick ? 'Tap to start' : 'Click to start')}</span>
                            </button>
                        )}
                        {humanError && !proving && (
                            <div className="start__error" role="alert">
                                {humanError}
                                {inApp && window.ubersdrDesktop.upstreamOrigin && (
                                    <>
                                        {' '}
                                        <button type="button" className="start__link start__link--btn" onClick={proveInBrowser}>
                                            Check in your browser instead
                                        </button>
                                    </>
                                )}
                            </div>
                        )}
                        {/* The other layout, offered only where it is a choice.
                            A narrow screen has no room for the docks and gets
                            the simple one whatever anybody presses, so a second
                            button there would be two buttons doing the same
                            thing. A machine driven by a hovering pointer is the
                            case this is not for: the docks are what a pointer
                            is good at, and somebody who wants the simple layout
                            on one can still say so in the Display panel.

                            So: wide enough for both, on a machine that cannot
                            rest a pointer on them. A tablet, which can be poked
                            — or a television, which can be neither poked nor
                            pointed at. Both are machines where the interface
                            genuinely could go either way and the app has been
                            deciding on its own; they simply want opposite
                            defaults, which is why the two buttons swap round
                            rather than this one always offering the simple
                            layout. */}
                        {bothOffered && (
                            <button
                                type="button"
                                className="start__go start__go--alt"
                                title={ALT_TITLE[altShell]}
                                disabled={busy || !!proving}
                                onClick={() => begin(altShell)}
                            >
                                <Icon.Power size={22} />
                                <span>
                                    {tapNotClick ? 'Tap to start' : 'Click to start'}
                                    {` — ${ALT_LABEL[altShell]}`}
                                </span>
                            </button>
                        )}
                    </>
                ) : (
                    <div className="start__refused">
                        <div className="note note--warn">{check.reason || 'This receiver is not accepting connections.'}</div>
                        {/* v1 offers the box on any refusal, not only a full
                            receiver: a bypass password overrides the lot. */}
                        <form className="start__pw" onSubmit={submitPassword}>
                            <input
                                className="input"
                                type="password"
                                placeholder="Bypass password"
                                value={password}
                                onChange={(e) => { setPassword(e.target.value); setError(''); }}
                            />
                            <Button size="sm" variant="primary" type="submit" disabled={busy}>
                                {busy ? 'Checking…' : 'Unlock'}
                            </Button>
                        </form>
                        {error && <div className="start__error">{error}</div>}
                    </div>
                )}

                {/* The app, offered as a button rather than as small print.
                    It reads as the simple-layout button's sibling — the same
                    quiet outline under the filled one — because it is the same
                    kind of thing: another way in, for somebody who would rather
                    not listen in a tab. The icon is what says it leaves the
                    page, which is the one way it is not like its neighbour.

                    Outside the allowed/refused branch above, and deliberately:
                    a receiver that is full in a browser is worth opening in the
                    app too, and that is the moment somebody most wants the
                    option. Hidden only when there is no link to give — an
                    instance the directory does not know — or when this already
                    *is* the app. */}
                {publicUuid && !inApp && (
                    <button
                        type="button"
                        className="start__go start__go--alt"
                        title="Open this receiver in the UberSDR app"
                        onClick={openInApp}
                    >
                        <Icon.External size={20} />
                        <span>Open in App</span>
                    </button>
                )}

                <div className="start__links">
                    <a className="start__link" href={LISTENER_STATS} target="_blank" rel="noopener noreferrer">
                        Statistics
                    </a>
                    <a className="start__link" href={DIRECTORY} target="_blank" rel="noopener noreferrer">
                        Directory
                    </a>
                    {/* VibeSDR cannot do the human check. */}
                    {publicUuid && !(serverInfo && serverInfo.human_check) && (
                        <button type="button" className="start__link start__link--btn" onClick={vibesdr}>
                            VibeSDR
                        </button>
                    )}
                    <button
                        type="button"
                        className="start__link start__link--btn"
                        title="Enter a bypass password"
                        onClick={() => setDialog('password')}
                    >
                        Password
                    </button>
                    {bypassed && <span className="start__badge" title="A bypass password is in use">Bypass</span>}
                </div>

                {serverInfo && serverInfo.version && (
                    <div className="start__version">v{serverInfo.version}</div>
                )}
            </div>

            {dialog === 'vibesdr' && (
                <VibeSdrModal publicUuid={publicUuid} onClose={() => setDialog(null)} />
            )}
            {dialog === 'app' && (
                <UberSdrAppModal publicUuid={publicUuid} onClose={() => setDialog(null)} />
            )}
            {dialog === 'ios' && (
                <IosAppModal publicUuid={publicUuid} onClose={() => setDialog(null)} />
            )}
            {dialog === 'android' && (
                <AndroidAppModal publicUuid={publicUuid} onClose={() => setDialog(null)} />
            )}
            {dialog === 'password' && (
                <PasswordModal
                    onClose={() => setDialog(null)}
                    // A password accepted here can change the answer we already
                    // have, so the overlay takes the fresh one rather than
                    // asking again.
                    onChanged={(r) => {
                        setCheck(r || null);
                        if (r && r.allowed) { setProving(null); setHumanError(''); }
                    }}
                />
            )}
        </div>
        {/* Beside the overlay rather than in it: inside, it would scroll with the
            card. The dialogs are drawn into <body>, so they are above it. */}
        {snowing && <StartSnow cardRef={cardRef} />}
        </>
    );
}
