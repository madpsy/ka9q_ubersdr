// CW Spots Graph Popup JavaScript
// Receives spot data from parent window via postMessage

// Register the datalabels plugin with Chart.js
Chart.register(ChartDataLabels);

// Hit-testing that counts a spot's callsign label as the spot. Chart.js only
// knows its own elements, so with 'point' a hover or click landed only on the
// 4 px dot, never on the label beside it that you are actually reading. This
// is the chart's interaction mode, so the tooltip, hover-to-tune, the click
// and the pointer cursor all treat the label and the dot alike.
//
// The dot wins when both are under the pointer. Labels are tried in the order
// datalabels hit-tests them (its own lookup: last drawn, so topmost, first),
// and only labels it actually drew — not ones hidden by "Show Callsigns" or
// dropped for overlapping. That reaches into the plugin's label registry
// ($datalabels._labels, $layout, $context), which is private, so it is
// guarded: the vendored copy is pinned (chartjs-plugin-datalabels 2.2.0), and
// if a later one lays this out differently the labels simply stop being
// hoverable, as before, rather than anything breaking.
function cwGraphLabelAt(chart, e) {
    const registry = chart.$datalabels;
    const labels = registry && Array.isArray(registry._labels) ? registry._labels : [];
    if (!labels.length) return null;
    const pos = Chart.helpers.getRelativePosition(e, chart);
    for (let i = labels.length - 1; i >= 0; i--) {
        const label = labels[i];
        const layout = label && label.$layout;
        const ctx = label && label.$context;
        if (!layout || !layout._visible || !layout._box || !ctx) continue;
        if (!layout._box.contains(pos)) continue;
        const meta = chart.getDatasetMeta(ctx.datasetIndex);
        const element = meta && meta.data[ctx.dataIndex];
        if (element) return { element, datasetIndex: ctx.datasetIndex, index: ctx.dataIndex };
    }
    return null;
}

// A runner in the Runners column under the pointer, as the chart element of
// the spot it shows (see cwGraphRunners below). Runners are built from the
// same filtered spots as the chart, so that spot is always one of its points.
function cwGraphRunnerAt(chart, e) {
    const boxes = chart.$cwRunnerBoxes;
    if (!boxes || !boxes.length) return null;
    const pos = Chart.helpers.getRelativePosition(e, chart);
    const box = boxes.find(b => pos.x >= b.x && pos.x <= b.x + b.w && pos.y >= b.y && pos.y <= b.y + b.h);
    if (!box) return null;
    const datasets = chart.data.datasets;
    for (let di = 0; di < datasets.length; di++) {
        const index = datasets[di].data.findIndex(p => p.spot === box.spot);
        if (index < 0) continue;
        const element = chart.getDatasetMeta(di).data[index];
        if (element) return { element, datasetIndex: di, index };
    }
    return null;
}

function cwGraphHitAt(chart, e) {
    return cwGraphLabelAt(chart, e) || cwGraphRunnerAt(chart, e);
}

Chart.Interaction.modes.cwSpotOrLabel = function (chart, e, options, useFinalPosition) {
    const hits = Chart.Interaction.modes.point(chart, e, { intersect: true }, useFinalPosition);
    if (hits.length) return hits;
    const hit = cwGraphHitAt(chart, e);
    return hit ? [hit] : [];
};

// The newest spots sit at the right edge, so their labels are drawn in the
// padding beyond the plot (scales.x afterFit), and the Runners column is beyond
// that. Outside the plot Chart.js does not hit-test at all — it keeps whatever
// was hovered and calls neither onHover nor onClick — so both stayed dead. A
// label or runner under the pointer counts as inside: Chart.js reads
// `inChartArea` back after beforeEvent, for its own hover handling and for the
// tooltip.
const cwGraphLabelArea = {
    id: 'cwGraphLabelArea',
    beforeEvent(chart, args) {
        if (!args.inChartArea && cwGraphHitAt(chart, args.event)) args.inChartArea = true;
    },
};

// ── Runners column ──────────────────────────────────────────────────────────
//
// In a CW contest a runner holds a frequency and calls CQ; callers answer him
// there. The column down the right names who is running on each frequency now:
// the latest CQ callsign spotted there, at that frequency's height on the
// frequency axis. Built in CWSpotsGraph.getRunners; drawn here, after the
// chart, in the room layout.padding.right reserves for it.
//
// Where runners are closer together than a line of text, the names are pushed
// apart and a leader joins each back to its true frequency, so the column
// stays readable without losing the alignment. If more runners are on screen
// than lines fit, the most recently spotted are kept.
const CW_RUNNER_COL_W = 124;     // the column, including its leaders
const CW_RUNNER_ROW_H = 13;      // one name
const CW_RUNNER_LEADER = 12;     // from the frequency to the name
const CW_RUNNER_TUNED_HZ = 10;   // the same window as the tuned label colour
const CW_RUNNER_HEAD_H = 20;     // room above the plot for the column's heading
// Room between the plot and the column for the newest spots' own labels, which
// sit just right of the plot. Chart.js takes the larger of the layout padding
// and the x axis's afterFit padding, not their sum, so this is part of the
// padding the column reserves.
const CW_RUNNER_LABEL_ROOM = 84;

function cwRunnerPadding(on) {
    return { right: on ? CW_RUNNER_COL_W + CW_RUNNER_LABEL_ROOM : 0, top: on ? CW_RUNNER_HEAD_H : 0 };
}

// The column, drawn on any canvas: the Chart.js view's (cwGraphRunners below)
// and the waterfall view's (graph-waterfall.js). `yOf` turns a frequency in Hz
// into a y on that canvas; `area` is the plot's top and bottom; `x0` is where
// the column starts. Returns the boxes it drew, for hit-testing — the leader is
// part of each, since it points at the frequency.
function cwGraphDrawRunners(ctx, { list, yOf, area, x0, headY, activeSpot, tuned, font, maxRight }) {
    const boxes = [];
    if (!list || !list.length) return boxes;

    const top = area.top + CW_RUNNER_ROW_H / 2;
    const bottom = area.bottom - CW_RUNNER_ROW_H / 2;
    const capacity = Math.max(0, Math.floor((bottom - top) / CW_RUNNER_ROW_H) + 1);
    // Newest first, so a cut keeps who has been heard most recently.
    const rows = list.slice(0, capacity)
        .map(spot => ({ spot, target: yOf(spot.frequency) }))
        .filter(r => Number.isFinite(r.target) && r.target >= area.top - 1 && r.target <= area.bottom + 1)
        .sort((a, b) => a.target - b.target);

    ctx.save();
    ctx.font = font;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#888';
    ctx.fillText('Runners', x0, headY);
    if (!rows.length) {
        ctx.restore();
        return boxes;
    }

    // Each name as near its frequency as the ones above allow, then the
    // stack pulled back up where it ran off the bottom.
    let prev = -Infinity;
    for (const r of rows) {
        r.y = Math.max(r.target, top, prev + CW_RUNNER_ROW_H);
        prev = r.y;
    }
    let next = Infinity;
    for (let i = rows.length - 1; i >= 0; i--) {
        rows[i].y = Math.min(rows[i].y, bottom, next - CW_RUNNER_ROW_H);
        next = rows[i].y;
    }

    const textX = x0 + CW_RUNNER_LEADER + 4;
    for (const r of rows) {
        // The call, and the speed he is sending at: "M1NG (22)".
        const wpm = Number(r.spot.wpm) > 0 ? ` (${Math.round(Number(r.spot.wpm))})` : '';
        // A call too long for the column (VP2E/K1ABCD) is shortened, not the
        // speed: the column cannot grow, and the canvas ends at maxRight.
        const flag = cwGraphIso2ToFlag(r.spot.country_code);
        let call = r.spot.dx_call || '?';
        let text = flag + call + wpm;
        const room = (maxRight || Infinity) - textX - 4;
        while (call.length > 3 && ctx.measureText(text).width > room) {
            call = call.slice(0, -1);
            text = flag + call + '…' + wpm;
        }
        const w = ctx.measureText(text).width;
        // The leader: a tick at the frequency, then to the name.
        ctx.strokeStyle = '#777';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x0, r.target);
        ctx.lineTo(x0 + 4, r.target);
        ctx.lineTo(x0 + CW_RUNNER_LEADER, r.y);
        ctx.stroke();
        const bx = textX - 3, by = r.y - CW_RUNNER_ROW_H / 2 + 0.5, bw = w + 6, bh = CW_RUNNER_ROW_H - 1;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
        ctx.fillRect(bx, by, bw, bh);
        if (r.spot === activeSpot) {
            ctx.strokeStyle = '#fff';
            ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
        }
        const isTuned = tuned != null && Math.abs(r.spot.frequency - tuned) <= CW_RUNNER_TUNED_HZ;
        ctx.fillStyle = isTuned ? '#00e676' : '#ffffff';
        ctx.fillText(text, textX, r.y);
        boxes.push({ x: x0, y: by, w: bx + bw - x0, h: bh, spot: r.spot });
    }
    ctx.restore();
    return boxes;
}

