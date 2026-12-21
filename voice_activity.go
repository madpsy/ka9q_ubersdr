package main

import (
	"encoding/json"
	"fmt"
	"log"
	"math"
	"math/bits"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"sync"
	"time"
)

// ============================================================================
// Result Caching for Stability
// ============================================================================

// CachedVoiceActivity stores a detected activity with timestamp and detection count
type CachedVoiceActivity struct {
	Activity       VoiceActivity
	Timestamp      time.Time // last time this frequency was detected
	DetectionCount int       // Number of times detected
	Confirmed      bool      // once true, kept in results until it expires (sticky)

	// recentDials and recentConfidence hold the dial estimates and
	// confidences of the latest scans that matched this entry. Activity
	// reports the median dial and the best confidence, so neither flickers
	// from one scan to the next.
	recentDials      []uint64
	recentConfidence []float32
	recentModes      []string
	recentSNR        []float32

	// looks are the times of its detections within voiceConfirmWindow, at
	// most one per voiceLookGap: separate stretches of audio, not the same
	// window scanned again a moment later. lookSNR is each look's SNR.
	looks   []time.Time
	lookSNR []float32
}

const (
	// voiceCacheMatchHz is how close a detection's dial must be to a cached
	// one to be the same station. Two SSB signals closer than this would
	// overlap into a single block, so nothing nearer can be a second station.
	voiceCacheMatchHz = 1500

	// voiceCacheRecentDials is how many recent detections an entry keeps the
	// dial, confidence and mode of.
	voiceCacheRecentDials = 5

	// An entry is shown only once it has strong evidence, and then holds
	// steady: listeners click on what is shown, and a mark with nothing on it
	// or one that comes and goes is worse than a station shown late. It is
	// confirmed once heard in voiceConfirmLooks separate looks (each at least
	// voiceLookGap after the last) spread over voiceConfirmSpan or more, all
	// within voiceConfirmWindow -- on and off, as one side of a QSO is -- and
	// once the best of those looks reached the cache's minimum SNR. A
	// confirmed entry is then shown, whatever its SNR does, until
	// voiceHoldAfter passes without a detection; an unconfirmed one is
	// forgotten after voiceConfirmWindow without one.
	voiceLookGap       = 4 * time.Second
	voiceConfirmLooks  = 5
	voiceConfirmSpan   = 20 * time.Second
	voiceConfirmWindow = 2 * time.Minute
	voiceHoldAfter     = 3 * time.Minute

	// voiceScanInterval is the least time between two scans of a band. Every
	// caller asks for one (the background scanner, the MQTT publisher every
	// second, each viewer's poll); the rest read the caches in between.
	voiceScanInterval = time.Second

	// voiceCacheOverlap is how much of the narrower of two blocks must
	// overlap the other for them to be one station whatever their modes: a
	// weak station's sideband, told from its tilt, can flip between scans,
	// and its dial then moves to the block's other edge.
	voiceCacheOverlap = 0.5
)

// spanOverlap is the share of the narrower of two activities' blocks that
// the other covers.
func spanOverlap(a, b VoiceActivity) float64 {
	lo, hi := math.Max(float64(a.StartFreq), float64(b.StartFreq)), math.Min(float64(a.EndFreq), float64(b.EndFreq))
	narrower := math.Min(float64(a.EndFreq-a.StartFreq), float64(b.EndFreq-b.StartFreq))
	if hi <= lo || narrower <= 0 {
		return 0
	}
	return (hi - lo) / narrower
}

// voiceCacheAMVotes is how many of an entry's recent detections must be AM
// for it to be an AM station: one whose carrier a scan misses reads as SSB
// voice, but SSB voice never reads as AM.
const voiceCacheAMVotes = 2

// modeByVote is the mode most of the recent detections had (the newest of
// the leaders on a tie; AM once voiceCacheAMVotes say so), and the median of
// their dials.
func modeByVote(modes []string, dials []uint64) (string, uint64) {
	count := map[string]int{}
	best := ""
	for i := len(modes) - 1; i >= 0; i-- {
		count[modes[i]]++
	}
	for i := len(modes) - 1; i >= 0; i-- {
		if best == "" || count[modes[i]] > count[best] {
			best = modes[i]
		}
	}
	if count["AM"] >= voiceCacheAMVotes {
		best = "AM"
	}
	var picked []uint64
	for i, m := range modes {
		if m == best {
			picked = append(picked, dials[i])
		}
	}
	return best, medianUint64(picked)
}

// VoiceActivityCache provides stable results by requiring multiple detections
type VoiceActivityCache struct {
	cache map[string]map[uint64]*CachedVoiceActivity // map[band]map[first dial seen]*activity
	mu    sync.RWMutex
	// minSNR is the SNR the best of an entry's looks must reach before it is
	// confirmed (see voiceConfirmLooks).
	minSNR float32
}

// The two caches, both fed by every scan made with the default detection
// settings (see voiceActivityForBand). voiceActivityCache holds the
// detections that meet the default min_confidence, confirms only stations
// whose best look reached the default min_snr, and serves every caller
// asking for those or more: the SSE stream, MQTT, notifications.
// voiceActivityCacheAll holds every detection, and serves callers asking for
// less. Kept apart so that weak detections, whose dial estimates are noisier,
// cannot confirm or move the entries the default callers see.
var (
	voiceActivityCache = &VoiceActivityCache{
		cache:  make(map[string]map[uint64]*CachedVoiceActivity),
		minSNR: DefaultDetectionParams().MinSNR,
	}
	voiceActivityCacheAll = &VoiceActivityCache{
		cache: make(map[string]map[uint64]*CachedVoiceActivity),
	}
)

// activeDXCluster is set at startup (main.go) when the DX cluster client is
// initialised. It is read-only after that point so no mutex is needed here.
// Voice activity handlers use it to enrich responses with spotted callsigns.
// May be nil if the DX cluster is not configured.
var activeDXCluster *DXClusterClient

// StartVoiceActivityBackgroundScanner starts a background goroutine that continuously
// scans all bands for voice activity to keep the cache populated.
// If hub is non-nil, confirmed activities are broadcast to SSE clients via MaybeBroadcast.
func StartVoiceActivityBackgroundScanner(nfm *NoiseFloorMonitor, hub *VoiceActivitySSEHub) {
	if nfm == nil {
		return
	}

	go func() {
		ticker := time.NewTicker(5 * time.Second) // Scan every 5 seconds
		defer ticker.Stop()

		// The defaults: what SSE clients are sent. Each scan also feeds the
		// cache of weaker detections, for requests that ask for them.
		params := DefaultDetectionParams()

		for range ticker.C {
			// Scan all configured bands
			for _, bandConfig := range nfm.config.NoiseFloor.Bands {
				// Skip excluded bands (2200m, 630m, 30m)
				if bandConfig.Name == "2200m" || bandConfig.Name == "630m" || bandConfig.Name == "30m" {
					continue
				}

				// Get FFT data for this band
				buffer, ok := nfm.fftBufferSnapshot(bandConfig.Name)

				if !ok {
					continue
				}

				// Detect, update the cache (this increments detection counts)
				// and keep what meets the default thresholds
				confirmed := voiceActivityForBand(buffer, bandConfig.Name, params)

				// Broadcast confirmed activities to SSE clients (suppressed if nothing new/due)
				if hub != nil && len(confirmed) > 0 {
					// Enrich with DX cluster callsigns before broadcasting.
					// No precise position: the SSE event carries no coordinate
					// fields, so resolving them here would be discarded work.
					confirmed = enrichWithDXCallsigns(confirmed, false)
					hub.MaybeBroadcast(bandConfig.Name, confirmed, nfm)
				}
			}
		}
	}()

	log.Printf("Voice activity background scanner started (scans all bands except 2200m, 630m, 30m every 5 seconds)")
}

// mergeWithCache merges a scan's detections into the band's cache and returns
// the confirmed entries (see voiceConfirmLooks), each held until
// voiceHoldAfter passes without a detection. A detection refreshes an entry
// rather than starting another when it is within voiceCacheMatchHz of it in
// the same mode, or its block overlaps the entry's (voiceCacheOverlap)
// whatever the mode; the entry reports the mode most of its recent
// detections had, the median of their dials, and the best of their
// confidences and SNRs.
func (vac *VoiceActivityCache) mergeWithCache(band string, newActivities []VoiceActivity) []VoiceActivity {
	return vac.mergeWithCacheAt(band, newActivities, voiceNow())
}

