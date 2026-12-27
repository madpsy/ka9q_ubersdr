package main

import (
	"context"
	"fmt"
	"log"
	"math"
	"net"
	"os"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"gopkg.in/yaml.v3"
)

// Config represents the application configuration
type Config struct {
	Admin  AdminConfig  `yaml:"admin"`
	Radiod RadiodConfig `yaml:"radiod"`
	// Receiver is derived in LoadConfig from the front end sample rate, never read
	// from YAML. It is the single source of truth for how much spectrum this
	// receiver covers — see receiver_span.go and RECEIVER_SPAN.md.
	Receiver           ReceiverConfig            `yaml:"-"`
	Server             ServerConfig              `yaml:"server"`
	Audio              AudioConfig               `yaml:"audio"`
	Spectrum           SpectrumConfig            `yaml:"spectrum"`
	NoiseFloor         NoiseFloorConfig          `yaml:"noisefloor"`
	Spectrogram        SpectrogramConfig         `yaml:"spectrogram"`
	Decoder            DecoderConfig             `yaml:"decoder"`
	Prometheus         PrometheusConfig          `yaml:"prometheus"`
	MQTT               MQTTConfig                `yaml:"mqtt"`
	Logging            LoggingConfig             `yaml:"logging"`
	Database           DatabaseConfig            `yaml:"database"`
	DXCluster          DXClusterConfig           `yaml:"dxcluster"`
	SkimmerFeed        SkimmerFeedConfig         `yaml:"skimmer_feed"`
	FreeDVReporter     FreeDVReporterConfig      `yaml:"freedv_reporter"`
	Chat               ChatConfig                `yaml:"chat"`
	SpaceWeather       SpaceWeatherConfig        `yaml:"spaceweather"`
	InstanceReporting  InstanceReportingConfig   `yaml:"instance_reporting"`
	FrequencyReference FrequencyReferenceConfig  `yaml:"frequency_reference"`
	Rotctl             RotctlConfig              `yaml:"rotctl"`
	AntSwitch          AntSwitchConfig           `yaml:"ant_switch"`
	GeoIP              GeoIPConfig               `yaml:"geoip"`
	SSHProxy           SSHProxyConfig            `yaml:"ssh_proxy"`
	GPSDO              GPSDOConfig               `yaml:"gpsdo"`
	MCP                MCPConfig                 `yaml:"mcp"`
	Whisper            WhisperConfig             `yaml:"whisper"`
	FreeDVExtension    FreeDVExtensionConfig     `yaml:"freedv_extension"`
	DRMExtension       DRMExtensionConfig        `yaml:"drm_extension"`
	HDRadioExtension   HDRadioExtensionConfig    `yaml:"hdradio_extension"`
	SoundModem         SoundModemExtensionConfig `yaml:"soundmodem_extension"`
	EiBi               EiBiConfig                `yaml:"eibi"`
	DXpeditions        DXpeditionsConfig         `yaml:"dxpeditions"`
	NTP                NTPConfig                 `yaml:"ntp"`
	UI                 UIConfig                  `yaml:"ui"`
	DSP                DSPConfig                 `yaml:"dsp"`
	LookupServices     LookupServicesConfig      `yaml:"lookup_services"`
	MonitorDisplay     MonitorDisplayConfig      `yaml:"monitor_display"`
	Bookmarks          []Bookmark                `yaml:"bookmarks"`
	Bands              []Band                    `yaml:"bands"`
	Extensions         []string                  `yaml:"extensions"`
	DefaultExtension   string                    `yaml:"default_extension,omitempty"`

	// skimmerFeedOn is whether the skimmer feed is on now. It starts as
	// skimmer_feed.enabled and changes without a restart (applySkimmerFeed);
	// nil until InitLiveState, when SkimmerFeed.Enabled is used as it is.
	skimmerFeedOn *atomic.Bool

	// humanCheckOn is the same for server.human_check.enabled.
	humanCheckOn *atomic.Bool
}

// InitLiveState readies the settings that change without a restart. Called
// once, after the config is loaded and before anything reads it.
func (c *Config) InitLiveState() {
	c.skimmerFeedOn = &atomic.Bool{}
	c.skimmerFeedOn.Store(c.SkimmerFeed.Enabled)
	c.humanCheckOn = &atomic.Bool{}
	c.humanCheckOn.Store(c.Server.HumanCheck.Enabled)
}

// HumanCheckEnabled reports whether listeners have to pass the human check now.
func (c *Config) HumanCheckEnabled() bool {
	if c.humanCheckOn != nil {
		return c.humanCheckOn.Load()
	}
	return c.Server.HumanCheck.Enabled
}

// SkimmerFeedEnabled reports whether the skimmer feed is on now: the live
// value, which follows skimmer_feed.enabled as it is changed while running.
func (c *Config) SkimmerFeedEnabled() bool {
	if c == nil {
		return false
	}
	if c.skimmerFeedOn != nil {
		return c.skimmerFeedOn.Load()
	}
	return c.SkimmerFeed.Enabled
}

// setSkimmerFeedEnabled records the feed's live state (see applySkimmerFeed).
func (c *Config) setSkimmerFeedEnabled(on bool) {
	if c.skimmerFeedOn == nil {
		c.SkimmerFeed.Enabled = on
		return
	}
	c.skimmerFeedOn.Store(on)
}

// MonitorDisplayConfig contains settings for the optional Pimoroni Unicorn LED
// matrix display driven by the gudriver package.
type MonitorDisplayConfig struct {
	// Enabled controls whether the display feature is active.
	// When false, no connection is made and all display calls are silently skipped.
	// Default: false
	Enabled bool `yaml:"enabled"`

	// Driver selects the display backend.
	// Currently only "galactic_unicorn" is supported (HTTP POST /display protocol).
	// Default: "galactic_unicorn"
	Driver string `yaml:"driver"`

	// Model is the Pimoroni Unicorn display variant.
	// Informational only — the Pico W firmware auto-detects its own display size.
	//   "galactic" — Galactic Unicorn 53×11 (default)
	//   "stellar"  — Stellar Unicorn 16×16
	//   "cosmic"   — Cosmic Unicorn 32×32
	Model string `yaml:"model"`

	// URL is the base URL of the Pico W HTTP server, e.g. "http://192.168.0.200".
	// Must start with http:// or https://. Trailing slashes are stripped automatically.
	// Default: "http://192.168.0.200"
	URL string `yaml:"url"`

	// TimeoutSeconds is the HTTP request timeout in seconds (1–30).
	// Default: 5
	TimeoutSeconds int `yaml:"timeout_seconds"`

	// InsecureSkipVerify disables TLS certificate verification.
	// Only for self-signed certificates on private LANs.
	// Default: false
	InsecureSkipVerify bool `yaml:"insecure_skip_verify"`
}

// LookupServicesConfig contains settings for callsign lookup providers.
// Only one provider is active at a time, selected by the Provider field.
type LookupServicesConfig struct {
	// Enabled controls whether callsign lookups are performed at all.
	// When false, no external lookup API is called regardless of other settings.
	// Default: false
	Enabled bool `yaml:"enabled"`

	// Provider selects which lookup backend to use.
	// Currently supported: "qrz"
	// Default: "qrz"
	Provider string `yaml:"provider"`

	// RateLimitPerMinute is the maximum number of lookup requests a single session UUID
	// may make per minute via the public /api/lookup endpoint.
	// Set to 0 to disable rate limiting (not recommended for public instances).
	// Default: 10
	RateLimitPerMinute int `yaml:"rate_limit_per_minute"`

	// CacheMaxSize is the maximum number of callsign results to hold in memory.
	// When the limit is reached, expired entries are evicted first; if still over
	// the limit, the entries closest to expiry are removed to make room.
	// Default: 1000
	CacheMaxSize int `yaml:"cache_max_size"`

	// ImageCacheMaxSize is the maximum number of proxied QRZ profile images to
	// hold on disk (/dev/shm) and in memory at once. This is independent of
	// CacheMaxSize (the callsign cache) since images are much larger than a
	// callsign record; a smaller limit keeps /dev/shm usage bounded even when
	// the callsign cache holds many more entries.
	// When the limit is reached, expired entries are evicted first; if still over
	// the limit, the entries closest to expiry are removed to make room.
	// Default: 100
	ImageCacheMaxSize int `yaml:"image_cache_max_size"`

	// TrustedContainers lists Docker container names permitted to call
	// /api/lookup WITHOUT a session UUID.  Intended for server-side addons
	// (e.g. the dxcluster addon) that enrich spots with QRZ data.  Each named
	// container must connect directly on the internal Docker network so its
	// own container IP is the TCP peer.
	//
	// SECURITY: this list ONLY grants UUID-free lookups.  Unlike
	// server.trusted_containers it does NOT confer trusted-proxy privileges —
	// these containers cannot spoof X-Real-IP / X-Forwarded-For headers.  Their
	// IPs are resolved into the name→IP map (for IsContainerIP matching) but are
	// deliberately excluded from the trusted-proxy IP set.
	//
	// Default: ["dxcluster"].  Set to [] to disable.
	TrustedContainers []string `yaml:"trusted_containers"`

	// TrustAllAddons grants the same UUID-free lookup access to every enabled
	// addon in addons.yaml, matched on its container hostname, in addition to
	// TrustedContainers.  The addon list is re-read live, so installing an
	// addon is all an operator has to do.  Proxy containers (the built-in
	// tunnel/caddy names and server.trusted_containers) are never trusted this
	// way, even if an addon entry names one as its host.
	//
	// Default: true.  Set to false to trust only TrustedContainers.
	TrustAllAddons *bool `yaml:"trust_all_addons"`

	// TrustedContainerRateLimit is the maximum number of lookups per minute
	// allowed for EACH trusted container (keyed per container name).
	// Cached/in-flight callsigns still receive the usual 10× allowance.
	// Default: 60.
	TrustedContainerRateLimit int `yaml:"trusted_container_rate_limit"`

	// QRZ contains credentials for the QRZ.com XML subscription API.
	QRZ QRZConfig `yaml:"qrz"`
}

// QRZConfig contains credentials for the QRZ.com XML Data subscription API.
// A paid XML Data subscription is required (free accounts are not supported).
type QRZConfig struct {
	// Username is the QRZ.com login callsign.
	Username string `yaml:"username"`
	// Password is the QRZ.com XML subscription password
	// (may differ from the website login password — set in QRZ account settings).
	Password string `yaml:"password"`
}

// DSPConfig contains settings for the ubersdr-dsp noise reduction gRPC container.
// The container exposes a bidirectional gRPC stream (ProcessAudio) that accepts
// raw PCM audio, applies the selected noise reduction filter, and returns
// processed PCM. ubersdr uses PCM_INT16_BE encoding so no format conversion
// is needed — radiod's native big-endian int16 bytes are sent and received verbatim.
type DSPConfig struct {
	// Enabled controls whether the DSP insert feature is available to clients.
	// When false, any set_dsp WebSocket message is rejected with an error.
	Enabled bool `yaml:"enabled"`

	// Address is the gRPC address of the ubersdr-dsp container.
	// Default: "ubersdr-dsp:50051" (Docker service name + default port).
	Address string `yaml:"address"`

	// MaxUsers is the maximum number of concurrent sessions that may have the
	// DSP insert active at the same time.  0 means unlimited.
	// Default: 25.
	MaxUsers int `yaml:"max_users"`

	// Filters controls which noise reduction filters clients are allowed to use.
	// Each filter can be individually enabled or disabled.
	// If a filter is not listed here it defaults to disabled.
	// Note: the container must also have been built with the filter compiled in
	// (dfnr and bnr are opt-in build options).
	Filters DSPFiltersConfig `yaml:"filters"`
}

// DSPFiltersConfig controls which filters are available to clients.
// Defaults: nr2, rn2, nr4, dfnr are enabled; bnr (NVIDIA Maxine) is disabled.
// Unset fields default to false in Go/YAML, so we use a helper that applies
// the intended defaults when the dsp section is absent from config.
type DSPFiltersConfig struct {
	// NR2 — SpectralNR (MMSE-LSA + OSMS spectral subtraction). Always compiled in.
	NR2 bool `yaml:"nr2"`
	// RN2 — RNNoise (Mozilla/Xiph RNN-based suppressor). Always compiled in.
	RN2 bool `yaml:"rn2"`
	// NR4 — libspecbleach (SPP-MMSE adaptive denoiser). Always compiled in.
	NR4 bool `yaml:"nr4"`
	// DFNR — DeepFilterNet3 neural denoiser. Opt-in build; requires ONNX model.
	DFNR bool `yaml:"dfnr"`
	// BNR — NVIDIA Maxine BNR. Opt-in build; requires GPU + NIM container.
	// Disabled by default — requires special hardware and a NIM server.
	BNR bool `yaml:"bnr"`
}

// applyDSPFilterDefaults sets nr2/rn2/nr4/dfnr to true if the entire filters
// sub-section was omitted from config (all fields would be false).
// BNR remains false unless explicitly enabled.
func (f *DSPFiltersConfig) applyDSPFilterDefaults() {
	if !f.NR2 && !f.RN2 && !f.NR4 && !f.DFNR && !f.BNR {
		// All false → section was omitted; apply defaults.
		f.NR2 = true
		f.RN2 = true
		f.NR4 = true
		f.DFNR = true
		// BNR stays false
	}
}

// IsFilterAllowed returns true if the named filter is enabled in the config.
func (d *DSPConfig) IsFilterAllowed(filter string) bool {
	switch filter {
	case "nr2":
		return d.Filters.NR2
	case "rn2":
		return d.Filters.RN2
	case "nr4":
		return d.Filters.NR4
	case "dfnr":
		return d.Filters.DFNR
	case "bnr":
		return d.Filters.BNR
	default:
		return false
	}
}

// NTPConfig contains NTP time synchronization check settings
type NTPConfig struct {
	// Server is the NTP server to query. Defaults to ntp.ubuntu.com.
	Server string `yaml:"server"`
	// SyncToleranceMs is the maximum acceptable clock offset in milliseconds before
	// the status is reported as out-of-sync. Defaults to 500 ms.
	SyncToleranceMs int `yaml:"sync_tolerance_ms"`
}

// ntpServer returns the configured NTP server, falling back to ntp.ubuntu.com.
func (c *NTPConfig) ntpServer() string {
	if c.Server != "" {
		return c.Server
	}
	return "ntp.ubuntu.com"
}

// ntpSyncTolerance returns the configured tolerance as a time.Duration,
// defaulting to 500 ms.
func (c *NTPConfig) ntpSyncTolerance() time.Duration {
	if c.SyncToleranceMs <= 0 {
		return 500 * time.Millisecond
	}
	return time.Duration(c.SyncToleranceMs) * time.Millisecond
}

// defaultAdminDescription is the operator blurb shown in the start overlay and
// the receiver info panel. It is hardcoded rather than read from config.yaml.
const defaultAdminDescription = `Welcome! This SDR is running <a href="https://ubersdr.org" target="_blank">UberSDR</a>`

// AdminConfig contains admin authentication settings
type AdminConfig struct {
	Password             string    `yaml:"password"`
	Description          string    `yaml:"-"` // Not configurable: always defaultAdminDescription (see LoadConfig)
	Name                 string    `yaml:"name"`
	Email                string    `yaml:"email"`
	Callsign             string    `yaml:"callsign"`
	PublicURL            string    `yaml:"public_url"` // Public URL for this SDR
	GPS                  GPSConfig `yaml:"gps"`
	ASL                  int       `yaml:"asl"` // Altitude above sea level in meters
	Location             string    `yaml:"location"`
	Timezone             string    `yaml:"timezone"`               // IANA timezone name e.g. "Europe/London" (default: "UTC")
	Antenna              string    `yaml:"antenna"`                // Antenna description
	DefaultFrequency     uint64    `yaml:"default_frequency"`      // Default tuning frequency in Hz for new visitors (0 = use built-in default of 14175000)
	DefaultMode          string    `yaml:"default_mode"`           // Default demodulation mode for new visitors (empty = use built-in default of "usb")
	VersionCheckEnabled  bool      `yaml:"version_check_enabled"`  // Enable automatic version checking from GitHub
	VersionCheckInterval int       `yaml:"version_check_interval"` // Version check interval in minutes (default: 60)
	MaxLoginAttempts     int       `yaml:"max_login_attempts"`     // Maximum failed login attempts before temporary ban (default: 5)
	LoginAttemptWindow   int       `yaml:"login_attempt_window"`   // Time window for counting failed attempts in seconds (default: 900 = 15 minutes)
	LoginBanDuration     int       `yaml:"login_ban_duration"`     // Duration of temporary ban after max attempts in seconds (default: 900 = 15 minutes)
	AllowedIPs           []string  `yaml:"allowed_ips"`            // List of IPs/CIDRs allowed to access admin endpoints (empty = allow all)
	// WidgetTrustedHosts lists Docker container names or IPs permitted to call the
	// /admin/widgets/* endpoints without an admin password or session.
	// Resolved via DNS the same way as server.trusted_containers, but they are NOT
	// trusted as proxies (no X-Real-IP spoofing privileges).
	// Default ["ubersdr-claude"]; set to [] to require admin auth for all callers.
	WidgetTrustedHosts []string `yaml:"widget_trusted_hosts"`

	allowedNets []*net.IPNet // Parsed CIDR networks (internal use)
}

// GPSConfig contains GPS coordinates and time synchronization settings
type GPSConfig struct {
	Lat         float64 `yaml:"lat"`
	Lon         float64 `yaml:"lon"`
	GPSEnabled  bool    `yaml:"gps_enabled"`  // Enable GPS time synchronization (default: false)
	TDOAEnabled bool    `yaml:"tdoa_enabled"` // Enable TDOA calculations (default: false)
}

// Bookmark represents a frequency bookmark
type Bookmark struct {
	Name          string `yaml:"name" json:"name"`
	Frequency     uint64 `yaml:"frequency" json:"frequency"`
	Mode          string `yaml:"mode" json:"mode"`
	Extension     string `yaml:"extension,omitempty" json:"extension,omitempty"`
	Group         string `yaml:"group,omitempty" json:"group,omitempty"`
	Comment       string `yaml:"comment,omitempty" json:"comment,omitempty"`
	BandwidthLow  *int   `yaml:"bandwidth_low,omitempty" json:"bandwidth_low,omitempty"`
	BandwidthHigh *int   `yaml:"bandwidth_high,omitempty" json:"bandwidth_high,omitempty"`
}

// Band represents an amateur radio band
type Band struct {
	Label      string `yaml:"label" json:"label"`
	Start      uint64 `yaml:"start" json:"start"`
	End        uint64 `yaml:"end" json:"end"`
	Group      string `yaml:"group,omitempty" json:"group,omitempty"`
	Mode       string `yaml:"mode,omitempty" json:"mode,omitempty"`
	ButtonName string `yaml:"button_name,omitempty" json:"button_name,omitempty"`
}

// RadiodConfig contains radiod connection settings
type RadiodConfig struct {
	StatusGroup string `yaml:"status_group"`
	DataGroup   string `yaml:"data_group"`
	Interface   string `yaml:"interface"`
	// UseDNS mirrors radiod's own "dns" setting: when false (the default, as
	// in radiod) group names are hashed to an address and never looked up.
	UseDNS bool `yaml:"use_dns"`
	// CWFilter2 is the FILTER2 blocking factor sent to radiod for cwu/cwl:
	// 0 = off, 1 or 2 = progressively sharper CW passband skirts. Pointer so
	// that an explicit 0 can be told apart from an absent key; absent or any
	// other value means defaultCWFilter2.
	CWFilter2 *int `yaml:"cw_filter2"`
}

// SSBAgcConfig holds the server-wide default AGC parameters applied to all new USB/LSB sessions.
// These values are used when a user has not overridden the AGC settings via the sliders.
// Defaults match ka9q-radio's share/presets.conf values for the usb/lsb presets.
// Pointer fields allow nil to mean "not set in config" so that valid zero-equivalent values
// (e.g. hang_time_s: 0 for no hang, threshold_db: 0 for maximum noise) are honoured correctly.
type SSBAgcConfig struct {
	HangTimeS       *float32 `yaml:"hang_time_s"`        // AGC hang time in seconds (0.0–10.0); nil → default 1.1
	RecoveryRateDbS *float32 `yaml:"recovery_rate_db_s"` // AGC recovery rate in dB/s (1.0–100.0); nil → default 20.0
	ThresholdDb     *float32 `yaml:"threshold_db"`       // AGC threshold in dB relative to headroom (-30.0–0.0); nil → default -15.0
}

