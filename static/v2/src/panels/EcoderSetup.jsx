// The E-Coder's part of SDR Control: the panel drawn front on, live, and the
// settings of whichever part of it is picked beside it.
//
// The drawing follows the hardware — keys go down, the knobs and the dial turn,
// the LEDs, the ring and the backlight show what they are showing — and a part
// is picked by clicking it, or, with "Pick by pressing" on, by pressing it on
// the panel itself. That mode is the pad's "set up by pressing" for a panel
// whose controls have names: while it is on a press picks and nothing else, so
// working through the keys does not run them. The dial and knobs still turn.
//
// Everything edited here is the same mapping table the rows below show (and
// export and import), plus the E-Coder's own settings — see controls/ecoder.js.
// Ported from the HL2 transceiver's drawing (hermeslite2, EcoderPanel.tsx and
// EcoderSection.tsx), with its transmit parts left out.

import React, { useEffect, useState } from '../react.js';
import { Button, Field, Switch } from '../components/ui.jsx';
import { findFunction, functionLabel } from '../controls/functions.js';
import { getEcoder } from '../controls/sources.js';
import {
    BACKLIGHTS, BIT, DIAL_ACCELS, DIAL_AT, DIAL_RATES, KEY_AT, KEY_INSERTS, KEY_W, KNOB_AT, KNOB_NAMES, LED_AT,
    LED_COLOUR, LED_NAMES, LED_WHATS, OUT, PANEL, PULSES_PER_TURN, ecoderSettings, lightOn, partId, partPressed,
} from '../controls/ecoder.js';

const FRESH_MS = 1000;
const KNOB_DEG = 15;
const KNOB_LED = ['green', 'red', 'orange'];

// The words a key's face has room for, for the functions it is likely to
// carry. Anything else falls back to the start of its label.
const SHORT = {
    band_next: 'BAND ▲', band_prev: 'BAND ▼', mode_next: 'MODE ▲', mode_prev: 'MODE ▼',
    bw_widen: 'FIL ▲', bw_narrow: 'FIL ▼', bw_shift: 'SHIFT', bw_low: 'LOW', bw_high: 'HIGH', filter_reset: 'FIL RST',
    nr_toggle_any: 'NR', nr_next_any: 'NR ▲', nr_prev_any: 'NR ▼', nb_toggle: 'NB', cnr_toggle: 'NR2',
    squelch_toggle: 'SQL', squelch_auto: 'SQL AUTO', squelch_set: 'SQL',
    mute_toggle: 'MUTE', tune_lock_toggle: 'LOCK', volume_up: 'VOL', volume_down: 'VOL', volume_set: 'VOL',
    vfo_toggle_ab: 'A/B', vfo_next: 'VFO ▲', vfo_prev: 'VFO ▼',
    rx_step_next: 'STEP ▲', rx_step_prev: 'STEP ▼', rx_step_dial: 'STEP',
    spectrum_center: 'CENTRE', spectrum_reset: 'RESET', zoom_in: 'ZOOM ▲', zoom_out: 'ZOOM ▼', zoom_dial: 'ZOOM',
    freq_entry: 'FREQ', announce_toggle: 'SPEAK', listen_mute_all: 'MUTE ALL',
};

// Each one-way function's partner, so choosing what a knob does clockwise
// puts the other half on anticlockwise.
const PAIRS = {
    volume_up: 'volume_down', bw_widen: 'bw_narrow', band_next: 'band_prev', mode_next: 'mode_prev',
    rx_step_next: 'rx_step_prev', zoom_in: 'zoom_out', nr_next_any: 'nr_prev_any', freq_step_up: 'freq_step_down',
    vfo_next: 'vfo_prev', cnr_next: 'cnr_prev', dsp_next: 'dsp_prev', ant_next: 'ant_prev',
};
for (const [a, b] of Object.entries({ ...PAIRS })) PAIRS[b] = a;

