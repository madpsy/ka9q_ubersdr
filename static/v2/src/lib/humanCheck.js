// The human check that an operator can ask for (server.human_check): what the
// receiver sends, and what the check's frame says back. See human_check.go for
// the server's side, and components/HumanCheck.jsx for the part that is drawn.
//
// /connection refuses with a challenge. The frame, which belongs to the verify
// service, answers it with a signed statement. The receiver exchanges that for a
// pass, and /connection then says yes.

export const HUMAN_CHECK_REQUIRED = 'human_check_required';

// The frame is a page like any other, and may be blocked or never arrive.
export const FRAME_LOAD_MS = 15000;

// Challenges last an hour. One this close to its end is not worth starting on.
const SPARE_MS = 5 * 60 * 1000;

/** The challenge in a /connection reply, or null. */
export function parseChallenge(data, now = Date.now()) {
    const c = data && data.code === HUMAN_CHECK_REQUIRED && data.human_challenge;
    if (!c || !c.secret || !c.challenge || !c.embed_url || !c.origin) return null;
    return {
        secret: c.secret,
        challenge: c.challenge,
        embedUrl: c.embed_url,
        origin: c.origin,
        until: now + (Number(c.expires_in) || 0) * 1000,
    };
}

export function challengeUsable(ch, now = Date.now()) {
    return !!ch && ch.until - now > SPARE_MS;
}

export function frameUrl(ch, theme) {
    return `${ch.embedUrl}&theme=${theme === 'light' ? 'light' : 'dark'}`;
}

/**
 * Where an app sends people to do the check in their browser, for when the frame
 * does not work inside the app. `upstream` is the receiver's own address: the
 * page's is a proxy that only the app can reach.
 */
export function browserCheckUrl(ch, upstream) {
    return `${String(upstream || '').replace(/\/+$/, '')}/human?c=${encodeURIComponent(ch.challenge)}`;
}

/**
 * What a message event says, or null when it is not our frame talking about our
 * challenge. Anything on the page can post a message.
 */
export function readFrameMessage(event, frameWindow, ch) {
    const m = event && event.data;
    if (!frameWindow || event.source !== frameWindow || event.origin !== ch.origin) return null;
    if (!m || typeof m !== 'object' || m.type !== 'ubersdr-human' || m.challenge !== ch.challenge) return null;
    return { event: m.event, statement: m.statement, code: String(m.code || '').slice(0, 40) };
}

// How often Cloudflare's box may fail before this gives up. It tries again by
// itself after 8 seconds, and may do better or ask for a click then: a first
// failure is common on the shared addresses of a VPN.
export const MAX_ERRORS = 3;

/**
 * Whether the box will try again after this error. The codes are Cloudflare's
 * (turnstile/troubleshooting/client-side-errors/error-codes), but for the ones
 * with a word in them, which are the frame's own and final.
 */
export function errorRetries(code) {
    return /^(1106[02]0|200500|[36]00\d*)$/.test(code);
}

/** What to say about an error, with its code, so that a report of it is of use. */
export function errorMessage(code) {
    let text = 'The check did not work. Please turn off any ad blocker, and turn off your VPN or try another location.';
    // Cloudflare answers 403 to its own script from some VPN addresses, which
    // cannot be told apart from an ad blocker here.
    if (code === 'script-blocked' || code === '200500') text = 'The check could not load. Please turn off any ad blocker, and turn off your VPN or try another location.';
    else if (/^[36]00\d*$/.test(code)) text = 'Cloudflare could not tell that you are a person. Please turn off your VPN or try another location.';
    else if (code === '200100') text = 'The check did not work. Is the clock of this device right?';
    else if (code === 'attest-429') text = 'Too many tries. Please wait a minute.';
    return code ? `${text} (${code})` : text;
}

/**
 * Hands the statement in, or without one asks whether the check has been done in
 * the browser. Resolves to { ok, pass, forSec }, { pending: true } or
 * { ok: false, message }. No pass comes back when the receiver has stopped asking
 * meanwhile, which is a yes all the same.
 */
export async function redeemStatement(ch, statement, post = fetch) {
    try {
        const res = await post('/api/human/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ secret: ch.secret, statement }),
        });
        if (res.status === 202) return { ok: false, pending: true };
        if (res.status === 410) return { ok: false, message: 'That took too long.' };
        if (res.status !== 200) return { ok: false, message: 'The receiver did not accept the check.' };
        const data = await res.json();
        return { ok: true, pass: data.pass || '', forSec: Number(data.expires_in) || 0 };
    } catch (e) {
        return { ok: false, unreachable: true, message: 'Could not reach the receiver.' };
    }
}