// ServerConfig contains web server settings
type ServerConfig struct {
	Listen                          string            `yaml:"listen"`
	MaxSessions                     int               `yaml:"max_sessions"`
	MaxSessionsIP                   int               `yaml:"max_sessions_ip"` // Maximum sessions per IP address (0 = unlimited)
	SessionTimeout                  int               `yaml:"session_timeout"`
	MaxSessionTime                  int               `yaml:"max_session_time"`          // Maximum time a session can exist in seconds (0 = unlimited)
	MaxDailyTimePerIP               int               `yaml:"max_daily_time_per_ip"`     // Maximum total connected time per IP per rolling 24-hour window in seconds (0 = unlimited)
	MaxIdleTime                     int               `yaml:"max_idle_time"`             // Maximum time a user can be idle in seconds (0 = unlimited)
	SpectrumOnlyTimeout             int               `yaml:"spectrum_only_timeout"`     // Seconds before a spectrum-only session (no audio) is kicked (0 = disabled, default: 60)
	CmdRateLimit                    int               `yaml:"cmd_rate_limit"`            // Commands per second per UUID per channel (0 = unlimited)
	ConnRateLimit                   int               `yaml:"conn_rate_limit"`           // WebSocket connections per second per IP (0 = default 4, minimum 4, negative = unlimited)
	SessionsPerMinute               int               `yaml:"sessions_per_minute"`       // /connection endpoint requests per minute per IP (0 = unlimited)
	SessionCreateRateLimit          int               `yaml:"session_create_rate_limit"` // New sessions per minute per user (UUID), separately for audio and spectrum (0 = default 6, negative = unlimited)
	SessionCreateBurst              int               `yaml:"session_create_burst"`      // New sessions allowed back-to-back before the per-minute rate bites (0 = default 3)
	AudioVFOs                       int               `yaml:"audio_vfos"`                // Audio channels one listener may hear at once, and spectrum tiles they may show (0 = default 2, 1 = off, max 4; bypassed users always get 4)
	EnforceSessionIPMatch           bool              `yaml:"enforce_session_ip_match"`  // Enforce that WebSocket connections must come from same IP as /connection (default: false)
	TimeoutBypassIPs                []string          `yaml:"timeout_bypass_ips"`        // List of IPs/CIDRs that bypass idle and max session time limits
	TrustedProxyIPs                 []string          `yaml:"trusted_proxy_ips"`         // List of IPs/CIDRs to trust X-Real-IP header from
	TrustedContainers               []string          `yaml:"trusted_containers"`        // Docker container names to resolve and trust as proxies
	BypassPassword                  string            `yaml:"bypass_password"`           // Password that grants bypass privileges (empty = disabled)
	BypassedUsersOnly               bool              `yaml:"bypassed_users_only"`       // Only allow bypassed users (IP or password) to connect (default: false)
	HumanCheck                      HumanCheckConfig  `yaml:"human_check"`               // Only let people who pass a human check listen (default: off); see human_check.go
	PublicIQModes                   map[string]bool   `yaml:"public_iq_modes"`           // IQ modes accessible without bypass authentication
	EnableCORS                      bool              `yaml:"enable_cors"`
	EnableKiwiSDR                   bool              `yaml:"enable_kiwisdr"`                      // Enable KiwiSDR protocol compatibility server (default: false)
	KiwiSDRPort                     int               `yaml:"kiwisdr_port"`                        // Port advertised to rx.kiwisdr.com for directory registration (default: 8073)
	KiwiSDRPublicEmail              string            `yaml:"kiwisdr_public_email"`                // Public email for KiwiSDR status endpoint (default: "admin@example.com")
	KiwiSDRSmeterOffset             float32           `yaml:"kiwisdr_smeter_offset"`               // S-meter calibration offset (dBFS to dBm, default: 30.0)
	KiwiSDRSpectrumDivisor          int               `yaml:"kiwisdr_spectrum_divisor"`            // Waterfall poll rate for KiwiSDR clients, as a divisor of spectrum.poll_period_ms (default: 2)
	KiwiSDRVersion                  string            `yaml:"kiwisdr_version"`                     // KiwiSDR firmware version the emulation reports, "major.minor" (default: "1.902")
	EnableWebSDR                    bool              `yaml:"enable_websdr"`                       // Enable WebSDR protocol compatibility server (default: false)
	WebSDRWaterfallCalibration      float32           `yaml:"websdr_waterfall_calibration"`        // Waterfall dBFS→pixel calibration offset (default: -13.0)
	WebSDRSpectrumDivisor           int               `yaml:"websdr_spectrum_divisor"`             // Waterfall poll rate for WebSDR clients at their "fast" setting, as a divisor of spectrum.poll_period_ms (default: 2)
	WebSDREmail                     string            `yaml:"websdr_email"`                        // Operator contact email shown in WebSDR UI /~~orgstatus (XOR-obfuscated; defaults to admin.email)
	WebSDRRegisterWebSDROrg         bool              `yaml:"websdr_register_websdrorg"`           // Register with the websdr.org public directory (default: false)
	WebSDRHostname                  string            `yaml:"websdr_hostname"`                     // Public hostname advertised to websdr.org (empty = derive from admin.public_url)
	WebSDRTCPPort                   int               `yaml:"websdr_tcp_port"`                     // Public TCP port advertised to websdr.org (default: 8901; differs from the listen port behind a tunnel)
	WebSDRADPCMAudio                bool              `yaml:"websdr_adpcm_audio"`                  // Serve PA3FWM's original sound client and its ADPCM stream instead of our Opus one (default: false)
	KiwiSDRRegisterKiwiSDRCom       bool              `yaml:"kiwisdr_register_kiwisdrcom"`         // Register with rx.kiwisdr.com public directory (default: false)
	KiwiSDRHost                     string            `yaml:"kiwisdr_host"`                        // Public hostname advertised to rx.kiwisdr.com (required for registration)
	LogFileEnabled                  bool              `yaml:"logfile_enabled"`                     // Enable HTTP request logging (default: false)
	LogFile                         string            `yaml:"logfile"`                             // HTTP request log file path
	SessionActivityLogEnabled       bool              `yaml:"session_activity_log_enabled"`        // Enable session activity logging to disk
	SessionActivityLogDir           string            `yaml:"session_activity_log_dir"`            // Directory for session activity logs (default: data/session_activity)
	SessionActivityLogIntervalSec   int               `yaml:"session_activity_log_interval_sec"`   // Interval for periodic snapshots in seconds (default: 300)
	SessionActivityLogRetentionDays int               `yaml:"session_activity_log_retention_days"` // Number of days to retain session history (default: 30; 0 is replaced by the default at load)
	SessionsGeoJSONEnabled          bool              `yaml:"sessions_geojson_enabled"`            // Expose a public /api/sessions.geojson feed of active listeners (approx GeoIP location) for e.g. Home Assistant maps (default: false)
	PublicSessionStatsEnabled       *bool             `yaml:"public_session_stats_enabled"`        // Serve the public /api/session-stats endpoint (*bool so nil = key absent = enabled; default: true)
	NearbyReceiversEnabled          *bool             `yaml:"nearby_receivers_enabled"`            // Fetch the public receiver directory every 15 min and show other receivers on v2's start map; only when instance_reporting.enabled is also set (*bool so nil = key absent = enabled; default: true)
	CustomHeadHTML                  string            `yaml:"custom_head_html"`                    // Custom HTML to inject into <head> section of both index.html and v2's shell (for analytics, ads, meta tags, etc.)
	CustomBodyHTML                  string            `yaml:"custom_body_html"`                    // Custom HTML to inject before </body> in both index.html and v2's shell (for visible banners, DOM-dependent scripts, ad unit divs, etc.)
	CustomAdsTxt                    string            `yaml:"custom_ads_txt"`                      // Custom content for /ads.txt endpoint (for Google AdSense verification)
	EnabledWidgets                  []string          `yaml:"enabled_widgets"`                     // Widget UUIDs from the collector to inject (sandboxed iframes) after custom_body_html (max 10)
	CPUTempThresholdC               float64           `yaml:"cpu_temp_threshold_c"`                // CPU temperature (°C) above which the cpu_temperature health probe fires (default: 80)
	SSBAgcDefaults                  SSBAgcConfig      `yaml:"ssb_agc"`                             // Default AGC parameters for USB/LSB sessions (applied on session create and mode change)
	timeoutBypassNets               []*net.IPNet      // Parsed CIDR networks (internal use)
	trustedProxyNets                []*net.IPNet      // Parsed CIDR networks for trusted proxies (internal use)
	containerProxyIPs               []string          // Dynamically resolved container IPs (internal use)
	containerNameByIP               map[string]string // Reverse map: IP -> container name (internal use)
	containerRejected               map[string]string // Container name -> DNS answers last rejected as unconfirmed by Docker, so each change is warned about once (internal use)
	containerEnvErr                 string            // Why container names last couldn't be verified ("" if they could), so it is logged once per change (internal use)
	containerProxyMu                sync.RWMutex      // Protects containerProxyIPs, containerNameByIP, containerRejected and containerEnvErr
	lookupResolveNames              []string          // Lookup-only container names: resolved into containerNameByIP but NOT trusted as proxies (internal use, set from lookup_services.trusted_containers)
	injectResolveNames              []string          // DX inject-only container names: resolved into containerNameByIP but NOT trusted as proxies (internal use, set from dxcluster.inject_trusted_hosts)
	widgetResolveNames              []string          // Widget-admin-only container names: resolved into containerNameByIP but NOT trusted as proxies (internal use, set from admin.widget_trusted_hosts)
	whisperResolveNames             []string          // Whisper-only container names: resolved into containerNameByIP but NOT trusted as proxies (internal use, set from whisper.trusted_containers)
	addonResolveFn                  func() []string   // Returns the CURRENT addon container hostnames (internal use, set from the live addons.yaml); nil until main installs the resolver
	addonResolveMu                  sync.RWMutex      // Protects addonResolveFn
}

// PublicSessionStatsIsEnabled reports whether /api/session-stats is served. The
// endpoint is public and unauthenticated, and answering it walks the whole
// session-activity retention window, so operators can switch it off. Defaults to
// true when the key is absent.
func (s *ServerConfig) PublicSessionStatsIsEnabled() bool {
	return s.PublicSessionStatsEnabled == nil || *s.PublicSessionStatsEnabled
}

// NearbyReceiversIsEnabled reports whether this receiver may fetch the public
// directory for v2's start map. The fetch also needs instance reporting on.
// Defaults to true when the key is absent.
func (s *ServerConfig) NearbyReceiversIsEnabled() bool {
	return s.NearbyReceiversEnabled == nil || *s.NearbyReceiversEnabled
}

// SetAddonContainerResolver installs a callback returning the container
// hostnames of the currently-enabled addons. The DNS refresh loop calls it on
// every pass, so addons added or removed at runtime through the admin API are
// picked up within one refresh interval without any restart or extra wiring.
//
// The resolved IPs are added to containerNameByIP for IsContainerIP matching
// only — addon containers are never added to the trusted-proxy set, so they
// cannot spoof X-Real-IP.
func (sc *ServerConfig) SetAddonContainerResolver(fn func() []string) {
	sc.addonResolveMu.Lock()
	sc.addonResolveFn = fn
	sc.addonResolveMu.Unlock()
}

// addonContainerNames returns the current addon container hostnames, or nil.
func (sc *ServerConfig) addonContainerNames() []string {
	sc.addonResolveMu.RLock()
	fn := sc.addonResolveFn
	sc.addonResolveMu.RUnlock()
	if fn == nil {
		return nil
	}
	return fn()
}

// AudioConfig contains audio processing settings
type AudioConfig struct {
	BufferSize        int            `yaml:"buffer_size"`
	DefaultSampleRate int            `yaml:"default_sample_rate"`
	ModeSampleRates   map[string]int `yaml:"mode_sample_rates"` // parsed but ignored; rates are hardcoded in GetSampleRateForMode
	Opus              OpusConfig     `yaml:"opus"`
}

// OpusConfig contains Opus compression settings
type OpusConfig struct {
	Enabled    bool `yaml:"enabled"`
	Bitrate    int  `yaml:"bitrate"`
	Complexity int  `yaml:"complexity"`
}

// defaultOpusComplexity is audio.opus.complexity when the config leaves it unset
// (0 counts as unset). 3 rather than libopus's medium 5: with 25-100 Opus
// listeners on a live HL2 receiver it took 0.21% of a core less per listener, 29%
// of the server's per-listener CPU, and the encoder about 50 us a 20 ms frame
// against 80-110. Decoded SNR on the 12 kHz test captures, 5 -> 3, at 48 kbps:
// FT8 20.8 -> 20.1 dB, SSB voice 18.6 -> 18.6, CW 29.8 -> 29.4; at 24 kbps
// within 0.6 dB likewise.
const defaultOpusComplexity = 3

// FrequencyGainRange defines a frequency-dependent gain adjustment
type FrequencyGainRange struct {
	StartFreq    uint64  `yaml:"start_freq"`    // Start frequency in Hz
	EndFreq      uint64  `yaml:"end_freq"`      // End frequency in Hz
	GainDB       float64 `yaml:"gain_db"`       // Gain adjustment in dB for this range (added to master gain_db)
	TransitionHz uint64  `yaml:"transition_hz"` // Transition width in Hz (0 = hard cutoff, default behavior)
}

// SpectrumConfig contains spectrum analyzer settings
type SpectrumConfig struct {
	Enabled bool                  `yaml:"enabled"`
	Default SpectrumDefaultConfig `yaml:"default"`
	// BinCount is the number of FFT bins across the receiver's full-span view — the
	// horizontal resolution of the spectrum and waterfall. Only 512 (low),
	// 1024 (normal) and 2048 (high) are accepted; LoadConfig snaps anything
	// else to the nearest of those and copies the result into Default.BinCount,
	// deriving Default.BinBandwidth from it.
	BinCount               int                           `yaml:"bin_count"`
	PollPeriodMs           int                           `yaml:"poll_period_ms"`
	BackgroundPollPeriodMs int                           `yaml:"background_poll_period_ms"` // Poll interval for internal background sessions (noisefloor, frequency-reference); default 1000ms
	MaxSessionsPerUser     int                           `yaml:"max_sessions_per_user"`
	GainDB                 float64                       `yaml:"gain_db"`                  // Master gain adjustment in dB applied to all spectrum data
	GainDBFrequencyRanges  map[string]FrequencyGainRange `yaml:"gain_db_frequency_ranges"` // Per-frequency gain adjustments (added to master gain_db), keyed by name
	DeltaThresholdDB       float64                       `yaml:"delta_threshold_db"`       // Delta encoding threshold in dB for binary mode
	Smoothing              SmoothingConfig               `yaml:"smoothing"`                // Smoothing settings for waterfall display
	// FFTAverages is sent to radiod as SPECTRUM_AVG: how many FFTs it folds into
	// each spectrum response. Trades update speed against noise — see
	// spectrum_fft_averages in config.yaml.example. Clamped to [1, 10].
	FFTAverages int `yaml:"spectrum_fft_averages"`
}

// SmoothingConfig contains smoothing parameters for spectrum data
type SmoothingConfig struct {
	Enabled       bool    `yaml:"enabled"`        // Enable/disable smoothing
	TemporalAlpha float32 `yaml:"temporal_alpha"` // EMA alpha for time smoothing (0-1, lower = more smoothing)
	SpatialSigma  float32 `yaml:"spatial_sigma"`  // Gaussian sigma for frequency smoothing (0 = disabled)
}

// SpectrumDefaultConfig contains default parameters for new spectrum channels.
// These values are intentionally not settable directly via config.yaml — they are
// derived in LoadConfig to ensure the display always covers exactly the receiver's span
// (totalBandwidth = BinCount × BinBandwidth must equal Receiver.Span(), which is
// 30,000,000 Hz on a 64.8 Msps RX888 and 60,000,000 Hz at 129.6 Msps — see
// RECEIVER_SPAN.md). BinCount is derived from the operator-facing spectrum.bin_count
// setting and BinBandwidth is then computed as Span() / BinCount.
type SpectrumDefaultConfig struct {
	CenterFrequency uint64  `yaml:"-"`
	BinCount        int     `yaml:"-"`
	BinBandwidth    float64 `yaml:"-"`
}

// SpectrogramConfig contains settings for the daily wideband spectrogram recorder.
// One PNG image is generated per UTC day covering the receiver's full span.
type SpectrogramConfig struct {
	// Enabled controls whether the spectrogram recorder runs.
	// Default: true. Set to false to disable.
	// Requires noisefloor.enabled: true to actually record data.
	Enabled *bool `yaml:"enabled"`

	// DataDir is the directory where spectrogram files are stored.
	// Relative paths are resolved relative to the config directory.
	// Default: "spectrogram"
	DataDir string `yaml:"data_dir"`

	// RetentionDays is the number of completed daily PNG files to keep on disk.
	// Files older than this are deleted at UTC midnight rollover.
	// Set to 0 to keep all files indefinitely.
	// Default: 30
	RetentionDays int `yaml:"retention_days"`

	// Callsign is embedded in the watermark on the bottom-right of the PNG.
	// Set automatically from admin.callsign — not a user-facing config option.
	Callsign string `yaml:"-"`
}

// IsEnabled returns true if the spectrogram recorder is enabled (default: true).
func (sc SpectrogramConfig) IsEnabled() bool {
	return sc.Enabled == nil || *sc.Enabled
}

// LoggingConfig contains logging settings
type LoggingConfig struct {
	Level  string `yaml:"level"`
	Format string `yaml:"format"`
}

// DatabaseConfig contains retention settings for the SQLite database.
// Retention is applied by the DB pruning loop (see DBManager.StartRetentionLoop),
// which runs once at startup and then hourly.
type DatabaseConfig struct {
	// StatsRetentionDays is how many days of WSPR/PSK/RBN leaderboard history
	// to keep in the stats tables (wspr_rank_*, psk_*, rbn_*).
	//
	// A pointer so an explicit 0 ("keep forever") is distinguishable from the
	// field being absent, which selects the default.
	// Default: 30. Set to 0 to keep forever.
	StatsRetentionDays *int `yaml:"stats_retention_days"`

	// NotificationLogRetentionDays is how many days of notification dispatch
	// history to keep in the notification_log table.
	//
	// A pointer so an explicit 0 ("keep forever") is distinguishable from the
	// field being absent, which selects the default.
	// Default: 30. Set to 0 to keep forever.
	NotificationLogRetentionDays *int `yaml:"notification_log_retention_days"`

	// NoiseFloorRetentionDays is how many days of per-minute noise floor
	// measurements to keep (noise_floor table, about 17,000 rows a day).
	// Default: 90. Set to 0 to keep forever.
	NoiseFloorRetentionDays *int `yaml:"noise_floor_retention_days"`

	// CWSpotsRetentionDays is how many days of CW skimmer spots to keep
	// (cw_spots table). Default: 90, matching decoder spots. 0 = keep forever.
	CWSpotsRetentionDays *int `yaml:"cw_spots_retention_days"`

	// SpaceWeatherRetentionDays is how many days of space weather readings to
	// keep (space_weather table, a few rows an hour). Default: 365.
	// 0 = keep forever.
	SpaceWeatherRetentionDays *int `yaml:"space_weather_retention_days"`

	// ChatRetentionDays is how many days of chat messages and moderation
	// actions to keep. Default: 365. 0 = keep forever.
	ChatRetentionDays *int `yaml:"chat_retention_days"`

	// MetricsRetentionDays is how many days of decoder and CW skimmer metrics
	// snapshots to keep (decoder_metrics, cw_metrics: one row per band every
	// 5 minutes), and of the daily summaries built from them.
	// Default: 90. 0 = keep forever.
	MetricsRetentionDays *int `yaml:"metrics_retention_days"`

	// MetricsSummaryRetentionDays is how many days of weekly, monthly and
	// yearly metrics summaries to keep (decoder_metrics_summary,
	// cw_metrics_summary; a few hundred rows over years). Default: 730, so
	// this year can still be compared with last. 0 = keep forever.
	MetricsSummaryRetentionDays *int `yaml:"metrics_summary_retention_days"`
}