// mergeWithCacheAt is mergeWithCache for a scan of frames ending at now.
func (vac *VoiceActivityCache) mergeWithCacheAt(band string, newActivities []VoiceActivity, now time.Time) []VoiceActivity {
	vac.mu.Lock()
	defer vac.mu.Unlock()

	// Initialize band cache if needed
	if vac.cache[band] == nil {
		vac.cache[band] = make(map[uint64]*CachedVoiceActivity)
	}

	bandCache := vac.cache[band]

	// Remove expired cache entries
	for key, ca := range bandCache {
		expiry := voiceConfirmWindow
		if ca.Confirmed {
			expiry = voiceHoldAfter
		}
		if now.Sub(ca.Timestamp) > expiry {
			delete(bandCache, key)
		}
	}

	// Process new activities
	for _, activity := range newActivities {
		// The nearest cached entry of the same mode within voiceCacheMatchHz,
		// or whose block overlaps this one, is the same station: its estimate
		// moves by a few hundred Hz from scan to scan (and a weak one's
		// sideband can flip), and must refresh the one entry rather than start
		// a second. Ties go to the lower key so map order cannot decide.
		var match *CachedVoiceActivity
		var matchKey, matchDist uint64
		for key, ca := range bandCache {
			sameMode := ca.Activity.Mode == activity.Mode
			d := absDiffUint64(ca.Activity.EstimatedDialFreq, activity.EstimatedDialFreq)
			if !sameMode || d > voiceCacheMatchHz {
				if spanOverlap(ca.Activity, activity) < voiceCacheOverlap {
					continue
				}
				d = absDiffUint64(ca.Activity.CenterFreq, activity.CenterFreq)
			}
			if match == nil || d < matchDist || (d == matchDist && key < matchKey) {
				match, matchKey, matchDist = ca, key, d
			}
		}

		if match == nil {
			// First time seeing this station. The key only identifies the
			// entry; step past one already taken.
			key := activity.EstimatedDialFreq
			for bandCache[key] != nil {
				key++
			}
			bandCache[key] = &CachedVoiceActivity{
				Activity:         activity,
				Timestamp:        now,
				DetectionCount:   1,
				recentDials:      []uint64{activity.EstimatedDialFreq},
				recentConfidence: []float32{activity.Confidence},
				recentModes:      []string{activity.Mode},
				recentSNR:        []float32{activity.SNR},
				looks:            []time.Time{now},
				lookSNR:          []float32{activity.SNR},
			}
			continue
		}

		match.DetectionCount++
		match.Timestamp = now
		match.look(now, activity.SNR)
		if !match.Confirmed && match.confirmable(vac.minSNR) {
			match.Confirmed = true // sticky: stays in results until it expires
		}
		// The newest detection's measurements, reported at the median of the
		// recent dial estimates so the frequency holds still, and with the
		// best recent confidence, so a station hovering about a caller's
		// min_confidence does not blink in and out of its results.
		match.recentDials = append(match.recentDials, activity.EstimatedDialFreq)
		match.recentConfidence = append(match.recentConfidence, activity.Confidence)
		match.recentModes = append(match.recentModes, activity.Mode)
		match.recentSNR = append(match.recentSNR, activity.SNR)
		if len(match.recentDials) > voiceCacheRecentDials {
			match.recentDials = match.recentDials[len(match.recentDials)-voiceCacheRecentDials:]
			match.recentConfidence = match.recentConfidence[len(match.recentConfidence)-voiceCacheRecentDials:]
			match.recentModes = match.recentModes[len(match.recentModes)-voiceCacheRecentDials:]
			match.recentSNR = match.recentSNR[len(match.recentSNR)-voiceCacheRecentDials:]
		}
		activity.Mode, activity.EstimatedDialFreq = modeByVote(match.recentModes, match.recentDials)
		activity.Confidence = slices.Max(match.recentConfidence)
		// A pause or a fade in the newest look must not hide a station.
		activity.SNR = slices.Max(match.recentSNR)
		alts := activity.AlternativeDialFreqs[:0:0]
		for _, f := range activity.AlternativeDialFreqs {
			if f != activity.EstimatedDialFreq {
				alts = append(alts, f)
			}
		}
		activity.AlternativeDialFreqs = alts
		match.Activity = activity
	}

	// Return confirmed activities. Membership is sticky: once a frequency has
	// been confirmed it is returned until its entry expires (voiceHoldAfter
	// with no detection), so results don't bounce on a missed scan.
	// SSB voice inside a confirmed AM station's span is one of its
	// sidebands, read as SSB in a scan that missed its carrier. Two confirmed
	// entries that have come to describe one station -- its estimate wandered
	// from one to start the other -- are shown once, as the one heard in
	// more looks.
	var confirmed []*CachedVoiceActivity
	for _, ca := range bandCache {
		if ca.Confirmed {
			confirmed = append(confirmed, ca)
		}
	}
	sort.Slice(confirmed, func(i, j int) bool {
		a, b := confirmed[i], confirmed[j]
		if len(a.looks) != len(b.looks) {
			return len(a.looks) > len(b.looks)
		}
		if !a.Timestamp.Equal(b.Timestamp) {
			return a.Timestamp.After(b.Timestamp)
		}
		return a.Activity.EstimatedDialFreq < b.Activity.EstimatedDialFreq
	})
	result := []VoiceActivity{}
	var shown []*CachedVoiceActivity
	for _, ca := range confirmed {
		hidden := false
		for _, am := range confirmed {
			if am.Activity.Mode == "AM" && ca.Activity.Mode != "AM" &&
				ca.Activity.EstimatedDialFreq >= am.Activity.StartFreq && ca.Activity.EstimatedDialFreq <= am.Activity.EndFreq {
				hidden = true
				break
			}
		}
		for _, o := range shown {
			sameMode := o.Activity.Mode == ca.Activity.Mode
			if (sameMode && absDiffUint64(o.Activity.EstimatedDialFreq, ca.Activity.EstimatedDialFreq) < voiceShownApartHz) ||
				spanOverlap(o.Activity, ca.Activity) >= voiceCacheShownOverlap {
				hidden = true
				break
			}
		}
		if !hidden {
			shown = append(shown, ca)
			result = append(result, ca.Activity)
		}
	}

	// Sort by frequency
	sort.Slice(result, func(i, j int) bool {
		return result[i].EstimatedDialFreq < result[j].EstimatedDialFreq
	})

	return result
}

// voiceWholeKHzHz is how near a whole kHz a dial estimate snaps to it rather
// than to x.500: where the two are equally likely given an estimate good to
// about 150 Hz and whole kHz twice as common.
const voiceWholeKHzHz = 280

// Two confirmed entries are shown as one when their blocks overlap by
// voiceCacheShownOverlap of the narrower, or they share a mode and their
// dials are closer than voiceShownApartHz: two such stations would sit on
// top of each other, so it is one station whose estimate wandered.
const (
	voiceCacheShownOverlap = 0.3
	voiceShownApartHz      = 2500
)

// look records a detection at now with the given SNR as a new look if
// voiceLookGap has passed since the last, and forgets looks older than
// voiceConfirmWindow.
func (ca *CachedVoiceActivity) look(now time.Time, snr float32) {
	if n := len(ca.looks); n > 0 && now.Sub(ca.looks[n-1]) < voiceLookGap && !now.Before(ca.looks[n-1]) {
		ca.lookSNR[n-1] = fmax32(ca.lookSNR[n-1], snr)
		return
	}
	ca.looks = append(ca.looks, now)
	ca.lookSNR = append(ca.lookSNR, snr)
	i := 0
	for i < len(ca.looks) && now.Sub(ca.looks[i]) > voiceConfirmWindow {
		i++
	}
	ca.looks, ca.lookSNR = ca.looks[i:], ca.lookSNR[i:]
}

// confirmable reports whether an entry's looks are the evidence
// voiceConfirmLooks asks for, the best of them reaching minSNR.
func (ca *CachedVoiceActivity) confirmable(minSNR float32) bool {
	n := len(ca.looks)
	return n >= voiceConfirmLooks && ca.looks[n-1].Sub(ca.looks[0]) >= voiceConfirmSpan &&
		slices.Max(ca.lookSNR) >= minSNR
}

func absDiffUint64(a, b uint64) uint64 {
	if a > b {
		return a - b
	}
	return b - a
}

// medianUint64 is the middle value of v (the lower of the two middles for an
// even count). v is not modified.
func medianUint64(v []uint64) uint64 {
	s := slices.Clone(v)
	slices.Sort(s)
	return s[(len(s)-1)/2]
}

// filterActivitiesByThresholds applies a caller's min_confidence and min_snr.
func filterActivitiesByThresholds(activities []VoiceActivity, params DetectionParams) []VoiceActivity {
	filtered := []VoiceActivity{}
	for _, activity := range activities {
		if activity.Confidence >= params.MinConfidence && activity.SNR >= params.MinSNR {
			filtered = append(filtered, activity)
		}
	}
	return filtered
}

// sameDetection reports whether two parameter sets find the same signals:
// they agree on everything but the reporting thresholds, min_confidence and
// min_snr, which are applied afterwards.
func sameDetection(a, b DetectionParams) bool {
	a.MinConfidence, a.MinSNR = 0, 0
	b.MinConfidence, b.MinSNR = 0, 0
	return a == b
}

// voiceActivityForBand is a band's voice activity for params: what the
// scanner, the API handlers, MQTT, notifications and MCP all go through.
//
// With the default detection settings it goes through the shared caches: one
// scan feeds both, and a caller reads voiceActivityCache unless it asks for a
// lower min_confidence or min_snr than the defaults, when it reads
// voiceActivityCacheAll. Its own thresholds then apply to the confirmed,
// steadied entries: the voice activity page asking for 30% sees weaker
// stations, and the SSE stream, on the defaults, does not.
//
// A request that changes how signals are found (threshold_db, min_bandwidth,
// max_bandwidth) gets a detection of its own that never touches the cache,
// so it cannot change what anyone else is told. Its results are a single
// scan's, without the cache's confirmation or its steadied dial frequencies.
func voiceActivityForBand(buffer *FFTBuffer, band string, params DetectionParams) []VoiceActivity {
	detect := func(p DetectionParams) []VoiceActivity {
		a := detectVoiceActivityMultiFrame(buffer, p, 5*time.Second)
		a = filterActivitiesBySSBStart(a, band)
		return filterActivitiesByExclusionRange(a, band)
	}

	var activities []VoiceActivity
	if sameDetection(params, DefaultDetectionParams()) {
		scanAt := voiceNow()
		var all []VoiceActivity
		if voiceScanDue(band, scanAt) {
			everything := params
			everything.MinConfidence, everything.MinSNR = 0, 0
			all = detect(everything)
		}
		activities = cacheVoiceActivityAt(band, all, params, scanAt)
		// A cached entry's steadied dial can differ from its newest estimate,
		// so the band filters apply to what comes out as well.
		activities = filterActivitiesBySSBStart(activities, band)
		activities = filterActivitiesByExclusionRange(activities, band)
		if params.MinConfidence == DefaultDetectionParams().MinConfidence && params.MinSNR == DefaultDetectionParams().MinSNR {
			// What the default callers see was judged at confirmation, and
			// is held whatever its SNR does since.
			return activities
		}
	} else {
		activities = detect(params)
		sort.Slice(activities, func(i, j int) bool {
			return activities[i].EstimatedDialFreq < activities[j].EstimatedDialFreq
		})
	}
	return filterActivitiesByThresholds(activities, params)
}

// cacheVoiceActivity merges one scan's detections, of every confidence and
// SNR, into both shared caches -- voiceActivityCache taking only those that
// meet the defaults -- and returns the confirmed entries of the cache params
// reads (see voiceActivityForBand), before params' thresholds are applied.
func cacheVoiceActivity(band string, all []VoiceActivity, params DetectionParams) []VoiceActivity {
	return cacheVoiceActivityAt(band, all, params, voiceNow())
}

// cacheVoiceActivityAt is cacheVoiceActivity for a scan of frames ending at now.
func cacheVoiceActivityAt(band string, all []VoiceActivity, params DetectionParams, now time.Time) []VoiceActivity {
	defaults := DefaultDetectionParams()
	byConfidence := defaults
	byConfidence.MinSNR = float32(math.Inf(-1))
	strong := voiceActivityCache.mergeWithCacheAt(band, filterActivitiesByThresholds(all, byConfidence), now)
	weak := voiceActivityCacheAll.mergeWithCacheAt(band, all, now)
	if params.MinConfidence < defaults.MinConfidence || params.MinSNR < defaults.MinSNR {
		return weak
	}
	return strong
}

// voiceNow is the detector's clock: what a scan's window and the caches'
// timing (confirmation, expiry, the scan interval) are measured from.
// Replaced only to replay recorded frames.
var voiceNow = time.Now

// voiceLastScan is when each band was last scanned.
var voiceLastScan = struct {
	sync.Mutex
	at map[string]time.Time
}{at: map[string]time.Time{}}

// voiceScanDue reports whether a band is due a scan of frames ending at, and
// if so records it: voiceScanInterval since the last, or the frames' clock
// went back.
func voiceScanDue(band string, at time.Time) bool {
	voiceLastScan.Lock()
	defer voiceLastScan.Unlock()
	last, ok := voiceLastScan.at[band]
	if ok && !at.Before(last) && at.Sub(last) < voiceScanInterval {
		return false
	}
	voiceLastScan.at[band] = at
	return true
}

// ============================================================================
// Data Structures (API Contract - DO NOT CHANGE)
// ============================================================================

