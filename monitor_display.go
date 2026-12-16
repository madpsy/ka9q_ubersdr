package main

// monitor_display.go — cycles key server metrics through a Pimoroni Galactic
// Unicorn (or compatible) LED matrix display using the gudriver sub-package.
//
// When config.MonitorDisplay.Enabled is true, a background goroutine starts
// that rotates through a set of "slides" every SlideDuration seconds.
//
// Layout
// ──────
// Most slides use a two-line layout at size=1 (6 px per line):
//
//	Line 0 (top, static)    — short category label left + "N/MAX" user count right
//	Line 1 (bottom, scroll) — metric value; scrolls once if wider than 53 px
//
// The clock slide is a special case: a single centred line showing HH:MM:SS
// at size=1, updated every second.  No label — the format is self-evident.
//
// The band-conditions slide uses the segments feature to colour each band name
// individually (lime = good/excellent, amber = fair).
//
// Colour coding follows the same green/amber/red convention used in the admin
// monitor tab:
//
//	lime   — ok / normal
//	amber  — warning
//	red    — critical / error
//
// The module is intentionally self-contained: it only depends on the exported
// interfaces of SessionManager, NoiseFloorMonitor, and the gudriver package.

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/cwsl/ka9q_ubersdr/gudriver"
)

// monitorClockUpdateInterval is how often the clock slide re-sends its time.
const monitorClockUpdateInterval = time.Second

// ─── Tunables ─────────────────────────────────────────────────────────────────

const (
	// monitorSlideDuration is how long each slide is shown before advancing.
	monitorSlideDuration = 12 * time.Second

	// monitorBandSlideDuration is the duration for each band-conditions page.
	monitorBandSlideDuration = 6 * time.Second

	// monitorRetryDelay is the back-off between failed display attempts.
	monitorRetryDelay = 30 * time.Second

	// monitorScrollSpeed is pixels/second for the scrolling bottom line.
	monitorScrollSpeed = 38

	// monitorScrollPause is the pause (seconds) before the scroll starts.
	monitorScrollPause = 0.8

	// monitorPriority is the display queue priority for monitor slides.
	// Lower than notification alerts (which use 7–10) so they don't interrupt.
	monitorPriority = 3

	// monitorMessageID is the stable ID used for all monitor slides so each
	// new slide replaces the previous one in-place without queuing.
	monitorMessageID = "monitor-display"

	// monitorTopLineWidth is the character budget for the top status line.
	// At size=1 the bitmap6 font averages ~5 px/char; 10 chars ≈ 50 px which
	// fits comfortably in the 53 px display without scrolling.
	monitorTopLineWidth = 10

	// monitorBandsPerLine is the number of band labels that fit on one line
	// without scrolling.  "80 40 30" = 8 chars × 6 px = 48 px ≤ 53 px.
	monitorBandsPerLine = 3

	// monitorBandsPerLineMax is the maximum number of band labels allowed on
	// the bottom line of a page when doing so avoids creating an extra slide.
	// The bottom line uses EffectAuto so it will scroll if the content is wider
	// than the display — this is acceptable to avoid a wasteful extra slide.
	monitorBandsPerLineMax = 4
)

// ─── Colour helpers ───────────────────────────────────────────────────────────

// statusColor maps a status string ("ok", "warning", "critical", "unknown")
// to a named display colour.
func statusColor(status string) string {
	switch strings.ToLower(status) {
	case "ok":
		return "lime"
	case "warning":
		return "amber"
	case "critical":
		return "red"
	default:
		return "white"
	}
}

// ─── Top-line helpers ─────────────────────────────────────────────────────────

// formatTopLine builds the 8-character top status line:
// label is left-aligned, right is right-aligned, padded with spaces between.
// Both are truncated if they would overflow the budget.
func formatTopLine(label, right string) string {
	total := monitorTopLineWidth
	// Ensure label + right fit with at least one space between them.
	maxLabel := total - len(right) - 1
	if maxLabel < 0 {
		maxLabel = 0
	}
	if len(label) > maxLabel {
		label = label[:maxLabel]
	}
	pad := total - len(label) - len(right)
	if pad < 0 {
		pad = 0
	}
	return label + strings.Repeat(" ", pad) + right
}

// userCountStr returns a compact "N/MAX" user count string.
func userCountStr(sessions *SessionManager, maxSessions int) string {
	regular := sessions.GetNonBypassedUserCount()
	return fmt.Sprintf("%d/%d", regular, maxSessions)
}

// userCountColor returns a colour for the user count based on capacity:
// lime when space is available, amber when ≥75% full, red when at or over limit.
func userCountColor(sessions *SessionManager, maxSessions int) string {
	regular := sessions.GetNonBypassedUserCount()
	switch {
	case regular >= maxSessions:
		return "red"
	case regular >= maxSessions*3/4:
		return "amber"
	default:
		return "lime"
	}
}

// formatTopLineSegs builds the top status line as coloured segments:
// the label is rendered in labelColor, the padding in labelColor (invisible),
// and the right side in a capacity-based colour (lime/amber/red).
//
// When showTime is true the right side shows the local time (HH:MM) in cyan
// instead of the user count — used to alternate between the two per slide.
func formatTopLineSegs(label, labelColor string, sessions *SessionManager, maxSessions int, loc *time.Location, showTime bool) []gudriver.Segment {
	var right, rightColor string
	if showTime {
		if loc == nil {
			loc = time.UTC
		}
		right = time.Now().In(loc).Format("15:04")
		rightColor = "cyan"
	} else {
		right = userCountStr(sessions, maxSessions)
		rightColor = userCountColor(sessions, maxSessions)
	}

	total := monitorTopLineWidth
	maxLabel := total - len(right) - 1
	if maxLabel < 0 {
		maxLabel = 0
	}
	if len(label) > maxLabel {
		label = label[:maxLabel]
	}
	pad := total - len(label) - len(right)
	if pad < 0 {
		pad = 0
	}
	return []gudriver.Segment{
		{Text: label + strings.Repeat(" ", pad), Color: labelColor},
		{Text: right, Color: rightColor},
	}
}

// ─── Slide builders ───────────────────────────────────────────────────────────

// monitorSlide is a single display frame.
type monitorSlide struct {
	// Two-line layout fields (used when singleLine is false):
	topLine       string             // top line text (label + user count), static
	topColor      string             // colour for the top line (used when topLineSegs is nil)
	topLineSegs   []gudriver.Segment // when non-nil, top line uses multi-colour segments (label + count)
	topSegments   []gudriver.Segment // when non-nil, top line uses multi-colour segments (band conditions)
	value         string             // bottom line — metric value, may scroll
	valueColor    string             // colour for the value
	valueSegments []gudriver.Segment // when non-nil, used instead of value+valueColor

	// Single-line layout (clock):
	singleLine    bool // when true, render only value centred on the full display
	isClock       bool // when true, re-sent every second with the current time
	clockShowTime bool // when isClock is true: whether top-right shows local time (true) or user count (false)

	// transition is the display transition for this slide.
	// Defaults to TransitionCut (instantaneous) when empty.
	// Set to TransitionFade for slide-to-slide transitions.
	transition string

	// displayDuration overrides the global monitorSlideDuration for this slide.
	// Zero means use the global default.
	displayDuration time.Duration
}