// retentionConfigFrom is the retention loop's settings for a loaded config:
// each table's configured period, or its default. Every table has a default
// above zero except where noted, so nothing grows forever unless an operator
// sets 0 on purpose; a test holds it to that.
func retentionConfigFrom(config *Config) RetentionConfig {
	db := config.Database
	return RetentionConfig{
		// Defaulted to 30 at config load; 0 there is replaced, not kept.
		SessionsDays: config.Server.SessionActivityLogRetentionDays,
		// decoder.yaml's spots_log_max_age_days; 90 when it does not say
		// (prepareDecoderStoreConfig).
		SpotsDays: config.Decoder.SpotsLogMaxAgeDays,
		// Stats tables carry ~150k rows/day and the /api/stats/* endpoints
		// refuse ranges longer than statsMaxDays, so rows past the retention
		// window are unreachable anyway.
		StatsDays:                 db.GetStatsRetentionDays(),
		NotificationLogDays:       db.GetNotificationLogRetentionDays(),
		NoiseFloorDays:            db.GetNoiseFloorRetentionDays(),
		CWSpotsDays:               db.GetCWSpotsRetentionDays(),
		SpaceWeatherDays:          db.GetSpaceWeatherRetentionDays(),
		ChatDays:                  db.GetChatRetentionDays(),
		DecoderMetricsDays:        db.GetMetricsRetentionDays(),
		CWMetricsDays:             db.GetMetricsRetentionDays(),
		DecoderMetricsSummaryDays: db.GetMetricsSummaryRetentionDays(),
		CWMetricsSummaryDays:      db.GetMetricsSummaryRetentionDays(),
	}
}

// retentionOr returns *v, or def when the option is absent.
func retentionOr(v *int, def int) int {
	if v == nil {
		return def
	}
	return *v
}

// GetNoiseFloorRetentionDays: default 90, 0 = keep forever.
func (dc DatabaseConfig) GetNoiseFloorRetentionDays() int {
	return retentionOr(dc.NoiseFloorRetentionDays, 90)
}

// GetCWSpotsRetentionDays: default 90, 0 = keep forever.
func (dc DatabaseConfig) GetCWSpotsRetentionDays() int {
	return retentionOr(dc.CWSpotsRetentionDays, 90)
}

// GetSpaceWeatherRetentionDays: default 365, 0 = keep forever.
func (dc DatabaseConfig) GetSpaceWeatherRetentionDays() int {
	return retentionOr(dc.SpaceWeatherRetentionDays, 365)
}

// GetChatRetentionDays: default 365, 0 = keep forever.
func (dc DatabaseConfig) GetChatRetentionDays() int { return retentionOr(dc.ChatRetentionDays, 365) }

// GetMetricsRetentionDays: default 90, 0 = keep forever.
func (dc DatabaseConfig) GetMetricsRetentionDays() int {
	return retentionOr(dc.MetricsRetentionDays, 90)
}

// GetMetricsSummaryRetentionDays: default 730, 0 = keep forever.
func (dc DatabaseConfig) GetMetricsSummaryRetentionDays() int {
	return retentionOr(dc.MetricsSummaryRetentionDays, 730)
}

// GetStatsRetentionDays returns the configured stats retention in days,
// falling back to the 30-day default when the option is not set.
// A return value of 0 means "keep forever" and is honoured by the prune loop.
func (dc DatabaseConfig) GetStatsRetentionDays() int {
	if dc.StatsRetentionDays == nil {
		return 30
	}
	return *dc.StatsRetentionDays
}

// GetNotificationLogRetentionDays returns the configured notification log
// retention in days, falling back to the 30-day default when the option is
// not set. A return value of 0 means "keep forever" and is honoured by the
// prune loop.
func (dc DatabaseConfig) GetNotificationLogRetentionDays() int {
	if dc.NotificationLogRetentionDays == nil {
		return 30
	}
	return *dc.NotificationLogRetentionDays
}

// DXClusterConfig contains DX cluster connection settings
type DXClusterConfig struct {
	Enabled        bool     `yaml:"enabled"`
	Host           string   `yaml:"host"`
	Port           int      `yaml:"port"`
	Callsign       string   `yaml:"callsign"`
	ReconnectDelay int      `yaml:"reconnect_delay"` // Seconds between reconnection attempts
	KeepAliveDelay int      `yaml:"keepalive_delay"` // Seconds between keep-alive messages
	LoginCommands  []string `yaml:"login_commands"`  // Commands sent after login, 250 ms apart

	// Spot injection endpoint — allows trusted local services to POST spots directly
	// into the feed without going through an external cluster connection.
	// InjectEnabled uses *bool so that nil (key absent from YAML) can be treated as
	// the default (true), while an explicit inject_enabled: false disables the endpoint.
	InjectEnabled      *bool    `yaml:"inject_enabled"`       // Enable POST /api/dxcluster/inject (default true when nil)
	InjectTrustedHosts []string `yaml:"inject_trusted_hosts"` // Docker container names or IPs allowed to inject (default ["dxcluster"])
}

// IsInjectEnabled returns true when the spot injection endpoint should be active.
// The default is true — the endpoint is enabled unless inject_enabled: false is
// explicitly set in the configuration.
func (c *DXClusterConfig) IsInjectEnabled() bool {
	if c.InjectEnabled == nil {
		return true // default: enabled
	}
	return *c.InjectEnabled
}

// FreeDVReporterConfig contains settings for the FreeDV Reporter activity monitor.
// When enabled, UberSDR connects to the FreeDV Reporter server as a view-only client
// and makes the live activity list available over the DX cluster WebSocket.
type FreeDVReporterConfig struct {
	Enabled        bool   `yaml:"enabled"`         // Enable/disable the FreeDV Reporter monitor (default: false)
	URI            string `yaml:"uri"`             // WebSocket URI of the FreeDV Reporter server
	ReconnectDelay int    `yaml:"reconnect_delay"` // Seconds between reconnection attempts (default: 30)
}

// skimmerFeedDefaultURL is the skimmer addon's /api/feed, used when
// skimmer_feed.url is not set.
const skimmerFeedDefaultURL = "http://skimmer:6101/api/feed"

// SkimmerFeedConfig controls consuming the skimmer addon's /api/feed: its CW,
// RTTY and digital spots collected and shown as UberSDR's own decoders' are,
// but never reported to PSK Reporter or wsprnet (the skimmer does that itself).
type SkimmerFeedConfig struct {
	Enabled bool   `yaml:"enabled"` // Consume the skimmer's feed (default: false)
	URL     string `yaml:"url"`     // The feed's URL (default: http://skimmer:6101/api/feed)
}

// ChatConfig contains live chat settings
type ChatConfig struct {
	Enabled                      bool   `yaml:"enabled"`                           // Enable/disable live chat functionality
	MaxUsers                     int    `yaml:"max_users"`                         // Maximum concurrent chat users (0 = unlimited)
	BufferedMessages             int    `yaml:"buffered_messages"`                 // Number of messages to buffer for new connections (default: 50)
	RateLimitPerSecond           int    `yaml:"rate_limit_per_second"`             // Maximum messages per second per user (default: 2)
	RateLimitPerMinute           int    `yaml:"rate_limit_per_minute"`             // Maximum messages per minute per user (default: 30)
	UpdateRateLimitPerSecond     int    `yaml:"update_rate_limit_per_second"`      // Maximum user updates per second per user (default: 4)
	DataDir                      string `yaml:"data_dir"`                          // Directory containing legacy CSV files for one-time DB import (db_import.go)
	OwnerCallsignFromAdminIPOnly *bool  `yaml:"owner_callsign_from_admin_ip_only"` // Restrict owner callsign to admin IPs only (default: true)
	WelcomeMessage               string `yaml:"welcome_message"`                   // Optional welcome message sent to new clients (empty = disabled)
}

// SpaceWeatherConfig contains space weather monitoring settings
type SpaceWeatherConfig struct {
	Enabled         bool   `yaml:"enabled"`           // Enable/disable space weather monitoring
	PollIntervalSec int    `yaml:"poll_interval_sec"` // Seconds between API polls (recommended: 900 = 15 minutes)
	DataDir         string `yaml:"data_dir"`          // Directory containing legacy CSV files for one-time DB import
}

// InstanceReportingConfig contains settings for reporting to central instance registry
type InstanceReportingConfig struct {
	Enabled                    bool                   `yaml:"enabled"`                      // Enable/disable instance reporting
	UseHTTPS                   *bool                  `yaml:"-"`                            // Hardcoded to true (HTTPS always) — not configurable
	UseMyIP                    bool                   `yaml:"use_myip"`                     // Automatically use public IP for public access
	CreateDomain               bool                   `yaml:"create_domain"`                // Request automatic DNS subdomain creation
	GenerateTLS                bool                   `yaml:"generate_tls"`                 // Generate TLS certificate with Caddy (default: false)
	RedirectToHTTPS            bool                   `yaml:"redirect_to_https"`            // Redirect HTTP to HTTPS when TLS is enabled (default: true)
	ExtraHosts                 []string               `yaml:"extra_hosts"`                  // Additional hostnames Caddy serves and certifies alongside instance.host (default: none)
	ExtraProxies               []string               `yaml:"extra_proxies"`                // "host upstream" lines: hostnames Caddy serves and proxies elsewhere, e.g. "kiwisdr.example.com 192.168.1.50:8073" (default: none)
	Hostname                   string                 `yaml:"hostname"`                     // Central server hostname
	Port                       int                    `yaml:"port"`                         // Central server port
	ReportIntervalSec          int                    `yaml:"report_interval_sec"`          // Seconds between reports
	InstanceUUID               string                 `yaml:"instance_uuid"`                // Unique instance identifier (auto-generated)
	Instance                   InstanceConnectionInfo `yaml:"instance"`                     // Instance connection information
	TunnelServerHost           string                 `yaml:"tunnel_server_host"`           // Tunnel server hostname for X-Real-IP trust
	TunnelServerPort           int                    `yaml:"-"`                            // Hardcoded to 443 — not configurable
	TunnelServerEnabled        bool                   `yaml:"tunnel_server_enabled"`        // Enable/disable tunnel server integration (default: false)
	TunnelServerURI            string                 `yaml:"tunnel_server_uri"`            // Tunnel server WebSocket URI (default: wss://tunnel.ubersdr.org/tunnel/connect)
	BetaFrontend               bool                   `yaml:"beta_frontend"`                // Enable beta frontend features (default: false)
	NotifyInstanceDisconnected *bool                  `yaml:"notify_instance_disconnected"` // Notify when instance disconnects (default: true)
	NotifyInstanceStartup      bool                   `yaml:"notify_instance_startup"`      // Notify on instance startup (default: false)
	tunnelServerIPs            []string               // Resolved IPs of tunnel server (internal use)
	instanceReporterIPs        []string               // Resolved IPs of instance reporter (internal use)
}

// InstanceConnectionInfo contains connection details for this instance
type InstanceConnectionInfo struct {
	Host string `yaml:"host"` // Instance host (tells clients how to connect)
	Port int    `yaml:"port"` // Instance port (tells clients how to connect)
	TLS  bool   `yaml:"tls"`  // Instance uses TLS (tells clients how to connect)
}

// NoiseFloorConfig contains noise floor monitoring settings
type NoiseFloorConfig struct {
	Enabled         bool             `yaml:"enabled"`
	PollIntervalSec int              `yaml:"poll_interval_sec"` // Seconds between measurements
	RestartOnStall  *bool            `yaml:"restart_on_stall"`  // Exit ubersdr when all bands stall post-reconnect (default: true)
	DataDir         string           `yaml:"data_dir"`          // Directory containing legacy CSV files for one-time DB import (db_import.go)
	Bands           []NoiseFloorBand `yaml:"bands"`             // Amateur radio bands to monitor
}

// NoiseFloorBand defines an amateur radio band for noise floor monitoring
// Each band gets its own spectrum channel with dedicated parameters
type NoiseFloorBand struct {
	Name            string  `yaml:"name"`             // Band name (e.g., "160m", "80m")
	Start           uint64  `yaml:"start"`            // Start frequency in Hz
	End             uint64  `yaml:"end"`              // End frequency in Hz
	CenterFrequency uint64  `yaml:"center_frequency"` // Center frequency for this band's spectrum
	BinCount        int     `yaml:"bin_count"`        // Number of FFT bins for this band
	BinBandwidth    float64 `yaml:"bin_bandwidth"`    // Bandwidth per bin in Hz for this band

	// What the config file asked for, when it differs from what is being run --
	// see the crossover guard in LoadConfig. yaml:"-" so a config the admin UI
	// rewrites cannot persist the corrected values back over the operator's own,
	// and so the file keeps saying what the operator wrote until they change it.
	ConfiguredBinBandwidth float64 `yaml:"-" json:"configured_bin_bandwidth,omitempty"`
	ConfiguredBinCount     int     `yaml:"-" json:"configured_bin_count,omitempty"`
	FT8Frequency           uint64  `yaml:"ft8_frequency"` // FT8 frequency for SNR calculation (0 = disabled)
}

// FrequencyReferenceConfig contains frequency reference tracking settings
type FrequencyReferenceConfig struct {
	Enabled      bool    `yaml:"enabled"`        // Enable/disable frequency reference tracking
	Frequency    uint64  `yaml:"frequency"`      // Reference tone frequency in Hz (default: 25000000 = 25 MHz)
	MinSNR       float32 `yaml:"min_snr"`        // Minimum SNR in dB to consider a peak valid (default: 20)
	MaxDriftFreq float64 `yaml:"max_drift_freq"` // Maximum frequency offset in Hz from expected to consider for detection (default: 25)
}

// PrometheusConfig contains Prometheus metrics settings
type PrometheusConfig struct {
	Enabled      bool              `yaml:"enabled"`       // Enable/disable Prometheus metrics endpoint
	AllowedHosts []string          `yaml:"allowed_hosts"` // List of IPs/CIDRs allowed to access metrics
	Pushgateway  PushgatewayConfig `yaml:"pushgateway"`   // Pushgateway configuration

	allowedNets []*net.IPNet // Parsed CIDR networks (internal use)
}

// PushgatewayConfig contains Prometheus Pushgateway settings
type PushgatewayConfig struct {
	Enabled  bool   `yaml:"enabled"`  // Enable/disable pushing to Pushgateway
	URL      string `yaml:"url"`      // Pushgateway URL (e.g., http://pushgateway:9091)
	Instance string `yaml:"instance"` // Instance UUID for basic auth username
	Token    string `yaml:"token"`    // Token UUID for basic auth password
}

// MQTTConfig contains MQTT broker settings
type MQTTConfig struct {
	Enabled                 bool          `yaml:"enabled"`                   // Enable/disable MQTT metrics publishing
	Broker                  string        `yaml:"broker"`                    // MQTT broker URL (e.g., tcp://mqtt.example.com:1883)
	Username                string        `yaml:"username"`                  // MQTT authentication username
	Password                string        `yaml:"password"`                  // MQTT authentication password
	TopicPrefix             string        `yaml:"topic_prefix"`              // Topic prefix for all metrics
	PublishInterval         int           `yaml:"publish_interval"`          // Publishing interval for metrics in seconds
	SpectrumPublishEnabled  bool          `yaml:"spectrum_publish_enabled"`  // Enable/disable spectrum data publishing
	SpectrumPublishInterval int           `yaml:"spectrum_publish_interval"` // Publishing interval for spectrum data in seconds
	QoS                     byte          `yaml:"qos"`                       // MQTT Quality of Service level (0, 1, or 2)
	Retain                  bool          `yaml:"retain"`                    // Retain flag for MQTT messages
	HomeAssistant           bool          `yaml:"homeassistant_discovery"`   // Publish Home Assistant MQTT Discovery config messages so entities auto-appear in HA
	HomeAssistantPrefix     string        `yaml:"homeassistant_prefix"`      // Home Assistant discovery topic prefix (default: "homeassistant")
	TLS                     MQTTTLSConfig `yaml:"tls"`                       // TLS/SSL settings

	// AddonIngest lets addon containers on the sdr-network push their own events
	// through UberSDR's MQTT connection. Zero-config: enabled by default, and the
	// set of permitted containers is derived from the enabled entries in
	// addons.yaml, so installing an addon is all an operator has to do.
	AddonIngest MQTTAddonIngestConfig `yaml:"addon_ingest"`
}

// MQTTAddonIngestConfig configures the addon → MQTT ingest listener.
//
// The listener binds a port that is deliberately NOT published in
// docker-compose.yml, so it is reachable only from the sdr-network (and the
// Docker host). Every request is additionally authenticated by matching the raw
// TCP source IP against the addon container names from addons.yaml, exactly as
// dxcluster_inject.go does — an addon's identity comes from the socket, never
// from the request body.
//
// Addons never supply a topic. They supply a sub-topic tail which the server
// validates and then places under {topic_prefix}/{topic_namespace}/{addon}/,
// so one addon can neither overwrite UberSDR's own topics nor another addon's.
type MQTTAddonIngestConfig struct {
	// Enabled turns the ingest listener on. Defaults to TRUE when MQTT itself is
	// enabled — set explicitly to false to turn it off. Pointer so that "absent"
	// is distinguishable from "false".
	Enabled *bool `yaml:"enabled"`

	// Port is the TCP port the ingest listener binds. Must NOT be added to the
	// docker-compose ports: list. Default: 6926.
	Port int `yaml:"port"`

	// TopicNamespace is the segment inserted between the topic prefix and the
	// addon name. Default: "addons".
	TopicNamespace string `yaml:"topic_namespace"`

	// AllowedContainers optionally restricts ingest to specific container
	// hostnames. Empty (the default) means "every enabled addon in addons.yaml",
	// which is what makes this zero-config.
	AllowedContainers []string `yaml:"allowed_containers"`

	// MaxPayloadBytes caps a single published payload. Default: 65536.
	MaxPayloadBytes int `yaml:"max_payload_bytes"`

	// RateLimit is the maximum publishes per minute per addon. Default: 120.
	RateLimit int `yaml:"rate_limit"`

	// MaxQoS clamps the QoS an addon may request. Default: 1.
	MaxQoS int `yaml:"max_qos"`

	// AllowRetain permits addons to publish retained messages. Default: true.
	AllowRetain *bool `yaml:"allow_retain"`

	// OfflineAfterSec is how long an addon may go without publishing before its
	// per-addon status topic flips to "offline" (which marks its Home Assistant
	// entities unavailable). Default: 300.
	OfflineAfterSec int `yaml:"offline_after_sec"`

	// MaxEntities caps how many Home Assistant entities a single addon may
	// declare. Default: 20.
	MaxEntities int `yaml:"max_entities"`

	// HomeAssistant controls whether addons may declare Home Assistant entities.
	// Defaults to whatever mqtt.homeassistant_discovery is set to, so an operator
	// who has already opted into HA discovery gets addon entities with no extra
	// configuration. Set explicitly to false to allow data ingest but no
	// discovery.
	HomeAssistant *bool `yaml:"homeassistant_discovery"`
}

// IsEnabled reports whether the ingest listener should run.
func (c *MQTTAddonIngestConfig) IsEnabled() bool {
	return c.Enabled == nil || *c.Enabled
}

// IsRetainAllowed reports whether addons may set the retain flag.
func (c *MQTTAddonIngestConfig) IsRetainAllowed() bool {
	return c.AllowRetain == nil || *c.AllowRetain
}

// IsHomeAssistantEnabled reports whether addons may declare HA entities.
// haDiscovery is the value of mqtt.homeassistant_discovery, which this setting
// inherits when not explicitly configured.
func (c *MQTTAddonIngestConfig) IsHomeAssistantEnabled(haDiscovery bool) bool {
	if c.HomeAssistant == nil {
		return haDiscovery
	}
	return *c.HomeAssistant && haDiscovery
}

// applyDefaults fills in unset addon-ingest fields.
func (c *MQTTAddonIngestConfig) applyDefaults() {
	if c.Port == 0 {
		c.Port = 6926
	}
	if c.TopicNamespace == "" {
		c.TopicNamespace = "addons"
	}
	if c.MaxPayloadBytes == 0 {
		c.MaxPayloadBytes = 65536
	}
	if c.RateLimit == 0 {
		c.RateLimit = 120
	}
	if c.MaxQoS == 0 {
		c.MaxQoS = 1
	}
	if c.MaxQoS < 0 || c.MaxQoS > 2 {
		c.MaxQoS = 1
	}
	if c.OfflineAfterSec == 0 {
		c.OfflineAfterSec = 300
	}
	if c.MaxEntities == 0 {
		c.MaxEntities = 20
	}
}