// VoiceActivity represents a detected voice signal
type VoiceActivity struct {
	// Frequency information
	StartFreq         uint64 `json:"start_freq"`
	EndFreq           uint64 `json:"end_freq"`
	CenterFreq        uint64 `json:"center_freq"`
	Bandwidth         uint64 `json:"bandwidth"`
	EstimatedDialFreq uint64 `json:"estimated_dial_freq"`
	Mode              string `json:"mode"`

	// Signal strength
	AvgSignalDB      float32 `json:"avg_signal_db"`
	PeakSignalDB     float32 `json:"peak_signal_db"`
	SignalAboveNoise float32 `json:"signal_above_noise"`
	SNR              float32 `json:"snr"`

	// Signal characteristics
	SpectralShape string  `json:"spectral_shape"`
	PowerStdDev   float32 `json:"power_std_dev"`

	// Quality metrics
	Confidence           float32  `json:"confidence"`
	DetectionMethod      string   `json:"detection_method"`
	AlternativeDialFreqs []uint64 `json:"alternative_dial_freqs,omitempty"`

	// Internal
	StartBin int `json:"start_bin"`
	EndBin   int `json:"end_bin"`

	// DX cluster enrichment — populated when a callsign has been spotted on this
	// frequency within the last 30 minutes and the DX cluster is enabled.
	// Omitted from JSON when empty so existing clients are unaffected.
	DXCallsign    string  `json:"dx_callsign,omitempty"`
	DXCountry     string  `json:"dx_country,omitempty"`
	DXCountryCode string  `json:"dx_country_code,omitempty"` // ISO 3166-1 alpha-2
	DXContinent   string  `json:"dx_continent,omitempty"`
	DXTimeOffset  float64 `json:"dx_time_offset,omitempty"`
	// CTY-derived DXCC/prefix centroid for DXCallsign — same granularity CW
	// skimmer spots fall back to before an optional QRZ override. Pointers so
	// (0,0) can be distinguished from "not looked up".
	DXLatitude  *float64 `json:"dx_latitude,omitempty"`
	DXLongitude *float64 `json:"dx_longitude,omitempty"`
}

// enrichWithDXCallsigns annotates each VoiceActivity with a spotted callsign,
// country, continent and time offset from the DX cluster frequency index,
// if a spot exists within the configured TTL.
// Safe to call with a nil or disabled DX cluster — returns the slice unchanged.
// Never modifies the original slice header; always operates on the elements in place.
//
// preciseLocation controls whether the coarse CTY/DXCC centroid is refined with
// a precise per-operator position from the callsign lookup service.  Pass true
// only when the caller actually serialises DXLatitude/DXLongitude: the SSE
// broadcast path does not (VoiceActivitySSEEvent carries no coordinate fields),
// so resolving them there is work whose result is discarded at marshal time —
// 720 times an hour per band, since the scanner ticks every 5 s.
//
// Even when true the refinement is non-blocking: it reads dxLocCache, which
// answers from memory and resolves misses on a background worker pool.  This
// matters because the API handlers are polled per viewer every 5 s, so a
// blocking lookup here would scale QRZ load — and stalled request goroutines —
// with the number of connected users.
func enrichWithDXCallsigns(activities []VoiceActivity, preciseLocation bool) []VoiceActivity {
	if activeDXCluster == nil || !activeDXCluster.config.Enabled {
		return activities
	}
	for i := range activities {
		if entry := activeDXCluster.LookupByFreq(activities[i].EstimatedDialFreq); entry != nil {
			activities[i].DXCallsign = entry.DXCall
			activities[i].DXCountry = entry.Country
			activities[i].DXCountryCode = entry.CountryCode
			activities[i].DXContinent = entry.Continent
			activities[i].DXTimeOffset = entry.TimeOffset

			if ctyInfo := GetCallsignInfo(entry.DXCall); ctyInfo != nil &&
				(ctyInfo.Latitude != 0 || ctyInfo.Longitude != 0) {
				lat, lon := ctyInfo.Latitude, ctyInfo.Longitude
				activities[i].DXLatitude = &lat
				activities[i].DXLongitude = &lon
			}

			// Optionally override with a precise per-operator position — same
			// preference order CW skimmer spots use (see
			// CWSkimmerClient.enrichSpot): looked-up coordinates win over the
			// CTY/prefix centroid when available.  On a cache miss the centroid
			// set above stays in place for this response and the next poll
			// picks up the refined position.
			if preciseLocation {
				if qLat, qLon, ok := dxLocCache.Get(entry.DXCall); ok {
					lat, lon := qLat, qLon
					activities[i].DXLatitude = &lat
					activities[i].DXLongitude = &lon
				}
			}
		}
	}
	return activities
}

// VoiceActivityResponse represents the API response
type VoiceActivityResponse struct {
	Band            string          `json:"band"`
	Timestamp       string          `json:"timestamp"`
	NoiseFloorDB    float32         `json:"noise_floor_db"`
	ThresholdDB     float32         `json:"threshold_db"`
	MinBandwidth    uint64          `json:"min_bandwidth"`
	MaxBandwidth    uint64          `json:"max_bandwidth"`
	Activities      []VoiceActivity `json:"activities"`
	TotalActivities int             `json:"total_activities"`
	BandType        string          `json:"band_type,omitempty"`
}

// DetectionParams contains tunable detection parameters
type DetectionParams struct {
	ThresholdDB      float32
	MinBandwidth     uint64
	MaxBandwidth     uint64
	MinSNR           float32
	MinConfidence    float32
	RoundingInterval uint64
}

// DefaultDetectionParams returns sensible defaults
func DefaultDetectionParams() DetectionParams {
	return DetectionParams{
		ThresholdDB:      3.0,  // a region starts 3 dB over the floor (window mean), carries on at half that
		MinBandwidth:     1000, // a weak voice's loudest kHz; more is asked of stronger ones
		MaxBandwidth:     8000, // wide enough for ESSB
		MinSNR:           12.0, // speaking level over the noise, the best of a station's looks
		MinConfidence:    0.7,  // passes every voice test
		RoundingInterval: 100,  // Round to 100 Hz
	}
}

// getBandSSBStartFreq returns the SSB start frequency for a given band
// Returns 0 if no filtering is needed for that band
func getBandSSBStartFreq(band string) uint64 {
	ssbStarts := map[string]uint64{
		"160m": 1843000,  // 1843 kHz
		"80m":  3600000,  // 3600 kHz
		"40m":  7100000,  // 7100 kHz
		"20m":  14112000, // 14112 kHz
		"17m":  18111000, // 18111 kHz
		"15m":  21151000, // 21151 kHz
		"12m":  24940000, // 24940 kHz
		"10m":  28320000, // 28320 kHz
		// 6m: CW and beacons sit below 50.100 in both the IARU and US band plans. Only
		// reachable on a receiver whose front end runs to 60 MHz.
		"6m": 50100000, // 50100 kHz
	}

	if freq, ok := ssbStarts[band]; ok {
		return freq
	}
	return 0
}

// filterActivitiesBySSBStart filters out activities below the SSB start frequency
func filterActivitiesBySSBStart(activities []VoiceActivity, band string) []VoiceActivity {
	ssbStart := getBandSSBStartFreq(band)
	if ssbStart == 0 {
		// No filtering needed for this band
		return activities
	}

	filtered := []VoiceActivity{}
	for _, activity := range activities {
		// Check if the estimated dial frequency is at or above the SSB start
		if activity.EstimatedDialFreq >= ssbStart {
			filtered = append(filtered, activity)
		}
	}

	return filtered
}

// filterActivitiesByExclusionRange filters out activities within specific frequency ranges
func filterActivitiesByExclusionRange(activities []VoiceActivity, band string) []VoiceActivity {
	// Define exclusion ranges for specific bands (in Hz)
	exclusionRanges := map[string]struct{ start, end uint64 }{
		"60m": {start: 5354000, end: 5360000}, // Exclude 5.357 MHz ± 3 kHz
		// 6m's digital strip sits above the SSB start, unlike the HF bands where FT8 is
		// below it: MSK144 (50.260, 50.280), JT65 (50.310), FT8 (50.313), FT4 (50.318).
		"6m": {start: 50255000, end: 50330000},
	}

	exclusion, hasExclusion := exclusionRanges[band]
	if !hasExclusion {
		// No exclusion range for this band
		return activities
	}

	filtered := []VoiceActivity{}
	for _, activity := range activities {
		// Check if the activity falls within the exclusion range
		// Exclude if the dial frequency is within the range
		if activity.EstimatedDialFreq < exclusion.start || activity.EstimatedDialFreq > exclusion.end {
			filtered = append(filtered, activity)
		}
	}

	return filtered
}

// ============================================================================
// SSB Voice Detection Pipeline
// ============================================================================

// ============================================================================
// Detection
// ============================================================================
//
// Everything is judged over the scan's window, never from one frame: a region
// is where the window's mean spectrum stands over the noise floor, its edges,
// level and SNR are measured from that window each scan, and whether it is
// voice is decided from how its power moves frame to frame (speech's
// syllables, against the noise's own scatter), how it fills its width, and
// whether any steady tone stands out of it. The strong edge -- voice is
// loudest near its suppressed carrier -- gives the sideband and the dial.
// A carrier between two sidebands that move like voice is an AM station.
//
// The method is the hl2trx transceiver's signal scan (sigscan), scored
// against this detector's earlier per-frame design on the same synthetic and
// on-air spectra; the carrier-cliff dial below is this detector's own.