// buildUsersSlide returns a slide showing current / max user counts.
func buildUsersSlide(sessions *SessionManager, maxSessions int, loc *time.Location, showTime bool) monitorSlide {
	regular := sessions.GetNonBypassedUserCount()
	bypassed := sessions.GetBypassedUserCount()
	free := maxSessions - regular
	if free < 0 {
		free = 0
	}

	var valueColor string
	switch {
	case regular >= maxSessions:
		valueColor = "red"
	case regular >= maxSessions*3/4:
		valueColor = "amber"
	default:
		valueColor = "lime"
	}

	// Build colour-coded segments for the bottom line:
	//   "2/20"      — white  (key numbers)
	//   " users "   — blue   (label)
	//   "(18 free)" — status colour (lime/amber/red — matches top line)
	//   ", 1 bypass"— cyan   (bypass sessions, distinct but neutral)
	segs := []gudriver.Segment{
		{Text: fmt.Sprintf("%d/%d", regular, maxSessions), Color: "white"},
		{Text: " users ", Color: "blue"},
		{Text: fmt.Sprintf("(%d free)", free), Color: valueColor},
	}
	if bypassed > 0 {
		segs = append(segs,
			gudriver.Segment{Text: ", ", Color: valueColor},
			gudriver.Segment{Text: fmt.Sprintf("%d bypass", bypassed), Color: "cyan"},
		)
	}

	return monitorSlide{
		topLineSegs:   formatTopLineSegs("USER", "cyan", sessions, maxSessions, loc, showTime),
		valueSegments: segs,
		transition:    gudriver.TransitionFade,
	}
}

// buildTimeSlide returns a clock slide: top line "UTC" label + user count,
// bottom line HH:MM:SS in cyan.  Marked isClock=true so the sequencer
// refreshes it every second.
func buildTimeSlide(sessions *SessionManager, maxSessions int, loc *time.Location, showTime bool) monitorSlide {
	now := time.Now().UTC()
	return monitorSlide{
		topLineSegs:   formatTopLineSegs("UTC", "cyan", sessions, maxSessions, loc, showTime),
		value:         now.Format("15:04:05"),
		valueColor:    "cyan",
		isClock:       true,
		clockShowTime: showTime,
	}
}

// loadColor returns a colour for a load value relative to core count.
// ≥ cores = red, ≥ 75% cores = amber, otherwise lime.
func loadColor(load float64, cores int) string {
	if cores <= 0 {
		return "white"
	}
	switch {
	case load >= float64(cores):
		return "red"
	case load >= float64(cores)*0.75:
		return "amber"
	default:
		return "lime"
	}
}

// buildLoadSlide returns a slide showing load averages, colour-coded per value.
// Bottom line uses segments: 15m, 5m, 1m values in their own status colours,
// then core count in white — all compact with no redundant labels.
func buildLoadSlide(sessions *SessionManager, maxSessions int, loc *time.Location, showTime bool) monitorSlide {
	data := getSystemLoad()

	load15, _ := strconv.ParseFloat(fmt.Sprintf("%v", data["load_15min"]), 64)
	load5, _ := strconv.ParseFloat(fmt.Sprintf("%v", data["load_5min"]), 64)
	load1, _ := strconv.ParseFloat(fmt.Sprintf("%v", data["load_1min"]), 64)
	cores, _ := data["cpu_cores"].(int)

	// Build colour-coded segments: 15m, 5m, 1m values each in their own status colour, then core count in white.
	segs := []gudriver.Segment{
		{Text: fmt.Sprintf("%.2f ", load15), Color: loadColor(load15, cores)},
		{Text: fmt.Sprintf("%.2f ", load5), Color: loadColor(load5, cores)},
		{Text: fmt.Sprintf("%.2f", load1), Color: loadColor(load1, cores)},
	}
	if cores > 0 {
		segs = append(segs, gudriver.Segment{Text: fmt.Sprintf(" /%dc", cores), Color: "white"})
	}

	return monitorSlide{
		topLineSegs:   formatTopLineSegs("LOAD", "amber", sessions, maxSessions, loc, showTime),
		valueSegments: segs,
		transition:    gudriver.TransitionFade,
	}
}

// buildCPUTempSlide returns a slide showing CPU temperature, colour-coded.
// Returns nil if temperature is not available.
// Bottom line uses segments: temperature value in status colour, threshold in white.
func buildCPUTempSlide(sessions *SessionManager, maxSessions int, loc *time.Location, showTime bool) *monitorSlide {
	data := getSystemLoad()

	avail, _ := data["cpu_temp_available"].(bool)
	if !avail {
		return nil
	}

	tempC, _ := data["cpu_temp_c"].(float64)
	threshold, _ := data["cpu_temp_threshold_c"].(float64)
	tempStatus, _ := data["cpu_temp_status"].(string)
	color := statusColor(tempStatus)

	// Colour-coded segments: temperature in status colour, limit in white.
	segs := []gudriver.Segment{
		{Text: fmt.Sprintf("%.0fC", tempC), Color: color},
	}
	if threshold > 0 {
		segs = append(segs, gudriver.Segment{Text: fmt.Sprintf(" /%.0fC", threshold), Color: "white"})
	}

	return &monitorSlide{
		topLineSegs:   formatTopLineSegs("CPU", "orange", sessions, maxSessions, loc, showTime),
		valueSegments: segs,
		transition:    gudriver.TransitionFade,
	}
}

// buildPSKSlide returns a slide showing PSKReporter rank for the given callsign.
// Returns nil when no data is available or the callsign is not ranked.
func buildPSKSlide(psk *PSKRankFetcher, callsign string, sessions *SessionManager, maxSessions int, loc *time.Location, showTime bool) *monitorSlide {
	if psk == nil || callsign == "" {
		return nil
	}
	data := psk.Cached()
	if data == nil || data.Error != "" {
		return nil
	}

	reportRanks := computeCallsignRank(data.ReportResult, callsign)
	countryRanks := computeCallsignRank(data.CountryResult, callsign)

	allReport, hasReport := reportRanks["All"]
	allCountry, hasCountry := countryRanks["All"]

	if !hasReport && !hasCountry {
		return nil
	}

	// Build segments: rank label in white, daily count in blue.
	// e.g. ["#3 spots", " (120/day)  ", "#7 countries", " (45/day)", " (5m ago)"]
	var segs []gudriver.Segment
	if hasReport {
		segs = append(segs,
			gudriver.Segment{Text: fmt.Sprintf("#%d spots", allReport.Rank), Color: "white"},
			gudriver.Segment{Text: fmt.Sprintf(" (%d/day)", allReport.Day), Color: "blue"},
		)
	}
	if hasCountry {
		if hasReport {
			segs = append(segs, gudriver.Segment{Text: "  ", Color: "blue"})
		}
		segs = append(segs,
			gudriver.Segment{Text: fmt.Sprintf("#%d countries", allCountry.Rank), Color: "white"},
			gudriver.Segment{Text: fmt.Sprintf(" (%d/day)", allCountry.Day), Color: "blue"},
		)
	}
	if !data.FetchedAt.IsZero() {
		mins := int(time.Since(data.FetchedAt).Minutes())
		if mins > 0 {
			segs = append(segs, gudriver.Segment{Text: fmt.Sprintf(" (%dm ago)", mins), Color: "blue"})
		}
	}

	return &monitorSlide{
		topLineSegs:   formatTopLineSegs("PSKR", "purple", sessions, maxSessions, loc, showTime),
		valueSegments: segs,
		transition:    gudriver.TransitionFade,
	}
}

