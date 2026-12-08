// The CW graph's decoder (extensions/cw-spots/graph.html): v2's CW decoder
// panel (extensions/morse/MorseExtension.jsx), rebuilt without React for a
// page that has none, and decoding in this browser instead of on the server.
//
// The decoding is the CW neural network in WebAssembly (static/v2/cwnn/), the
// same network and reader as the server's `cw-decoder`, run in a worker
// (./worker.entry.js). The audio is the receiver's, from the window that opened
// the graph (compat/cwGraph.js), which taps the player's decoded audio
// (AudioPlayer.onAudio) and posts it here:
//
//   out   cw_audio_start           send me the audio
//         cw_audio_stop            stop sending it
//         lookup_callsign          a call in the copy was clicked
//   in    cw_audio { rate, samples }   mono, -1..1
//         lookup_result { callsign, taken }   whether the receiver showed it
//
// The console is v2's: the same lines, confidence runs, quality filter, words
// (calls, the words calls are sent with, abbreviations) and pending text, from
// the same modules. What the extension has and this does not: a pitch lock
// (the WebAssembly reader takes none), the audio spectrum and the mode check,
// which belong to a panel that sits beside the dial.
//
// Exposed as window.CwGraphDecoder.mount(root, opts); see mount below.

import {
    MIN_QUALITIES, appendDecode, formatFreqMHz, positive, toText, visibleChunks,
} from '../../extensions/morse/frames.js';
import { CW_ABBREVIATIONS, wordsOf } from '../../extensions/morse/words.js';
import { formatTime } from '../../extensions/teleprinter.js';
import { saveFile } from '../../lib/saveFile.js';

const WORKER_URL = '/v2/dist/cwnn-worker.js';
const MODEL_URL = '/v2/cwnn/cw-nn-wide.onnx';

// No audio for this long while running is worth saying.
const QUIET_MS = 3000;

// A retune counts once the dial has stayed put this long: spinning the dial
// through a band is one change, not a new line for every step.
const RETUNE_SETTLE_MS = 400;