const (
	// The floor: each bin's power smoothed frame to frame (floorSmooth of the
	// previous), its minimum over the last floorHistory, then corrected for
	// the minimum's bias (measured on the band itself: see voiceFloor) and
	// taken across frequency (see floorAcross).
	floorSmooth  = 0.6
	floorHistory = 12 * time.Second
	floorBlockHz = 500.0
	// The line across frequency is fitted to the blocks within floorAcrossHz
	// that are noise: first the lowest floorAcrossQ of them, then those within
	// floorFitDB of the line, twice.
	floorAcrossHz = 10000.0
	floorAcrossQ  = 0.4
	floorFitDB    = 1.5

	// Regions: the mean spectrum, smoothed over regionSmoothHz, starts one at
	// ThresholdDB over the floor and carries it on while half that; gaps up to
	// regionBridgeHz are bridged.
	regionSmoothHz = 150.0
	regionBridgeHz = 150.0
	// Two signals in one region: a valley splitDB under the lower of the peaks
	// either side and down to within splitFloorDB of the floor (two stations
	// leave a gap; one voice's own dips don't reach the noise), each part at
	// least splitMinPartHz wide.
	splitDB        = 6.0
	splitFloorDB   = 3.0
	splitMinPartHz = 1500.0

	// Widths. Voice must be wider the stronger it is: only a weak voice's
	// loudest kilohertz stands over the noise, a strong one's whole passband
	// does, so a narrow strong region is a crowd of CW or data signals. From
	// MinBandwidth at voiceWidenFromDB, voiceWidenHzPerDB more per dB, up to
	// voiceWidenMaxHz more.
	carrierMaxHz      = 300.0
	voiceWidenFromDB  = 12.0
	voiceWidenHzPerDB = 75.0
	voiceWidenMaxHz   = 800.0
	amMinHz           = 2000.0
	amMaxHz           = 12000.0

	// Voice: its frame-to-frame movement at least voiceMove times the noise's
	// own; at least voiceFill of its bins fillDB over the floor; no steady bin
	// (frames within tonalSteadyDB, RMS) standing more than voiceTonalDB over
	// its neighbours tonalNearHz to twice that away. Only steady bins count: a
	// carrier or a data tone holds, voice's pitch harmonics come and go.
	voiceMove     = 3.0
	voiceFill     = 0.7
	fillDB        = 1.0
	voiceTonalDB  = 10.0
	tonalNearHz   = 100.0
	tonalSteadyDB = 1.5
	// The least SNR anything is found at; callers ask for more with min_snr.
	voiceMinFoundSNR = 3.0
	// Steady -- present in steadyPresence of the frames and moving less than
	// steadyMove times the noise -- is a data signal, carrier or noise source.
	steadyPresence = 0.9
	steadyMove     = 2.0

	// The sideband is told from the tilt when the thirds of the region nearest
	// its edges differ by tiltDB; otherwise the band's convention. Going
	// against the convention takes tiltAgainstDB, as does a region narrower
	// than tiltNarrowHz (only a weak voice's loudest kilohertz shows, and the
	// tilt across that is mostly noise): nearly every station keeps to it, and
	// a true opposite sideband tilts far more than that.
	tiltDB        = 3.0
	tiltAgainstDB = 6.0
	tiltNarrowHz  = 1500.0
	// The strong edge is where the mean spectrum rises to edgeDB under the
	// level just inside it; the dial is edgeToDialHz beyond it -- negative:
	// inside it. radiod's 200 Hz bins are single Hann FFT bins, which leak a
	// quarter of their power into each neighbour, so the bin past the carrier
	// still stands over the edge threshold and the edge falls outside the
	// carrier. Measured against known dials on speech rendered as radiod
	// renders it, and on air, the carrier sits 100 Hz inside the edge. (With
	// sharper bins, which leak little, the edge falls inside the low cut and
	// the dial is some 200 Hz beyond it instead.)
	edgeDB       = 6.0
	edgeToDialHz = -100.0
	// The carrier cliff (see carrierFreqHz): searched carrierSearchBins either
	// side of the carrier-side edge, at least carrierCliffMinDB deep, and used
	// for the dial when within cliffAgreeHz of the edge's estimate.
	carrierSearchBins = 3
	carrierCliffMinDB = 6.0
	cliffAgreeHz      = 250.0

	// AM: a carrier within amCentre of the region's width of its middle,
	// standing amCarrierDB over the median of its sidebands, steady to
	// amCarrierSDdB (skywave fades it a little), its sidebands within
	// amSymmetryDB of each other, rising and falling together (their
	// per-frame powers correlated at least amSidebandCorr: both carry the
	// same audio, where one tone swinging across a sync tone, as SSTV's
	// does, makes them alternate). A voice region with such a carrier within
	// carrierAtDialHz of its dial is one sideband of an AM station.
	amCentre       = 0.15
	amSidebandCorr = 0.5
	amCarrierDB    = 10.0
	amCarrierSDdB  = 3.0
	// ...or, faded by skywave past that, standing amCarrierDB over the bins
	// either side of it (two and three bins off: a Hann bin's own leakage
	// puts the next one only 6 dB under it) in amFadeShare of the frames,
	// and amCarrierDB over the floor even in the quietest quarter of them,
	// which a voice's pitch harmonic, gone between syllables, is not.
	amFadeShare     = 0.85
	amSymmetryDB    = 6.0
	carrierAtDialHz = 300.0

	// Confidence: a region that passes every voice test scores from
	// voicePassConfidence up, by how clearly it passes; one that fails a test
	// but is not steady scores below it, by how near it came, and is kept
	// down to voiceLeastConfidence for callers asking for weaker detections.
	voicePassConfidence  = 0.7
	voiceLeastConfidence = 0.3
)

// ssbModeFor is the sideband convention at freq: LSB below 10 MHz and USB
// above, except 60 m, which is USB by convention (and by rule where the band
// is channelised).
func ssbModeFor(freq uint64) string {
	if freq >= 10_000_000 || (freq >= 5_000_000 && freq < 5_500_000) {
		return "USB"
	}
	return "LSB"
}

func dbToLin(db float32) float32 {
	return float32(math.Exp(float64(db) * (math.Ln10 / 10)))
}

func linToDB(x float32) float32 {
	if x < 1e-30 {
		x = 1e-30
	}
	return float32(10 * math.Log10(float64(x)))
}

// quantile32 is the p quantile (0..1) of v, reordering v; NaN when empty.
func quantile32(v []float32, p float64) float32 {
	if len(v) == 0 {
		return float32(math.NaN())
	}
	return selectFloat32(v, int(math.Round(float64(len(v)-1)*p)))
}

// estimateNoiseFloor is the 10th percentile of a whole frame: one figure for
// the band, as reported in noise_floor_db. Detection uses voiceFloor, which
// follows the band's shape and ignores busy channels.
func estimateNoiseFloor(data []float32) float32 {
	if len(data) == 0 {
		return 0
	}

	// 10th percentile - robust noise floor that ignores signals
	idx := len(data) * 10 / 100
	if idx >= len(data) {
		idx = len(data) - 1
	}

	// Only the one order statistic is needed, so it is selected in linear time
	// rather than sorting the whole band for it -- the same value a sort puts
	// at idx. A NaN has no place in an order, and what a sort did with one is
	// whatever its algorithm happened to do, so a frame holding one is sorted
	// exactly as it always was.
	sorted := make([]float32, len(data))
	copy(sorted, data)
	for _, v := range sorted {
		if v != v {
			sort.Slice(sorted, func(i, j int) bool {
				return sorted[i] < sorted[j]
			})
			return sorted[idx]
		}
	}
	return selectFloat32(sorted, idx)
}

// selectFloat32 returns the value that sorting s ascending would place at
// index k, reordering s. s must hold no NaN.
//
// Quickselect with a median-of-three pivot, falling back to a full sort if
// the partitions keep coming out lopsided, so no input costs more than a sort.
func selectFloat32(s []float32, k int) float32 {
	lo, hi := 0, len(s)-1
	for budget := 2 * bits.Len(uint(len(s))); lo < hi; budget-- {
		if budget == 0 {
			slices.Sort(s[lo : hi+1])
			return s[k]
		}
		// Median of three to s[mid], then Hoare partition around its value.
		mid := lo + (hi-lo)/2
		if s[mid] < s[lo] {
			s[mid], s[lo] = s[lo], s[mid]
		}
		if s[hi] < s[lo] {
			s[hi], s[lo] = s[lo], s[hi]
		}
		if s[hi] < s[mid] {
			s[hi], s[mid] = s[mid], s[hi]
		}
		pivot := s[mid]
		i, j := lo, hi
		for i <= j {
			for s[i] < pivot {
				i++
			}
			for pivot < s[j] {
				j--
			}
			if i <= j {
				s[i], s[j] = s[j], s[i]
				i++
				j--
			}
		}
		// Now s[lo..j] <= pivot <= s[i..hi], and anything between equals it.
		switch {
		case k <= j:
			hi = j
		case k >= i:
			lo = i
		default:
			return s[k]
		}
	}
	return s[k]
}

// voiceFloor is the noise floor per bin, in dB, from the frames of the last
// floorHistory (oldest first, linear power): each bin's power smoothed frame
// to frame and its minimum taken (minimum statistics, which a signal that
// comes and goes does not lift), corrected for the minimum's bias, then
// across frequency (floorAcross), so that busy channels and steady signals
// do not lift it either.
//
// The bias -- how far a minimum reads under the mean of noise -- depends on
// the receiver's averaging, so it is measured on the band: the median over
// all bins of each bin's mean over its minimum. Most of any band is noise; a
// voice bin's ratio is higher and a carrier's lower, and the median ignores
// both.
func voiceFloor(hist [][]float32, binWidth float64) []float32 {
	n := len(hist[0])
	ps := make([]float32, n)
	mn := make([]float32, n)
	sum := make([]float64, n)
	copy(ps, hist[0])
	copy(mn, hist[0])
	for t, f := range hist {
		for c, p := range f {
			if t > 0 {
				ps[c] = floorSmooth*ps[c] + (1-floorSmooth)*p
			}
			if ps[c] < mn[c] {
				mn[c] = ps[c]
			}
			sum[c] += float64(p)
		}
	}
	ratio := make([]float32, 0, n)
	for c := range mn {
		if mn[c] > 0 {
			ratio = append(ratio, float32(sum[c]/float64(len(hist))/float64(mn[c])))
		}
	}
	bias := float32(2)
	if len(ratio) > 0 {
		bias = quantile32(ratio, 0.5)
	}
	bias = float32(math.Max(1, math.Min(float64(bias), 8)))
	raw := make([]float32, n)
	for c := range mn {
		raw[c] = linToDB(mn[c] * bias)
	}
	return floorAcross(raw, binWidth)
}

// floorAcross takes a per-bin floor (dB) across frequency: each floorBlockHz
// block's median (a carrier in it doesn't count), then for each block a line
// fitted to the blocks within floorAcrossHz that are noise, so a slope (a
// filter's skirt) is followed and busy channels or a wideband signal don't
// lift it; between blocks' middles by interpolation.
func floorAcross(raw []float32, binWidth float64) []float32 {
	n := len(raw)
	per := int(math.Round(floorBlockHz / binWidth))
	if per < 1 {
		per = 1
	}
	nb := (n + per - 1) / per
	med := make([]float32, nb)
	scratch := make([]float32, 0, per)
	for b := range med {
		scratch = append(scratch[:0], raw[b*per:imin(n, (b+1)*per)]...)
		med[b] = quantile32(scratch, 0.5)
	}
	k := int(math.Round(floorAcrossHz / (float64(per) * binWidth)))
	q := make([]float32, nb)
	keep := make([]bool, 0, 2*k+1)
	sorted := make([]float32, 0, 2*k+1)
	for b := range q {
		a, z := imax(0, b-k), imin(nb, b+k+1)
		win := med[a:z]
		sorted = append(sorted[:0], win...)
		cut := quantile32(sorted, floorAcrossQ)
		keep = keep[:0]
		for _, v := range win {
			keep = append(keep, v <= cut)
		}
		c0, c1, ok := fitLine(win, keep)
		if !ok {
			c0, c1 = float64(cut), 0
		}
		for range 2 {
			for i, v := range win {
				keep[i] = float64(v) <= c0+c1*float64(i)+floorFitDB
			}
			if d0, d1, ok := fitLine(win, keep); ok {
				c0, c1 = d0, d1
			}
		}
		q[b] = float32(c0 + c1*float64(b-a))
	}
	out := make([]float32, n)
	for c := range out {
		x := (float64(c)+0.5)/float64(per) - 0.5
		b0 := int(math.Max(0, math.Floor(x)))
		if b0 > nb-1 {
			b0 = nb - 1
		}
		b1 := imin(b0+1, nb-1)
		t := float32(math.Max(0, math.Min(1, x-float64(b0))))
		out[c] = q[b0]*(1-t) + q[b1]*t
	}
	return out
}