// buildWSPRSlide returns a slide showing WSPR Live receiver rank for the given callsign.
// Returns nil when no data is available or the callsign is not ranked.
// Shows rolling-24h rank and today's rank as coloured segments:
//
//	"#5 spots"     white  — rolling 24h rank + label
//	" (1.2k/24h)"  blue   — unique count
//	"  "           blue   — separator
//	"#12 today"    white  — today's rank + label
//	" (450)"       blue   — today's unique count
//	" (2h ago)"    blue   — data age
func buildWSPRSlide(wspr *WSPRRankFetcher, callsign string, sessions *SessionManager, maxSessions int, loc *time.Location, showTime bool) *monitorSlide {
	if wspr == nil || callsign == "" {
		return nil
	}
	data := wspr.Cached()
	if data == nil {
		return nil
	}

	// Extract rolling-24h rank
	r24 := filterWSPRRankWindowByCallsign(data.Rolling24h, callsign)
	today := filterWSPRRankWindowByCallsign(data.Today, callsign)

	has24 := len(r24.Data) > 0
	hasToday := len(today.Data) > 0
	if !has24 && !hasToday {
		return nil
	}

	// Compact count formatter: ≥1000 → "1.2k", otherwise plain integer.
	fmtUnique := func(n uint64) string {
		if n >= 1000 {
			return fmt.Sprintf("%.1fk", float64(n)/1000)
		}
		return fmt.Sprintf("%d", n)
	}

	var segs []gudriver.Segment
	if has24 {
		row := r24.Data[0]
		rank := row.OriginalRank
		if rank == 0 {
			rank = 1
		}
		segs = append(segs,
			gudriver.Segment{Text: fmt.Sprintf("#%d spots", rank), Color: "white"},
			gudriver.Segment{Text: fmt.Sprintf(" (%s/24h)", fmtUnique(row.Unique)), Color: "blue"},
		)
	}
	if hasToday {
		if has24 {
			segs = append(segs, gudriver.Segment{Text: "  ", Color: "blue"})
		}
		row := today.Data[0]
		rank := row.OriginalRank
		if rank == 0 {
			rank = 1
		}
		segs = append(segs,
			gudriver.Segment{Text: fmt.Sprintf("#%d today", rank), Color: "white"},
			gudriver.Segment{Text: fmt.Sprintf(" (%s)", fmtUnique(row.Unique)), Color: "blue"},
		)
	}
	// Data age — use the rolling-24h fetch time if available, else today's.
	var fetchedAt time.Time
	if has24 && !data.Rolling24h.FetchedAt.IsZero() {
		fetchedAt = data.Rolling24h.FetchedAt
	} else if hasToday && !data.Today.FetchedAt.IsZero() {
		fetchedAt = data.Today.FetchedAt
	}
	if !fetchedAt.IsZero() {
		mins := int(time.Since(fetchedAt).Minutes())
		if mins >= 60 {
			segs = append(segs, gudriver.Segment{Text: fmt.Sprintf(" (%dh ago)", mins/60), Color: "blue"})
		} else if mins > 0 {
			segs = append(segs, gudriver.Segment{Text: fmt.Sprintf(" (%dm ago)", mins), Color: "blue"})
		}
	}

	return &monitorSlide{
		topLineSegs:   formatTopLineSegs("WSPR", "magenta", sessions, maxSessions, loc, showTime),
		valueSegments: segs,
		transition:    gudriver.TransitionFade,
	}
}

// ─── Slide sequencer ──────────────────────────────────────────────────────────

// buildRBNSlide returns a slide showing RBN skimmer rank and frequency skew (ppm).
// Returns nil when rbnStore is nil, or the callsign is not found in either dataset.
// Uses cwCallsign falling back to callsign (receiver callsign), same as the Telegram bot.
//
// Bottom line segments:
//
//	"#5"          white  — rank among all skimmers
//	" of 120"     blue   — total skimmer count
//	"  "          blue   — separator
//	"+0.3ppm"     lime/amber/red — skew colour-coded by magnitude
//	" (80 sp)"    blue   — spot count used for skew measurement
//
// Skew colour: lime if |ppm| < 1.0, amber if < 3.0, red if ≥ 3.0.
// PPM is derived from CorrectionFactor: ppm = (CorrectionFactor - 1) × 1e6.
func buildRBNSlide(rbnStore *RBNDataStore, cwCallsign, callsign string, sessions *SessionManager, maxSessions int, loc *time.Location, showTime bool) *monitorSlide {
	if rbnStore == nil {
		return nil
	}

	// Resolve callsign: prefer CW skimmer callsign, fall back to receiver callsign.
	cs := strings.ToUpper(strings.TrimSpace(cwCallsign))
	if cs == "" {
		cs = strings.ToUpper(strings.TrimSpace(callsign))
	}
	if cs == "" {
		return nil
	}

	rbnStore.mu.RLock()
	skewEntry, hasSkew := rbnStore.skewData[cs]
	statsEntry, hasStats := rbnStore.statsData[cs]
	totalSkimmers := len(rbnStore.statsData)
	// Compute rank: sort all stats entries by spot count descending, find position.
	var rank int
	if hasStats && totalSkimmers > 0 {
		type rankEntry struct {
			callsign  string
			spotCount int
		}
		all := make([]rankEntry, 0, totalSkimmers)
		for k, v := range rbnStore.statsData {
			all = append(all, rankEntry{k, v.SpotCount})
		}
		sort.Slice(all, func(i, j int) bool {
			if all[i].spotCount != all[j].spotCount {
				return all[i].spotCount > all[j].spotCount
			}
			return all[i].callsign < all[j].callsign
		})
		for idx, re := range all {
			if re.callsign == cs {
				rank = idx + 1
				break
			}
		}
	}
	rbnStore.mu.RUnlock()

	if !hasSkew && !hasStats {
		return nil
	}

	var segs []gudriver.Segment

	// Rank segment (only when stats available)
	if hasStats && rank > 0 {
		segs = append(segs,
			gudriver.Segment{Text: fmt.Sprintf("#%d", rank), Color: "white"},
			gudriver.Segment{Text: fmt.Sprintf(" of %d", totalSkimmers), Color: "blue"},
		)
		_ = statsEntry // spot count shown via skew entry below
	}

	// Skew segment (only when skew available)
	if hasSkew {
		ppm := (skewEntry.CorrectionFactor - 1) * 1e6
		var skewColor string
		absPPM := ppm
		if absPPM < 0 {
			absPPM = -absPPM
		}
		switch {
		case absPPM < 1.0:
			skewColor = "lime"
		case absPPM < 3.0:
			skewColor = "amber"
		default:
			skewColor = "red"
		}
		sign := "+"
		if ppm < 0 {
			sign = ""
		}
		if len(segs) > 0 {
			segs = append(segs, gudriver.Segment{Text: "  ", Color: "blue"})
		}
		segs = append(segs,
			gudriver.Segment{Text: fmt.Sprintf("%s%.2fppm", sign, ppm), Color: skewColor},
			gudriver.Segment{Text: fmt.Sprintf(" (%d sp)", skewEntry.Spots), Color: "blue"},
		)
	}

	return &monitorSlide{
		topLineSegs:   formatTopLineSegs("RBN", "yellow", sessions, maxSessions, loc, showTime),
		valueSegments: segs,
		transition:    gudriver.TransitionFade,
	}
}

// propQualityColor maps a PropagationQuality string to a display colour.
func propQualityColor(quality string) string {
	switch strings.ToLower(quality) {
	case "excellent", "good":
		return "lime"
	case "fair":
		return "amber"
	case "poor":
		return "red"
	default:
		return "white"
	}
}

