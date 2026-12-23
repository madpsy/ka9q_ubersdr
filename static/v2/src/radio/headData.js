// The measured head 3D placement works from (hrtf/kemar.bin, lib/dsp/spatial.js):
// fetched the first time it is wanted, and kept. Until it is here, and if it
// never comes, the VFOs stay panned left and right.

import { parseHead } from '../lib/dsp/spatial.js';

const FILE = 'hrtf/kemar.bin';

let head = null;
let status = 'idle';        // idle | loading | ready | failed
const listeners = new Set();

function become(next) {
    status = next;
    for (const fn of [...listeners]) {
        try { fn(status); } catch (e) { console.error('head data listener threw', e); }
    }
}

export function getHead() { return head; }
export function headStatus() { return status; }

export function onHead(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

/** Fetch it, unless it is here or on its way. After a failure, tries again. */
export async function loadHead(get = (url) => fetch(url)) {
    if (status === 'loading' || status === 'ready') return;
    become('loading');
    try {
        const r = await get(FILE);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        head = parseHead(await r.arrayBuffer());
        become('ready');
    } catch (e) {
        console.warn('3D sound data did not load:', e);
        become('failed');
    }
}