// fitLine is the least-squares line (intercept at index 0, slope per index)
// through the points kept; false with fewer than two.
func fitLine(v []float32, keep []bool) (float64, float64, bool) {
	var n, sx, sy, sxx, sxy float64
	for i, y := range v {
		if keep[i] {
			x := float64(i)
			n++
			sx += x
			sy += float64(y)
			sxx += x * x
			sxy += x * float64(y)
		}
	}
	if n < 2 {
		return 0, 0, false
	}
	d := n*sxx - sx*sx
	if math.Abs(d) < 1e-9 {
		return sy / n, 0, true
	}
	b := (n*sxy - sx*sy) / d
	return (sy - b*sx) / n, b, true
}

// voiceMetrics is what a region's frames say, for the voice tests.
type voiceMetrics struct {
	snr      float32 // speaking level (80th percentile of its frames, less the noise) over the noise, dB
	levelDB  float32 // that speaking level, dB
	movement float32 // frame-to-frame movement over the noise's
	fill     float32 // share of its bins fillDB over the floor
	tonal    float32 // the most any steady bin stands over its neighbours, dB
	presence float32 // share of frames 3 dB over the noise
	tilt     float32 // the lower third's excess over the upper third's, dB
	powerSD  float32 // standard deviation of its per-frame power, dB
}

// voiceScan is one band's window, kept between the steps of a detection.
type voiceScan struct {
	frames   [][]float32 // the window's frames, dB, oldest first
	lin      [][]float32 // the same frames, linear
	sd       []float32   // each bin's standard deviation over them, dB (NaN until asked)
	floor    []float32   // dB per bin
	floorLin []float32   // the same, linear
	avg      []float32   // the window's mean power per bin, linear
	avgDB    []float32
	excess   []float32 // the smoothed mean over the floor, dB
	sigma    float32   // one bin's frame-to-frame scatter in noise, dB
	start    uint64    // bin 0's centre, Hz
	binWidth float64
	params   DetectionParams
}

// voiceDetection is one region the scan reports.
type voiceDetection struct {
	lo, hi int
	am     bool
	usb    bool
	dial   float64 // unrounded: the dial for voice, the carrier for AM
	m      voiceMetrics
	conf   float32
	method string
}

func (s *voiceScan) hz(bin float64) float64 { return float64(s.start) + bin*s.binWidth }

func (s *voiceScan) width(lo, hi int) float64 { return float64(hi-lo+1) * s.binWidth }

// sdDB is bin c's standard deviation over the window's frames, dB.
func (s *voiceScan) sdDB(c int) float32 {
	if v := s.sd[c]; v == v {
		return v
	}
	var sum, sum2 float64
	for _, f := range s.frames {
		x := float64(f[c])
		sum += x
		sum2 += x * x
	}
	t := float64(len(s.frames))
	m := sum / t
	s.sd[c] = float32(math.Sqrt(math.Max(0, sum2/t-m*m)))
	return s.sd[c]
}

// excessLin is bin c's mean power over its floor's, less one (linear).
func (s *voiceScan) excessLin(c int) float32 {
	return float32(math.Max(float64(s.avg[c]/s.floorLin[c]-1), 1e-3))
}

func (s *voiceScan) argmax(lo, hi int) int {
	k := lo
	for c := lo + 1; c <= hi; c++ {
		if s.avg[c] > s.avg[k] {
			k = c
		}
	}
	return k
}

// detectVoiceActivityMultiFrame finds voice in a band's last windowDuration of
// frames, with the noise floor followed over the last floorHistory.
func detectVoiceActivityMultiFrame(buffer *FFTBuffer, params DetectionParams, windowDuration time.Duration) []VoiceActivity {
	if buffer == nil || len(buffer.Samples) == 0 {
		return []VoiceActivity{}
	}
	now := voiceNow()
	n := len(buffer.Samples[len(buffer.Samples)-1].Data)
	s := &voiceScan{
		start:    buffer.StartFreq,
		binWidth: buffer.BinWidth,
		params:   params,
		avg:      make([]float32, n),
		avgDB:    make([]float32, n),
		sd:       make([]float32, n),
	}
	var hist [][]float32
	for _, sample := range buffer.Samples {
		if len(sample.Data) != n || !sample.Timestamp.After(now.Add(-floorHistory)) {
			continue
		}
		// Each frame converted once: the floor reads the linear powers of
		// all of floorHistory, the voice tests both forms of the window's.
		db := sample.Data
		lin := make([]float32, n)
		for c, v := range sample.Data {
			if v != v || math.IsInf(float64(v), 0) {
				if &db[0] == &sample.Data[0] {
					db = slices.Clone(sample.Data)
				}
				v, db[c] = -200, -200
			}
			lin[c] = dbToLin(v)
		}
		hist = append(hist, lin)
		if sample.Timestamp.After(now.Add(-windowDuration)) {
			s.frames = append(s.frames, db)
			s.lin = append(s.lin, lin)
		}
	}
	if n < 8 || len(s.frames) < 8 {
		return []VoiceActivity{}
	}
	s.floor = voiceFloor(hist, buffer.BinWidth)
	s.floorLin = make([]float32, n)
	for c, f := range s.floor {
		s.floorLin[c] = dbToLin(f)
	}
	for _, f := range s.lin {
		for c, p := range f {
			s.avg[c] += p
		}
	}
	for c := range s.avg {
		s.avg[c] /= float32(len(s.lin))
		s.avgDB[c] = linToDB(s.avg[c])
		s.sd[c] = float32(math.NaN())
	}
	smooth := movingMean(s.avg, int(math.Round(regionSmoothHz/s.binWidth))/2)
	s.excess = make([]float32, n)
	for c := range smooth {
		s.excess[c] = linToDB(smooth[c]) - s.floor[c]
	}
	regions := s.regions()
	s.sigma = s.noiseScatter(regions)

	var dets []voiceDetection
	for _, r := range regions {
		s.classify(r[0], r[1], &dets)
	}

	// SSB voice inside an AM station's span is one of its sidebands.
	var out []VoiceActivity
	for _, d := range dets {
		inAM := false
		for _, a := range dets {
			if a.am && !d.am && d.dial >= s.hz(float64(a.lo)-0.5) && d.dial <= s.hz(float64(a.hi)+0.5) {
				inAM = true
			}
		}
		if inAM || d.m.snr < params.MinSNR || d.conf < params.MinConfidence {
			continue
		}
		out = append(out, s.activity(d))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].EstimatedDialFreq < out[j].EstimatedDialFreq })
	if out == nil {
		out = []VoiceActivity{}
	}
	return out
}

// movingMean is each value the mean of those within k either side.
func movingMean(v []float32, k int) []float32 {
	out := make([]float32, len(v))
	if k <= 0 {
		copy(out, v)
		return out
	}
	pre := make([]float64, len(v)+1)
	for i, x := range v {
		pre[i+1] = pre[i] + float64(x)
	}
	for i := range v {
		a, b := imax(0, i-k), imin(len(v), i+k+1)
		out[i] = float32((pre[b] - pre[a]) / float64(b-a))
	}
	return out
}

// regions are the runs of bins over the floor: from ThresholdDB on, while
// half that, gaps up to regionBridgeHz bridged.
func (s *voiceScan) regions() [][2]int {
	start := s.params.ThresholdDB
	keep := start / 2
	bridge := int(math.Floor(regionBridgeHz / s.binWidth))
	ex := s.excess
	n := len(ex)
	var out [][2]int
	for i := 0; i < n; {
		if ex[i] < start {
			i++
			continue
		}
		lo := i
		for lo > 0 && ex[lo-1] >= keep {
			lo--
		}
		hi, gap := i, 0
		for j := i + 1; j < n; j++ {
			if ex[j] >= keep {
				hi, gap = j, 0
			} else if gap++; gap > bridge {
				break
			}
		}
		if len(out) > 0 && lo <= out[len(out)-1][1]+bridge+1 {
			out[len(out)-1][1] = imax(out[len(out)-1][1], hi)
		} else {
			out = append(out, [2]int{lo, hi})
		}
		i = hi + 1
	}
	return out
}

// noiseScatter is one bin's frame-to-frame scatter (dB) where there is only
// noise: the median, over every tenth bin well away from any region, of each
// bin's standard deviation over the window.
func (s *voiceScan) noiseScatter(regions [][2]int) float32 {
	n := len(s.excess)
	away := make([]bool, n)
	for i := range away {
		away[i] = true
	}
	for _, r := range regions {
		for c := imax(0, r[0]-3); c < imin(n, r[1]+4); c++ {
			away[c] = false
		}
	}
	var sds []float32
	for c := 0; c < n; c += 10 {
		if away[c] && s.excess[c] < 1 {
			sds = append(sds, s.sdDB(c))
		}
	}
	if len(sds) < 10 {
		return 2
	}
	return float32(math.Max(float64(quantile32(sds, 0.5)), 0.05))
}

// voiceMinWidth is the least width voice this far over the noise shows.
func (s *voiceScan) voiceMinWidth(snr float32) float64 {
	return float64(s.params.MinBandwidth) + math.Min(voiceWidenHzPerDB*math.Max(float64(snr)-voiceWidenFromDB, 0), voiceWidenMaxHz)
}

func (s *voiceScan) isVoice(m voiceMetrics) bool {
	return m.movement >= voiceMove && m.fill >= voiceFill && m.tonal <= voiceTonalDB
}

func clamp01(x float64) float64 { return math.Max(0, math.Min(1, x)) }

// confidence scores a voice-width region that is not steady: from
// voicePassConfidence to 1 by how clearly it passes the voice tests and how
// strong it is, or below voicePassConfidence by how near it came to the test
// it failed worst.
func (s *voiceScan) confidence(m voiceMetrics) float32 {
	if s.isVoice(m) {
		margin := (clamp01(float64(m.movement-voiceMove)/voiceMove) +
			clamp01(float64(m.fill-voiceFill)/(1-voiceFill)) +
			clamp01(float64(voiceTonalDB-m.tonal)/voiceTonalDB) +
			clamp01(float64(m.snr-voiceMinFoundSNR)/15)) / 4
		return float32(voicePassConfidence + (1-voicePassConfidence)*margin)
	}
	r := math.Min(clamp01(float64(m.movement/voiceMove)), clamp01(float64(m.fill/voiceFill)))
	if m.tonal > voiceTonalDB {
		r = math.Min(r, voiceTonalDB/float64(m.tonal))
	}
	return float32(voicePassConfidence * r * r)
}

