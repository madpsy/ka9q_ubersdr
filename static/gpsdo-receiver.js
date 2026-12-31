// Setting the Leo Bodnar GPSDO up for the receiver it feeds.
//
// Shared by the setup wizard (step 1) and the admin page's GPSDO tab. The RX888
// Mk II takes a 27 MHz reference on REF IN; a Hermes-Lite 2 locks its 76.8 MHz
// clock to 10 MHz, and a Web-888 takes 10 MHz on EXT CLK (with ext_clock on in its
// own config). The server says which receiver this instance runs, from radiod's
// config (/admin/gpsdo-health's `receiver`, gpsdo_health.go), and its health checks
// expect that one's frequency, so the dropdown starts there. The others stay on
// offer: the GPSDO may be being set up before the receiver it is for, or for
// another box.
//
// The GPSDO itself is reached through UberSDR's /gpsdo/ proxy to the
// ubersdr-leobodnar container: /gpsdo/events for live status, and
// /gpsdo/config/frequency and /gpsdo/config/output1 to set it.
(function () {
    'use strict';

    // The server's list wins; this is for a server too old to send one.
    const PRESETS = [
        { id: 'rx888', label: 'RX888 Mk II', frequency_hz: 27000000 },
        { id: 'hl2', label: 'Hermes-Lite 2', frequency_hz: 10000000 },
        { id: 'web888', label: 'Web-888', frequency_hz: 10000000 },
    ];

    const mhz = (hz) => (Number(hz) / 1e6).toFixed(6).replace(/\.?0+$/, '') + ' MHz';

    function post(path, body) {
        return fetch(path, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body || {}),
        })
            .then((r) => r.json())
            .then((j) => { if (!j.ok) throw new Error(j.error || 'unknown error'); });
    }

    // The presets on offer and the receiver detected, from a health payload.
    function readHealth(health) {
        const presets = health && Array.isArray(health.presets) && health.presets.length
            ? health.presets
            : PRESETS;
        const id = health && health.receiver && health.receiver.id;
        const detected = presets.find((p) => p.id === id) || presets[0];
        return { presets, detected };
    }

    /**
     * Wire a receiver dropdown, a Configure button and a status line to the GPSDO.
     *
     *   select   <select> to fill with the receivers
     *   button   the Configure button
     *   status   element for the live "27 MHz · output enabled" line
     *   message  element for the outcome of a button
     *   blink    optional "Blink LED" button
     *   health   the /admin/gpsdo-health payload, for the presets and the receiver
     *
     * Returns { close() }, which ends the live status stream.
     */
    function mount(opts) {
        const { select, button, status, message, blink } = opts;
        const { presets, detected } = readHealth(opts.health);
        let device = null; // the last device_status seen
        let busy = false;

        select.innerHTML = '';
        presets.forEach((p) => {
            const o = document.createElement('option');
            o.value = p.id;
            o.textContent = `${p.label} (${mhz(p.frequency_hz)})${p.id === detected.id ? ' — this receiver' : ''}`;
            select.appendChild(o);
        });
        select.value = detected.id;

        const chosen = () => presets.find((p) => p.id === select.value) || detected;

        function say(text, colour) {
            if (!message) return;
            message.textContent = text;
            message.style.color = colour || '#1565c0';
        }

        function render() {
            const p = chosen();
            button.textContent = `⚙️ Configure for ${p.label}`;
            if (!device) {
                button.style.opacity = '1';
                button.title = '';
                return;
            }
            const done = device.frequency_hz === p.frequency_hz && device.output1_enabled;
            button.style.opacity = done ? '0.5' : '1';
            button.title = done ? `Already set for the ${p.label}` : '';
        }

        function showStatus(ds) {
            device = ds || null;
            if (!ds) {
                status.textContent = '(device not available)';
                status.style.color = '#b71c1c';
            } else {
                const out = ds.output1_enabled ? '✅ output enabled' : '⚠️ output disabled';
                const right = ds.frequency_hz === detected.frequency_hz;
                status.textContent = `${mhz(ds.frequency_hz)} · ${out}`
                    + (right ? '' : ` · the ${detected.label} needs ${mhz(detected.frequency_hz)}`);
                status.style.color = right && ds.output1_enabled ? '#2e7d32' : '#b71c1c';
            }
            render();
        }

        select.onchange = render;

        button.onclick = function () {
            if (busy) return;
            const p = chosen();
            busy = true;
            button.disabled = true;
            if (blink) blink.disabled = true;
            say(`Setting ${mhz(p.frequency_hz)}…`);
            post('/gpsdo/config/frequency', { frequency_hz: p.frequency_hz, save: true })
                .catch((e) => { throw new Error('Frequency error: ' + e.message); })
                .then(() => {
                    say('Enabling output…');
                    return post('/gpsdo/config/output1', { enabled: true })
                        .catch((e) => { throw new Error('Output error: ' + e.message); });
                })
                .then(() => {
                    say(`✅ Configured for the ${p.label} — ${mhz(p.frequency_hz)}, output enabled`, '#2e7d32');
                    setTimeout(() => say(''), 5000);
                })
                .catch((e) => say(e.message, '#b71c1c'))
                .then(() => {
                    busy = false;
                    button.disabled = false;
                    if (blink) blink.disabled = false;
                });
        };

        if (blink) {
            blink.onclick = function () {
                blink.disabled = true;
                say('Blinking…');
                post('/gpsdo/config/blink', {})
                    .then(() => {
                        say('💡 LED blinking for ~3 seconds');
                        setTimeout(() => say(''), 4000);
                    })
                    .catch((e) => say('Blink error: ' + e.message, '#b71c1c'))
                    .then(() => { blink.disabled = false; });
            };
        }

        render();
        const events = new EventSource('/gpsdo/events');
        events.onmessage = function (e) {
            try { showStatus(JSON.parse(e.data).device_status); } catch (_) { /* a partial frame */ }
        };
        events.onerror = function () {
            status.textContent = '(connection lost)';
            status.style.color = '#b71c1c';
        };

        return { close() { events.close(); } };
    }

    window.GPSDOReceiver = { PRESETS, mount, readHealth, mhz };
})();