// buildSpaceWeatherSlide returns a slide showing space weather conditions.
// Returns nil when swm is nil or no data is available.
//
// Top line: "SPCE" in blue, user count in capacity colour.
// Bottom line segments (scrolling):
//
//	"Excellent"   lime/amber/red — PropagationQuality
//	"  "          blue           — separator
//	"K:5"         white          — K-index
//	" A:3"        white          — A-index
//	" Flux:142"   white          — Solar flux (rounded to integer)
func buildSpaceWeatherSlide(swm *SpaceWeatherMonitor, sessions *SessionManager, maxSessions int, loc *time.Location, showTime bool) *monitorSlide {
	if swm == nil {
		return nil
	}
	data := swm.GetData()
	if data == nil {
		return nil
	}

	qualColor := propQualityColor(data.PropagationQuality)
	quality := data.PropagationQuality
	if quality == "" {
		quality = "Unknown"
	}

	segs := []gudriver.Segment{
		{Text: quality, Color: qualColor},
		{Text: "  ", Color: "blue"},
		{Text: fmt.Sprintf("K:%d", data.KIndex), Color: "white"},
		{Text: fmt.Sprintf(" A:%d", data.AIndex), Color: "white"},
		{Text: fmt.Sprintf(" Flux:%d", int(data.SolarFlux+0.5)), Color: "white"},
	}

	return &monitorSlide{
		topLineSegs:   formatTopLineSegs("SPCE", "blue", sessions, maxSessions, loc, showTime),
		valueSegments: segs,
		transition:    gudriver.TransitionFade,
	}
}

// owmWeatherData is a minimal subset of the OpenWeatherMap current-weather JSON
// returned by the instance reporter and cached by WeatherService.
type owmWeatherData struct {
	Weather []struct {
		Main        string `json:"main"`        // e.g. "Rain", "Clear", "Clouds"
		Description string `json:"description"` // e.g. "light rain"
	} `json:"weather"`
	Main struct {
		Temp      float64 `json:"temp"`       // °C
		FeelsLike float64 `json:"feels_like"` // °C
		Humidity  int     `json:"humidity"`   // %
	} `json:"main"`
	Wind struct {
		Speed float64 `json:"speed"` // m/s
	} `json:"wind"`
}

// weatherConditionColor returns a colour for the OWM weather main condition string.
func weatherConditionColor(main string) string {
	switch strings.ToLower(main) {
	case "thunderstorm":
		return "red"
	case "drizzle", "rain":
		return "blue"
	case "snow":
		return "cyan"
	case "clear":
		return "amber"
	default: // clouds, mist, fog, haze, smoke, dust, sand, ash, squall, tornado
		return "white"
	}
}

// weatherTempColor returns a colour for a temperature in °C.
func weatherTempColor(tempC float64) string {
	switch {
	case tempC >= 30:
		return "red"
	case tempC >= 20:
		return "amber"
	case tempC >= 10:
		return "lime"
	default:
		return "cyan"
	}
}

// buildWeatherSlide returns a slide showing local weather from the WeatherService cache.
// Returns nil when ws is nil or no data has been cached yet.
//
// Top line:  "WTHR" (green) + user count (capacity colour)
// Bottom:    Condition  Temp°C  H:humidity%  W:wind km/h
func buildWeatherSlide(ws *WeatherService, sessions *SessionManager, maxSessions int, loc *time.Location, showTime bool) *monitorSlide {
	if ws == nil {
		return nil
	}
	raw, _ := ws.GetCached()
	if raw == nil {
		return nil
	}

	var d owmWeatherData
	if err := json.Unmarshal(raw, &d); err != nil {
		return nil
	}
	if len(d.Weather) == 0 {
		return nil
	}

	condition := d.Weather[0].Main
	condColor := weatherConditionColor(condition)
	tempColor := weatherTempColor(d.Main.Temp)

	segs := []gudriver.Segment{
		{Text: condition + " ", Color: condColor},
		{Text: fmt.Sprintf("%.0f°C ", d.Main.Temp), Color: tempColor},
		{Text: fmt.Sprintf("H:%d%% ", d.Main.Humidity), Color: "white"},
		{Text: fmt.Sprintf("W:%dkm/h", int(d.Wind.Speed*3.6)), Color: "white"},
	}

	return &monitorSlide{
		topLineSegs:   formatTopLineSegs("WTHR", "green", sessions, maxSessions, loc, showTime),
		valueSegments: segs,
		transition:    gudriver.TransitionFade,
	}
}

// buildGPSDOSlide returns a slide showing Leo Bodnar GPSDO status.
// Returns nil when gpsdoMonitor is nil, the container is unreachable (snapshot nil),
// or the USB HID device is not physically present (Device == "").
//
// Top line:  "GPSDO" in cyan + user count (capacity colour)
// Bottom line segments (scrolling):
//
//	"GPS:"      white  — label
//	"OK"/"FAIL" lime/red — GPSLock
//	"  PLL:"    white
//	"OK"/"FAIL" lime/red — PLLLock
//	"  Ant:"    white
//	"OK"/"FAIL" lime/red — AntennaOK
//	"  Out:"    white
//	"OK"/"FAIL" lime/red — Output1Enabled
//	"  "        white
//	"27MHz"     the output frequency: lime when it is the one this receiver
//	            takes (27 MHz RX888, 10 MHz Hermes-Lite 2), red otherwise
//	"  Sats:"   white  — only when GPS telemetry available
//	"N"         white  — SatsUsed
func buildGPSDOSlide(gpsdoMonitor *GPSDOMonitor, sessions *SessionManager, maxSessions int, loc *time.Location, showTime bool) *monitorSlide {
	if gpsdoMonitor == nil {
		return nil
	}
	snapshot := gpsdoMonitor.GetSnapshot()
	if snapshot == nil || snapshot.Device == "" || snapshot.DeviceStatus == nil {
		return nil
	}
	ds := snapshot.DeviceStatus

	okFail := func(ok bool) (string, string) {
		if ok {
			return "OK", "lime"
		}
		return "FAIL", "red"
	}

	gpsText, gpsColor := okFail(ds.GPSLock)
	pllText, pllColor := okFail(ds.PLLLock)
	antText, antColor := okFail(ds.AntennaOK)
	outText, outColor := okFail(ds.Output1Enabled)

	freqMHz := int((ds.FrequencyHz + 500_000) / 1_000_000)
	freqText := fmt.Sprintf("%dMHz", freqMHz)
	freqColor := "red"
	if ds.FrequencyHz == gpsdoExpectedFrequencyHz() {
		freqColor = "lime"
	}

	segs := []gudriver.Segment{
		{Text: "GPS:", Color: "white"},
		{Text: gpsText, Color: gpsColor},
		{Text: "  PLL:", Color: "white"},
		{Text: pllText, Color: pllColor},
		{Text: "  Ant:", Color: "white"},
		{Text: antText, Color: antColor},
		{Text: "  Out:", Color: "white"},
		{Text: outText, Color: outColor},
		{Text: "  ", Color: "white"},
		{Text: freqText, Color: freqColor},
	}

	if gps := snapshot.GPS; gps != nil {
		segs = append(segs,
			gudriver.Segment{Text: "  Sats:", Color: "white"},
			gudriver.Segment{Text: fmt.Sprintf("%d", gps.SatsUsed), Color: "white"},
		)
	}

	return &monitorSlide{
		topLineSegs:   formatTopLineSegs("GPSD", "cyan", sessions, maxSessions, loc, showTime),
		valueSegments: segs,
		transition:    gudriver.TransitionFade,
	}
}

// netKbpsFormat formats a kbps integer as "X.XX Mbps" when ≥ 1000, else "X kbps".
// Used by buildNetworkSlide and any other display code that needs throughput formatting.
func netKbpsFormat(kbps int) string {
	if kbps >= 1000 {
		return fmt.Sprintf("%.2f Mbps", float64(kbps)/1000.0)
	}
	return fmt.Sprintf("%d kbps", kbps)
}