// classify decides what a region is, adding what is reported to out.
func (s *voiceScan) classify(lo, hi int, out *[]voiceDetection) {
	w := s.width(lo, hi)
	if w >= amMinHz && w <= amMaxHz {
		if d, ok := s.am(lo, hi); ok {
			*out = append(*out, d)
			return
		}
	}
	if w >= 2*splitMinPartHz {
		if v, ok := s.valley(lo, hi); ok {
			s.classify(lo, v-1, out)
			s.classify(v+1, hi, out)
			return
		}
	}
	m := s.metrics(lo, hi)
	if m.snr < voiceMinFoundSNR || w <= carrierMaxHz {
		return
	}
	if w < s.voiceMinWidth(m.snr) || w > float64(s.params.MaxBandwidth) {
		return
	}
	if m.presence >= steadyPresence && m.movement < steadyMove {
		return // steady: a data signal, carrier or noise source
	}
	if !s.isVoice(m) {
		// One sideband and its carrier at the edge: an AM station whose other
		// sideband is lost or weak.
		if pk, a, b, ok := s.edgeCarrier(lo, hi); ok && s.isVoice(s.metrics(a, b)) {
			*out = append(*out, voiceDetection{lo: lo, hi: hi, am: true, dial: s.peakHz(imax(pk-1, 0), imin(pk+1, len(s.avg)-1)),
				m: m, conf: s.confidence(s.metrics(a, b)), method: "window-am"})
			return
		}
	}
	conf := s.confidence(m)
	if conf < voiceLeastConfidence {
		return
	}
	usb := ssbModeFor(uint64(s.hz(float64(lo+hi)/2))) == "USB"
	method := "window-convention"
	need := float32(tiltDB)
	if s.width(lo, hi) < tiltNarrowHz || (m.tilt > 0) != usb {
		need = tiltAgainstDB
	}
	if m.tilt >= need || m.tilt <= -need {
		usb, method = m.tilt > 0, "window-tilt"
	}
	dial := s.dial(lo, hi, usb)
	// A steady carrier where the dial would be: one sideband of an AM station.
	if c, ok := s.carrierNear(dial, lo, hi); ok {
		*out = append(*out, voiceDetection{lo: lo, hi: hi, am: true, dial: c, m: m, conf: conf, method: "window-am"})
		return
	}
	*out = append(*out, voiceDetection{lo: lo, hi: hi, usb: usb, dial: dial, m: m, conf: conf, method: method})
}

// metrics measures a region over the window.
func (s *voiceScan) metrics(lo, hi int) voiceMetrics {
	k := hi - lo + 1
	var noise float32
	for c := lo; c <= hi; c++ {
		noise += s.floorLin[c]
	}
	e := make([]float32, len(s.frames))
	edb := make([]float32, len(s.frames))
	var mean, meanDB, meanDB2 float64
	present := 0
	noiseDB := linToDB(noise)
	for t, f := range s.lin {
		var p float32
		for c := lo; c <= hi; c++ {
			p += f[c]
		}
		e[t] = p
		edb[t] = linToDB(p)
		mean += float64(p)
		meanDB += float64(edb[t])
		meanDB2 += float64(edb[t]) * float64(edb[t])
		if edb[t]-noiseDB >= 3 {
			present++
		}
	}
	tf := float64(len(s.frames))
	meanDB /= tf
	p80 := quantile32(e, 0.8)
	speaking := float32(math.Max(float64(p80-noise), float64(noise)*1e-3))

	// Frame-to-frame changes against the noise's: a bin's scatter over the
	// root of k bins, root 2 for a difference. Their 70th percentile, which a
	// single step (a data signal starting or stopping) doesn't move but
	// speech's many do; for Gaussian changes it is 1.036 sigma.
	d := make([]float32, 0, len(edb))
	for t := 1; t < len(edb); t++ {
		d = append(d, float32(math.Abs(float64(edb[t]-edb[t-1]))))
	}
	movement := quantile32(d, 0.7) / float32(1.036*math.Sqrt2*float64(s.sigma)/math.Sqrt(float64(k)))

	ex := make([]float32, k)
	filled := 0
	for i := range ex {
		ex[i] = s.excessLin(lo + i)
		if ex[i] >= dbToLin(fillDB)-1 {
			filled++
		}
	}
	near := imax(1, int(math.Round(tonalNearHz/s.binWidth)))
	n := len(s.avg)
	var tonal float32
	for c := lo; c <= hi; c++ {
		if s.sdDB(c) > tonalSteadyDB {
			continue
		}
		var sum float32
		cnt := 0
		for j := imax(0, c-2*near); j <= c-near && j >= 0; j++ {
			sum += s.avg[j]
			cnt++
		}
		for j := c + near; j <= c+2*near && j < n; j++ {
			sum += s.avg[j]
			cnt++
		}
		if cnt > 0 {
			if v := s.avgDB[c] - linToDB(sum/float32(cnt)); v > tonal {
				tonal = v
			}
		}
	}
	third := imax(1, k/3)
	var lower, upper float32
	for i := 0; i < third; i++ {
		lower += ex[i]
		upper += ex[k-third+i]
	}
	return voiceMetrics{
		snr:      linToDB(speaking) - linToDB(noise),
		levelDB:  linToDB(speaking),
		movement: movement,
		fill:     float32(filled) / float32(k),
		tonal:    tonal,
		presence: float32(present) / float32(tf),
		tilt:     linToDB(lower) - linToDB(upper),
		powerSD:  float32(math.Sqrt(math.Max(0, meanDB2/tf-meanDB*meanDB))),
	}
}

// valley is the deepest valley that splits a region in two, each part at
// least splitMinPartHz.
func (s *voiceScan) valley(lo, hi int) (int, bool) {
	m := int(math.Ceil(splitMinPartHz / s.binWidth))
	if hi < lo+2*m {
		return 0, false
	}
	ex := s.excess
	best, depth, found := 0, float32(splitDB), false
	for v := lo + m; v <= hi-m; v++ {
		l, r := ex[lo], ex[v+1]
		for _, x := range ex[lo:v] {
			l = fmax32(l, x)
		}
		for _, x := range ex[v+1 : hi+1] {
			r = fmax32(r, x)
		}
		if d := fmin32(l, r) - ex[v]; d >= depth && ex[v] <= splitFloorDB {
			best, depth, found = v, d, true
		}
	}
	return best, found
}

// peakHz is the strongest bin's frequency, between bins by a parabola through
// its neighbours (in dB).
func (s *voiceScan) peakHz(lo, hi int) float64 {
	k := s.argmax(lo, hi)
	off := 0.0
	if k > 0 && k+1 < len(s.avg) {
		l, c, r := float64(s.avgDB[k-1]), float64(s.avgDB[k]), float64(s.avgDB[k+1])
		if den := l - 2*c + r; den < 0 {
			off = math.Max(-0.5, math.Min(0.5, 0.5*(l-r)/den))
		}
	}
	return s.hz(float64(k) + off)
}

// dial puts a voice region's dial on its suppressed carrier. With bins as wide
// as a transmit filter's low cut (radiod's 200 Hz), the bin holding the
// carrier reads a few dB under its neighbour and the next one out falls to
// the noise: that cliff (carrierFreqHz) is the carrier. Where there is no such
// cliff, or it disagrees with the strong edge, the dial is edgeToDialHz beyond
// the strong edge (edgeDialHz).
func (s *voiceScan) dial(lo, hi int, usb bool) float64 {
	edge := s.edgeDialHz(lo, hi, usb)
	if c := carrierFreqHz(s.avgDB, lo, hi, !usb, s.binWidth, s.start); !math.IsNaN(c) && math.Abs(c-edge) <= cliffAgreeHz {
		return c
	}
	return edge
}

// edgeDialHz is where the smoothed mean rises to edgeDB under the level in
// the kilohertz inside the carrier-side edge (between bins by
// interpolation), moved edgeToDialHz outward: below it for USB, above it for
// LSB.
func (s *voiceScan) edgeDialHz(lo, hi int, usb bool) float64 {
	ex := s.excess
	n := len(ex)
	span := int(math.Round(1000 / s.binWidth))
	span = imax(2, imin(span, hi-lo+1))
	var inside []float32
	if usb {
		inside = append(inside, ex[lo:lo+span]...)
	} else {
		inside = append(inside, ex[hi+1-span:hi+1]...)
	}
	thr := quantile32(inside, 0.7) - edgeDB
	frac := func(a, b float32) float64 {
		if math.Abs(float64(b-a)) < 1e-6 {
			return 0.5
		}
		return clamp01(float64((thr - a) / (b - a)))
	}
	var edge float64
	if usb {
		first := imax(0, lo-4)
		c := first
		for c < hi && ex[c] < thr {
			c++
		}
		if c == first {
			edge = float64(c) - 0.5
		} else {
			edge = float64(c) - 1 + frac(ex[c-1], ex[c])
		}
		return s.hz(edge) - edgeToDialHz
	}
	first := imin(hi+4, n-1)
	c := first
	for c > lo && ex[c] < thr {
		c--
	}
	if c == first {
		edge = float64(c) + 0.5
	} else {
		edge = float64(c) + 1 - frac(ex[c+1], ex[c])
	}
	return s.hz(edge) + edgeToDialHz
}

// carrierFreqHz finds the suppressed carrier of an SSB block of data (dB): the
// centre of the bin just inside the steepest drop at the block's carrier-side
// edge (the upper for LSB), searched carrierSearchBins either side of it.
//
// The bin holding the carrier gets only the audio above the transmit
// filter's low cut, plus spill from its stronger neighbour, so it reads a few
// dB under that neighbour; the bin beyond it, all on the far side of the
// carrier, falls by 13-19 dB to the noise. The steepest drop is therefore
// the carrier however strong the station's low audio is or how strong the
// station is -- an edge taken at a fixed level instead wanders a bin either
// way with both. A station on x.5 kHz, between two bins, shows up in one of
// them, 100 Hz off, which smartRoundTo500Hz puts back.
//
// The drop must be at least carrierCliffMinDB, from a bin no more than 12 dB
// below the block's passband level (its 70th percentile), so that two noise
// bins are never mistaken for it. Returns NaN when there is no such drop.
func carrierFreqHz(data []float32, startBin, endBin int, lsb bool, binWidth float64, startFreq uint64) float64 {
	if startBin < 0 || endBin >= len(data) || startBin >= endBin {
		return math.NaN()
	}
	sorted := make([]float32, endBin-startBin+1)
	copy(sorted, data[startBin:endBin+1])
	slices.Sort(sorted)
	minTop := sorted[len(sorted)*70/100] - 12

	best, bestDrop := -1, float32(carrierCliffMinDB)
	if lsb {
		first := endBin - carrierSearchBins
		if first < startBin {
			first = startBin
		}
		for k := first; k <= endBin+carrierSearchBins && k+1 < len(data); k++ {
			if drop := data[k] - data[k+1]; data[k] >= minTop && drop >= bestDrop {
				best, bestDrop = k, drop
			}
		}
	} else {
		first := startBin + carrierSearchBins
		if first > endBin {
			first = endBin
		}
		for k := first; k >= startBin-carrierSearchBins && k-1 >= 0; k-- {
			if drop := data[k] - data[k-1]; data[k] >= minTop && drop >= bestDrop {
				best, bestDrop = k, drop
			}
		}
	}
	if best < 0 {
		return math.NaN()
	}
	return float64(startFreq) + float64(best)*binWidth
}