// MQTTTLSConfig contains MQTT TLS/SSL settings
type MQTTTLSConfig struct {
	Enabled    bool   `yaml:"enabled"`     // Enable/disable TLS
	CACert     string `yaml:"ca_cert"`     // Path to CA certificate file
	ClientCert string `yaml:"client_cert"` // Path to client certificate file (optional)
	ClientKey  string `yaml:"client_key"`  // Path to client key file (optional)
}

// GeoIPConfig contains IP geolocation settings
// This service is for internal use only and admin API access
type GeoIPConfig struct {
	Enabled         bool   `yaml:"enabled"`           // Enable/disable GeoIP service
	DatabasePath    string `yaml:"database_path"`     // Path to MaxMind GeoLite2 Country/City database file (.mmdb)
	ASNDatabasePath string `yaml:"asn_database_path"` // Path to MaxMind GeoLite2 ASN database file (.mmdb)
}

// GPSDOConfig contains settings for the Leo Bodnar LBE-1420 GPSDO proxy
type GPSDOConfig struct {
	Host string `yaml:"host"` // Container hostname (default: "ubersdr-leobodnar")
	Port int    `yaml:"port"` // Container port (default: 5123)
}

// SSHProxyConfig contains SSH terminal proxy settings
type SSHProxyConfig struct {
	Enabled    *bool    `yaml:"enabled"`     // Enable/disable SSH terminal proxy
	Host       string   `yaml:"host"`        // GoTTY container hostname
	Port       int      `yaml:"port"`        // GoTTY container port
	AllowedIPs []string `yaml:"allowed_ips"` // List of IPs/CIDRs allowed to access SSH proxy

	allowedNets []*net.IPNet // Parsed CIDR networks (internal use)
	adminConfig *AdminConfig // Reference to admin config for fallback (internal use)
}

// MCPConfig contains Model Context Protocol server settings
type MCPConfig struct {
	Enabled bool `yaml:"enabled"` // Enable/disable MCP endpoint

	// AllowedIPs lists the IPs/CIDRs allowed to use the endpoint. Empty or
	// unset means mcpDefaultAllowedIPs (private and loopback ranges only); see
	// mcp_config.go.
	AllowedIPs []string `yaml:"allowed_ips"`

	// DisabledTools names tools that are not offered at all.
	DisabledTools []string `yaml:"disabled_tools"`

	// RequireAuth makes clients present AuthToken, in an
	// "Authorization: Bearer" header or a ?token= query parameter. nil (key
	// absent) means true; see mcp_auth.go.
	RequireAuth *bool `yaml:"require_auth"`

	// AuthToken is the shared secret clients must send when RequireAuth is on.
	// Empty means one is generated at startup and written back to config.yaml.
	AuthToken string `yaml:"auth_token"`

	allowedNets []*net.IPNet // Parsed AllowedIPs (internal use)
}

// WhisperConfig contains Whisper speech-to-text settings
type WhisperConfig struct {
	Enabled           bool   `yaml:"enabled"`            // Enable/disable Whisper extension
	ServerURL         string `yaml:"server_url"`         // WhisperLive WebSocket URL
	Model             string `yaml:"model"`              // Whisper model (tiny, base, small, medium, large, or .en variants)
	InitialPrompt     string `yaml:"initial_prompt"`     // Initial prompt to guide transcription style/context
	MaxUsers          int    `yaml:"max_users"`          // Maximum concurrent users of the extension (0 = unlimited)
	LibreTranslateURL string `yaml:"libretranslate_url"` // LibreTranslate API URL for translation (default: https://whisper.ubersdr.org/translate)
	SummaryURL        string `yaml:"summary_url"`        // Summary API URL for text summarization (default: same host as server_url with /summarise endpoint)

	// GPUStatsURL is the endpoint reporting GPU statistics for the machine
	// running WhisperLive.  Polled once a minute while whisper.enabled is true;
	// non-200 responses are ignored and failures are silent (the endpoint is
	// optional and absent on CPU-only hosts).
	//
	// A pointer so an explicit `gpu_stats: ""` can disable polling — with a
	// plain string, "absent from config" and "deliberately blank" are the same
	// value and the default would be unavoidable.  Absent => default below.
	GPUStatsURL *string `yaml:"gpu_stats"`

	// Task selects the WhisperLive task: "transcribe" (verbatim, in the spoken
	// language) or "translate" (always English output).  Empty = "translate",
	// preserving the historical hardcoded behaviour.
	Task string `yaml:"task"`

	// ASRLanguage pins the language Whisper decodes with (e.g. "en").  Empty =
	// auto-detect, preserving the historical hardcoded behaviour.  This is the
	// *recognition* language and is unrelated to the `language` attach parameter,
	// which selects the LibreTranslate output language.
	ASRLanguage string `yaml:"asr_language"`

	// VADThreshold sets WhisperLive's voice-activity-detection speech probability
	// threshold (0.0–1.0).  0 (the default) turns VAD off entirely — use_vad is
	// not sent and every audio chunk is decoded.  VAD is tuned for clean
	// wideband speech and tends to gate out weak or noisy narrowband HF audio,
	// so it is opt-in here.  A typical value when enabling it is 0.5; higher
	// values require more confident speech before audio is passed to Whisper.
	VADThreshold float64 `yaml:"vad_threshold"`

	// AllowClientParams permits clients to override initial_prompt, task and
	// asr_language per attach.  Off by default: on a public instance this lets
	// any listener steer the prompt sent to a shared upstream WhisperLive server.
	AllowClientParams bool `yaml:"allow_client_params"`

	// TrustedContainers lists Docker container names whose whisper attaches are
	// treated as trusted, regardless of AllowClientParams.  A trusted attach may
	// set initial_prompt, task and asr_language, and is exempt from MaxUsers.
	// Intended for server-side addons (e.g. the voiceskimmer addon) that drive
	// their own long-running transcription sessions.  Each named container must
	// connect directly on the internal Docker network so its own container IP is
	// the TCP peer of the audio WebSocket — a container reaching the server via
	// Caddy is NOT recognised.
	//
	// SECURITY: this list ONLY relaxes the whisper attach rules.  Unlike
	// server.trusted_containers it does NOT confer trusted-proxy privileges —
	// these containers cannot spoof X-Real-IP / X-Forwarded-For headers.  Their
	// IPs are resolved into the name→IP map (for IsContainerIP matching) but are
	// deliberately excluded from the trusted-proxy IP set.
	//
	// Default: ["voiceskimmer"].  Set to [] to disable.
	TrustedContainers []string `yaml:"trusted_containers"`

	// TrustedContainersOnly restricts whisper attaches to the containers listed
	// in TrustedContainers — every other attach is rejected even though the
	// extension is enabled.  Off by default, which is the historical behaviour:
	// with whisper.enabled: true any listener may transcribe any channel, which
	// on a public instance means unmetered use of a possibly-shared upstream
	// WhisperLive server.  Turn this on to run whisper purely as a back-end
	// service for a server-side addon (e.g. the voiceskimmer addon) with no
	// public access.
	//
	// Setting this with an empty TrustedContainers list disables whisper for
	// everyone.
	TrustedContainersOnly bool `yaml:"trusted_containers_only"`
}

// FreeDVExtensionConfig contains settings for the FreeDV audio extension
type FreeDVExtensionConfig struct {
	MaxUsers int `yaml:"max_users"` // Maximum concurrent users of the FreeDV extension (unset or 0 = default of 10, negative = unlimited)
}

// DRMExtensionConfig contains DRM decoder extension settings.
type DRMExtensionConfig struct {
	// MaxUsers is the maximum number of concurrent DRM decoders. Unset or 0
	// means the default of 5; a negative value means no limit.
	// Each one is a Dream OFDM demodulator plus an AAC decode and an Opus
	// encode, so this is markedly heavier per user than most extensions.
	MaxUsers int `yaml:"max_users"`

	// ScheduleEnabled controls the daily fetch of the DRM broadcast schedule
	// from drmrx.org (see drm_schedule.go). Default true; nil = not set =
	// enabled. Unlike EiBi this defaults on: it is one ~20 KB request a day and
	// the DRM panel is much less use without it, since knowing which of the
	// eleven DRM stations is on air right now is most of the job of finding one.
	ScheduleEnabled *bool `yaml:"schedule_enabled"`
}

// HDRadioExtensionConfig contains HD Radio (NRSC-5) decoder extension settings.
type HDRadioExtensionConfig struct {
	// MaxUsers is the maximum number of concurrent HD Radio decoders. Unset or
	// 0 means the default of 10; a negative value means no limit. Each one is
	// an nrsc5 decode plus an Opus encode, and a private iq48 radiod channel.
	MaxUsers int `yaml:"max_users"`
}

// SoundModemExtensionConfig contains settings for the Sound Modem audio extension
type SoundModemExtensionConfig struct {
	Enabled  *bool `yaml:"enabled"`   // Whether the extension is registered (default: true; nil = not set = enabled)
	MaxUsers int   `yaml:"max_users"` // Maximum concurrent users (0 = unlimited, default: 5)
}

// EiBiConfig contains settings for the EiBi shortwave broadcast schedule
type EiBiConfig struct {
	Enabled bool `yaml:"enabled"` // Enable/disable EiBi schedule fetching (default: false)
}

// DXpeditionsConfig controls the Announced DX Operations calendar — the
// six-hourly fetch of NG3K's ADXO feed that backs /api/dxpeditions
// (see dxpeditions.go).
//
// Default true; nil = not set = enabled. It defaults on for the same reason
// the DRM schedule does: it is one ~20 KB conditional request every six hours,
// and knowing which DXpeditions are on the air right now is most of the value
// of a receive-only calendar.
type DXpeditionsConfig struct {
	Enabled *bool `yaml:"enabled"`
}

// UIOptionItem represents a single selectable option for a UI setting
type UIOptionItem struct {
	Value string `yaml:"value" json:"value"`
	Label string `yaml:"label" json:"label"`
}

// UISelectSetting represents a UI setting with a selected default and a list of available options.
// The available list is the source of truth — adding a new entry here makes it appear in the admin UI.
type UISelectSetting struct {
	Default   string         `yaml:"default"   json:"default"`
	Available []UIOptionItem `yaml:"available" json:"available"`
}

// UIRangeSetting represents a numeric slider UI setting with min/max bounds.
type UIRangeSetting struct {
	Default int `yaml:"default" json:"default"`
	Min     int `yaml:"min"     json:"min"`
	Max     int `yaml:"max"     json:"max"`
}

// UIBoolSetting represents a boolean (checkbox) UI setting.
type UIBoolSetting struct {
	Default bool `yaml:"default" json:"default"`
}

// UIConfig contains web UI appearance defaults for new visitors.
// Each setting stores both the chosen default and the full list of available options.
// The available list is read directly from ui.yaml — no Go code changes are needed
// when new options (e.g. a new palette) are added to the YAML file.
//
// Settings and their corresponding localStorage keys:
//
//	SignalMeterMode:          signalMeterDisplayMode     — signal bar meter mode (dbfs/snr/dbfs-led/snr-led)
//	SMeterMode:               ubersdr_smeter_colour_mode — needle S-meter display mode
//	Palette:                  spectrumColorScheme         — waterfall colour palette
//	Contrast:                 spectrumAutoContrast        — auto-range symmetric dB offset (0-20)
//	MinSpan:                  spectrumAutoMinSpan         — minimum dynamic range in dB (0-60, default 30; 0 = auto)
//	VUMeterStyle:             vuMeterStyle                — VU meter display style (bar/led)
//	GPUScroll:                spectrumGpuScrollEnabled    — GPU sub-pixel waterfall scroll
//	Smoothing:                spectrumSmoothEnabled       — spatial smoothing
//	PeakHold:                 spectrumHoldEnabled         — peak hold (default true)
//	LineGraph:                spectrumLineGraphEnabled    — line graph overlay
//	BandwidthIndicatorColor:  bandwidthIndicatorColor     — bandwidth bar colour (green/red/cyan/white/yellow/orange/magenta)
//	SpectrumBgEnabled:        spectrumBgEnabled           — whether a background image is set (read-only, set by upload)
//	SpectrumBgOpacity:        spectrumBgOpacity           — background image opacity (0.0–1.0, default 0.3)
//	ControlsOpacity:          (no localStorage key)       — opacity of the docked receiver controls overlay (0.0–1.0,
//	                                                        default 0.50). The waterfall controls bar is always 15%
//	                                                        more opaque (capped at 1.0). Applied as CSS custom properties
//	                                                        --controls-opacity and --waterfall-controls-opacity on :root
//	                                                        by ui-config.js. Server-wide operator setting.
//	MobileTuningMode:         tuningMode                  — mobile frequency console default (buttons/wheel)
//	DefaultBuffer:            audioBufferThreshold        — default audio buffer threshold in ms (50/100/150/200/300/500)
//	Theme:                    (no localStorage key)       — CSS custom property overrides; map of token→hex colour.
//	                                                        Applied as CSS variables on :root. Defaults reproduce the
//	                                                        original hardcoded palette exactly when absent/empty.
//	                                                        Keys: page_bg, panel_dark, panel_mid, accent, accent_end, text_light
type UIConfig struct {
	SignalMeterMode           UISelectSetting   `yaml:"signal_meter_mode"          json:"signal_meter_mode"`
	SMeterMode                UISelectSetting   `yaml:"smeter_mode"                json:"smeter_mode"`
	SMeterChartsVisible       UIBoolSetting     `yaml:"smeter_charts_visible"      json:"smeter_charts_visible"`
	Palette                   UISelectSetting   `yaml:"palette"                    json:"palette"`
	Contrast                  UIRangeSetting    `yaml:"contrast"                   json:"contrast"`
	MinSpan                   UIRangeSetting    `yaml:"min_span"                   json:"min_span"`
	VUMeterStyle              UISelectSetting   `yaml:"vu_meter_style"             json:"vu_meter_style"`
	GPUScroll                 UIBoolSetting     `yaml:"gpu_scroll"                 json:"gpu_scroll"`
	Smoothing                 UIBoolSetting     `yaml:"smoothing"                  json:"smoothing"`
	PeakHold                  UIBoolSetting     `yaml:"peak_hold"                  json:"peak_hold"`
	LineGraph                 UIBoolSetting     `yaml:"line_graph"                 json:"line_graph"`
	BandwidthIndicatorColor   UISelectSetting   `yaml:"bandwidth_indicator_color"  json:"bandwidth_indicator_color"`
	MobileTuningMode          UISelectSetting   `yaml:"mobile_tuning_mode"         json:"mobile_tuning_mode"`
	DefaultBuffer             UISelectSetting   `yaml:"default_buffer"             json:"default_buffer"`
	SpectrumBgOpacity         float64           `yaml:"spectrum_bg_opacity"        json:"spectrum_bg_opacity"`
	ControlsOpacity           float64           `yaml:"controls_opacity"           json:"controls_opacity"`
	BandColorIntensity        float64           `yaml:"band_color_intensity"       json:"band_color_intensity"`
	StationIdOverlay          bool              `yaml:"station_id_overlay"              json:"station_id_overlay"`
	StationIdColor            string            `yaml:"station_id_color"                json:"station_id_color"`
	Theme                     map[string]string `yaml:"theme"                           json:"theme"`
	AllowedPostMessageOrigins []string          `yaml:"allowed_postmessage_origins"     json:"allowed_postmessage_origins"`
	// Defaults for the v2 interface only. Everything above this line is either
	// shared by both interfaces or belongs to the classic one — see
	// ui_config_v2_defaults.go for which is which and why the two are not
	// merged.
	V2 UIConfigV2 `yaml:"v2" json:"v2"`
	// V2Interface makes / and /index.html redirect to the v2 interface at /v2/.
	// Server-wide, applied before any of v1's page assets are sent. Visiting
	// /?v1 bypasses the redirect, which is how v1 stays reachable once this is on.
	//
	// The default for a new installation is true and comes from ui.yaml.example,
	// not from this zero value: an existing receiver whose ui.yaml predates the
	// key must keep the interface it already had rather than move its users on
	// upgrade. docker/entrypoint.sh pins the key to false for those.
	V2Interface bool `yaml:"v2_interface" json:"v2_interface"`
}