// buildNetworkSlide returns a slide showing total and public network throughput.
// Returns nil when sessions is nil.
//
// Top line:  "NET" in blue + user count (capacity colour)
// Bottom line segments:
//
//	"Total:"   cyan  — label
//	"X.XX Mbps" white — total throughput (audio + waterfall + DX across all users)
//	"  Public:" cyan  — label
//	"X.XX Mbps" white — public-IP users only (non-local, non-LAN)
//
// Sessions are grouped by user_session_id (fallback: client_ip), matching the
// admin sessions tab Network Summary panel logic exactly.
func buildNetworkSlide(sessions *SessionManager, maxSessions int, loc *time.Location, showTime bool) *monitorSlide {
	if sessions == nil {
		return nil
	}

	// isLocalIP: Docker-internal 172.20.0.0/24
	isLocalIP := func(ip string) bool {
		return strings.HasPrefix(ip, "172.20.0.")
	}

	// isLANIP: RFC 1918 / loopback, excluding 172.20.0.0/24
	isLANIP := func(ip string) bool {
		if isLocalIP(ip) {
			return false
		}
		if strings.HasPrefix(ip, "127.") || ip == "::1" {
			return true
		}
		if strings.HasPrefix(ip, "10.") {
			return true
		}
		if strings.HasPrefix(ip, "192.168.") {
			return true
		}
		if strings.HasPrefix(ip, "172.") {
			parts := strings.SplitN(ip, ".", 3)
			if len(parts) >= 2 {
				var second int
				fmt.Sscanf(parts[1], "%d", &second)
				if second >= 16 && second <= 31 {
					return true
				}
			}
		}
		if len(ip) >= 2 {
			prefix := strings.ToLower(ip[:2])
			if prefix == "fc" || prefix == "fd" {
				return true
			}
		}
		return false
	}

	type userGroup struct {
		clientIP      string
		audioKbps     int
		waterfallKbps int
		dxclusterKbps int
		hasAudio      bool
		hasSpectrum   bool
		hasDXKbps     bool
		hasAudioMeta  bool
	}
	groupMap := make(map[string]*userGroup)

	for _, s := range sessions.GetAllSessionsInfo() {
		isInternal, _ := s["is_internal"].(bool)
		if isInternal {
			continue
		}
		userSessionID, _ := s["user_session_id"].(string)
		clientIP, _ := s["client_ip"].(string)
		key := userSessionID
		if key == "" {
			key = clientIP
		}
		if key == "" {
			continue
		}

		g, exists := groupMap[key]
		if !exists {
			g = &userGroup{}
			groupMap[key] = g
		}

		isSpectrum, _ := s["is_spectrum"].(bool)
		if isSpectrum {
			if !g.hasSpectrum {
				wf, _ := s["waterfall_kbps"].(int)
				g.waterfallKbps = wf
				g.hasSpectrum = true
			}
			if !g.hasAudioMeta && g.clientIP == "" {
				g.clientIP = clientIP
			}
		} else {
			if !g.hasAudio {
				audio, _ := s["audio_kbps"].(int)
				g.audioKbps = audio
				g.hasAudio = true
			}
			if !g.hasAudioMeta {
				g.clientIP = clientIP
				g.hasAudioMeta = true
			}
		}
		if !g.hasDXKbps {
			if dxVal, ok := s["dxcluster_kbps"]; ok {
				dx, _ := dxVal.(int)
				g.dxclusterKbps = dx
				g.hasDXKbps = true
			}
		}
	}

	var totalKbps, publicKbps int
	for _, g := range groupMap {
		sum := g.audioKbps + g.waterfallKbps + g.dxclusterKbps
		totalKbps += sum
		if !isLocalIP(g.clientIP) && !isLANIP(g.clientIP) {
			publicKbps += sum
		}
	}

	segs := []gudriver.Segment{
		{Text: "Total:", Color: "cyan"},
		{Text: netKbpsFormat(totalKbps), Color: "white"},
		{Text: "  Public:", Color: "cyan"},
		{Text: netKbpsFormat(publicKbps), Color: "white"},
	}

	return &monitorSlide{
		topLineSegs:   formatTopLineSegs("NET", "blue", sessions, maxSessions, loc, showTime),
		valueSegments: segs,
		transition:    gudriver.TransitionFade,
	}
}

// buildChatSlide returns a slide showing the number of active live-chat users.
// Returns nil when dxWsHandler is nil, chat is disabled, or no one is currently
// in chat — the card is simply omitted from the rotation in that case.
//
// Top line:  "CHAT" in lime + session user count (capacity colour)
// Bottom line segments:
//
//	"N"        lime/amber/red — active chat user count, colour-coded against
//	                            the configured chat max_users (lime = plenty of
//	                            room, amber ≥75% full, red at/over the limit;
//	                            plain lime when no max is configured)
//	" in chat" cyan           — label, matching the cyan used for chat
//	                            usernames/messages elsewhere in the protocol
func buildChatSlide(dxWsHandler *DXClusterWebSocketHandler, maxChatUsers int, sessions *SessionManager, maxSessions int, loc *time.Location, showTime bool) *monitorSlide {
	if dxWsHandler == nil {
		return nil
	}
	chatUsers := dxWsHandler.GetChatUserCount()
	if chatUsers <= 0 {
		return nil
	}

	countColor := "lime"
	if maxChatUsers > 0 {
		switch {
		case chatUsers >= maxChatUsers:
			countColor = "red"
		case chatUsers >= maxChatUsers*3/4:
			countColor = "amber"
		}
	}

	segs := []gudriver.Segment{
		{Text: fmt.Sprintf("%d", chatUsers), Color: countColor},
		{Text: " in chat", Color: "cyan"},
	}

	return &monitorSlide{
		topLineSegs:     formatTopLineSegs("CHAT", "lime", sessions, maxSessions, loc, showTime),
		valueSegments:   segs,
		transition:      gudriver.TransitionFade,
		displayDuration: 6 * time.Second,
	}
}