// carrierNear is a steady carrier within carrierAtDialHz of a voice region's
// dial (outside the region too), standing over the region as an AM station's
// carrier stands over its sidebands: its frequency.
func (s *voiceScan) carrierNear(dial float64, lo, hi int) (float64, bool) {
	n := len(s.avg)
	at := func(f float64) int {
		return int(math.Max(0, math.Min(float64(n-1), math.Round((f-float64(s.start))/s.binWidth))))
	}
	pk := s.argmax(at(dial-carrierAtDialHz), at(dial+carrierAtDialHz))
	guard := imax(1, int(math.Ceil(150/s.binWidth)))
	var side []float32
	for c := lo; c <= hi; c++ {
		if c+guard < pk || c > pk+guard {
			side = append(side, linToDB(s.excessLin(c)))
		}
	}
	if len(side) == 0 || linToDB(s.excessLin(pk)) < quantile32(side, 0.5)+amCarrierDB || !s.isCarrier(pk) {
		return 0, false
	}
	return s.peakHz(imax(pk-1, 0), imin(pk+1, n-1)), true
}

// edgeCarrier is a steady carrier within carrierAtDialHz of either edge of a
// region, standing over the rest as an AM station's carrier does: it, and the
// rest of the region clear of it.
func (s *voiceScan) edgeCarrier(lo, hi int) (pk, a, b int, ok bool) {
	span := imax(1, int(math.Round(carrierAtDialHz/s.binWidth)))
	guard := imax(1, int(math.Ceil(150/s.binWidth)))
	best := -1
	for _, r := range [][2]int{{lo, imin(lo+span, hi)}, {imax(hi-span, lo), hi}} {
		p := s.argmax(r[0], r[1])
		ra, rb := lo, p-guard-1
		if p-lo < hi-p {
			ra, rb = p+guard+1, hi
		}
		if rb <= ra+4 {
			continue
		}
		rest := make([]float32, 0, rb-ra+1)
		for c := ra; c <= rb; c++ {
			rest = append(rest, linToDB(s.excessLin(c)))
		}
		if linToDB(s.excessLin(p)) >= quantile32(rest, 0.5)+amCarrierDB && s.isCarrier(p) &&
			(best < 0 || s.avg[p] > s.avg[best]) {
			best, a, b = p, ra, rb
		}
	}
	return best, a, b, best >= 0
}

// am reports a region as an AM station: a carrier near its middle standing
// well over two sidebands of like strength that move and fill as voice does.
func (s *voiceScan) am(lo, hi int) (voiceDetection, bool) {
	pk := s.argmax(lo, hi)
	if math.Abs(float64(pk)-float64(lo+hi)/2) > amCentre*float64(hi-lo+1) {
		return voiceDetection{}, false
	}
	guard := imax(1, int(math.Ceil(150/s.binWidth)))
	if pk < lo+guard+2 || pk+guard+2 > hi {
		return voiceDetection{}, false
	}
	var side []float32
	var l, u float64
	for c := lo; c < pk-guard; c++ {
		side = append(side, linToDB(s.excessLin(c)))
		l += float64(s.excessLin(c))
	}
	for c := pk + guard + 1; c <= hi; c++ {
		side = append(side, linToDB(s.excessLin(c)))
		u += float64(s.excessLin(c))
	}
	if linToDB(s.excessLin(pk)) < quantile32(side, 0.5)+amCarrierDB {
		return voiceDetection{}, false
	}
	l /= float64(imax(1, pk-guard-lo))
	u /= float64(imax(1, hi-pk-guard))
	if math.Abs(float64(linToDB(float32(l))-linToDB(float32(u)))) > amSymmetryDB || !s.isCarrier(pk) {
		return voiceDetection{}, false
	}
	ml, mu := s.metrics(lo, pk-guard-1), s.metrics(pk+guard+1, hi)
	if fmax32(ml.movement, mu.movement) < voiceMove || fmin32(ml.fill, mu.fill) < voiceFill {
		return voiceDetection{}, false
	}
	if correlation(s.framePowerDB(lo, pk-guard-1), s.framePowerDB(pk+guard+1, hi)) < amSidebandCorr {
		return voiceDetection{}, false
	}
	all := s.metrics(lo, hi)
	if all.snr < voiceMinFoundSNR {
		return voiceDetection{}, false
	}
	side2 := ml
	if mu.movement > ml.movement {
		side2 = mu
	}
	side2.snr = all.snr
	return voiceDetection{lo: lo, hi: hi, am: true, dial: s.peakHz(imax(pk-1, 0), pk+1), m: all,
		conf: s.confidence(side2), method: "window-am"}, true
}

// isCarrier reports whether bin c holds a carrier through the window: steady
// to amCarrierSDdB, or faded but always standing clear (see amFadeShare).
func (s *voiceScan) isCarrier(c int) bool {
	if s.sdDB(c) <= amCarrierSDdB {
		return true
	}
	n := len(s.avg)
	if c < 3 || c+3 >= n {
		return false
	}
	clear := 0
	over := make([]float32, len(s.frames))
	for t, f := range s.frames {
		around := linToDB((s.lin[t][c-3] + s.lin[t][c-2] + s.lin[t][c+2] + s.lin[t][c+3]) / 4)
		if f[c] >= around+amCarrierDB {
			clear++
		}
		over[t] = f[c] - s.floor[c]
	}
	return float64(clear) >= amFadeShare*float64(len(s.frames)) && quantile32(over, 0.25) >= amCarrierDB
}

// framePowerDB is a block's power in each of the window's frames, dB.
func (s *voiceScan) framePowerDB(lo, hi int) []float64 {
	out := make([]float64, len(s.lin))
	for t, f := range s.lin {
		var p float32
		for c := lo; c <= hi; c++ {
			p += f[c]
		}
		out[t] = float64(linToDB(p))
	}
	return out
}

// correlation is the Pearson correlation of a and b; 0 when either is flat.
func correlation(a, b []float64) float64 {
	n := float64(len(a))
	var sa, sb float64
	for i := range a {
		sa += a[i]
		sb += b[i]
	}
	ma, mb := sa/n, sb/n
	var cov, va, vb float64
	for i := range a {
		cov += (a[i] - ma) * (b[i] - mb)
		va += (a[i] - ma) * (a[i] - ma)
		vb += (b[i] - mb) * (b[i] - mb)
	}
	if va <= 0 || vb <= 0 {
		return 0
	}
	return cov / math.Sqrt(va*vb)
}

// activity is a detection as the API reports it.
func (s *voiceScan) activity(d voiceDetection) VoiceActivity {
	round := func(f float64) uint64 {
		return smartRoundTo500Hz(uint64(math.Round(math.Max(f, 0))), s.params.RoundingInterval)
	}
	mode := "LSB"
	if d.am {
		mode = "AM"
	} else if d.usb {
		mode = "USB"
	}
	dial := round(d.dial)
	alternatives := []uint64{}
	if !d.am {
		for _, f := range []float64{d.dial - s.binWidth, d.dial + s.binWidth} {
			if alt := round(f); alt != dial && !slices.Contains(alternatives, alt) {
				alternatives = append(alternatives, alt)
			}
		}
	}
	var sum, peak, floor float64
	peak = math.Inf(-1)
	for c := d.lo; c <= d.hi; c++ {
		sum += float64(s.avg[c])
		peak = math.Max(peak, float64(s.avgDB[c]))
		floor += float64(dbToLin(s.floor[c]))
	}
	k := float64(d.hi - d.lo + 1)
	avgDB := linToDB(float32(sum / k))
	startF := math.Max(0, s.hz(float64(d.lo)-0.5))
	endF := s.hz(float64(d.hi) + 0.5)
	shape := "voice"
	if d.am {
		shape = "am"
	}
	return VoiceActivity{
		StartFreq:            uint64(math.Round(startF)),
		EndFreq:              uint64(math.Round(endF)),
		CenterFreq:           uint64(math.Round((startF + endF) / 2)),
		Bandwidth:            uint64(math.Round(endF - startF)),
		EstimatedDialFreq:    dial,
		Mode:                 mode,
		AvgSignalDB:          avgDB,
		PeakSignalDB:         float32(peak),
		SignalAboveNoise:     avgDB - linToDB(float32(floor/k)),
		SNR:                  d.m.snr,
		SpectralShape:        shape,
		PowerStdDev:          d.m.powerSD,
		Confidence:           d.conf,
		DetectionMethod:      d.method,
		AlternativeDialFreqs: alternatives,
		StartBin:             d.lo,
		EndBin:               d.hi,
	}
}

// smartRoundTo500Hz rounds an estimated dial frequency to where operators
// actually sit: a whole kHz if within voiceWholeKHzHz of one, otherwise the
// x.500 between. The estimate is good to a few hundred Hz, so a finer answer
// would be false precision; whole kHz get the wider share because they are
// the more common choice. roundingInterval is no longer used.
func smartRoundTo500Hz(freq uint64, roundingInterval uint64) uint64 {
	whole := ((freq + 500) / 1000) * 1000
	if absDiffUint64(freq, whole) <= voiceWholeKHzHz {
		return whole
	}
	return ((freq + 250) / 500) * 500
}

