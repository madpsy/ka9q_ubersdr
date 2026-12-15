// The centre's spectrum: one, or a tile per VFO.
//
// With no VFO's spectrum switched on (the default) this is the single
// SpectrumView it always was, drawing the main connection with nothing in
// between. Switch one on in the VFOs panel and that VFO gets a tile of its own
// beside the main one — its own spectrum socket, its own view, following its
// own frequency (radio/spectrumTiles.js). The tiles share one display setup:
// the view mode, the waterfall style, the palette and the levels' settings are
// the Display panel's, so all of them follow the same view type.
//
// The active VFO's tile is the main spectrum, with its toolbar and every
// gesture. The others draw and do nothing else; a press on one makes its VFO
// the current one (lib/vfos.js selectFromTile) — it never tunes — and that tile
// becomes the main spectrum where it stands.
//
// Always the same element tree, one tile or four: a SpectrumView's waterfall
// is its history, and changing the tree around it would remount it and lose
// that. The keys come from the engine and follow the rules in
// lib/spectrumTiles.js assignKeys.
//
// Desktop only. MobileShell draws its SpectrumView directly and never mounts
// this, so on a phone the engine stays disabled and opens no extra socket.

import React, { useCallback, useEffect, useRef, useState } from '../react.js';
import { useRadio } from '../radio/RadioContext.jsx';
import { useDisplay } from '../display/DisplayContext.jsx';
import { getSpectrumTiles } from '../radio/spectrumTiles.js';
import { selectFromTile, setVfoSpectrum } from '../lib/vfos.js';
import { gridLayout } from '../lib/spectrumTiles.js';
import { pushNotification } from '../lib/notifications.js';
import SpectrumView from './SpectrumView.jsx';

function sameGrid(a, b) {
    if (!a || !b || a.tiles.length !== b.tiles.length) return false;
    return a.tiles.every((t, i) => {
        const u = b.tiles[i];
        return t.id === u.id && t.key === u.key && t.active === u.active && t.feed === u.feed;
    });
}

export default function SpectrumGrid() {
    const radio = useRadio();
    const display = useDisplay();
    const { spectrumConn, tuning } = radio;
    const tiles = getSpectrumTiles(spectrumConn);

    // The engine announces on every store change — a listening VFO being
    // tuned is one per notch — and the tiles follow those through their feeds.
    // This re-renders only when the grid itself changes: which tiles, which
    // is active, which key and feed each has.
    const [snap, setSnapRaw] = useState(() => tiles.snapshot());
    const setSnap = useCallback((next) => {
        setSnapRaw((prev) => (sameGrid(prev, next) ? prev : next));
    }, []);
    useEffect(() => {
        const off = tiles.on('change', setSnap);
        tiles.setEnabled(true);
        setSnap(tiles.snapshot());
        return () => {
            off();
            tiles.setEnabled(false);
        };
    }, [tiles]);

    // What the active tile marks, and what a listening VFO is heard as.
    useEffect(() => { tiles.update({ tuning }); }, [tiles, tuning]);

    // Raised once per refusal, like a listening VFO's; the tile itself says so
    // too, for as long as it lasts.
    useEffect(() => tiles.on('refused', ({ id, message }) => {
        pushNotification({
            key: 'vfo-spectrum-refused',
            severity: 'warn',
            title: `VFO ${id}'s spectrum not available`,
            body: message,
        });
    }), [tiles]);

    // The press handler reads the radio at the moment of the press: selectVfo
    // stores what is live into the VFO being left, and a radio captured at
    // render would hand it a stale frequency.
    const radioRef = useRef(radio);
    radioRef.current = radio;
    const select = useCallback((id) => { selectFromTile(radioRef.current, id); }, []);

    const ref = useRef(null);
    const [size, setSize] = useState({ w: 0, h: 0 });
    useEffect(() => {
        const el = ref.current;
        if (!el) return undefined;
        const ro = new ResizeObserver(() => {
            const r = el.getBoundingClientRect();
            setSize({ w: Math.floor(r.width), h: Math.floor(r.height) });
        });
        ro.observe(el);
        return () => ro.disconnect();
    }, []);

    const list = snap.tiles;
    const multi = list.length > 1;

    // The inactive tiles' chrome is held to the main tile's, so every picture
    // in the grid is the same height: tiles side by side line up, and a click
    // — which swaps which tile has which — changes neither picture's height.
    // Two figures: the header row matches the toolbar (--sgrid-head), and an
    // empty band under it matches the marker bar (--sgrid-gap), which only
    // the main tile has. Measured rather than assumed, because the toolbar
    // wraps on a narrow tile and the marker bar can be switched off. The
    // picture box is watched as well as the toolbar: the marker bar coming
    // or going resizes it and nothing else.
    const activeKey = (list.find((t) => t.active) || {}).key;
    useEffect(() => {
        const el = ref.current;
        if (!el) return undefined;
        const clear = () => {
            el.style.removeProperty('--sgrid-head');
            el.style.removeProperty('--sgrid-gap');
        };
        if (!multi) { clear(); return undefined; }
        const cell = el.querySelector('.sgrid__cell.is-active');
        const bar = cell && cell.querySelector('.spectrum__toolbar');
        const pic = cell && cell.querySelector('.spectrum__canvas');
        if (!bar || !pic) return undefined;
        const put = () => {
            el.style.setProperty('--sgrid-head', `${bar.offsetHeight}px`);
            const gap = Math.round(pic.getBoundingClientRect().top - bar.getBoundingClientRect().bottom);
            el.style.setProperty('--sgrid-gap', `${Math.max(0, gap)}px`);
        };
        put();
        const ro = new ResizeObserver(put);
        ro.observe(bar);
        ro.observe(pic);
        return () => ro.disconnect();
    }, [multi, activeKey]);
    const { cols, rows, spanLast } = gridLayout(list.length, size.w, size.h, display.viewMode || 'split');

    return (
        <div
            ref={ref}
            className={`sgrid${multi ? ' is-multi' : ''}`}
            style={{
                gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
                gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
            }}
        >
            {list.map((t, i) => (
                <div
                    key={t.key}
                    className={`sgrid__cell${multi && t.active ? ' is-active' : ''}`}
                    style={spanLast && i === list.length - 1 ? { gridColumn: '1 / -1' } : undefined}
                >
                    <SpectrumView
                        feed={multi ? t.feed : null}
                        vfoTag={multi && t.active ? { id: t.id } : null}
                        tile={multi && !t.active
                            ? { id: t.id, onSelect: () => select(t.id), onClose: () => setVfoSpectrum(t.id, false) }
                            : null}
                    />
                </div>
            ))}
        </div>
    );
}