function shortLabel(fn, dspSchemas, hw) {
    if (!fn) return '';
    if (SHORT[fn]) return SHORT[fn];
    const label = functionLabel(fn, dspSchemas, hw) || fn;
    return label.split(/[—(,]/)[0].trim().toUpperCase().slice(0, 9);
}

// What turning the other way should do, given what clockwise does: the same
// function where it reads the direction itself, else its partner.
function otherWay(fn, dspSchemas, hw) {
    if (!fn) return null;
    const f = findFunction(fn, dspSchemas, hw);
    if (f && (f.encoder || (f.accepts || []).includes('absolute'))) return fn;
    return PAIRS[fn] || fn;
}

// --- the drawing ------------------------------------------------------------

function useLive(ecoder) {
    const [, setTick] = useState(0);
    useEffect(() => {
        let frame = null;
        const bump = () => {
            if (frame !== null) return;
            const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
            frame = raf(() => { frame = null; setTick((n) => n + 1); });
        };
        const offs = [ecoder.on('live', bump), ecoder.on('second', bump), ecoder.on('state', bump)];
        return () => offs.forEach((off) => off());
    }, [ecoder]);
    // A move's figure goes after a moment: one more render then.
    const s = ecoder.live;
    const lastAt = Math.max((s.last && s.last.at) || 0, (s.tuned && s.tuned.at) || 0);
    const [, setExpired] = useState(0);
    useEffect(() => {
        if (!lastAt) return undefined;
        const t = setTimeout(() => setExpired((n) => n + 1), FRESH_MS * 1.5 + 50);
        return () => clearTimeout(t);
    }, [lastAt]);
    return s;
}

export function EcoderDrawing({ ecoder, settings, mappings, sel, onPick, dspSchemas, hw }) {
    const s = useLive(ecoder);
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const isSel = (p) => !!sel && partId(sel) === partId(p);
    const back = !!(s.out & OUT.backlight);
    const fnOf = (key) => (mappings[key] ? mappings[key].function : null);
    const part = (p, label, extra = '') => ({
        role: 'button',
        tabIndex: 0,
        'aria-label': label,
        'aria-pressed': isSel(p),
        className: `ec-part${isSel(p) ? ' is-sel' : ''}${partPressed(p, s.word) ? ' is-down' : ''}${extra}`,
        onClick: () => onPick(p),
        onKeyDown: (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onPick(p);
            }
        },
    });

    return (
        <svg
            className={`ecoder${back ? ' is-backlit' : ''}`}
            viewBox={`0 0 ${PANEL.w} ${PANEL.h + 44}`}
            role="group"
            aria-label="E-Coder panel"
        >
            <path
                {...part({ k: 'backlight' }, `Backlight: ${back ? 'on' : 'off'}`)}
                className={`ec-body${isSel({ k: 'backlight' }) ? ' is-sel' : ''}`}
                d={`M44 6 H356 Q366 6 368 16 L394 ${PANEL.h - 14} Q396 ${PANEL.h - 2} 384 ${PANEL.h - 2} H16 Q4 ${PANEL.h - 2} 6 ${PANEL.h - 14} L32 16 Q34 6 44 6 Z`}
            />
            {['green', 'red', 'orange'].map((l) => {
                const on = lightOn({ k: 'led', l }, s.out);
                const what = LED_WHATS.find((w) => w.value === settings.leds[l].what);
                return (
                    <g key={l} {...part({ k: 'led', l }, `${LED_NAMES[l]}: ${what ? what.label : ''}, ${on ? 'lit' : 'dark'}`)}>
                        <circle cx={LED_AT[l].x} cy={LED_AT[l].y} r={9} className="ec-hit" />
                        <circle
                            cx={LED_AT[l].x}
                            cy={LED_AT[l].y}
                            r={5}
                            className="ec-led"
                            style={on ? { fill: LED_COLOUR[l], filter: `drop-shadow(0 0 4px ${LED_COLOUR[l]})` } : undefined}
                        />
                    </g>
                );
            })}
            {KNOB_AT.map((at, i) => {
                const n = i + 1;
                const two = settings.knobs[i].switches && ecoder.secondOn(i);
                const fn = fnOf(`knob${n}${two ? 'b' : ''}_up`);
                const fresh = s.last && s.last.i === i && now - s.last.at < FRESH_MS ? s.last.delta : 0;
                return (
                    <g key={i} {...part({ k: 'knob', i }, `${KNOB_NAMES[i]} knob: ${fn ? functionLabel(fn, dspSchemas, hw) : 'nothing'}${two ? ' (second function)' : ''}`)}>
                        <circle cx={at.x} cy={at.y} r={21} className="ec-knob" />
                        <g className="ec-rot" style={{ transform: `rotate(${s.knobs[i] * KNOB_DEG}deg)`, transformOrigin: `${at.x}px ${at.y}px` }}>
                            <circle cx={at.x} cy={at.y} r={13} className="ec-cap" />
                            <line x1={at.x} y1={at.y - 4} x2={at.x} y2={at.y - 12} className="ec-pointer" />
                        </g>
                        <text x={at.x} y={at.y + 33} className={`ec-small${two ? ' is-two' : ''}`}>
                            {shortLabel(fn, dspSchemas, hw) || '—'}
                        </text>
                        {fresh !== 0 && (
                            <text x={at.x + 26} y={at.y - 14} className="ec-delta">
                                {fresh > 0 ? `+${fresh}` : `−${-fresh}`}
                            </text>
                        )}
                    </g>
                );
            })}
            {Object.entries(KEY_AT).map(([ns, at]) => {
                const n = Number(ns);
                const shift = settings.shift === n;
                const tap = fnOf(`key${n}_tap`);
                const withShift = settings.shift > 0 && !shift ? fnOf(`key${n}_shift`) : null;
                const name = shift ? 'SHIFT' : (settings.labels[n - 1] || shortLabel(tap, dspSchemas, hw) || '—');
                const p = { k: 'key', n };
                const down = partPressed(p, s.word);
                const dy = down ? 2 : 0;
                const label = shift
                    ? `Key ${n}: Shift`
                    : `Key ${n}: ${tap ? functionLabel(tap, dspSchemas, hw) : 'nothing'}${withShift ? `; with Shift: ${functionLabel(withShift, dspSchemas, hw)}` : ''}`;
                return (
                    <g key={n} {...part(p, label)}>
                        <rect x={at.x - KEY_W / 2} y={at.y - KEY_W / 2 + dy} width={KEY_W} height={KEY_W} rx={4} className="ec-key" />
                        <text x={at.x} y={at.y + dy + (withShift ? -2 : 3)} className="ec-keytext">{name}</text>
                        {withShift && (
                            <text x={at.x} y={at.y + dy + 12} className="ec-keytext is-two">
                                {shortLabel(withShift, dspSchemas, hw)}
                            </text>
                        )}
                    </g>
                );
            })}
            <g {...part({ k: 'dial' }, `The VFO dial: tunes this receiver; its ring ${lightOn({ k: 'dial' }, s.out) ? 'lit' : 'dark'}`)}>
                <circle
                    cx={DIAL_AT.x}
                    cy={DIAL_AT.y}
                    r={DIAL_AT.r + 7}
                    className="ec-ring"
                    style={lightOn({ k: 'dial' }, s.out)
                        ? { stroke: LED_COLOUR.dial, filter: `drop-shadow(0 0 5px ${LED_COLOUR.dial})` }
                        : undefined}
                />
                <circle cx={DIAL_AT.x} cy={DIAL_AT.y} r={DIAL_AT.r} className="ec-dial" />
                <g className="ec-rot" style={{ transform: `rotate(${(s.dial * 360) / PULSES_PER_TURN}deg)`, transformOrigin: `${DIAL_AT.x}px ${DIAL_AT.y}px` }}>
                    <circle cx={DIAL_AT.x} cy={DIAL_AT.y - DIAL_AT.r + 10} r={4} className="ec-dimple" />
                </g>
                <circle cx={DIAL_AT.x} cy={DIAL_AT.y} r={12} className="ec-hub" />
                {s.tuned && now - s.tuned.at < FRESH_MS * 1.5 && (
                    <text x={DIAL_AT.x} y={DIAL_AT.y + 30} className="ec-delta is-mid">
                        {s.tuned.hz > 0 ? '+' : s.tuned.hz < 0 ? '−' : ''}
                        {Math.abs(s.tuned.hz) >= 1000 ? `${(Math.abs(s.tuned.hz) / 1000).toFixed(2)} kHz` : `${Math.abs(s.tuned.hz)} Hz`}
                    </text>
                )}
            </g>
            <g {...part({ k: 'foot' }, `Footswitch: ${fnOf('foot_tap') ? functionLabel(fnOf('foot_tap'), dspSchemas, hw) : 'nothing'}`)}>
                <rect x={96} y={PANEL.h + 10} width={92} height={26} rx={4} className="ec-jack" />
                <circle cx={112} cy={PANEL.h + 23} r={6} className={`ec-ind${s.word & BIT.foot ? ' is-on' : ''}`} />
                <text x={150} y={PANEL.h + 27} className="ec-small">FOOT</text>
            </g>
            <g {...part({ k: 'paddle' }, 'Paddle')}>
                <rect x={212} y={PANEL.h + 10} width={112} height={26} rx={4} className="ec-jack" />
                <circle cx={228} cy={PANEL.h + 23} r={6} className={`ec-ind${s.word & BIT.dot ? ' is-on' : ''}`} />
                <text x={248} y={PANEL.h + 27} className="ec-small">DOT</text>
                <circle cx={276} cy={PANEL.h + 23} r={6} className={`ec-ind${s.word & BIT.dash ? ' is-on' : ''}`} />
                <text x={300} y={PANEL.h + 27} className="ec-small">DASH</text>
            </g>
        </svg>
    );
}