// imax, imin, fmax32 and fmin32 stand in for the built-in max and min, which
// this package shadows (rotctl.go's float64 max; a test file's int min).
func imax(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func imin(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func fmax32(a, b float32) float32 {
	if a > b {
		return a
	}
	return b
}

func fmin32(a, b float32) float32 {
	if a < b {
		return a
	}
	return b
}

// ============================================================================
// API Handlers (Unchanged)
// ============================================================================

// handleVoiceActivity serves voice activity detection for a specific band
func handleVoiceActivity(w http.ResponseWriter, r *http.Request, nfm *NoiseFloorMonitor, ipBanManager *IPBanManager, rateLimiter *FFTRateLimiter) {
	// Check if IP is banned
	if checkIPBan(w, r, ipBanManager) {
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if nfm == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Noise floor monitoring is not enabled",
		})
		return
	}

	// Get band parameter (required)
	band := r.URL.Query().Get("band")
	if band == "" {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "band parameter is required (e.g., 20m, 40m)",
		})
		return
	}

	// Return empty results for 2200m, 630m, and 30m bands
	if band == "2200m" || band == "630m" || band == "30m" {
		params := DefaultDetectionParams()
		response := VoiceActivityResponse{
			Band:            band,
			Timestamp:       time.Now().Format("2006-01-02T15:04:05Z07:00"),
			NoiseFloorDB:    0,
			ThresholdDB:     params.ThresholdDB,
			MinBandwidth:    params.MinBandwidth,
			MaxBandwidth:    params.MaxBandwidth,
			Activities:      []VoiceActivity{},
			TotalActivities: 0,
			BandType:        "excluded",
		}
		w.WriteHeader(http.StatusOK)
		if err := json.NewEncoder(w).Encode(response); err != nil {
			log.Printf("Error encoding voice activity response: %v", err)
		}
		return
	}

	// Get optional parameters
	thresholdDBStr := r.URL.Query().Get("threshold_db")
	minBandwidthStr := r.URL.Query().Get("min_bandwidth")
	maxBandwidthStr := r.URL.Query().Get("max_bandwidth")
	minSNRStr := r.URL.Query().Get("min_snr")
	minConfidenceStr := r.URL.Query().Get("min_confidence")

	// Start with defaults
	params := DefaultDetectionParams()

	// Parse threshold (default 3 dB over the floor, on the window's mean spectrum)
	if thresholdDBStr != "" {
		if val, err := strconv.ParseFloat(thresholdDBStr, 32); err == nil && val > 0 && val < 50 {
			params.ThresholdDB = float32(val)
		}
	}

	// Parse min bandwidth (default 1000 Hz; more is asked of strong signals)
	if minBandwidthStr != "" {
		if val, err := strconv.ParseUint(minBandwidthStr, 10, 64); err == nil && val > 0 {
			params.MinBandwidth = val
		}
	}

	// Parse max bandwidth (default 8000 Hz)
	if maxBandwidthStr != "" {
		if val, err := strconv.ParseUint(maxBandwidthStr, 10, 64); err == nil && val > params.MinBandwidth {
			params.MaxBandwidth = val
		}
	}

	// Parse min SNR (default 3 dB)
	if minSNRStr != "" {
		if val, err := strconv.ParseFloat(minSNRStr, 32); err == nil && val > 0 {
			params.MinSNR = float32(val)
		}
	}

	// Parse min confidence (default 0.7)
	if minConfidenceStr != "" {
		if val, err := strconv.ParseFloat(minConfidenceStr, 32); err == nil && val >= 0 && val <= 1 {
			params.MinConfidence = float32(val)
		}
	}

	// Rate limit: 4 requests per second
	clientIP := getClientIP(r)
	if !rateLimiter.AllowRequest(clientIP, "voice-activity") {
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Maximum 4 requests per second.",
		})
		log.Printf("Voice activity rate limit exceeded for IP: %s, band: %s", clientIP, band)
		return
	}

	// Get FFT buffer for the band
	buffer, ok := nfm.fftBufferSnapshot(band)

	if !ok {
		w.WriteHeader(http.StatusNoContent)
		json.NewEncoder(w).Encode(map[string]string{
			"message": fmt.Sprintf("No FFT buffer found for band %s", band),
		})
		return
	}

	activities := voiceActivityForBand(buffer, band, params)

	// Enrich with DX cluster callsigns (no-op when DX cluster is disabled/nil).
	// Precise coordinates requested: this response serialises dx_latitude /
	// dx_longitude.
	activities = enrichWithDXCallsigns(activities, true)

	// Get averaged FFT for noise floor calculation and timestamp
	fft := buffer.GetAveragedFFT(5 * time.Second)
	var noiseFloor float32
	var timestamp string
	if fft != nil {
		noiseFloor = estimateNoiseFloor(fft.Data)
		timestamp = fft.Timestamp.Format("2006-01-02T15:04:05Z07:00")
	} else {
		noiseFloor = 0
		timestamp = time.Now().Format("2006-01-02T15:04:05Z07:00")
	}

	// Build response
	response := VoiceActivityResponse{
		Band:            band,
		Timestamp:       timestamp,
		NoiseFloorDB:    noiseFloor,
		ThresholdDB:     params.ThresholdDB,
		MinBandwidth:    params.MinBandwidth,
		MaxBandwidth:    params.MaxBandwidth,
		Activities:      activities,
		TotalActivities: len(activities),
		BandType:        "normal",
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding voice activity response: %v", err)
	}

}

// GetVoiceActivityForBand is a helper function to get voice activity programmatically.
// Uses the same cache-backed path as handleVoiceActivity so results are consistent.
func GetVoiceActivityForBand(nfm *NoiseFloorMonitor, band string, params DetectionParams) ([]VoiceActivity, error) {
	if nfm == nil {
		return nil, fmt.Errorf("noise floor monitor not available")
	}

	// Return empty for excluded bands
	if band == "2200m" || band == "630m" || band == "30m" {
		return []VoiceActivity{}, nil
	}

	buffer, ok := nfm.fftBufferSnapshot(band)

	if !ok {
		return nil, fmt.Errorf("no FFT buffer found for band %s", band)
	}

	filtered := voiceActivityForBand(buffer, band, params)

	// Enrich with DX cluster callsigns (no-op when DX cluster is disabled/nil).
	// Precise coordinates requested: this response serialises dx_latitude /
	// dx_longitude.
	filtered = enrichWithDXCallsigns(filtered, true)

	return filtered, nil
}

// GetVoiceActivityResponseForBand builds the full VoiceActivityResponse for a band,
// identical to what GET /api/noisefloor/voice-activity?band=X returns.
// Used by the MQTT publisher to avoid duplicating the handler logic.
func GetVoiceActivityResponseForBand(nfm *NoiseFloorMonitor, band string, params DetectionParams) VoiceActivityResponse {
	if nfm == nil {
		return VoiceActivityResponse{
			Band:            band,
			Timestamp:       time.Now().Format("2006-01-02T15:04:05Z07:00"),
			Activities:      []VoiceActivity{},
			TotalActivities: 0,
		}
	}

	// Excluded bands
	if band == "2200m" || band == "630m" || band == "30m" {
		return VoiceActivityResponse{
			Band:            band,
			Timestamp:       time.Now().Format("2006-01-02T15:04:05Z07:00"),
			NoiseFloorDB:    0,
			ThresholdDB:     params.ThresholdDB,
			MinBandwidth:    params.MinBandwidth,
			MaxBandwidth:    params.MaxBandwidth,
			Activities:      []VoiceActivity{},
			TotalActivities: 0,
			BandType:        "excluded",
		}
	}

	buffer, ok := nfm.fftBufferSnapshot(band)

	if !ok {
		return VoiceActivityResponse{
			Band:            band,
			Timestamp:       time.Now().Format("2006-01-02T15:04:05Z07:00"),
			Activities:      []VoiceActivity{},
			TotalActivities: 0,
		}
	}

	filtered := voiceActivityForBand(buffer, band, params)

	// Enrich with DX cluster callsigns (no-op when DX cluster is disabled/nil).
	// Precise coordinates requested: this response serialises dx_latitude /
	// dx_longitude.
	filtered = enrichWithDXCallsigns(filtered, true)

	fft := buffer.GetAveragedFFT(5 * time.Second)
	var noiseFloor float32
	var timestamp string
	if fft != nil {
		noiseFloor = estimateNoiseFloor(fft.Data)
		timestamp = fft.Timestamp.Format("2006-01-02T15:04:05Z07:00")
	} else {
		noiseFloor = 0
		timestamp = time.Now().Format("2006-01-02T15:04:05Z07:00")
	}

	return VoiceActivityResponse{
		Band:            band,
		Timestamp:       timestamp,
		NoiseFloorDB:    noiseFloor,
		ThresholdDB:     params.ThresholdDB,
		MinBandwidth:    params.MinBandwidth,
		MaxBandwidth:    params.MaxBandwidth,
		Activities:      filtered,
		TotalActivities: len(filtered),
		BandType:        "normal",
	}
}

// GetAllBandsVoiceActivity gets voice activity for all configured bands
func GetAllBandsVoiceActivity(nfm *NoiseFloorMonitor, params DetectionParams) map[string][]VoiceActivity {
	if nfm == nil {
		return nil
	}

	result := make(map[string][]VoiceActivity)

	for _, bandConfig := range nfm.config.NoiseFloor.Bands {
		// Skip excluded bands (2200m, 630m, 30m)
		if bandConfig.Name == "2200m" || bandConfig.Name == "630m" || bandConfig.Name == "30m" {
			continue
		}

		activities, err := GetVoiceActivityForBand(nfm, bandConfig.Name, params)
		if err == nil && len(activities) > 0 {
			result[bandConfig.Name] = activities
		}
	}

	return result
}

// handleAllBandsVoiceActivity serves voice activity detection for all bands
func handleAllBandsVoiceActivity(w http.ResponseWriter, r *http.Request, nfm *NoiseFloorMonitor, ipBanManager *IPBanManager, rateLimiter *FFTRateLimiter) {
	// Check if IP is banned
	if checkIPBan(w, r, ipBanManager) {
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if nfm == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Noise floor monitoring is not enabled",
		})
		return
	}

	// Get optional parameters
	thresholdDBStr := r.URL.Query().Get("threshold_db")
	minBandwidthStr := r.URL.Query().Get("min_bandwidth")
	maxBandwidthStr := r.URL.Query().Get("max_bandwidth")
	minSNRStr := r.URL.Query().Get("min_snr")
	minConfidenceStr := r.URL.Query().Get("min_confidence")

	// Start with defaults
	params := DefaultDetectionParams()

	// Parse parameters
	if thresholdDBStr != "" {
		if val, err := strconv.ParseFloat(thresholdDBStr, 32); err == nil && val > 0 && val < 50 {
			params.ThresholdDB = float32(val)
		}
	}

	if minBandwidthStr != "" {
		if val, err := strconv.ParseUint(minBandwidthStr, 10, 64); err == nil && val > 0 {
			params.MinBandwidth = val
		}
	}

	if maxBandwidthStr != "" {
		if val, err := strconv.ParseUint(maxBandwidthStr, 10, 64); err == nil && val > params.MinBandwidth {
			params.MaxBandwidth = val
		}
	}

	if minSNRStr != "" {
		if val, err := strconv.ParseFloat(minSNRStr, 32); err == nil && val > 0 {
			params.MinSNR = float32(val)
		}
	}

	if minConfidenceStr != "" {
		if val, err := strconv.ParseFloat(minConfidenceStr, 32); err == nil && val >= 0 && val <= 1 {
			params.MinConfidence = float32(val)
		}
	}

	// Check rate limit (1 request per 2 seconds per IP)
	clientIP := getClientIP(r)
	if !rateLimiter.AllowRequest(clientIP, "voice-activity") {
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Please wait before making another request.",
		})
		log.Printf("Voice activity all bands rate limit exceeded for IP: %s", clientIP)
		return
	}

	// Get voice activity for all bands
	allActivities := GetAllBandsVoiceActivity(nfm, params)

	// Build response
	response := map[string]interface{}{
		"threshold_db":   params.ThresholdDB,
		"min_bandwidth":  params.MinBandwidth,
		"max_bandwidth":  params.MaxBandwidth,
		"min_snr":        params.MinSNR,
		"min_confidence": params.MinConfidence,
		"bands":          allActivities,
		"total_bands":    len(allActivities),
	}

	// Count total activities across all bands
	totalActivities := 0
	for _, activities := range allActivities {
		totalActivities += len(activities)
	}
	response["total_activities"] = totalActivities

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding all bands voice activity response: %v", err)
	}

}