// LoadConfig loads configuration from a YAML file
func LoadConfig(filename string) (*Config, error) {
	data, err := os.ReadFile(filename)
	if err != nil {
		return nil, fmt.Errorf("failed to read config file: %w", err)
	}

	config := &Config{}
	if err := yaml.Unmarshal(data, config); err != nil {
		// A value with the wrong YAML type — `kiwisdr_port: "8036"`, `enabled: yes`
		// — used to be fatal, leaving the operator with a server that would not
		// start and an error naming only a line number. Retype the offending
		// scalars against the declared Go types and try once more before giving up.
		//
		// The retry decodes into a fresh struct, because the attempt above may
		// have populated some fields before it gave up and those must not
		// survive into the repaired config.
		repairedConfig := &Config{}
		repaired, repairs, rerr := repairConfigYAML(data, mainConfigSchema(), repairedConfig)
		if rerr != nil {
			return nil, fmt.Errorf("failed to parse config file: %w", err)
		}
		config = repairedConfig

		for _, r := range repairs {
			log.Printf("Config repair: %s had the wrong type (%s), corrected to %s", r.Path, r.From, r.To)
		}

		// Persist the repair so the admin UI and the next boot both see clean
		// values. Only the mistyped values themselves are rewritten, so comments,
		// blank lines, key order and layout are byte-for-byte preserved. A config
		// that cannot be written (read-only bind mount, root-owned file) is not an
		// error — the in-memory config is already correct.
		if werr := writeConfigAtomic(filename, repaired); werr != nil {
			log.Printf("Warning: config repaired in memory but %s could not be rewritten: %v", filename, werr)
		} else {
			log.Printf("Config repaired: %d value(s) retyped in %s (previous contents saved as %s.bak)", len(repairs), filename, filename)
		}
	}

	// Apply DSP filter defaults (nr2/rn2/nr4/dfnr enabled, bnr disabled)
	// when the filters sub-section is absent from config.
	config.DSP.Filters.applyDSPFilterDefaults()

	// Apply lookup services defaults (provider defaults to "qrz")
	config.LookupServices.applyDefaults()

	// Feed the lookup-only trusted container names into the DNS resolver so
	// their IPs are tracked in containerNameByIP (for IsContainerIP matching).
	// These are resolved but deliberately NOT added to the trusted-proxy IP set,
	// so they gain UUID-free lookup access WITHOUT X-Real-IP spoofing privileges.
	config.Server.lookupResolveNames = config.LookupServices.TrustedContainers
	config.Server.injectResolveNames = config.DXCluster.InjectTrustedHosts

	// widget_trusted_hosts defaults to ["ubersdr-claude"] when absent from config.
	// An explicit empty list (widget_trusted_hosts: []) disables password-free
	// widget management entirely.  Defaulted here (before the resolve list is
	// assigned) so the default name is actually resolved by the DNS refresh loop.
	if config.Admin.WidgetTrustedHosts == nil {
		config.Admin.WidgetTrustedHosts = []string{"ubersdr-claude"}
	}
	config.Server.widgetResolveNames = config.Admin.WidgetTrustedHosts

	// whisper.trusted_containers defaults to ["voiceskimmer"] when absent from
	// config.  An explicit empty list (trusted_containers: []) disables the
	// feature.  Defaulted here (before the resolve list is assigned) so the
	// default name is actually resolved by the DNS refresh loop.  Same semantics
	// as the lookup list: resolved for IsContainerIP matching only, never
	// trusted as a proxy.
	if config.Whisper.TrustedContainers == nil {
		config.Whisper.TrustedContainers = []string{"voiceskimmer"}
	}
	config.Server.whisperResolveNames = config.Whisper.TrustedContainers

	// whisper.gpu_stats defaults to the local GPU stats sidecar when absent.
	// An explicit empty string turns the poller off.
	if config.Whisper.GPUStatsURL == nil {
		def := DefaultWhisperGPUStatsURL
		config.Whisper.GPUStatsURL = &def
	}

	// whisper.vad_threshold is a probability: 0 = VAD off (the default), and
	// anything outside 0..1 is meaningless to WhisperLive.  Clamp rather than
	// fail so a typo cannot stop the server starting.
	if config.Whisper.VADThreshold < 0 || config.Whisper.VADThreshold > 1 {
		log.Printf("Warning: whisper.vad_threshold %.3f out of range 0.0-1.0, disabling VAD", config.Whisper.VADThreshold)
		config.Whisper.VADThreshold = 0
	}

	// Normalise default_mode to lowercase so config values like "USB" work correctly
	config.Admin.DefaultMode = strings.ToLower(config.Admin.DefaultMode)

	config.Server.HumanCheck.normalise()

	// TEMPORARY: Force enforce_session_ip_match to false regardless of config setting
	// This overrides any value set in config.yaml
	config.Server.EnforceSessionIPMatch = false

	// Default the CPU temperature health-probe threshold when unset.
	if config.Server.CPUTempThresholdC <= 0 {
		config.Server.CPUTempThresholdC = DefaultCPUTempThresholdC
	}

	// Apply SSB AGC defaults when not set in config (nil pointer = absent from YAML).
	// Using pointers avoids the sentinel problem where 0 is both a valid value and the Go zero value.
	// These match ka9q-radio's share/presets.conf usb/lsb preset values.
	if config.Server.SSBAgcDefaults.HangTimeS == nil {
		v := float32(1.1)
		config.Server.SSBAgcDefaults.HangTimeS = &v
	}
	if config.Server.SSBAgcDefaults.RecoveryRateDbS == nil {
		v := float32(20.0)
		config.Server.SSBAgcDefaults.RecoveryRateDbS = &v
	}
	if config.Server.SSBAgcDefaults.ThresholdDb == nil {
		v := float32(-15.0)
		config.Server.SSBAgcDefaults.ThresholdDb = &v
	}
	// Clamp threshold to the valid range [-30, 0] dB.
	// Values below -30 dB are too aggressive and effectively silence the receiver.
	if *config.Server.SSBAgcDefaults.ThresholdDb < -30.0 {
		v := float32(-30.0)
		config.Server.SSBAgcDefaults.ThresholdDb = &v
	}
	if *config.Server.SSBAgcDefaults.ThresholdDb > 0.0 {
		v := float32(0.0)
		config.Server.SSBAgcDefaults.ThresholdDb = &v
	}

	// CW second-stage filter: 0, 1 or 2. Absent or anything else falls back to
	// the default rather than failing the load.
	if config.Radiod.CWFilter2 == nil {
		v := defaultCWFilter2
		config.Radiod.CWFilter2 = &v
	} else if !validCWFilter2(*config.Radiod.CWFilter2) {
		log.Printf("WARNING: radiod.cw_filter2 = %d is invalid (must be 0, 1 or 2); using %d",
			*config.Radiod.CWFilter2, defaultCWFilter2)
		v := defaultCWFilter2
		config.Radiod.CWFilter2 = &v
	}

	// Default and validate admin timezone (IANA name). A bad name falls back to
	// UTC rather than failing the load: a typo here (e.g. "UTC+1") once left the
	// server unable to start, and with it the admin UI needed to correct it.
	tz, err := normalizeTimezoneName(config.Admin.Timezone)
	if err != nil {
		log.Printf("WARNING: %v; using UTC until it is corrected", err)
		tz = "UTC"
	}
	config.Admin.Timezone = tz

	// Parse admin allowed IPs/CIDRs
	if err := config.Admin.parseAllowedIPs(); err != nil {
		return nil, fmt.Errorf("failed to parse admin.allowed_ips: %w", err)
	}

	// Parse timeout bypass IPs/CIDRs
	if err := config.Server.parseTimeoutBypassIPs(); err != nil {
		return nil, fmt.Errorf("failed to parse timeout_bypass_ips: %w", err)
	}

	// Parse trusted proxy IPs/CIDRs
	if err := config.Server.parseTrustedProxyIPs(); err != nil {
		return nil, fmt.Errorf("failed to parse trusted_proxy_ips: %w", err)
	}

	// Parse Prometheus allowed hosts IPs/CIDRs
	if config.Prometheus.Enabled {
		if err := config.Prometheus.parseAllowedHosts(); err != nil {
			return nil, fmt.Errorf("failed to parse prometheus.allowed_hosts: %w", err)
		}
	}

	// Parse MCP allowed IPs/CIDRs. Done even when MCP is disabled so a typo
	// fails at startup rather than when someone later turns MCP on.
	if err := config.MCP.parseAllowedIPs(); err != nil {
		return nil, fmt.Errorf("failed to parse mcp.allowed_ips: %w", err)
	}

	// Parse SSH proxy allowed IPs/CIDRs
	if config.SSHProxy.Enabled != nil && *config.SSHProxy.Enabled {
		if err := config.SSHProxy.parseAllowedIPs(); err != nil {
			return nil, fmt.Errorf("failed to parse ssh_proxy.allowed_ips: %w", err)
		}
		// Set admin config reference for fallback
		config.SSHProxy.adminConfig = &config.Admin
	}

	// Resolve tunnel server hostname to IPs if configured
	// Non-fatal: if DNS fails, log warning and continue (will fall back to X-Forwarded-For)
	if config.InstanceReporting.TunnelServerHost != "" {
		if err := config.InstanceReporting.resolveTunnelServerIPs(); err != nil {
			fmt.Printf("Warning: Failed to resolve tunnel_server_host '%s': %v\n", config.InstanceReporting.TunnelServerHost, err)
			fmt.Printf("Warning: X-Real-IP header will not be trusted. Falling back to X-Forwarded-For.\n")
			// Clear the hostname so IsTunnelServer() returns false
			config.InstanceReporting.TunnelServerHost = ""
		}
	}

	// Resolve instance reporter hostname to IPs if configured
	// Non-fatal: if DNS fails, log warning and continue (instance reporter won't get IQ48 access)
	if config.InstanceReporting.Hostname != "" {
		if err := config.InstanceReporting.resolveInstanceReporterIPs(); err != nil {
			fmt.Printf("Warning: Failed to resolve instance_reporting.hostname '%s': %v\n", config.InstanceReporting.Hostname, err)
			fmt.Printf("Warning: Instance reporter IPs will not have automatic IQ48 access.\n")
		}
	}

	// Set defaults if not specified
	if config.Server.MaxSessions == 0 {
		config.Server.MaxSessions = 50
	}
	// Note: SessionTimeout of 0 is valid (means no timeout), so we don't set a default
	// The default is only applied if the field is not present in the YAML at all
	// Since YAML unmarshaling will set it to 0 if not specified, we can't distinguish
	// between "not specified" and "explicitly set to 0", so we leave it as-is
	if config.Server.CmdRateLimit < 50 {
		config.Server.CmdRateLimit = 50 // Minimum 50 commands/sec per channel (required for smooth spectrum dragging)
	}
	// A floor rather than only a default. A page load opens the audio and the
	// spectrum socket microseconds apart, both are counted here, and this
	// bucket's burst capacity *is* its rate (NewRateLimiter sets maxTokens =
	// rate). So a limit below 4 leaves no headroom for an ordinary page load,
	// let alone a reload landing on the heels of the last one, and what it
	// refuses is a visitor's waterfall rather than anything abusive — the
	// spectrum socket connects second, so it is always the one that loses.
	//
	// Sustained churn is caught by session_create_rate_limit, which counts
	// session creations per UUID and is the right tool for it; this one is a
	// cheap front gate on the upgrade itself.
	//
	// 0 means "not specified" and takes the default; a negative value disables
	// the limit outright, as it does for session_create_rate_limit.
	if config.Server.ConnRateLimit >= 0 && config.Server.ConnRateLimit < 4 {
		if config.Server.ConnRateLimit > 0 {
			log.Printf("Warning: server.conn_rate_limit %d is below the minimum of 4, raising it: a page load opens two websockets at once",
				config.Server.ConnRateLimit)
		}
		config.Server.ConnRateLimit = 4 // Default and minimum: 4 connections/sec per IP
	}
	if config.Server.SessionsPerMinute == 0 {
		config.Server.SessionsPerMinute = 10 // Default 10 /connection requests per minute per IP
	}
	// Session creation rate limit: 0 means "not specified" so we apply the default;
	// a negative value is the way to explicitly disable the limit.
	if config.Server.SessionCreateRateLimit == 0 {
		config.Server.SessionCreateRateLimit = 6 // Default 6 new sessions/min per user, per channel kind
	}
	if config.Server.SessionCreateBurst < 1 {
		config.Server.SessionCreateBurst = 3 // Default burst of 3 back-to-back creations
	}
	config.Server.AudioVFOs = normalizeAudioVFOs(config.Server.AudioVFOs)
	// Set default public IQ modes if not specified (all restricted by default)
	if config.Server.PublicIQModes == nil {
		config.Server.PublicIQModes = map[string]bool{
			"iq48":  false,
			"iq96":  false,
			"iq192": false,
			"iq384": false,
		}
	}
	// Note: LogFile path is relative to working directory, not config directory
	// If you want it in the config directory, set it explicitly in config.yaml
	if config.Server.LogFile == "" {
		config.Server.LogFile = "web.log"
	}
	// Set session activity log defaults
	if config.Server.SessionActivityLogDir == "" {
		config.Server.SessionActivityLogDir = "session_activity"
	}
	if config.Server.SessionActivityLogIntervalSec == 0 {
		config.Server.SessionActivityLogIntervalSec = 300 // Default 5 minutes
	}
	if config.Server.SessionActivityLogRetentionDays == 0 {
		config.Server.SessionActivityLogRetentionDays = 30 // Default 30 days
	}
	// KiwiSDR compatibility defaults
	if config.Server.KiwiSDRPort == 0 {
		config.Server.KiwiSDRPort = 8073
	}
	if config.Server.EnableKiwiSDR && config.Server.KiwiSDRPublicEmail == "" {
		config.Server.KiwiSDRPublicEmail = "admin@example.com" // Default public email
	}
	if config.Server.EnableKiwiSDR && config.Server.KiwiSDRSmeterOffset == 0 {
		config.Server.KiwiSDRSmeterOffset = 30.0 // Default S-meter calibration offset
	}
	if config.Server.KiwiSDRVersion == "" {
		config.Server.KiwiSDRVersion = defaultKiwiSDRVersion
	} else if _, _, ok := parseKiwiSDRVersion(config.Server.KiwiSDRVersion); !ok {
		log.Printf("Config: kiwisdr_version = %q is not \"major.minor\" (e.g. \"1.902\"); using %s",
			config.Server.KiwiSDRVersion, defaultKiwiSDRVersion)
		config.Server.KiwiSDRVersion = defaultKiwiSDRVersion
	}
	// WebSDR compatibility defaults
	if config.Server.EnableWebSDR && config.Server.WebSDRWaterfallCalibration == 0 {
		config.Server.WebSDRWaterfallCalibration = -13.0
	}
	if config.Server.WebSDRTCPPort == 0 {
		config.Server.WebSDRTCPPort = 8901
	}
	if config.Audio.BufferSize == 0 {
		config.Audio.BufferSize = 4096
	}
	if config.Audio.DefaultSampleRate == 0 {
		config.Audio.DefaultSampleRate = 12000
	}
	// Set Opus defaults if not specified
	if config.Audio.Opus.Bitrate == 0 {
		config.Audio.Opus.Bitrate = 48000 // 48 kbps default
	}
	if config.Audio.Opus.Complexity == 0 {
		config.Audio.Opus.Complexity = defaultOpusComplexity
	}
	if config.Logging.Level == "" {
		config.Logging.Level = "info"
	}
	if config.Logging.Format == "" {
		config.Logging.Format = "text"
	}

	// Set admin defaults if not specified
	// Description is deliberately not read from config.yaml — every instance
	// gets the same blurb until the wizard grows a field to edit it.
	config.Admin.Description = defaultAdminDescription
	if config.Admin.Name == "" {
		config.Admin.Name = "My SDR operated by myself!"
	}
	if config.Admin.Email == "" {
		config.Admin.Email = "me@example.com"
	}
	if config.Admin.Callsign == "" {
		config.Admin.Callsign = "N0CALL"
	}
	config.Admin.Callsign = strings.ToUpper(strings.TrimSpace(config.Admin.Callsign))
	// A hand-edited config.yaml bypasses the admin API's check. Treat a value
	// that cannot be a callsign as unset rather than publishing it; N0CALL is
	// already what the tunnel, PSKReporter rank and HA discovery read as
	// "not configured". The file is left alone so the admin page still shows
	// the bad value and refuses to save until it is corrected.
	if err := validateConfigCallsign("admin.callsign", config.Admin.Callsign, false); err != nil {
		log.Printf("WARNING: ignoring admin.callsign %q in config: %v; using N0CALL", config.Admin.Callsign, err)
		config.Admin.Callsign = "N0CALL"
	}
	if config.Admin.PublicURL == "" {
		config.Admin.PublicURL = "https://example.com"
	}
	if config.Admin.GPS.Lat == 0 && config.Admin.GPS.Lon == 0 {
		// Default to London coordinates
		config.Admin.GPS.Lat = 51.507
		config.Admin.GPS.Lon = -0.128
	}
	if config.Admin.ASL == 0 {
		config.Admin.ASL = 30 // Default altitude in meters
	}
	if config.Admin.Location == "" {
		config.Admin.Location = "Dalgety Bay, Scotland, UK"
	}
	if config.Admin.Antenna == "" {
		config.Admin.Antenna = "Multi-band HF antenna"
	}
	// Set version checker defaults if not specified
	// VersionCheckEnabled defaults to true (enabled by default)
	// Note: YAML booleans default to false, so we need to check if it was explicitly set
	// For now, we'll assume it's enabled by default and users can disable it
	if config.Admin.VersionCheckInterval == 0 {
		config.Admin.VersionCheckInterval = 60 // Default 60 minutes
	}

	// Set login rate limiting defaults if not specified
	if config.Admin.MaxLoginAttempts == 0 {
		config.Admin.MaxLoginAttempts = 5 // Default 5 attempts
	}
	if config.Admin.LoginAttemptWindow == 0 {
		config.Admin.LoginAttemptWindow = 900 // Default 15 minutes
	}
	if config.Admin.LoginBanDuration == 0 {
		config.Admin.LoginBanDuration = 900 // Default 15 minutes
	}

	// Set default admin allowed IPs if not specified (allow all by default)
	if len(config.Admin.AllowedIPs) == 0 {
		config.Admin.AllowedIPs = []string{"0.0.0.0/0"} // Default: allow all IPv4
	}

	// Resolve how much spectrum this receiver covers, before anything that depends
	// on it. See receiver_span.go: the front end sample rate decides the span, and
	// everything below is derived from that rather than from a literal 30 MHz.
	config.Receiver = resolveReceiver()

	// Set spectrum defaults if not specified.
	// Only bin_count is operator-facing; center frequency and bin bandwidth are
	// derived, because changing them independently breaks the full-span display
	// (totalBandwidth = binCount × binBandwidth must equal Receiver.Span()).
	if config.Spectrum.Default.CenterFrequency == 0 {
		// Half the span: the full-span view starts at 0 Hz, so its centre is the
		// only value that puts both edges where they belong. 15 MHz for a 30 MHz
		// receiver, 30 MHz for a 60 MHz one.
		config.Spectrum.Default.CenterFrequency = config.Receiver.Centre()
	}

	// Number of FFT bins across the full-span view. Only 512 (low), 1024 (normal)
	// and 2048 (high) are accepted; anything else snaps to the nearest of those so
	// a typo in config.yaml can never produce a channel radiod will reject.
	// The thresholds are geometric midpoints (√(512·1024) ≈ 724, √(1024·2048) ≈ 1448)
	// so a value snaps to whichever option it is nearest on a log scale.
	//
	// The default scales with the span so Hz-per-bin at full zoom-out does not move
	// as the receiver widens: 30 MHz → 1024 bins, 60 MHz → 2048, both 29296.875 Hz.
	rawBinCount := config.Spectrum.BinCount
	switch {
	case config.Spectrum.BinCount == 0:
		config.Spectrum.BinCount = defaultSpectrumBinCount(config.Receiver.Span())
	case config.Spectrum.BinCount <= 724:
		config.Spectrum.BinCount = 512
	case config.Spectrum.BinCount <= 1448:
		config.Spectrum.BinCount = 1024
	default:
		config.Spectrum.BinCount = 2048
	}
	if rawBinCount != 0 && rawBinCount != config.Spectrum.BinCount {
		fmt.Printf("Warning: spectrum.bin_count (%d) must be 512, 1024 or 2048, using %d\n",
			rawBinCount, config.Spectrum.BinCount)
	}

	// Derived — never set directly. binCount × binBandwidth must equal exactly
	// Receiver.SpanHz or the display stops covering the receiver.
	config.Spectrum.Default.BinCount = config.Spectrum.BinCount
	config.Spectrum.Default.BinBandwidth = float64(config.Receiver.Span()) / float64(config.Spectrum.BinCount)

	if config.Spectrum.PollPeriodMs == 0 {
		config.Spectrum.PollPeriodMs = 100 // 100ms default (10 Hz update rate)
	}
	// Clamp to [10, 250] ms — prevents accidental busy-loops or excessively slow user spectrum updates.
	if config.Spectrum.PollPeriodMs < 10 {
		config.Spectrum.PollPeriodMs = 10
	}
	if config.Spectrum.PollPeriodMs > 250 {
		config.Spectrum.PollPeriodMs = 250
	}
	// Per-emulation waterfall poll rates, as divisors of the shared poll tick --
	// which is the only granularity the poll loop has (see spectrumPollDivisor).
	//
	// 2 rather than 1 because every poll makes radiod produce a whole spectrum
	// response, and neither emulated client stands down when nobody is watching:
	// the v2 frontend drops its rate on mobile and throttles when the tab goes
	// idle, and the WebSDR and KiwiSDR clients have no equivalent. At the default
	// 100 ms tick this is a 200 ms waterfall.
	//
	// For WebSDR this is the rate at its "fast" Speed setting; medium and slow
	// multiply it rather than replacing it, so the config sets the ceiling on the
	// rate and the client may only go below it.
	for _, e := range []struct {
		name string
		p    *int
	}{
		{"kiwisdr_spectrum_divisor", &config.Server.KiwiSDRSpectrumDivisor},
		{"websdr_spectrum_divisor", &config.Server.WebSDRSpectrumDivisor},
	} {
		if *e.p == 0 {
			*e.p = defaultEmulationPollDivisor
			continue
		}
		if *e.p < 1 {
			log.Printf("Config: %s = %d is below 1; using 1 (every tick)", e.name, *e.p)
			*e.p = 1
		}
		if *e.p > maxEmulationPollDivisor {
			log.Printf("Config: %s = %d exceeds the maximum %d; using %d",
				e.name, *e.p, maxEmulationPollDivisor, maxEmulationPollDivisor)
			*e.p = maxEmulationPollDivisor
		}
	}

	if config.Spectrum.BackgroundPollPeriodMs == 0 {
		config.Spectrum.BackgroundPollPeriodMs = 1000 // 1s default for internal background sessions (noisefloor, frequency-reference)
	}
	// Clamp to [100, 2000] ms — prevents accidental busy-loops or excessively slow updates.
	if config.Spectrum.BackgroundPollPeriodMs < 100 {
		config.Spectrum.BackgroundPollPeriodMs = 100
	}
	if config.Spectrum.BackgroundPollPeriodMs > 2000 {
		config.Spectrum.BackgroundPollPeriodMs = 2000
	}
	if config.Spectrum.FFTAverages == 0 {
		config.Spectrum.FFTAverages = defaultSpectrumFFTAverages
	}
	// Clamp to [1, 10]. Below 1 is meaningless and radiod clamps it to 1 anyway;
	// above 10 is radiod's own default, which is slow enough to look broken.
	if config.Spectrum.FFTAverages < minSpectrumFFTAverages {
		log.Printf("spectrum_fft_averages %d below minimum, using %d",
			config.Spectrum.FFTAverages, minSpectrumFFTAverages)
		config.Spectrum.FFTAverages = minSpectrumFFTAverages
	}
	if config.Spectrum.FFTAverages > maxSpectrumFFTAverages {
		log.Printf("spectrum_fft_averages %d above maximum, using %d",
			config.Spectrum.FFTAverages, maxSpectrumFFTAverages)
		config.Spectrum.FFTAverages = maxSpectrumFFTAverages
	}
	if config.Spectrum.MaxSessionsPerUser == 0 {
		config.Spectrum.MaxSessionsPerUser = 2
	}

	// Set spectrogram defaults if not specified
	if config.Spectrogram.Enabled == nil {
		t := true
		config.Spectrogram.Enabled = &t
	}
	if config.Spectrogram.RetentionDays == 0 {
		config.Spectrogram.RetentionDays = 30
	}
	if config.Spectrogram.DataDir == "" {
		config.Spectrogram.DataDir = "spectrogram"
	}

	// Set delta threshold default and validate
	if config.Spectrum.DeltaThresholdDB == 0 {
		config.Spectrum.DeltaThresholdDB = 3.0 // Default 3.0 dB
	}
	// Validate delta threshold range (1.0 to 10.0 dB)
	if config.Spectrum.DeltaThresholdDB < 1.0 {
		fmt.Printf("Warning: spectrum.delta_threshold_db (%f) is below minimum (1.0), setting to 1.0\n", config.Spectrum.DeltaThresholdDB)
		config.Spectrum.DeltaThresholdDB = 1.0
	}
	if config.Spectrum.DeltaThresholdDB > 10.0 {
		fmt.Printf("Warning: spectrum.delta_threshold_db (%f) is above maximum (10.0), setting to 10.0\n", config.Spectrum.DeltaThresholdDB)
		config.Spectrum.DeltaThresholdDB = 10.0
	}

	// Set smoothing defaults if not specified
	// Note: enabled defaults to false, so only set alpha/sigma if they're 0
	if config.Spectrum.Smoothing.TemporalAlpha == 0 {
		config.Spectrum.Smoothing.TemporalAlpha = 0.3 // 30% new data, 70% old (moderate smoothing)
	}
	if config.Spectrum.Smoothing.SpatialSigma == 0 {
		config.Spectrum.Smoothing.SpatialSigma = 1.5 // Moderate Gaussian smoothing
	}

	// Validate master gain_db (clamp to -100 to +100 dB range)
	if config.Spectrum.GainDB > 100 {
		fmt.Printf("Warning: spectrum.gain_db (%.1f) exceeds maximum (+100 dB), clamping to +100 dB\n", config.Spectrum.GainDB)
		config.Spectrum.GainDB = 100
	}
	if config.Spectrum.GainDB < -100 {
		fmt.Printf("Warning: spectrum.gain_db (%.1f) is below minimum (-100 dB), clamping to -100 dB\n", config.Spectrum.GainDB)
		config.Spectrum.GainDB = -100
	}

	// Validate and clean up frequency gain ranges
	config.Spectrum.validateFrequencyGainRanges(config.Receiver.MaxFreq())

	// Set DX cluster defaults if not specified
	if config.DXCluster.Port == 0 {
		config.DXCluster.Port = 7300 // Default DX cluster port
	}
	if config.DXCluster.ReconnectDelay == 0 {
		config.DXCluster.ReconnectDelay = 30 // 30 seconds default
	}
	if config.DXCluster.KeepAliveDelay == 0 {
		config.DXCluster.KeepAliveDelay = 300 // 5 minutes default
	}
	// Uppercase DX cluster callsign so prompt detection works regardless of config case
	// (clusters always echo the callsign in uppercase in the final prompt line)
	if config.DXCluster.Callsign != "" {
		config.DXCluster.Callsign = strings.ToUpper(config.DXCluster.Callsign)
	}
	// inject_trusted_hosts defaults to ["dxcluster"] when absent from config.
	// An explicit empty list (inject_trusted_hosts: []) disables container-name trust.
	if config.DXCluster.InjectTrustedHosts == nil {
		config.DXCluster.InjectTrustedHosts = []string{"dxcluster"}
	}
	// inject_enabled uses *bool so nil (key absent) means "default true".
	// No explicit defaulting needed here — IsInjectEnabled() handles the nil case.

	// Set skimmer feed defaults if not specified
	if config.SkimmerFeed.URL == "" {
		config.SkimmerFeed.URL = skimmerFeedDefaultURL
	}

	// Set FreeDV Reporter defaults if not specified
	if config.FreeDVReporter.URI == "" {
		config.FreeDVReporter.URI = freedvReporterDefaultURI
	}
	if config.FreeDVReporter.ReconnectDelay == 0 {
		config.FreeDVReporter.ReconnectDelay = 30 // 30 seconds default
	}

	// Set chat defaults if not specified
	// Chat is enabled by default (YAML bool defaults to false, so we check and set to true)
	// MaxUsers of 0 means unlimited, so we set a default of 25
	if config.Chat.MaxUsers == 0 {
		config.Chat.MaxUsers = 25 // Default 25 concurrent chat users
	}
	if config.Chat.BufferedMessages == 0 {
		config.Chat.BufferedMessages = 50 // Default 50 buffered messages
	}
	if config.Chat.RateLimitPerSecond == 0 {
		config.Chat.RateLimitPerSecond = 2 // Default 2 messages per second
	}
	if config.Chat.RateLimitPerMinute == 0 {
		config.Chat.RateLimitPerMinute = 30 // Default 30 messages per minute
	}
	if config.Chat.UpdateRateLimitPerSecond == 0 {
		config.Chat.UpdateRateLimitPerSecond = 4 // Default 4 user updates per second
	}
	// Chat logging defaults - enabled by default
	// Note: LogToCSV defaults to false in YAML, but we want it enabled by default
	// We'll handle this by checking if it's explicitly set to false in the YAML
	// For now, we assume if the config is loaded, logging should be enabled unless explicitly disabled
	if config.Chat.DataDir == "" {
		config.Chat.DataDir = "chat" // Default "chat" directory
	}
	// Owner callsign restriction defaults to true (enabled) for security.
	// Uses *bool so "not set" (nil) can be distinguished from "explicitly false".
	if config.Chat.OwnerCallsignFromAdminIPOnly == nil {
		t := true
		config.Chat.OwnerCallsignFromAdminIPOnly = &t
	}

	// Set space weather defaults if not specified
	if config.SpaceWeather.PollIntervalSec == 0 {
		config.SpaceWeather.PollIntervalSec = 900 // 15 minutes default
	}

	// Noise floor is always enabled — it powers the per-band SNR buttons in the UI.
	// Regardless of what config.yaml says, force enabled=true and lock poll_interval_sec
	// to exactly 60 seconds so the band-status badges always reflect real data.
	config.NoiseFloor.Enabled = true
	config.NoiseFloor.PollIntervalSec = 60 // Always 60 seconds — not user-configurable
	// RestartOnStall defaults to true - exit ubersdr when all bands stall post-reconnect.
	// Uses *bool so we can distinguish "not set in YAML" (nil → default true) from
	// "explicitly set to false" (pointer to false → honour the user's choice).
	if config.NoiseFloor.RestartOnStall == nil {
		t := true
		config.NoiseFloor.RestartOnStall = &t
	}
	// Note: DataDir will be set relative to config directory in main.go
	// Default is "noisefloor" subdirectory in config directory

	// Set frequency reference defaults if not specified
	if config.FrequencyReference.Frequency == 0 {
		config.FrequencyReference.Frequency = 25000000 // 25 MHz default
	}
	if config.FrequencyReference.MinSNR == 0 {
		config.FrequencyReference.MinSNR = 20.0 // 20 dB default
	}
	if config.FrequencyReference.MaxDriftFreq == 0 {
		config.FrequencyReference.MaxDriftFreq = 25.0 // 25 Hz default
	}

	// Set default allowed hosts if not specified (localhost only for security)
	if config.Prometheus.Enabled && len(config.Prometheus.AllowedHosts) == 0 {
		config.Prometheus.AllowedHosts = []string{"127.0.0.1", "::1"}
	}

	// Set Pushgateway defaults if not specified
	if config.Prometheus.Pushgateway.URL == "" {
		config.Prometheus.Pushgateway.URL = "https://push.ubersdr.org:9091"
	}

	// Set MQTT defaults if not specified
	if config.MQTT.TopicPrefix == "" {
		config.MQTT.TopicPrefix = "ubersdr/metrics"
	}
	if config.MQTT.PublishInterval == 0 {
		config.MQTT.PublishInterval = 60 // 60 seconds default (matches Pushgateway)
	}
	if config.MQTT.SpectrumPublishInterval == 0 {
		config.MQTT.SpectrumPublishInterval = 10 // 10 seconds default (matches HTTP endpoint)
	}
	if config.MQTT.HomeAssistantPrefix == "" {
		config.MQTT.HomeAssistantPrefix = "homeassistant"
	}
	config.MQTT.AddonIngest.applyDefaults()

	// Set instance reporting defaults if not specified
	if config.InstanceReporting.Hostname == "" {
		config.InstanceReporting.Hostname = "instances.ubersdr.org"
	}
	if config.InstanceReporting.Port == 0 {
		config.InstanceReporting.Port = 443
	}
	if config.InstanceReporting.ReportIntervalSec == 0 {
		config.InstanceReporting.ReportIntervalSec = 600 // 10 minutes default
	} else if config.InstanceReporting.ReportIntervalSec < 60 {
		config.InstanceReporting.ReportIntervalSec = 60 // Minimum 60 seconds
	}
	if config.InstanceReporting.TunnelServerURI == "" {
		config.InstanceReporting.TunnelServerURI = "wss://tunnel.ubersdr.org/tunnel/connect"
	}
	// UseHTTPS is hardcoded to true (HTTPS always) — not configurable via config.yaml.
	{
		t := true
		config.InstanceReporting.UseHTTPS = &t
	}
	// TunnelServerPort is hardcoded to 443 — not configurable via config.yaml.
	config.InstanceReporting.TunnelServerPort = 443
	// NotifyInstanceDisconnected defaults to true. Same *bool pattern.
	if config.InstanceReporting.NotifyInstanceDisconnected == nil {
		t := true
		config.InstanceReporting.NotifyInstanceDisconnected = &t
	}
	// NotifyInstanceStartup defaults to false (already false by default from YAML unmarshaling)

	// Set default amateur radio bands with per-band spectrum parameters if not specified
	// Every band's bin_bandwidth is at or below radiodSpectrumCrossoverHz, and that
	// is what decides which of radiod's two spectrum algorithms runs for it -- not
	// how sharp the picture is.
	//
	// Above the crossover radiod transforms the ENTIRE front end at the requested
	// resolution and keeps the bins asked for, so a 300 kHz band at 500 Hz/bin is a
	// 259,200-point FFT of all 129.6 MHz, on every poll, to look at 300 kHz of it.
	// Below it radiod downconverts to the band and transforms only that: the cost is
	// the band's width, and unlike the wideband path it does not rise with the poll
	// rate at all.
	//
	// These defaults used to sit above the crossover and cost about 26% of a core at
	// the 1000 ms background poll -- and 200%, two whole cores, at the 100 ms
	// operators usually set for a smooth SSE spectrum stream. Below it the whole set
	// costs about 29% whatever the poll rate, and most bands gained resolution
	// rather than losing it.
	//
	// Two rules for anyone editing these: keep bin_bandwidth <= 200, and keep
	// bin_count even, because the FFT unwrap swaps two halves and an odd count
	// leaves a bin unwritten. Below the crossover finer bins cost no CPU at all --
	// only bin_count, and so packet size, grows.
	if len(config.NoiseFloor.Bands) == 0 {
		config.NoiseFloor.Bands = []NoiseFloorBand{
			// bin_bandwidth is at or below radiodSpectrumCrossoverHz on every band,
			// and that is the load-bearing property -- see the note below.
			{Name: "160m", Start: 1800000, End: 2000000, CenterFrequency: 1900000, BinCount: 1000, BinBandwidth: 200},
			{Name: "80m", Start: 3500000, End: 4000000, CenterFrequency: 3750000, BinCount: 2500, BinBandwidth: 200},
			{Name: "60m", Start: 5250000, End: 5450000, CenterFrequency: 5350000, BinCount: 1000, BinBandwidth: 200},
			{Name: "40m", Start: 7000000, End: 7300000, CenterFrequency: 7150000, BinCount: 1500, BinBandwidth: 200},
			{Name: "30m", Start: 10100000, End: 10150000, CenterFrequency: 10125000, BinCount: 500, BinBandwidth: 100},
			{Name: "20m", Start: 14000000, End: 14350000, CenterFrequency: 14175000, BinCount: 1750, BinBandwidth: 200},
			{Name: "17m", Start: 18068000, End: 18168000, CenterFrequency: 18118000, BinCount: 500, BinBandwidth: 200},
			{Name: "15m", Start: 21000000, End: 21450000, CenterFrequency: 21225000, BinCount: 2250, BinBandwidth: 200},
			{Name: "12m", Start: 24890000, End: 24990000, CenterFrequency: 24940000, BinCount: 500, BinBandwidth: 200},
			{Name: "10m", Start: 28000000, End: 28300000, CenterFrequency: 28150000, BinCount: 1500, BinBandwidth: 200, FT8Frequency: 28074000},
			// Only reachable at 129.6 Msps; pruneOutOfRangeChannels skips it on a
			// narrower front end. The lower 500 kHz, where the narrowband activity is —
			// see the 6m entry in config.yaml.example for why not the whole 50-52 MHz.
			{Name: "6m", Start: 50000000, End: 50500000, CenterFrequency: 50250000, BinCount: 2500, BinBandwidth: 200, FT8Frequency: 50313000},
		}
	}

	// Set per-band spectrum parameters if not specified
	for i := range config.NoiseFloor.Bands {
		band := &config.NoiseFloor.Bands[i]
		if band.CenterFrequency == 0 {
			// Calculate center frequency from start/end
			band.CenterFrequency = (band.Start + band.End) / 2
		}
		if band.BinCount == 0 {
			band.BinCount = 1000 // Default 1000 bins per band
		}
		if band.BinBandwidth == 0 {
			// Calculate bin bandwidth to cover the band
			bandwidth := float64(band.End - band.Start)
			band.BinBandwidth = bandwidth / float64(band.BinCount)
		}
		// A band configured with only start/end and a bin count can still land
		// above the crossover, which is the expensive algorithm -- so widen the bin
		// count instead of the bandwidth. Cost below the crossover is the band's
		// width alone, so the extra bins are free.
		if band.BinBandwidth > radiodSpectrumCrossoverHz {
			// Remembered so the admin UI can say the file and the running
			// configuration disagree. Correcting this silently is right -- the
			// alternative is a receiver burning cores because of a stale line in
			// a YAML file -- but leaving no trace of it is not: the operator ends
			// up reading a page that says everything is optimal while their
			// config.yaml still says otherwise.
			band.ConfiguredBinBandwidth = band.BinBandwidth
			band.ConfiguredBinCount = band.BinCount
			span := float64(band.End - band.Start)
			band.BinBandwidth = radiodSpectrumCrossoverHz
			band.BinCount = int(math.Ceil(span / band.BinBandwidth))
			log.Printf("Config: noise floor band %s asked for more than %.0f Hz per bin, which makes radiod "+
				"transform the whole front end; using %.0f Hz x %d bins instead",
				band.Name, radiodSpectrumCrossoverHz, band.BinBandwidth, band.BinCount)
		}
		// Even, or the FFT unwrap's half-swap leaves a bin unwritten.
		if band.BinCount%2 != 0 {
			band.BinCount++
		}
	}

	// Anything that would ask radiod for a channel outside the receiver is disabled here.
	//
	// It has to come after the two blocks above, not before: the band list may be the
	// built-in default, and a band that omits center_frequency has it derived from
	// start/end just above — pruning earlier would test a zero centre and drop bands that
	// are perfectly reachable. main.go calls this again once decoder.yaml has been merged,
	// because that replaces config.Decoder wholesale.
	pruneOutOfRangeChannels(config)

	// Set GPSDO proxy defaults if not specified
	if config.GPSDO.Host == "" {
		config.GPSDO.Host = "ubersdr-leobodnar" // Default Docker container name
	}
	if config.GPSDO.Port == 0 {
		config.GPSDO.Port = 5123 // Default LBE-1420 dashboard port
	}

	// Set SSH proxy defaults if not specified
	if config.SSHProxy.Host == "" {
		config.SSHProxy.Host = "ubersdr-gotty" // Default Docker container name
	}
	if config.SSHProxy.Port == 0 {
		config.SSHProxy.Port = 9980 // Default GoTTY port
	}
	// SSHProxy.Enabled defaults to true. Uses *bool so "not set" (nil) is distinguished
	// from "explicitly set to false" (to disable the SSH terminal proxy).
	if config.SSHProxy.Enabled == nil {
		t := true
		config.SSHProxy.Enabled = &t
	}
	// Set default allowed IPs if not specified (allow all by default)
	if len(config.SSHProxy.AllowedIPs) == 0 {
		config.SSHProxy.AllowedIPs = []string{"0.0.0.0/0"} // Default: allow all IPv4
	}

	// Note: Decoder defaults are NOT set here because decoder.yaml is loaded separately
	// and should be the source of truth for all decoder configuration

	// Set UI defaults if not specified (only applies when ui.yaml is not loaded).
	// These built-in defaults are used when no ui.yaml exists at all.
	// When ui.yaml is loaded, its values replace these entirely.
	//
	// SignalMeterMode: localStorage key = signalMeterDisplayMode (dbfs/snr/dbfs-led/snr-led)
	// SMeterMode:      localStorage key = ubersdr_smeter_colour_mode
	// Palette:         localStorage key = spectrumColorScheme
	// Contrast:        localStorage key = spectrumAutoContrast (range 0-20, symmetric dB offset)
	if config.UI.SignalMeterMode.Default == "" {
		config.UI.SignalMeterMode.Default = "dbfs"
	}
	if len(config.UI.SignalMeterMode.Available) == 0 {
		config.UI.SignalMeterMode.Available = []UIOptionItem{
			{Value: "dbfs", Label: "dBFS Bar"},
			{Value: "snr", Label: "SNR Bar"},
			{Value: "dbfs-led", Label: "dBFS LED"},
			{Value: "snr-led", Label: "SNR LED"},
		}
	}
	if config.UI.SMeterMode.Default == "" {
		config.UI.SMeterMode.Default = "smeter-classic"
	}
	if len(config.UI.SMeterMode.Available) == 0 {
		config.UI.SMeterMode.Available = []UIOptionItem{
			{Value: "smeter-classic", Label: "S-Meter (Classic)"},
			{Value: "snr-classic", Label: "SNR Meter (Classic)"},
			{Value: "smeter-dynamic", Label: "S-Meter (Dynamic colour)"},
			{Value: "snr-dynamic", Label: "SNR Meter (Dynamic colour)"},
		}
	}
	if config.UI.Palette.Default == "" {
		config.UI.Palette.Default = "jet"
	}
	if len(config.UI.Palette.Available) == 0 {
		config.UI.Palette.Available = []UIOptionItem{
			{Value: "jet", Label: "Jet"},
			{Value: "turbo", Label: "Turbo"},
			{Value: "viridis", Label: "Viridis"},
			{Value: "plasma", Label: "Plasma"},
			{Value: "sonar-green", Label: "Sonar 1"},
			{Value: "sonar-orange", Label: "Sonar 2"},
			{Value: "night-vision", Label: "Night"},
		}
	} else {
		// Merge any built-in palettes that are missing from an existing ui.yaml.
		// This ensures new palettes added in code appear in the admin UI without
		// requiring the operator to manually edit their ui.yaml.
		builtinPalettes := []UIOptionItem{
			{Value: "sonar-green", Label: "Sonar 1"},
			{Value: "sonar-orange", Label: "Sonar 2"},
			{Value: "night-vision", Label: "Night"},
		}
		existing := make(map[string]bool, len(config.UI.Palette.Available))
		for _, p := range config.UI.Palette.Available {
			existing[p.Value] = true
		}
		for _, p := range builtinPalettes {
			if !existing[p.Value] {
				config.UI.Palette.Available = append(config.UI.Palette.Available, p)
			}
		}
	}
	// Contrast: auto-range symmetric dB offset, range 0-20 (matches UI slider in index.html).
	// Default is 10 (matches the HTML default value="10").
	// Only set defaults if the YAML had no contrast section (all zeros).
	if config.UI.Contrast.Max == 0 {
		config.UI.Contrast.Max = 20
	}
	if config.UI.Contrast.Default == 0 && config.UI.Contrast.Min == 0 && config.UI.Contrast.Max == 20 {
		config.UI.Contrast.Default = 10
	}
	// MinSpan: minimum dynamic range in dB, range 0-60 (matches UI slider in index.html).
	// Default is 30 dB (matches the HTML default value="30"). 0 = Auto / disabled.
	// Use Max == 0 as the sentinel for "this field was never written to ui.yaml at all"
	// (a saved ui.yaml always has max: 60). When Max is zero the whole section is absent,
	// so we apply the full built-in default including Default = 30.
	// When Max is already 60 the admin has saved at least once; we leave Default alone
	// even if it is 0 (meaning the admin deliberately chose "Auto").
	minSpanFresh := config.UI.MinSpan.Max == 0
	if minSpanFresh {
		config.UI.MinSpan.Max = 60
		config.UI.MinSpan.Default = 30
	}
	// VU meter style: bar or led (matches vuMeterStyle localStorage key)
	if len(config.UI.VUMeterStyle.Available) == 0 {
		config.UI.VUMeterStyle.Available = []UIOptionItem{
			{Value: "bar", Label: "Bar"},
			{Value: "led", Label: "LED"},
		}
	}
	if config.UI.VUMeterStyle.Default == "" {
		config.UI.VUMeterStyle.Default = "bar"
	}
	// Boolean settings: GPU scroll, smoothing, peak hold, line graph, smeter_charts_visible.
	// These use UIBoolSetting which only has a Default field.
	// The YAML zero value for bool is false. For settings whose built-in default is true
	// (peak_hold, smeter_charts_visible) we cannot distinguish "absent from YAML" from
	// "explicitly set to false in YAML" — both produce Default=false here.
	//
	// Resolution: the JS side (ui-config.js) uses getUIDefaultBool with fallback=true,
	// which applies when the server key is absent. However, since we always include these
	// keys in the GET response, the fallback never fires. Instead we rely on the admin UI
	// always writing an explicit value on save, so after first save the YAML is correct.
	//
	// For fresh installs (no ui.yaml), peak_hold is handled by SpectrumDisplay reading
	// spectrumHoldEnabled !== 'false' (treats absence as true). smeter_charts_visible is
	// handled the same way in initSMeterChartsToggle (absence of localStorage key = visible).
	// The GET response will send false for both on a fresh install, but since
	// applyServerUIDefaults only writes to localStorage when the key is absent, and the
	// toggle reads '1' = hidden (anything else = visible), sending false is harmless —
	// it writes '0' to localStorage which the toggle reads as visible. Correct behaviour.

	// Uppercase decoder callsigns
	config.Decoder.ReceiverCallsign = strings.ToUpper(config.Decoder.ReceiverCallsign)
	if config.Decoder.WSPRNetCallsign != "" {
		config.Decoder.WSPRNetCallsign = strings.ToUpper(config.Decoder.WSPRNetCallsign)
	}

	// Parse decoder band modes
	for i := range config.Decoder.Bands {
		band := &config.Decoder.Bands[i]
		if mode, err := ModeFromString(band.Mode.String()); err == nil {
			band.Mode = mode
		}
	}

	return config, nil
}