// collectSlides assembles the full ordered list of slides for one rotation.
// startIdx is the current slide index at the start of this rotation — used to
// alternate the top-right corner between user count and local time per slide.
func collectSlides(sessions *SessionManager, nfm *NoiseFloorMonitor, psk *PSKRankFetcher, wspr *WSPRRankFetcher, rbnStore *RBNDataStore, cwCallsign, callsign string, maxSessions int, swm *SpaceWeatherMonitor, weather *WeatherService, rotctl *RotctlAPIHandler, antSwitch *AntSwitchHandler, gpsdoMonitor *GPSDOMonitor, dxWsHandler *DXClusterWebSocketHandler, maxChatUsers int, loc *time.Location, startIdx int) []monitorSlide {
	var slides []monitorSlide

	// Helper: returns true when this rotation should show local time in the
	// top-right corner instead of the user count.  sendNext rebuilds the list
	// and displays exactly ONE slide per tick (the slide at position startIdx),
	// then increments startIdx.  So the choice depends only on startIdx's parity,
	// NOT on the position i within the list: the displayed slide sits at
	// i == startIdx, so the old (startIdx+i)%2 evaluated to (2*startIdx)%2 == 0
	// every time — always user count, never time.  Ignoring i makes every slide
	// in this build agree; since only the startIdx-th is shown, consecutive
	// on-screen slides alternate correctly as startIdx increments.
	showTimeFor := func(_ int) bool { return startIdx%2 == 1 }

	// 1. UTC clock — top line "UTC" label + user count, bottom line HH:MM:SS
	slides = append(slides, buildTimeSlide(sessions, maxSessions, loc, showTimeFor(len(slides))))

	// 2. Users
	slides = append(slides, buildUsersSlide(sessions, maxSessions, loc, showTimeFor(len(slides))))

	// 3. Load average
	slides = append(slides, buildLoadSlide(sessions, maxSessions, loc, showTimeFor(len(slides))))

	// 4. CPU temperature (optional — omitted if not available)
	if s := buildCPUTempSlide(sessions, maxSessions, loc, showTimeFor(len(slides))); s != nil {
		slides = append(slides, *s)
	}

	// 5. Network throughput (Total + Public)
	if s := buildNetworkSlide(sessions, maxSessions, loc, showTimeFor(len(slides))); s != nil {
		slides = append(slides, *s)
	}

	// 6. GPSDO status (optional — omitted when monitor not wired, container unreachable, or device absent)
	if s := buildGPSDOSlide(gpsdoMonitor, sessions, maxSessions, loc, showTimeFor(len(slides))); s != nil {
		slides = append(slides, *s)
	}

	// 7. PSK Reporter rank (optional — omitted if fetcher not wired or callsign not ranked)
	if s := buildPSKSlide(psk, callsign, sessions, maxSessions, loc, showTimeFor(len(slides))); s != nil {
		slides = append(slides, *s)
	}

	// 7. WSPR Live rank (optional — omitted if fetcher not wired or callsign not ranked)
	if s := buildWSPRSlide(wspr, callsign, sessions, maxSessions, loc, showTimeFor(len(slides))); s != nil {
		slides = append(slides, *s)
	}

	// 8. RBN skimmer rank and frequency skew (optional — omitted if store not wired or callsign not found)
	if s := buildRBNSlide(rbnStore, cwCallsign, callsign, sessions, maxSessions, loc, showTimeFor(len(slides))); s != nil {
		slides = append(slides, *s)
	}

	// 9. Space weather (optional — omitted when monitor not wired or no data available)
	if s := buildSpaceWeatherSlide(swm, sessions, maxSessions, loc, showTimeFor(len(slides))); s != nil {
		slides = append(slides, *s)
	}

	// 10. Local weather (optional — omitted when WeatherService not wired or no data cached)
	if s := buildWeatherSlide(weather, sessions, maxSessions, loc, showTimeFor(len(slides))); s != nil {
		slides = append(slides, *s)
	}

	// 11. Rotator azimuth (optional — omitted when rotctl not enabled or not connected)
	if s := buildRotatorSlide(rotctl, sessions, maxSessions, loc, showTimeFor(len(slides))); s != nil {
		slides = append(slides, *s)
	}

	// 12. Antenna switch active port (optional — omitted when ant switch not enabled)
	if s := buildAntSwitchSlide(antSwitch, sessions, maxSessions, loc, showTimeFor(len(slides))); s != nil {
		slides = append(slides, *s)
	}

	// 13. Live chat user count (optional — omitted when chat disabled or empty)
	if s := buildChatSlide(dxWsHandler, maxChatUsers, sessions, maxSessions, loc, showTimeFor(len(slides))); s != nil {
		slides = append(slides, *s)
	}

	// 14. Band conditions — one or two pages, 3 bands per line, each coloured.
	slides = append(slides, buildBandConditionsSlides(nfm)...)

	return slides
}

// buildRotatorSlide returns a slide showing the current rotator azimuth.
// Returns nil when rotctl is nil or not connected.
// The azimuth value is white when stopped, amber when moving.
// Duration is 6s (short — the value rarely needs long display time).
func buildRotatorSlide(rotctl *RotctlAPIHandler, sessions *SessionManager, maxSessions int, loc *time.Location, showTime bool) *monitorSlide {
	if rotctl == nil {
		return nil
	}
	if !rotctl.controller.client.IsConnected() {
		return nil
	}
	state := rotctl.controller.GetState()
	if state.Position == nil {
		return nil
	}

	az := int(state.Position.Azimuth + 0.5) // round to nearest degree
	azColor := "white"
	if state.Moving {
		azColor = "amber"
	}

	return &monitorSlide{
		topLineSegs:     formatTopLineSegs("ROT", "gold", sessions, maxSessions, loc, showTime),
		valueSegments:   []gudriver.Segment{{Text: fmt.Sprintf("%d°", az), Color: azColor}},
		transition:      gudriver.TransitionFade,
		displayDuration: 6 * time.Second,
	}
}

// buildAntSwitchSlide returns a slide showing the active antenna switch port label.
// Returns nil when antSwitch is nil.
// Duration is 6s.
func buildAntSwitchSlide(antSwitch *AntSwitchHandler, sessions *SessionManager, maxSessions int, loc *time.Location, showTime bool) *monitorSlide {
	if antSwitch == nil {
		return nil
	}
	state := antSwitch.getState()

	var segs []gudriver.Segment
	if state.Grounded {
		segs = []gudriver.Segment{{Text: "GROUND", Color: "amber"}}
	} else if len(state.Selected) == 0 {
		return nil // no active port — skip slide
	} else {
		// Build label(s) for all active ports
		labels := make([]string, 0, len(state.Selected))
		for _, n := range state.Selected {
			labels = append(labels, antSwitch.antennaLabel(n))
		}
		segs = []gudriver.Segment{{Text: strings.Join(labels, ", "), Color: "white"}}
	}

	return &monitorSlide{
		topLineSegs:     formatTopLineSegs("ANT", "pink", sessions, maxSessions, loc, showTime),
		valueSegments:   segs,
		transition:      gudriver.TransitionFade,
		displayDuration: 6 * time.Second,
	}
}

