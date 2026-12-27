// The human check, in the place of the Start button and at its height: see the
// StartOverlay. It is mounted by the press of Start and runs by itself. Most
// people see it for a few seconds; some have to tick its box.

import React, { useEffect, useRef, useState } from '../react.js';
import {
    errorMessage, errorRetries, FRAME_LOAD_MS, frameUrl, MAX_ERRORS, readFrameMessage, redeemStatement,
} from '../lib/humanCheck.js';

const POLL_MS = 2000;

/**
 * @param {object} props
 * @param {object} props.challenge  from parseChallenge
 * @param {(r: {pass: string, forSec: number}) => void} props.onPassed
 * @param {(message: string) => void} props.onFailed
 */
export default function HumanCheck({ challenge, onPassed, onFailed }) {
    const frameRef = useRef(null);
    const [ready, setReady] = useState(false);
    const [src] = useState(() => frameUrl(challenge, document.documentElement.dataset.theme));
    // The latest ones, so that a re-render of the overlay does not start again.
    const calls = useRef(null);
    calls.current = { onPassed, onFailed };

    useEffect(() => {
        let over = false;
        const finish = (fn, arg) => {
            if (over) return;
            over = true;
            clearTimeout(timer);
            fn(arg);
        };
        const fail = (message) => finish((m) => calls.current.onFailed(m), message);
        const timer = setTimeout(() => fail('The check did not load. Please turn off any ad blocker, and turn off your VPN or try another location.'), FRAME_LOAD_MS);
        let handing = false;
        let errors = 0;
        const onMessage = async (e) => {
            const m = readFrameMessage(e, frameRef.current && frameRef.current.contentWindow, challenge);
            if (!m || over) return;
            if (m.event === 'ready') {
                clearTimeout(timer);
                setReady(true);
            } else if (m.event === 'error') {
                errors++;
                if (!errorRetries(m.code) || errors >= MAX_ERRORS) fail(errorMessage(m.code));
            } else if (m.event === 'done' && !handing) {
                handing = true;
                const r = await redeemStatement(challenge, m.statement);
                if (r.ok) finish((x) => calls.current.onPassed(x), r);
                else fail(r.message);
            }
        };
        window.addEventListener('message', onMessage);
        return () => {
            over = true;
            clearTimeout(timer);
            window.removeEventListener('message', onMessage);
        };
    }, [challenge]);

    return (
        <div className="start__check">
            {!ready && <span className="start__checking" role="status">Checking that you are human…</span>}
            <iframe
                ref={frameRef}
                className="start__frame"
                style={{ opacity: ready ? 1 : 0 }}
                title="Human check"
                scrolling="no"
                src={src}
            />
        </div>
    );
}

/** The same place while the check is being done in the browser, for an app. */
export function BrowserCheck({ challenge, onPassed, onFailed }) {
    const calls = useRef(null);
    calls.current = { onPassed, onFailed };

    useEffect(() => {
        let over = false;
        let timer = null;
        const ask = async () => {
            const r = await redeemStatement(challenge);
            if (over) return;
            if (r.ok) calls.current.onPassed(r);
            // An app in the background may have no network for a moment.
            else if (r.pending || r.unreachable) timer = setTimeout(ask, POLL_MS);
            else calls.current.onFailed(r.message);
        };
        timer = setTimeout(ask, POLL_MS);
        return () => { over = true; clearTimeout(timer); };
    }, [challenge]);

    return (
        <div className="start__check">
            <span className="start__checking" role="status">
                Waiting for your browser…
                <button type="button" className="start__link start__link--btn" onClick={() => onFailed('')}>Cancel</button>
            </span>
        </div>
    );
}