// GetSampleRateForMode returns the hardcoded sample rate for a given mode.
// These values must match the samprate settings in ka9q-radio's presets.conf.
// The ModeSampleRates field in the config is parsed (so old configs don't error)
// but is intentionally ignored here to prevent stale config values from causing
// sample-rate mismatches (e.g. half-speed audio when presets.conf is updated).
func (c *AudioConfig) GetSampleRateForMode(mode string) int {
	switch mode {
	case "usb", "lsb", "cwu", "cwl":
		return 12000
	case "am", "sam", "fm", "nfm":
		return 24000
	case "iq":
		// presets.conf has [iq] samprate = 12k. This said 10000 until
		// 2026-08-25, which is exactly the drift the comment above warns
		// about: nothing sends OUTPUT_SAMPRATE to radiod, so the preset is the
		// real rate and this constant only labels it. The wrong label reached
		// the WebSDR Opus encoder and the session info, playing IQ 20% slow.
		return 12000
	case "iq48":
		return 48000
	case "iq96":
		return 96000
	case "iq192":
		return 192000
	case "iq384":
		return 384000
	default:
		return 12000 // safe default for any unknown mode
	}
}

// Validate checks if the configuration is valid
func (c *Config) Validate() error {
	if c.Radiod.StatusGroup == "" {
		return fmt.Errorf("radiod.status_group is required")
	}
	if c.Radiod.DataGroup == "" {
		return fmt.Errorf("radiod.data_group is required")
	}
	if c.Server.Listen == "" {
		return fmt.Errorf("server.listen is required")
	}
	if c.Server.MaxSessions < 1 {
		return fmt.Errorf("server.max_sessions must be at least 1")
	}
	if c.Audio.BufferSize < 256 {
		return fmt.Errorf("audio.buffer_size must be at least 256")
	}
	if c.Audio.DefaultSampleRate < 8000 {
		return fmt.Errorf("audio.default_sample_rate must be at least 8000")
	}
	return nil
}