// buildBandConditionsSlides returns one or two slides showing all non-POOR bands
// with per-band colour coding.  Bands are sorted descending by wavelength
// (80m before 40m before 20m) so lower bands appear first.
//
// Layout: 3 bands per line (fits in 53 px without scrolling), 2 lines per slide.
// If more than 6 bands qualify, a second slide is produced.
// Each band label is the numeric part only (e.g. "80 " not "80M ").
func buildBandConditionsSlides(nfm *NoiseFloorMonitor) []monitorSlide {
	if nfm == nil {
		return nil
	}
	measurements := nfm.GetLatestMeasurements()
	if len(measurements) == 0 {
		return nil
	}

	// Collect qualifying bands sorted by name (lexicographic gives 10m < 160m < 20m
	// which is wrong for display; we sort by numeric wavelength descending instead).
	type bandEntry struct {
		label string // e.g. "80 "
		color string // lime / amber
	}

	// Parse numeric value from band name for sorting (e.g. "80m" → 80).
	bandNum := func(b string) int {
		n := 0
		for _, c := range b {
			if c >= '0' && c <= '9' {
				n = n*10 + int(c-'0')
			} else {
				break
			}
		}
		return n
	}

	// Sort band names descending by wavelength (highest number = lowest freq first).
	allBands := make([]string, 0, len(measurements))
	for b := range measurements {
		allBands = append(allBands, b)
	}
	sort.Slice(allBands, func(i, j int) bool {
		return bandNum(allBands[i]) > bandNum(allBands[j])
	})

	var entries []bandEntry
	for _, band := range allBands {
		m := measurements[band]
		if m == nil {
			continue
		}
		if time.Since(m.Timestamp) > 10*time.Minute {
			continue
		}
		if m.FT8SNR <= 0 {
			continue
		}
		quality := BandSNRQuality(m.FT8SNR)
		if quality == "POOR" {
			continue
		}
		// Strip "m" suffix for compact label: "80m" → "80 "
		label := strings.TrimSuffix(strings.ToUpper(band), "M") + " "
		color := BandSNRColor(quality)
		entries = append(entries, bandEntry{label: label, color: color})
	}

	if len(entries) == 0 {
		return nil
	}

	// Pack entries into pages: monitorBandsPerLine per top line, up to
	// monitorBandsPerLineMax per bottom line.  When the overflow after a full
	// page would fit on the bottom line of that page (i.e. ≤ monitorBandsPerLineMax
	// entries remain), absorb them rather than emitting a wasteful extra slide.
	var slides []monitorSlide
	i := 0
	for i < len(entries) {
		// Top line: always monitorBandsPerLine bands (or fewer at end).
		topEnd := i + monitorBandsPerLine
		if topEnd > len(entries) {
			topEnd = len(entries)
		}
		topPage := entries[i:topEnd]

		// Bottom line: start after the top line.
		botStart := topEnd
		botEnd := botStart + monitorBandsPerLine

		// If extending the bottom line to monitorBandsPerLineMax would absorb
		// all remaining entries (avoiding an extra slide), allow it.
		remaining := len(entries) - botStart
		if remaining > monitorBandsPerLine && remaining <= monitorBandsPerLineMax {
			botEnd = botStart + remaining
		}
		if botEnd > len(entries) {
			botEnd = len(entries)
		}

		topSegs := make([]gudriver.Segment, len(topPage))
		for j, e := range topPage {
			topSegs[j] = gudriver.Segment{Text: e.label, Color: e.color}
		}
		var botSegs []gudriver.Segment
		if botStart < len(entries) {
			botPage := entries[botStart:botEnd]
			botSegs = make([]gudriver.Segment, len(botPage))
			for j, e := range botPage {
				botSegs[j] = gudriver.Segment{Text: e.label, Color: e.color}
			}
		}

		slides = append(slides, monitorSlide{
			topSegments:     topSegs,
			valueSegments:   botSegs,
			transition:      gudriver.TransitionFade,
			displayDuration: monitorBandSlideDuration,
		})
		i = botEnd
	}
	return slides
}

// ─── Display sender ───────────────────────────────────────────────────────────

// slideLabel returns a human-readable identifier for a slide, used in log messages.
// It extracts the first segment text from whichever label field is populated,
// falling back to slide.topLine (which is usually empty for modern slides).
func (s monitorSlide) slideLabel() string {
	if len(s.topLineSegs) > 0 {
		return strings.TrimSpace(s.topLineSegs[0].Text)
	}
	if len(s.topSegments) > 0 {
		return strings.TrimSpace(s.topSegments[0].Text)
	}
	if s.topLine != "" {
		return s.topLine
	}
	return "(unknown)"
}

// sendSlide pushes a single slide to the display.
// The transition defaults to TransitionCut (instantaneous) unless slide.transition
// is set explicitly — use TransitionFade for slide-to-slide transitions.
//
// All slides use duration="forever": the Go server controls timing by sending
// the next slide before the current one would expire, eliminating the blank-screen
// gap that occurs when the firmware auto-expires a timed message.
//
// On error, the JSON payload that was attempted is logged alongside the error
// to aid diagnosis of firmware validation failures.
func sendSlide(client *gudriver.Client, slide monitorSlide) (gudriver.DisplayCommand, error) {
	transition := slide.transition
	if transition == "" {
		transition = gudriver.TransitionCut
	}

	// ── Clock / single-line layout ────────────────────────────────────────────
	if slide.singleLine {
		cmd := gudriver.DisplayCommand{
			ID:         monitorMessageID,
			Priority:   monitorPriority,
			Duration:   gudriver.DurationForever(),
			Transition: transition,
			Lines: []gudriver.DisplayLine{
				{
					Text:   slide.value,
					Color:  slide.valueColor,
					Size:   1,
					Effect: gudriver.EffectStatic,
					Align:  gudriver.AlignCenter,
					Y:      "middle",
				},
			},
		}
		_, err := client.Display(cmd)
		return cmd, err
	}

	// ── Dual-segment layout (band conditions with both tiers) ─────────────────
	if len(slide.topSegments) > 0 {
		topLine := gudriver.DisplayLine{
			Segments:    slide.topSegments,
			Size:        1,
			Effect:      gudriver.EffectAuto,
			Y:           "top",
			ScrollSpeed: monitorScrollSpeed,
			ScrollPause: monitorScrollPause,
			ScrollLoop:  false,
			ScrollStart: gudriver.ScrollStartLeft,
		}
		lines := []gudriver.DisplayLine{topLine}
		if len(slide.valueSegments) > 0 {
			// Only include the bottom line when there is content for it.
			// SanitizeText strips whitespace so a blank Text sentinel would be
			// omitted by omitempty, causing a firmware 422 validation error.
			lines = append(lines, gudriver.DisplayLine{
				Segments:    slide.valueSegments,
				Size:        1,
				Effect:      gudriver.EffectAuto,
				Y:           "bottom",
				ScrollSpeed: monitorScrollSpeed,
				ScrollPause: monitorScrollPause,
				ScrollLoop:  true,
				ScrollStart: gudriver.ScrollStartLeft,
			})
		}
		cmd := gudriver.DisplayCommand{
			ID:         monitorMessageID,
			Priority:   monitorPriority,
			Duration:   gudriver.DurationForever(),
			Transition: transition,
			Lines:      lines,
		}
		_, err := client.Display(cmd)
		return cmd, err
	}

	// ── Standard two-line layout ──────────────────────────────────────────────
	bottomLine := gudriver.DisplayLine{
		Size:        1,
		Effect:      gudriver.EffectAuto,
		Y:           "bottom",
		ScrollSpeed: monitorScrollSpeed,
		ScrollPause: monitorScrollPause,
		ScrollLoop:  true,
		ScrollStart: gudriver.ScrollStartLeft,
	}
	if len(slide.valueSegments) > 0 {
		bottomLine.Segments = slide.valueSegments
	} else {
		bottomLine.Text = slide.value
		bottomLine.Color = slide.valueColor
	}

	// Top line: use segments when available (coloured label + capacity-coloured count),
	// otherwise fall back to plain text with a single topColor.
	topLine := gudriver.DisplayLine{
		Size:   1,
		Effect: gudriver.EffectStatic,
		Align:  gudriver.AlignLeft,
		Y:      "top",
	}
	if len(slide.topLineSegs) > 0 {
		topLine.Segments = slide.topLineSegs
	} else {
		topLine.Text = slide.topLine
		topLine.Color = slide.topColor
	}

	cmd := gudriver.DisplayCommand{
		ID:         monitorMessageID,
		Priority:   monitorPriority,
		Duration:   gudriver.DurationForever(),
		Transition: transition,
		Lines:      []gudriver.DisplayLine{topLine, bottomLine},
	}

	_, err := client.Display(cmd)
	return cmd, err
}

// ─── MonitorDisplay ───────────────────────────────────────────────────────────

