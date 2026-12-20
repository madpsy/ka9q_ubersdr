package main

// spot_delivery.go — when the spot stores and their delivery run.
//
// Digital spots (FT8, FT4, FT2, WSPR, JS8) and CW spots (CW, RTTY, JTTY) are
// stored, counted and broadcast by the MultiDecoder and the CWSkimmerClient.
// Those used to exist only with their own source enabled: decoder.yaml's
// decoders, cwskimmer.yaml's telnet connection.  The skimmer's feed
// (skimmer_feed in config.yaml) is a third source, meant for receivers with
// both of those off, so a receiver has spots of a kind whenever any source of
// that kind is on:
//
//	digital: decoder.enabled  or the skimmer feed on
//	CW:      cwskimmer.enabled or the skimmer feed on
//
// The feed is switched on and off without a restart (applySkimmerFeed: the
// config page, and adding or deleting the skimmer addon), so what it delivers
// into always exists: with its decoders off the MultiDecoder runs ingest-only
// (no bands, no reporters), and with cwskimmer.yaml off the CWSkimmerClient
// has no telnet connection.  Their store settings come from decoder.yaml and
// cwskimmer.yaml when present (enabled or not), else from the defaults those
// files ship with.  Idle, they hold no spots and write nothing.
//
// The feed takes over CW entirely: while it is on, cwskimmer.yaml's telnet
// connection is held off (CWSkimmerClient.SetFeedOnly), as it would spot
// every station a second time.

import (
	"log"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"
)

// DigitalSpotsEnabled reports whether this receiver has digital spots: from
// its own decoders, or the skimmer's feed.
func (c *Config) DigitalSpotsEnabled() bool {
	return c.Decoder.Enabled || c.SkimmerFeedEnabled()
}

// CWSpotsEnabled reports whether this receiver has CW spots: from a CW
// Skimmer server (cwskimmer.yaml), or the skimmer's feed.
func (c *Config) CWSpotsEnabled(cw *CWSkimmerConfig) bool {
	return (cw != nil && cw.Enabled) || c.SkimmerFeedEnabled()
}

// cwSpotsHaveQRZPositions reports whether CW spots carry operators' own QRZ
// positions (/api/description's cw_skimmer_callsign_lookup). With the feed on,
// CW comes from it alone, so only the feed counts: it has delivered a CW spot
// placed by QRZ. Otherwise the CW Skimmer client looks callsigns up when
// cwskimmer.yaml says so and the lookup service started.
func cwSpotsHaveQRZPositions(c *Config, cw *CWSkimmerConfig, ah *AdminHandler) bool {
	if c.SkimmerFeedEnabled() {
		return ah != nil && ah.skimmerFeed.HasQRZPositions()
	}
	return cw != nil && cw.Enabled && cw.CallsignLookupEnabled && globalQRZService != nil
}

// resolveConfigPath makes a relative path relative to the config directory,
// or gives def (itself relative to it) when the path is empty.
func resolveConfigPath(configDir, path, def string) string {
	if path == "" {
		return configDir + "/" + def
	}
	if !strings.HasPrefix(path, "/") {
		return configDir + "/" + path
	}
	return path
}