const cwGraphRunners = {
    id: 'cwGraphRunners',
    afterDraw(chart) {
        const state = chart.$cwRunners;
        chart.$cwRunnerBoxes = [];
        if (!state || !state.list) return;
        const yScale = chart.scales.y;
        const area = chart.chartArea;
        if (!yScale || !area) return;
        const active = chart.getActiveElements().map(a => {
            const p = chart.data.datasets[a.datasetIndex] && chart.data.datasets[a.datasetIndex].data[a.index];
            return p && p.spot;
        })[0];
        chart.$cwRunnerBoxes = cwGraphDrawRunners(chart.ctx, {
            list: state.list,
            yOf: hz => yScale.getPixelForValue(hz / 1e6),
            area,
            x0: chart.width - CW_RUNNER_COL_W + 4,
            maxRight: chart.width,
            headY: CW_RUNNER_HEAD_H / 2,
            activeSpot: active,
            tuned: state.currentFrequency,
            font: Chart.helpers.toFont({ size: 10, family: Chart.defaults.font.family }).string,
        });
    },
};

// Escape before interpolating into marker tooltips/popups. The chart's tooltips
// are canvas-drawn by Chart.js so its strings need no escaping, but the map
// builds real HTML from the same spot fields plus operator-set receiver details.
function cwGraphEsc(value) {
    if (value == null) return '';
    return String(value).replace(/[&<>"']/g, c => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
}

// How long a freshly added marker keeps pulsing, and how recent a spot must be
// to earn that pulse. The second guard matters because markers are also added in
// bulk — first switch to the map, or a band/SNR filter that widens — and a whole
// screen of pulsing dots would say nothing about what just arrived.
const CW_MAP_FLASH_MS = 6000;
const CW_MAP_FLASH_MAX_AGE_MS = 30000;

function cwGraphIso2ToFlag(code) {
    if (!code || code.length !== 2) return '';
    const c = code.toUpperCase();
    return String.fromCodePoint(
        0x1F1E6 - 0x41 + c.charCodeAt(0),
        0x1F1E6 - 0x41 + c.charCodeAt(1)
    ) + ' ';
}

// What a skimmer spot is. The CW stream also carries the skimmer's RTTY and
// JTTY spots; this page is CW only. The server sends `mode`; an older one
// still names the mode in the comment ("CQ RTTY"), and no word there is CW.
// The same rules as v2's lib/spots.js (cwSpotMode, cwSpotClass).
function cwGraphIsCW(spot) {
    const mode = String((spot && spot.mode) || '').trim().toUpperCase();
    if (mode) return mode === 'CW';
    const words = String((spot && spot.comment) || '').toUpperCase().split(/\s+/);
    return !words.includes('RTTY') && !words.includes('JTTY');
}

// A spot's SNR colour: the dots, the tooltip border, the map markers.
function cwGraphSnrColour(snr) {
    if (snr > 26) return '#28a745';
    if (snr >= 13) return '#ffc107';
    if (snr >= 6) return '#ff8c00';
    return '#dc3545';
}

// What a spot's tooltip says, in both views.
function cwGraphTooltipTitle(spot) {
    return cwGraphIso2ToFlag(spot.country_code) + (spot.dx_call || 'Unknown');
}

function cwGraphTooltipLines(spot) {
    const lines = [];
    lines.push(`Freq: ${(spot.frequency / 1e6).toFixed(4)} MHz`);
    lines.push(`Band: ${spot.band || 'Unknown'}`);
    lines.push(`SNR: ${spot.snr} dB`);
    lines.push(`WPM: ${spot.wpm || 'N/A'}`);
    if (spot.country) lines.push(`Country: ${spot.country}`);
    if (spot.distance_km) lines.push(`Distance: ${Math.round(spot.distance_km)} km`);
    return lines;
}

// 'CQ', 'DE', or '' for anything else (heard in a QSO, beacon, NCDXF).
function cwGraphSpotClass(spot) {
    const first = String((spot && spot.comment) || '').trim().split(/\s+/)[0].toUpperCase();
    return first === 'CQ' || first === 'DE' ? first : '';
}

// The Calls filter: 'cq' (the default) shows stations calling CQ, 'cq_de'
// adds stations signing DE. Heard spots are never shown.
function cwGraphCallsAccept(calls, spot) {
    const cls = cwGraphSpotClass(spot);
    return cls === 'CQ' || (calls === 'cq_de' && cls === 'DE');
}

class CWSpotsGraph {
    constructor() {
        this.spots = [];
        this.chart = null;
        this.ageFilter = 10; // minutes
        this.bandFilter = 'all'; // band filter
        this.snrFilter = -999; // no filter
        this.callsFilter = 'cq'; // 'cq' or 'cq_de'
        this.lastSpotTime = null;
        this.showLabels = true; // Show callsign labels by default
        this.showRunners = true; // The Runners column, on by default
        // The waterfall view (graph-waterfall.js): off by default, and only
        // offered when one band is selected and the receiver has a spectrum
        // for it. wfBands is that list, from /api/noisefloor/config.
        this.waterfallOn = false;
        this.waterfallView = null;
        this.wfBands = null;
        this.wfReason = '';
        this.hoverTune = true; // Tune when hovering over spots
        this.autoTune = false; // Auto-tune to new spots
        this.autoLookup = false; // Update lookup popup on click and frequency change
        this.sessionUuid = ''; // UUID received from parent for lookup popup authentication
        this.lookupScope = ''; // The receiver tab whose lookups the popup follows (v2)
        this._lookupWindow = null; // Reference to the lookup popup opened from this window
        this._lastAutoLookupCallsign = null; // Track last auto-looked-up callsign to avoid repeated lookups
        this.parentCheckInterval = null;
        this.activeTooltip = null; // Track active tooltip from label hover
        this.currentFrequency = null; // Tuned frequency relayed from parent (Hz)
        this._lastHoverFrequency = null; // Debounce hover-tune: only send when spot changes

        // Map view state. The Chart/Map switcher only appears when the server
        // reports that CW spots carry real QRZ positions; until then the map is
        // never built and 'chart' is the only view.
        this.view = 'chart'; // 'chart' | 'map' — chart is always the default
        this.mapEnabled = false; // Set from /api/description
        this.map = null; // Leaflet map, lazily created on first switch to map view
        this.mapMarkers = new Map(); // dx_call -> { marker, stamp }, diffed against the filtered set
        this.mapPrimed = false; // False until the first updateMap has drawn the backlog
        this.description = null; // Cached /api/description payload (gating + receiver marker)
        this.rxMarker = null; // This instance's own location marker

        // CW decoder state
        this.morseRunning = false;
        this.morseTextBuffer = '';
        this.morseCollapsed = true; // Start collapsed; expands on Start or toggle
        this.morseMinQuality = 'all'; // Minimum quality filter: all | low | medium | high

        this.init();
    }

    init() {
        console.log('CW Spots Graph: Initializing...');

        // Setup message listener from parent window
        window.addEventListener('message', (event) => {
            this.handleMessage(event);
        });

        // Setup UI event handlers
        this.setupEventHandlers();
        this.setupDecoderHandlers();

        // Ask the server whether CW spots are enriched with QRZ positions.
        // Only then is a map worth offering (see checkMapAvailability).
        this.checkMapAvailability();

        // Apply initial collapsed state to decoder body
        this._morseApplyCollapsedState();

        // Sync checkbox states (Firefox remembers form state across refreshes)
        this.syncCheckboxStates();

        // Initialize chart
        this.initChart();

        // The waterfall view, and which bands it can show
        this.waterfallView = new CwWaterfallView(this, document.getElementById('waterfallCanvas'));
        this.updateWaterfallAvailability();
        cwWfLoadBands().then(({ bands, reason }) => {
            this.wfBands = bands;
            this.wfReason = reason;
            this.updateViews();
        });

        // Request initial data from parent
        this.requestInitialData();

        // Update status
        this.updateStatus('connected');

        // Start monitoring parent window
        this.startParentMonitoring();

        console.log('CW Spots Graph: Ready');
    }

    startParentMonitoring() {
        // Check if parent window is still open every 2 seconds
        this.parentCheckInterval = setInterval(() => {
            if (!window.opener || window.opener.closed) {
                this.showDisconnectedOverlay();
                clearInterval(this.parentCheckInterval);
            }
        }, 2000);
    }

    showDisconnectedOverlay() {
        const overlay = document.getElementById('disconnected-overlay');
        if (overlay) {
            overlay.style.display = 'flex';
        }
        this.updateStatus('disconnected');
        // Stop the morse decoder if it was running — parent is gone
        if (this.morseRunning) {
            this.morseRunning = false;
            this._morseSetStatus('Connection lost — decoder stopped', 'error');
            this._morseUpdateButton();
        }
    }

    hideDisconnectedOverlay() {
        const overlay = document.getElementById('disconnected-overlay');
        if (overlay) {
            overlay.style.display = 'none';
        }
    }
    
    handleMessage(event) {
        const { type, data } = event.data;
        
        switch (type) {
            case 'cw_spot':
                this.addSpot(data);
                this.hideDisconnectedOverlay(); // Hide overlay if extension reconnects
                break;
            case 'cw_spots_initial':
                if (event.data.currentFrequency != null) {
                    this.currentFrequency = event.data.currentFrequency;
                }
                // Store UUID for lookup popup authentication
                if (event.data.uuid != null) {
                    this.sessionUuid = event.data.uuid;
                }
                // The lookup page follows the receiver tab's lookups on a
                // channel scoped to that tab; it learns which tab from its URL.
                if (event.data.lookupScope != null) {
                    this.lookupScope = event.data.lookupScope;
                }
                // Enable/disable the Lookup checkbox based on server capability
                if (event.data.lookupServiceAvailable != null) {
                    const lookupCheckbox = document.getElementById('lookup-checkbox');
                    if (lookupCheckbox) {
                        lookupCheckbox.disabled = !event.data.lookupServiceAvailable;
                        if (!event.data.lookupServiceAvailable) {
                            lookupCheckbox.checked = false;
                            this.autoLookup = false;
                        }
                    }
                }
                this.loadInitialSpots(data, event.data.bandFilter);
                this.hideDisconnectedOverlay(); // Hide overlay if extension reconnects
                break;
            case 'band_filter_sync':
                // Explicit band filter sync from parent
                this.bandFilter = data;
                const syncBandSelect = document.getElementById('graph-band-filter');
                if (syncBandSelect) syncBandSelect.value = data;
                this.updateViews();
                this.updateUI();
                break;
            case 'frequency_changed':
                this.currentFrequency = event.data.frequency;
                this.updateViews();
                // Auto-lookup: if enabled, find matching spot and look it up — but only when
                // the matched callsign changes (debounce repeated lookups on same spot)
                if (this.autoLookup && this.currentFrequency != null) {
                    const filtered = this.getFilteredSpots();
                    const match = filtered.find(s => Math.abs(s.frequency - this.currentFrequency) <= 10);
                    const matchCallsign = match ? match.dx_call : null;
                    if (matchCallsign !== this._lastAutoLookupCallsign) {
                        this._lastAutoLookupCallsign = matchCallsign;
                        if (match && window.opener && !window.opener.closed) {
                            window.opener.postMessage({ type: 'tune_to_spot_click', spot: match }, '*');
                        }
                    }
                }
                break;
            case 'cw_spots_clear':
                this.clearSpots();
                break;
            case 'extension_disabled':
                this.showDisconnectedOverlay();
                break;
            case 'extension_enabled':
                this.hideDisconnectedOverlay();
                this.updateStatus('connected');
                break;
            case 'band_filter_changed':
                // Parent window changed the band filter - sync our dropdown
                this.bandFilter = data;
                const bandSelect = document.getElementById('graph-band-filter');
                if (bandSelect) bandSelect.value = data;
                this.updateViews();
                this.updateUI();
                break;
            case 'morse_attached':
                // Backend confirmed the morse decoder is running
                this._morseSetStatus('Running — listening for CW…', 'ok');
                break;
            case 'morse_frame':
                // Binary frame from the cw-decoder subprocess (relayed by parent)
                if (event.data.data instanceof ArrayBuffer) {
                    this._morseHandleBinary(event.data.data);
                }
                break;
            case 'morse_error':
                // Decoder error (WebSocket issue, subprocess crash, etc.)
                this._morseHandleError(event.data.msg || 'Unknown error');
                break;
            default:
                // Ignore unknown message types
                break;
        }
    }
    
    requestInitialData() {
        // Ask parent window for current spots
        if (window.opener) {
            window.opener.postMessage({ type: 'request_initial_spots' }, '*');
        }
    }
    
    loadInitialSpots(spots, bandFilter) {
        console.log('CW Spots Graph: Loading', spots.length, 'initial spots');
        this.spots = spots.filter(cwGraphIsCW).map(spot => ({
            ...spot,
            timestamp: new Date(spot.time)
        }));
        // Sync band filter from parent if provided
        if (bandFilter !== undefined) {
            this.bandFilter = bandFilter;
            const bandSelect = document.getElementById('graph-band-filter');
            if (bandSelect) bandSelect.value = bandFilter;
        }
        this.updateViews();
        this.updateUI();
        this.updateLatestSpotForBand();
    }
    
    addSpot(spot) {
        // CW only: the stream's RTTY and JTTY spots are not kept at all
        if (!cwGraphIsCW(spot)) return;

        // Add timestamp
        spot.timestamp = new Date(spot.time);
        
        // Add to spots array
        this.spots.unshift(spot);
        
        // Limit array size
        if (this.spots.length > 5000) {
            this.spots = this.spots.slice(0, 5000);
        }

        // Only update latest spot display and auto-tune if spot passes current filters
        const passesFilter = (!this.bandFilter || this.bandFilter === 'all' || spot.band === this.bandFilter)
            && (this.snrFilter <= -999 || spot.snr >= this.snrFilter)
            && cwGraphCallsAccept(this.callsFilter, spot);

        if (passesFilter) {
            // Update last spot time
            this.lastSpotTime = spot.timestamp;

            // Update latest spot display
            this.updateLatestSpot(spot);

            // Auto-tune if enabled
            if (this.autoTune) {
                this.tuneToSpot(spot);
            }
        }

        // Update chart and UI
        this.updateViews();
        this.updateUI();
    }

    clearSpots() {
        this.spots = [];
        this.lastSpotTime = null;

        // Reset latest spot display
        const latestSpotEl = document.getElementById('latest-spot');
        if (latestSpotEl) {
            latestSpotEl.textContent = 'No spots yet';
            latestSpotEl.className = 'latest-spot no-spot';
            latestSpotEl.style.cursor = 'default';
            latestSpotEl.onclick = null;
            delete latestSpotEl.dataset.spot;
        }

        this.updateViews();
        this.updateUI();
    }
    
    setupEventHandlers() {
        // Chart/Map view switcher (hidden unless QRZ lookups are enabled)
        document.querySelectorAll('.view-toggle-btn').forEach(btn => {
            btn.addEventListener('click', () => this.setView(btn.dataset.view));
        });

        // Band filter
        document.getElementById('graph-band-filter').addEventListener('change', (e) => {
            this.bandFilter = e.target.value;
            this.updateViews();
            this.updateUI();
            this.updateLatestSpotForBand();
            // Notify parent window to sync its band filter (no data refresh needed)
            if (window.opener && !window.opener.closed) {
                window.opener.postMessage({
                    type: 'set_band_filter_only',
                    band: this.bandFilter
                }, '*');
            }
        });

        // Age filter
        document.getElementById('graph-age-filter').addEventListener('change', (e) => {
            this.ageFilter = parseInt(e.target.value);
            this.updateViews();
            this.updateUI();
        });
        
        // SNR filter
        document.getElementById('graph-snr-filter').addEventListener('change', (e) => {
            this.snrFilter = parseInt(e.target.value);
            this.updateViews();
            this.updateUI();
        });

        // Calls filter (CQ, or CQ + DE)
        document.getElementById('graph-calls-filter').addEventListener('change', (e) => {
            this.callsFilter = e.target.value === 'cq_de' ? 'cq_de' : 'cq';
            this.updateViews();
            this.updateUI();
            this.updateLatestSpotForBand();
        });
        
        // Clear button
        document.getElementById('clear-btn').addEventListener('click', () => {
            this.clearSpots();
            // Notify parent to clear as well
            if (window.opener) {
                window.opener.postMessage({ type: 'clear_spots_from_graph' }, '*');
            }
        });

        // Show labels checkbox
        document.getElementById('show-labels-checkbox').addEventListener('change', (e) => {
            this.showLabels = e.target.checked;
            this.updateViews();
        });

        // Runners column
        document.getElementById('runners-checkbox').addEventListener('change', (e) => {
            this.showRunners = e.target.checked;
            this.updateViews();
        });

        // Waterfall palette: the main interface's eight, named as it names them
        const paletteSelect = document.getElementById('waterfall-palette');
        if (paletteSelect) {
            for (const name of Object.keys(CW_WF_PALETTES)) {
                const opt = document.createElement('option');
                opt.value = name;
                opt.textContent = name.charAt(0).toUpperCase() + name.slice(1);
                paletteSelect.appendChild(opt);
            }
            paletteSelect.addEventListener('change', (e) => {
                if (this.waterfallView) this.waterfallView.setPalette(e.target.value);
            });
        }

        // Waterfall contrast
        const contrastSelect = document.getElementById('waterfall-contrast');
        if (contrastSelect) {
            contrastSelect.addEventListener('change', (e) => {
                if (this.waterfallView) this.waterfallView.setContrast(e.target.value);
            });
        }

        // Waterfall view
        document.getElementById('waterfall-checkbox').addEventListener('change', (e) => {
            this.waterfallOn = e.target.checked;
            this._lastHoverFrequency = null;
            if (this.waterfallOn && this.waterfallView) this.waterfallView.retry();
            this.updateViews();
        });

        // Hover-tune checkbox
        document.getElementById('hover-tune-checkbox').addEventListener('change', (e) => {
            this.hoverTune = e.target.checked;
            this._lastHoverFrequency = null;
            // The map's marker tooltips name the gesture that tunes, so they have
            // to be rewritten when the gesture changes. The chart reads hoverTune
            // live in onHover and needs no redraw.
            this.updateViews();
        });

        // Auto-tune checkbox
        document.getElementById('auto-tune-checkbox').addEventListener('change', (e) => {
            this.autoTune = e.target.checked;
        });

        // Lookup checkbox — open the lookup window directly (the user gesture is here)
        document.getElementById('lookup-checkbox').addEventListener('change', (e) => {
            this.autoLookup = e.target.checked;
            if (!this.autoLookup) {
                this._lastAutoLookupCallsign = null; // Reset so next enable fires immediately
            }
            if (this.autoLookup) {
                // Opened here because this is where the click is (a popup opened
                // from the receiver's window would be blocked). It does not need
                // to be handed back: every lookup the receiver makes — including
                // the ones a click here asks for (tune_to_spot_click) — reaches
                // it on the receiver's lookup channel, scoped to its tab.
                let url = `/callsign_lookup.html?uuid=${encodeURIComponent(this.sessionUuid)}`;
                if (this.lookupScope) url += `&scope=${encodeURIComponent(this.lookupScope)}`;
                if (this._lookupWindow && !this._lookupWindow.closed) {
                    this._lookupWindow.focus();
                } else {
                    this._lookupWindow = window.open(url, 'callsign_lookup', 'width=520,height=800,resizable=yes,scrollbars=yes');
                }
            }
        });

        // Fullscreen button
        document.getElementById('fullscreen-btn').addEventListener('click', () => {
            this.toggleFullscreen();
        });
    }

    syncCheckboxStates() {
        // Sync JavaScript properties with checkbox states
        // (Firefox remembers form state across refreshes)
        const runnersCheckbox = document.getElementById('runners-checkbox');
        if (runnersCheckbox) this.showRunners = runnersCheckbox.checked;
        // The waterfall always starts off, whatever the browser restored: it
        // opens a stream, and whether it is offered at all is not known yet.
        const waterfallCheckbox = document.getElementById('waterfall-checkbox');
        if (waterfallCheckbox) {
            waterfallCheckbox.checked = false;
            waterfallCheckbox.disabled = true;
        }
        this.waterfallOn = false;
        const showLabelsCheckbox = document.getElementById('show-labels-checkbox');
        if (showLabelsCheckbox) {
            this.showLabels = showLabelsCheckbox.checked;
        }

        const hoverTuneCheckbox = document.getElementById('hover-tune-checkbox');
        if (hoverTuneCheckbox) {
            this.hoverTune = hoverTuneCheckbox.checked;
        }

        const autoTuneCheckbox = document.getElementById('auto-tune-checkbox');
        if (autoTuneCheckbox) {
            this.autoTune = autoTuneCheckbox.checked;
        }

        const lookupCheckbox = document.getElementById('lookup-checkbox');
        if (lookupCheckbox) {
            this.autoLookup = lookupCheckbox.checked;
        }
    }

    toggleFullscreen() {
        if (!document.fullscreenElement) {
            // Enter fullscreen
            document.documentElement.requestFullscreen().catch(err => {
                console.error('Error attempting to enable fullscreen:', err);
            });
        } else {
            // Exit fullscreen
            if (document.exitFullscreen) {
                document.exitFullscreen();
            }
        }
    }
    
    initChart() {
        const ctx = document.getElementById('spotsChart').getContext('2d');
        const self = this; // Capture reference for use in callbacks
        
        this.chart = new Chart(ctx, {
            type: 'scatter',
            data: {
                datasets: []
            },
            plugins: [cwGraphLabelArea, cwGraphRunners],
            options: {
                responsive: true,
                // Room for the Runners column, while it is shown (updateChart).
                layout: {
                    padding: cwRunnerPadding(this.showRunners)
                },
                maintainAspectRatio: false,
                // The dot or its callsign label — see cwSpotOrLabel above.
                interaction: {
                    mode: 'cwSpotOrLabel',
                    intersect: true
                },
                plugins: {
                    legend: {
                        display: false
                    },
                    tooltip: {
                        animation: false,
                        displayColors: false,
                        backgroundColor: 'rgba(0, 0, 0, 0.8)',
                        titleColor: '#fff',
                        bodyColor: '#fff',
                        borderWidth: 2,
                        borderColor: (context) => {
                            const items = context.tooltipItems;
                            if (items && items.length > 0) {
                                return cwGraphSnrColour(items[0].raw.spot.snr);
                            }
                            return '#4CAF50';
                        },
                        callbacks: {
                            title: (items) => items.length > 0 ? cwGraphTooltipTitle(items[0].raw.spot) : '',
                            label: (item) => cwGraphTooltipLines(item.raw.spot)
                        }
                    },
                    datalabels: {
                        display: (context) => {
                            return self.showLabels;
                        },
                        formatter: (value, context) => {
                            const spot = value.spot;
                            const flag = cwGraphIso2ToFlag(spot.country_code);
                            return flag + (spot.dx_call || 'Unknown');
                        },
                        color: (context) => {
                            const spot = context.dataset.data[context.dataIndex]?.spot;
                            if (spot && self.currentFrequency != null &&
                                Math.abs(spot.frequency - self.currentFrequency) <= 10) {
                                return '#00e676'; // bright green for tuned station
                            }
                            return '#ffffff';
                        },
                        font: {
                            size: 10,
                            weight: 'normal'
                        },
                        align: 'right',
                        offset: 4,
                        backgroundColor: 'rgba(0, 0, 0, 0.6)',
                        borderRadius: 3,
                        padding: {
                            top: 2,
                            bottom: 2,
                            left: 4,
                            right: 4
                        },
                        clip: false
                    }
                },
                scales: {
                    x: {
                        type: 'time',
                        time: {
                            unit: 'minute',
                            displayFormats: {
                                minute: 'HH:mm'
                            }
                        },
                        title: {
                            display: true,
                            text: 'Time (UTC)',
                            color: '#aaa'
                        },
                        ticks: {
                            color: '#aaa'
                        },
                        grid: {
                            color: '#444'
                        },
                        afterFit: (scale) => {
                            // Add padding to the right to accommodate labels.
                            // (With the Runners column, layout.padding.right
                            // takes over: Chart.js uses the larger of the two.)
                            scale.paddingRight = 60;
                        }
                    },
                    y: {
                        title: {
                            display: true,
                            text: 'Frequency (MHz)',
                            color: '#aaa'
                        },
                        ticks: {
                            color: '#aaa',
                            callback: function(value) {
                                return value.toFixed(3);
                            }
                        },
                        grid: {
                            color: '#444'
                        }
                    }
                },
                onClick: (event, elements) => {
                    if (elements.length > 0) {
                        // By dataset and index rather than element.$context: a
                        // hit on a label hands over the dot's element, and its
                        // context is only there once Chart.js has resolved it.
                        const { datasetIndex, index } = elements[0];
                        const point = this.chart.data.datasets[datasetIndex].data[index];
                        if (point && point.spot) this.tuneToSpotClick(point.spot);
                    }
                },
                onHover: (event, elements) => {
                    // A pointer over anything that tunes when clicked — the dot
                    // or its label — so the label reads as clickable too.
                    const canvas = event.native && event.native.target;
                    if (canvas && canvas.style) canvas.style.cursor = elements.length > 0 ? 'pointer' : '';
                    if (this.hoverTune && elements.length > 0) {
                        // Get the chart element
                        const element = elements[0];
                        // Access the data through the chart's dataset
                        const datasetIndex = element.datasetIndex;
                        const index = element.index;
                        const spot = this.chart.data.datasets[datasetIndex].data[index].spot;
                        // Only tune if the hovered spot has changed — prevents flooding
                        // the parent with tune requests on every mousemove pixel
                        if (spot && spot.frequency !== this._lastHoverFrequency) {
                            this._lastHoverFrequency = spot.frequency;
                            this.tuneToSpot(spot);
                        }
                    } else if (elements.length === 0) {
                        this._lastHoverFrequency = null;
                    }
                }
            }
        });
    }
    
    // ── View switching (Chart / Map) ──────────────────────────────────────────

    async checkMapAvailability() {
        // The map is only offered when CW spots actually carry per-operator QRZ
        // positions. Without lookups every spot falls back to its DXCC entity
        // centroid, so a map would show one pile per country — worse than no map.
        try {
            const resp = await fetch('/api/description');
            if (!resp.ok) return;
            const info = await resp.json();
            if (!info.cw_skimmer_callsign_lookup) return;
            // Retained for the receiver marker, so the map costs no second fetch.
            this.description = info;
        } catch (err) {
            // Endpoint unreachable — leave the switcher hidden and stay on the chart.
            console.warn('CW Spots Graph: Could not determine lookup availability:', err);
            return;
        }

        this.mapEnabled = true;
        const toggle = document.getElementById('view-toggle');
        if (toggle) toggle.style.display = '';
        console.log('CW Spots Graph: QRZ lookups enabled — map view available');
    }

    setView(view) {
        if (!this.mapEnabled && view === 'map') return;
        if (view === this.view) return;
        this.view = view;

        // Hiding the outgoing view can't fire a mouseout, so the debounce would
        // otherwise carry a stale frequency into the incoming one and swallow
        // its first hover.
        this._lastHoverFrequency = null;

        const chartWrapper = document.getElementById('chart-wrapper');
        const mapWrapper = document.getElementById('map-wrapper');
        const chartFooter = document.getElementById('chart-footer-text');
        const mapFooter = document.getElementById('map-footer-text');
        const showMap = view === 'map';

        if (chartWrapper) chartWrapper.style.display = showMap ? 'none' : '';
        if (mapWrapper) mapWrapper.style.display = showMap ? '' : 'none';
        if (chartFooter) chartFooter.style.display = showMap ? 'none' : '';
        if (mapFooter) mapFooter.style.display = showMap ? '' : 'none';

        document.querySelectorAll('.view-toggle-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.view === view);
        });

        if (showMap) {
            this.initMap();
            // Leaflet cannot measure a hidden container, so the size it computed
            // while display:none was wrong. Recalculate now that it is visible.
            if (this.map) this.map.invalidateSize();
        }

        // Render whichever view just became visible with the current filter set.
        this.updateViews();
    }

    initMap() {
        if (this.map) return;

        this.map = L.map('spots-map', {
            worldCopyJump: true,
            preferCanvas: true
        }).setView([25, 0], 2);

        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '© OpenStreetMap contributors',
            maxZoom: 18
        }).addTo(this.map);

        this.addReceiverMarker();
    }

    // updateViews is the single entry point for "the filtered spot set may have
    // changed". Both views are driven from one getFilteredSpots() call so the map
    // can never drift from the chart — spots appear and age out identically.
    updateViews() {
        this.updateWaterfallAvailability();
        if (this.view === 'map') {
            this.updateMap(this.getFilteredSpots());
        } else if (this.waterfallActive()) {
            this.waterfallView.render();
        } else {
            this.updateChart(this.getFilteredSpots());
        }
    }

    // ── Waterfall view ────────────────────────────────────────────────────────

    // The receiver's spectrum for the selected band, or null: none for All
    // Bands, nor for a band it does not monitor.
    waterfallBand() {
        if (!this.wfBands || !this.bandFilter || this.bandFilter === 'all') return null;
        return this.wfBands.get(String(this.bandFilter).toLowerCase()) || null;
    }

    waterfallActive() {
        return this.waterfallOn && !!this.waterfallBand();
    }

    // Offers the toggle only where there is something to show, turns the view
    // off when the band changes to one without (All Bands included), follows
    // the band while it is on, and shows whichever canvas is in use. Called
    // from updateViews, which every band, filter and data change goes through.
    updateWaterfallAvailability() {
        const checkbox = document.getElementById('waterfall-checkbox');
        const band = this.waterfallBand();
        if (checkbox) {
            checkbox.disabled = !band;
            const label = checkbox.closest('label');
            if (label) {
                label.title = band
                    ? `The ${band.name} band's spectrum behind the spots, from when it was turned on`
                    : !this.wfBands ? 'Checking for band spectrum…'
                    : this.wfReason ? this.wfReason
                    : this.bandFilter === 'all' ? 'Choose a band to show its waterfall'
                    : `This receiver has no band spectrum for ${this.bandFilter}`;
                label.classList.toggle('disabled', !band);
            }
            if (!band && checkbox.checked) checkbox.checked = false;
        }
        if (!band) this.waterfallOn = false;

        const active = this.waterfallActive();
        if (this.waterfallView) {
            if (active) this.waterfallView.setBand(band);
            else if (!band) this.waterfallView.dropBand();
            else this.waterfallView.stopStream();
        }
        for (const id of ['waterfall-palette-group', 'waterfall-contrast-group']) {
            const group = document.getElementById(id);
            if (group) group.style.display = active ? '' : 'none';
        }
        // The selects show what the view uses: its saved choices, which the
        // browser's own form restore could otherwise contradict.
        const paletteSelect = document.getElementById('waterfall-palette');
        if (paletteSelect && this.waterfallView && paletteSelect.value !== this.waterfallView.palette) {
            paletteSelect.value = this.waterfallView.palette;
        }
        const contrastSelect = document.getElementById('waterfall-contrast');
        if (contrastSelect && this.waterfallView && contrastSelect.value !== this.waterfallView.contrast) {
            contrastSelect.value = this.waterfallView.contrast;
        }
        const chartCanvas = document.getElementById('spotsChart');
        const wfCanvas = document.getElementById('waterfallCanvas');
        if (chartCanvas) chartCanvas.style.display = active ? 'none' : '';
        if (wfCanvas) wfCanvas.style.display = active ? '' : 'none';
    }

    // Collapse the filtered spots to one entry per station, keeping the most
    // recent. The chart plots frequency against time, so repeated spots of the
    // same station are distinct and meaningful points there. A map has no time
    // axis: those repeats resolve to identical coordinates and would stack into
    // invisible duplicate markers. Same stations, same appear/disappear moments
    // as the chart — just without the time dimension the map cannot show.
    latestPerStation(spots) {
        const byCall = new Map();
        for (const spot of spots) {
            const prev = byCall.get(spot.dx_call);
            if (!prev || spot.timestamp > prev.timestamp) {
                byCall.set(spot.dx_call, spot);
            }
        }
        return byCall;
    }

    // Deterministic per-callsign scatter, used ONLY for centroid positions so a
    // country's spots don't stack on a single pixel. Precise QRZ positions are
    // never moved. Same hash approach as the standalone CW skimmer map.
    centroidOffset(callsign) {
        let hash = 0;
        for (let i = 0; i < callsign.length; i++) {
            hash = ((hash << 5) - hash) + callsign.charCodeAt(i);
            hash |= 0;
        }
        hash = Math.abs(hash);
        return {
            lat: ((hash % 1000) / 1000 - 0.5) * 0.8,   // ±0.4°
            lon: (((hash / 1000) % 1000) / 1000 - 0.5) * 1.6 // ±0.8°
        };
    }

    // Marker HTML: an SNR-coloured dot plus the flag+callsign label, mirroring
    // the chart's datalabels — same "Show Callsigns" toggle, same flag+call
    // text, and the same bright green for the station currently tuned.
    markerHtml(spot, approx) {
        const colour = this.snrColour(spot.snr);
        let html = `<div class="cw-map-marker${approx ? ' approx' : ''}" style="background:${colour};border-color:${colour}"></div>`;

        if (this.showLabels) {
            const tuned = this.currentFrequency != null &&
                Math.abs(spot.frequency - this.currentFrequency) <= 10;
            const flag = cwGraphIso2ToFlag(spot.country_code);
            const label = flag + cwGraphEsc(spot.dx_call || 'Unknown');
            html += `<span class="cw-map-label${tuned ? ' tuned' : ''}">${label}</span>`;
        }
        return html;
    }

    markerIcon(spot, approx) {
        return L.divIcon({
            className: 'cw-map-icon',
            html: this.markerHtml(spot, approx),
            iconSize: [11, 11],
            iconAnchor: [5.5, 5.5]
        });
    }

    // Hovering a marker tunes exactly as hovering a chart point does: same
    // hover-tune toggle, and the same per-frequency debounce so dragging the
    // mouse across a cluster doesn't flood the parent with tune requests.
    mapHoverTune(spot) {
        if (!this.hoverTune || !spot) return;
        if (spot.frequency === this._lastHoverFrequency) return;
        this._lastHoverFrequency = spot.frequency;
        this.tuneToSpot(spot);
    }

    // Which gesture tunes, for the marker tooltip. Clicking always tunes (and
    // triggers the lookup when that is enabled); hovering only does when the
    // hover-tune toggle is on.
    tuneHint() {
        return this.hoverTune ? 'Hover or click to tune' : 'Click to tune';
    }

    // Pulse a marker that has just appeared. The class goes on the live DOM
    // element rather than into markerHtml so it survives none of the icon diffing
    // — flashUntil is what actually owns the state, and reapplyFlash restores the
    // class whenever setIcon replaces the element mid-pulse.
    flashMarker(entry) {
        entry.flashUntil = Date.now() + CW_MAP_FLASH_MS;
        entry.marker.setZIndexOffset(500); // ride above the settled dots while pulsing
        this.reapplyFlash(entry);

        clearTimeout(entry.flashTimer);
        entry.flashTimer = setTimeout(() => {
            entry.flashUntil = 0;
            entry.flashTimer = null;
            entry.marker.setZIndexOffset(0);
            const el = entry.marker.getElement();
            if (el) el.classList.remove('cw-map-new');
        }, CW_MAP_FLASH_MS);
    }

    reapplyFlash(entry) {
        if (!entry.flashUntil || entry.flashUntil <= Date.now()) return;
        const el = entry.marker.getElement();
        if (el) el.classList.add('cw-map-new');
    }

    updateMap(spots) {
        if (!this.map) return;

        const wanted = this.latestPerStation(spots);
        const now = Date.now();
        const hint = this.tuneHint();

        for (const [call, spot] of wanted) {
            // Spots without a resolved position can't be mapped at all.
            if (!spot.latitude && !spot.longitude) {
                wanted.delete(call);
                continue;
            }

            // loc_source tells us whether the position is a real QRZ one or the
            // DXCC centroid; only the latter gets scattered and drawn hollow.
            const approx = spot.loc_source !== 'qrz';
            const existing = this.mapMarkers.get(call);
            const stamp = spot.timestamp.getTime();

            if (existing) {
                // The icon depends on more than the spot itself — the "Show
                // Callsigns" toggle and the tuned frequency both change it — so
                // diff the rendered HTML rather than the timestamp, and repaint
                // only when it genuinely differs.
                const html = this.markerHtml(spot, approx);
                if (html !== existing.html) {
                    existing.marker.setIcon(this.markerIcon(spot, approx));
                    existing.html = html;
                    this.reapplyFlash(existing); // setIcon threw away the flashing element
                }

                // The mouse handlers read entry.spot, so re-pointing that is the
                // whole of "this marker now means a newer spot" — no unbinding
                // and rebinding on every refresh.
                existing.spot = spot;

                // Tooltip/popup content changes when the spot does, and when the
                // hover-tune toggle changes which gesture the hint should name.
                // The position never changes: QRZ coords and the centroid offset
                // are both per-callsign deterministic, so updating in place keeps
                // any open popup anchored instead of churning the marker.
                if (existing.stamp !== stamp || existing.hint !== hint) {
                    const content = this.mapPopupContent(spot, approx);
                    existing.marker.setTooltipContent(content);
                    existing.marker.setPopupContent(content);
                    existing.stamp = stamp;
                    existing.hint = hint;
                }
                continue;
            }

            let lat = spot.latitude;
            let lon = spot.longitude;
            if (approx) {
                const off = this.centroidOffset(call || '');
                lat += off.lat;
                lon += off.lon;
            }

            const content = this.mapPopupContent(spot, approx);
            const marker = L.marker([lat, lon], { icon: this.markerIcon(spot, approx) });
            marker.bindTooltip(content, { direction: 'top', offset: [0, -8] });
            marker.bindPopup(content);

            const entry = {
                marker, stamp, spot, hint,
                html: this.markerHtml(spot, approx),
                flashUntil: 0,
                flashTimer: null
            };

            // Bound once, against the entry rather than this spot, so a later
            // spot for the same station retunes without touching the handlers.
            marker.on('click', () => this.tuneToSpotClick(entry.spot));
            marker.on('mouseover', () => this.mapHoverTune(entry.spot));
            marker.on('mouseout', () => { this._lastHoverFrequency = null; });

            marker.addTo(this.map);
            this.mapMarkers.set(call, entry);

            // Only a genuinely fresh arrival pulses: the backlog drawn on the
            // first pass, and any spot already stale by the time it lands here,
            // stay quiet.
            if (this.mapPrimed && now - stamp < CW_MAP_FLASH_MAX_AGE_MS) {
                this.flashMarker(entry);
            }
        }

        // Drop markers for stations that no longer pass the filters — aged out,
        // band/SNR filter changed, or the spot list was cleared.
        for (const [call, entry] of this.mapMarkers) {
            if (!wanted.has(call)) {
                clearTimeout(entry.flashTimer);
                this.map.removeLayer(entry.marker);
                this.mapMarkers.delete(call);
            }
        }

        this.mapPrimed = true;
    }

    // Marker tooltip/popup content. Deliberately mirrors the chart tooltip
    // (title + Freq/Band/SNR/WPM/Country/Distance, same formatting and same
    // conditional rows) so hovering a marker and hovering a chart point tell you
    // the same things — only the map-specific "approximate position" caveat is
    // added, because the chart has no position to caveat.
    mapPopupContent(spot, approx) {
        const flag = cwGraphIso2ToFlag(spot.country_code);
        const rows = [`<div class="cw-map-popup-call">${flag}${cwGraphEsc(spot.dx_call || 'Unknown')}</div>`];
        rows.push(`<div class="cw-map-popup-row">Freq: ${(spot.frequency / 1e6).toFixed(4)} MHz</div>`);
        rows.push(`<div class="cw-map-popup-row">Band: ${cwGraphEsc(spot.band || 'Unknown')}</div>`);
        rows.push(`<div class="cw-map-popup-row">SNR: ${cwGraphEsc(spot.snr)} dB</div>`);
        rows.push(`<div class="cw-map-popup-row">WPM: ${cwGraphEsc(spot.wpm || 'N/A')}</div>`);
        if (spot.country) rows.push(`<div class="cw-map-popup-row">Country: ${cwGraphEsc(spot.country)}</div>`);
        if (spot.distance_km) rows.push(`<div class="cw-map-popup-row">Distance: ${Math.round(spot.distance_km)} km</div>`);
        if (approx) {
            rows.push('<div class="cw-map-popup-hint">Approximate position (country centroid)</div>');
        }
        rows.push(`<div class="cw-map-popup-hint">${this.tuneHint()}</div>`);
        return rows.join('');
    }

    // ── This receiver ─────────────────────────────────────────────────────────

    // Drop a marker on the instance's own site, mirroring map.html's loadReceiver.
    // Uses the /api/description response already fetched for the map gating, so
    // this costs no extra request.
    addReceiverMarker() {
        if (!this.map || this.rxMarker || !this.description) return;

        const rx = this.description.receiver || {};
        const gps = rx.gps || {};
        // 0,0 is the unset default, not a station in the Gulf of Guinea
        if (typeof gps.lat !== 'number' || typeof gps.lon !== 'number' ||
            (gps.lat === 0 && gps.lon === 0)) {
            return;
        }

        const ident = rx.callsign || rx.name || 'This receiver';
        const rows = [`<div class="cw-map-popup-call">📡 ${cwGraphEsc(ident)}</div>`];
        if (rx.callsign && rx.name && rx.name !== rx.callsign) {
            rows.push(`<div class="cw-map-popup-row">${cwGraphEsc(rx.name)}</div>`);
        }
        if (rx.location) rows.push(`<div class="cw-map-popup-row">${cwGraphEsc(rx.location)}</div>`);
        if (gps.maidenhead) rows.push(`<div class="cw-map-popup-row">${cwGraphEsc(gps.maidenhead)}</div>`);
        if (rx.antenna) rows.push(`<div class="cw-map-popup-row">Antenna: ${cwGraphEsc(rx.antenna)}</div>`);

        this.rxMarker = L.marker([gps.lat, gps.lon], {
            icon: L.divIcon({
                className: '',
                html: '<div class="cw-map-rx-marker">📡</div>',
                iconSize: [22, 22],
                iconAnchor: [11, 11]
            }),
            zIndexOffset: 1000 // always on top of the spot markers
        });

        const content = rows.join('');
        this.rxMarker.bindTooltip(content, { direction: 'top', offset: [0, -12] });
        this.rxMarker.bindPopup(content);
        this.rxMarker.addTo(this.map);

        // Open on the receiver rather than an arbitrary point, so the first view
        // is centred on where the spots are being heard from.
        this.map.setView([gps.lat, gps.lon], 3);
    }

    snrColour(snr) {
        return cwGraphSnrColour(snr);
    }

    // ──────────────────────────────────────────────────────────────────────────

    updateChart(filtered) {
        if (!this.chart) return;

        // Filter spots (unless updateViews already did it for us)
        if (!filtered) filtered = this.getFilteredSpots();

        // Group by SNR for color coding
        const datasets = this.createDatasets(filtered);

        // The Runners column (cwGraphRunners draws it)
        this.chart.options.layout.padding = cwRunnerPadding(this.showRunners);
        this.chart.$cwRunners = this.showRunners
            ? { list: this.getRunners(), currentFrequency: this.currentFrequency }
            : null;

        // Update chart
        this.chart.data.datasets = datasets;
        this.chart.update('none'); // Use 'none' mode for better performance
    }

    // Who is running where: for each frequency, the latest CQ callsign spotted
    // on it. CQ only, whatever the Calls filter says — a station signing DE or
    // heard in a QSO is not running — but the same age, band and SNR filters
    // as the chart, so the column describes what is on screen, and every runner
    // is one of the chart's points.
    //
    // Newest first — by the spot's own time, not the list's order, which for
    // the initial load is whatever the sender sent: the first CQ seen on a
    // frequency holds it, so a different call spotted there later replaces
    // the earlier one. "A frequency" is
    // within CW_RUNNER_SAME_HZ: the skimmer reports in 100 Hz steps and a
    // runner's spots wander by a step, while runners sit 200 Hz and more apart.
    // A call is listed once, at its newest frequency, so a runner who moves
    // does not leave his old frequency claimed behind him.
    getRunners() {
        const CW_RUNNER_SAME_HZ = 150;
        const runners = [];
        const calls = new Set();
        const cq = this.getFilteredSpots({ anyCalls: true })
            .filter(spot => cwGraphSpotClass(spot) === 'CQ' && spot.dx_call)
            .sort((a, b) => b.timestamp - a.timestamp);
        for (const spot of cq) {
            const call = spot.dx_call.toUpperCase();
            if (calls.has(call)) continue;
            if (runners.some(r => Math.abs(r.frequency - spot.frequency) <= CW_RUNNER_SAME_HZ)) continue;
            calls.add(call);
            runners.push(spot);
        }
        return runners;
    }

    // `anyCalls` skips the Calls filter, for the Runners column (CQ regardless).
    getFilteredSpots({ anyCalls = false } = {}) {
        const now = new Date();
        const maxAge = this.ageFilter * 60 * 1000; // Convert to milliseconds

        return this.spots.filter(spot => {
            // Age filter
            if (this.ageFilter && (now - spot.timestamp) > maxAge) {
                return false;
            }

            // Band filter
            if (this.bandFilter && this.bandFilter !== 'all' && spot.band !== this.bandFilter) {
                return false;
            }

            // SNR filter
            if (this.snrFilter > -999 && spot.snr < this.snrFilter) {
                return false;
            }

            // Calls filter: CQ, or CQ and DE; never heard
            if (!anyCalls && !cwGraphCallsAccept(this.callsFilter, spot)) {
                return false;
            }

            return true;
        });
    }
    
    createDatasets(spots) {
        // Group spots by SNR range for color coding
        const groups = {
            excellent: { label: 'Excellent (>26dB)', color: '#28a745', data: [] },
            good: { label: 'Good (13-26dB)', color: '#ffc107', data: [] },
            fair: { label: 'Fair (6-12dB)', color: '#ff8c00', data: [] },
            weak: { label: 'Weak (<6dB)', color: '#dc3545', data: [] }
        };
        
        spots.forEach(spot => {
            const point = {
                x: spot.timestamp,
                y: spot.frequency / 1e6, // Convert to MHz
                spot: spot
            };
            
            if (spot.snr > 26) {
                groups.excellent.data.push(point);
            } else if (spot.snr >= 13) {
                groups.good.data.push(point);
            } else if (spot.snr >= 6) {
                groups.fair.data.push(point);
            } else {
                groups.weak.data.push(point);
            }
        });
        
        return Object.values(groups).map(group => ({
            label: group.label,
            data: group.data,
            backgroundColor: group.color,
            borderColor: group.color,
            pointRadius: 4,
            pointHoverRadius: 6,
            pointHitRadius: 8
        }));
    }
    
    tuneToSpot(spot) {
        // Send message to parent window to tune the receiver (hover or auto-tune — no lookup)
        if (window.opener && !window.opener.closed) {
            window.opener.postMessage({
                type: 'tune_to_spot',
                spot: spot
            }, '*');
            console.log('CW Spots Graph: Tuning to', spot.dx_call, 'on', (spot.frequency / 1e6).toFixed(3), 'MHz');
        } else {
            console.warn('CW Spots Graph: Cannot tune - parent window not available');
        }
    }

    tuneToSpotClick(spot) {
        // Send message to parent window to tune the receiver
        // If Lookup checkbox is checked, also update the lookup popup.
        // Pre-set _lastAutoLookupCallsign so that the frequency_changed event
        // triggered by this tune does not fire a second lookup for the same callsign.
        if (this.autoLookup) {
            this._lastAutoLookupCallsign = spot.dx_call;
        }
        if (window.opener && !window.opener.closed) {
            const type = this.autoLookup ? 'tune_to_spot_click' : 'tune_to_spot';
            window.opener.postMessage({ type, spot }, '*');
            console.log('CW Spots Graph: Click-tuning to', spot.dx_call, 'on', (spot.frequency / 1e6).toFixed(3), 'MHz', this.autoLookup ? '(+lookup)' : '');
        } else {
            console.warn('CW Spots Graph: Cannot tune - parent window not available');
        }
    }
    
    updateLatestSpotForBand() {
        const latestSpotEl = document.getElementById('latest-spot');
        if (!latestSpotEl) return;

        // Find the most recent spot that passes the current band filter
        const filtered = this.getFilteredSpots();

        if (filtered.length === 0) {
            // No spots match — clear the banner
            latestSpotEl.textContent = 'No spots yet';
            latestSpotEl.className = 'latest-spot no-spot';
            latestSpotEl.style.cursor = 'default';
            latestSpotEl.onclick = null;
            delete latestSpotEl.dataset.spot;
            return;
        }

        // Spots are stored newest-first; getFilteredSpots preserves that order
        const mostRecent = filtered[0];
        this.updateLatestSpot(mostRecent);
    }

    updateLatestSpot(spot) {
        const latestSpotEl = document.getElementById('latest-spot');
        if (!latestSpotEl) return;

        // Determine SNR class
        let snrClass = 'snr-weak';
        if (spot.snr > 26) {
            snrClass = 'snr-excellent';
        } else if (spot.snr >= 13) {
            snrClass = 'snr-good';
        } else if (spot.snr >= 6) {
            snrClass = 'snr-fair';
        }

        // Format display text
        const flag = cwGraphIso2ToFlag(spot.country_code);
        const callsign = spot.dx_call || 'Unknown';
        const frequency = (spot.frequency / 1e6).toFixed(4);
        const wpm = spot.wpm || 'N/A';
        const country = spot.country || '';
        const countryText = country ? ` • ${country}` : '';

        latestSpotEl.textContent = `${flag}${callsign} • ${frequency} MHz • ${wpm} WPM${countryText}`;
        latestSpotEl.className = `latest-spot ${snrClass}`;
        latestSpotEl.style.cursor = 'pointer';

        // Store spot data for click handler
        latestSpotEl.dataset.spot = JSON.stringify(spot);

        // Add click handler if not already added
        if (!latestSpotEl.onclick) {
            latestSpotEl.onclick = () => {
                const spotData = JSON.parse(latestSpotEl.dataset.spot);
                this.tuneToSpotClick(spotData);
            };
        }
    }

    updateUI() {
        // Update spot count
        const filtered = this.getFilteredSpots();
        const countEl = document.getElementById('spot-count');
        if (countEl) {
            countEl.textContent = `${filtered.length} spot${filtered.length !== 1 ? 's' : ''}`;
        }
        
        // Update last spot time
        const lastSpotEl = document.getElementById('last-spot-time');
        if (lastSpotEl && this.lastSpotTime) {
            const age = Math.floor((new Date() - this.lastSpotTime) / 1000);
            if (age < 60) {
                lastSpotEl.textContent = `Last: ${age}s ago`;
            } else if (age < 3600) {
                lastSpotEl.textContent = `Last: ${Math.floor(age / 60)}m ago`;
            } else {
                lastSpotEl.textContent = `Last: ${Math.floor(age / 3600)}h ago`;
            }
        } else if (lastSpotEl) {
            lastSpotEl.textContent = '';
        }
    }
    
    updateStatus(status) {
        const statusEl = document.getElementById('status-indicator');
        if (!statusEl) return;
        
        statusEl.className = 'status-badge';
        
        switch (status) {
            case 'connected':
                statusEl.classList.add('status-connected');
                statusEl.textContent = 'Connected';
                break;
            case 'disconnected':
                statusEl.classList.add('status-disconnected');
                statusEl.textContent = 'Disconnected';
                break;
            default:
                statusEl.classList.add('status-waiting');
                statusEl.textContent = 'Waiting';
        }
    }

    // ── CW Decoder (relay from parent window) ────────────────────────────────

    setupDecoderHandlers() {
        const startBtn    = document.getElementById('cw-decoder-start-btn');
        const clearBtn    = document.getElementById('cw-decoder-clear-btn');
        const copyBtn     = document.getElementById('cw-decoder-copy-btn');
        const toggleBtn   = document.getElementById('cw-decoder-toggle-btn');
        const qualitySel  = document.getElementById('cw-decoder-min-quality');

        if (startBtn)   startBtn.addEventListener('click',  () => this._morseToggle());
        if (clearBtn)   clearBtn.addEventListener('click',  () => this._morseClear());
        if (copyBtn)    copyBtn.addEventListener('click',   () => this._morseCopy());
        if (toggleBtn)  toggleBtn.addEventListener('click', () => this._morseToggleCollapse());
        if (qualitySel) qualitySel.addEventListener('change', (e) => {
            this.morseMinQuality = e.target.value;
        });
    }

    _morseToggle() {
        if (this.morseRunning) {
            this._morseStop();
        } else {
            this._morseStart();
        }
    }

    _morseStart() {
        if (!window.opener || window.opener.closed) {
            this._morseSetStatus('Error: parent window not available', 'error');
            return;
        }
        window.opener.postMessage({ type: 'morse_start' }, '*');
        this.morseRunning = true;
        this._morseSetStatus('Connecting…');
        this._morseUpdateButton();
        // Auto-expand the decoder body when starting
        if (this.morseCollapsed) {
            this.morseCollapsed = false;
            this._morseApplyCollapsedState();
        }
    }

    _morseStop() {
        if (window.opener && !window.opener.closed) {
            window.opener.postMessage({ type: 'morse_stop' }, '*');
        }
        this.morseRunning = false;
        this._morseSetStatus('Stopped');
        this._morseClearStats();
        this._morseUpdateButton();
    }

    _morseUpdateButton() {
        const btn = document.getElementById('cw-decoder-start-btn');
        if (!btn) return;
        if (this.morseRunning) {
            btn.textContent = 'Stop';
            btn.classList.add('running');
        } else {
            btn.textContent = 'Start';
            btn.classList.remove('running');
        }
    }

    // ── Binary frame parsing (mirrors morse/main.js _handleBinary) ────────────

    _morseHandleBinary(buf) {
        const view = new DataView(buf);
        if (buf.byteLength < 1) return;
        const type = view.getUint8(0);
        switch (type) {
            case 0x10: this._morseHandleDecode(view, buf); break;
            case 0x11: this._morseHandleStats(view);       break;
            case 0x12: this._morseHandleBinaryError(view, buf); break;
            default:
                console.warn('[CW Decoder popup] unknown binary message type:', type);
        }
    }

    // 0x10 decode event
    // [type:1][confidence:1][cost:4 f32 BE][pitch:4 f32 BE][speed:4 f32 BE][text_len:4][text]
    _morseHandleDecode(view, buf) {
        if (buf.byteLength < 18) return;
        const confByte = view.getUint8(1);
        const pitch    = view.getFloat32(6,  false);
        const speed    = view.getFloat32(10, false);
        const textLen  = view.getUint32(14,  false);
        if (buf.byteLength < 18 + textLen) return;
        const text     = new TextDecoder().decode(new Uint8Array(buf, 18, textLen));
        const confName = ['high', 'medium', 'low', 'poor'][confByte] ?? 'poor';
        this._morseAppendText(text, confName);
        this._morseUpdateStats(pitch, speed, confName);
    }

    // 0x11 stats event
    // [type:1][pitch:4 f32 BE][speed:4 f32 BE]
    _morseHandleStats(view) {
        if (view.byteLength < 9) return;
        const pitch = view.getFloat32(1, false);
        const speed = view.getFloat32(5, false);
        this._morseUpdateStats(pitch, speed, null);
    }

    // 0x12 binary error event
    // [type:1][msg_len:4][msg]
    _morseHandleBinaryError(view, buf) {
        if (buf.byteLength < 5) return;
        const msgLen = view.getUint32(1, false);
        if (buf.byteLength < 5 + msgLen) return;
        const msg = new TextDecoder().decode(new Uint8Array(buf, 5, msgLen));
        this._morseHandleError(msg);
    }

    _morseHandleError(msg) {
        console.error('[CW Decoder popup] error:', msg);
        this._morseSetStatus('Error: ' + msg, 'error');
        this.morseRunning = false;
        this._morseClearStats();
        this._morseUpdateButton();
    }

    // ── UI helpers ────────────────────────────────────────────────────────────

    _morseAppendText(text, conf) {
        // Quality rank: poor=0, low=1, medium=2, high=3
        const rank = { poor: 0, low: 1, medium: 2, high: 3 };
        const minRank = { all: 0, low: 1, medium: 2, high: 3 }[this.morseMinQuality] ?? 0;
        if ((rank[conf] ?? 0) < minRank) return; // filtered out

        const el = document.getElementById('cw-decoder-text');
        if (!el) return;
        this.morseTextBuffer += text;
        const span = document.createElement('span');
        span.className = 'conf-' + conf;
        span.textContent = text;
        el.appendChild(span);
        // Auto-scroll
        const area = document.getElementById('cw-decoder-output');
        if (area) area.scrollTop = area.scrollHeight;
    }

    _morseUpdateStats(pitch, speed, conf) {
        const pitchEl   = document.getElementById('cw-decoder-pitch');
        const speedEl   = document.getElementById('cw-decoder-speed');
        const qualityEl = document.getElementById('cw-decoder-quality');
        if (pitchEl) pitchEl.textContent = pitch != null ? Math.round(pitch) : '---';
        if (speedEl) speedEl.textContent = speed != null ? speed.toFixed(1)  : '---';
        if (qualityEl && conf != null) {
            const labels = { high: 'High', medium: 'Medium', low: 'Low', poor: 'Poor' };
            qualityEl.textContent = labels[conf] ?? conf;
        }
    }

    _morseClearStats() {
        const pitchEl   = document.getElementById('cw-decoder-pitch');
        const speedEl   = document.getElementById('cw-decoder-speed');
        const qualityEl = document.getElementById('cw-decoder-quality');
        if (pitchEl)   pitchEl.textContent   = '---';
        if (speedEl)   speedEl.textContent   = '---';
        if (qualityEl) qualityEl.textContent = '---';
    }

    _morseSetStatus(text, cls) {
        const el = document.getElementById('cw-decoder-status');
        if (!el) return;
        el.textContent = text;
        el.className = cls || '';
    }

    _morseClear() {
        this.morseTextBuffer = '';
        const el = document.getElementById('cw-decoder-text');
        if (el) el.innerHTML = '';
    }

    _morseCopy() {
        if (!this.morseTextBuffer) return;
        navigator.clipboard.writeText(this.morseTextBuffer).then(() => {
            this._morseSetStatus('Copied to clipboard', 'ok');
            setTimeout(() => {
                this._morseSetStatus(
                    this.morseRunning ? 'Running — listening for CW…' : 'Stopped'
                );
            }, 2000);
        }).catch(err => {
            console.error('[CW Decoder popup] copy failed:', err);
        });
    }

    _morseToggleCollapse() {
        this.morseCollapsed = !this.morseCollapsed;
        this._morseApplyCollapsedState();
    }

    _morseApplyCollapsedState() {
        const body      = document.getElementById('cw-decoder-body');
        const toggleBtn = document.getElementById('cw-decoder-toggle-btn');
        if (body)      body.classList.toggle('collapsed', this.morseCollapsed);
        if (toggleBtn) {
            toggleBtn.classList.toggle('collapsed', this.morseCollapsed);
            toggleBtn.title = this.morseCollapsed ? 'Expand decoder' : 'Collapse decoder';
        }
    }
}

// Initialize when DOM is ready
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
        window.cwSpotsGraph = new CWSpotsGraph();
    });
} else {
    window.cwSpotsGraph = new CWSpotsGraph();
}

// Update UI periodically
setInterval(() => {
    if (window.cwSpotsGraph) {
        window.cwSpotsGraph.updateUI();
        // The map has no time axis of its own, so ageing spots would linger
        // until the next spot arrived. Re-diff the markers every second so they
        // drop off exactly when the age filter says they should.
        if (window.cwSpotsGraph.view === 'map') {
            window.cwSpotsGraph.updateViews();
        } else if (window.cwSpotsGraph.waterfallActive()) {
            // The waterfall's time axis is a window ending now: it scrolls,
            // and spots leave it as they age out.
            window.cwSpotsGraph.waterfallView.render();
        }
    }
}, 1000);