// v2's icons (components/icons.jsx), as markup.
const svg = (body) => `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICONS = {
    power: svg('<path d="M12 3v9" /><path d="M18.4 6.6a9 9 0 1 1-12.8 0" />'),
    stop: svg('<rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" stroke="none" />'),
    copy: svg('<rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" />'),
    download: svg('<path d="M12 3v11" /><path d="m7.5 10 4.5 4 4.5-4" /><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />'),
    trash: svg('<path d="M4 7h16" /><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" /><path d="M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13" /><path d="M10 11v6M14 11v6" />'),
    chevron: svg('<path d="m6 9 6 6 6-6" />'),
};

function el(tag, attrs = {}, children = []) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') e.className = v;
        else if (k === 'html') e.innerHTML = v;
        else if (k === 'text') e.textContent = v;
        else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
        else e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of [].concat(children)) if (c != null) e.append(c);
    return e;
}

function button({ label, icon, variant = 'default', title, onclick }) {
    const cls = ['btn', `btn--${variant}`, 'btn--sm', icon && !label ? 'btn--icon' : ''].filter(Boolean).join(' ');
    const b = el('button', { type: 'button', class: cls, title, onclick });
    b.innerHTML = (icon ? ICONS[icon] : '') + (label ? `<span>${label}</span>` : '');
    return b;
}

function toggle({ label, title, checked, onchange }) {
    const b = el('button', {
        type: 'button', role: 'switch', class: `switch${checked ? ' is-on' : ''}`, title,
        'aria-checked': String(!!checked),
    });
    b.innerHTML = `<span class="switch__track"><span class="switch__thumb"></span></span><span class="switch__label">${label}</span>`;
    b.addEventListener('click', () => {
        const on = !b.classList.contains('is-on');
        b.classList.toggle('is-on', on);
        b.setAttribute('aria-checked', String(on));
        onchange(on);
    });
    return b;
}

/**
 * Builds the decoder into `root` and runs it.
 *
 * opts:
 *   opener()     the window to ask for audio (window.opener), or null
 *   lookups()    whether the server has a callsign lookup service
 *   uuid()       the session id, for the lookup page
 *   scope()      the receiver tab's lookup scope, for the lookup page
 *
 * Returns { stop(reason), setFrequency(hz) }: stop decoding, saying why if a
 * reason is given; and the receiver's frequency, from the graph's
 * cw_spots_initial and frequency_changed. A retune settles what is being read
 * onto the old frequency's line and starts a new line for the new one; each
 * line shows the frequency it was read on, after its time.
 */
export function mount(root, opts = {}) {
    const opener = () => {
        const w = opts.opener ? opts.opener() : null;
        return w && !w.closed ? w : null;
    };
    const post = (msg) => {
        const w = opener();
        if (!w) return false;
        try { w.postMessage(msg, window.location.origin); return true; } catch (e) { return false; }
    };

    const s = {
        decoding: false,
        ready: false,       // the worker has the network loaded
        loading: false,
        lines: [],
        pending: '',
        stats: { pitch: 0, speed: 0, conf: null, cost: null },
        fault: null,
        minQuality: 'all',
        timestamps: true,
        autoScroll: true,
        collapsed: true,
        heardAt: 0,         // when audio last came
        freq: null,         // the receiver's frequency (Hz), as last told
        // Text is read in epochs, one per frequency (and per Start): each
        // epoch's lines carry its frequency, and a new epoch starts a line.
        epoch: 0,
        pendingEpoch: 0,    // the epoch the pending text is from
    };
    const epochFreq = new Map([[0, null]]);
    let retuneTimer = null;
    let worker = null;
    let drawQueued = false;
    // The console is rebuilt only when what it shows changed: not for the
    // readouts, nor the once-a-second status check, which would otherwise
    // replace a call under the pointer as it is clicked.
    let consoleDirty = true;

    // ── the panel ───────────────────────────────────────────────────────────

    root.className = 'cwd tp mo';
    root.textContent = '';

    const status = el('span', { class: 'tp__status', title: 'Whether the decoder is reading the receiver\'s audio' });
    const quality = el('select', {
        class: 'select',
        onchange: (e) => { s.minQuality = e.target.value; redraw(); },
    }, MIN_QUALITIES.map((q) => el('option', { value: q.id, text: q.label })));
    // Both made once and shown in turn: one remade on every draw (several a
    // second while decoding) could be swapped out from under a click.
    const startBtn = button({
        label: 'Start', icon: 'power', variant: 'primary', onclick: () => start(),
        title: 'Decode the receiver\'s audio, in this browser',
    });
    const stopBtn = button({ label: 'Stop', icon: 'stop', title: 'Stop decoding', onclick: () => stop() });
    const copyBtn = button({ icon: 'copy', variant: 'ghost', title: 'Copy the visible copy to the clipboard', onclick: () => copy() });
    const saveBtn = button({ icon: 'download', variant: 'ghost', title: 'Download the visible copy as a text file', onclick: () => save() });
    const clearBtn = button({ icon: 'trash', variant: 'ghost', title: 'Clear the console', onclick: () => clear() });
    const collapseBtn = button({ icon: 'chevron', variant: 'ghost', title: 'Show the decoder', onclick: () => setCollapsed(!s.collapsed) });
    collapseBtn.classList.add('cwd__collapse');

    // Everything in one bar, the console's own switches included, so the
    // console starts straight under it.
    const head = el('div', { class: 'tp__bar cwd__head' }, [
        el('span', { class: 'cwd__title', text: 'CW Decoder' }),
        status,
        el('span', { class: 'tp__bar-gap' }),
        toggle({
            label: 'Timestamp', checked: s.timestamps,
            title: 'Show the UTC time each line started. Applies to what is already on screen, and to what you copy or save',
            onchange: (v) => { s.timestamps = v; redraw(); },
        }),
        toggle({
            label: 'Auto-scroll', checked: s.autoScroll, title: 'Keep the newest line in view',
            onchange: (v) => { s.autoScroll = v; redraw(); },
        }),
        el('label', {
            class: 'tp__field tp__field--inline',
            title: 'Hide copy the decoder is not confident about. Applies to what is already on screen, and to what you copy or save',
        }, [el('span', { class: 'tp__field-label', text: 'Quality' }), quality]),
        startBtn, stopBtn, copyBtn, saveBtn, clearBtn, collapseBtn,
    ]);

    const hint = el('div', { class: 'note note--tight' });
    const warn = el('div', { class: 'note note--warn', hidden: true });
    const consoleBox = el('div', { class: 'tp__console' });
    const tip = el('div', { class: 'mo__tip', role: 'tooltip', hidden: true });

    const stat = (label, title) => {
        const value = el('span', { class: 'mo__stat-value', text: '—' });
        return { value, node: el('span', { class: 'mo__stat', title }, [el('span', { class: 'mo__stat-label', text: label }), value]) };
    };
    const pitchStat = stat('Pitch', 'The tone the decoder is copying, in Hz of audio');
    const speedStat = stat('Speed', 'Sending speed, in words per minute');
    const qualityStat = stat('Quality', 'How sure the decoder was of the last text');

    const body = el('div', { class: 'cwd__body' }, [
        hint, warn, consoleBox,
        el('div', { class: 'tp__foot' }, [pitchStat.node, speedStat.node, qualityStat.node]),
    ]);

    root.append(head, body, tip);

    // ── the console ─────────────────────────────────────────────────────────

    function wordNode(w) {
        if (w.space) return document.createTextNode(w.space);
        const runs = w.runs.map((r) => (r.conf === 'low' || r.conf === 'poor'
            ? el('span', { class: `mo__c mo__c--${r.conf}`, text: r.text })
            : document.createTextNode(r.text)));
        if (w.kind === 'call') {
            return el('button', {
                type: 'button', class: 'mo__w mo__w--call', 'data-tip': `${w.word}: look it up`,
                onclick: () => lookUp(w.word),
            }, runs);
        }
        const meaning = CW_ABBREVIATIONS[w.word];
        return el('span', { class: `mo__w mo__w--${w.kind}`, 'data-tip': meaning ? `${w.word}: ${meaning}` : null }, runs);
    }

    function drawConsole() {
        const shown = s.lines
            .map((l) => ({ line: l, chunks: visibleChunks(l, s.minQuality) }))
            .filter((l) => l.chunks.length);
        const nodes = [];
        if (!shown.length && !s.pending) {
            nodes.push(el('div', { class: 'empty', text: s.lines.length ? 'Nothing decoded at this quality.' : 'Nothing decoded yet.' }));
        }
        const pendingNode = (text) => el('span', {
            class: 'mo__pending', title: 'as the decoder reads it so far: may still change', text,
        });
        const freqNode = (hz) => (formatFreqMHz(hz)
            ? el('span', { class: 'tp__line-at cwd__line-freq', title: 'The frequency it was read on, MHz', text: formatFreqMHz(hz) })
            : null);
        // Pending text joins the last line only if it is from the same epoch:
        // after a retune it starts the new frequency's line.
        const last = shown.length ? shown[shown.length - 1].line : null;
        const pendingJoins = !!s.pending && !!last && (last.group ?? 0) === s.pendingEpoch;
        shown.forEach(({ line, chunks }, n) => {
            const text = el('span', { class: 'tp__line-text' }, wordsOf(chunks).map(wordNode));
            if (n === shown.length - 1 && pendingJoins) text.append(pendingNode(s.pending));
            nodes.push(el('div', { class: 'tp__line' }, [
                s.timestamps ? el('span', { class: 'tp__line-at', text: formatTime(line.at) }) : null,
                freqNode(line.freq),
                text,
            ]));
        });
        if (s.pending && !pendingJoins) {
            nodes.push(el('div', { class: 'tp__line' }, [
                s.timestamps ? el('span', { class: 'tp__line-at', text: formatTime(Date.now()) }) : null,
                freqNode(epochFreq.get(s.pendingEpoch)),
                el('span', { class: 'tp__line-text' }, [pendingNode(s.pending.trimStart())]),
            ]));
        }
        consoleBox.replaceChildren(...nodes);
        if (s.autoScroll) consoleBox.scrollTop = consoleBox.scrollHeight;
    }

    consoleBox.addEventListener('mouseover', (e) => {
        const t = e.target.closest && e.target.closest('[data-tip]');
        if (!t) { tip.hidden = true; return; }
        const r = t.getBoundingClientRect();
        const half = Math.min(170, window.innerWidth / 2);
        const at = r.left + r.width / 2;
        const x = Math.max(half, Math.min(window.innerWidth - half, at));
        tip.textContent = t.dataset.tip;
        tip.style.left = `${x}px`;
        tip.style.top = `${r.top}px`;
        tip.style.setProperty('--arrow', `${at - x}px`);
        tip.hidden = false;
    });
    consoleBox.addEventListener('mouseleave', () => { tip.hidden = true; });
    consoleBox.addEventListener('scroll', () => { tip.hidden = true; });

    // ── the rest of the panel ───────────────────────────────────────────────

    function statusOf() {
        if (s.fault) return ['bad', 'Error'];
        if (!s.decoding) return ['off', 'Stopped'];
        if (!s.ready) return ['wait', 'Loading…'];
        if (Date.now() - s.heardAt > QUIET_MS) return ['wait', 'No audio'];
        return ['on', 'Running'];
    }

    function drawChrome() {
        const [tone, label] = statusOf();
        status.className = `tp__status tp__status--${tone}`;
        // A spinner while the network downloads: the only wait long enough to
        // look like nothing is happening.
        const loading = s.decoding && !s.ready && !s.fault;
        status.replaceChildren(...(loading
            ? [el('span', { class: 'cwd__spin', 'aria-hidden': 'true' }), document.createTextNode(label)]
            : [document.createTextNode(label)]));
        status.setAttribute('aria-busy', String(loading));

        startBtn.hidden = s.decoding;
        stopBtn.hidden = !s.decoding;

        const text = visibleText();
        copyBtn.disabled = !text;
        saveBtn.disabled = !text;
        clearBtn.disabled = !s.lines.length;

        if (s.fault) {
            hint.hidden = true;
        } else if (!s.decoding) {
            hint.hidden = false;
            hint.textContent = 'Decodes the receiver\'s audio in this browser. Tune a CW signal (CW-U or CW-L with a narrow filter is the easiest to copy), then press Start.';
        } else if (!s.ready) {
            hint.hidden = false;
            hint.textContent = 'Loading the decoder (about 15 MB, once)…';
        } else if (Date.now() - s.heardAt > QUIET_MS) {
            hint.hidden = false;
            hint.textContent = 'No audio from the receiver. Is it running, and is this graph open from it?';
        } else {
            hint.hidden = true;
        }
        warn.hidden = !s.fault;
        warn.textContent = s.fault || '';

        const pitch = positive(s.stats.pitch);
        const speed = positive(s.stats.speed);
        pitchStat.value.textContent = pitch ? `${Math.round(pitch)} Hz` : '—';
        speedStat.value.textContent = speed ? `${speed.toFixed(1)} WPM` : '—';
        const conf = s.stats.conf;
        qualityStat.value.className = `mo__stat-value mo__q--${conf || 'none'}`;
        qualityStat.value.textContent = conf ? conf.charAt(0).toUpperCase() + conf.slice(1) : '—';
        qualityStat.node.title = s.stats.cost != null
            ? `How sure the decoder was of the last text (cost ${s.stats.cost.toFixed(2)} — lower is better)`
            : 'How sure the decoder was of the last text';

        root.classList.toggle('is-collapsed', s.collapsed);
        body.hidden = s.collapsed;
        collapseBtn.title = s.collapsed ? 'Show the decoder' : 'Hide the decoder';
    }

    function draw() {
        if (drawQueued) return;
        drawQueued = true;
        requestAnimationFrame(() => {
            drawQueued = false;
            drawChrome();
            if (!s.collapsed && consoleDirty) {
                consoleDirty = false;
                drawConsole();
            }
        });
    }

    function setCollapsed(c) {
        s.collapsed = c;
        redraw();
    }

    // A draw that rebuilds the console too.
    function redraw() {
        consoleDirty = true;
        draw();
    }

    function visibleText() {
        return toText(s.lines, { timestamps: s.timestamps, minQuality: s.minQuality, frequency: true });
    }

    // ── decoding ────────────────────────────────────────────────────────────

    // Nothing is fetched until Start: the worker, the module and the 15 MB
    // model are all asked for here, and kept for the next Start.
    function ensureWorker() {
        if (worker) return worker;
        try {
            worker = new Worker(WORKER_URL, { type: 'module' });
        } catch (e) {
            fail(`This browser cannot run the decoder: ${e.message || e}`);
            return null;
        }
        worker.onmessage = (e) => onWorker(e.data || {});
        worker.onerror = (e) => fail(`The decoder failed to load${e && e.message ? `: ${e.message}` : ''}`);
        s.loading = true;
        worker.postMessage({ t: 'open', model: MODEL_URL });
        worker.postMessage({ t: 'flush', epoch: s.epoch });
        return worker;
    }

    function onWorker(m) {
        if (m.t === 'ready') {
            s.ready = true;
            s.loading = false;
        } else if (m.t === 'error') {
            fail(m.why || 'the decoder stopped');
            return;
        } else if (m.t === 'text') {
            if (!s.decoding) return;
            const at = Date.now();
            const group = Number.isFinite(m.epoch) ? m.epoch : 0;
            const freq = epochFreq.get(group);
            let lines = s.lines;
            let last = null;
            for (const r of m.runs || []) {
                lines = appendDecode(lines, { text: r.text, conf: r.conf, at, group, freq });
                last = r;
            }
            s.lines = lines;
            s.pending = m.pending || '';
            s.pendingEpoch = group;
            if (last) s.stats = { ...s.stats, conf: last.conf, cost: last.cost };
            consoleDirty = true;
        } else if (m.t === 'stats') {
            if (!s.decoding) return;
            s.stats = { ...s.stats, pitch: m.pitch, speed: m.speed };
        }
        draw();
    }

    function fail(why) {
        s.fault = why;
        if (s.decoding) halt();
        consoleDirty = true;
        // A worker that could not load is not tried again until Start.
        if (!s.ready && worker) { worker.terminate(); worker = null; s.loading = false; }
        draw();
    }

    function halt() {
        s.decoding = false;
        post({ type: 'cw_audio_stop' });
        if (worker) worker.postMessage({ t: 'reset' });
        s.pending = '';
        s.stats = { pitch: 0, speed: 0, conf: null, cost: null };
    }

    function start() {
        s.fault = null;
        if (!opener()) {
            fail('The receiver window is not open: reopen the graph from it.');
            return;
        }
        if (!ensureWorker()) return;
        newEpoch();   // a new Start starts a new line
        s.decoding = true;
        s.heardAt = Date.now();
        post({ type: 'cw_audio_start' });
        if (s.collapsed) s.collapsed = false;
        draw();
    }

    function stop(reason) {
        if (s.decoding) halt();
        if (reason) s.fault = reason;
        redraw();   // the pending text has gone
    }

    // The text from here on is a new epoch: on the frequency now set.
    function newEpoch() {
        s.epoch += 1;
        epochFreq.set(s.epoch, s.freq);
        // Lines keep their own frequency; the map is only for text in flight.
        for (const k of epochFreq.keys()) if (k < s.epoch - 20) epochFreq.delete(k);
        if (worker) worker.postMessage({ t: 'flush', epoch: s.epoch });
    }

    function setFrequency(hz) {
        if (!(Number.isFinite(hz) && hz > 0)) return;
        if (s.freq == null) {
            // The first we hear of it: what is being read is on it.
            s.freq = hz;
            epochFreq.set(s.epoch, hz);
            return;
        }
        s.freq = hz;
        clearTimeout(retuneTimer);
        retuneTimer = setTimeout(() => {
            if (s.freq !== epochFreq.get(s.epoch)) newEpoch();
        }, RETUNE_SETTLE_MS);
    }

    function onAudio(samples, rate) {
        if (!s.decoding) return;
        s.heardAt = Date.now();
        if (!s.ready || !worker) return;
        worker.postMessage({ t: 'audio', x: samples, rate }, [samples.buffer]);
    }

    // ── copy, save, clear, look up ──────────────────────────────────────────

    function copy() {
        const text = visibleText();
        if (!text || !navigator.clipboard) return;
        navigator.clipboard.writeText(text).then(() => {
            copyBtn.classList.add('is-active');
            setTimeout(() => copyBtn.classList.remove('is-active'), 1500);
        }, () => { /* a refused clipboard is not worth an error state */ });
    }

    function save() {
        const text = visibleText();
        if (!text) return;
        saveFile(new Blob([`${text}\n`], { type: 'text/plain' }), `cw_${new Date().toISOString().replace(/[:.]/g, '-')}.txt`);
    }

    function clear() {
        s.lines = [];
        s.pending = '';
        redraw();
    }

    // The receiver's lookup first (its lookup panel, when one is showing):
    // asked, and answered with whether it took it. Otherwise the lookup page
    // when the server has the service, else QRZ — the extension's order. Opened
    // here rather than by the receiver, since the click was here.
    const asked = new Map();   // callsign -> fallback, until the answer comes
    function lookUp(call) {
        const fallback = () => {
            if (opts.lookups && opts.lookups()) {
                const q = new URLSearchParams();
                const uuid = opts.uuid ? opts.uuid() : '';
                const scope = opts.scope ? opts.scope() : '';
                if (uuid) q.set('uuid', uuid);
                q.set('callsign', call);
                if (scope) q.set('scope', scope);
                const w = window.open(`/callsign_lookup.html?${q}`, 'callsign_lookup', 'width=520,height=800,resizable=yes,scrollbars=yes');
                if (w) try { w.focus(); } catch (e) { /* closed */ }
            } else {
                window.open(`https://www.qrz.com/db/${encodeURIComponent(call)}`, '_blank', 'noopener');
            }
        };
        if (!post({ type: 'lookup_callsign', callsign: call })) { fallback(); return; }
        asked.set(call, fallback);
        // An opener that never answers (an older one) still gets you a lookup.
        setTimeout(() => { const f = asked.get(call); if (f) { asked.delete(call); f(); } }, 1500);
    }

    // ── messages from the receiver ──────────────────────────────────────────

    window.addEventListener('message', (event) => {
        if (event.origin !== window.location.origin) return;
        const m = event.data;
        if (!m || typeof m !== 'object') return;
        if (m.type === 'cw_audio') {
            if (m.samples instanceof Float32Array && m.rate > 0) onAudio(m.samples, m.rate);
        } else if (m.type === 'lookup_result') {
            const f = asked.get(m.callsign);
            if (!f) return;
            asked.delete(m.callsign);
            if (!m.taken) f();
        }
    });

    // The "No audio" state is about time passing, so it has to be looked at.
    setInterval(() => { if (s.decoding) draw(); }, 1000);

    window.addEventListener('pagehide', () => {
        post({ type: 'cw_audio_stop' });
        if (worker) worker.terminate();
    });

    draw();
    return { stop, setFrequency };
}

window.CwGraphDecoder = { mount };