// parseTimeoutBypassIPs parses the timeout_bypass_ips list into CIDR networks
func (sc *ServerConfig) parseTimeoutBypassIPs() error {
	sc.timeoutBypassNets = make([]*net.IPNet, 0, len(sc.TimeoutBypassIPs))

	for _, ipStr := range sc.TimeoutBypassIPs {
		// Check if it's a CIDR notation
		if _, ipNet, err := net.ParseCIDR(ipStr); err == nil {
			sc.timeoutBypassNets = append(sc.timeoutBypassNets, ipNet)
		} else {
			// Try parsing as a single IP address
			ip := net.ParseIP(ipStr)
			if ip == nil {
				return fmt.Errorf("invalid IP or CIDR: %s", ipStr)
			}
			// Convert single IP to CIDR (/32 for IPv4, /128 for IPv6)
			var ipNet *net.IPNet
			if ip.To4() != nil {
				_, ipNet, _ = net.ParseCIDR(ipStr + "/32")
			} else {
				_, ipNet, _ = net.ParseCIDR(ipStr + "/128")
			}
			sc.timeoutBypassNets = append(sc.timeoutBypassNets, ipNet)
		}
	}

	return nil
}

// maxAudioVFOs is the most audio channels one listener can hold at once, and
// what a bypassed listener always gets.  Every extra VFO is another radiod
// channel and another audio encoder, so the ceiling is a hard one rather than
// something an operator can raise by mistake.
const maxAudioVFOs = 4

// defaultAudioVFOs is what an unconfigured server offers: the listener's own
// channel plus one more, enough to watch a second frequency without letting a
// single visitor take a quarter of the channel budget.
const defaultAudioVFOs = 2

// clampAudioVFOs maps server.audio_vfos as written onto the value served.
// 0 means "not specified" and takes the default; anything outside 1..4 is
// clamped rather than refused, because a typo in this one field should not keep
// the receiver from starting.
func clampAudioVFOs(n int) int {
	switch {
	case n == 0:
		return defaultAudioVFOs
	case n < 1:
		return 1
	case n > maxAudioVFOs:
		return maxAudioVFOs
	}
	return n
}

// normalizeAudioVFOs is clampAudioVFOs for LoadConfig, which says so when it
// has had to change a value the operator actually wrote.
func normalizeAudioVFOs(n int) int {
	c := clampAudioVFOs(n)
	if n != 0 && c != n {
		log.Printf("Warning: server.audio_vfos %d is outside 1..%d, using %d", n, maxAudioVFOs, c)
	}
	return c
}

// AudioVFOLimit is how many audio channels this listener may hold at once:
// index 0 is their ordinary audio session and 1..N-1 are secondaries (see
// session_secondary_audio.go).  Bypassed listeners always get the maximum.
//
// Clamped again here so a config built without LoadConfig (tests, mostly)
// means the same thing it would have from a file.
func (sc *ServerConfig) AudioVFOLimit(clientIP, password string) int {
	if sc.IsIPTimeoutBypassed(clientIP, password) {
		return maxAudioVFOs
	}
	return clampAudioVFOs(sc.AudioVFOs)
}

// IsIPTimeoutBypassed checks if an IP address is in the timeout bypass list
// or if the provided password matches the bypass password
func (sc *ServerConfig) IsIPTimeoutBypassed(ipStr string, password ...string) bool {
	// Check password-based bypass first (if password provided and configured)
	if len(password) > 0 && password[0] != "" && sc.BypassPassword != "" {
		if sameSecret(password[0], sc.BypassPassword) {
			return true
		}
	}

	// Check IP-based bypass
	if len(sc.timeoutBypassNets) == 0 {
		return false
	}

	ip := net.ParseIP(ipStr)
	if ip == nil {
		return false
	}

	for _, ipNet := range sc.timeoutBypassNets {
		if ipNet.Contains(ip) {
			return true
		}
	}

	return false
}

// parseTrustedProxyIPs parses the trusted_proxy_ips list into CIDR networks.
// If the user also lists the same (or an overlapping) CIDR, duplicate/overlapping
// entries are harmless because IsTrustedProxy returns on the first match.
func (sc *ServerConfig) parseTrustedProxyIPs() error {
	sc.trustedProxyNets = make([]*net.IPNet, 0, len(sc.TrustedProxyIPs))

	for _, ipStr := range sc.TrustedProxyIPs {
		// Check if it's a CIDR notation
		if _, ipNet, err := net.ParseCIDR(ipStr); err == nil {
			sc.trustedProxyNets = append(sc.trustedProxyNets, ipNet)
		} else {
			// Try parsing as a single IP address
			ip := net.ParseIP(ipStr)
			if ip == nil {
				return fmt.Errorf("invalid IP or CIDR: %s", ipStr)
			}
			// Convert single IP to CIDR (/32 for IPv4, /128 for IPv6)
			var ipNet *net.IPNet
			if ip.To4() != nil {
				_, ipNet, _ = net.ParseCIDR(ipStr + "/32")
			} else {
				_, ipNet, _ = net.ParseCIDR(ipStr + "/128")
			}
			sc.trustedProxyNets = append(sc.trustedProxyNets, ipNet)
		}
	}

	return nil
}

// IsTrustedProxy checks if an IP address is in the trusted proxy list.
// It checks both the statically configured trusted_proxy_ips CIDRs and the
// dynamically resolved trusted_containers IPs.
func (sc *ServerConfig) IsTrustedProxy(ipStr string) bool {
	ip := net.ParseIP(ipStr)
	if ip == nil {
		return false
	}

	// Check static CIDR list
	for _, ipNet := range sc.trustedProxyNets {
		if ipNet.Contains(ip) {
			return true
		}
	}

	// Check dynamically resolved container IPs
	sc.containerProxyMu.RLock()
	defer sc.containerProxyMu.RUnlock()
	normalised := ip.String()
	for _, cip := range sc.containerProxyIPs {
		if cip == normalised {
			return true
		}
	}

	return false
}

// builtInProxyContainers are always trusted as proxies, whatever
// server.trusted_containers says.
var builtInProxyContainers = []string{"tunnel-support-client", "tunnel-client", "caddy"}

// IsProxyContainerName reports whether a container name is trusted as a proxy
// (built-in or listed in server.trusted_containers). Traffic from a proxy
// container carries the proxy's IP, not the end user's, so features that
// identify callers by container IP must never trust these names — doing so
// would extend the privilege to every request the proxy forwards.
func (sc *ServerConfig) IsProxyContainerName(name string) bool {
	for _, n := range builtInProxyContainers {
		if n == name {
			return true
		}
	}
	for _, n := range sc.TrustedContainers {
		if n == name {
			return true
		}
	}
	return false
}

// IsContainerIP checks if an IP address belongs to a specific named trusted container.
// Uses the containerNameByIP map populated by the DNS refresh loop.
func (sc *ServerConfig) IsContainerIP(ipStr, containerName string) bool {
	ip := net.ParseIP(ipStr)
	if ip == nil {
		return false
	}
	sc.containerProxyMu.RLock()
	defer sc.containerProxyMu.RUnlock()
	return sc.containerNameByIP[ip.String()] == containerName
}

// containerDNSLookupTimeout bounds each individual container-name DNS lookup
// in resolveContainerIPs. Lookups run concurrently and are capped so that a
// container which isn't running (or a slow/unreachable upstream resolver for
// a name absent from the Docker network) can't stall the whole batch.
const containerDNSLookupTimeout = 2 * time.Second

// resolveContainerIPs performs a DNS lookup for each name in TrustedContainers,
// updates containerProxyIPs under the write lock, and logs whenever the resolved
// set changes (including the initial resolution from empty).
// The containers "tunnel-support-client", "tunnel-client", and "caddy" are always
// trusted regardless of what is in TrustedContainers; any user-configured names
// are merged in (duplicates are deduplicated).
// An answer is only trusted once Docker confirms the address belongs to that
// container (see container_trust.go); answers it does not confirm are warned
// about once per change.
// Resolution failures are not logged: a container that is not running (or a
// Docker embedded-DNS hiccup) is an expected, self-healing condition that the
// 5-second refresh retries anyway. Lookups run concurrently, each bounded by
// containerDNSLookupTimeout, so one absent/slow name can never delay detection
// of the others.
func (sc *ServerConfig) resolveContainerIPs() {
	// Always-trusted built-in container names.
	// Copied so the append below can never write into the package-level slice.
	builtIn := append([]string(nil), builtInProxyContainers...)

	// Merge built-ins with user-configured names, deduplicating.
	seen := make(map[string]bool, len(builtIn)+len(sc.TrustedContainers))
	names := make([]string, 0, len(builtIn)+len(sc.TrustedContainers))
	for _, n := range append(builtIn, sc.TrustedContainers...) {
		if !seen[n] {
			seen[n] = true
			names = append(names, n)
		}
	}

	// Merge in lookup-only container names (from lookup_services.trusted_containers).
	// These are resolved so their IPs appear in the name→IP map (used by
	// IsContainerIP), but they are NOT added to the trusted-proxy IP set, so
	// they never gain X-Real-IP spoofing privileges.  A name that already
	// appears above (proxy-trusted) is left as-is (full trust); it is only
	// treated as lookup-only when it appears exclusively in this list.
	lookupOnlySet := make(map[string]bool, len(sc.lookupResolveNames))
	for _, n := range sc.lookupResolveNames {
		if n == "" {
			continue
		}
		if !seen[n] {
			seen[n] = true
			names = append(names, n)
			lookupOnlySet[n] = true
		}
	}

	// Merge in DX inject-only container names (from dxcluster.inject_trusted_hosts).
	// Same semantics as lookup-only: resolved for IsContainerIP matching but NOT
	// added to the trusted-proxy IP set, so they cannot spoof X-Real-IP headers.
	for _, n := range sc.injectResolveNames {
		if n == "" {
			continue
		}
		if !seen[n] {
			seen[n] = true
			names = append(names, n)
			lookupOnlySet[n] = true // reuse lookupOnlySet — same "not a proxy" semantics
		}
	}

	// Merge in widget-admin container names (from admin.widget_trusted_hosts).
	// Same semantics again: resolved for IsContainerIP matching so they can call
	// /admin/widgets/* without a password, but NOT trusted as proxies.
	for _, n := range sc.widgetResolveNames {
		if n == "" {
			continue
		}
		if !seen[n] {
			seen[n] = true
			names = append(names, n)
			lookupOnlySet[n] = true
		}
	}

	// Merge in whisper container names (from whisper.trusted_containers).
	// Same semantics again: resolved for IsContainerIP matching so their whisper
	// attaches can set recognition parameters and bypass max_users, but NOT
	// trusted as proxies.
	for _, n := range sc.whisperResolveNames {
		if n == "" {
			continue
		}
		if !seen[n] {
			seen[n] = true
			names = append(names, n)
			lookupOnlySet[n] = true
		}
	}

	// Merge in addon container names (from the live addons.yaml, via the
	// resolver callback). Unlike the lists above this one is re-read on every
	// pass, so addons installed or removed at runtime start or stop being
	// recognised within one refresh interval.
	// Same semantics again: resolved for IsContainerIP matching, never trusted
	// as a proxy.
	for _, n := range sc.addonContainerNames() {
		if n == "" {
			continue
		}
		if !seen[n] {
			seen[n] = true
			names = append(names, n)
			lookupOnlySet[n] = true
		}
	}

	// Snapshot the current name→IP mapping so we can fall back on failure.
	sc.containerProxyMu.RLock()
	prevNameByIP := sc.containerNameByIP
	sc.containerProxyMu.RUnlock()

	// Build reverse: previous name → []IP for fallback lookups.
	prevIPsByName := make(map[string][]string, len(prevNameByIP))
	for ip, n := range prevNameByIP {
		prevIPsByName[n] = append(prevIPsByName[n], ip)
	}

	// Resolve each name; collect per-name results for logging.
	type result struct {
		name       string
		ips        []string
		err        error
		fallback   bool // true if using cached IPs from a previous successful resolve
		lookupOnly bool // true if resolved for lookups only (NOT added to the trusted-proxy IP set)
	}

	// Look up every name concurrently, each bounded by its own short timeout.
	// A container that isn't running (or a slow/unreachable upstream resolver
	// for names that aren't found on the Docker network) must never stall
	// resolution of the OTHER names — this used to be a sequential loop with
	// no per-lookup timeout, so one slow name could delay trusted-container
	// detection (and therefore e.g. widget-admin auth) for minutes.
	//
	// Every answer must also be confirmed by Docker before it is trusted (see
	// container_trust.go): a name with no running container is otherwise
	// answered by the host's DNS, and a wildcard record there would hand the
	// container's trust to whatever address it points at.
	env := loadContainerNetEnv()
	rawResults := make([]result, len(names))
	rejected := make([][]string, len(names))
	var wg sync.WaitGroup
	for i, name := range names {
		wg.Add(1)
		go func(i int, name string) {
			defer wg.Done()
			lookupOnly := lookupOnlySet[name]
			// A literal IP entry (inject_trusted_hosts and widget_trusted_hosts
			// are documented as accepting IPs) is explicit configuration, not a
			// DNS answer, and is kept as configured.
			if net.ParseIP(name) != nil {
				rawResults[i] = result{name: name, ips: []string{name}, lookupOnly: lookupOnly}
				return
			}
			if env.err != nil {
				rawResults[i] = result{name: name, err: env.err, lookupOnly: lookupOnly}
				return
			}
			ctx, cancel := context.WithTimeout(context.Background(), containerDNSLookupTimeout)
			defer cancel()
			ips, err := lookupHost(ctx, name)
			if err == nil {
				ips, rejected[i] = env.confirm(ctx, name, ips)
				if len(ips) == 0 {
					err = errContainerNotConfirmed
				}
			}
			if err != nil {
				// Not logged — a container that isn't running is an expected
				// state. Keep previously resolved IPs only while Docker still
				// says they belong to this container: once it stops, its address
				// can be handed to a different one.
				if prev := prevIPsByName[name]; len(prev) > 0 {
					confirmCtx, confirmCancel := context.WithTimeout(context.Background(), containerDNSLookupTimeout)
					defer confirmCancel()
					if kept, _ := env.confirm(confirmCtx, name, prev); len(kept) > 0 {
						rawResults[i] = result{name: name, ips: kept, fallback: true, lookupOnly: lookupOnly}
						return
					}
				}
			}
			rawResults[i] = result{name: name, ips: ips, err: err, lookupOnly: lookupOnly}
		}(i, name)
	}
	wg.Wait()

	// Rejected answers are logged, unlike plain lookup failures, because they
	// point at a DNS misconfiguration rather than a stopped container. Keyed
	// by name so a warning is only repeated when the rejected set changes,
	// not on every refresh.
	rejectedByName := make(map[string]string)
	for i, name := range names {
		if len(rejected[i]) > 0 {
			rejectedByName[name] = strings.Join(rejected[i], ", ")
		}
	}
	envErr := ""
	if env.err != nil {
		envErr = env.err.Error()
	}

	results := make([]result, 0, len(names))
	var resolved []string
	for _, r := range rawResults {
		results = append(results, r)
		if r.err != nil {
			continue
		}
		// Lookup-only names are resolved into the name→IP map (below) but are
		// deliberately excluded from the trusted-proxy IP set (resolved).
		if !r.lookupOnly {
			resolved = append(resolved, r.ips...)
		}
	}

	// Build reverse map: IP -> container name
	nameByIP := make(map[string]string, len(resolved))
	for _, r := range results {
		if r.err == nil {
			for _, ip := range r.ips {
				nameByIP[ip] = r.name
			}
		}
	}

	// Detect whether the resolution has changed (initial call goes from nil →
	// resolved, always logs).  We consider a change in EITHER the trusted-proxy
	// IP set OR the name→IP map (which also covers lookup-only containers).
	sc.containerProxyMu.Lock()
	changed := !stringSlicesEqual(sc.containerProxyIPs, resolved) ||
		!stringMapsEqual(sc.containerNameByIP, nameByIP)
	sc.containerProxyIPs = resolved
	sc.containerNameByIP = nameByIP
	var newlyRejected []string
	for name, ips := range rejectedByName {
		if sc.containerRejected[name] != ips {
			newlyRejected = append(newlyRejected, name)
		}
	}
	sort.Strings(newlyRejected)
	sc.containerRejected = rejectedByName
	envErrChanged := envErr != sc.containerEnvErr
	sc.containerEnvErr = envErr
	sc.containerProxyMu.Unlock()

	if envErrChanged && env.err != nil {
		log.Printf("Trusted container names are not being resolved (%v); only literal IPs in the trusted-host lists apply. Proxies outside Docker belong in server.trusted_proxy_ips", env.err)
	}
	for _, name := range newlyRejected {
		log.Printf("Warning: trusted container '%s' resolved to %s; not trusting it (a DNS search-domain wildcard?)", name, rejectedByName[name])
	}

	if changed {
		for _, r := range results {
			if r.err == nil && !r.fallback {
				if r.lookupOnly {
					log.Printf("trusted container '%s' resolved to %v (feature-scoped; not trusted as a proxy)", r.name, r.ips)
				} else {
					log.Printf("trusted_containers: '%s' resolved to %v", r.name, r.ips)
				}
			}
		}
	}
}