// MonitorDisplay drives the LED matrix display with cycling metric slides.
type MonitorDisplay struct {
	client       *gudriver.Client
	displayURL   string // stored for log messages
	sessions     *SessionManager
	nfm          *NoiseFloorMonitor
	pskRank      *PSKRankFetcher
	wsprRank     *WSPRRankFetcher     // nil if WSPR rank not enabled
	rbnStore     *RBNDataStore        // nil if RBN not enabled
	swm          *SpaceWeatherMonitor // nil if space weather not enabled
	weather      *WeatherService      // nil if weather service not wired
	cwCallsign   string               // CW skimmer callsign for RBN lookup (may be empty)
	callsign     string               // receiver callsign for PSK/WSPR rank lookup
	maxSessions  int
	loc          *time.Location             // server local timezone for top-right time display
	rotctl       *RotctlAPIHandler          // nil if rotator not enabled
	antSwitch    *AntSwitchHandler          // nil if antenna switch not enabled
	gpsdoMonitor *GPSDOMonitor              // nil if GPSDO not enabled
	dxWsHandler  *DXClusterWebSocketHandler // nil if chat not wired
	maxChatUsers int                        // configured chat.max_users (0 = unlimited)
	cancel       context.CancelFunc
}

// NewMonitorDisplay creates a MonitorDisplay from the given config.
// Returns nil (with no error) when config.MonitorDisplay.Enabled is false.
//
// psk and wspr may be nil — their rank slides are simply omitted when no fetcher is wired.
// rbnStore may be nil — RBN slide is omitted when not wired.
// swm may be nil — space weather slide is omitted when not wired.
// weather may be nil — local weather slide is omitted when not wired or no data cached.
// cwCallsign is the CW skimmer callsign for RBN lookups; falls back to callsign when empty.
// callsign is the receiver callsign used for PSK/WSPR rank lookups (e.g. config.Decoder.ReceiverCallsign).
// rotctl and antSwitch may be nil — their slides are omitted when not wired.
// gpsdoMonitor may be nil — GPSDO slide is omitted when not wired or device absent.
// dxWsHandler may be nil — the chat user-count slide is omitted when not wired, chat is
// disabled, or no one is currently in chat.
func NewMonitorDisplay(cfg *Config, sessions *SessionManager, nfm *NoiseFloorMonitor, psk *PSKRankFetcher, wspr *WSPRRankFetcher, rbnStore *RBNDataStore, swm *SpaceWeatherMonitor, weather *WeatherService, cwCallsign, callsign string, rotctl *RotctlAPIHandler, antSwitch *AntSwitchHandler, gpsdoMonitor *GPSDOMonitor, dxWsHandler *DXClusterWebSocketHandler) *MonitorDisplay {
	if !cfg.MonitorDisplay.Enabled {
		return nil
	}
	if cfg.MonitorDisplay.URL == "" {
		log.Printf("[MonitorDisplay] No URL configured — display disabled")
		return nil
	}

	opts := []gudriver.Option{
		gudriver.WithUserAgent("ubersdr-monitor/1.0"),
	}
	if cfg.MonitorDisplay.TimeoutSeconds > 0 {
		opts = append(opts, gudriver.WithTimeout(time.Duration(cfg.MonitorDisplay.TimeoutSeconds)*time.Second))
	}
	if cfg.MonitorDisplay.InsecureSkipVerify {
		opts = append(opts, gudriver.WithInsecureSkipVerify())
	}

	maxSessions := cfg.Server.MaxSessions
	if maxSessions <= 0 {
		maxSessions = 20 // sensible fallback
	}

	return &MonitorDisplay{
		client:       gudriver.NewClient(cfg.MonitorDisplay.URL, opts...),
		displayURL:   cfg.MonitorDisplay.URL,
		sessions:     sessions,
		nfm:          nfm,
		pskRank:      psk,
		wsprRank:     wspr,
		rbnStore:     rbnStore,
		swm:          swm,
		weather:      weather,
		cwCallsign:   cwCallsign,
		callsign:     callsign,
		maxSessions:  maxSessions,
		loc:          cfg.Admin.TimezoneLocation(),
		rotctl:       rotctl,
		antSwitch:    antSwitch,
		gpsdoMonitor: gpsdoMonitor,
		dxWsHandler:  dxWsHandler,
		maxChatUsers: cfg.Chat.MaxUsers,
	}
}

// Start launches the background slide-cycling goroutine.
// It is a no-op when md is nil.
func (md *MonitorDisplay) Start(ctx context.Context) {
	if md == nil {
		return
	}
	ctx, cancel := context.WithCancel(ctx)
	md.cancel = cancel

	go md.run(ctx)
	log.Printf("[MonitorDisplay] Started (url: %s, slide interval: %s)",
		md.displayURL, monitorSlideDuration)
}

// Stop cancels the background goroutine and clears the display.
// It is a no-op when md is nil.
func (md *MonitorDisplay) Stop() {
	if md == nil {
		return
	}
	if md.cancel != nil {
		md.cancel()
	}
	// Best-effort clear — ignore errors on shutdown.
	_, _ = md.client.CancelMessage(monitorMessageID)
}

// run is the main loop: collect slides, send each one, advance after the slide
// duration, then repeat.
func (md *MonitorDisplay) run(ctx context.Context) {
	slideIndex := 0

	for {
		if ctx.Err() != nil {
			return
		}
		md.sendNext(ctx, &slideIndex)
	}
}

// sendNext collects the current slide list, picks the next slide, sends it,
// then waits for monitorSlideDuration before returning.
//
// Clock slides are special: they re-send every second with the updated time
// for the full slide duration, so the display always shows the current second.
func (md *MonitorDisplay) sendNext(ctx context.Context, idx *int) {
	slides := collectSlides(md.sessions, md.nfm, md.pskRank, md.wsprRank, md.rbnStore, md.cwCallsign, md.callsign, md.maxSessions, md.swm, md.weather, md.rotctl, md.antSwitch, md.gpsdoMonitor, md.dxWsHandler, md.maxChatUsers, md.loc, *idx)
	if len(slides) == 0 {
		select {
		case <-ctx.Done():
		case <-time.After(monitorSlideDuration):
		}
		return
	}

	if *idx >= len(slides) {
		*idx = 0
	}
	slide := slides[*idx]
	*idx = (*idx + 1) % len(slides)

	if slide.isClock {
		md.runClockSlide(ctx, slide.clockShowTime)
		return
	}

	if cmd, err := sendSlide(md.client, slide); err != nil {
		if ctx.Err() != nil {
			return
		}
		payload, _ := json.Marshal(cmd)
		log.Printf("[MonitorDisplay] Failed to send slide %q: %v\n  payload: %s",
			slide.slideLabel(), err, payload)
	}

	// Wait for this slide's display duration before advancing to the next.
	// Using slide.displayDuration when set (e.g. band-condition pages = 6s),
	// otherwise the global monitorSlideDuration.
	wait := slide.displayDuration
	if wait <= 0 {
		wait = monitorSlideDuration
	}
	select {
	case <-ctx.Done():
	case <-time.After(wait):
	}
}

// runClockSlide shows the UTC clock for monitorSlideDuration, updating every
// second so the seconds digit ticks in real time.
// showTime controls whether the top-right corner shows local time (true) or
// user count (false) — passed through from the slide that triggered this call.
func (md *MonitorDisplay) runClockSlide(ctx context.Context, showTime bool) {
	deadline := time.Now().Add(monitorSlideDuration)
	ticker := time.NewTicker(monitorClockUpdateInterval)
	defer ticker.Stop()

	sendClock := func() {
		slide := buildTimeSlide(md.sessions, md.maxSessions, md.loc, showTime)
		if _, err := sendSlide(md.client, slide); err != nil && ctx.Err() == nil {
			log.Printf("[MonitorDisplay] Clock slide send error: %v", err)
		}
	}
	sendClock()

	for {
		select {
		case <-ctx.Done():
			return
		case t := <-ticker.C:
			if t.After(deadline) {
				return
			}
			sendClock()
		}
	}
}