// --- the editor -------------------------------------------------------------

function FnSelect({ label, value, onChange, groups, none = 'Nothing', hint }) {
    return (
        <Field label={label} hint={hint}>
            <select className="select" value={value || ''} onChange={(e) => onChange(e.target.value || null)}>
                <option value="">{none}</option>
                {groups.map(([name, items]) => (
                    <optgroup key={name} label={name}>
                        {items.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
                    </optgroup>
                ))}
            </select>
        </Field>
    );
}

function LedEditor({ l, settings, put, title }) {
    const c = settings.leds[l];
    const set = (patch) => put({ leds: { ...settings.leds, [l]: { ...c, ...patch } } });
    return (
        <>
            {title ? <span className="section-label">{LED_NAMES[l]}</span> : null}
            <Field label={title ? 'Shows' : `${LED_NAMES[l]} shows`}>
                <select className="select" value={c.what} onChange={(e) => set({ what: e.target.value })}>
                    {LED_WHATS.map((w) => <option key={w.value} value={w.value}>{w.label}</option>)}
                </select>
            </Field>
            <Switch checked={c.blink} onChange={(v) => set({ blink: v })} label="Blink rather than stay lit" />
        </>
    );
}

function Editor({ part, settings, mappings, put, setMap, groups, dspSchemas, hw, ecoder }) {
    const fnOf = (key) => (mappings[key] ? mappings[key].function : null);
    // A knob's turn is two rows, clockwise and anticlockwise. Choosing what
    // clockwise does puts the matching thing on anticlockwise; anticlockwise
    // can still be set apart.
    const turn = (base, name) => (
        <>
            <FnSelect
                label={`${name} — clockwise`}
                value={fnOf(`${base}_up`)}
                groups={groups}
                onChange={(fn) => setMap({ [`${base}_up`]: fn, [`${base}_down`]: otherWay(fn, dspSchemas, hw) })}
            />
            <FnSelect
                label={`${name} — anticlockwise`}
                value={fnOf(`${base}_down`)}
                groups={groups}
                onChange={(fn) => setMap({ [`${base}_down`]: fn })}
            />
        </>
    );

    switch (part.k) {
        case 'dial': {
            const d = settings.dial;
            const set = (patch) => put({ dial: { ...d, ...patch } });
            return (
                <>
                    <span className="section-label">The VFO dial</span>
                    <div className="note note--tight">Always tunes this receiver, {PULSES_PER_TURN} pulses to the turn. The tuning lock holds it.</div>
                    <Field label="Rate">
                        <select className="select" value={d.rate} onChange={(e) => set({ rate: e.target.value })}>
                            {DIAL_RATES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </select>
                    </Field>
                    {d.rate === 'hz' && (
                        <Field label="Hz a pulse" hint={`${d.hz * PULSES_PER_TURN >= 1000 ? `${((d.hz * PULSES_PER_TURN) / 1000).toFixed(1)} kHz` : `${d.hz * PULSES_PER_TURN} Hz`} a turn`}>
                            <input className="input" type="number" min={1} max={1000} value={d.hz} onChange={(e) => set({ hz: Number(e.target.value) })} />
                        </Field>
                    )}
                    {d.rate === 'step' && (
                        <Field label="Pulses a step" hint={`${Math.round(PULSES_PER_TURN / d.pulses)} steps a turn`}>
                            <input className="input" type="number" min={1} max={64} value={d.pulses} onChange={(e) => set({ pulses: Number(e.target.value) })} />
                        </Field>
                    )}
                    <Field label="Acceleration">
                        <select className="select" value={d.accel} onChange={(e) => set({ accel: e.target.value })}>
                            {DIAL_ACCELS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </select>
                    </Field>
                    <Switch checked={d.invert} onChange={(v) => set({ invert: v })} label="The other way round" />
                    <LedEditor l="dial" settings={settings} put={put} />
                </>
            );
        }
        case 'knob': {
            const i = part.i;
            const n = i + 1;
            const k = settings.knobs[i];
            const name = `${KNOB_NAMES[i]} knob`;
            const set = (patch) => put({ knobs: settings.knobs.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
            return (
                <>
                    <span className="section-label">
                        {name}
                        {k.switches && ecoder.secondOn(i) && <span className="section-label__note">on its second function</span>}
                    </span>
                    {turn(`knob${n}`, 'Turn')}
                    <Switch
                        checked={k.switches}
                        onChange={(v) => set({ switches: v })}
                        label="Its push switches it to a second function"
                        title="Push once for the second function, again for the first"
                    />
                    {k.switches ? (
                        <>
                            {turn(`knob${n}b`, 'Second function')}
                            <FnSelect label="Push — hold" value={fnOf(`knob${n}_hold`)} groups={groups} onChange={(fn) => setMap({ [`knob${n}_hold`]: fn })} />
                            <FnSelect label="Push — hold, on its second function" value={fnOf(`knob${n}b_hold`)} groups={groups} onChange={(fn) => setMap({ [`knob${n}b_hold`]: fn })} />
                        </>
                    ) : (
                        <>
                            <FnSelect label="Push — tap" value={fnOf(`knob${n}_tap`)} groups={groups} onChange={(fn) => setMap({ [`knob${n}_tap`]: fn })} />
                            <FnSelect label="Push — hold" value={fnOf(`knob${n}_hold`)} groups={groups} onChange={(fn) => setMap({ [`knob${n}_hold`]: fn })} />
                        </>
                    )}
                    <Switch checked={k.invert} onChange={(v) => set({ invert: v })} label="The other way round" />
                    <LedEditor l={KNOB_LED[i]} settings={settings} put={put} />
                </>
            );
        }
        case 'key': {
            const n = part.n;
            const shift = settings.shift === n;
            const setLabel = (v) => put({ labels: settings.labels.map((x, j) => (j === n - 1 ? v.toUpperCase().slice(0, 12) : x)) });
            return (
                <>
                    <span className="section-label">
                        {`Key ${n}`}
                        <span className="section-label__note">{`${KEY_INSERTS[n - 1]} on the maker’s insert`}</span>
                    </span>
                    <Switch
                        checked={shift}
                        onChange={(v) => put({ shift: v ? n : 0 })}
                        label="This key is Shift"
                        title="Held, every other key does its “with Shift” mapping where it has one"
                    />
                    {!shift && (
                        <>
                            <FnSelect label="Tap" value={fnOf(`key${n}_tap`)} groups={groups} onChange={(fn) => setMap({ [`key${n}_tap`]: fn })} />
                            <FnSelect
                                label="Hold"
                                hint="with one, a tap fires on release"
                                value={fnOf(`key${n}_hold`)}
                                groups={groups}
                                onChange={(fn) => setMap({ [`key${n}_hold`]: fn })}
                            />
                            {settings.shift > 0 && (
                                <FnSelect
                                    label="With Shift"
                                    none="As without"
                                    value={fnOf(`key${n}_shift`)}
                                    groups={groups}
                                    onChange={(fn) => setMap({ [`key${n}_shift`]: fn })}
                                />
                            )}
                        </>
                    )}
                    <Field label="Label" hint="what your insert says; empty shows what it does">
                        <input
                            className="input"
                            type="text"
                            maxLength={12}
                            value={settings.labels[n - 1]}
                            placeholder={shift ? 'SHIFT' : shortLabel(fnOf(`key${n}_tap`), dspSchemas, hw)}
                            onChange={(e) => setLabel(e.target.value)}
                        />
                    </Field>
                </>
            );
        }
        case 'led':
            return <LedEditor l={part.l} settings={settings} put={put} title />;
        case 'backlight':
            return (
                <>
                    <span className="section-label">Backlight</span>
                    <Field label="Lit">
                        <select className="select" value={settings.backlight} onChange={(e) => put({ backlight: e.target.value })}>
                            {BACKLIGHTS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </select>
                    </Field>
                </>
            );
        case 'foot':
            return (
                <>
                    <span className="section-label">Footswitch</span>
                    <FnSelect label="Tap" value={fnOf('foot_tap')} groups={groups} onChange={(fn) => setMap({ foot_tap: fn })} />
                    <FnSelect label="Hold" value={fnOf('foot_hold')} groups={groups} onChange={(fn) => setMap({ foot_hold: fn })} />
                </>
            );
        case 'paddle':
            return (
                <>
                    <span className="section-label">Paddle</span>
                    <div className="note note--tight">A receiver keys nothing, so each contact is a button.</div>
                    <FnSelect label="Dot" value={fnOf('dot')} groups={groups} onChange={(fn) => setMap({ dot: fn })} />
                    <FnSelect label="Dash" value={fnOf('dash')} groups={groups} onChange={(fn) => setMap({ dash: fn })} />
                </>
            );
        default:
            return null;
    }
}

export default function EcoderSetup({ conf, update, connected, groups, dspSchemas, hw }) {
    const ecoder = getEcoder();
    const settings = ecoderSettings(conf.settings);
    const mappings = conf.mappings || {};
    const [sel, setSel] = useState({ k: 'dial' });
    const [picking, setPicking] = useState(() => ecoder.picking);

    // A press on the panel picks its part while picking is on. Picking ends
    // when the panel goes, or a key would stay dead with nothing on screen to
    // say why.
    useEffect(() => {
        const off = ecoder.on('part', (p) => setSel(p));
        return () => { off(); ecoder.setPicking(false); };
    }, [ecoder]);
    useEffect(() => { ecoder.setPicking(picking && connected); }, [ecoder, picking, connected]);

    const put = (patch) => update((prev) => ({
        ...prev,
        ecoder: { ...prev.ecoder, settings: ecoderSettings({ ...ecoderSettings(prev.ecoder.settings), ...patch }) },
    }));
    // Several keys at once (a knob's two directions); null removes one.
    const setMap = (entries) => update((prev) => {
        const next = { ...prev.ecoder.mappings };
        for (const [key, fn] of Object.entries(entries)) {
            if (fn) next[key] = { function: fn, throttleMs: 0, mode: 'none' };
            else delete next[key];
        }
        return { ...prev, ecoder: { ...prev.ecoder, mappings: next } };
    });

    return (
        <>
            <div className="divider" />
            <span className="section-label">Panel</span>
            <div className="note note--tight">
                The dial always tunes. Click a part of the drawing to set what it does — or turn on picking and press it
                on the panel. Plug the E-Coder in directly or through a powered hub: on an unpowered one it stops after a
                few seconds.
            </div>
            <div className="chip-row">
                <Button
                    size="sm"
                    variant={picking ? 'primary' : 'ghost'}
                    disabled={!connected}
                    title="While on, a press on the panel picks that part here and does nothing else; the dial and knobs still turn"
                    onClick={() => setPicking((v) => !v)}
                >
                    {picking ? 'Done picking' : 'Pick by pressing'}
                </Button>
            </div>
            <div className="ecs">
                <EcoderDrawing
                    ecoder={ecoder}
                    settings={settings}
                    mappings={mappings}
                    sel={sel}
                    onPick={setSel}
                    dspSchemas={dspSchemas}
                    hw={hw}
                />
                <div className="ecs-edit">
                    <Editor
                        part={sel}
                        settings={settings}
                        mappings={mappings}
                        put={put}
                        setMap={setMap}
                        groups={groups}
                        dspSchemas={dspSchemas}
                        hw={hw}
                        ecoder={ecoder}
                    />
                </div>
            </div>
        </>
    );
}