// stringMapsEqual returns true if a and b contain exactly the same key→value pairs.
func stringMapsEqual(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if bv, ok := b[k]; !ok || bv != v {
			return false
		}
	}
	return true
}

// GetContainerName returns the trusted container name for the given IP address,
// or an empty string if the IP is not a known container.
func (sc *ServerConfig) GetContainerName(ip string) string {
	sc.containerProxyMu.RLock()
	defer sc.containerProxyMu.RUnlock()
	return sc.containerNameByIP[ip]
}

// stringSlicesEqual returns true if a and b contain the same elements in the same order.
func stringSlicesEqual(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// StartContainerDNSRefresh starts a background goroutine that re-resolves
// trusted_containers every 5 seconds. It exits when ctx is cancelled.
func (sc *ServerConfig) StartContainerDNSRefresh(ctx context.Context) {
	go func() {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				sc.resolveContainerIPs()
			}
		}
	}()
}

// parseAllowedHosts parses the allowed_hosts list into CIDR networks
func (pc *PrometheusConfig) parseAllowedHosts() error {
	pc.allowedNets = make([]*net.IPNet, 0, len(pc.AllowedHosts))

	for _, ipStr := range pc.AllowedHosts {
		// Check if it's a CIDR notation
		if _, ipNet, err := net.ParseCIDR(ipStr); err == nil {
			pc.allowedNets = append(pc.allowedNets, ipNet)
		} else {
			// Try parsing as a single IP address
			ip := net.ParseIP(ipStr)
			if ip == nil {
				return fmt.Errorf("invalid IP or CIDR: %s", ipStr)
			}
			// Convert single IP to CIDR (/32 for IPv4, /128 for IPv6)
			var ipNet *net.IPNet
			if ip.To4() != nil {
				_, ipNet, _ = net.ParseCIDR(ipStr + "/32")
			} else {
				_, ipNet, _ = net.ParseCIDR(ipStr + "/128")
			}
			pc.allowedNets = append(pc.allowedNets, ipNet)
		}
	}

	return nil
}

// IsIPAllowed checks if an IP address is in the allowed hosts list
func (pc *PrometheusConfig) IsIPAllowed(ipStr string) bool {
	if len(pc.allowedNets) == 0 {
		return false
	}

	ip := net.ParseIP(ipStr)
	if ip == nil {
		return false
	}

	for _, ipNet := range pc.allowedNets {
		if ipNet.Contains(ip) {
			return true
		}
	}

	return false
}

// parseAllowedIPs parses the allowed_ips list into CIDR networks
func (spc *SSHProxyConfig) parseAllowedIPs() error {
	spc.allowedNets = make([]*net.IPNet, 0, len(spc.AllowedIPs))

	for _, ipStr := range spc.AllowedIPs {
		// Check if it's a CIDR notation
		if _, ipNet, err := net.ParseCIDR(ipStr); err == nil {
			spc.allowedNets = append(spc.allowedNets, ipNet)
		} else {
			// Try parsing as a single IP address
			ip := net.ParseIP(ipStr)
			if ip == nil {
				return fmt.Errorf("invalid IP or CIDR: %s", ipStr)
			}
			// Convert single IP to CIDR (/32 for IPv4, /128 for IPv6)
			var ipNet *net.IPNet
			if ip.To4() != nil {
				_, ipNet, _ = net.ParseCIDR(ipStr + "/32")
			} else {
				_, ipNet, _ = net.ParseCIDR(ipStr + "/128")
			}
			spc.allowedNets = append(spc.allowedNets, ipNet)
		}
	}

	return nil
}

// IsIPAllowed checks if an IP address is in the allowed IPs list
// Falls back to admin allowed_ips if ssh_proxy allowed_ips is empty or set to 0.0.0.0/0
func (spc *SSHProxyConfig) IsIPAllowed(ipStr string) bool {
	// Check if SSH proxy allowed_ips is effectively "allow all" (0.0.0.0/0)
	// In this case, fall back to admin allowed_ips
	isAllowAll := false
	if len(spc.allowedNets) == 1 {
		// Check if the single network is 0.0.0.0/0 (allow all IPv4)
		ones, bits := spc.allowedNets[0].Mask.Size()
		if ones == 0 && bits == 32 {
			isAllowAll = true
		}
	}

	// If SSH proxy is set to allow all or has no allowed IPs, fall back to admin config
	if (len(spc.allowedNets) == 0 || isAllowAll) && spc.adminConfig != nil {
		return spc.adminConfig.IsIPAllowed(ipStr)
	}

	// If no allowed IPs configured and no admin fallback, deny all access
	if len(spc.allowedNets) == 0 {
		return false
	}

	ip := net.ParseIP(ipStr)
	if ip == nil {
		return false
	}

	for _, ipNet := range spc.allowedNets {
		if ipNet.Contains(ip) {
			return true
		}
	}

	return false
}

// hardcodedAdminAllowedIPs are always permitted regardless of the configured allowed_ips list.
// These are internal infrastructure addresses that must never be locked out.
// 172.20.0.1 is the Docker host gateway used by internal infrastructure containers.
// normalizeTimezoneName trims an admin.timezone value and checks it names a
// zone in the tz database. Empty means UTC.
func normalizeTimezoneName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "UTC", nil
	}
	if _, err := time.LoadLocation(name); err != nil {
		return "", fmt.Errorf("admin.timezone %q is not a valid IANA timezone name (e.g. \"Europe/London\")", name)
	}
	return name, nil
}

// TimezoneLocation returns the *time.Location for the configured IANA timezone.
// Falls back to UTC if the name is invalid (should not happen after LoadConfig validation).
func (ac *AdminConfig) TimezoneLocation() *time.Location {
	loc, err := time.LoadLocation(ac.Timezone)
	if err != nil {
		return time.UTC
	}
	return loc
}

// TimezoneOffsetMinutes returns the current UTC offset in minutes for the configured
// timezone, correctly adjusted for daylight saving time at the current moment.
func (ac *AdminConfig) TimezoneOffsetMinutes() int {
	_, offsetSecs := time.Now().In(ac.TimezoneLocation()).Zone()
	return offsetSecs / 60
}

var hardcodedAdminAllowedIPs = []string{
	"172.20.0.1",
}

// parseAllowedIPs parses the admin allowed_ips list into CIDR networks.
// Hardcoded IPs are merged in so they go through the same net.IPNet pipeline
// and benefit from proper IPv4-mapped IPv6 normalisation via net.IPNet.Contains.
func (ac *AdminConfig) parseAllowedIPs() error {
	// Merge hardcoded IPs with user-configured IPs. Hardcoded entries come first
	// so they are always present in allowedNets, but we deliberately do NOT add
	// them to ac.AllowedIPs so that the "empty = allow all" check in IsIPAllowed
	// still reflects only what the operator has configured.
	allIPs := append(hardcodedAdminAllowedIPs, ac.AllowedIPs...)
	ac.allowedNets = make([]*net.IPNet, 0, len(allIPs))

	for _, ipStr := range allIPs {
		// Check if it's a CIDR notation
		if _, ipNet, err := net.ParseCIDR(ipStr); err == nil {
			ac.allowedNets = append(ac.allowedNets, ipNet)
		} else {
			// Try parsing as a single IP address
			ip := net.ParseIP(ipStr)
			if ip == nil {
				return fmt.Errorf("invalid IP or CIDR: %s", ipStr)
			}
			// Convert single IP to CIDR (/32 for IPv4, /128 for IPv6)
			var ipNet *net.IPNet
			if ip.To4() != nil {
				_, ipNet, _ = net.ParseCIDR(ipStr + "/32")
			} else {
				_, ipNet, _ = net.ParseCIDR(ipStr + "/128")
			}
			ac.allowedNets = append(ac.allowedNets, ipNet)
		}
	}

	return nil
}

// IsIPAllowed checks if an IP address is in the admin allowed IPs list.
// Returns true if:
//   - ac.AllowedIPs is empty (no restriction configured → allow all), or
//   - the IP matches a hardcoded always-allowed address (e.g. Docker host gateway), or
//   - the IP is contained in one of the configured/hardcoded CIDR networks.
func (ac *AdminConfig) IsIPAllowed(ipStr string) bool {
	// If the operator has not configured any allowed IPs, allow all access.
	// We check ac.AllowedIPs (the raw config slice) rather than ac.allowedNets
	// because allowedNets always contains the hardcoded entries and would never
	// be empty even when the operator has configured nothing.
	if len(ac.AllowedIPs) == 0 {
		return true
	}

	ip := net.ParseIP(ipStr)
	if ip == nil {
		return false
	}

	for _, ipNet := range ac.allowedNets {
		if ipNet.Contains(ip) {
			return true
		}
	}

	return false
}

// ConstructPublicURL builds a public URL from instance connection info
// If effectiveHost is provided (non-empty), it will be used instead of the configured host
func (irc *InstanceReportingConfig) ConstructPublicURL(effectiveHost ...string) string {
	host := irc.Instance.Host

	// Use effectiveHost if provided (for use_myip feature)
	if len(effectiveHost) > 0 && effectiveHost[0] != "" {
		host = effectiveHost[0]
	}

	port := irc.Instance.Port
	tls := irc.Instance.TLS

	// If host is empty or port is 0, return default placeholder
	if host == "" || port == 0 {
		return "https://example.com"
	}

	// Determine protocol and default port
	protocol := "http"
	defaultPort := 80
	if tls {
		protocol = "https"
		defaultPort = 443
	}

	// An IPv6 literal must be bracketed to form a valid URL
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		host = "[" + host + "]"
	}

	// Build URL - omit port if it's the default for the protocol
	if port == defaultPort {
		return fmt.Sprintf("%s://%s/", protocol, host)
	}
	return fmt.Sprintf("%s://%s:%d/", protocol, host, port)
}

// resolveTunnelServerIPs resolves the tunnel server hostname to IP addresses
func (irc *InstanceReportingConfig) resolveTunnelServerIPs() error {
	if irc.TunnelServerHost == "" {
		return nil
	}

	fmt.Printf("Resolving tunnel server hostname: %s\n", irc.TunnelServerHost)

	// Resolve hostname to IPs
	ips, err := net.LookupHost(irc.TunnelServerHost)
	if err != nil {
		return fmt.Errorf("failed to resolve tunnel server hostname %s: %w", irc.TunnelServerHost, err)
	}

	if len(ips) == 0 {
		return fmt.Errorf("no IPs found for tunnel server hostname %s", irc.TunnelServerHost)
	}

	irc.tunnelServerIPs = ips
	fmt.Printf("Tunnel server resolved to %d IP(s): %v\n", len(ips), ips)
	fmt.Printf("X-Real-IP header will be trusted from these IPs\n")
	return nil
}

// IsTunnelServer checks if an IP address belongs to the configured tunnel server
func (irc *InstanceReportingConfig) IsTunnelServer(ipStr string) bool {
	if len(irc.tunnelServerIPs) == 0 {
		return false
	}

	// Parse the IP to normalize it
	ip := net.ParseIP(ipStr)
	if ip == nil {
		return false
	}

	// Check against all resolved IPs
	for _, tunnelIP := range irc.tunnelServerIPs {
		resolvedIP := net.ParseIP(tunnelIP)
		if resolvedIP != nil && resolvedIP.Equal(ip) {
			return true
		}
	}

	return false
}

// resolveInstanceReporterIPs resolves the instance reporter hostname to IP addresses
func (irc *InstanceReportingConfig) resolveInstanceReporterIPs() error {
	if irc.Hostname == "" {
		return nil
	}

	fmt.Printf("Resolving instance reporter hostname: %s\n", irc.Hostname)

	// Resolve hostname to IPs
	ips, err := net.LookupHost(irc.Hostname)
	if err != nil {
		return fmt.Errorf("failed to resolve instance reporter hostname %s: %w", irc.Hostname, err)
	}

	if len(ips) == 0 {
		return fmt.Errorf("no IPs found for instance reporter hostname %s", irc.Hostname)
	}

	irc.instanceReporterIPs = ips
	fmt.Printf("Instance reporter resolved to %d IP(s): %v\n", len(ips), ips)
	fmt.Printf("These IPs will have automatic access to IQ48 mode\n")
	return nil
}

// IsInstanceReporter checks if an IP address belongs to the configured instance reporter
func (irc *InstanceReportingConfig) IsInstanceReporter(ipStr string) bool {
	if len(irc.instanceReporterIPs) == 0 {
		return false
	}

	// Parse the IP to normalize it
	ip := net.ParseIP(ipStr)
	if ip == nil {
		return false
	}

	// Check against all resolved IPs
	for _, reporterIP := range irc.instanceReporterIPs {
		resolvedIP := net.ParseIP(reporterIP)
		if resolvedIP != nil && resolvedIP.Equal(ip) {
			return true
		}
	}

	return false
}

// validateFrequencyGainRanges validates and cleans up frequency gain ranges
// Removes invalid ranges and logs warnings for user errors
func (sc *SpectrumConfig) validateFrequencyGainRanges(maxFreq uint64) {
	if len(sc.GainDBFrequencyRanges) == 0 {
		return
	}

	validRanges := make(map[string]FrequencyGainRange)
	zeroGainCount := 0

	for name, r := range sc.GainDBFrequencyRanges {
		// Check if end frequency is less than or equal to start frequency
		if r.EndFreq <= r.StartFreq {
			fmt.Printf("Warning: Ignoring invalid frequency gain range '%s': end_freq (%d Hz) must be greater than start_freq (%d Hz)\n",
				name, r.EndFreq, r.StartFreq)
			continue
		}

		// Check the range is inside what this receiver covers
		if maxFreq > 0 && uint64(r.StartFreq) > maxFreq {
			fmt.Printf("Warning: Ignoring frequency gain range '%s': start_freq (%d Hz) exceeds the receiver maximum (%.3f MHz)\n",
				name, r.StartFreq, float64(maxFreq)/1e6)
			continue
		}

		// Validate and clamp gain_db to -100 to +100 dB range
		if r.GainDB > 100 {
			fmt.Printf("Warning: Frequency gain range '%s' gain_db (%.1f) exceeds maximum (+100 dB), clamping to +100 dB\n",
				name, r.GainDB)
			r.GainDB = 100
		}
		if r.GainDB < -100 {
			fmt.Printf("Warning: Frequency gain range '%s' gain_db (%.1f) is below minimum (-100 dB), clamping to -100 dB\n",
				name, r.GainDB)
			r.GainDB = -100
		}

		// Validate transition_hz
		if r.TransitionHz > 0 {
			bandwidth := r.EndFreq - r.StartFreq
			// Warn if transition is larger than the band itself
			if r.TransitionHz > bandwidth {
				fmt.Printf("Warning: Frequency gain range '%s' transition_hz (%d Hz) is larger than the band width (%d Hz)\n",
					name, r.TransitionHz, bandwidth)
				fmt.Printf("         This may cause unexpected behavior. Consider reducing transition_hz.\n")
			}
			// Warn if transition is excessively large (> 10 MHz)
			const maxTransition = 10000000 // 10 MHz
			if r.TransitionHz > maxTransition {
				fmt.Printf("Warning: Frequency gain range '%s' transition_hz (%d Hz) exceeds recommended maximum (10 MHz), clamping to 10 MHz\n",
					name, r.TransitionHz)
				r.TransitionHz = maxTransition
			}
		}

		// Optimization: Skip ranges with exactly 0 dB gain (no effect)
		if r.GainDB == 0.0 {
			zeroGainCount++
			continue
		}

		// Range is valid and has non-zero gain, keep it
		validRanges[name] = r
	}

	// Replace with validated ranges (only non-zero gains)
	sc.GainDBFrequencyRanges = validRanges

	if len(validRanges) > 0 {
		fmt.Printf("Loaded %d frequency-dependent gain range(s) with non-zero gains:\n", len(validRanges))
		// List each active range with details
		for name, r := range validRanges {
			fmt.Printf("  - %s: %.1f MHz - %.1f MHz (gain: %+.1f dB, transition: %.1f kHz)\n",
				name,
				float64(r.StartFreq)/1e6,
				float64(r.EndFreq)/1e6,
				r.GainDB,
				float64(r.TransitionHz)/1e3)
		}
		if zeroGainCount > 0 {
			fmt.Printf("Skipped %d frequency range(s) with 0 dB gain (no effect)\n", zeroGainCount)
		}
	} else if zeroGainCount > 0 {
		fmt.Printf("All %d frequency-dependent gain ranges have 0 dB gain - bypassing per-user processing for performance\n", zeroGainCount)
	}
}

// Set lookup services defaults if not specified
// Provider defaults to "qrz" when lookup_services is enabled but provider is empty.

// lookupServicesDefaults applies defaults for the lookup_services section.
func (lsc *LookupServicesConfig) applyDefaults() {
	if lsc.Provider == "" {
		lsc.Provider = "qrz"
	}
	if lsc.RateLimitPerMinute == 0 {
		lsc.RateLimitPerMinute = 10 // Default 10 lookups per minute per UUID
	}
	if lsc.CacheMaxSize == 0 {
		lsc.CacheMaxSize = 1000 // Default 1000 cached callsigns
	}
	if lsc.ImageCacheMaxSize == 0 {
		lsc.ImageCacheMaxSize = 100 // Default 100 cached profile images
	}
	// Default trusted container is the dxcluster addon. A nil slice means the
	// key was absent from YAML → apply the default; an explicit empty list
	// (trusted_containers: []) disables the feature and is left untouched.
	if lsc.TrustedContainers == nil {
		lsc.TrustedContainers = []string{"dxcluster"}
	}
	if lsc.TrustedContainerRateLimit == 0 {
		lsc.TrustedContainerRateLimit = 60 // Default 60 lookups per minute per container
	}
}

// TrustAllAddonsEnabled reports whether every enabled addon may call
// /api/lookup without a session UUID. Defaults to true when unset.
func (lsc *LookupServicesConfig) TrustAllAddonsEnabled() bool {
	return lsc.TrustAllAddons == nil || *lsc.TrustAllAddons
}

// GetWhisperConfig returns the Whisper configuration
func (c *Config) GetWhisperConfig() WhisperConfig {
	return c.Whisper
}

// IsWhisperEnabled returns whether the Whisper extension is enabled
func (c *Config) IsWhisperEnabled() bool {
	return c.Whisper.Enabled
}

// GetWhisperGPUStatsURL returns the GPU statistics endpoint, or "" when GPU
// stats polling is disabled (whisper off, or gpu_stats explicitly blank).
func (c *Config) GetWhisperGPUStatsURL() string {
	if !c.Whisper.Enabled || c.Whisper.GPUStatsURL == nil {
		return ""
	}
	return *c.Whisper.GPUStatsURL
}