// prepareDecoderStoreConfig readies the decoder's store settings: its
// directories made relative to the config directory and
// spots_log_locators_only defaulted to true.  decoderYAMLLoaded says whether
// decoder.yaml was read; without one, the stores get decoder.yaml.example's
// settings (spots and metrics logged, spots kept 90 days), as the skimmer
// feed may deliver into them at any time and its spots would otherwise go
// nowhere.
func prepareDecoderStoreConfig(cfg *Config, configDir string, decoderYAMLLoaded bool) {
	// A decoder.yaml without spots_log_max_age_days left it at 0, which the
	// retention loop reads as "keep forever", so the spots table grew without
	// bound on any install whose decoder.yaml predates the key. Only a 0 that
	// is actually written in the file means forever.
	if decoderYAMLLoaded && cfg.Decoder.SpotsLogMaxAgeDays == 0 &&
		!yamlSetsKey(filepath.Join(configDir, "decoder.yaml"), "decoder", "spots_log_max_age_days") {
		cfg.Decoder.SpotsLogMaxAgeDays = defaultSpotsLogMaxAgeDays
	}
	d := &cfg.Decoder
	if !d.Enabled && !decoderYAMLLoaded {
		d.SpotsLogEnabled = true
		d.SpotsLogMaxAgeDays = defaultSpotsLogMaxAgeDays
		d.MetricsLogEnabled = true
		d.MetricsLogIntervalSecs = 300
	}

	// The WAV and work directory: the local decoders' only.
	if d.Enabled {
		d.DataDir = resolveConfigPath(configDir, d.DataDir, "decoder_data")
	}
	if d.SpotsLogEnabled {
		d.SpotsLogDataDir = resolveConfigPath(configDir, d.SpotsLogDataDir, "decoder_spots")
		// Default to true (only log/show spots with valid locators). Users
		// must explicitly set it false to log/see all spots; *bool so "not
		// set" is distinguished from "explicitly false".
		if d.SpotsLogLocatorsOnly == nil {
			t := true
			d.SpotsLogLocatorsOnly = &t
		}
	}
	if d.MetricsLogEnabled {
		d.MetricsLogDataDir = resolveConfigPath(configDir, d.MetricsLogDataDir, "decoder_metrics")
		d.MetricsSummaryDataDir = resolveConfigPath(configDir, d.MetricsSummaryDataDir, "decoder_summaries")
	}
}

// prepareCWSkimmerStoreConfig readies the CW store settings: directories made
// relative to the config directory.  loaded says whether cwskimmer.yaml was
// read; without one, the stores get cwskimmer.yaml.example's settings (spots
// and metrics logged) and the file's defaults, as the skimmer feed may
// deliver into them at any time.
func prepareCWSkimmerStoreConfig(cw *CWSkimmerConfig, configDir string, loaded bool) {
	if !loaded {
		applyCWSkimmerDefaults(cw)
		cw.SpotsLogEnabled = true
		cw.MetricsLogEnabled = true
	}
	if cw.SpotsLogEnabled {
		cw.SpotsLogDataDir = resolveConfigPath(configDir, cw.SpotsLogDataDir, "decoder_spots")
	}
	if cw.MetricsLogEnabled {
		cw.MetricsLogDataDir = resolveConfigPath(configDir, cw.MetricsLogDataDir, "cwskimmer_metrics")
		cw.MetricsSummaryDataDir = resolveConfigPath(configDir, cw.MetricsSummaryDataDir, "cwskimmer_summaries")
	}
}

// skimmerFeedOverlapWarnings are the reasons to warn when the skimmer's feed
// is on alongside UberSDR's own sources: the decoders' stations would be
// spotted twice, and reported as the skimmer reports its own; the CW telnet
// client is set aside, which its owner should know.
func skimmerFeedOverlapWarnings(cfg *Config, cw *CWSkimmerConfig, md *MultiDecoder, cwc *CWSkimmerClient) []string {
	if !cfg.SkimmerFeedEnabled() {
		return nil
	}
	var w []string
	if cfg.Decoder.Enabled {
		w = append(w, "decoder.yaml's decoders are on as well as the skimmer feed: a band both decode has its "+
			"FT8/FT4/WSPR/JS8 spots twice, and UberSDR reports its own to PSK Reporter and WSPRNet as the skimmer "+
			"reports its. Set decoder.enabled: false to take digital spots from the skimmer alone.")
	}
	if cw != nil && cw.Enabled {
		w = append(w, "cwskimmer.yaml's CW Skimmer client is enabled, but with the skimmer feed on CW spots come "+
			"from the feed alone: the telnet connection to "+cw.Host+" is held off, and no spots are "+
			"reported to PSK Reporter from it. Set enabled: false in cwskimmer.yaml to silence this.")
	}
	if md == nil {
		w = append(w, "no decoder spot delivery could be made: the skimmer feed's digital spots will be dropped")
	}
	if cwc == nil {
		w = append(w, "no CW spot delivery could be made: the skimmer feed's CW spots will be dropped")
	}
	return w
}

