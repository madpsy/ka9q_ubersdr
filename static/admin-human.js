// Admin -> Human Check tab: the switch for server.human_check, whether it works,
// and the statistics that the verify service keeps for this receiver.
//
// The pure helpers at the top have no DOM access and are exported for the node
// tests in static/test/. The rest relies on these globals from admin.html:
// authenticatedFetch, showAlert, currentConfig, Chart and the ban functions.

(function () {
    'use strict';

    // ── Pure helpers ────────────────────────────────────────────────────────

    const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
    const num = n => Number(n || 0).toLocaleString('en-GB');

    // What the state card says. Whenever the check cannot be done, everybody is let in.
    function describeState(st, when = t => new Date(t).toLocaleString()) {
        if (!st.enabled) return { tone: 'off', title: 'Off', text: !st.programs?.only || st.suspended ? 'Anybody can connect.'
            : 'Web browsers and approved apps can connect without a check. Other programs are refused, see below.' };
        if (st.failing_since) return { tone: 'warn', title: 'On, but the verify service is not answering',
            text: `Everybody is let in until it is back. No answer since ${when(st.failing_since)}.` };
        if (!st.last_contact) return { tone: 'warn', title: 'On, contacting the verify service…', text: '' };
        if (st.suspended) return { tone: 'warn', title: 'On, but paused by the verify service',
            text: 'Everybody is let in until it ends the pause.' };
        if (st.unregistered) return { tone: 'warn', title: 'On, but not checking anybody yet',
            text: "This receiver is not registered with UberSDR's instance collector yet, so everybody is let in. " +
                'It tries again every minute. A new receiver is usually registered within two minutes of starting.' };
        return { tone: 'good', title: 'On and working', text: 'Listeners without a bypass have to pass the check.' };
    }

    const letIn = c => c.by_pass + c.by_password + c.by_address + c.by_outage;

    // The service leaves out hours and days in which nothing happened. Its times are
    // UTC: "2026-01-31" and "2026-01-31T21".
    function buckets(stats, days, now = new Date()) {
        const hourly = days <= 7;
        const step = hourly ? 3600e3 : 86400e3;
        const have = new Map((hourly ? stats.hours : stats.days).map(b => [b.start, b]));
        const end = Math.floor(now.getTime() / step) * step;
        let t = Math.floor(now.getTime() / 86400e3) * 86400e3 - (days - 1) * 86400e3;
        if (!hourly) { // not a year of nothing for a receiver that started last week
            const first = stats.days.length ? Date.parse(stats.days[0].start) : end;
            t = Math.max(t, Math.min(first, end - 6 * step));
        }
        const out = [];
        for (; t <= end; t += step) {
            const b = have.get(new Date(t).toISOString().slice(0, hourly ? 13 : 10));
            out.push({ time: t, hourly, letIn: b ? letIn(b) : 0, asked: b ? b.asked : 0, passed: b ? b.passed : 0 });
        }
        return out;
    }

    function bucketLabel(b) {
        return b.hourly
            ? new Date(b.time).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
            : new Date(b.time).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
    }

    const passedVisitors = g => Math.max(0, g.visitors - g.never_opened - g.gave_up);

    // The names that the service gives to browsers and apps, which are no use as a
    // User-Agent ban.
    const BROWSERS = ['Firefox', 'Safari', 'Chrome', 'Edge', 'Opera', 'Samsung Internet', 'Other browser', 'Electron app', 'Android app', 'iOS app'];

    function flag(code) {
        return /^[A-Z]{2}$/.test(code) ? String.fromCodePoint(...[...code].map(c => 0x1F1A5 + c.charCodeAt(0))) + ' ' : '';
    }

    function countryName(code) {
        try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) || code; } catch { return code; }
    }

    // One table row: its name, and what the Ban button bans (null: no button).
    function describeRow(kind, g) {
        if (kind !== 'addresses' && g.key === '*') return { name: 'All others', ban: null };
        switch (kind) {
        case 'countries':
            return g.key ? { name: flag(g.key) + countryName(g.key), ban: { kind, key: g.key, name: countryName(g.key) } }
                : { name: 'Unknown', ban: null };
        case 'networks':
            return g.key && g.key !== '0' ? { name: `${g.name || 'Unnamed'} (AS${g.key})`, ban: { kind, key: g.key, name: g.name || '' } }
                : { name: 'Unknown', ban: null };
        case 'clients':
            return !g.key ? { name: 'Not given', ban: null }
                : { name: g.key, ban: BROWSERS.includes(g.key) || passedVisitors(g) ? null : { kind, key: g.key.replace('Headless Chrome', 'HeadlessChrome'), name: g.key } };
        default:
            return { name: g.ip, ban: { kind, key: g.ip, name: g.ip } };
        }
    }

    // The full names behind one app. A program that nobody passed with can be banned
    // by its exact name, but a browser's is the same for everybody who uses it.
    function versionsOf(stats, name) {
        return (stats.programs || []).filter(p => p.agent && p.name === name);
    }

    function describeProgram(p) {
        const ban = BROWSERS.includes(p.name) || passedVisitors(p) ? null : { kind: 'agents', key: p.agent, name: p.agent };
        return { name: p.agent, ban };
    }

    const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // The verify service keeps the first 400 bytes, so a longer one has no known end.
    function exactPattern(agent) {
        return '^' + escapeRegex(agent) + (new TextEncoder().encode(agent).length < 398 ? '$' : '');
    }

    // Why something that opened the check does not look like a browser, or ''. The
    // check is always on https, where every current browser sends Sec-Fetch-Site
    // ("fetch"). Old ones do not, so this is a hint and nothing to act on alone.
    function oddBrowser(agent, headers) {
        const has = String(headers || '').split(' ');
        if (!/^(Mozilla\/5\.0 |Opera\/)/.test(agent)) return 'its name is not that of a browser';
        if (/Headless/.test(agent)) return 'it runs without a screen';
        if (!has.includes('lang')) return 'it did not say which language it wants';
        const version = Number((/ (?:Chrome|Firefox)\/(\d+)/.exec(agent) || [])[1]);
        if (version >= 100 && !has.includes('fetch')) return 'it did not send what this version of the browser sends';
        return '';
    }

    // The ports that let anybody in: "KiwiSDR port", or "".
    function uncoveredPorts(st) {
        const names = [st.uncovered_kiwisdr && 'KiwiSDR', st.uncovered_websdr && 'WebSDR'].filter(Boolean);
        return names.length ? `${names.join(' and ')} port${names.length > 1 ? 's' : ''}` : '';
    }

    function addressResult(a) {
        if (a.passed) return 'Passed';
        return a.shown || a.refused ? 'Gave up' : 'Never opened it';
    }

    // Sets server.human_check values in the config page's copy, so that saving that
    // page afterwards does not undo what was switched here.
    function updateConfigCopy(config, values) {
        if (!config || typeof config !== 'object' || !Object.keys(config).length) return;
        config.server = config.server || {};
        config.server.human_check = Object.assign({}, config.server.human_check, values);
    }

    // The part of a refused name that stays the same in its next version: "mytool/"
    // of "mytool/1.2 (x)". Commas separate names in the setting.
    function nameToAllow(agent) {
        const m = /^[^/,]+\//.exec(agent);
        const name = (m ? m[0] : agent.split(',')[0]).trim();
        return name.length < 3 || /^(mozilla|opera)\//i.test(name) ? '' : name;
    }

    function addName(list, name) {
        const names = String(list || '').split(',').map(s => s.trim()).filter(Boolean);
        if (!names.some(n => n.toLowerCase() === name.toLowerCase())) names.push(name);
        return names.join(', ');
    }

    const STATS_ERRORS = {
        unregistered: 'No statistics yet: this receiver has not reported to the verify service. That starts when the check is turned on.',
        no_instance_uuid: 'No statistics yet: this receiver has no instance UUID. It is made when the start-up report is sent.',
        unavailable: 'The verify service could not be reached for the statistics. Try again in a minute.',
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { esc, describeState, buckets, describeRow, addressResult, passedVisitors, updateConfigCopy, flag,
            versionsOf, describeProgram, uncoveredPorts, exactPattern, oddBrowser, nameToAllow, addName };
        return;
    }

    // ── DOM ─────────────────────────────────────────────────────────────────

    const $ = id => document.getElementById(id);
    const RANGES = [[1, 'Today'], [7, '7 days'], [30, '30 days'], [90, '90 days'], [365, 'Year']];
    const KINDS = [['countries', 'Countries'], ['networks', 'Networks'], ['clients', 'Apps'], ['browsers', 'Browsers'], ['addresses', 'Addresses']];
    let days = 7, kind = 'countries', stats = null, status = null, chart = null, timer = null, busy = false, asked = 0;
    const open = new Set(); // apps whose full names are shown

    const STYLE = `
        #humanTab .hc-card { padding: 20px; background: #f8f9fa; border: 1px solid #dee2e6; border-left: 6px solid #9c9c9c; border-radius: 8px; margin-bottom: 25px; }
        #humanTab .hc-good { border-left-color: #0aac23; }
        #humanTab .hc-warn { border-left-color: #fbb315; }
        #humanTab .hc-head { display: flex; flex-wrap: wrap; gap: 12px 20px; align-items: center; justify-content: space-between; }
        #humanTab .hc-head > div { flex: 1 1 320px; }
        #humanTab .hc-title { font-size: 18px; font-weight: 600; color: #191919; }
        #humanTab .hc-note { font-size: 13px; color: #666; line-height: 1.5; margin-top: 6px; }
        #humanTab .hc-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 15px; font-size: 14px; color: #333; }
        #humanTab .hc-row input { width: 80px; padding: 6px 8px; border: 1px solid #ccc; border-radius: 5px; font-size: 14px; }
        #humanTab .hc-row input[type=checkbox] { flex: none; width: 18px; height: 18px; margin: 0; }
        #humanTab .hc-row input.hc-wide { flex: 1 1 260px; width: auto; }
        #humanTab .hc-small { padding: 6px 12px; font-size: 13px; width: auto; margin: 0; }
        #humanTab .hc-pick { font-family: inherit; padding: 6px 12px; font-size: 13px; border: 1px solid #ccc; border-radius: 5px; background: #fff; color: #333; cursor: pointer; }
        #humanTab .hc-pick[aria-pressed=true] { background: #667eea; border-color: #667eea; color: #fff; }
        #humanTab .hc-tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin: 18px 0; }
        #humanTab .hc-tile { padding: 14px; border: 1px solid #dee2e6; border-radius: 8px; background: #fff; }
        #humanTab .hc-tile b { display: block; font-size: 26px; color: #191919; }
        #humanTab .hc-tile span { font-size: 13px; color: #666; }
        #humanTab .hc-chart { position: relative; height: 260px; margin: 10px 0 6px; }
        #humanTab .hc-scroll { overflow-x: auto; }
        #humanTab table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 12px; }
        #humanTab th { text-align: left; color: #666; font-weight: 600; border-bottom: 2px solid #dee2e6; padding: 8px; white-space: nowrap; }
        #humanTab td { border-bottom: 1px solid #eee; padding: 8px; color: #333; }
        #humanTab .hc-ua { font-size: 12px; color: #666; line-height: 1.4; overflow-wrap: anywhere; min-width: 260px; }
        #humanTab .hc-ua b { color: #333; }
        #humanTab .hc-sub td { background: #f8f9fa; }
        #humanTab .hc-sub td:first-child { padding-left: 26px; }
        #humanTab .hc-open { font: inherit; color: #333; background: none; border: 0; padding: 0; cursor: pointer; text-align: left; }
        #humanTab .hc-odd { display: inline-block; font-size: 12px; color: #6b4a00; background: #fff1cc; border-radius: 4px; padding: 1px 6px; }
        #humanTab .hc-n { text-align: right; font-variant-numeric: tabular-nums; }
        #humanTab details { margin: 6px 0 20px; font-size: 13px; color: #666; }
        #humanTab summary { cursor: pointer; }
        #humanTab details .hc-scroll { max-height: 320px; overflow-y: auto; }`;

    function init() {
        const root = $('humanCheckRoot');
        if (!root) return;
        const style = document.createElement('style');
        style.textContent = STYLE;
        document.head.appendChild(style);
        root.innerHTML = `
            <h2 style="color: #333; margin-bottom: 10px; padding-bottom: 10px; border-bottom: 2px solid #667eea;">🧑 Human Check</h2>
            <p class="hc-note" style="margin-bottom: 18px;">Lets only people listen, and keeps out scripts and automated clients. Most people see it for a few
                seconds, some have to tick a box. Anybody with the bypass password or a bypassed IP address is not asked.
                Cloudflare turns away some VPN addresses: those listeners have to turn the VPN off, try another location, or use the bypass password.</p>
            <div id="hcState" class="hc-card" aria-live="polite">Loading…</div>
            <div id="hcApps"></div>
            <div class="hc-head"><h3 style="color: #333; margin: 0;">Statistics</h3>
                <div id="hcRanges" style="display: flex; flex: 0 1 auto; flex-wrap: wrap; gap: 6px;"></div></div>
            <div id="hcStats"></div>`;
        root.addEventListener('click', onClick);
        root.addEventListener('change', ev => {
            if (ev.target.id === 'hcOnly') save({ approved_apps_only: ev.target.checked });
        });
    }

    function pickers(list, current, name) {
        return list.map(([v, label]) => `<button type="button" class="hc-pick" data-${name}="${v}" aria-pressed="${v === current}">${label}</button>`).join('');
    }

    function renderState() {
        const card = $('hcState'), s = describeState(status), editing = document.activeElement?.id === 'hcHours';
        if (editing) return; // do not take the field away from somebody who is typing
        card.className = 'hc-card' + ({ good: ' hc-good', warn: ' hc-warn' }[s.tone] || '');
        const icon = { good: '✅', warn: '⚠️', off: '⚪' }[s.tone];
        const ports = uncoveredPorts(status);
        card.innerHTML = `
            <div class="hc-head"><div><div class="hc-title">${icon} ${esc(s.title)}</div><div class="hc-note">${esc(s.text)}</div></div>
                <button type="button" class="btn ${status.enabled ? 'btn-secondary' : ''}" style="width: auto; margin: 0;" data-switch="${!status.enabled}" ${busy ? 'disabled' : ''}>
                    ${status.enabled ? 'Turn off' : 'Turn on'}</button></div>
            <div class="hc-row"><label for="hcHours">Ask the same person again after</label>
                <input type="number" id="hcHours" min="1" max="720" value="${esc(status.pass_hours)}"> hours
                <button type="button" class="btn btn-secondary hc-small" data-hours>Save</button></div>
            <div class="hc-note">Changes apply at once, with no restart. People who are already listening are asked the next time they connect.<br>
                Checked by ${esc(status.verify_url)}, which can be changed on the Config tab (server → human_check).
                ${status.enabled && ports ? `<br>The check does not cover the ${ports}, where anybody can still connect.` : ''}</div>`;
    }

    function renderApps() {
        const p = status.programs, box = $('hcApps');
        if (!p || document.activeElement?.id === 'hcAlso') return;
        const ports = uncoveredPorts(status);
        const updated = p.since ? `last updated ${new Date(p.since).toLocaleString()}` : 'still the one this version came with';
        const refused = p.refused_apps || [];
        const details = box.querySelector('details')?.open;
        box.innerHTML = `<div class="hc-card">
            <div class="hc-row" style="margin-top: 0; flex-wrap: nowrap;"><input type="checkbox" id="hcOnly" ${p.only ? 'checked' : ''} ${busy ? 'disabled' : ''}>
                <label for="hcOnly" class="hc-title">Only web browsers and approved apps</label></div>
            <div class="hc-note">${p.only && status.suspended ? '<b>Paused by the verify service, so any program can connect until it ends the pause.</b><br>' : ''}Other programs are refused at once. This works whether the human check is on or off.
                Anybody with the bypass password or a bypassed IP address is not affected${ports ? `, and the ${ports} ${ports.endsWith('s') ? 'are' : 'is'} not covered` : ''}.<br>A program can give a false name, so this keeps out most other programs, not all.</div>
            <div class="hc-note"><b>Approved now:</b> ${esc((p.allowed || []).join(', '))}.${p.refused?.length ? ` <b>Never:</b> ${esc(p.refused.join(', '))}.` : ''}
                The list is kept by UberSDR and updates itself (${esc(updated)}).</div>
            <div class="hc-row"><label for="hcAlso">Also allow names that start with</label>
                <input type="text" id="hcAlso" class="hc-wide" maxlength="2000" value="${esc(String(p.also_allow || '').split(',').filter(Boolean).join(', '))}" placeholder="mytool/, GQRX" ${busy ? 'disabled' : ''}>
                <button type="button" class="btn btn-secondary hc-small" data-also ${busy ? 'disabled' : ''}>Save</button></div>
            ${refused.length ? `<details ${details ? 'open' : ''} style="margin: 12px 0 0;"><summary>Refused since the server started: ${num(p.refused_total)} connections</summary><div class="hc-scroll"><table>
                <tr><th>Program</th><th>Why</th><th class="hc-n">Times</th><th>Last</th><th></th></tr>
                ${refused.map(e => { const name = nameToAllow(e.agent); return `<tr><td class="hc-ua">${esc(e.agent || 'No name given')}</td><td>${esc(e.why)}</td><td class="hc-n">${num(e.count)}</td>
                    <td>${esc(new Date(e.last).toLocaleString())}</td><td>${name ? `<button type="button" class="btn btn-secondary hc-small" data-allow="${esc(name)}" title="Allow names that start with ${esc(name)}">Allow</button>` : ''}</td></tr>`; }).join('')}
                </table></div></details>` : p.only ? '<div class="hc-note">No program has been refused since the server started.</div>' : ''}</div>`;
    }

    async function loadStatus() {
        try {
            const r = await authenticatedFetch('/admin/human-check');
            if (!r) return;
            if (!r.ok) throw new Error(`the server answered ${r.status}`);
            status = await r.json();
            renderState();
            renderApps();
        } catch (e) {
            if (!status) $('hcState').textContent = 'Could not load the state: ' + e.message;
        }
    }

    async function save(values) {
        // All of them, so that they are in config.yaml and on the Config tab from now on.
        values = { enabled: status.enabled, verify_url: status.verify_url, pass_hours: status.pass_hours,
            ...(status.programs ? { approved_apps_only: status.programs.only, also_allow: status.programs.also_allow } : {}), ...values };
        const patch = {}, switched = values.enabled !== status.enabled;
        for (const [k, v] of Object.entries(values)) patch['server.human_check.' + k] = v;
        busy = true;
        renderState();
        renderApps();
        try {
            const r = await authenticatedFetch('/admin/config', {
                method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
            });
            if (!r) return;
            if (!r.ok) throw new Error(await r.text());
            if (typeof currentConfig !== 'undefined') updateConfigCopy(currentConfig, values);
            showAlert(switched ? `Human check turned ${values.enabled ? 'on' : 'off'}.` : 'Saved.', 'success');
        } catch (e) {
            showAlert('Could not save: ' + esc(e.message), 'error');
        } finally {
            busy = false;
        }
        await loadStatus();
    }

    function onClick(ev) {
        const b = ev.target.closest('button');
        if (!b) return;
        const d = b.dataset;
        if (d.switch) {
            const on = d.switch === 'true';
            if (on && !confirm('Turn on the human check?\n\nWeb browsers and up-to-date UberSDR apps can do it. Other apps cannot connect unless they support the check or use the bypass password.')) return;
            save({ enabled: on });
        } else if ('hours' in d) {
            const h = Number($('hcHours').value);
            if (!Number.isInteger(h) || h < 1 || h > 720) { showAlert('Enter a whole number of hours from 1 to 720.', 'error'); return; }
            save({ pass_hours: h });
        } else if ('also' in d) {
            save({ also_allow: $('hcAlso').value });
        } else if (d.allow) {
            save({ also_allow: addName(status.programs.also_allow, d.allow) });
        } else if (d.range) {
            days = Number(d.range);
            loadStats();
        } else if (d.kind) {
            kind = d.kind;
            renderTable();
        } else if (d.open !== undefined) {
            if (!open.delete(d.open)) open.add(d.open);
            renderTable();
            [...$('hcTable').querySelectorAll('.hc-open')].find(x => x.dataset.open === d.open)?.focus();
        } else if (d.ban) {
            ban(d.ban, d.key, d.name);
        }
    }

    function ban(what, key, name) {
        if (what === 'countries') banCountry(key, name);
        else if (what === 'networks') banASNFromModal(Number(key), name);
        else if (what === 'addresses') quickBanIP(key);
        else {
            switchTab('banned');
            $('newBanUAPattern').value = what === 'agents' ? exactPattern(key) : escapeRegex(key);
            $('newBanUAReason').value = '';
            $('bannedUserAgentsSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
            $('newBanUAPattern').focus();
        }
    }

    async function loadStats() {
        const mine = ++asked;
        $('hcRanges').innerHTML = pickers(RANGES, days, 'range');
        if (!stats) $('hcStats').innerHTML = '<p class="hc-note">Loading…</p>';
        let problem = '';
        let got = null;
        try {
            const r = await authenticatedFetch('/admin/human-check/stats?days=' + days);
            if (!r) return;
            const body = await r.json();
            if (r.ok) got = body;
            else problem = STATS_ERRORS[body.error] || STATS_ERRORS.unavailable;
        } catch {
            problem = STATS_ERRORS.unavailable;
        }
        if (mine !== asked) return; // another range was picked meanwhile
        stats = got;
        if (chart) { chart.destroy(); chart = null; }
        if (problem) $('hcStats').innerHTML = `<p class="hc-note">${esc(problem)}</p>`;
        else renderStats();
    }

    function renderStats() {
        const v = stats.visitors, t = stats.total, b = buckets(stats, days);
        const tile = (n, label) => `<div class="hc-tile"><b>${num(n)}</b><span>${label}</span></div>`;
        $('hcStats').innerHTML = `
            <div class="hc-tiles">
                ${tile(v.visitors, 'Visitors asked')}${tile(passedVisitors(v), 'Passed')}
                ${tile(v.gave_up, 'Gave up: opened it but did not pass, perhaps people')}
                ${tile(v.never_opened, 'Never opened it: most likely scripts')}</div>
            <p class="hc-note">A visitor is one IP address on one day. Let in without a check in the same time:
                ${num(t.by_pass)} connections by people who had passed already, ${num(t.by_password)} with the bypass password,
                ${num(t.by_address)} from bypassed addresses and ${num(t.by_outage)} because the check was not available.</p>
            <h4 style="color: #333; margin: 22px 0 0;">Connection attempts per ${b[0].hourly ? 'hour' : 'day (UTC)'}</h4>
            <div class="hc-chart"><canvas id="hcChart" role="img" aria-label="Connection attempts let in and asked to do the check; the figures are in the table below"></canvas></div>
            <details><summary>Show the figures</summary><div class="hc-scroll"><table>
                <tr><th>Time</th><th class="hc-n">Let in</th><th class="hc-n">Asked to do the check</th><th class="hc-n">Checks passed</th></tr>
                ${b.filter(x => x.letIn || x.asked || x.passed).reverse().map(x => `<tr><td>${bucketLabel(x)}</td><td class="hc-n">${num(x.letIn)}</td>
                    <td class="hc-n">${num(x.asked)}</td><td class="hc-n">${num(x.passed)}</td></tr>`).join('') || '<tr><td colspan="4">Nothing yet</td></tr>'}
            </table></div></details>
            <h4 style="color: #333; margin: 0 0 10px;">Who was asked</h4>
            <div id="hcKinds" style="display: flex; flex-wrap: wrap; gap: 6px;"></div>
            <div id="hcTable" class="hc-scroll"></div>`;
        renderChart(b);
        renderTable();
    }

    function renderChart(b) {
        const bar = (label, color, key) => ({ label, data: b.map(x => x[key]), backgroundColor: color, maxBarThickness: 24,
            borderRadius: 4, borderSkipped: 'start', borderColor: '#fff', borderWidth: b.length > 60 ? 0 : { top: 2 } });
        chart = new Chart($('hcChart').getContext('2d'), {
            type: 'bar',
            data: { labels: b.map(bucketLabel), datasets: [bar('Let in', '#257de0', 'letIn'), bar('Asked to do the check', '#f47230', 'asked')] },
            options: {
                responsive: true, maintainAspectRatio: false, animation: false,
                interaction: { mode: 'index', intersect: false },
                scales: {
                    x: { stacked: true, grid: { display: false }, border: { color: '#c2c2c2' }, ticks: { color: '#666', maxTicksLimit: 8, maxRotation: 0, autoSkip: true } },
                    y: { stacked: true, beginAtZero: true, border: { display: false }, grid: { color: '#e7e7e7' }, ticks: { color: '#666', precision: 0 } },
                },
                plugins: { legend: { position: 'top', align: 'start', labels: { color: '#666', boxWidth: 12, boxHeight: 12 } } },
            },
        });
    }

    function renderTable() {
        // A verify service that does not keep full names yet sends no list of browsers.
        $('hcKinds').innerHTML = pickers(KINDS.filter(([k]) => k !== 'browsers' || stats.browsers), kind, 'kind');
        const rows = stats[kind] || [];
        const banButton = b => b ? `<button type="button" class="btn btn-danger hc-small" data-ban="${b.kind}" data-key="${esc(b.key)}" data-name="${esc(b.name)}">Ban…</button>` : '';
        const oddMark = b => { const why = oddBrowser(b.agent, b.headers); return why ? ` <span class="hc-odd" title="${esc(why)}">may not be a browser</span>` : ''; };
        const month = days > 30 ? ' Full names are kept for 30 days, so these are of the last 30 days only.' : '';
        const figures = g => `<td class="hc-n">${num(g.visitors)}</td><td class="hc-n">${num(passedVisitors(g))}</td><td class="hc-n">${num(g.gave_up)}</td>
            <td class="hc-n">${num(g.never_opened)}</td><td class="hc-n">${num(g.asked)}</td>`;
        if (!rows.length) {
            $('hcTable').innerHTML = `<p class="hc-note">${{ addresses: 'No addresses in the last 7 days.', browsers: 'Nobody opened the check in this time.' }[kind] || 'Nobody was asked in this time.'}</p>`;
        } else if (kind === 'addresses') {
            const ids = (list, label, mark) => (list || []).map(b => `<div class="hc-ua"><b>${label}</b> ${esc(b.agent || 'no name given')}${mark ? oddMark(b) : ''}</div>`).join('');
            $('hcTable').innerHTML = `<p class="hc-note">The 50 that were asked most, in at most the last 7 days. IPv6 addresses are shown as their /64 network.
                Where an address has several apps or browsers, it is not known which belongs to which.</p><table>
                <tr><th>Address</th><th>Country</th><th>Network</th><th>App, and the browser that opened the check</th><th class="hc-n">Attempts</th><th>Result</th><th></th></tr>
                ${rows.map(a => `<tr><td style="font-family: monospace;">${esc(a.ip)}</td><td>${a.country ? flag(a.country) + esc(countryName(a.country)) : 'Unknown'}</td>
                    <td>${esc(a.network || 'Unknown')}</td><td>${ids(a.programs, 'App:') || esc(a.client || 'Not given')}${ids(a.browsers, 'Check:', true)}</td>
                    <td class="hc-n">${num(a.asked)}</td><td>${addressResult(a)}</td><td>${banButton(describeRow(kind, a).ban)}</td></tr>`).join('')}</table>`;
        } else if (kind === 'browsers') {
            $('hcTable').innerHTML = `<p class="hc-note">What the check was opened in. For an app that hands it over, that is the person's own browser.${month}
                “May not be a browser” is only a hint: old browsers can look like that too.</p><table>
                <tr><th>Browser</th><th class="hc-n">Visitors</th><th class="hc-n">Passed</th><th class="hc-n">Did not pass</th><th class="hc-n">Times refused</th></tr>
                ${rows.map(b => `<tr><td><b>${esc(b.name || 'Not given')}</b>${oddMark(b)}<div class="hc-ua">${esc(b.agent)}</div></td><td class="hc-n">${num(b.visitors)}</td>
                    <td class="hc-n">${num(b.passed_visitors)}</td><td class="hc-n">${num(b.visitors - b.passed_visitors)}</td><td class="hc-n">${num(b.refused)}</td></tr>`).join('')}</table>`;
        } else {
            const versions = g => kind === 'clients' ? versionsOf(stats, g.key) : [];
            $('hcTable').innerHTML = `${kind === 'clients' && stats.programs?.length ? `<p class="hc-note">Select an app to see the full names it gave.${month}</p>` : ''}
                <table><tr><th>${{ countries: 'Country', networks: 'Network', clients: 'App' }[kind]}</th><th class="hc-n">Visitors asked</th>
                <th class="hc-n">Passed</th><th class="hc-n">Gave up</th><th class="hc-n">Never opened it</th><th class="hc-n">Attempts</th><th></th></tr>
                ${rows.map(g => {
                    const d = describeRow(kind, g), full = versions(g), shown = open.has(g.key);
                    const name = full.length ? `<button type="button" class="hc-open" data-open="${esc(g.key)}" aria-expanded="${shown}">${shown ? '▾' : '▸'} ${esc(d.name)}</button>` : esc(d.name);
                    return `<tr><td>${name}</td>${figures(g)}<td>${banButton(d.ban)}</td></tr>` + (shown ? full.map(p => {
                        const x = describeProgram(p);
                        return `<tr class="hc-sub"><td class="hc-ua">${esc(x.name)}</td>${figures(p)}<td>${banButton(x.ban)}</td></tr>`;
                    }).join('') : '');
                }).join('')}</table>`;
        }
    }

    function load() {
        loadStatus();
        loadStats();
        clearInterval(timer);
        timer = setInterval(() => { // the state only; the statistics change slowly
            if (!$('humanTab').classList.contains('active')) { clearInterval(timer); timer = null; }
            else if (!busy && !document.hidden) loadStatus();
        }, 10000);
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();

    window.loadHumanCheck = load;
})();