// newSkimmerFeed makes the skimmer feed's client, its digital spots into md
// and its CW-family spots into cwc (each may be nil: those spots are then
// dropped), never to a reporter, and starts it when the feed is on.  The
// client exists either way, so the feed can be switched on later without a
// restart (applySkimmerFeed); the caller stops it at shutdown.
func newSkimmerFeed(cfg *Config, cw *CWSkimmerConfig, md *MultiDecoder, cwc *CWSkimmerClient) *SkimmerFeedClient {
	feed := NewSkimmerFeedClient(cfg.SkimmerFeed, cfg.Receiver.MaxFreq())
	feed.OnDigitalSpot(md.IngestDecode) // nil-safe
	feed.OnCWSpot(cwc.IngestSpot)       // nil-safe
	if cfg.SkimmerFeedEnabled() {
		for _, w := range skimmerFeedOverlapWarnings(cfg, cw, md, cwc) {
			log.Printf("Warning: Skimmer feed: %s", w)
		}
		feed.Start()
	}
	return feed
}

// skimmerFeedSettings are the skimmer_feed values applySkimmerFeed takes:
// nil leaves a value as it is.
type skimmerFeedSettings struct {
	Enabled *bool
	URL     *string
}

// skimmerFeedSettingsFrom reads the skimmer_feed section of a config map (as
// parsed from config.yaml or a config save).  A section that is missing, or
// keys that are, leave those values as they are.
func skimmerFeedSettingsFrom(configMap map[string]interface{}) skimmerFeedSettings {
	var s skimmerFeedSettings
	sec, ok := configMap["skimmer_feed"].(map[string]interface{})
	if !ok {
		return s
	}
	if v, ok := sec["enabled"].(bool); ok {
		s.Enabled = &v
	}
	if v, ok := sec["url"].(string); ok {
		s.URL = &v
	}
	return s
}

// applySkimmerFeed switches the skimmer feed on or off and points it at a URL,
// without a restart: the live state everything reads (DigitalSpotsEnabled,
// CWSpotsEnabled, /api/description, MQTT, the monitors), the CW telnet
// client held off or let go, and the feed's client started, stopped or
// reconnected.  config.yaml is the caller's to write.  It reports whether
// anything changed, and the overlap warnings when the feed is now on.
func applySkimmerFeed(cfg *Config, cw *CWSkimmerConfig, feed *SkimmerFeedClient, md *MultiDecoder, cwc *CWSkimmerClient, s skimmerFeedSettings) (bool, []string) {
	enabled := cfg.SkimmerFeedEnabled()
	if s.Enabled != nil {
		enabled = *s.Enabled
	}
	feedURL := cfg.SkimmerFeed.URL
	if feed != nil {
		feedURL = feed.URL()
	}
	if s.URL != nil {
		feedURL = *s.URL
		if feedURL == "" {
			feedURL = skimmerFeedDefaultURL
		}
	}

	changed := enabled != cfg.SkimmerFeedEnabled()
	// The live state first, then the CW handover: the telnet client is held
	// off before the feed's first CW spot can arrive, and let go only once
	// the feed has stopped.
	if enabled {
		cfg.setSkimmerFeedEnabled(true)
		cwc.SetFeedOnly(true)
	}
	if feed != nil && feed.Reconfigure(enabled, feedURL) {
		changed = true
	}
	if !enabled {
		cfg.setSkimmerFeedEnabled(false)
		cwc.SetFeedOnly(false)
	}
	if !changed {
		return false, nil
	}

	state := "off"
	if enabled {
		state = "on, consuming " + feedURL
	}
	log.Printf("Skimmer feed: switched %s (no restart)", state)
	var warnings []string
	if enabled {
		warnings = skimmerFeedOverlapWarnings(cfg, cw, md, cwc)
		for _, w := range warnings {
			log.Printf("Warning: Skimmer feed: %s", w)
		}
	}
	return true, warnings
}

// defaultSpotsLogMaxAgeDays is decoder.yaml's documented default for
// spots_log_max_age_days.
const defaultSpotsLogMaxAgeDays = 90

// yamlSetsKey reports whether the YAML file at path sets keys (a path of
// nested mapping keys, e.g. "decoder", "spots_log_max_age_days"), whatever
// its value. A file that cannot be read or parsed counts as not setting it.
func yamlSetsKey(path string, keys ...string) bool {
	data, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	var node interface{}
	if err := yaml.Unmarshal(data, &node); err != nil {
		return false
	}
	for _, k := range keys {
		m, ok := node.(map[string]interface{})
		if !ok {
			return false
		}
		if node, ok = m[k]; !ok {
			return false
		}
	}
	return true
}
