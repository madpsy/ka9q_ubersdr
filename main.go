package main

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"html/template"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"regexp"
	"runtime"
	runtimemetrics "runtime/metrics"
	"runtime/pprof"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
	_ "time/tzdata" // embed IANA timezone database so DST works in Docker containers without OS tzdata

	"github.com/prometheus/client_golang/prometheus/promhttp"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"

	"github.com/cwsl/ka9q_ubersdr/audio_extensions/clock"
	"github.com/cwsl/ka9q_ubersdr/audio_extensions/drm"
	"github.com/cwsl/ka9q_ubersdr/audio_extensions/freedv"
	"github.com/cwsl/ka9q_ubersdr/audio_extensions/fsk"
	"github.com/cwsl/ka9q_ubersdr/audio_extensions/ft8"
	"github.com/cwsl/ka9q_ubersdr/audio_extensions/hdradio"
	"github.com/cwsl/ka9q_ubersdr/audio_extensions/morse"
	"github.com/cwsl/ka9q_ubersdr/audio_extensions/navtex"
	"github.com/cwsl/ka9q_ubersdr/audio_extensions/olivia"
	"github.com/cwsl/ka9q_ubersdr/audio_extensions/soundmodem"
	"github.com/cwsl/ka9q_ubersdr/audio_extensions/sstv"
	"github.com/cwsl/ka9q_ubersdr/audio_extensions/wefax"
	"github.com/cwsl/ka9q_ubersdr/audio_extensions/whisper"
)

// Global debug flag
var DebugMode bool

// Global stats flag
var StatsMode bool

// Global start time for process uptime tracking
var StartTime time.Time

// Global config for tunnel server IP checking
var globalConfig *Config

// Global index template for custom HTML injection
var indexTemplate *template.Template

// Same, for the v2 shell served at /v2/
var v2IndexTemplate *template.Template

// Global QRZ lookup service (nil when lookup_services.enabled is false)
var globalQRZService *QRZService

// responseWriter wraps http.ResponseWriter to capture status code
type responseWriter struct {
	http.ResponseWriter
	statusCode  int
	written     int64
	wroteHeader bool
}

func (rw *responseWriter) WriteHeader(code int) {
	if rw.wroteHeader {
		return
	}
	rw.wroteHeader = true
	rw.statusCode = code
	rw.ResponseWriter.WriteHeader(code)
}

func (rw *responseWriter) Write(b []byte) (int, error) {
	if !rw.wroteHeader {
		rw.wroteHeader = true
		rw.statusCode = http.StatusOK
	}
	n, err := rw.ResponseWriter.Write(b)
	rw.written += int64(n)
	return n, err
}

// Flush implements http.Flusher so that SSE and streaming responses work
// correctly when this wrapper is in the middleware chain. Without this,
// the type assertion w.(http.Flusher) inside httputil.ReverseProxy fails
// and flushes are silently dropped, breaking Server-Sent Events.
func (rw *responseWriter) Flush() {
	if f, ok := rw.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// Unwrap exposes the ResponseWriter underneath, which is how
// http.ResponseController reaches the connection's own methods through a
// wrapper. Without it every ResponseController call fails with ErrNotSupported
// as soon as this middleware is in the chain — including the SetWriteDeadline
// the spectrum SSE stream relies on to bound a write to a peer that has stopped
// reading. Silently, since there is no error to see: just no deadline.
func (rw *responseWriter) Unwrap() http.ResponseWriter {
	return rw.ResponseWriter
}

// httpLogger creates a logging middleware that logs requests in Apache combined log format
func httpLogger(logFile *os.File, geoIPService *GeoIPService, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()

		// For WebSocket upgrade requests, log them immediately before upgrade
		// (we can't capture response after upgrade since the connection is hijacked)
		if r.Header.Get("Upgrade") == "websocket" {
			// Get client IP using the same logic as other endpoints
			clientIP := getClientIP(r)

			// Get user agent
			userAgent := r.Header.Get("User-Agent")
			if userAgent == "" {
				userAgent = "-"
			}

			// Get referer
			referer := r.Referer()
			if referer == "" {
				referer = "-"
			}

			// Perform GeoIP lookup if service is available
			var country, countryCode, continent, continentCode string
			if geoIPService != nil && geoIPService.IsEnabled() {
				if result, err := geoIPService.Lookup(clientIP, false); err == nil {
					country = result.Country
					countryCode = result.CountryCode
					continent = result.Continent
					continentCode = result.ContinentCode
				}
			}

			// Log WebSocket upgrade request (status 101 Switching Protocols is assumed)
			// Format: IP - - [timestamp] "method URI protocol" status bytes "referer" "user-agent" duration country continent
			logLine := fmt.Sprintf("%s - - [%s] \"%s %s %s\" 101 - \"%s\" \"%s\" 0.000ms %s %s\n",
				clientIP,
				start.Format("02/Jan/2006:15:04:05 -0700"),
				r.Method,
				r.RequestURI,
				r.Proto,
				referer,
				userAgent,
				countryCode,
				continentCode,
			)

			// Write to log file if enabled
			if logFile != nil {
				if _, err := logFile.WriteString(logLine); err != nil {
					log.Printf("Error writing to access log: %v", err)
				}
			}

			// Always write to in-memory buffer
			if globalHTTPLogBuffer != nil {
				globalHTTPLogBuffer.AddLog(HTTPLogEntry{
					Timestamp:     start,
					ClientIP:      clientIP,
					Method:        r.Method,
					URI:           r.RequestURI,
					Protocol:      r.Proto,
					StatusCode:    101,
					BytesWritten:  0,
					DurationMs:    0.0,
					UserAgent:     userAgent,
					Referer:       referer,
					Country:       country,
					CountryCode:   countryCode,
					Continent:     continent,
					ContinentCode: continentCode,
				})
			}

			// Pass through to WebSocket handler
			next.ServeHTTP(w, r)
			return
		}

		// Wrap the response writer to capture status code and bytes written
		wrapped := &responseWriter{
			ResponseWriter: w,
			statusCode:     200, // default status code
			written:        0,
		}

		// Call the next handler
		next.ServeHTTP(wrapped, r)

		// Calculate duration
		duration := time.Since(start)

		// Get client IP using the same logic as other endpoints
		clientIP := getClientIP(r)

		// Get user agent
		userAgent := r.Header.Get("User-Agent")
		if userAgent == "" {
			userAgent = "-"
		}

		// Get referer
		referer := r.Referer()
		if referer == "" {
			referer = "-"
		}

		// Perform GeoIP lookup if service is available
		var country, countryCode, continent, continentCode string
		if geoIPService != nil && geoIPService.IsEnabled() {
			if result, err := geoIPService.Lookup(clientIP, false); err == nil {
				country = result.Country
				countryCode = result.CountryCode
				continent = result.Continent
				continentCode = result.ContinentCode
			}
		}

		// Apache Combined Log Format with GeoIP:
		// %h %l %u %t "%r" %>s %b "%{Referer}i" "%{User-agent}i" duration country continent
		// Example: 127.0.0.1 - - [10/Oct/2000:13:55:36 -0700] "GET /apache_pb.gif HTTP/1.0" 200 2326 "http://www.example.com/start.html" "Mozilla/4.08 [en] (Win98; I ;Nav)" 1.234ms US NA
		logLine := fmt.Sprintf("%s - - [%s] \"%s %s %s\" %d %d \"%s\" \"%s\" %.3fms %s %s\n",
			clientIP,
			start.Format("02/Jan/2006:15:04:05 -0700"),
			r.Method,
			r.RequestURI,
			r.Proto,
			wrapped.statusCode,
			wrapped.written,
			referer,
			userAgent,
			float64(duration.Microseconds())/1000.0,
			countryCode,
			continentCode,
		)

		// Write to log file if enabled
		if logFile != nil {
			if _, err := logFile.WriteString(logLine); err != nil {
				log.Printf("Error writing to access log: %v", err)
			}
		}

		// Always write to in-memory buffer
		if globalHTTPLogBuffer != nil {
			globalHTTPLogBuffer.AddLog(HTTPLogEntry{
				Timestamp:     start,
				ClientIP:      clientIP,
				Method:        r.Method,
				URI:           r.RequestURI,
				Protocol:      r.Proto,
				StatusCode:    wrapped.statusCode,
				BytesWritten:  wrapped.written,
				DurationMs:    float64(duration.Microseconds()) / 1000.0,
				UserAgent:     userAgent,
				Referer:       referer,
				Country:       country,
				CountryCode:   countryCode,
				Continent:     continent,
				ContinentCode: continentCode,
			})
		}
	})
}

// gzipResponseWriter wraps http.ResponseWriter to provide gzip compression
type gzipResponseWriter struct {
	io.Writer
	http.ResponseWriter
}

func (w gzipResponseWriter) Write(b []byte) (int, error) {
	return w.Writer.Write(b)
}

// gzipHandler wraps an http.HandlerFunc with gzip compression
func gzipHandler(fn http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		// Check if client accepts gzip
		if !strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			fn(w, r)
			return
		}

		// Set gzip headers
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("Vary", "Accept-Encoding")

		// Create gzip writer
		gz := gzip.NewWriter(w)
		defer gz.Close()

		// Wrap response writer
		gzipW := gzipResponseWriter{Writer: gz, ResponseWriter: w}
		fn(gzipW, r)
	}
}

// banMiddleware checks if requests come from banned IPs, banned User-Agents, banned countries,
// or banned ASNs and blocks them.
// This runs early in the request pipeline to block banned traffic before any processing
func banMiddleware(config *Config, ipBanManager *IPBanManager, countryBanManager *CountryBanManager, asnBanManager *ASNBanManager, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Check if the client's IP is banned (direct IP ban)
		if checkIPBan(w, r, ipBanManager) {
			return
		}

		// Check if the client's User-Agent matches a banned pattern
		if checkUserAgentBan(w, r, config, ipBanManager) {
			return
		}

		// Check if the client's country is banned
		if checkCountryBan(w, r, countryBanManager) {
			return
		}

		// Check if the client's ASN is banned
		if checkASNBan(w, r, asnBanManager) {
			return
		}

		// Not banned, continue to next handler
		next.ServeHTTP(w, r)
	})
}

// isLoopbackOrigin reports whether an Origin header names the machine its
// browser is running on — "http://localhost:3000", "http://127.0.0.1:49500",
// "http://[::1]:8080".  Used only to let a desktop client's embedded page
// register a session; see the call site in corsMiddleware.
func isLoopbackOrigin(origin string) bool {
	if origin == "" {
		return false
	}
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return false
	}
	host := u.Hostname()
	if host == "localhost" {
		return true
	}
	// Anything in 127.0.0.0/8 or ::1.  Parsed rather than string-matched, so
	// 127.0.0.2 and [::1] count as much as 127.0.0.1 does.
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// corsMiddleware adds CORS headers to all responses if enabled in config
func corsMiddleware(config *Config, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Get the Origin header (used by browsers for CORS)
		origin := r.Header.Get("Origin")

		// If no Origin header, fall back to Referer
		if origin == "" {
			referer := r.Header.Get("Referer")
			if referer != "" {
				// Parse the referer to extract just the origin (scheme + host)
				if refererURL, err := url.Parse(referer); err == nil {
					origin = refererURL.Scheme + "://" + refererURL.Host
				}
			}
		}

		// Check if we should add CORS headers
		shouldAddCORS := config.Server.EnableCORS

		// Always add CORS headers if request originates from the directory service
		if !shouldAddCORS && origin != "" && config.InstanceReporting.Hostname != "" {
			// Parse the origin to extract just the hostname
			if originURL, err := url.Parse(origin); err == nil {
				// Compare hostname against the directory service hostname
				if originURL.Hostname() == config.InstanceReporting.Hostname {
					shouldAddCORS = true
				}
			}
		}

		// Session registration from a page the user is running on their own
		// machine.  Desktop clients that embed a web page — the multi-monitor
		// window in the Electron client, served from http://127.0.0.1:<port> —
		// must POST /connection before /ws will accept their session, and that
		// POST is JSON, so it is preflighted.  Without this the preflight falls
		// through to a handler that takes POST only, comes back 405, and the
		// browser never sends the request: the client cannot connect at all
		// unless the operator has enabled CORS outright.
		//
		// This gives away nothing.  CORS constrains browsers, not software:
		// anything already running on that machine can speak HTTP to this
		// server directly, with no Origin header and no preflight to satisfy.
		// A page on a remote site cannot claim a loopback origin — the browser
		// sets Origin from where the page came from, not from what it asks for.
		// Kept to /connection rather than granted wholesale so that it stays a
		// concession to one endpoint that is public and rate-limited anyway.
		if !shouldAddCORS && r.URL.Path == "/connection" && isLoopbackOrigin(origin) {
			shouldAddCORS = true
		}

		if shouldAddCORS {
			// Set CORS headers - use the request's origin if available
			if origin != "" {
				w.Header().Set("Access-Control-Allow-Origin", origin)
				w.Header().Set("Vary", "Origin")                           // Important: tell caches that response varies by Origin
				w.Header().Set("Access-Control-Allow-Credentials", "true") // Allow credentials when origin is specific
			} else {
				// No origin/referer provided, allow all (fallback for non-browser clients)
				w.Header().Set("Access-Control-Allow-Origin", "*")
			}

			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
			w.Header().Set("Access-Control-Max-Age", "86400") // Cache preflight for 24 hours

			// Handle preflight OPTIONS requests
			if r.Method == http.MethodOptions {
				w.WriteHeader(http.StatusNoContent) // 204 is more appropriate than 200 for OPTIONS
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func main() {
	// Record start time for uptime tracking
	StartTime = time.Now()

	// Parse command line flags
	configDir := flag.String("config-dir", ".", "Directory containing configuration files")
	configFile := flag.String("config", "config.yaml", "Path to configuration file")
	debug := flag.Bool("debug", false, "Enable debug logging")
	stats := flag.Bool("stats", false, "Enable WebSocket statistics logging")
	flag.Parse()

	// Set global debug mode - check environment variable first, then CLI flag
	DebugMode = *debug
	if debugEnv := os.Getenv("DEBUG"); debugEnv != "" {
		// Environment variable takes precedence
		DebugMode = debugEnv == "true" || debugEnv == "1" || debugEnv == "yes"
	}
	if DebugMode {
		log.Println("Debug mode enabled")
	}

	// Set global stats mode - check environment variable first, then CLI flag
	StatsMode = *stats
	if statsEnv := os.Getenv("STATS"); statsEnv != "" {
		// Environment variable takes precedence
		StatsMode = statsEnv == "true" || statsEnv == "1" || statsEnv == "yes"
	}
	if StatsMode {
		log.Println("WebSocket statistics logging enabled")
	}

	// Load configuration
	configPath := *configFile
	if *configDir != "." {
		configPath = *configDir + "/" + *configFile
	}
	config, err := LoadConfig(configPath)
	if err != nil {
		log.Fatalf("Failed to load configuration: %v", err)
	}

	if err := config.Validate(); err != nil {
		log.Fatalf("Invalid configuration: %v", err)
	}
	config.InitLiveState()

	// MCP token auth defaults: require_auth on and a generated auth_token,
	// saved back to config.yaml when they were missing.
	ensureMCPAuthForStartup(config, configPath)

	// Initialize SQLite database early so all subsystems can use it.
	// The database file lives at <configDir>/db/ubersdr.db — alongside all
	// other data directories so it is covered by the same volume mount in Docker.
	dbManager, err := NewDBManager(*configDir + "/db")
	if err != nil {
		log.Fatalf("Failed to open SQLite database: %v", err)
	}
	defer dbManager.Close()

	// One-time database work that needs the write connection to itself for
	// a while, so it runs here, before anything else starts, rather than
	// stalling decodes while running. Each part does nothing once done:
	//   - indexes earlier versions created that no query uses are dropped
	//     (gigabytes on a busy receiver; tens of seconds to drop);
	//   - a database created before auto_vacuum was set correctly, with
	//     enough free space, is rebuilt once by VACUUM (minutes).
	//
	// The server's own signal handling starts much later, so a stop request
	// (docker stop, Ctrl-C) during this is caught here: it cancels the step
	// in progress, which SQLite rolls back, and the process exits cleanly.
	// It is tried again on the next start. Whatever happens, a problem here
	// is logged and startup carries on; it never stops the receiver starting.
	//
	// While either runs, a holding server answers on the HTTP port, so
	// Docker's health check passes and the containers that wait on this one
	// start; it hands the port back as soon as the work ends. It starts only
	// if there is work to do.
	startupCtx, stopStartupSignals := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	var stopHolding func()
	holdPort := func() func() {
		if stopHolding == nil {
			stopHolding = startHoldingServer(config.Server.Listen)
		}
		return nil // released below, once all of it is done
	}
	dbManager.DropObsoleteIndexesAtStartup(startupCtx, holdPort)
	if startupCtx.Err() == nil {
		dbManager.ReclaimSpaceAtStartup(startupCtx, holdPort)
	}
	if stopHolding != nil {
		stopHolding()
	}
	stopRequested := startupCtx.Err() != nil
	stopStartupSignals()
	if stopRequested {
		log.Printf("[DB] stop requested during startup database maintenance; exiting")
		dbManager.Close()
		os.Exit(0)
	}

	// Set global config for tunnel server IP checking
	globalConfig = config

	// Create a top-level context for background goroutines (cancelled on process exit)
	mainCtx, mainCancel := context.WithCancel(context.Background())
	defer mainCancel()

	// Perform initial DNS resolution of trusted container names, then start periodic refresh.
	// Done here (not in LoadConfig) so it only runs once for the main config, not for every
	// sub-config file load (bookmarks, bands, extensions, decoder).
	config.Server.resolveContainerIPs()
	config.Server.StartContainerDNSRefresh(mainCtx)

	// Check for empty admin password
	if config.Admin.Password == "" {
		log.Fatalf("SECURITY ERROR: Admin password is not set!\n" +
			"Please set the admin password in config.yaml before starting the server.\n" +
			"An empty password allows anyone to access the admin interface.")
	}

	// Check for default admin password
	if config.Admin.Password == "mypassword" {
		log.Fatalf("SECURITY ERROR: Default admin password detected!\n" +
			"Please change the admin password in config.yaml before starting the server.\n" +
			"The default password 'mypassword' is insecure and must be changed.")
	}

	// Generate Caddyfile based on instance configuration
	// This runs on every startup to ensure Caddy config is always in sync with config.yaml
	if err := GenerateCaddyfile(config); err != nil {
		log.Printf("Warning: Failed to generate Caddyfile: %v", err)
		log.Printf("Caddy may not function correctly. Check configuration and file permissions.")
	}

	// Generate tunnel client configuration if enabled
	// This runs on every startup to ensure tunnel client config is in sync with config.yaml
	if err := GenerateTunnelClientConfig(config); err != nil {
		log.Printf("Warning: Failed to generate tunnel client config: %v", err)
	}

	// Load bookmarks from bookmarks.yaml if it exists
	bookmarksPath := "bookmarks.yaml"
	if *configDir != "." {
		bookmarksPath = *configDir + "/bookmarks.yaml"
	}
	bookmarksConfig, err := LoadConfig(bookmarksPath)
	if err == nil {
		config.Bookmarks = bookmarksConfig.Bookmarks
		log.Printf("Loaded %d bookmarks from bookmarks.yaml", len(config.Bookmarks))
	} else {
		log.Printf("No bookmarks.yaml found or error loading: %v", err)
	}

	// Load bands from bands.yaml if it exists
	bandsPath := "bands.yaml"
	if *configDir != "." {
		bandsPath = *configDir + "/bands.yaml"
	}
	bandsConfig, err := LoadConfig(bandsPath)
	if err == nil {
		config.Bands = bandsConfig.Bands
		log.Printf("Loaded %d amateur radio bands from bands.yaml", len(config.Bands))
	} else {
		log.Printf("No bands.yaml found or error loading: %v", err)
	}

	// Load extensions from extensions.yaml if it exists
	extensionsPath := "extensions.yaml"
	if *configDir != "." {
		extensionsPath = *configDir + "/extensions.yaml"
	}
	extensionsConfig, err := LoadConfig(extensionsPath)
	if err == nil {
		config.Extensions = extensionsConfig.Extensions
		config.DefaultExtension = extensionsConfig.DefaultExtension
		log.Printf("Loaded %d enabled extensions from extensions.yaml (default: %s)", len(config.Extensions), config.DefaultExtension)
	} else {
		log.Printf("No extensions.yaml found or error loading: %v", err)
	}

	// Load decoder configuration from decoder.yaml if it exists
	decoderPath := "decoder.yaml"
	if *configDir != "." {
		decoderPath = *configDir + "/decoder.yaml"
	}
	decoderConfig, err := LoadConfig(decoderPath)
	decoderYAMLLoaded := err == nil
	if err == nil {
		config.Decoder = decoderConfig.Decoder
		log.Printf("Loaded decoder configuration from decoder.yaml (enabled: %v, bands: %d)",
			config.Decoder.Enabled, len(config.Decoder.GetEnabledBands()))
	} else {
		log.Printf("No decoder.yaml found or error loading: %v", err)
	}

	// bands.yaml and decoder.yaml are each loaded as their own Config and assigned over
	// config.Bands / config.Decoder above, so neither has been checked against this
	// receiver's range — LoadConfig only ever saw the (empty) sections of config.yaml.
	// Re-run the prune now that both are in place.
	//
	// Deliberately outside the branch above: a receiver with no decoder.yaml still has a
	// band plan to check, and having this inside the `if` meant a missing decoder file
	// silently skipped that.
	pruneOutOfRangeChannels(config)

	// The decoder's spot stores run with its decoders or the skimmer's feed
	// (spot_delivery.go): their directories, and defaults when only the feed
	// is on.  Before the retention loop below, which reads spots_log_max_age_days.
	prepareDecoderStoreConfig(config, *configDir, decoderYAMLLoaded)

	// Blocked ranges are bands.yaml entries in the "blocked" group, so this has
	// to follow the band load above. The announcement clips are read once here;
	// the range list is rebuilt again whenever the admin UI edits a band (see
	// reloadBands). Both are no-ops on a receiver with neither.
	loadBlockedClips(blockedAudioDir)
	rebuildBlockedRanges(config.Bands)

	// Start DB retention pruning loop — runs once at startup then hourly.
	// Uses each subsystem's configured retention period; 0 = keep forever.
	dbManager.StartRetentionLoop(mainCtx, retentionConfigFrom(config))

	// The PSK leaderboard used to be stored one row per entry; those tables
	// (psk_rank_*) can be gigabytes, so they are emptied in small batches in
	// the background rather than dropped in one write-locking statement.
	StartLegacyPSKTableDrop(mainCtx, dbManager.DB())

	// Planner statistics and WAL upkeep, nightly in the receiver's own timezone.
	maintenanceLoc := time.UTC
	if tz := strings.TrimSpace(config.Admin.Timezone); tz != "" {
		if loc, err := time.LoadLocation(tz); err == nil {
			maintenanceLoc = loc
		} else {
			log.Printf("[DB] maintenance: unknown timezone %q, scheduling in UTC: %v", tz, err)
		}
	}
	dbManager.StartMaintenanceLoop(mainCtx, maintenanceLoc)

	// Load notifications configuration from notifications.yaml if it exists
	notificationsPath := "notifications.yaml"
	if *configDir != "." {
		notificationsPath = *configDir + "/notifications.yaml"
	}
	notifConfig, err := LoadNotificationsConfig(notificationsPath)
	if err != nil {
		log.Fatalf("Failed to load notifications config: %v", err)
	}
	if notifConfig.Enabled {
		log.Printf("Notifications enabled (%d channel(s), %d rule(s))", len(notifConfig.Channels), len(notifConfig.Rules))
		if issues := notifConfig.Validate(); len(issues) > 0 {
			for _, issue := range issues {
				log.Printf("Warning: notifications config: %s", issue)
			}
		}
	} else {
		log.Printf("Notifications disabled (no notifications.yaml or enabled: false)")
	}
	notifManager, err := NewNotificationManager(notifConfig)
	if err != nil {
		log.Fatalf("Failed to initialise notification manager: %v", err)
	}

	// Load UI configuration from ui.yaml if it exists
	uiConfigPath := "ui.yaml"
	if *configDir != "." {
		uiConfigPath = *configDir + "/ui.yaml"
	}
	uiConfig, err := LoadConfig(uiConfigPath)
	if err == nil {
		config.UI = uiConfig.UI
		log.Printf("Loaded UI configuration from ui.yaml (palette: %s, smeter_mode: %s, contrast: %d)",
			config.UI.Palette.Default, config.UI.SMeterMode.Default, config.UI.Contrast.Default)
	} else {
		log.Printf("No ui.yaml found, using built-in UI defaults (palette: %s, smeter_mode: %s, contrast: %d)",
			config.UI.Palette.Default, config.UI.SMeterMode.Default, config.UI.Contrast.Default)
	}

	// Initialize CTY.DAT database for country lookup
	ctyPath := "cty/cty.dat"
	if *configDir != "." {
		ctyPath = *configDir + "/cty/cty.dat"
	}
	if err := InitCTYDatabase(ctyPath); err != nil {
		log.Printf("Warning: Failed to load CTY.DAT database: %v", err)
		log.Printf("Country lookup will be disabled for digital spots")
	} else {
		log.Printf("CTY.DAT database loaded successfully")
	}

	// Initialize Natural Earth country boundary dataset for Maidenhead → country lookup.
	// The 1:10m GeoJSON file (~13MB) is shipped alongside the binary in the natural_earth/ directory.
	naturalEarthPath := "natural_earth/ne_10m_admin_0_countries.geojson"
	if *configDir != "." {
		naturalEarthPath = *configDir + "/natural_earth/ne_10m_admin_0_countries.geojson"
	}
	if err := InitNaturalEarthService(naturalEarthPath); err != nil {
		log.Printf("Warning: Failed to load Natural Earth dataset: %v", err)
		log.Printf("Maidenhead → country lookup (/api/maidenhead/country) will be unavailable")
	}

	// Timezone boundaries (land only) — adds the IANA zone name to
	// /api/maidenhead/country results.  Optional: without it the lookup works
	// exactly as before, minus the "timezone" field.
	timezonePath := "natural_earth/timezones.geojson"
	if *configDir != "." {
		timezonePath = *configDir + "/natural_earth/timezones.geojson"
	}
	if err := InitTimezoneService(timezonePath); err != nil {
		log.Printf("Warning: Failed to load timezone boundaries: %v", err)
		log.Printf("/api/maidenhead/country results will omit the timezone field")
	}

	// Resolve the station's own country/continent once, for /api/description.
	// Needs the Natural Earth dataset above; the GPS position only changes via
	// an admin save, which restarts the server.
	InitStationCountry(config.Admin.GPS.Lat, config.Admin.GPS.Lon)

	log.Printf("Starting ka9q_ubersdr server...")
	// Which libopus encodes listener audio: "1.5.2-ubersdr" is the vendored
	// build (tools/build-opus.sh), anything else the system library.
	log.Printf("Opus: %s", opusVersion())
	log.Printf("Radiod status: %s", config.Radiod.StatusGroup)
	log.Printf("Radiod data: %s", config.Radiod.DataGroup)
	log.Printf("Server listen: %s", config.Server.Listen)
	log.Printf("Max sessions: %d", config.Server.MaxSessions)
	if config.Server.BypassedUsersOnly {
		log.Printf("WARNING: bypassed_users_only is enabled — only bypassed IPs or bypass_password users can connect")
		if config.Server.BypassPassword == "" && len(config.Server.TimeoutBypassIPs) == 0 {
			log.Printf("WARNING: bypassed_users_only is enabled but no bypass_password or timeout_bypass_ips are configured — all public connections will be rejected")
		}
	}

	// Initialize log receiver on port 6925 with 1000 entry rolling window
	if err := InitLogReceiver(6925, 1000); err != nil {
		log.Fatalf("Failed to initialize log receiver: %v", err)
	}
	log.Printf("Log receiver listening on port 6925 (max 1000 entries)")

	// Initialize MCP request logger with 1000 entry rolling window
	InitMCPRequestLogger(1000)
	log.Printf("MCP request logger initialized (max 1000 entries)")

	// Initialize HTTP log buffer with 1000 entry rolling window (always enabled)
	InitHTTPLogBuffer(1000)
	log.Printf("HTTP request log buffer initialized (max 1000 entries in memory)")

	// Initialize radiod controller
	radiod, err := NewRadiodController(
		config.Radiod.StatusGroup,
		config.Radiod.DataGroup,
		config.Radiod.Interface,
		config.Radiod.UseDNS,
	)
	if err != nil {
		log.Fatalf("Failed to initialize radiod controller: %v", err)
	}
	defer radiod.Close()

	// How many FFTs radiod averages into each spectrum response; see
	// spectrum_fft_averages in config.yaml.example. Already clamped by LoadConfig.
	radiod.SetSpectrumFFTAverages(config.Spectrum.FFTAverages)

	// The front end rate decides how long radiod's wideband spectrum FFT is
	// (fft_n = samprate / bin_bw), which is what the averaging budget in
	// spectrumAveragesFor is spent against.
	radiod.SetFrontendSamprate(config.Receiver.Samprate())

	// Second-stage filter for cwu/cwl; see cw_filter2 in config.yaml.example.
	// Already validated by LoadConfig.
	radiod.SetCWFilter2(*config.Radiod.CWFilter2)

	// Initialize GeoIP service (internal use only, admin API access)
	// Must be initialized BEFORE SessionManager so it can be passed to it
	var geoIPService *GeoIPService
	if config.GeoIP.Enabled {
		var err error
		geoIPService, err = NewGeoIPService(config.GeoIP.DatabasePath, config.GeoIP.ASNDatabasePath)
		if err != nil {
			log.Printf("Warning: Failed to initialize GeoIP service: %v", err)
			log.Printf("GeoIP features will be disabled. To enable, configure geoip.database_path in config.yaml")
			geoIPService = &GeoIPService{enabled: false}
		} else {
			defer geoIPService.Close()
		}
	} else {
		log.Println("GeoIP service disabled in configuration")
		geoIPService = &GeoIPService{enabled: false}
	}

	// Initialize lookup services (callsign enrichment via QRZ.com or future providers)
	if config.LookupServices.Enabled {
		switch strings.ToLower(config.LookupServices.Provider) {
		case "qrz":
			if config.LookupServices.QRZ.Username == "" || config.LookupServices.QRZ.Password == "" {
				log.Printf("Warning: lookup_services.provider is 'qrz' but username/password are not set — lookup disabled")
			} else {
				globalQRZService = NewQRZService(config.LookupServices.QRZ, config.LookupServices.CacheMaxSize)
				log.Printf("QRZ lookup service initialised (provider: qrz, user: %s)", config.LookupServices.QRZ.Username)
				globalImageProxy = NewImageProxyService(config.LookupServices.ImageCacheMaxSize)
				log.Printf("Image proxy service initialised (storage: %s, max images: %d)", imageProxyDir, config.LookupServices.ImageCacheMaxSize)
				// When the QRZ cache evicts a callsign entry (expiry or size cap),
				// also evict the associated proxied image from /dev/shm.
				globalQRZService.SetEvictCallback(func(cs *QRZCallsign) {
					if cs.Image != "" {
						globalImageProxy.EvictBySourceURL(cs.Image)
					}
				})
			}
		default:
			log.Printf("Warning: unknown lookup_services.provider %q — lookup disabled", config.LookupServices.Provider)
		}
	} else {
		log.Println("Lookup services disabled in configuration")
	}

	// Initialize session manager (with GeoIP service for automatic country lookups)
	sessions := NewSessionManager(config, radiod, geoIPService)

	// Human check, off by default; see human_check.go.
	humanCheck, err := NewHumanCheck(config.Server.HumanCheck, *configDir+"/db/human_check.key",
		func() (string, string) { return config.InstanceReporting.InstanceUUID, config.Admin.Callsign })
	if err != nil {
		log.Fatalf("Failed to start the human check: %v", err)
	}
	sessions.SetHumanCheck(humanCheck)
	go humanCheck.Run(context.Background())

	// Register session event callback for notifications
	sessions.OnSessionEvent(func(evt UserSessionEvent) {
		notifManager.Publish(evt)
	})

	// Wire the session manager into the notification manager so that Telegram
	// bot command listeners (e.g. /stats) can query active sessions.
	notifManager.SetSessionManager(sessions)

	// Resolve SessionActivityLogDir for the historical JSONL importer (db_import.go).
	if !strings.HasPrefix(config.Server.SessionActivityLogDir, "/") {
		config.Server.SessionActivityLogDir = *configDir + "/" + config.Server.SessionActivityLogDir
	}

	// Initialize session activity logger
	sessionActivityLogger := NewSessionActivityLogger(
		config.Server.SessionActivityLogEnabled,
		config.Server.SessionActivityLogDir,
		config.Server.SessionActivityLogIntervalSec,
		config.Server.SessionActivityLogRetentionDays,
		sessions,
	)
	sessions.SetActivityLogger(sessionActivityLogger)
	sessionActivityLogger.SetDB(dbManager.DB())

	// Sessions are recorded as rows updated in place; see session_history.go.
	// This also closes out anything left open by a previous process, so it must
	// run before the first session of this one is created.
	sessionActivityLogger.SetSessionHistory(dbManager.DB(), geoIPService)

	// One-off conversion of the legacy snapshot log into per-session rows. It
	// runs while the receiver serves and is gated on the legacy table, which is
	// dropped only once every row has been converted — so an interrupted run is
	// picked up again on the next startup.
	MigrateSessionHistoryIfNeeded(dbManager.DB(), dbManager.ReadDB(), geoIPService)

	// Start version checker to fetch latest version from GitHub
	// Must be called after sessions is initialized so it can check for active users
	StartVersionChecker(config.Admin.VersionCheckEnabled, config.Admin.VersionCheckInterval, sessions)

	// Start the radiod thread-CPU averager. One sample is quantised to a jiffy --
	// 0.5% of a core -- so the measured CPU columns are built from a rolling mean.
	globalThreadStats.Start()

	// Start NTP background checker (polls every 64 seconds, caches result for /api/time)
	// Also start the NTP history tracker so offset/RTT trends are recorded.
	globalNTPHistory.Start()
	StartNTPChecker(config)

	// Initialize IP ban manager
	bannedIPsPath := "banned_ips.yaml"
	if *configDir != "." {
		bannedIPsPath = *configDir + "/banned_ips.yaml"
	}
	ipBanManager := NewIPBanManager(bannedIPsPath)

	// Chat moderation settings (word list, links, automatic moderation).
	// Written by the program only, like banned_ips.yaml; missing = defaults.
	chatModerationPath := "chat_moderation.yaml"
	if *configDir != "." {
		chatModerationPath = *configDir + "/chat_moderation.yaml"
	}
	chatModerationStore := NewChatModerationStore(chatModerationPath)

	// Initialize country ban manager
	bannedCountriesPath := "banned_countries.yaml"
	if *configDir != "." {
		bannedCountriesPath = *configDir + "/banned_countries.yaml"
	}
	countryBanManager := NewCountryBanManager(bannedCountriesPath, geoIPService)

	// Initialize ASN ban manager
	bannedASNsPath := "banned_asns.yaml"
	if *configDir != "." {
		bannedASNsPath = *configDir + "/banned_asns.yaml"
	}
	asnBanManager := NewASNBanManager(bannedASNsPath, geoIPService)

	// Initialize audio receiver
	audioReceiver, err := NewAudioReceiver(
		radiod.GetDataAddr(),
		radiod.GetInterface(),
		sessions,
	)
	if err != nil {
		log.Fatalf("Failed to initialize audio receiver: %v", err)
	}
	audioReceiver.SetCaptureSource(radiod)
	audioReceiver.SetPayloadRateSource(radiod)
	audioReceiver.Start()
	defer audioReceiver.Stop()

	// Initialize per-user spectrum manager
	userSpectrumManager, err := NewUserSpectrumManager(radiod, config, sessions)
	if err != nil {
		log.Fatalf("Failed to initialize user spectrum manager: %v", err)
	}
	if err := userSpectrumManager.Start(); err != nil {
		log.Fatalf("Failed to start user spectrum manager: %v", err)
	}
	defer userSpectrumManager.Stop()

	// Initialize noise floor monitor
	// Resolve DataDir for the historical CSV importer (db_import.go).
	if config.NoiseFloor.DataDir == "" {
		config.NoiseFloor.DataDir = *configDir + "/noisefloor"
	} else if !strings.HasPrefix(config.NoiseFloor.DataDir, "/") {
		config.NoiseFloor.DataDir = *configDir + "/" + config.NoiseFloor.DataDir
	}

	// Set spectrogram data directory relative to config directory
	if config.Spectrogram.IsEnabled() && config.Spectrogram.DataDir == "" {
		config.Spectrogram.DataDir = *configDir + "/spectrogram"
	} else if config.Spectrogram.IsEnabled() && !strings.HasPrefix(config.Spectrogram.DataDir, "/") {
		config.Spectrogram.DataDir = *configDir + "/" + config.Spectrogram.DataDir
	}

	// Create voice activity SSE hub early — needed by the background scanner
	// which starts as soon as the noise floor monitor is ready.
	voiceActivitySSEHub := NewVoiceActivitySSEHub()

	noiseFloorMonitor, err := NewNoiseFloorMonitor(config, radiod, sessions)
	if err != nil {
		log.Fatalf("Failed to initialize noise floor monitor: %v", err)
	}
	if noiseFloorMonitor != nil {
		if err := noiseFloorMonitor.Start(); err != nil {
			log.Fatalf("Failed to start noise floor monitor: %v", err)
		}

		// Start background voice activity scanner to keep cache populated
		StartVoiceActivityBackgroundScanner(noiseFloorMonitor, voiceActivitySSEHub)
		voiceActivitySSEHub.SetEnabled(true)

		defer noiseFloorMonitor.Stop()
	}
	if noiseFloorMonitor != nil {
		noiseFloorMonitor.SetDB(dbManager.DB())
		noiseFloorMonitor.SetReadDB(dbManager.ReadDB())
	}

	// Initialize and start the wideband spectrogram recorder (one PNG per UTC day)
	config.Spectrogram.Callsign = config.Admin.Callsign
	spectrogramRecorder := NewSpectrogramRecorder(noiseFloorMonitor, config.Spectrogram)
	if spectrogramRecorder != nil {
		if err := spectrogramRecorder.Start(); err != nil {
			log.Printf("Warning: Failed to start spectrogram recorder: %v", err)
			spectrogramRecorder = nil
		} else {
			defer spectrogramRecorder.Stop()
		}
	}

	// Initialize per-band spectrogram recorders — one for every configured NoiseFloor band.
	// No extra config needed: all bands are automatically recorded when the spectrogram
	// recorder is enabled and the noise floor monitor is running.
	bandSpectrogramRecorders := map[string]*SpectrogramRecorder{}
	if noiseFloorMonitor != nil && spectrogramRecorder != nil {
		for _, band := range config.NoiseFloor.Bands {
			r := NewBandSpectrogramRecorder(noiseFloorMonitor, config.Spectrogram, band)
			if r == nil {
				log.Printf("Warning: Could not create spectrogram recorder for band %s (zero bins?)", band.Name)
				continue
			}
			if err := r.Start(); err != nil {
				log.Printf("Warning: Failed to start spectrogram recorder for band %s: %v", band.Name, err)
			} else {
				bandSpectrogramRecorders[band.Name] = r
				defer r.Stop()
				log.Printf("Per-band spectrogram recorder started for %s", band.Name)
			}
		}
	}

	// selectSpectrogramRecorder picks the right recorder based on the ?band= query param.
	// "wideband-hf" is a virtual band that uses the wideband recorder but restricts
	// auto-ranging to 1.8–30 MHz (excluding AM broadcast). The handlers detect this
	// by checking band=="wideband-hf" and applying freq_min=1800000 automatically.
	selectSpectrogramRecorder := func(r *http.Request) *SpectrogramRecorder {
		band := r.URL.Query().Get("band")
		if band == "" || band == "wideband" || band == "wideband-hf" {
			return spectrogramRecorder
		}
		if rec, ok := bandSpectrogramRecorders[band]; ok {
			return rec
		}
		return nil // unknown band → handlers will return 503
	}

	// Create frequency reference monitor
	freqRefMonitor, err := NewFrequencyReferenceMonitor(config, radiod, sessions)
	if err != nil {
		log.Fatalf("Failed to initialize frequency reference monitor: %v", err)
	}
	if freqRefMonitor != nil {
		if err := freqRefMonitor.Start(); err != nil {
			log.Fatalf("Failed to start frequency reference monitor: %v", err)
		}
		defer freqRefMonitor.Stop()
	}

	// Initialize frontend history tracker
	// Find the wideband spectrum session SSRC for tracking
	var widebandSSRC uint32
	sessions.mu.RLock()
	for id, session := range sessions.sessions {
		if len(id) >= 19 && id[:19] == "noisefloor-wideband" {
			widebandSSRC = session.SSRC
			break
		}
	}
	sessions.mu.RUnlock()

	var frontendHistory *FrontendHistoryTracker
	if widebandSSRC != 0 {
		frontendHistory = NewFrontendHistoryTracker(radiod.frontendTracker, widebandSSRC)
		if err := frontendHistory.Start(); err != nil {
			log.Printf("Warning: Failed to start frontend history tracker: %v", err)
			frontendHistory = nil
		} else {
			defer frontendHistory.Stop()
			log.Printf("Frontend history tracker started")
		}
	} else {
		log.Printf("Warning: Wideband spectrum session not found, frontend history tracking disabled")
	}

	// Initialize load history tracker
	loadHistory := NewLoadHistoryTracker()
	if err := loadHistory.Start(); err != nil {
		log.Printf("Warning: Failed to start load history tracker: %v", err)
		loadHistory = nil
	} else {
		defer loadHistory.Stop()
		log.Printf("Load history tracker started")
	}

	// Initialize Prometheus metrics if enabled (must be before multi-decoder).
	// Also initialize when MQTT is enabled so publishAllMetrics has registered
	// gauges to gather from even when the /metrics HTTP endpoint is disabled.
	var prometheusMetrics *PrometheusMetrics
	if config.Prometheus.Enabled || config.MQTT.Enabled {
		prometheusMetrics = NewPrometheusMetrics()
		// Initialize system metrics
		prometheusMetrics.InitializeSystemMetrics()
	}

	// Top-level MQTT publisher — independent of Prometheus so MQTT works even
	// when Prometheus scraping is disabled.
	var mqttPublisher *MQTTPublisher

	// Initialize multi-decoder: its own decoders, or, with those off,
	// ingest-only (stores and delivery, no bands or reporters) for the
	// skimmer feed, which can be switched on at any time (spot_delivery.go).
	// Its store settings were prepared with decoder.yaml above.
	var multiDecoder *MultiDecoder
	if config.Decoder.Enabled {
		multiDecoder, err = NewMultiDecoder(&config.Decoder, radiod, sessions, prometheusMetrics)
	} else {
		multiDecoder, err = NewMultiDecoderIngestOnly(&config.Decoder, prometheusMetrics)
	}
	if err != nil {
		log.Printf("Warning: Failed to initialize multi-decoder: %v", err)
		log.Printf("Multi-decoder will be disabled. Server will continue without decoder functionality.")
		multiDecoder = nil
	}
	if multiDecoder != nil {
		multiDecoder.SetDB(dbManager.DB())
		multiDecoder.SetReadDB(dbManager.ReadDB())
	}
	// Note: multiDecoder.Start() will be called later after dxClusterWsHandler is initialized

	// Continue Prometheus setup if enabled
	if prometheusMetrics != nil {
		// Connect Prometheus metrics to session manager
		sessions.SetPrometheusMetrics(prometheusMetrics)

		// Connect Prometheus metrics to noise floor monitor
		if noiseFloorMonitor != nil {
			noiseFloorMonitor.prometheusMetrics = prometheusMetrics
		}

		// Start periodic session metrics update (every 10 seconds)
		go func() {
			ticker := time.NewTicker(10 * time.Second)
			defer ticker.Stop()
			for range ticker.C {
				prometheusMetrics.UpdateSessionMetrics(sessions)
			}
		}()

		// Start periodic health monitoring (every 60 seconds)
		go func() {
			ticker := time.NewTicker(60 * time.Second)
			defer ticker.Stop()
			for range ticker.C {
				// Use runtime/metrics instead of runtime.ReadMemStats (which is stop-the-world).
				// Also replace runtime.Stack(all=true) which is also stop-the-world.
				// Both were causing periodic pauses that stuttered all audio goroutines.
				rmSamples := []runtimemetrics.Sample{
					{Name: "/memory/classes/heap/objects:bytes"}, // HeapAlloc equivalent
					{Name: "/memory/classes/total:bytes"},        // Sys equivalent
					{Name: "/gc/cycles/total:gc-cycles"},         // NumGC equivalent
				}
				runtimemetrics.Read(rmSamples)
				var allocBytes, sysBytes uint64
				var numGC uint64
				if rmSamples[0].Value.Kind() == runtimemetrics.KindUint64 {
					allocBytes = rmSamples[0].Value.Uint64()
				}
				if rmSamples[1].Value.Kind() == runtimemetrics.KindUint64 {
					sysBytes = rmSamples[1].Value.Uint64()
				}
				if rmSamples[2].Value.Kind() == runtimemetrics.KindUint64 {
					numGC = rmSamples[2].Value.Uint64()
				}

				// Get load average on Linux
				loadAvg := "N/A"
				if data, err := os.ReadFile("/proc/loadavg"); err == nil {
					fields := strings.Fields(string(data))
					if len(fields) >= 3 {
						loadAvg = fmt.Sprintf("%s/%s/%s", fields[0], fields[1], fields[2])
					}
				}

				// Count goroutines by sampling pprof non-destructively.
				// runtime.Stack(all=true) is stop-the-world; pprof.Lookup is not.
				goroutineProfile := pprof.Lookup("goroutine")
				var stackTrace string
				if goroutineProfile != nil {
					var sb strings.Builder
					goroutineProfile.WriteTo(&sb, 1)
					stackTrace = sb.String()
				}

				// Parse stack traces to count goroutines by function
				goroutineCounts := make(map[string]int)
				lines := strings.Split(stackTrace, "\n")
				for i := 0; i < len(lines); i++ {
					line := strings.TrimSpace(lines[i])
					// Look for goroutine header lines like "goroutine 123 [running]:"
					if strings.HasPrefix(line, "goroutine ") && strings.Contains(line, "[") {
						// Next non-empty line should be the function name
						funcName := "unknown"
						for j := i + 1; j < len(lines); j++ {
							funcLine := strings.TrimSpace(lines[j])
							if funcLine != "" && !strings.HasPrefix(funcLine, "created by") {
								// Extract function name (before the parenthesis or space)
								funcName = funcLine
								if idx := strings.Index(funcName, "("); idx > 0 {
									funcName = funcName[:idx]
								}
								if idx := strings.Index(funcName, " "); idx > 0 {
									funcName = funcName[:idx]
								}
								// Simplify long package paths - keep last two parts
								parts := strings.Split(funcName, "/")
								if len(parts) > 0 {
									lastPart := parts[len(parts)-1]
									// Further split by dots and keep last 2 segments
									dotParts := strings.Split(lastPart, ".")
									if len(dotParts) >= 2 {
										funcName = dotParts[len(dotParts)-2] + "." + dotParts[len(dotParts)-1]
									} else if len(dotParts) == 1 {
										funcName = dotParts[0]
									}
								}
								break
							}
						}
						goroutineCounts[funcName]++
					}
				}

				// Get top 5 goroutine types
				type grCount struct {
					name  string
					count int
				}
				var topGoroutines []grCount
				for name, count := range goroutineCounts {
					topGoroutines = append(topGoroutines, grCount{name, count})
				}
				sort.Slice(topGoroutines, func(i, j int) bool {
					return topGoroutines[i].count > topGoroutines[j].count
				})

				// Build goroutine summary string (top 5)
				grSummary := ""
				for i := 0; i < len(topGoroutines) && i < 5; i++ {
					if i > 0 {
						grSummary += ","
					}
					grSummary += fmt.Sprintf("%s:%d", topGoroutines[i].name, topGoroutines[i].count)
				}

				// Get session counts
				sessions.mu.RLock()
				sessionCount := len(sessions.sessions)
				ssrcCount := len(sessions.ssrcToSession)
				uuidCount := len(sessions.userSessionUUIDs)
				ipCount := len(sessions.ipToUUIDs)

				// Count nested map sizes
				totalIPUUIDs := 0
				for _, uuids := range sessions.ipToUUIDs {
					totalIPUUIDs += len(uuids)
				}
				totalBands := 0
				for _, bands := range sessions.userSessionBands {
					totalBands += len(bands)
				}
				totalModes := 0
				for _, modes := range sessions.userSessionModes {
					totalModes += len(modes)
				}
				sessions.mu.RUnlock()

				log.Printf("[HEALTH] goroutines=%d top_gr=[%s] alloc=%dMB sys=%dMB numgc=%d sessions=%d ssrcs=%d uuids=%d ips=%d ip_uuid_map=%d band_map=%d mode_map=%d load=%s",
					runtime.NumGoroutine(),
					grSummary,
					allocBytes/1024/1024,
					sysBytes/1024/1024,
					numGC,
					sessionCount,
					ssrcCount,
					uuidCount,
					ipCount,
					totalIPUUIDs,
					totalBands,
					totalModes,
					loadAvg)
			}
		}()

		// Register Prometheus metrics endpoint with IP access control
		// Path is hardcoded to /metrics
		http.HandleFunc("/metrics", func(w http.ResponseWriter, r *http.Request) {
			handlePrometheusMetrics(w, r, config)
		})
		log.Printf("Prometheus metrics enabled at /metrics (allowed hosts: %v)", config.Prometheus.AllowedHosts)

		// Create context for graceful shutdown (used by Pushgateway, MQTT, and digital metrics cleanup)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		// Start digital metrics cleanup goroutine (cleans up old data every 5 minutes)
		prometheusMetrics.StartDigitalMetricsCleanup(ctx)

		// Start CW metrics updater if CW Skimmer is enabled and has metrics
		// This will be connected later when cwSkimmer is initialized
		// (CW Skimmer is initialized after Prometheus setup)

		// Start Pushgateway worker if enabled
		if config.Prometheus.Pushgateway.Enabled {
			prometheusMetrics.StartPushgatewayWorker(ctx, config)
			log.Printf("Prometheus Pushgateway enabled: URL=%s, Job=ka9q_ubersdr, Instance=%s, Interval=60s",
				config.Prometheus.Pushgateway.URL,
				config.Prometheus.Pushgateway.Instance)
		}

		// Note: MQTT publisher will be started after space weather monitor is initialized
	}

	// Initialize DX cluster client
	dxCluster := NewDXClusterClient(&config.DXCluster, config.Receiver.MaxFreq())

	// Set Prometheus metrics if enabled
	if prometheusMetrics != nil {
		dxCluster.SetPrometheusMetrics(prometheusMetrics)
	}

	if err := dxCluster.Start(); err != nil {
		log.Printf("Warning: Failed to start DX cluster client: %v", err)
	}
	defer dxCluster.Stop()

	// Expose the DX cluster client to the voice activity package so that
	// voice activity responses can be enriched with spotted callsigns.
	// activeDXCluster is read-only after this point; no mutex needed.
	activeDXCluster = dxCluster

	// Load CW Skimmer configuration from cwskimmer.yaml if it exists
	cwskimmerPath := "cwskimmer.yaml"
	if *configDir != "." {
		cwskimmerPath = *configDir + "/cwskimmer.yaml"
	}
	cwskimmerConfig, err := LoadCWSkimmerConfig(cwskimmerPath)
	cwskimmerLoaded := err == nil
	if err != nil {
		log.Printf("No cwskimmer.yaml found or error loading: %v", err)
		// Create a disabled config
		cwskimmerConfig = &CWSkimmerConfig{Enabled: false}
	} else {
		log.Printf("Loaded CW Skimmer configuration from cwskimmer.yaml (enabled: %v)", cwskimmerConfig.Enabled)
	}

	// The CW spot stores, for the telnet client or the skimmer's feed
	// (spot_delivery.go): their directories, and defaults when there is no
	// cwskimmer.yaml.
	prepareCWSkimmerStoreConfig(cwskimmerConfig, *configDir, cwskimmerLoaded)

	// Initialize CW Skimmer client: with its telnet connection, or, with
	// cwskimmer.yaml off, without one (stores and delivery only, for the
	// skimmer feed, which can be switched on at any time; Start does not
	// connect when cwskimmer.yaml is disabled).
	var cwSkimmer *CWSkimmerClient
	{
		// Get receiver location from admin config
		receiverLat := config.Admin.GPS.Lat
		receiverLon := config.Admin.GPS.Lon

		cwSkimmer = NewCWSkimmerClient(cwskimmerConfig, globalCTY, receiverLat, receiverLon, config.Receiver.MaxFreq())
		// With the skimmer's feed on, CW spots come from it alone: the telnet
		// connection is held off, even with cwskimmer.yaml enabled
		// (spot_delivery.go).
		cwSkimmer.SetFeedOnly(config.SkimmerFeedEnabled())

		// Initialize metrics tracker if enabled
		if cwskimmerConfig.MetricsLogEnabled {
			cwMetrics := NewCWSkimmerMetrics(
				cwskimmerConfig.MetricsLogEnabled,
				cwskimmerConfig.MetricsLogDataDir,
				cwskimmerConfig.MetricsLogIntervalSecs,
				cwskimmerConfig.MetricsSummaryDataDir,
			)
			cwSkimmer.SetMetrics(cwMetrics)
			if dbManager != nil {
				cwMetrics.SetDB(dbManager.DB(), dbManager.ReadDB())
			}
			cwMetrics.StartPeriodicTasks()
			log.Printf("CW Skimmer metrics logging enabled: dir=%s, interval=%ds",
				cwskimmerConfig.MetricsLogDataDir, cwskimmerConfig.MetricsLogIntervalSecs)

			// Start CW metrics updater for Prometheus if enabled
			if prometheusMetrics != nil {
				// Get context for graceful shutdown
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				prometheusMetrics.StartCWMetricsUpdater(ctx, cwMetrics)
			}
		}

		// Set Prometheus metrics if enabled
		if prometheusMetrics != nil {
			cwSkimmer.SetPrometheusMetrics(prometheusMetrics)
		}

		// Initialize spots logger if enabled
		if cwskimmerConfig.SpotsLogEnabled {
			spotsLogger, err := NewCWSkimmerSpotsLogger(cwskimmerConfig.SpotsLogDataDir, true)
			if err != nil {
				log.Printf("Warning: Failed to initialize CW Skimmer spots logger: %v", err)
			} else {
				cwSkimmer.SetSpotsLogger(spotsLogger)
				spotsLogger.SetDB(dbManager.DB())
				spotsLogger.SetReadDB(dbManager.ReadDB())
				defer spotsLogger.Close()
				log.Printf("CW Skimmer spots logging enabled to: %s", cwskimmerConfig.SpotsLogDataDir)
			}
		}

		// Initialize PSKReporter if enabled: for the telnet connection's spots
		// only, never for the skimmer feed's (the skimmer reports its own).
		// Made even while the feed holds the telnet connection off, so it is
		// there when the feed is switched off.
		if cwskimmerConfig.Enabled && cwskimmerConfig.PSKReporterEnabled {
			programName := fmt.Sprintf("%s %s", "UberSDR", Version)
			pskReporter, err := NewPSKReporter(
				cwskimmerConfig.PSKReporterCallsign,
				cwskimmerConfig.PSKReporterLocator,
				programName,
				cwskimmerConfig.PSKReporterAntenna,
			)
			if err != nil {
				log.Printf("Warning: Failed to initialize PSKReporter for CW Skimmer: %v", err)
			} else {
				if err := pskReporter.Connect(); err != nil {
					log.Printf("Warning: Failed to connect PSKReporter for CW Skimmer: %v", err)
				} else {
					cwSkimmer.SetPSKReporter(pskReporter)
					defer pskReporter.Stop()
					log.Printf("CW Skimmer PSKReporter enabled: callsign=%s, locator=%s",
						cwskimmerConfig.PSKReporterCallsign, cwskimmerConfig.PSKReporterLocator)
				}
			}
		}

		// Register spot handler for logging
		cwSkimmer.OnSpot(func(spot CWSkimmerSpot) {
			// Spot logging removed
		})

		if err := cwSkimmer.Start(); err != nil {
			log.Printf("Warning: Failed to start CW Skimmer client: %v", err)
		} else {
			defer cwSkimmer.Stop()
		}
	}

	// Initialize space weather monitor
	// Resolve DataDir for the historical CSV importer (db_import.go).
	// DataDir points to old CSV files that may need to be imported into the DB.
	if config.SpaceWeather.DataDir == "" {
		config.SpaceWeather.DataDir = *configDir + "/spaceweather"
	} else if !strings.HasPrefix(config.SpaceWeather.DataDir, "/") {
		config.SpaceWeather.DataDir = *configDir + "/" + config.SpaceWeather.DataDir
	}

	spaceWeatherMonitor, err := NewSpaceWeatherMonitor(&config.SpaceWeather, prometheusMetrics)
	if err != nil {
		log.Fatalf("Failed to initialize space weather monitor: %v", err)
	}
	// Must be set before Start() — geomagnetic activity is weighted by the
	// receiver's geomagnetic latitude, and Start() fetches immediately.
	spaceWeatherMonitor.SetLocation(config.Admin.GPS.Lat, config.Admin.GPS.Lon)
	if err := spaceWeatherMonitor.Start(); err != nil {
		log.Printf("Warning: Failed to start space weather monitor: %v", err)
	}
	defer spaceWeatherMonitor.Stop()
	spaceWeatherMonitor.SetDB(dbManager.DB())
	spaceWeatherMonitor.SetReadDB(dbManager.ReadDB())

	// Poll the whisper host's GPU statistics endpoint (whisper.gpu_stats).
	// Only runs while whisper is enabled; nothing consumes the data yet.
	gpuStatsMonitor := NewGPUStatsMonitor(config.GetWhisperGPUStatsURL())
	globalGPUStats = gpuStatsMonitor
	gpuStatsMonitor.Start()
	defer gpuStatsMonitor.Stop()

	// Initialize EiBi shortwave broadcast schedule
	eibiSchedule := NewEiBiSchedule(&config.EiBi)
	if err := eibiSchedule.Start(); err != nil {
		log.Printf("Warning: Failed to start EiBi schedule: %v", err)
	}
	defer eibiSchedule.Stop()

	// Initialize the DRM broadcast schedule (fed to the DRM decoder panel)
	drmSchedule := NewDRMSchedule(&config.DRMExtension)
	if err := drmSchedule.Start(); err != nil {
		log.Printf("Warning: Failed to start DRM schedule: %v", err)
	}
	defer drmSchedule.Stop()

	// Initialize the Announced DX Operations calendar (NG3K ADXO)
	dxpeditions := NewDXpeditions(config)
	if err := dxpeditions.Start(); err != nil {
		log.Printf("Warning: Failed to start DXpedition calendar: %v", err)
	}
	defer dxpeditions.Stop()

	// Initialize MCP server if enabled
	var mcpServer *MCPServer
	if config.MCP.Enabled {
		mcpServer = NewMCPServer(sessions, spaceWeatherMonitor, noiseFloorMonitor, multiDecoder, config, ipBanManager, geoIPService, nil, cwskimmerConfig, nil, nil, freqRefMonitor)
		log.Printf("MCP server initialized (endpoint: /api/mcp)")
	}

	// Start MQTT publisher if enabled (after space weather monitor is initialized).
	// This is independent of Prometheus — mqttPublisher may be non-nil even when
	// prometheusMetrics is nil.
	if config.MQTT.Enabled && config.MQTT.Broker != "" {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		log.Printf("Starting MQTT publisher: Broker=%s, Topic=%s, Interval=%ds",
			config.MQTT.Broker, config.MQTT.TopicPrefix, config.MQTT.PublishInterval)

		pub, err := NewMQTTPublisher(&config.MQTT, prometheusMetrics, noiseFloorMonitor, spaceWeatherMonitor)
		if err != nil {
			log.Printf("Warning: Failed to start MQTT publisher: %v", err)
		} else {
			mqttPublisher = pub
			go mqttPublisher.StartPublisher(ctx, config)
			// Also wire into prometheusMetrics so Prometheus-aware publishing works
			if prometheusMetrics != nil {
				prometheusMetrics.mqttPublisher = mqttPublisher
			}
		}
	}

	// Resolve DataDir for the historical CSV importer (db_import.go).
	if config.Chat.DataDir == "" {
		config.Chat.DataDir = *configDir + "/chat"
	} else if !strings.HasPrefix(config.Chat.DataDir, "/") {
		config.Chat.DataDir = *configDir + "/" + config.Chat.DataDir
	}

	// Start historical DB backfill — runs in background, only when a table is empty.
	// Placed here because config.Chat.DataDir (the last data dir to be resolved) is
	// set just above. All other dirs (noise_floor, spots, cw_spots, sessions,
	// space_weather, decoder/cw metrics) were resolved earlier in main().
	// Root of the WSPR/PSK/RBN stats JSONL tree — same value StatsLogger is
	// constructed with further down; declared here so the importer can see it.
	statsLogDir := *configDir + "/stats"

	dbImporter := &DBImporter{
		db:                dbManager.DB(),
		StatsDir:          statsLogDir,
		ChatDir:           config.Chat.DataDir,
		NoiseFloorDir:     config.NoiseFloor.DataDir,
		SpotsDir:          config.Decoder.SpotsLogDataDir,
		CWSpotsDir:        cwskimmerConfig.SpotsLogDataDir,
		SpaceWeatherDir:   config.SpaceWeather.DataDir,
		DecoderMetricsDir: config.Decoder.MetricsLogDataDir,
		CWMetricsDir:      cwskimmerConfig.MetricsLogDataDir,
		DecoderSummaryDir: config.Decoder.MetricsSummaryDataDir,
		CWSummaryDir:      cwskimmerConfig.MetricsSummaryDataDir,
		SummaryHooks:      make(map[string]SummaryImportHook),
	}
	// Let the summary aggregators suspend persistence while their tables are
	// backfilled, so live aggregation cannot overwrite the historical rows.
	if multiDecoder != nil && multiDecoder.summaryAggregator != nil {
		dbImporter.SummaryHooks["decoder_metrics_summary"] = multiDecoder.summaryAggregator
	}
	if cwSkimmer != nil && cwSkimmer.metrics != nil && cwSkimmer.metrics.summaryAggregator != nil {
		dbImporter.SummaryHooks["cw_metrics_summary"] = cwSkimmer.metrics.summaryAggregator
	}
	dbImporter.RunImportIfEmpty(mainCtx)

	// Initialize DX cluster WebSocket handler
	// Pass receiver locator from decoder config for distance/bearing calculation
	receiverLocator := ""
	if config.Decoder.Enabled {
		receiverLocator = config.Decoder.ReceiverLocator
	}
	dxClusterWsHandler := NewDXClusterWebSocketHandler(dxCluster, sessions, ipBanManager, prometheusMetrics, mqttPublisher, receiverLocator, config.Chat, &config.Admin)
	dxClusterWsHandler.SetDB(dbManager.DB())
	dxClusterWsHandler.SetReadDB(dbManager.ReadDB())
	if dxClusterWsHandler.chatManager != nil {
		dxClusterWsHandler.chatManager.SetModerationStore(chatModerationStore)
	}

	// Initialize FreeDV Reporter activity monitor (view-only connection to qso.freedv.org)
	if config.FreeDVReporter.Enabled {
		store := NewFreeDVReporterStore()
		dxClusterWsHandler.SetFreeDVReporterStore(store)

		client := NewFreeDVReporterClient(config.FreeDVReporter.URI, FreeDVReporterCallbacks{
			OnConnect: func() {
				// Nothing extra needed — snapshot is served on subscribe
			},
			OnDisconnect: func() {
				// Clear stale data so clients don't see a frozen list after reconnect
				store.Clear()
				dxClusterWsHandler.BroadcastFreeDVActivity("disconnected", nil, "")
			},
			OnNewConnection: func(user FreeDVReporterUser) {
				EnrichFreeDVUser(&user, receiverLocator, globalCTY)
				store.AddOrUpdate(user)
				u, _ := store.Get(user.SID)
				dxClusterWsHandler.BroadcastFreeDVActivity("new_connection", &u, "")
			},
			OnRemoveConnection: func(sid string) {
				store.Remove(sid)
				dxClusterWsHandler.BroadcastFreeDVActivity("remove_connection", nil, sid)
			},
			OnFrequencyChange: func(sid string, freqHz uint64, sideband string) {
				store.UpdateFrequency(sid, freqHz, sideband)
				if u, ok := store.Get(sid); ok {
					dxClusterWsHandler.BroadcastFreeDVActivity("freq_change", &u, "")
				}
			},
			OnTxReport: func(sid string, mode string, transmitting bool, lastTx string) {
				store.UpdateTx(sid, mode, transmitting, lastTx)
				if u, ok := store.Get(sid); ok {
					dxClusterWsHandler.BroadcastFreeDVActivity("tx_report", &u, "")
				}
			},
			OnRxReport: func(sid string, receivedCallsign string, snr float32, mode string) {
				store.UpdateRx(sid, receivedCallsign, snr, mode)
				if u, ok := store.Get(sid); ok {
					dxClusterWsHandler.BroadcastFreeDVActivity("rx_report", &u, "")
				}
			},
			OnMessageUpdate: func(sid string, message string) {
				store.UpdateMessage(sid, message)
				if u, ok := store.Get(sid); ok {
					dxClusterWsHandler.BroadcastFreeDVActivity("message_update", &u, "")
				}
			},
		})
		client.Start()
		defer client.Stop()
		log.Printf("FreeDV Reporter: Activity monitor started (URI: %s, reconnect: %ds)",
			config.FreeDVReporter.URI, config.FreeDVReporter.ReconnectDelay)
	} else {
		log.Printf("FreeDV Reporter: Activity monitor disabled")
	}

	// Initialize audio extension manager
	audioExtensionRegistry := NewAudioExtensionRegistry()

	// Register audio extensions
	wefaxInfo := wefax.GetInfo()

	// Create wrapper factory that converts between main and wefax types
	wefaxFactoryWrapper := func(audioParams AudioExtensionParams, extensionParams map[string]interface{}) (AudioExtension, error) {
		// Convert main AudioExtensionParams to wefax AudioExtensionParams
		wefaxParams := wefax.AudioExtensionParams{
			SampleRate:    audioParams.SampleRate,
			Channels:      audioParams.Channels,
			BitsPerSample: audioParams.BitsPerSample,
		}

		// Call wefax factory
		wefaxExt, err := wefax.Factory(wefaxParams, extensionParams)
		if err != nil {
			return nil, err
		}

		// Wrap the wefax extension to implement main AudioExtension interface
		return &wefaxExtensionWrapper{ext: wefaxExt}, nil
	}

	audioExtensionRegistry.Register(
		"wefax",
		wefaxFactoryWrapper,
		AudioExtensionInfo{
			Name:        wefaxInfo["name"].(string),
			Description: wefaxInfo["description"].(string),
			Version:     wefaxInfo["version"].(string),
		},
	)
	log.Printf("Registered audio extension: wefax v%s", wefaxInfo["version"].(string))

	// Register NAVTEX extension
	navtexInfo := navtex.GetInfo()

	navtexFactoryWrapper := func(audioParams AudioExtensionParams, extensionParams map[string]interface{}) (AudioExtension, error) {
		navtexParams := navtex.AudioExtensionParams{
			SampleRate:    audioParams.SampleRate,
			Channels:      audioParams.Channels,
			BitsPerSample: audioParams.BitsPerSample,
		}

		navtexExt, err := navtex.Factory(navtexParams, extensionParams)
		if err != nil {
			return nil, err
		}

		return &navtexExtensionWrapper{ext: navtexExt}, nil
	}

	audioExtensionRegistry.Register(
		"navtex",
		navtexFactoryWrapper,
		AudioExtensionInfo{
			Name:        navtexInfo["name"].(string),
			Description: navtexInfo["description"].(string),
			Version:     navtexInfo["version"].(string),
		},
	)
	log.Printf("Registered audio extension: navtex v%s", navtexInfo["version"].(string))

	// Register Olivia extension
	oliviaInfo := olivia.GetInfo()

	oliviaFactoryWrapper := func(audioParams AudioExtensionParams, extensionParams map[string]interface{}) (AudioExtension, error) {
		oliviaParams := olivia.AudioExtensionParams{
			SampleRate:    audioParams.SampleRate,
			Channels:      audioParams.Channels,
			BitsPerSample: audioParams.BitsPerSample,
		}

		oliviaExt, err := olivia.Factory(oliviaParams, extensionParams)
		if err != nil {
			return nil, err
		}

		return &oliviaExtensionWrapper{ext: oliviaExt}, nil
	}

	audioExtensionRegistry.Register(
		"olivia",
		oliviaFactoryWrapper,
		AudioExtensionInfo{
			Name:        oliviaInfo["name"].(string),
			Description: oliviaInfo["description"].(string),
			Version:     oliviaInfo["version"].(string),
		},
	)
	log.Printf("Registered audio extension: olivia v%s", oliviaInfo["version"].(string))

	// Register FSK extension
	fskInfo := fsk.GetInfo()

	fskFactoryWrapper := func(audioParams AudioExtensionParams, extensionParams map[string]interface{}) (AudioExtension, error) {
		fskParams := fsk.AudioExtensionParams{
			SampleRate:    audioParams.SampleRate,
			Channels:      audioParams.Channels,
			BitsPerSample: audioParams.BitsPerSample,
		}

		fskExt, err := fsk.Factory(fskParams, extensionParams)
		if err != nil {
			return nil, err
		}

		return &fskExtensionWrapper{ext: fskExt}, nil
	}

	audioExtensionRegistry.Register(
		"fsk",
		fskFactoryWrapper,
		AudioExtensionInfo{
			Name:        fskInfo["name"].(string),
			Description: fskInfo["description"].(string),
			Version:     fskInfo["version"].(string),
		},
	)
	log.Printf("Registered audio extension: fsk v%s", fskInfo["version"].(string))

	// Register SSTV extension
	sstvInfo := sstv.GetInfo()

	sstvFactoryWrapper := func(audioParams AudioExtensionParams, extensionParams map[string]interface{}) (AudioExtension, error) {
		sstvParams := sstv.AudioExtensionParams{
			SampleRate:    audioParams.SampleRate,
			Channels:      audioParams.Channels,
			BitsPerSample: audioParams.BitsPerSample,
		}

		sstvExt, err := sstv.Factory(sstvParams, extensionParams)
		if err != nil {
			return nil, err
		}

		return &sstvExtensionWrapper{ext: sstvExt}, nil
	}

	audioExtensionRegistry.Register(
		"sstv",
		sstvFactoryWrapper,
		AudioExtensionInfo{
			Name:        sstvInfo["name"].(string),
			Description: sstvInfo["description"].(string),
			Version:     sstvInfo["version"].(string),
		},
	)
	log.Printf("Registered audio extension: sstv v%s", sstvInfo["version"].(string))

	// Register FT8 extension
	ft8Info := ft8.GetInfo()

	ft8FactoryWrapper := func(audioParams AudioExtensionParams, extensionParams map[string]interface{}) (AudioExtension, error) {
		ft8Params := ft8.AudioExtensionParams{
			SampleRate:    audioParams.SampleRate,
			Channels:      audioParams.Channels,
			BitsPerSample: audioParams.BitsPerSample,
		}

		ft8Ext, err := ft8.Factory(ft8Params, extensionParams)
		if err != nil {
			return nil, err
		}

		return &ft8ExtensionWrapper{ext: ft8Ext}, nil
	}

	audioExtensionRegistry.Register(
		"ft8",
		ft8FactoryWrapper,
		AudioExtensionInfo{
			Name:        ft8Info["name"].(string),
			Description: ft8Info["description"].(string),
			Version:     ft8Info["version"].(string),
		},
	)
	log.Printf("Registered audio extension: ft8 v%s", ft8Info["version"].(string))

	// Register Morse extension
	morseInfo := morse.GetInfo()

	morseFactoryWrapper := func(audioParams AudioExtensionParams, extensionParams map[string]interface{}) (AudioExtension, error) {
		morseParams := morse.AudioExtensionParams{
			SampleRate:    audioParams.SampleRate,
			Channels:      audioParams.Channels,
			BitsPerSample: audioParams.BitsPerSample,
		}

		morseExt, err := morse.Factory(morseParams, extensionParams)
		if err != nil {
			return nil, err
		}

		return &morseExtensionWrapper{ext: morseExt}, nil
	}

	audioExtensionRegistry.Register(
		"morse",
		morseFactoryWrapper,
		AudioExtensionInfo{
			Name:        morseInfo["name"].(string),
			Description: morseInfo["description"].(string),
			Version:     morseInfo["version"].(string),
		},
	)
	log.Printf("Registered audio extension: morse v%s", morseInfo["version"].(string))

	// Register Clock extension
	clockInfo := clock.GetInfo()

	clockFactoryWrapper := func(audioParams AudioExtensionParams, extensionParams map[string]interface{}) (AudioExtension, error) {
		clockParams := clock.AudioExtensionParams{
			SampleRate:    audioParams.SampleRate,
			Channels:      audioParams.Channels,
			BitsPerSample: audioParams.BitsPerSample,
		}

		clockExt, err := clock.Factory(clockParams, extensionParams)
		if err != nil {
			return nil, err
		}

		return &clockExtensionWrapper{ext: clockExt}, nil
	}

	audioExtensionRegistry.Register(
		"clock",
		clockFactoryWrapper,
		AudioExtensionInfo{
			Name:        clockInfo["name"].(string),
			Description: clockInfo["description"].(string),
			Version:     clockInfo["version"].(string),
		},
	)
	log.Printf("Registered audio extension: clock v%s", clockInfo["version"].(string))

	// Register Whisper extension
	// Set global config for whisper package to access configuration
	whisper.GlobalConfigProvider = &whisper.ConfigProvider{
		Enabled:           config.Whisper.Enabled,
		ServerURL:         config.Whisper.ServerURL,
		Model:             config.Whisper.Model,
		InitialPrompt:     config.Whisper.InitialPrompt,
		InstanceUUID:      config.InstanceReporting.InstanceUUID,
		MaxUsers:          config.Whisper.MaxUsers,
		LibreTranslateURL: config.Whisper.LibreTranslateURL,
		SummaryURL:        config.Whisper.SummaryURL,
		Task:              config.Whisper.Task,
		ASRLanguage:       config.Whisper.ASRLanguage,
		VADThreshold:      config.Whisper.VADThreshold,
		AllowClientParams: config.Whisper.AllowClientParams,

		TrustedContainersOnly: config.Whisper.TrustedContainersOnly,
	}
	whisperInfo := whisper.GetInfo()

	if len(config.Whisper.TrustedContainers) > 0 {
		log.Printf("Whisper trusted containers %v: client params always allowed, max_users bypassed", config.Whisper.TrustedContainers)
	}
	if config.Whisper.Enabled && config.Whisper.TrustedContainersOnly {
		if len(config.Whisper.TrustedContainers) > 0 {
			log.Printf("Whisper restricted to trusted containers %v: attaches from all other clients are rejected", config.Whisper.TrustedContainers)
		} else {
			log.Printf("WARNING: whisper.trusted_containers_only is set but whisper.trusted_containers is empty — every whisper attach will be rejected")
		}
	}

	whisperFactoryWrapper := func(audioParams AudioExtensionParams, extensionParams map[string]interface{}) (AudioExtension, error) {
		whisperParams := whisper.AudioExtensionParams{
			SampleRate:    audioParams.SampleRate,
			Channels:      audioParams.Channels,
			BitsPerSample: audioParams.BitsPerSample,
		}

		// Match the attaching session's RAW source IP (injected by the extension
		// manager) against whisper.trusted_containers.  Uses IsContainerIP
		// (name→IP map) rather than IsTrustedProxy, so being listed here grants
		// only the whisper privileges and never X-Real-IP spoofing rights.
		// The key is always written — even when empty — so a client cannot forge
		// it by putting "trusted_container" in its own attach params.
		trustedContainer := ""
		if sourceIP, ok := extensionParams["source_ip"].(string); ok && sourceIP != "" {
			for _, name := range config.Whisper.TrustedContainers {
				if name != "" && config.Server.IsContainerIP(sourceIP, name) {
					trustedContainer = name
					break
				}
			}
		}
		extensionParams["trusted_container"] = trustedContainer

		whisperExt, err := whisper.Factory(whisperParams, extensionParams)
		if err != nil {
			return nil, err
		}

		return &whisperExtensionWrapper{ext: whisperExt}, nil
	}

	audioExtensionRegistry.Register(
		"whisper",
		whisperFactoryWrapper,
		AudioExtensionInfo{
			Name:        whisperInfo["name"].(string),
			Description: whisperInfo["description"].(string),
			Version:     whisperInfo["version"].(string),
		},
	)
	log.Printf("Registered audio extension: whisper v%s", whisperInfo["version"].(string))

	// Register Sound Modem extension
	// enabled defaults to true — only skip registration if explicitly set to false in config.
	// config.SoundModem.Enabled is *bool: nil = not set = enabled, false = explicitly disabled.
	soundmodemEnabled := config.SoundModem.Enabled == nil || *config.SoundModem.Enabled
	if soundmodemEnabled {
		soundmodemMaxUsers := config.SoundModem.MaxUsers
		if soundmodemMaxUsers == 0 {
			soundmodemMaxUsers = 5 // default: 5 concurrent users
		}
		soundmodem.GlobalCfg = &soundmodem.GlobalConfig{
			MaxUsers: soundmodemMaxUsers,
		}
		soundmodemInfo := soundmodem.GetInfo()

		soundmodemFactoryWrapper := func(audioParams AudioExtensionParams, extensionParams map[string]interface{}) (AudioExtension, error) {
			smParams := soundmodem.AudioExtensionParams{
				SampleRate:    audioParams.SampleRate,
				Channels:      audioParams.Channels,
				BitsPerSample: audioParams.BitsPerSample,
			}

			smExt, err := soundmodem.Factory(smParams, extensionParams)
			if err != nil {
				return nil, err
			}

			return &soundmodemExtensionWrapper{ext: smExt}, nil
		}

		audioExtensionRegistry.Register(
			"soundmodem",
			soundmodemFactoryWrapper,
			AudioExtensionInfo{
				Name:        soundmodemInfo["name"].(string),
				Description: soundmodemInfo["description"].(string),
				Version:     soundmodemInfo["version"].(string),
			},
		)
		log.Printf("Registered audio extension: soundmodem v%s", soundmodemInfo["version"].(string))
	} else {
		log.Printf("Sound Modem extension disabled (soundmodem_extension.enabled: false)")
	}

	// Register FreeDV extension
	// Callsign and locator come from the instance config; the frontend only provides freq_hz
	freedvMaxUsers := config.FreeDVExtension.MaxUsers
	if freedvMaxUsers == 0 {
		freedvMaxUsers = 10 // default: 10 concurrent users
	}
	freedv.GlobalConfig = &freedv.GlobalConfigProvider{
		Callsign:       config.Admin.Callsign,
		Locator:        latLonToGridSquare(config.Admin.GPS.Lat, config.Admin.GPS.Lon),
		MaxUsers:       freedvMaxUsers,
		MaxFrequencyHz: int(config.Receiver.MaxFreq()),
		OpusBitrate:    config.Audio.Opus.Bitrate,
		OpusComplexity: config.Audio.Opus.Complexity,
	}
	freedvInfo := freedv.GetInfo()

	freedvFactoryWrapper := func(audioParams AudioExtensionParams, extensionParams map[string]interface{}) (AudioExtension, error) {
		freedvParams := freedv.AudioExtensionParams{
			SampleRate:    audioParams.SampleRate,
			Channels:      audioParams.Channels,
			BitsPerSample: audioParams.BitsPerSample,
		}

		freedvExt, err := freedv.Factory(freedvParams, extensionParams)
		if err != nil {
			return nil, err
		}

		return &freedvExtensionWrapper{ext: freedvExt}, nil
	}

	audioExtensionRegistry.Register(
		"freedv",
		freedvFactoryWrapper,
		AudioExtensionInfo{
			Name:        freedvInfo["name"].(string),
			Description: freedvInfo["description"].(string),
			Version:     freedvInfo["version"].(string),
		},
	)
	log.Printf("Registered audio extension: freedv v%s", freedvInfo["version"].(string))

	// Register DRM extension
	// Each user spawns a Dream OFDM decoder, so the same concurrency cap the
	// other subprocess extensions use applies here too.
	drmMaxUsers := config.DRMExtension.MaxUsers
	if drmMaxUsers == 0 {
		drmMaxUsers = 5 // default: 5 concurrent users — heavier than FreeDV
	}
	drm.GlobalConfig = &drm.GlobalConfigProvider{
		MaxUsers:       drmMaxUsers,
		OpusBitrate:    config.Audio.Opus.Bitrate,
		OpusComplexity: config.Audio.Opus.Complexity,
	}
	drmInfo := drm.GetInfo()

	drmFactoryWrapper := func(audioParams AudioExtensionParams, extensionParams map[string]interface{}) (AudioExtension, error) {
		drmParams := drm.AudioExtensionParams{
			SampleRate:    audioParams.SampleRate,
			Channels:      audioParams.Channels,
			BitsPerSample: audioParams.BitsPerSample,
		}

		drmExt, err := drm.Factory(drmParams, extensionParams)
		if err != nil {
			return nil, err
		}

		return &drmExtensionWrapper{ext: drmExt}, nil
	}

	audioExtensionRegistry.Register(
		"drm",
		drmFactoryWrapper,
		AudioExtensionInfo{
			Name:        drmInfo["name"].(string),
			Description: drmInfo["description"].(string),
			Version:     drmInfo["version"].(string),
		},
	)
	log.Printf("Registered audio extension: drm v%s", drmInfo["version"].(string))

	// Register HD Radio extension. It is given a private iq48 channel of its
	// own on the listener's frequency (PrivateIQ), so the listener stays in
	// their own mode and is never sent the IQ; see private_iq_channel.go.
	hdradioMaxUsers := config.HDRadioExtension.MaxUsers
	if hdradioMaxUsers == 0 {
		hdradioMaxUsers = 10 // default: nrsc5 on AM is light
	}
	hdradio.GlobalConfig = &hdradio.GlobalConfigProvider{MaxUsers: hdradioMaxUsers}
	hdradioInfo := hdradio.GetInfo()

	hdradioFactoryWrapper := func(audioParams AudioExtensionParams, extensionParams map[string]interface{}) (AudioExtension, error) {
		ext, err := hdradio.Factory(hdradio.AudioExtensionParams{
			SampleRate:    audioParams.SampleRate,
			Channels:      audioParams.Channels,
			BitsPerSample: audioParams.BitsPerSample,
		}, extensionParams)
		if err != nil {
			return nil, err
		}
		return &hdradioExtensionWrapper{ext: ext}, nil
	}

	audioExtensionRegistry.Register(
		"hdradio",
		hdradioFactoryWrapper,
		AudioExtensionInfo{
			Name:        hdradioInfo["name"].(string),
			Description: hdradioInfo["description"].(string),
			Version:     hdradioInfo["version"].(string),
			PrivateIQ:   "iq48",
			DisplayName: "HD Radio",
			// As FreeDV's: a listener restarting it in a loop would start a
			// subprocess and a radiod channel each time.
			RestartCooldown: 2 * time.Second,
		},
	)
	log.Printf("Registered audio extension: hdradio v%s", hdradioInfo["version"].(string))

	// Create audio extension manager (pass receiver locator and CTY database for enrichment)
	audioExtensionManager := NewAudioExtensionManager(dxClusterWsHandler, sessions, audioExtensionRegistry, receiverLocator, globalCTY)
	dxClusterWsHandler.audioExtensionManager = audioExtensionManager
	log.Printf("Audio extension manager initialized (ready for extensions, receiver: %s)", receiverLocator)

	// Connect DX cluster websocket handler to session manager for throughput tracking
	sessions.SetDXClusterWebSocketHandler(dxClusterWsHandler)

	// Update MCP server with dxClusterWsHandler, instanceReporter, and rotctlHandler now that they're initialized
	if mcpServer != nil {
		mcpServer.dxClusterWsHandler = dxClusterWsHandler
	}

	// Create SSE hubs for real-time admin feeds
	decoderSSEHub := NewDecoderSSEHub()
	cwSkimmerSSEHub := NewCWSkimmerSSEHub()
	dxClusterSSEHub := NewDXClusterSSEHub()
	if config.DXCluster.Enabled {
		dxClusterSSEHub.SetEnabled(true)
	}

	// Register CW Skimmer spot handler to broadcast via websocket, MQTT, and SSE
	if cwSkimmer != nil {
		cwSkimmerSSEHub.SetEnabled(true)
		cwSkimmer.OnSpot(func(spot CWSkimmerSpot) {
			// Broadcast to websocket clients
			dxClusterWsHandler.BroadcastCWSpot(spot)

			// Publish to MQTT if enabled
			if mqttPublisher != nil {
				mqttPublisher.PublishCWSpot(spot)
			}

			// Broadcast to SSE clients
			cwSkimmerSSEHub.Broadcast(spot)

			// Publish to notification manager
			notifManager.Publish(newCWSpotEvent(spot))
		})
	}

	// Register DX spot handler for logging and SSE broadcast
	dxCluster.OnSpot(func(spot DXSpot) {
		// Spot logging removed

		// Publish to notification manager
		notifManager.Publish(newDXSpotEvent(spot))

		// Broadcast to SSE clients
		dxClusterSSEHub.Broadcast(spot)
	})

	// Initialize WSJT-X UDP broadcaster if enabled
	var wsjtxBroadcaster *WSJTXUDPBroadcaster
	// The local decoders' and the skimmer feed's decodes alike (decoder.yaml's
	// wsjtx_udp settings, read even with its decoders off). Started whatever
	// the feed's state, which can change without a restart.
	if config.Decoder.WSJTXUDPEnabled {
		wsjtxBroadcaster = NewWSJTXUDPBroadcaster(
			config.Decoder.WSJTXUDPHost,
			config.Decoder.WSJTXUDPPort,
			config.Decoder.WSJTXUDPClientID,
			config.Decoder.WSJTXUDPEnabledModes,
		)
		if err := wsjtxBroadcaster.Start(); err != nil {
			log.Printf("Warning: Failed to start WSJT-X UDP broadcaster: %v", err)
			wsjtxBroadcaster = nil
		} else {
			log.Printf("WSJT-X UDP broadcaster started: %s:%d (ID: %s, modes: %v)",
				config.Decoder.WSJTXUDPHost, config.Decoder.WSJTXUDPPort,
				config.Decoder.WSJTXUDPClientID, config.Decoder.WSJTXUDPEnabledModes)
			defer wsjtxBroadcaster.Stop()
		}
	}

	// Start multi-decoder and register callback for digital spots
	if multiDecoder != nil {
		if err := multiDecoder.Start(); err != nil {
			log.Printf("Warning: Failed to start multi-decoder: %v", err)
			log.Printf("Multi-decoder will be disabled. Server will continue without decoder functionality.")
			multiDecoder = nil
		} else {
			decoderSSEHub.SetEnabled(true)
			// Register callback to broadcast digital spots via websocket, MQTT, and SSE
			multiDecoder.OnDecode(func(decode DecodeInfo) {
				// Broadcast to websocket clients
				dxClusterWsHandler.BroadcastDigitalSpot(decode)

				// Publish to MQTT if enabled
				if mqttPublisher != nil {
					// Determine band name from frequency using the same logic as DX cluster
					bandName := frequencyToBand(float64(decode.Frequency))
					mqttPublisher.PublishDigitalDecode(decode, bandName)
				}

				// Broadcast to WSJT-X UDP if enabled and mode is enabled
				if wsjtxBroadcaster != nil && wsjtxBroadcaster.IsModeEnabled(decode.Mode) {
					if decode.IsWSPR {
						wsjtxBroadcaster.SendWSPRDecode(&decode) //nolint:errcheck
					} else {
						wsjtxBroadcaster.SendDecode(&decode) //nolint:errcheck
					}
				}

				// Broadcast to SSE clients
				decoderSSEHub.Broadcast(decode)

				// Publish to notification manager
				notifManager.Publish(newDigitalDecodeEvent(decode))
			})
			defer multiDecoder.Stop()
		}
	}

	// The skimmer addon's feed (skimmer_feed in config.yaml): its spots into
	// the decoder and CW deliveries above, after their handlers are
	// registered.  Never reported on: the skimmer reports its own.  The
	// client exists with the feed off too, to be switched on without a
	// restart (applySkimmerFeed).
	skimmerFeed := newSkimmerFeed(config, cwskimmerConfig, multiDecoder, cwSkimmer)
	defer skimmerFeed.Stop()

	// Initialize rate limiter manager
	rateLimiterManager := NewRateLimiterManager(config.Server.CmdRateLimit)
	log.Printf("Command rate limiting: %d commands/sec per channel (0 = unlimited)", config.Server.CmdRateLimit)

	// Initialize connection rate limiter
	connRateLimiter := NewIPConnectionRateLimiter(config.Server.ConnRateLimit)
	log.Printf("Connection rate limiting: %d connections/sec per IP (0 = unlimited)", config.Server.ConnRateLimit)

	// Initialize /connection endpoint rate limiter
	connectionEndpointRateLimiter := NewConnectionRateLimiter(config.Server.SessionsPerMinute)
	log.Printf("/connection endpoint rate limiting: %d requests/min per IP (0 = unlimited)", config.Server.SessionsPerMinute)

	// Initialize aggregate endpoint rate limiter (1 request per 5 seconds per IP)
	aggregateRateLimiter := NewAggregateRateLimiter()
	log.Printf("Aggregate endpoint rate limiting: 1 request per 5 seconds per IP")

	// Initialize FFT endpoint rate limiter (variable per endpoint; voice-activity: 4/sec, default: 1 per 2 seconds)
	fftRateLimiter := NewFFTRateLimiter()
	log.Printf("FFT endpoint rate limiting: voice-activity 4/sec, noise-analysis 2/sec, default 1 per 2 seconds per IP")

	// Initialize Summary endpoint rate limiter (10 requests per second per IP)
	summaryRateLimiter := NewSummaryRateLimiter()
	log.Printf("Summary endpoint rate limiting: 10 requests per second per IP")

	// Initialize space weather endpoint rate limiter
	spaceWeatherRateLimiter := NewSpaceWeatherRateLimiter()
	log.Printf("Space weather rate limiting: 1 req/sec (current), 1 req/2.5sec (history/dates/csv)")

	// Initialize weather endpoint rate limiter (1 req/sec per IP)
	weatherRateLimiter := NewWeatherRateLimiter()

	// Initialize session stats endpoint rate limiter (1 request per 3 seconds per IP)
	sessionStatsRateLimiter := NewSessionStatsRateLimiter()
	log.Printf("Session stats endpoint rate limiting: 1 request per 3 seconds per IP")

	// Initialize lookup endpoint rate limiter (per-UUID token bucket, configurable rate)
	var lookupRateLimiter *LookupRateLimiter
	if config.LookupServices.Enabled && config.LookupServices.RateLimitPerMinute > 0 {
		lookupRateLimiter = NewLookupRateLimiter(config.LookupServices.RateLimitPerMinute)
		log.Printf("Lookup endpoint rate limiting: %d requests/min per session UUID", config.LookupServices.RateLimitPerMinute)
	}

	// Initialize the trusted-container lookup rate limiter (keyed per container
	// name). Trusted addon containers (e.g. dxcluster) may call /api/lookup
	// without a session UUID; this bucket applies the configured per-container
	// rate independently of the per-UUID limiter above.
	var lookupContainerRateLimiter *LookupRateLimiter
	if config.LookupServices.Enabled && config.LookupServices.TrustedContainerRateLimit > 0 {
		lookupContainerRateLimiter = NewLookupRateLimiter(config.LookupServices.TrustedContainerRateLimit)
		if len(config.LookupServices.TrustedContainers) > 0 {
			log.Printf("Lookup endpoint trusted containers %v: %d requests/min per container", config.LookupServices.TrustedContainers, config.LookupServices.TrustedContainerRateLimit)
		}
		if config.LookupServices.TrustAllAddonsEnabled() {
			log.Printf("Lookup endpoint trusts all enabled addons: %d requests/min per container", config.LookupServices.TrustedContainerRateLimit)
		}
	}
	if config.LookupServices.Enabled {
		for _, name := range config.LookupServices.TrustedContainers {
			if config.Server.IsProxyContainerName(name) {
				log.Printf("WARNING: lookup_services.trusted_containers lists proxy container %q — ignored, as it would grant UUID-free lookups to every client behind it", name)
			}
		}
	}

	// Initialize SSH proxy if enabled (declare before rate limiter cleanup goroutine)
	var sshProxy *SSHProxy
	if config.SSHProxy.Enabled != nil && *config.SSHProxy.Enabled {
		var err error
		sshProxy, err = NewSSHProxy(&config.SSHProxy)
		if err != nil {
			log.Printf("Warning: Failed to initialize SSH proxy: %v", err)
		} else {
			log.Printf("SSH terminal proxy initialized: /terminal -> http://%s:%d (rate limit: 100 req/min per IP)",
				config.SSHProxy.Host, config.SSHProxy.Port)
		}
	}

	// Initialize GPSDO proxy (Leo Bodnar LBE-1420 dashboard).
	// Always created so the /gpsdo/ route is registered at startup.
	// Visibility in the admin UI is determined at runtime by whether the
	// leobodnar container reports a non-empty device path (e.g. "/dev/hidraw0").
	gpsdoProxy := NewGPSDOProxy(&config.GPSDO)
	log.Printf("GPSDO proxy initialised: /gpsdo/ → http://%s:%d (SSE-aware, admin-only)",
		config.GPSDO.Host, config.GPSDO.Port)

	// GPSDOMonitor polls the leobodnar container every 30 s and caches the
	// snapshot so /api/description can include GPSDO status with zero added latency.
	gpsdoMonitor := NewGPSDOMonitor(config)
	gpsdoMonitor.Start()

	// Load addon proxies from addons.yaml (optional — missing file is not an error)
	addonsPath := "addons.yaml"
	if *configDir != "." {
		addonsPath = *configDir + "/addons.yaml"
	}
	addonsConfig, err := LoadAddonProxiesConfig(addonsPath)
	if err != nil {
		log.Printf("No addons.yaml found or error loading: %v", err)
		addonsConfig = &AddonProxiesConfig{}
	} else {
		enabled := 0
		for _, p := range addonsConfig.Proxies {
			if p.Enabled {
				enabled++
			}
		}
		log.Printf("Loaded addon proxies config from addons.yaml (%d defined, %d enabled)", len(addonsConfig.Proxies), enabled)
	}

	// Build enabled addon proxies (attach admin config for IP fallback)
	var addonProxies []*AddonProxy
	for i := range addonsConfig.Proxies {
		entry := &addonsConfig.Proxies[i]
		if !entry.Enabled {
			continue
		}
		entry.adminConfig = &config.Admin
		ap, err := NewAddonProxy(entry)
		if err != nil {
			log.Printf("Warning: Failed to initialize addon proxy %q: %v", entry.Name, err)
			continue
		}
		addonProxies = append(addonProxies, ap)
	}

	// Start periodic cleanup for rate limiters (every 5 minutes)
	go func() {
		ticker := time.NewTicker(5 * time.Minute)
		defer ticker.Stop()
		for range ticker.C {
			connRateLimiter.Cleanup()
			connectionEndpointRateLimiter.Cleanup()
			sessions.sessionCreateLimiter.Cleanup()
			aggregateRateLimiter.Cleanup()
			fftRateLimiter.Cleanup()
			spaceWeatherRateLimiter.Cleanup()
			summaryRateLimiter.Cleanup()
			sessionStatsRateLimiter.Cleanup()
			maidenheadRateLimiter.Cleanup()
			// Cleanup SSH proxy rate limiter if enabled
			if sshProxy != nil && sshProxy.rateLimiter != nil {
				sshProxy.rateLimiter.Cleanup()
			}
			// Cleanup addon proxy rate limiters
			for _, ap := range addonProxies {
				if ap.rateLimiter != nil {
					ap.rateLimiter.Cleanup()
				}
			}
		}
	}()

	// Initialize DSP gRPC connection if enabled.
	// A single *grpc.ClientConn is shared across all sessions; each session that
	// enables the insert opens its own ProcessAudio stream on this connection.
	var dspConn *grpc.ClientConn
	if config.DSP.Enabled {
		addr := config.DSP.Address
		if addr == "" {
			addr = "ubersdr-dsp:50051"
		}
		var dspErr error
		dspConn, dspErr = grpc.NewClient(addr, grpc.WithTransportCredentials(insecure.NewCredentials()))
		if dspErr != nil {
			log.Printf("Warning: failed to create DSP gRPC client (%s): %v — DSP insert will be unavailable", addr, dspErr)
			dspConn = nil
		} else {
			defer dspConn.Close()
			log.Printf("DSP gRPC client created (address: %s)", addr)
			// Pre-fetch the filter list so it is cached before the first client connects.
			go func() {
				resp := DSPGetFilters(dspConn)
				if resp != nil {
					log.Printf("DSP: %d filter(s) available", len(resp.Filters))
					for _, f := range resp.Filters {
						log.Printf("DSP:   %s — %s", f.Name, f.Description)
					}
				} else {
					log.Printf("DSP: container unreachable at startup (filter list unavailable) — will retry on first client request")
				}
			}()
		}
	} else {
		log.Printf("DSP noise reduction: disabled (set dsp.enabled: true in config to enable)")
	}

	// Initialize WebSocket handlers
	wsHandler := NewWebSocketHandler(sessions, audioReceiver, config, ipBanManager, rateLimiterManager, connRateLimiter, prometheusMetrics)
	wsHandler.dspConn = dspConn
	// spectrumWsHandler := NewSpectrumWebSocketHandler(spectrumManager) // Old static spectrum - DISABLED
	userSpectrumWsHandler := NewUserSpectrumWebSocketHandler(sessions, ipBanManager, rateLimiterManager, connRateLimiter, prometheusMetrics)                         // New per-user spectrum
	kiwiHandler := NewKiwiWebSocketHandler(sessions, audioReceiver, config, ipBanManager, rateLimiterManager, connRateLimiter, prometheusMetrics, noiseFloorMonitor) // KiwiSDR compatibility
	websdrHandler := NewWebSDRHandler(sessions, audioReceiver, config, ipBanManager, noiseFloorMonitor)                                                              // WebSDR compatibility

	// Periodically record SNR measurements into the KiwiSDR /snr history ring buffer.
	// The real KiwiSDR measures every snr_meas_interval_min minutes (default 10).
	// We use the same interval so the history fills at the same rate.
	if noiseFloorMonitor != nil && config.Server.EnableKiwiSDR {
		go func() {
			const snrMeasInterval = 10 * time.Minute
			// Take an initial reading shortly after startup so /snr is not empty.
			time.Sleep(30 * time.Second)
			kiwiHandler.RecordSNRMeasurement()
			ticker := time.NewTicker(snrMeasInterval)
			defer ticker.Stop()
			for range ticker.C {
				kiwiHandler.RecordSNRMeasurement()
			}
		}()
	}

	// Send startup report (non-blocking, runs regardless of instance_reporting.enabled)
	// This must be called after sessions is initialized but before HTTP server starts
	SendStartupReport(config, cwskimmerConfig, sessions, configPath, noiseFloorMonitor, freqRefMonitor, addonsConfig, frontendHistory)

	// Publish server startup notification (non-blocking)
	go notifManager.Publish(ServerStartupEvent{
		Version:   Version,
		Callsign:  config.Admin.Callsign,
		Name:      config.Admin.Name,
		StartTime: StartTime,
		Component: "startup",
	})

	// Register space weather update callback for notifications
	spaceWeatherMonitor.OnUpdate(func(newData, prevData *SpaceWeatherData) {
		if newData == nil {
			return
		}
		prevKIndex := 0
		prevSFI := 0.0
		if prevData != nil {
			prevKIndex = prevData.KIndex
			prevSFI = prevData.SolarFlux
		}
		notifManager.Publish(SpaceWeatherEvent{
			SFI:                newData.SolarFlux,
			KIndex:             newData.KIndex,
			KIndexStatus:       newData.KIndexStatus,
			AIndex:             newData.AIndex,
			SolarWindBz:        newData.SolarWindBz,
			PropagationQuality: newData.PropagationQuality,
			PreviousKIndex:     prevKIndex,
			PreviousSFI:        prevSFI,
		})
	})

	// Initialize instance reporter (before admin handler so it can be passed in)
	var instanceReporter *InstanceReporter
	if config.InstanceReporting.Enabled {
		instanceReporter = NewInstanceReporter(config, cwskimmerConfig, sessions, configPath)
	}

	// Initialize weather service — fetches weather from the instance reporter using
	// the private UUID. First fetch is 1 minute after startup, then every hour.
	weatherService := NewWeatherService(config)
	weatherService.Start()
	defer weatherService.Stop()

	// Set the DX cluster websocket handler in instance reporter for chat user count
	// This must be done after both are initialized
	if instanceReporter != nil && dxClusterWsHandler != nil {
		instanceReporter.SetDXClusterWebSocketHandler(dxClusterWsHandler)
	}

	// Set the noise floor monitor in instance reporter for SNR measurements
	// This must be done after both are initialized
	if instanceReporter != nil && noiseFloorMonitor != nil {
		instanceReporter.SetNoiseFloorMonitor(noiseFloorMonitor)
	}

	// Update MCP server with instanceReporter now that it's initialized
	if mcpServer != nil && instanceReporter != nil {
		mcpServer.instanceReporter = instanceReporter
	}

	// Initialize rotctl API handler if enabled (must be before admin handler)
	var rotctlHandler *RotctlAPIHandler
	var rotatorScheduler *RotatorScheduler
	if config.Rotctl.Enabled {
		var err error
		rotctlHandler, err = NewRotctlAPIHandler(&config.Rotctl)
		if err != nil {
			log.Printf("Warning: Failed to initialize rotctl API: %v", err)
			rotctlHandler = nil // Ensure it's nil
		} else {
			log.Printf("Rotctl API initialized (host: %s:%d)", config.Rotctl.Host, config.Rotctl.Port)

			// Initialize rotator scheduler if rotctl is working
			schedulerConfigPath := "rotator_schedule.yaml"
			if *configDir != "." {
				schedulerConfigPath = *configDir + "/rotator_schedule.yaml"
			}

			rotatorScheduler, err = NewRotatorScheduler(schedulerConfigPath, rotctlHandler.controller, config.Admin.GPS.Lat, config.Admin.GPS.Lon)
			if err != nil {
				log.Printf("Warning: Failed to initialize rotator scheduler: %v", err)
				rotatorScheduler = nil
			} else {
				// Start the scheduler (it will check if enabled in config)
				if err := rotatorScheduler.Start(); err != nil {
					log.Printf("Warning: Failed to start rotator scheduler: %v", err)
					rotatorScheduler = nil
				} else if rotatorScheduler != nil {
					defer rotatorScheduler.Stop()
				}
			}
		}
	}

	// Initialize antenna switch handler if enabled
	var antSwitchHandler *AntSwitchHandler
	var antSwitchScheduler *AntSwitchScheduler
	if config.AntSwitch.Enabled {
		var err error
		antSwitchHandler, err = NewAntSwitchHandler(&config.AntSwitch)
		if err != nil {
			log.Printf("Warning: Failed to initialize antenna switch API: %v", err)
			antSwitchHandler = nil
		} else {
			log.Printf("Antenna switch API initialized (backend: %s url: %s)", config.AntSwitch.BackendType, config.AntSwitch.DeviceURL)

			// Register notification callback for antenna switch changes
			antSwitchHandler.OnChange(func(entry AntSwitchLogEntry) {
				notifManager.Publish(newAntennaSwitchEvent(entry))
			})

			// Initialize ant switch scheduler
			antSwitchSchedulerPath := "ant_switch_schedule.yaml"
			if *configDir != "." {
				antSwitchSchedulerPath = *configDir + "/ant_switch_schedule.yaml"
			}
			antSwitchScheduler, err = NewAntSwitchScheduler(antSwitchSchedulerPath, antSwitchHandler, config.Admin.GPS.Lat, config.Admin.GPS.Lon)
			if err != nil {
				log.Printf("Warning: Failed to initialize ant switch scheduler: %v", err)
				antSwitchScheduler = nil
			} else {
				if err := antSwitchScheduler.Start(); err != nil {
					log.Printf("Warning: Failed to start ant switch scheduler: %v", err)
					antSwitchScheduler = nil
				} else if antSwitchScheduler != nil {
					defer antSwitchScheduler.Stop()
				}
			}
		}
	}

	// Set the rotctl handler in instance reporter for rotator information
	// This must be done after both are initialized
	if instanceReporter != nil && rotctlHandler != nil {
		instanceReporter.SetRotctlHandler(rotctlHandler)
	}
	if instanceReporter != nil && antSwitchHandler != nil {
		instanceReporter.SetAntSwitchHandler(antSwitchHandler)
	}

	// Wire rotator and antenna switch handlers into the notification manager so
	// that the /rotator and /switch Telegram bot commands can report their state.
	if rotctlHandler != nil {
		notifManager.SetRotctlHandler(rotctlHandler)
	}
	if antSwitchHandler != nil {
		notifManager.SetAntSwitchHandler(antSwitchHandler)
	}
	// Wire noise floor monitor so the /bands Telegram bot command can report
	// per-band FT8 SNR and quality labels.
	if noiseFloorMonitor != nil {
		notifManager.SetNoiseFloorMonitor(noiseFloorMonitor)
	}
	// Wire space weather monitor so the /space Telegram bot command can report
	// current solar conditions and forecast.
	if spaceWeatherMonitor != nil {
		notifManager.SetSpaceWeatherMonitor(spaceWeatherMonitor)
	}
	// Wire chat manager so the /chat Telegram bot command can report recent
	// chat messages from the in-memory ring buffer.
	if dxClusterWsHandler != nil && dxClusterWsHandler.chatManager != nil {
		notifManager.SetChatManager(dxClusterWsHandler.chatManager)
		// Register chat event callback so join/leave/message events are published
		// to the notification system (chat event type).
		dxClusterWsHandler.chatManager.OnChatEvent(func(evt ChatEvent) {
			notifManager.Publish(evt)
		})
	}
	// Wire GPSDO monitor so the /gpsdo Telegram bot command can report
	// Leo Bodnar LBE-1420 device and GPS status.
	if gpsdoMonitor != nil {
		notifManager.SetGPSDOMonitor(gpsdoMonitor)
	}
	// Wire weather service so the /weather Telegram bot command can report
	// local terrestrial weather conditions from the OpenWeatherMap cache.
	notifManager.SetWeatherService(weatherService)

	// Set the frequency reference monitor in instance reporter for tracking information
	// This must be done after both are initialized
	if instanceReporter != nil && freqRefMonitor != nil {
		instanceReporter.SetFrequencyReferenceMonitor(freqRefMonitor)
	}

	// Set the multi-decoder in instance reporter for WSPR SSB phone predictions
	if instanceReporter != nil && multiDecoder != nil {
		instanceReporter.SetMultiDecoder(multiDecoder)
	}

	// Update MCP server with rotctlHandler now that it's initialized
	if mcpServer != nil && rotctlHandler != nil {
		mcpServer.rotctlHandler = rotctlHandler
	}

	// Initialize admin handler (pass all components for proper shutdown during restart)
	// Initialize RBN data store and fetcher (skew + statistics from sm7iun.se)
	rbnStore := NewRBNDataStore()
	rbnFetcher := NewRBNDataFetcher(rbnStore, cwskimmerConfig)

	// Initialize stats logger for WSPR / PSK / RBN fetched-data persistence.
	// Always enabled (no config flag needed, the overhead is negligible: a few
	// KB per day). Historical JSONL under statsLogDir is backfilled once by
	// dbImporter above; nothing writes there any more.
	statsLogger := NewStatsLogger()
	statsLogger.SetDB(dbManager.DB())
	statsLogger.SetReadDB(dbManager.ReadDB())
	log.Printf("[StatsLogger] Persisting WSPR/PSK/RBN stats to SQLite")

	rbnFetcher.SetStatsLogger(statsLogger)
	if mqttPublisher != nil {
		rbnFetcher.SetMQTTPublisher(mqttPublisher)
		mqttPublisher.SetSessionManager(sessions)
		if freqRefMonitor != nil {
			mqttPublisher.SetFrequencyReferenceMonitor(freqRefMonitor)
		}
		if cwskimmerConfig != nil {
			mqttPublisher.SetCWSkimmer(cwskimmerConfig, cwSkimmer)
		}
		if instanceReporter != nil {
			mqttPublisher.SetInstanceReporter(instanceReporter)
		}
		if rotctlHandler != nil {
			rotctlHandler.SetMQTTPublisher(mqttPublisher)
			mqttPublisher.SetRotctl(rotctlHandler) // periodic azimuth refresh for HA
		}
		if rotatorScheduler != nil {
			rotatorScheduler.SetMQTTPublisher(mqttPublisher)
		}
		if antSwitchHandler != nil {
			mqttPublisher.SetAntSwitch(antSwitchHandler) // antenna switch status to MQTT + HA
		}
		if weatherService != nil {
			mqttPublisher.SetWeatherService(weatherService) // terrestrial weather to MQTT + HA
		}
		mqttPublisher.SetSessionsContext(dxClusterWsHandler, geoIPService)
		if multiDecoder != nil {
			mqttPublisher.SetMultiDecoder(multiDecoder)
		}
		if globalQRZService != nil {
			globalQRZService.SetLookupCallback(mqttPublisher.PublishQRZLookup)
		}
	}

	// Wire rotator notifications — fires RotatorEvent on moving-state transitions.
	if rotctlHandler != nil {
		rotctlHandler.SetNotificationManager(notifManager)
	}
	rbnFetcher.Start()
	defer rbnFetcher.Stop()

	// Create the dynamic addon proxy router before NewAdminHandler so we can pass
	// it in. SetAdminHandler is called immediately after so that AuthMiddleware
	// wrapping is available when we seed the initial routes below.
	addonRouter := NewAddonProxyRouter()

	wsprRankFetcher := NewWSPRRankFetcher()
	wsprRankFetcher.SetStatsLogger(statsLogger)
	if mqttPublisher != nil {
		wsprRankFetcher.SetMQTTPublisher(mqttPublisher)
	}
	wsprRankFetcher.Start()
	defer wsprRankFetcher.Stop()
	pskRankFetcher := NewPSKRankFetcher()
	pskRankFetcher.SetStatsLogger(statsLogger)
	if mqttPublisher != nil {
		pskRankFetcher.SetMQTTPublisher(mqttPublisher)
	}
	pskRankFetcher.Start()
	defer pskRankFetcher.Stop()
	if instanceReporter != nil {
		instanceReporter.SetPSKRankFetcher(pskRankFetcher)
		instanceReporter.SetGPSDOMonitor(gpsdoMonitor)
		instanceReporter.SetFrontendHistory(frontendHistory)
	}
	// Wire PSK/WSPR rank fetchers and RBN store for /psk, /wspr, /rbn bot commands.
	notifManager.SetPSKRankFetcher(pskRankFetcher)
	notifManager.SetWSPRRankFetcher(wsprRankFetcher)
	notifManager.SetRBNStore(rbnStore)
	// Wire DX cluster WebSocket handler so /cw can read the live CW spot buffer.
	if dxClusterWsHandler != nil {
		notifManager.SetDXClusterWSHandler(dxClusterWsHandler)
	}
	// Set callsigns used for rank lookups.
	notifManager.SetReceiverCallsign(config.Decoder.ReceiverCallsign)
	if cwskimmerConfig != nil {
		notifManager.SetCWSkimmerCallsign(cwskimmerConfig.Callsign)
	}
	// Wire the CW skimmer config so /beacons can gate on it being enabled.
	notifManager.SetCWSkimmerConfig(cwskimmerConfig)
	adminHandler := NewAdminHandler(config, configPath, *configDir, sessions, ipBanManager, countryBanManager, asnBanManager, audioReceiver, userSpectrumManager, noiseFloorMonitor, multiDecoder, dxCluster, dxClusterWsHandler, spaceWeatherMonitor, cwskimmerConfig, cwSkimmer, instanceReporter, mqttPublisher, rotctlHandler, rotatorScheduler, geoIPService, frontendHistory, loadHistory, addonsConfig, addonsPath, addonRouter, rbnStore, rbnFetcher, wsprRankFetcher, pskRankFetcher, gpsdoProxy, antSwitchHandler, antSwitchScheduler, freqRefMonitor)
	if dxClusterWsHandler != nil && dxClusterWsHandler.chatManager != nil {
		// The optional automatic Ban from SDR after repeated chat bans.
		dxClusterWsHandler.chatManager.SetSDRBanFunc(func(ip, reason, by string) error {
			_, _, _, err := adminHandler.BanIPWithKick(ip, reason, by)
			return err
		})
		// Signed-in admins can moderate chat from the receiver page.
		dxClusterWsHandler.SetModeratorAuth(adminHandler)
	}
	chatModAdmin := NewChatModAdminAPI(adminHandler, chatModerationStore)
	// Wire admin handler into instance reporter so addon proxy names are always read
	// from the live, authoritative source (avoids pointer-divergence after admin UI edits).
	if instanceReporter != nil {
		instanceReporter.SetAdminHandler(adminHandler)
	}
	// Wire admin handler so the /monitor Telegram bot command can report
	// the health of all enabled subsystems (mirrors the admin monitor tab).
	notifManager.SetAdminHandler(adminHandler)
	notifManager.SetNotifManagerOnListeners()
	// Wire MQTT publisher into notification manager so dispatches and health
	// stats are published to MQTT when both systems are enabled.
	if mqttPublisher != nil {
		notifManager.SetMQTTPublisher(mqttPublisher)
	}
	// Wire notif manager into admin handler so restartServer() can publish
	// a shutdown notification before os.Exit.
	adminHandler.SetNotifManager(notifManager)
	// Wire DB manager so restartServer() can close it before os.Exit
	// (defer in main does not fire on os.Exit).
	adminHandler.SetDBManager(dbManager)
	// Wire GPSDO monitor into admin handler so /admin/monitor-health can include
	// GPSDO health using the same cached snapshot as the /monitor bot command.
	adminHandler.SetGPSDOMonitor(gpsdoMonitor)
	adminHandler.SetSkimmerFeed(skimmerFeed)
	if kiwiHandler != nil {
		kiwiHandler.SetGPSDOMonitor(gpsdoMonitor)
	}
	// Wire config and instance reporter so the /info bot command can report
	// receiver details (name, callsign, public URL, GPS coordinates, version).
	notifManager.SetConfig(config)
	notifManager.SetDB(dbManager.DB())
	notifManager.SetReadDB(dbManager.ReadDB())
	notifManager.SetInstanceReporter(instanceReporter)
	// Wire IP ban manager so the /banned bot command can list, add, and remove bans.
	notifManager.SetIPBanManager(ipBanManager)

	// Restart once the historical file→SQLite backfill has deleted the migrated
	// source directories, so the process comes back up reading only from the
	// database. Wired here rather than next to RunImportIfEmpty because
	// adminHandler (which owns the shutdown sequence) does not exist yet at that
	// point; the signal is a closed channel, so a backfill that finished before
	// this goroutine starts is still observed.
	go func() {
		select {
		case <-dbImporter.RestartRequested():
			adminHandler.restartForMigration()
		case <-mainCtx.Done():
		}
	}()

	// Start system monitor health notifier — polls subsystems every 30s and fires
	// SystemMonitorEvent notifications on healthy↔unhealthy transitions.
	{
		sysProbes := BuildSystemHealthProbes(
			noiseFloorMonitor,
			spaceWeatherMonitor,
			multiDecoder,
			cwSkimmer,
			skimmerFeed,
			mqttPublisher,
			rotctlHandler,
			antSwitchHandler,
			freqRefMonitor,
			gpsdoMonitor,
			instanceReporter,
			config,
			sessions,
			notifManager,
		)
		StartSystemMonitorNotifier(mainCtx, notifManager, 30*time.Second, sysProbes)
	}

	// Start voice activity notifier — polls for new voice signals every 10s
	StartVoiceActivityNotifier(mainCtx, notifManager, noiseFloorMonitor, 10*time.Second)

	// Start monitor display — cycles key metrics on the Galactic Unicorn LED matrix
	// when config.monitor_display.enabled is true.
	var monitorDisplay *MonitorDisplay
	{
		cwCallsign := ""
		if cwskimmerConfig != nil {
			cwCallsign = cwskimmerConfig.Callsign
		}
		monitorDisplay = NewMonitorDisplay(config, sessions, noiseFloorMonitor, pskRankFetcher, wsprRankFetcher, rbnStore, spaceWeatherMonitor, weatherService, cwCallsign, config.Decoder.ReceiverCallsign, rotctlHandler, antSwitchHandler, gpsdoMonitor, dxClusterWsHandler)
	}
	monitorDisplay.Start(mainCtx)
	defer monitorDisplay.Stop()

	// Start digital rank notifier — polls PSK/WSPR/RBN rank caches every 5 minutes
	// and fires DigitalRankEvent when our station's rank changes. Always started
	// unconditionally so adding a digital_rank rule via the admin UI takes effect
	// within one poll interval without a server restart.
	{
		cwCallsign := ""
		if cwskimmerConfig != nil {
			cwCallsign = cwskimmerConfig.Callsign
		}
		StartDigitalRankNotifier(mainCtx, notifManager, pskRankFetcher, wsprRankFetcher, rbnStore,
			config.Decoder.ReceiverCallsign, cwCallsign, 5*time.Minute)
	}

	// Widget manager: in-memory cache + collector proxy.
	// Must be created after adminHandler so configPath is resolved.
	widgetManager := NewWidgetManager(config, configPath)

	// Wire the admin handler into the router now that it exists, then seed the
	// initial routes from the already-built addonProxies slice.
	addonRouter.SetAdminHandler(adminHandler)
	for _, ap := range addonProxies {
		addonRouter.Register(ap)
	}

	// Resolve addon container names for IsContainerIP matching. Installed
	// unconditionally — not only when MQTT ingest is on — so anything that
	// identifies addon containers by source IP works on every instance. The
	// callback is re-read by the DNS refresh loop every few seconds, so addons
	// added or removed at runtime are picked up without a restart.
	config.Server.SetAddonContainerResolver(func() []string {
		entries := adminHandler.EnabledAddonEntries()
		hosts := make([]string, 0, len(entries))
		for _, e := range entries {
			if e.Host != "" {
				hosts = append(hosts, e.Host)
			}
		}
		return hosts
	})

	// Resolve them now rather than waiting for the next refresh tick, so addons
	// that call in immediately after startup are not rejected for the first few
	// seconds. Off the startup path because each unresolvable name costs a DNS
	// timeout.
	go config.Server.resolveContainerIPs()

	// ── Addon → MQTT ingest ───────────────────────────────────────────────────
	// Lets addon containers publish their own events (and declare Home Assistant
	// entities) through UberSDR's MQTT connection. See mqtt_addon_ingest.go.
	//
	// Deliberately zero-configuration: it runs whenever MQTT is enabled, and the
	// set of permitted containers is derived from the enabled entries in
	// addons.yaml, so installing an addon is all an operator has to do. The
	// listener's port is NOT published in docker-compose.yml, so it is reachable
	// only from the sdr-network, and every request is additionally authenticated
	// against the addon container names.
	if mqttPublisher != nil && config.MQTT.AddonIngest.IsEnabled() {
		ingestCfg := &config.MQTT.AddonIngest

		addonHAEnabled := ingestCfg.IsHomeAssistantEnabled(config.MQTT.HomeAssistant)

		var addonHAReg *AddonHARegistry
		if addonHAEnabled {
			registryPath := "addon_ha_entities.yaml"
			if *configDir != "." {
				registryPath = *configDir + "/addon_ha_entities.yaml"
			}
			addonHAReg = NewAddonHARegistry(registryPath, mqttPublisher, config, ingestCfg.MaxEntities)
			mqttPublisher.SetAddonHARegistry(addonHAReg)
			adminHandler.SetAddonHARegistry(addonHAReg)

			// Clear entities belonging to addons that are no longer installed —
			// including ones removed by hand, or while UberSDR was not running.
			// Discovery configs are retained, so without this they would haunt
			// Home Assistant indefinitely.
			known := make(map[string]bool)
			for _, e := range adminHandler.EnabledAddonEntries() {
				known[e.Name] = true
			}
			addonHAReg.Reconcile(known)
		}

		addonIngest := NewAddonIngestServer(ingestCfg, mqttPublisher, &config.Server,
			addonHAReg, addonHAEnabled, adminHandler.EnabledAddonEntries)
		if err := addonIngest.Start(); err != nil {
			log.Printf("Warning: %v", err)
		} else {
			mqttPublisher.SetAddonIngest(addonIngest)
			defer addonIngest.Stop()
		}
	}

	// Setup HTTP routes
	http.HandleFunc("/connection", func(w http.ResponseWriter, r *http.Request) {
		handleConnectionCheck(w, r, sessions, ipBanManager, connectionEndpointRateLimiter)
	})
	http.HandleFunc("/api/human/verify", humanCheck.HandleVerify)
	http.HandleFunc("/api/human/approve", humanCheck.HandleApprove)
	http.HandleFunc("GET /human", func(w http.ResponseWriter, r *http.Request) {
		humanCheck.HandlePage(w, r, config.Admin.Callsign, config.Admin.Name)
	})
	http.HandleFunc("/ws", wsHandler.HandleWebSocket)
	// http.HandleFunc("/ws/spectrum", spectrumWsHandler.HandleWebSocket) // Old endpoint - DISABLED
	http.HandleFunc("/ws/user-spectrum", userSpectrumWsHandler.HandleSpectrumWebSocket) // New endpoint
	http.HandleFunc("/ws/dxcluster", dxClusterWsHandler.HandleWebSocket)                // DX cluster spots
	http.HandleFunc("/health", handleHealth)
	http.HandleFunc("/stats", func(w http.ResponseWriter, r *http.Request) {
		handleStats(w, r, sessions, dxClusterWsHandler)
	})
	http.HandleFunc("/test-spectrum", func(w http.ResponseWriter, r *http.Request) {
		handleTestSpectrum(w, r, sessions)
	})
	http.HandleFunc("/api/bookmarks", func(w http.ResponseWriter, r *http.Request) {
		handleBookmarks(w, r, config, eibiSchedule)
	})
	http.HandleFunc("/api/bands", func(w http.ResponseWriter, r *http.Request) {
		handleBands(w, r, config)
	})
	http.HandleFunc("/api/drm/schedule", func(w http.ResponseWriter, r *http.Request) {
		handleDRMSchedule(w, r, config, drmSchedule)
	})
	http.HandleFunc("/api/dxpeditions", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleDXpeditions(w, r, dxpeditions)
	}))
	http.HandleFunc("/api/ui-config", func(w http.ResponseWriter, r *http.Request) {
		handleUIConfig(w, r, config, *configDir)
	})
	http.HandleFunc("/api/pages-menu", func(w http.ResponseWriter, r *http.Request) {
		handlePagesMenu(w, r, *configDir)
	})
	http.HandleFunc("/api/spectrum-bg-image", func(w http.ResponseWriter, r *http.Request) {
		adminHandler.HandleSpectrumBgImagePublic(w, r)
	})
	http.HandleFunc("/api/extensions", func(w http.ResponseWriter, r *http.Request) {
		handleExtensions(w, r, config)
	})
	http.HandleFunc("/api/extensions/bundle", func(w http.ResponseWriter, r *http.Request) {
		handleExtensionsBundle(w, r, config)
	})

	// Register rotctl API routes (rotctlHandler was initialized earlier, before admin handler)
	if rotctlHandler != nil {
		RegisterRotctlRoutes(http.DefaultServeMux, rotctlHandler, config.Admin.GPS.Lat, config.Admin.GPS.Lon)
		defer rotctlHandler.Close()
		log.Printf("Rotctl API enabled at /api/rotctl/* (host: %s:%d)", config.Rotctl.Host, config.Rotctl.Port)
	} else if config.Rotctl.Enabled {
		// Rotctl was enabled but failed to initialize
		RegisterRotctlRoutesDisabled(http.DefaultServeMux)
		log.Printf("Rotctl API endpoints registered (disabled - initialization failed)")
	} else {
		// Register disabled routes when rotctl is not enabled
		RegisterRotctlRoutesDisabled(http.DefaultServeMux)
		log.Printf("Rotctl API endpoints registered (disabled in configuration)")
	}

	// Register antenna switch API routes
	if antSwitchHandler != nil {
		RegisterAntSwitchRoutes(http.DefaultServeMux, antSwitchHandler)
		log.Printf("Antenna switch API enabled at /api/ant-switch/* (backend: %s url: %s)", config.AntSwitch.BackendType, config.AntSwitch.DeviceURL)
	} else {
		RegisterAntSwitchRoutesDisabled(http.DefaultServeMux)
		if config.AntSwitch.Enabled {
			log.Printf("Antenna switch API endpoints registered (disabled - initialization failed)")
		} else {
			log.Printf("Antenna switch API endpoints registered (disabled in configuration)")
		}
	}

	http.HandleFunc("/api/time", func(w http.ResponseWriter, r *http.Request) {
		handleTimeAPI(w, r, config)
	})
	http.HandleFunc("/api/myip", func(w http.ResponseWriter, r *http.Request) {
		handleMyIP(w, r, geoIPService, config)
	})
	// Other public receivers for v2's start map, from a copy refreshed in the
	// background — see nearby_receivers.go. Answers from memory only, so an
	// offline receiver or a slow collector never delays the page. Fetched only
	// by a receiver that reports to the directory itself (instanceReporter is
	// non-nil exactly when instance_reporting.enabled is set); otherwise the
	// endpoint is still served, with an empty list, so the map simply shows no
	// other receivers.
	receiverPosition := func() (float64, float64, bool) {
		lat, lon := config.Admin.GPS.Lat, config.Admin.GPS.Lon
		// 0,0 is the config default, not a position.
		return lat, lon, lat != 0 || lon != 0
	}
	var nearbySelfID func() string
	if instanceReporter != nil {
		nearbySelfID = instanceReporter.PublicUUID
	}
	nearbyReceivers := NewNearbyReceivers(config.InstanceReporting.Hostname, config.InstanceReporting.Port, nearbySelfID, receiverPosition)
	if instanceReporter != nil && config.Server.NearbyReceiversIsEnabled() {
		go nearbyReceivers.Run(context.Background())
	} else {
		log.Printf("Nearby receivers: not fetching the directory (needs instance_reporting.enabled and server.nearby_receivers_enabled); /api/nearby-receivers will be empty")
	}
	http.HandleFunc("/api/nearby-receivers", gzipHandler(nearbyReceivers.ServeHTTP))
	http.HandleFunc("/api/description", func(w http.ResponseWriter, r *http.Request) {
		handleDescription(w, r, config, cwskimmerConfig, sessions, instanceReporter, dxClusterWsHandler, noiseFloorMonitor, rotctlHandler, freqRefMonitor, adminHandler, pskRankFetcher, wsprRankFetcher, rbnStore, gpsdoMonitor, frontendHistory, antSwitchHandler, widgetManager)
	})
	http.HandleFunc("/api/instance", func(w http.ResponseWriter, r *http.Request) {
		handleInstanceStatus(w, r, config)
	})
	http.HandleFunc("/api/session-stats", func(w http.ResponseWriter, r *http.Request) {
		handlePublicSessionStats(w, r, config, dbManager.ReadDB(), sessionStatsRateLimiter, geoIPService)
	})
	// Active-listener GeoJSON feed for Home Assistant maps (opt-in via
	// server.sessions_geojson_enabled). Renders transient geo_location markers.
	http.HandleFunc("/api/sessions.geojson", func(w http.ResponseWriter, r *http.Request) {
		handleSessionsGeoJSON(w, r, config, sessions, dxClusterWsHandler, geoIPService, sessionStatsRateLimiter)
	})
	http.HandleFunc("/api/lookup", func(w http.ResponseWriter, r *http.Request) {
		handleLookup(w, r, config, sessions, lookupRateLimiter, lookupContainerRateLimiter, adminHandler.EnabledAddonEntries)
	})
	http.HandleFunc("/api/lookup/image/", func(w http.ResponseWriter, r *http.Request) {
		if globalImageProxy == nil {
			http.NotFound(w, r)
			return
		}
		globalImageProxy.HandleImageRequest(w, r)
	})
	http.HandleFunc("/status.json", func(w http.ResponseWriter, r *http.Request) {
		handleStatus(w, r, config)
	})
	http.HandleFunc("/api/spaceweather", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleSpaceWeather(w, r, spaceWeatherMonitor, ipBanManager, spaceWeatherRateLimiter)
	}))
	http.HandleFunc("/api/spaceweather/history", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleSpaceWeatherHistory(w, r, spaceWeatherMonitor, ipBanManager, spaceWeatherRateLimiter)
	}))
	http.HandleFunc("/api/spaceweather/dates", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleSpaceWeatherDates(w, r, spaceWeatherMonitor, ipBanManager, spaceWeatherRateLimiter)
	}))
	http.HandleFunc("/api/spaceweather/csv", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleSpaceWeatherCSV(w, r, spaceWeatherMonitor, ipBanManager, spaceWeatherRateLimiter)
	}))
	http.HandleFunc("/api/weather", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleWeather(w, r, weatherService, ipBanManager, weatherRateLimiter)
	}))

	// MCP endpoint (Model Context Protocol for AI assistants)
	if mcpServer != nil {
		// Everything the MCP tools read that was built after the MCP server.
		// Attached here, before serving starts, and never changed afterwards.
		mcpServer.AttachSources(MCPSources{
			SessionDB:        dbManager.ReadDB(),
			CWSkimmer:        cwSkimmer,
			CTY:              globalCTY,
			DXCluster:        dxCluster,
			EiBi:             eibiSchedule,
			DRM:              drmSchedule,
			StatsLogger:      statsLogger,
			PSKRank:          pskRankFetcher,
			WSPRRank:         wsprRankFetcher,
			RBNStore:         rbnStore,
			Spectrogram:      spectrogramRecorder,
			BandSpectrograms: bandSpectrogramRecorders,
			RateLimiter:      fftRateLimiter,
			Describe: func() map[string]interface{} {
				return buildDescription(config, cwskimmerConfig, sessions, instanceReporter, dxClusterWsHandler, noiseFloorMonitor, rotctlHandler, freqRefMonitor, adminHandler, pskRankFetcher, wsprRankFetcher, rbnStore, gpsdoMonitor, frontendHistory, antSwitchHandler, widgetManager)
			},
		})
		http.HandleFunc("/api/mcp", mcpServer.HandleMCP)
		log.Printf("MCP endpoint enabled at /api/mcp")
	}

	// Maidenhead grid locator → country lookup (public, rate limited to 1 req/sec per IP)
	http.HandleFunc("/api/maidenhead/country", handleMaidenheadCountry)
	log.Printf("Maidenhead country lookup enabled at /api/maidenhead/country (1 req/sec per IP)")

	// SunCalc endpoint (sun/moon position and times)
	http.HandleFunc("/api/suncalc", func(w http.ResponseWriter, r *http.Request) {
		handleSunCalcAPI(w, r, config)
	})

	// SunCalc path endpoint (sun positions throughout the day)
	http.HandleFunc("/api/suncalc/path", func(w http.ResponseWriter, r *http.Request) {
		handleSunPathAPI(w, r, config)
	})

	// Noise floor endpoints (with gzip compression, IP ban checking, and rate limiting)
	http.HandleFunc("/api/noisefloor/latest", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleNoiseFloorLatest(w, r, noiseFloorMonitor, ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/noisefloor/recent", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleNoiseFloorRecent(w, r, noiseFloorMonitor, ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/noisefloor/trend", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleNoiseFloorTrend(w, r, noiseFloorMonitor, ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/noisefloor/trends", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleNoiseFloorTrends(w, r, noiseFloorMonitor, ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/noisefloor/history", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleNoiseFloorHistory(w, r, noiseFloorMonitor, ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/noisefloor/dates", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleNoiseFloorDates(w, r, noiseFloorMonitor, ipBanManager)
	}))
	http.HandleFunc("/api/noisefloor/fft", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleNoiseFloorFFT(w, r, noiseFloorMonitor, ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/noisefloor/fft/wideband", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleNoiseFloorWideBandFFT(w, r, noiseFloorMonitor, ipBanManager, fftRateLimiter)
	}))

	// On-demand SNR for a band or custom range, from the existing noise-floor buffers
	http.HandleFunc("/api/snr", func(w http.ResponseWriter, r *http.Request) {
		handleSNR(w, r, noiseFloorMonitor, ipBanManager, fftRateLimiter)
	})
	http.HandleFunc("/api/snr/ranges", func(w http.ResponseWriter, r *http.Request) {
		handleSNRRanges(w, r, noiseFloorMonitor, ipBanManager)
	})

	// Spectrogram endpoints (rate limited: 1 req/10s per IP for PNG, no limit for list/meta)
	// All endpoints accept an optional ?band= query param to select a per-band recorder.
	http.HandleFunc("/api/spectrogram", func(w http.ResponseWriter, r *http.Request) {
		handleSpectrogram(w, r, selectSpectrogramRecorder(r), fftRateLimiter, ipBanManager)
	})
	http.HandleFunc("/api/spectrogram/latest", func(w http.ResponseWriter, r *http.Request) {
		handleSpectrogramLatest(w, r, selectSpectrogramRecorder(r), fftRateLimiter, ipBanManager)
	})
	http.HandleFunc("/api/spectrogram/list", func(w http.ResponseWriter, r *http.Request) {
		handleSpectrogramList(w, r, spectrogramRecorder, bandSpectrogramRecorders)
	})
	http.HandleFunc("/api/spectrogram/meta/latest", func(w http.ResponseWriter, r *http.Request) {
		handleSpectrogramMetaLatest(w, r, selectSpectrogramRecorder(r), fftRateLimiter, ipBanManager)
	})
	http.HandleFunc("/api/spectrogram/meta", func(w http.ResponseWriter, r *http.Request) {
		handleSpectrogramMeta(w, r, selectSpectrogramRecorder(r), fftRateLimiter, ipBanManager)
	})
	http.HandleFunc("/api/spectrogram/thumb", func(w http.ResponseWriter, r *http.Request) {
		handleSpectrogramThumbnail(w, r, selectSpectrogramRecorder(r))
	})
	http.HandleFunc("/api/spectrogram/thumbnails", func(w http.ResponseWriter, r *http.Request) {
		handleSpectrogramThumbnails(w, r, spectrogramRecorder, bandSpectrogramRecorders)
	})
	http.HandleFunc("/api/spectrogram/timeslice", func(w http.ResponseWriter, r *http.Request) {
		handleSpectrogramTimeslice(w, r, spectrogramRecorder, bandSpectrogramRecorders, fftRateLimiter, ipBanManager)
	})
	http.HandleFunc("/api/spectrogram/rowspectrum", func(w http.ResponseWriter, r *http.Request) {
		handleSpectrogramRowSpectrum(w, r, selectSpectrogramRecorder(r), fftRateLimiter, ipBanManager)
	})
	http.HandleFunc("/api/spectrogram/allrows", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleSpectrogramAllRows(w, r, selectSpectrogramRecorder(r), fftRateLimiter, ipBanManager)
	}))
	http.HandleFunc("/api/noisefloor/analyze", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleNoiseAnalysis(w, r, noiseFloorMonitor, ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/noisefloor/config", func(w http.ResponseWriter, r *http.Request) {
		handleNoiseFloorConfig(w, r, config, ipBanManager)
	})
	http.HandleFunc("/api/noisefloor/aggregate", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleNoiseFloorAggregate(w, r, noiseFloorMonitor, ipBanManager, aggregateRateLimiter, prometheusMetrics)
	}))
	http.HandleFunc("/api/noisefloor/voice-activity", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleVoiceActivity(w, r, noiseFloorMonitor, ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/noisefloor/voice-activity/all", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleAllBandsVoiceActivity(w, r, noiseFloorMonitor, ipBanManager, fftRateLimiter)
	}))

	// Frequency reference endpoints
	http.HandleFunc("/api/frequency-reference", func(w http.ResponseWriter, r *http.Request) {
		handleFrequencyReference(w, r, freqRefMonitor)
	})
	http.HandleFunc("/api/frequency-reference/history/minute", func(w http.ResponseWriter, r *http.Request) {
		handleFrequencyReferenceHistoryMinute(w, r, freqRefMonitor)
	})
	http.HandleFunc("/api/frequency-reference/history/hour", func(w http.ResponseWriter, r *http.Request) {
		handleFrequencyReferenceHistoryHour(w, r, freqRefMonitor)
	})

	// Public SDR frontend status (read-only) — same handler/payload as
	// /admin/frontend-status, just without admin authentication.
	http.HandleFunc("/api/frontend-status", adminHandler.HandleFrontendStatus)

	// Decoder spots endpoints (with gzip compression, IP ban checking, and rate limiting)
	http.HandleFunc("/api/decoder/spots", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleDecoderSpots(w, r, multiDecoder, ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/decoder/spots/dates", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleDecoderSpotsDates(w, r, multiDecoder, ipBanManager)
	}))
	http.HandleFunc("/api/decoder/spots/names", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleDecoderSpotsNames(w, r, multiDecoder, ipBanManager)
	}))
	http.HandleFunc("/api/decoder/spots/csv", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleDecoderSpotsCSV(w, r, multiDecoder, ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/decoder/spots/analytics", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleDecoderSpotsAnalytics(w, r, multiDecoder, ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/decoder/spots/analytics/hourly", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleDecoderSpotsAnalyticsHourly(w, r, multiDecoder, ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/decoder/metrics", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleDecodeMetrics(w, r, multiDecoder, dbManager.ReadDB(), ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/decoder/metrics/summary", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleDecodeMetricsSummary(w, r, multiDecoder, ipBanManager, summaryRateLimiter)
	}))
	http.HandleFunc("/api/decoder/band-names", func(w http.ResponseWriter, r *http.Request) {
		handleDecoderBandNames(w, r, multiDecoder, ipBanManager)
	})
	http.HandleFunc("/api/decoder/rates/all", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleDecodeRatesAll(w, r, multiDecoder, dbManager.ReadDB(), ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/wspr/phone-prediction", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleWSPRPhonePrediction(w, r, multiDecoder, ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/wspr/nearest-grids", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleWSPRNearestGrids(w, r, multiDecoder, ipBanManager, fftRateLimiter, geoIPService)
	}))
	http.HandleFunc("/api/decoder/spots/predictions", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleBandPredictions(w, r, multiDecoder, spaceWeatherMonitor, ipBanManager, fftRateLimiter)
	}))

	// PSKReporter analytics endpoints (with gzip compression, IP ban checking, and rate limiting)
	http.HandleFunc("/api/pskreporter/stats", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handlePSKReporterStats(w, r, multiDecoder, ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/pskreporter/countries", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handlePSKReporterCountries(w, r, multiDecoder, ipBanManager, fftRateLimiter)
	}))

	// Stats history endpoints — public, gzip-compressed, IP-ban checked, rate-limited.
	// Serve time-series of persisted WSPR/PSK/RBN fetched data.
	http.HandleFunc("/api/stats/wspr-rank", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleWSPRRankHistory(w, r, statsLogger, ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/stats/psk-rank", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handlePSKRankHistory(w, r, statsLogger, ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/stats/rbn", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleRBNHistory(w, r, statsLogger, ipBanManager, fftRateLimiter)
	}))

	// Current standing in every leaderboard we track, served from the in-memory
	// fetcher caches — no database, no outbound request.
	rankSummaryCWCallsign := ""
	if cwskimmerConfig != nil {
		rankSummaryCWCallsign = cwskimmerConfig.Callsign
	}
	http.HandleFunc("/api/stats/rank-summary", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleRankSummary(w, r, pskRankFetcher, wsprRankFetcher, rbnStore,
			config.Decoder.ReceiverCallsign, rankSummaryCWCallsign,
			ipBanManager, fftRateLimiter)
	}))

	// CW Skimmer spots endpoints (with gzip compression, IP ban checking, and rate limiting)
	http.HandleFunc("/api/cwskimmer/spots", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleCWSpotsAPI(w, r, cwSkimmer, ipBanManager, fftRateLimiter, globalCTY)
	}))
	http.HandleFunc("/api/cwskimmer/spots/dates", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleCWSpotsDatesAPI(w, r, cwSkimmer, ipBanManager)
	}))
	http.HandleFunc("/api/cwskimmer/spots/names", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleCWSpotsNamesAPI(w, r, cwSkimmer, ipBanManager)
	}))
	http.HandleFunc("/api/cwskimmer/spots/csv", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleCWSpotsCSVAPI(w, r, cwSkimmer, ipBanManager, fftRateLimiter, globalCTY)
	}))
	http.HandleFunc("/api/cwskimmer/metrics", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleCWMetrics(w, r, cwSkimmer, dbManager.ReadDB(), ipBanManager, fftRateLimiter)
	}))
	http.HandleFunc("/api/cwskimmer/metrics/summary", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleCWMetricsSummary(w, r, cwSkimmer, ipBanManager, summaryRateLimiter)
	}))
	http.HandleFunc("/api/cwskimmer/spots/analytics", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleCWSpotsAnalytics(w, r, cwSkimmer, ipBanManager, fftRateLimiter, globalCTY)
	}))
	http.HandleFunc("/api/cwskimmer/spots/analytics/hourly", gzipHandler(func(w http.ResponseWriter, r *http.Request) {
		handleCWSpotsAnalyticsHourly(w, r, cwSkimmer, ipBanManager, fftRateLimiter, globalCTY)
	}))

	// CTY API endpoints (with IP ban checking)
	RegisterCTYAPIHandlers(ipBanManager)

	// Admin authentication endpoints (no auth required)
	http.HandleFunc("/admin/login", adminHandler.HandleLogin)
	http.HandleFunc("/admin/logout", adminHandler.HandleLogout)

	// Wizard endpoints (auth required — wizard-complete writes config and restarts the server)
	http.HandleFunc("/admin/wizard-status", adminHandler.AuthMiddleware(adminHandler.HandleWizardStatus))
	http.HandleFunc("/admin/wizard-complete", adminHandler.AuthMiddleware(adminHandler.HandleWizardComplete))

	// Admin endpoints (session protected)
	http.HandleFunc("/admin/config", adminHandler.AuthMiddleware(adminHandler.HandleConfig))
	http.HandleFunc("/admin/config/parse-yaml", adminHandler.AuthMiddleware(adminHandler.HandleConfigParseYAML))
	http.HandleFunc("/admin/config/schema", adminHandler.AuthMiddleware(adminHandler.HandleConfigSchema))
	http.HandleFunc("/admin/bands", adminHandler.AuthMiddleware(adminHandler.HandleBands))
	http.HandleFunc("/admin/bands-import-sdrsharp", adminHandler.AuthMiddleware(adminHandler.HandleSDRSharpImport))
	http.HandleFunc("/admin/bookmarks", adminHandler.AuthMiddleware(adminHandler.HandleBookmarks))
	http.HandleFunc("/admin/extensions", adminHandler.AuthMiddleware(adminHandler.HandleExtensions))
	http.HandleFunc("/admin/extensions-manage", adminHandler.AuthMiddleware(adminHandler.HandleExtensionsAdmin))
	http.HandleFunc("/admin/extensions-available", adminHandler.AuthMiddleware(adminHandler.HandleAvailableExtensions))
	http.HandleFunc("/admin/human-check", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		humanJSON(w, http.StatusOK, humanCheck.Status(&config.Server))
	}))
	http.HandleFunc("/admin/human-check/stats", adminHandler.AuthMiddleware(humanCheck.HandleStats))
	http.HandleFunc("/admin/sessions", adminHandler.AuthMiddleware(adminHandler.HandleSessions))
	http.HandleFunc("/admin/frontend-status", adminHandler.AuthMiddleware(adminHandler.HandleFrontendStatus))
	http.HandleFunc("/admin/frontend-history", adminHandler.AuthMiddleware(adminHandler.HandleFrontendHistory))
	http.HandleFunc("/admin/frontend-hourly-history", adminHandler.AuthMiddleware(adminHandler.HandleFrontendHourlyHistory))
	http.HandleFunc("/admin/channel-status", adminHandler.AuthMiddleware(adminHandler.HandleChannelStatus))
	http.HandleFunc("/admin/radiod-channels", adminHandler.AuthMiddleware(adminHandler.HandleRadiodChannels))
	http.HandleFunc("/admin/system-load", adminHandler.AuthMiddleware(adminHandler.HandleSystemLoad))
	http.HandleFunc("/admin/load-history", adminHandler.AuthMiddleware(adminHandler.HandleLoadHistory))
	http.HandleFunc("/admin/load-hourly-history", adminHandler.AuthMiddleware(adminHandler.HandleLoadHourlyHistory))
	http.HandleFunc("/admin/gpu-history", adminHandler.AuthMiddleware(adminHandler.HandleGPUHistory))
	http.HandleFunc("/admin/gpu-hourly-history", adminHandler.AuthMiddleware(adminHandler.HandleGPUHourlyHistory))
	http.HandleFunc("/admin/ntp-history", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleNTPHistory(w, r)
	}))
	http.HandleFunc("/admin/ntp-hourly-history", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleNTPHourlyHistory(w, r)
	}))
	http.HandleFunc("/admin/login-history", adminHandler.AuthMiddleware(adminHandler.HandleLoginHistory))
	http.HandleFunc("/admin/login-session-revoke", adminHandler.AuthMiddleware(adminHandler.HandleRevokeLoginSession))
	http.HandleFunc("/admin/kick", adminHandler.AuthMiddleware(adminHandler.HandleKickUser))
	http.HandleFunc("/admin/ban", adminHandler.AuthMiddleware(adminHandler.HandleBanUser))
	http.HandleFunc("/admin/unban", adminHandler.AuthMiddleware(adminHandler.HandleUnbanIP))
	http.HandleFunc("/admin/banned-ips", adminHandler.AuthMiddleware(adminHandler.HandleBannedIPs))
	http.HandleFunc("/admin/ban-user-agent", adminHandler.AuthMiddleware(adminHandler.HandleBanUserAgent))
	http.HandleFunc("/admin/unban-user-agent", adminHandler.AuthMiddleware(adminHandler.HandleUnbanUserAgent))
	http.HandleFunc("/admin/banned-user-agents", adminHandler.AuthMiddleware(adminHandler.HandleBannedUserAgents))
	http.HandleFunc("/admin/test-user-agent-regex", adminHandler.AuthMiddleware(adminHandler.HandleTestUserAgentRegex))
	http.HandleFunc("/admin/user-agents", adminHandler.AuthMiddleware(adminHandler.HandleUserAgents))
	http.HandleFunc("/admin/ban-user-agents", adminHandler.AuthMiddleware(adminHandler.HandleBanUserAgentsBulk))
	http.HandleFunc("/admin/ban-country", adminHandler.AuthMiddleware(adminHandler.HandleBanCountry))
	http.HandleFunc("/admin/unban-country", adminHandler.AuthMiddleware(adminHandler.HandleUnbanCountry))
	http.HandleFunc("/admin/banned-countries", adminHandler.AuthMiddleware(adminHandler.HandleBannedCountries))
	http.HandleFunc("/admin/ui-config", adminHandler.AuthMiddleware(adminHandler.HandleUIConfig))
	http.HandleFunc("/admin/ui-config-v2", adminHandler.AuthMiddleware(adminHandler.HandleV2Interface))
	http.HandleFunc("/admin/ui-config-export", adminHandler.AuthMiddleware(adminHandler.HandleUIConfigExport))
	http.HandleFunc("/admin/ui-config-import", adminHandler.AuthMiddleware(adminHandler.HandleUIConfigImport))
	http.HandleFunc("/admin/spectrum-bg-image", adminHandler.AuthMiddleware(adminHandler.HandleSpectrumBgImage))
	http.HandleFunc("/admin/custom-links", adminHandler.AuthMiddleware(adminHandler.HandleCustomLinks))
	http.HandleFunc("/admin/decoder-config", adminHandler.AuthMiddleware(adminHandler.HandleDecoderConfig))
	http.HandleFunc("/admin/decoder-bands", adminHandler.AuthMiddleware(adminHandler.HandleDecoderBands))
	http.HandleFunc("/admin/cwskimmer-config", adminHandler.AuthMiddleware(adminHandler.HandleCWSkimmerConfig))
	http.HandleFunc("/admin/radiod-config", adminHandler.AuthMiddleware(adminHandler.HandleRadiodConfig))
	http.HandleFunc("/admin/radiod-values", adminHandler.AuthMiddleware(adminHandler.HandleRadiodValues))
	http.HandleFunc("/admin/system-stats", adminHandler.AuthMiddleware(adminHandler.HandleSystemStats))
	http.HandleFunc("/admin/noisefloor-health", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleNoiseFloorHealth(w, r, noiseFloorMonitor)
	}))
	// Sizes a new noise-floor band for a frequency range. See
	// noiseFloorBandParamsFor: bin_bandwidth decides which radiod algorithm runs for
	// the channel, and getting it wrong costs whole CPU cores.
	http.HandleFunc("/admin/noisefloor-band-params", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleNoiseFloorBandParams(w, r, config, noiseFloorMonitor)
	}))
	http.HandleFunc("/admin/notifications/health", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleNotificationsHealth(w, r, notifManager)
	}))
	http.HandleFunc("/admin/notifications/test", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleNotificationsTest(w, r, notifManager)
	}))
	http.HandleFunc("/admin/notifications/channel-log/", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleNotificationsChannelLog(w, r, notifManager)
	}))
	http.HandleFunc("/admin/notifications/log", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleNotificationsLog(w, r, notifManager)
	}))
	http.HandleFunc("/admin/notifications/config", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleNotificationsConfig(w, r, notifManager, notifConfig, notificationsPath)
	}))
	http.HandleFunc("/admin/notifications/schema", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleNotificationsSchema(w, r)
	}))
	http.HandleFunc("/admin/notifications/sse/generate-password", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleNotificationsSSEPassword(w, r)
	}))
	http.HandleFunc("/admin/notifications/sse/password", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleNotificationsSSEPasswordReveal(w, r, notifManager)
	}))
	http.HandleFunc("/admin/notifications/telegram-updates", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleTelegramGetUpdates(w, r)
	}))
	http.HandleFunc("/admin/notifications/telegram-manage", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleTelegramBotManageWithManager(w, r, notifManager)
	}))
	http.HandleFunc("/admin/notifications/telegram-listener-status", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleTelegramListenerStatus(w, r, notifManager)
	}))
	http.HandleFunc("/admin/notifications/telegram-command-history", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleTelegramCommandHistory(w, r, notifManager)
	}))
	http.HandleFunc("/admin/notifications/telegram-available-commands", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleTelegramAvailableCommands(w, r)
	}))
	http.HandleFunc("/admin/notifications/galactic-unicorn-sound-preview", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleGalacticUnicornSoundPreview(w, r, notifManager)
	}))
	http.HandleFunc("/admin/spaceweather-health", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleSpaceWeatherHealth(w, r, spaceWeatherMonitor)
	}))
	http.HandleFunc("/admin/ntp-health", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleNTPHealth(w, r, config)
	}))
	http.HandleFunc("/admin/gpsdo-health", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleGPSDOHealth(w, r, config)
	}))
	http.HandleFunc("/admin/frequency-reference-health", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleFrequencyReferenceHealth(w, r, freqRefMonitor)
	}))
	http.HandleFunc("/admin/decoder-health", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleDecoderHealth(w, r, multiDecoder)
	}))
	http.HandleFunc("/admin/version-health", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleVersionHealth(w, r, config.Admin.VersionCheckEnabled)
	}))
	http.HandleFunc("/admin/dsp-health", adminHandler.AuthMiddleware(adminHandler.HandleDSPHealth))
	http.HandleFunc("/admin/audio-latency", adminHandler.AuthMiddleware(adminHandler.HandleAudioLatency))
	http.HandleFunc("/admin/db-query", adminHandler.AuthMiddleware(adminHandler.HandleDBQuery))
	http.HandleFunc("/admin/db-tables", adminHandler.AuthMiddleware(adminHandler.HandleDBTables))
	http.HandleFunc("/admin/cwskimmer-health", adminHandler.AuthMiddleware(adminHandler.HandleCWSkimmerHealth))
	http.HandleFunc("/admin/skimmer-feed-health", adminHandler.AuthMiddleware(adminHandler.HandleSkimmerFeedHealth))
	http.HandleFunc("/admin/mqtt-health", adminHandler.AuthMiddleware(adminHandler.HandleMQTTHealth))
	http.HandleFunc("/admin/rotctl-health", adminHandler.AuthMiddleware(adminHandler.HandleRotctlHealth))
	http.HandleFunc("/admin/rotctl-position", adminHandler.AuthMiddleware(adminHandler.HandleAdminRotctlPosition))
	http.HandleFunc("/admin/rotctl-command", adminHandler.AuthMiddleware(adminHandler.HandleAdminRotctlCommand))
	http.HandleFunc("/admin/ant-switch-health", adminHandler.AuthMiddleware(adminHandler.HandleAntSwitchHealth))
	http.HandleFunc("/admin/ant-switch-command", adminHandler.AuthMiddleware(adminHandler.HandleAdminAntSwitchCommand))
	http.HandleFunc("/admin/ant-switch-test", adminHandler.AuthMiddleware(adminHandler.HandleAntSwitchTest))
	http.HandleFunc("/admin/rotator-scheduler-config", adminHandler.AuthMiddleware(adminHandler.HandleRotatorSchedulerConfig))
	http.HandleFunc("/admin/rotator-scheduler-position", adminHandler.AuthMiddleware(adminHandler.HandleRotatorSchedulerPosition))
	http.HandleFunc("/admin/rotator-scheduler-reload", adminHandler.AuthMiddleware(adminHandler.HandleRotatorSchedulerReload))
	http.HandleFunc("/admin/rotator-scheduler-logs", adminHandler.AuthMiddleware(adminHandler.HandleRotatorSchedulerLogs))
	http.HandleFunc("/admin/ant-switch-scheduler-config", adminHandler.AuthMiddleware(adminHandler.HandleAntSwitchSchedulerConfig))
	http.HandleFunc("/admin/ant-switch-scheduler-entry", adminHandler.AuthMiddleware(adminHandler.HandleAntSwitchSchedulerEntry))
	http.HandleFunc("/admin/ant-switch-scheduler-reload", adminHandler.AuthMiddleware(adminHandler.HandleAntSwitchSchedulerReload))
	http.HandleFunc("/admin/ant-switch-scheduler-logs", adminHandler.AuthMiddleware(adminHandler.HandleAntSwitchSchedulerLogs))
	http.HandleFunc("/admin/ant-switch-scheduler-solar-events", adminHandler.AuthMiddleware(adminHandler.HandleAntSwitchSchedulerSolarEvents))
	http.HandleFunc("/admin/instance-reporter-health", adminHandler.AuthMiddleware(adminHandler.HandleInstanceReporterHealth))
	http.HandleFunc("/admin/instance-reporter-trigger", adminHandler.AuthMiddleware(adminHandler.HandleInstanceReporterTrigger))
	http.HandleFunc("/admin/tunnel-server-health", adminHandler.AuthMiddleware(adminHandler.HandleTunnelServerHealth))
	http.HandleFunc("/admin/monitor-health", adminHandler.AuthMiddleware(adminHandler.HandleMonitorHealth))
	// Long-running background work (historical data migration, …) reported to
	// the admin banner. See background_tasks.go.
	http.HandleFunc("/admin/background-tasks", adminHandler.AuthMiddleware(adminHandler.HandleBackgroundTasks))
	http.HandleFunc("/admin/background-tasks/dismiss", adminHandler.AuthMiddleware(adminHandler.HandleBackgroundTaskDismiss))
	http.HandleFunc("/admin/session-activity/logs", adminHandler.AuthMiddleware(adminHandler.HandleSessionActivityLogs))
	http.HandleFunc("/admin/session-activity/metrics", adminHandler.AuthMiddleware(adminHandler.HandleSessionActivityMetrics))
	http.HandleFunc("/admin/session-activity/chart-data", adminHandler.AuthMiddleware(adminHandler.HandleSessionActivityChartData))
	http.HandleFunc("/admin/session-activity/events", adminHandler.AuthMiddleware(adminHandler.HandleSessionActivityEvents))
	http.HandleFunc("/admin/chat/logs", adminHandler.AuthMiddleware(adminHandler.HandleChatLogs))
	http.HandleFunc("/admin/chat/delete", adminHandler.AuthMiddleware(adminHandler.HandleChatDelete))
	http.HandleFunc("/admin/chat/purge", adminHandler.AuthMiddleware(adminHandler.HandleChatPurge))
	http.HandleFunc("/admin/chat/moderation", adminHandler.AuthMiddleware(chatModAdmin.HandleModeration))
	http.HandleFunc("/admin/chat/moderation/test", adminHandler.AuthMiddleware(chatModAdmin.HandleModerationTest))
	http.HandleFunc("/admin/chat/bans", adminHandler.AuthMiddleware(chatModAdmin.HandleBans))
	http.HandleFunc("/admin/chat/ban", adminHandler.AuthMiddleware(chatModAdmin.HandleBan))
	http.HandleFunc("/admin/chat/lift", adminHandler.AuthMiddleware(chatModAdmin.HandleLift))
	http.HandleFunc("/admin/chat/actions", adminHandler.AuthMiddleware(chatModAdmin.HandleActions))
	http.HandleFunc("/admin/force-update", adminHandler.AuthMiddleware(adminHandler.HandleForceUpdate))
	http.HandleFunc("/admin/logs", adminHandler.AuthMiddleware(handleLogsAPI))
	http.HandleFunc("/admin/http-logs", adminHandler.AuthMiddleware(handleHTTPLogsAPI))
	http.HandleFunc("/admin/mcp-logs", adminHandler.AuthMiddleware(handleMCPLogsAPI))
	http.HandleFunc("/admin/timezones", adminHandler.AuthMiddleware(handleTimezones))
	http.HandleFunc("/admin/geoip/lookup", adminHandler.AuthMiddleware(adminHandler.HandleGeoIPLookup))
	http.HandleFunc("/admin/sessions/countries", adminHandler.AuthMiddleware(adminHandler.HandleSessionsWithCountries))
	http.HandleFunc("/admin/geoip-health", adminHandler.AuthMiddleware(adminHandler.HandleGeoIPHealth))
	http.HandleFunc("/admin/ban-asn", adminHandler.AuthMiddleware(adminHandler.HandleBanASN))
	http.HandleFunc("/admin/unban-asn", adminHandler.AuthMiddleware(adminHandler.HandleUnbanASN))
	http.HandleFunc("/admin/banned-asns", adminHandler.AuthMiddleware(adminHandler.HandleBannedASNs))
	http.HandleFunc("/admin/addon-proxies", adminHandler.AuthMiddleware(adminHandler.HandleAddonProxies))
	http.HandleFunc("/admin/addon-proxies/test", adminHandler.AuthMiddleware(adminHandler.HandleAddonProxyTest))
	http.HandleFunc("/admin/addon-proxies/restart", adminHandler.AuthMiddleware(adminHandler.HandleAddonProxiesRestart))
	http.HandleFunc("/admin/restart", adminHandler.AuthMiddleware(adminHandler.HandleRestart))
	http.HandleFunc("/admin/rbn-data", adminHandler.AuthMiddleware(adminHandler.HandleRBNData))
	http.HandleFunc("/admin/rbn-data/refresh", adminHandler.AuthMiddleware(adminHandler.HandleRBNRefresh))
	http.HandleFunc("/admin/wspr-rank", adminHandler.AuthMiddleware(adminHandler.HandleWSPRRank))
	http.HandleFunc("/admin/psk-rank", adminHandler.AuthMiddleware(adminHandler.HandlePSKRank))
	http.HandleFunc("/admin/lookup/test", adminHandler.AuthMiddleware(adminHandler.HandleLookupTest))
	http.HandleFunc("/admin/lookup/stats", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		handleLookupStats(w, r, config)
	}))
	http.HandleFunc("/admin/dxcluster/test", adminHandler.AuthMiddleware(adminHandler.HandleDXClusterTest))

	// Real-time SSE feeds (admin only)
	http.HandleFunc("/admin/decoder/stream", adminHandler.AuthMiddleware(HandleDecoderStream(decoderSSEHub)))
	http.HandleFunc("/admin/cwskimmer/stream", adminHandler.AuthMiddleware(HandleCWSkimmerStream(cwSkimmerSSEHub)))

	// Real-time SSE feeds (public, defaultSSEMaxConnsPerIP concurrent connections
	// per IP; over that, an IP's oldest stream is displaced by its newest).
	// Bypassed IPs (timeout_bypass_ips) are exempt from the connection limit.
	decoderSSELimiter := NewSSEIPLimiter(defaultSSEMaxConnsPerIP)
	cwSkimmerSSELimiter := NewSSEIPLimiter(defaultSSEMaxConnsPerIP)
	voiceActivitySSELimiter := NewSSEIPLimiter(defaultSSEMaxConnsPerIP)
	dxClusterSSELimiter := NewSSEIPLimiter(defaultSSEMaxConnsPerIP)
	noiseFloorSpectrumSSELimiter := NewSSEIPLimiter(defaultSSEMaxConnsPerIP)
	http.HandleFunc("/api/decoder/stream", HandlePublicDecoderStream(decoderSSEHub, decoderSSELimiter, &config.Server))
	http.HandleFunc("/api/cwskimmer/stream", HandlePublicCWSkimmerStream(cwSkimmerSSEHub, cwSkimmerSSELimiter, &config.Server))
	http.HandleFunc("/api/voice-activity/stream", HandlePublicVoiceActivityStream(voiceActivitySSEHub, voiceActivitySSELimiter, &config.Server))
	http.HandleFunc("/api/dxcluster/stream", HandlePublicDXClusterStream(dxClusterSSEHub, dxClusterSSELimiter, &config.Server))
	http.HandleFunc("/api/dxcluster/inject", HandleDXSpotInject(dxCluster, &config.DXCluster, &config.Server))
	http.HandleFunc("/api/noisefloor/spectrum/stream", HandleNoiseFloorSpectrumStream(noiseFloorMonitor, config, noiseFloorSpectrumSSELimiter, &config.Server))

	// Public notification stream (SSE). Password-protected; returns 503 until the
	// "sse_stream" notification channel is enabled in the admin UI.
	notificationSSELimiter := NewSSEIPLimiter(defaultSSEMaxConnsPerIP)
	http.HandleFunc(sseStreamPath, HandleNotificationStream(notificationSSE, notificationSSELimiter, &config.Server))

	// Widget management endpoints (admin auth, or a host listed in admin.widget_trusted_hosts)
	if len(config.Admin.WidgetTrustedHosts) > 0 {
		log.Printf("Widget management: hosts %v may call /admin/widgets/* without the admin password", config.Admin.WidgetTrustedHosts)
	}
	// The v2 interface's own view of the enabled set: the manifests it builds its
	// panel registry from, and the bundles it mounts. Public and unauthenticated,
	// like every other v2 read — these are the panels this receiver serves to
	// whoever is listening to it. See static/v2/CUSTOM_PANELS.md §3.2.
	//
	// Deliberately not the v1 injection path: the mobile and desktop clients load
	// their own copy of the v2 shell and never reach the Go template, so anything
	// templated into the page would exist in a browser and nowhere else.
	http.HandleFunc("/api/v2/panels", widgetManager.HandlePanelList)
	http.HandleFunc("/api/v2/panels/", widgetManager.HandlePanelBody)

	http.HandleFunc("/admin/widgets/enabled", widgetManager.AuthMiddleware(adminHandler, widgetManager.HandleEnabled))
	http.HandleFunc("/admin/widgets/mine", widgetManager.AuthMiddleware(adminHandler, widgetManager.HandleMine))
	http.HandleFunc("/admin/widgets/public", widgetManager.AuthMiddleware(adminHandler, widgetManager.HandlePublic))
	http.HandleFunc("/admin/widgets/public-with-instances", widgetManager.AuthMiddleware(adminHandler, widgetManager.HandlePublicWithInstances))
	http.HandleFunc("/admin/widgets/create", widgetManager.AuthMiddleware(adminHandler, widgetManager.HandleCreate))
	http.HandleFunc("/admin/widgets/update", widgetManager.AuthMiddleware(adminHandler, widgetManager.HandleUpdate))
	http.HandleFunc("/admin/widgets/delete", widgetManager.AuthMiddleware(adminHandler, widgetManager.HandleDelete))
	http.HandleFunc("/admin/widgets/versions", widgetManager.AuthMiddleware(adminHandler, widgetManager.HandleVersions))
	http.HandleFunc("/admin/widgets/version", widgetManager.AuthMiddleware(adminHandler, widgetManager.HandleVersionContent))

	// Register SSH proxy route (admin authentication required)
	if sshProxy != nil {
		http.HandleFunc("/terminal/", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
			sshProxy.ServeHTTP(w, r)
		}))
		log.Printf("SSH terminal proxy enabled at /terminal (proxying to http://%s:%d)",
			config.SSHProxy.Host, config.SSHProxy.Port)
	}

	// Register GPSDO proxy route (admin authentication required).
	// Registered unconditionally so the route is always present; the proxy's
	// ServeHTTP returns 503 when disabled.  Reconfigure is called by
	// AdminHandler.handlePutConfig when the config is saved, enabling live
	// enable/disable/host/port changes without a server restart.
	http.HandleFunc("/gpsdo/", adminHandler.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		gpsdoProxy.ServeHTTP(w, r)
	}))
	log.Printf("GPSDO proxy route registered at /gpsdo/ (target=http://%s:%d)",
		config.GPSDO.Host, config.GPSDO.Port)

	// Register the dynamic addon proxy router as a single catch-all for /addon/.
	// Individual routes are managed at runtime by addonRouter.Register/Update/Deregister
	// so that add/edit/delete operations in the admin UI take effect immediately
	// without requiring a server restart.
	http.Handle("/addon/", addonRouter)

	// Open log file for HTTP request logging (if enabled)
	var logFile *os.File
	if config.Server.LogFileEnabled {
		// If LogFile is a relative path and we have a config directory, prepend it
		logFilePath := config.Server.LogFile
		if *configDir != "." && !strings.HasPrefix(logFilePath, "/") {
			logFilePath = *configDir + "/" + logFilePath
		}
		var err error
		logFile, err = os.OpenFile(logFilePath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644)
		if err != nil {
			log.Fatalf("Failed to open log file %s: %v", logFilePath, err)
		}
		defer logFile.Close()
		log.Printf("HTTP request logging enabled: %s", logFilePath)
	} else {
		log.Printf("HTTP request logging disabled")
	}

	// Parse index.html template for custom HTML injection
	var parseErr error
	indexTemplate, parseErr = template.ParseFiles("static/index.html")
	if parseErr != nil {
		log.Fatalf("Failed to parse index.html template: %v", parseErr)
	}
	log.Printf("Parsed index.html template successfully")

	// Same for the v2 shell, which takes the same custom head/body HTML.
	v2IndexTemplate, parseErr = template.ParseFiles("static/v2/index.html")
	if parseErr != nil {
		log.Fatalf("Failed to parse v2 index.html template: %v", parseErr)
	}
	log.Printf("Parsed v2 index.html template successfully")

	// HTTP Ogg/Opus audio stream for Android Chrome lock-screen media widget.
	// Only activates when media session is enabled (opt-in) and a binary WebSocket
	// audio session already exists for the given user_session_id.
	// Apple devices use the existing MediaStreamDestination bridge instead.
	// DELETE /audio/stream immediately resumes WebSocket audio without waiting for
	// the HTTP connection to time out (called by the client on MediaSession disable).
	{
		getHandler := HandleAudioStream(sessions, config)
		deleteHandler := HandleStopAudioStream(sessions)
		http.HandleFunc("/audio/stream", func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodDelete {
				deleteHandler(w, r)
			} else {
				getHandler(w, r)
			}
		})
	}

	// Handle /ads.txt endpoint
	http.HandleFunc("/ads.txt", func(w http.ResponseWriter, r *http.Request) {
		handleAdsTxt(w, r, config)
	})

	// Handle index.html with template, serve other static files normally
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" || r.URL.Path == "/index.html" {
			handleIndexPage(w, r, config, widgetManager)
			return
		}
		// The v2 shell is templated too, for the same custom head/body HTML.
		// Everything else under /v2/ (dist, vendor, fonts) falls through to the
		// file server below. A bare /v2 is redirected here by it first.
		if r.URL.Path == "/v2/" || r.URL.Path == "/v2/index.html" {
			handleV2IndexPage(w, r, config)
			return
		}
		// Serve PWA manifest dynamically so the app name includes the callsign
		if r.URL.Path == "/site.webmanifest" {
			handleManifest(w, r, config)
			return
		}
		// Serve other static files
		fs := http.FileServer(http.Dir("static"))
		fs.ServeHTTP(w, r)
	})

	// Wrap the default ServeMux with middleware layers (applied in reverse order)
	// Order: ban (IP + country) -> CORS -> logging
	var handler http.Handler = http.DefaultServeMux
	handler = corsMiddleware(config, handler)
	// Always wrap with httpLogger (it handles both file and in-memory logging)
	handler = httpLogger(logFile, geoIPService, handler)
	// Ban middleware runs first (before logging) to block banned IPs, countries, and ASNs early
	handler = banMiddleware(config, ipBanManager, countryBanManager, asnBanManager, handler)
	handler = serverHeaderMiddleware(uberSDRServerHeader, handler)

	// Start HTTP server
	server := &http.Server{
		Addr:    config.Server.Listen,
		Handler: handler,
	}

	// Every listener the signal handler has to stop.  The KiwiSDR and WebSDR
	// servers are created further down, after the handler goroutine is already
	// running, so they are registered with the group rather than captured.
	httpServers := newHTTPServerGroup(httpShutdownGrace)
	httpServers.Add("main", server)

	// Closed once the shutdown sequence has finished draining.  main waits on
	// it before running its deferred teardown, because that teardown closes
	// resources (the memory-mapped GeoIP databases, radiod, the SQLite handle)
	// that in-flight handlers are still using.
	shutdownComplete := make(chan struct{})

	// Handle graceful shutdown
	go func() {
		sigChan := make(chan os.Signal, 1)
		signal.Notify(sigChan, os.Interrupt, syscall.SIGTERM)
		<-sigChan

		defer close(shutdownComplete)

		log.Println("Shutting down server...")

		// Publish shutdown notification synchronously before tearing down sessions,
		// so notifiers (Telegram, webhook, etc.) have a chance to dispatch.
		notifManager.Publish(ServerStartupEvent{
			Version:   Version,
			Callsign:  config.Admin.Callsign,
			Name:      config.Admin.Name,
			Component: "shutdown",
			Reason:    "signal",
		})

		// Clean up all active sessions first: this closes the WebSockets, which
		// is what lets their handlers return so the servers can drain.
		sessions.Shutdown()

		// Then stop every HTTP listener and wait for the handlers to finish.
		httpServers.ShutdownAll()
	}()

	// Start KiwiSDR compatibility server on separate port if enabled
	const kiwiSDRListenAddr = ":8073"
	var kiwiServer *http.Server
	if config.Server.EnableKiwiSDR {
		// Create separate HTTP server for KiwiSDR protocol
		kiwiMux := http.NewServeMux()

		// Check if kiwi directory exists and log it
		kiwiDir := "kiwi"
		if _, err := os.Stat(kiwiDir); os.IsNotExist(err) {
			log.Printf("Warning: kiwi directory not found at %s", kiwiDir)
		} else {
			log.Printf("KiwiSDR static files will be served from: %s", kiwiDir)
		}

		// Serve static files from kiwi directory
		kiwiFS := http.FileServer(http.Dir(kiwiDir))

		// Register specific endpoints first (they take precedence over the file server)
		kiwiMux.HandleFunc("/status", kiwiHandler.HandleKiwiStatus)  // KiwiSDR status endpoint
		kiwiMux.HandleFunc("/users", kiwiHandler.HandleKiwiUsers)    // KiwiSDR users endpoint
		kiwiMux.HandleFunc("/snr", kiwiHandler.HandleKiwiSNR)        // KiwiSDR SNR endpoint
		kiwiMux.HandleFunc("/s-meter", kiwiHandler.HandleKiwiSMeter) // KiwiSDR S-meter endpoint

		// KiwiSDR WebSocket endpoint with /ws/ prefix
		kiwiMux.HandleFunc("/ws/", kiwiHandler.HandleKiwiWebSocket)

		// KiwiSDR version endpoint
		kiwiMux.HandleFunc("/VER", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)

			// Generate timestamp in nanoseconds (Unix epoch time * 1e9)
			ts := time.Now().UnixNano()

			// Return version info in KiwiSDR format
			// maj: major version, min: minor version, ts: timestamp in nanoseconds, sp: spare field
			maj, min := config.Server.KiwiSDRVersionParts()
			response := map[string]interface{}{
				"maj": maj,
				"min": min,
				"ts":  ts,
				"sp":  0,
			}

			if err := json.NewEncoder(w).Encode(response); err != nil {
				log.Printf("Error encoding /VER response: %v", err)
			}
		})

		// Handle WebSocket connections and static files
		// WebSocket paths can be:
		// - /<timestamp>/SND or /<timestamp>/W/F (native KiwiSDR)
		// - /kiwi/<timestamp>/SND or /kiwi/<timestamp>/W/F (with prefix)
		// Static files are everything else
		kiwiMux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			path := r.URL.Path

			// Check if this is a WebSocket connection
			isWebSocket := false

			if path != "/" && len(path) > 1 {
				parts := strings.Split(strings.Trim(path, "/"), "/")

				// Check for /kiwi/<timestamp>/SND or /kiwi/<timestamp>/W/F format
				if len(parts) >= 3 && parts[0] == "kiwi" && len(parts[1]) >= 10 {
					// Check if second part is all digits (timestamp)
					isTimestamp := true
					for _, c := range parts[1] {
						if c < '0' || c > '9' {
							isTimestamp = false
							break
						}
					}
					if isTimestamp {
						isWebSocket = true
					}
				} else if len(parts) >= 2 && len(parts[0]) >= 10 {
					// Check for /<timestamp>/SND or /<timestamp>/W/F format
					// First part should be all digits (timestamp)
					isTimestamp := true
					for _, c := range parts[0] {
						if c < '0' || c > '9' {
							isTimestamp = false
							break
						}
					}
					if isTimestamp {
						isWebSocket = true
					}
				}
			}

			if isWebSocket {
				// This is a WebSocket connection
				if DebugMode {
					log.Printf("KiwiSDR WebSocket connection detected: %s", path)
				}
				kiwiHandler.HandleKiwiWebSocket(w, r)
				return
			}

			// Otherwise, serve static files. The files carrying a
			// kiwi_check_js_version stamp get the configured version
			// written in, or the browser flags them as stale.
			maj, min := config.Server.KiwiSDRVersionParts()
			if serveKiwiStampedJS(w, r, kiwiDir, maj, min) {
				return
			}
			kiwiFS.ServeHTTP(w, r)
		})

		kiwiServer = &http.Server{
			Addr: kiwiSDRListenAddr,
			// The KiwiSDR port gets the same ban enforcement as the main
			// listener. Without this the only check on this port is the
			// hand-rolled IP ban inside HandleKiwiWebSocket, which leaves
			// /status, /users, /snr, /s-meter, /VER and the static UI reachable
			// by banned User-Agents, countries and ASNs.
			Handler: serverHeaderMiddleware(kiwiSDRServerHeader(&config.Server), banMiddleware(config, ipBanManager, countryBanManager, asnBanManager, kiwiMux)),
		}

		httpServers.Add("KiwiSDR", kiwiServer)

		go func() {
			log.Printf("KiwiSDR protocol server listening on %s", kiwiSDRListenAddr)
			log.Printf("KiwiSDR clients can connect to this port (e.g., kiwirecorder.py -s host -p %s)", strings.TrimPrefix(kiwiSDRListenAddr, ":"))
			if err := kiwiServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
				log.Printf("KiwiSDR server error: %v", err)
			}
		}()

		// Add to shutdown handler
		defer func() {
			if kiwiServer != nil {
				if err := kiwiServer.Close(); err != nil {
					log.Printf("Error closing KiwiSDR server: %v", err)
				}
			}
		}()
	} else {
		log.Printf("KiwiSDR protocol compatibility disabled")
	}

	// Start WebSDR compatibility server on separate port if enabled
	const websdrListenAddr = ":8901"
	var websdrServer *http.Server
	if config.Server.EnableWebSDR {
		// Listen on the WebSDR port.  A raw TCP router intercepts
		// /~~orgstatus requests (websdr.org sends HTTP/1.1 without a
		// Host header, which Go's http.Server rejects).  All other
		// connections are forwarded to the http.Server via a channel-
		// based virtual listener.
		ln, err := net.Listen("tcp", websdrListenAddr)
		if err != nil {
			log.Fatalf("WebSDR: failed to listen on %s: %v", websdrListenAddr, err)
		}
		chListener := newChannelListener(ln.Addr())

		websdrServer = &http.Server{
			// Ban enforcement sits inside the Server-header middleware so that
			// 403 responses still identify themselves as WebSDR. Note that
			// /~~orgstatus is not covered: websdrTCPRouter answers it with raw
			// socket I/O before the http.Server ever sees the connection. That
			// path is the websdr.org directory keep-alive, which carries no
			// User-Agent and must keep working regardless.
			Handler: WebSDRServerHeaderMiddleware(banMiddleware(config, ipBanManager, countryBanManager, asnBanManager, websdrHandler)),
		}

		httpServers.Add("WebSDR", websdrServer)

		// Start the http.Server on the channel listener (non-orgstatus traffic).
		go func() {
			if err := websdrServer.Serve(chListener); err != nil && err != http.ErrServerClosed {
				log.Printf("WebSDR server error: %v", err)
			}
		}()

		// Start the raw TCP router (accept loop).
		go func() {
			log.Printf("WebSDR protocol server listening on %s", websdrListenAddr)
			log.Printf("WebSDR clients can connect to this port (e.g., http://host%s)", websdrListenAddr)
			websdrTCPRouter(ln, chListener, websdrHandler)
		}()

		defer func() {
			if websdrServer != nil {
				if err := websdrServer.Close(); err != nil {
					log.Printf("Error closing WebSDR server: %v", err)
				}
			}
		}()

		// Register with the websdr.org public directory.  This is the
		// outbound half of the protocol; the inbound /~~orgstatus callback
		// is served by websdrTCPRouter above.  Both must work for the
		// receiver to appear in the listing.
		if !websdrOrgRegistrationEnabled {
			log.Printf("websdr.org: directory registration disabled in this build")
		} else if config.Server.WebSDRRegisterWebSDROrg {
			websdrRegistrar := NewWebSDROrgRegistrar(config)
			websdrRegistrar.Start()
			defer websdrRegistrar.Stop()
		} else {
			log.Printf("websdr.org: directory registration disabled")
		}
	} else {
		log.Printf("WebSDR protocol compatibility disabled")
	}

	// Start server
	log.Printf("Server listening on %s", config.Server.Listen)
	log.Println("Open http://localhost:8080 in your browser")

	// Start instance reporter after HTTP server is listening
	if instanceReporter != nil {
		if err := instanceReporter.Start(); err != nil {
			log.Printf("Warning: Failed to start instance reporter: %v", err)
		} else {
			defer instanceReporter.Stop()
		}
	}

	// Start rx.kiwisdr.com public directory registration if configured.
	// Requires both enable_kiwisdr (KiwiSDR protocol server) and
	// kiwisdr_register_kiwisdrcom to be true, because the directory entry
	// points clients at the KiwiSDR-compatible port.
	//
	// Two-phase registration (mirroring KiwiSDR firmware net/services.cpp):
	//   Phase 1: periodic GET /php/update.php every 45 min (pub=not_valid until
	//            kiwisdr.com reverse-probes our /status endpoint).
	//   Phase 2: one-shot GET /php/my_kiwi.php after first reverse probe succeeds.
	if config.Server.EnableKiwiSDR && config.Server.KiwiSDRRegisterKiwiSDRCom {
		kiwiRegistrar := NewKiwiSDRComRegistrar(config)
		// Wire the registrar into the /status handler so reverse probes are detected.
		kiwiHandler.SetKiwiRegistrar(kiwiRegistrar)
		kiwiRegistrar.Start()
		defer kiwiRegistrar.Stop()
		log.Printf("kiwisdr.com: public directory registration enabled (update.php every 45 min + one-shot my_kiwi.php)")
	}

	if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("Server error: %v", err)
	}

	// ListenAndServe returns the moment Shutdown closes the listener, well
	// before the handlers it is draining have returned.  Wait for the shutdown
	// sequence to finish before falling into the deferred teardown, otherwise a
	// request still in flight can read a closed database — and because the
	// GeoIP readers are memory-mapped, "read a closed database" means SIGSEGV,
	// not an error.  Bounded so a wedged handler cannot hang the exit.
	select {
	case <-shutdownComplete:
	case <-time.After(httpShutdownGrace + 5*time.Second):
		log.Println("Shutdown sequence did not complete in time, continuing with teardown")
	}

	log.Println("Server stopped")
}

// ConnectionCheckRequest represents the request body for connection check
type ConnectionCheckRequest struct {
	UserSessionID string `json:"user_session_id"`
	Password      string `json:"password,omitempty"`   // Optional password for bypass authentication
	HumanPass     string `json:"human_pass,omitempty"` // From /api/human/verify, where server.human_check is on
}

// ConnectionCheckResponse represents the response for connection check
type ConnectionCheckResponse struct {
	ClientIP               string   `json:"client_ip"`
	Allowed                bool     `json:"allowed"`
	Reason                 string   `json:"reason,omitempty"`
	SessionTimeout         int      `json:"session_timeout"`           // Session inactivity timeout in seconds (0 = no timeout)
	MaxSessionTime         int      `json:"max_session_time"`          // Maximum session time in seconds (0 = unlimited)
	Bypassed               bool     `json:"bypassed"`                  // Whether the IP is in the timeout bypass list
	AllowedIQModes         []string `json:"allowed_iq_modes"`          // List of IQ modes the user can access
	DailyTimeUsedSecs      int64    `json:"daily_time_used_secs"`      // Seconds used in the rolling 24-hour window (0 if no limit)
	DailyTimeRemainingSecs int64    `json:"daily_time_remaining_secs"` // Seconds remaining today (-1 = unlimited)
	// VFOs is how many audio channels this listener may hold at once (/ws
	// vfo=0..VFOs-1); see session_secondary_audio.go.  Absent from older
	// servers, which a client reads as 1.
	VFOs int `json:"vfos"`
	// SpectrumVFOs is how many spectrum feeds this listener may hold at once
	// (/ws/user-spectrum vfo=0..SpectrumVFOs-1); see
	// session_secondary_spectrum.go.  The same figure as VFOs — one setting
	// covers both — but a field of its own, because its presence is what says
	// the server understands vfo= on the spectrum socket.  A server from
	// before that would take a second spectrum socket as a reconnect of the
	// first and close the main one, so a client must not open one on VFOs
	// alone; absent, it reads as 1.
	SpectrumVFOs int `json:"spectrum_vfos"`
	// Code is set on a refusal the client can do something about, and
	// HumanChallenge is what it needs for HumanCheckRequired; see human_check.go.
	Code           string          `json:"code,omitempty"`
	HumanChallenge *HumanChallenge `json:"human_challenge,omitempty"`
}

// handleConnectionCheck checks if a connection will be allowed before WebSocket upgrade
func handleConnectionCheck(w http.ResponseWriter, r *http.Request, sessions *SessionManager, ipBanManager *IPBanManager, rateLimiter *ConnectionRateLimiter) {
	w.Header().Set("Content-Type", "application/json")

	// Only accept POST requests
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		json.NewEncoder(w).Encode(ConnectionCheckResponse{
			Allowed: false,
			Reason:  "Method not allowed, use POST",
		})
		return
	}

	// Parse request body first to get password for bypass check
	var req ConnectionCheckRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(ConnectionCheckResponse{
			Allowed: false,
			Reason:  "Invalid request body",
		})
		return
	}

	// Get client IP
	clientIP := getClientIP(r)

	// If a password was provided but doesn't match the configured bypass password, reject immediately
	passwordResult := sessions.config.Server.CheckBypassPassword(clientIP, req.Password)
	switch passwordResult {
	case bypassPasswordLocked:
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(ConnectionCheckResponse{
			Allowed: false,
			Reason:  "Too many wrong passwords. Please wait 15 minutes before trying again.",
		})
		return
	case bypassPasswordWrong:
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(ConnectionCheckResponse{
			Allowed: false,
			Reason:  "Invalid bypass password",
		})
		return
	}

	// Check if this IP is bypassed (or valid password provided) - bypassed IPs skip rate limiting
	isBypassed := sessions.config.Server.IsIPTimeoutBypassed(clientIP, req.Password)

	// If bypassed_users_only is enabled, reject non-bypassed users immediately.
	// This triggers the password prompt in the browser UI (same as when all slots are full).
	if sessions.config.Server.BypassedUsersOnly && !isBypassed {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(ConnectionCheckResponse{
			Allowed: false,
			Reason:  "This receiver requires a password to access",
		})
		return
	}

	// Check rate limit (10 requests per minute per IP by default) - skip for bypassed IPs
	if !isBypassed && !rateLimiter.AllowRequest(clientIP) {
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(ConnectionCheckResponse{
			Allowed: false,
			Reason:  "Rate limit exceeded. Please wait before trying again.",
		})
		return
	}

	// isBypassed was already checked above for rate limiting
	sessionTimeout := sessions.config.Server.SessionTimeout
	maxSessionTime := sessions.config.Server.MaxSessionTime

	// If session_timeout is 0, use max_session_time value
	if sessionTimeout == 0 && maxSessionTime > 0 {
		sessionTimeout = maxSessionTime
	}

	if isBypassed {
		// Bypassed IPs get 0 for both timeouts (unlimited)
		sessionTimeout = 0
		maxSessionTime = 0
	}

	// Build list of allowed IQ modes for this user
	// Bypassed users get all modes, instance reporter gets IQ48, non-bypassed users get public modes only
	allowedIQModes := []string{}
	wideIQModes := []string{"iq48", "iq96", "iq192", "iq384"}
	isInstanceReporter := sessions.config.InstanceReporting.IsInstanceReporter(clientIP)

	if isBypassed {
		// Bypassed users can access all wide IQ modes
		allowedIQModes = wideIQModes
	} else if isInstanceReporter {
		// Instance reporter can access IQ48 only
		allowedIQModes = []string{"iq48"}
	} else {
		// Non-bypassed users can only access public IQ modes
		for _, mode := range wideIQModes {
			if sessions.config.Server.PublicIQModes[mode] {
				allowedIQModes = append(allowedIQModes, mode)
			}
		}
	}

	// Compute daily time usage for the response (always populated; -1 = unlimited for bypassed)
	var dailyTimeUsed int64
	var dailyTimeRemaining int64 = -1 // -1 = unlimited
	if !isBypassed && sessions.config.Server.MaxDailyTimePerIP > 0 {
		dailyTimeUsed = sessions.dailyTracker.GetUsedSeconds(clientIP)
		remaining := int64(sessions.config.Server.MaxDailyTimePerIP) - dailyTimeUsed
		if remaining < 0 {
			remaining = 0
		}
		dailyTimeRemaining = remaining
	}

	response := ConnectionCheckResponse{
		ClientIP:               clientIP,
		Allowed:                true,
		SessionTimeout:         sessionTimeout,
		MaxSessionTime:         maxSessionTime,
		Bypassed:               isBypassed,
		AllowedIQModes:         allowedIQModes,
		DailyTimeUsedSecs:      dailyTimeUsed,
		DailyTimeRemainingSecs: dailyTimeRemaining,
		VFOs:                   sessions.config.Server.AudioVFOLimit(clientIP, req.Password),
		SpectrumVFOs:           sessions.config.Server.AudioVFOLimit(clientIP, req.Password),
	}

	// Check if IP is banned
	if ipBanManager.IsBanned(clientIP) {
		response.Allowed = false
		response.Reason = "Your IP address has been banned"
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(response)
		return
	}

	// Check if the User-Agent matches a banned pattern. banMiddleware skips
	// /connection because the bypass password is in the request body, so this
	// is where the check happens for this endpoint — bypassed users are exempt.
	if !isBypassed && ipBanManager.IsUserAgentBanned(r.Header.Get("User-Agent")) {
		response.Allowed = false
		response.Reason = "Your browser or client has been banned"
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(response)
		return
	}

	// Validate user session ID - must be a valid UUID
	if !isValidUUID(req.UserSessionID) {
		response.Allowed = false
		response.Reason = "Invalid or missing user_session_id"
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(response)
		return
	}

	// Check if this UUID has been kicked
	if sessions.IsUUIDKicked(req.UserSessionID) {
		response.Allowed = false
		response.Reason = "Your session has been terminated. Please refresh the page."
		w.WriteHeader(http.StatusGone) // 410 Gone - resource permanently unavailable
		json.NewEncoder(w).Encode(response)
		return
	}

	// Check if max sessions limit would be exceeded
	// Skip this check if the IP is in the bypass list or valid password provided
	if !sessions.config.Server.IsIPTimeoutBypassed(clientIP, req.Password) {
		if !sessions.CanAcceptNewUUID(req.UserSessionID) {
			uniqueCount := sessions.GetNonBypassedUserCount()
			maxSessions := sessions.config.Server.MaxSessions
			response.Allowed = false
			response.Reason = fmt.Sprintf("Maximum unique users reached (%d of %d)", uniqueCount, maxSessions)
			w.WriteHeader(http.StatusServiceUnavailable)
			json.NewEncoder(w).Encode(response)
			return
		}
	}

	// Check if max unique users per IP limit would be exceeded
	// Skip this check if the IP is in the bypass list or valid password provided
	if !sessions.config.Server.IsIPTimeoutBypassed(clientIP, req.Password) {
		if !sessions.CanAcceptNewIP(clientIP, req.UserSessionID) {
			maxSessionsIP := sessions.config.Server.MaxSessionsIP
			response.Allowed = false
			response.Reason = fmt.Sprintf("Maximum unique users per IP reached (%d)", maxSessionsIP)
			w.WriteHeader(http.StatusServiceUnavailable)
			json.NewEncoder(w).Encode(response)
			return
		}
	}

	// Check rolling 24-hour per-IP time budget
	// Skip this check if the IP is in the bypass list or valid password provided
	if !isBypassed && sessions.config.Server.MaxDailyTimePerIP > 0 {
		if sessions.dailyTracker.IsLimitExceeded(clientIP, sessions.config.Server.MaxDailyTimePerIP) {
			response.Allowed = false
			response.Reason = fmt.Sprintf("Daily time limit reached (%d minutes per 24 hours). Please try again later.", sessions.config.Server.MaxDailyTimePerIP/60)
			w.WriteHeader(http.StatusTooManyRequests)
			json.NewEncoder(w).Encode(response)
			return
		}
	}

	// Last, so that nobody does the check for a receiver that would still say no
	humanPassID := humanUnchecked
	if sessions.humanCheck.refuseProgram(r, sessions, clientIP, passwordResult == bypassPasswordOK) {
		response.Allowed = false
		response.Reason = programNotApprovedReason
		response.Code = ProgramNotApproved
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(response)
		return
	}
	if hc := sessions.humanCheck; hc.On() {
		var ok bool
		humanPassID, ok = hc.allow(r, sessions, clientIP, req.UserSessionID, req.HumanPass, passwordResult == bypassPasswordOK)
		if !ok {
			challenge := hc.newChallenge(clientIP)
			response.Allowed = false
			response.Reason = "This receiver needs a human check. Please use a web browser."
			response.Code = HumanCheckRequired
			response.HumanChallenge = &challenge
			w.WriteHeader(http.StatusForbidden)
			json.NewEncoder(w).Encode(response)
			return
		}
	}

	// Connection is allowed - store User-Agent and bind UUID to IP
	userAgent := r.Header.Get("User-Agent")
	if userAgent != "" {
		sessions.SetUserAgent(req.UserSessionID, userAgent)
	}
	if sessions.humanCheck.guards() {
		sessions.admitHuman(req.UserSessionID, humanPassID)
	}

	// Bind UUID to IP address for security
	existingIP := sessions.GetUUIDIP(req.UserSessionID)
	if existingIP != "" && existingIP != clientIP {
		log.Printf("/connection: UUID %s rebinding from IP %s to %s", req.UserSessionID, existingIP, clientIP)
	} else if existingIP == "" {
		log.Printf("/connection: UUID %s bound to IP %s (new binding)", req.UserSessionID, clientIP)
	} else {
		log.Printf("/connection: UUID %s confirmed binding to IP %s (same IP)", req.UserSessionID, clientIP)
	}
	sessions.SetUUIDIP(req.UserSessionID, clientIP)

	// Start async reverse DNS lookup for this client IP (no-op if already in progress or done)
	sessions.PrefetchReverseDNS(clientIP)

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(response)
}

// handleManifest serves the PWA web app manifest dynamically so the app name
// includes the operator's callsign (e.g. "UberSDR (G0ABC)").
func handleManifest(w http.ResponseWriter, r *http.Request, config *Config) {
	appName := "UberSDR"
	shortName := "UberSDR"
	if cs := strings.ToUpper(strings.TrimSpace(config.Admin.Callsign)); cs != "" {
		appName = fmt.Sprintf("UberSDR (%s)", cs)
		shortName = cs
	}

	manifest := map[string]any{
		"name":       appName,
		"short_name": shortName,
		"description": "Web-based SDR platform for amateur radio enthusiasts with " +
			"real-time HF spectrum access.",
		// The app's identity, and it must never change. Without an explicit id a
		// browser derives one from start_url, so moving start_url to /v2/ would
		// have made this a *different* app: everyone who had already installed
		// UberSDR would have kept an icon opening the old interface, and a second
		// entry would have appeared beside it. Pinned to "/" because that is the
		// id those existing installs were given.
		"id": "/",
		// Where the installed app opens. v2 is the interface now; v1 is still
		// served and still reachable, but it is not what the icon is for.
		"start_url": "/v2/",
		// Deliberately the whole site rather than /v2/. Scope is what stays
		// inside the app window, and the stats pages, the admin pages and the
		// addon dashboards are all one host — narrowing it to /v2/ would spill
		// every one of those out into a browser tab.
		"scope":            "/",
		"display":          "standalone",
		"orientation":      "any",
		"background_color": "#2c3e50",
		"theme_color":      "#2c3e50",
		"icons": []map[string]string{
			{"src": "/images/favicon-16x16.png", "sizes": "16x16", "type": "image/png"},
			{"src": "/images/favicon-32x32.png", "sizes": "32x32", "type": "image/png"},
			{"src": "/images/apple-touch-icon.png", "sizes": "180x180", "type": "image/png"},
			{"src": "/images/android-chrome-192x192.png", "sizes": "192x192", "type": "image/png", "purpose": "any maskable"},
			{"src": "/images/android-chrome-512x512.png", "sizes": "512x512", "type": "image/png", "purpose": "any maskable"},
		},
		"categories": []string{"utilities", "entertainment"},
		"lang":       "en",
	}

	w.Header().Set("Content-Type", "application/manifest+json")
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	if err := json.NewEncoder(w).Encode(manifest); err != nil {
		log.Printf("Error encoding manifest: %v", err)
	}
}

// uuidRE matches a canonical lowercase UUID v4 (or any version) in the form
// xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx.  Only hex digits and hyphens in the
// correct positions are accepted — no surrounding whitespace, no braces.
var uuidRE = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// parseExcludeWidgets reads the ?exclude_widgets= query parameter and returns
// the set of widget UUIDs that should be suppressed from the page.
//
// Validation rules (all silent — invalid values are simply dropped):
//   - Parameter value is split on commas; leading/trailing whitespace stripped.
//   - At most 20 raw tokens are examined; any beyond that are ignored.
//   - Each token must match the canonical UUID regex (lowercase hex + hyphens).
//   - Tokens that are valid UUIDs but not in enabledSet are silently ignored.
func parseExcludeWidgets(r *http.Request, enabledSet map[string]bool) map[string]bool {
	raw := r.URL.Query().Get("exclude_widgets")
	if raw == "" {
		return nil
	}

	tokens := strings.Split(raw, ",")
	const maxTokens = 20
	if len(tokens) > maxTokens {
		tokens = tokens[:maxTokens]
	}

	excluded := make(map[string]bool)
	for _, tok := range tokens {
		tok = strings.TrimSpace(strings.ToLower(tok))
		if !uuidRE.MatchString(tok) {
			continue // not a valid UUID — drop silently
		}
		if !enabledSet[tok] {
			continue // valid UUID but not an enabled widget — drop silently
		}
		excluded[tok] = true
	}
	return excluded
}

// handleIndexPage serves the index.html template with custom HTML injection.
// Accepts an optional ?exclude_widgets=uuid1,uuid2,... query parameter that
// suppresses specific server-enabled widgets from being injected into the page.
//
// When ui.v2_interface is set, this redirects to /v2/ instead — before any of
// v1's markup is written, so the browser never fetches the page it is about to
// leave. ?v1 opts out for that navigation, which is how v1 stays reachable.
func handleIndexPage(w http.ResponseWriter, r *http.Request, config *Config, wm *WidgetManager) {
	if config.UI.V2Interface && !r.URL.Query().Has("v1") {
		// Carry the query string across: v2 reads share links from it (see
		// lib/share.js). The fragment needs no handling — browsers reapply it.
		target := "/v2/"
		if q := r.URL.RawQuery; q != "" {
			target += "?" + q
		}
		// The flag is a live admin toggle, so this redirect must never be
		// remembered by a cache once it is switched back off.
		w.Header().Set("Cache-Control", "no-store")
		http.Redirect(w, r, target, http.StatusFound)
		return
	}

	// Build the set of currently-enabled widget IDs for O(1) lookup.
	enabledSet := make(map[string]bool, len(config.Server.EnabledWidgets))
	for _, id := range config.Server.EnabledWidgets {
		enabledSet[id] = true
	}

	// Determine which widgets the client wants excluded.
	excluded := parseExcludeWidgets(r, enabledSet)

	// Build the filtered widget ID list (preserving original order).
	widgetIDs := config.Server.EnabledWidgets
	if len(excluded) > 0 {
		filtered := make([]string, 0, len(widgetIDs))
		for _, id := range widgetIDs {
			if !excluded[id] {
				filtered = append(filtered, id)
			}
		}
		widgetIDs = filtered
	}

	data := struct {
		CustomHeadHTML template.HTML
		CustomBodyHTML template.HTML
		WidgetsHTML    template.HTML
	}{
		CustomHeadHTML: template.HTML(config.Server.CustomHeadHTML),
		CustomBodyHTML: template.HTML(config.Server.CustomBodyHTML),
		WidgetsHTML:    wm.AssembleHTML(widgetIDs),
	}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	if err := indexTemplate.Execute(w, data); err != nil {
		// Ignore client-side disconnects (broken pipe, connection reset) — these are normal
		// and not indicative of a server-side problem.
		errStr := err.Error()
		if !strings.Contains(errStr, "broken pipe") && !strings.Contains(errStr, "connection reset by peer") {
			log.Printf("Error executing index template: %v", err)
		}
		return
	}
}

// handleV2IndexPage serves the v2 shell at /v2/ with per-receiver page metadata
// (see buildV2PageMeta) and the same custom head/body HTML that v1 gets, so an
// operator's analytics snippet or banner keeps working across both interfaces
// without being entered twice.
//
// Widgets are deliberately not injected: they are written against v1's DOM and
// its global JS objects, and v2 shares neither.
//
// Both fields are read from the live config pointer on every request, so the
// admin config tab's hot-update (see HandleConfig) applies with no restart.
func handleV2IndexPage(w http.ResponseWriter, r *http.Request, config *Config) {
	data := struct {
		Meta           V2PageMeta
		CustomHeadHTML template.HTML
		CustomBodyHTML template.HTML
	}{
		Meta:           buildV2PageMeta(config, r),
		CustomHeadHTML: template.HTML(config.Server.CustomHeadHTML),
		CustomBodyHTML: template.HTML(config.Server.CustomBodyHTML),
	}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	if err := v2IndexTemplate.Execute(w, data); err != nil {
		// Ignore client-side disconnects (broken pipe, connection reset) — these are normal
		// and not indicative of a server-side problem.
		errStr := err.Error()
		if !strings.Contains(errStr, "broken pipe") && !strings.Contains(errStr, "connection reset by peer") {
			log.Printf("Error executing v2 index template: %v", err)
		}
		return
	}
}

// handleAdsTxt serves the ads.txt content from config
func handleAdsTxt(w http.ResponseWriter, r *http.Request, config *Config) {
	// If custom_ads_txt is empty, return 404
	if config.Server.CustomAdsTxt == "" {
		http.NotFound(w, r)
		return
	}

	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	w.Write([]byte(config.Server.CustomAdsTxt))
}

// handleHealth handles health check requests
func handleHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(`{"status":"ok"}`))
}

// handleMyIP returns the client's IP address with optional GeoIP information
func handleMyIP(w http.ResponseWriter, r *http.Request, geoIPService *GeoIPService, config *Config) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)

	clientIP := getClientIP(r)

	response := map[string]interface{}{
		"ip": clientIP,
	}

	// Add GeoIP information if available
	if geoIPService != nil && geoIPService.IsEnabled() {
		if result, err := geoIPService.Lookup(clientIP, false); err == nil {
			// Add all available GeoIP fields
			response["country"] = result.Country
			response["country_code"] = result.CountryCode

			if result.Continent != "" {
				response["continent"] = result.Continent
			}
			if result.ContinentCode != "" {
				response["continent_code"] = result.ContinentCode
			}
			if result.City != "" {
				response["city"] = result.City
			}
			if result.PostalCode != "" {
				response["postal_code"] = result.PostalCode
			}
			if len(result.Subdivisions) > 0 {
				response["subdivisions"] = result.Subdivisions
			}
			if result.Latitude != nil {
				response["latitude"] = *result.Latitude
			}
			if result.Longitude != nil {
				response["longitude"] = *result.Longitude
			}
			if result.AccuracyRadius != nil {
				response["accuracy_radius_km"] = *result.AccuracyRadius
			}
			if result.TimeZone != "" {
				response["time_zone"] = result.TimeZone
			}
			if result.MetroCode != nil {
				response["metro_code"] = *result.MetroCode
			}
			if result.RegisteredCountry != "" {
				response["registered_country"] = result.RegisteredCountry
			}
			if result.RegisteredCountryCode != "" {
				response["registered_country_code"] = result.RegisteredCountryCode
			}
			if result.RepresentedCountry != "" {
				response["represented_country"] = result.RepresentedCountry
			}
			if result.RepresentedCountryCode != "" {
				response["represented_country_code"] = result.RepresentedCountryCode
			}
			if result.IsAnonymousProxy {
				response["is_anonymous_proxy"] = result.IsAnonymousProxy
			}
			if result.IsSatelliteProvider {
				response["is_satellite_provider"] = result.IsSatelliteProvider
			}

			// Calculate distance and bearing from instance to client if both have coordinates
			if result.Latitude != nil && result.Longitude != nil {
				instanceLat := config.Admin.GPS.Lat
				instanceLon := config.Admin.GPS.Lon

				// Calculate distance and bearing using the Haversine formula
				distanceKm, bearingDeg := CalculateDistanceAndBearing(
					instanceLat, instanceLon,
					*result.Latitude, *result.Longitude,
				)

				response["distance_km"] = distanceKm
				response["bearing_deg"] = bearingDeg
			}
		}
	}

	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding myip response: %v", err)
	}
}

// handleStats handles statistics requests
func handleStats(w http.ResponseWriter, r *http.Request, sessions *SessionManager, dxClusterWsHandler *DXClusterWebSocketHandler) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)

	// Get optional session_id parameter to prioritize current user
	currentSessionID := r.URL.Query().Get("session_id")

	// Get all active sessions
	sessions.mu.RLock()
	var currentUserSession map[string]interface{}
	otherSessions := make([]map[string]interface{}, 0, len(sessions.sessions))

	for _, session := range sessions.sessions {
		// Skip spectrum sessions, only include audio channels
		// Also skip sessions without a ClientIP address, and secondary VFOs:
		// this is a list of listeners, and those are a listener's extra ears.
		if !session.IsSpectrum && !session.IsSecondary && session.ClientIP != "" {
			session.mu.RLock()

			// Check if this IP is bypassed
			isBypassed := sessions.config.Server.IsIPTimeoutBypassed(session.ClientIP)

			// Skip bypassed IPs UNLESS it's the current user's session
			if isBypassed && session.ID != currentSessionID {
				session.mu.RUnlock()
				continue
			}

			sessionInfo := map[string]interface{}{
				"frequency":      session.Frequency,
				"mode":           session.Mode,
				"bandwidth":      session.Bandwidth,
				"bandwidth_low":  session.BandwidthLow,
				"bandwidth_high": session.BandwidthHigh,
				"created_at":     session.CreatedAt,
				"last_active":    session.LastActive,
				"country":        session.Country,
				"country_code":   session.CountryCode,
			}
			session.mu.RUnlock()

			// If this is the current user's session, save it separately
			if currentSessionID != "" && session.ID == currentSessionID {
				currentUserSession = sessionInfo
			} else {
				otherSessions = append(otherSessions, sessionInfo)
			}
		}
	}
	sessions.mu.RUnlock()

	// Build final list with current user first
	sessionList := make([]map[string]interface{}, 0, len(otherSessions)+1)
	if currentUserSession != nil {
		sessionList = append(sessionList, currentUserSession)
	}
	sessionList = append(sessionList, otherSessions...)

	// Enhance with GeoIP coordinates and chat username if available
	if sessions.geoIPService != nil && sessions.geoIPService.IsEnabled() || (dxClusterWsHandler != nil && dxClusterWsHandler.chatManager != nil) {
		for i := range sessionList {
			// Get the client IP and user_session_id from the original session data
			// We need to find the matching session to get the ClientIP and UserSessionID
			sessions.mu.RLock()
			for _, session := range sessions.sessions {
				if !session.IsSpectrum && !session.IsSecondary && session.ClientIP != "" {
					session.mu.RLock()
					// Match by checking if session info matches
					if sessionList[i]["frequency"] == session.Frequency &&
						sessionList[i]["created_at"] == session.CreatedAt {
						clientIP := session.ClientIP
						userSessionID := session.UserSessionID
						session.mu.RUnlock()

						// Perform GeoIP lookup if service is available
						if sessions.geoIPService != nil && sessions.geoIPService.IsEnabled() {
							if result, err := sessions.geoIPService.Lookup(clientIP, false); err == nil {
								// Add latitude and longitude if available
								if result.Latitude != nil {
									sessionList[i]["latitude"] = *result.Latitude
								}
								if result.Longitude != nil {
									sessionList[i]["longitude"] = *result.Longitude
								}
								// Add accuracy radius if available
								if result.AccuracyRadius != nil {
									sessionList[i]["accuracy_radius_km"] = *result.AccuracyRadius
								}
							}
						}

						// Add chat username if available
						if dxClusterWsHandler != nil && dxClusterWsHandler.chatManager != nil && userSessionID != "" {
							if username, exists := dxClusterWsHandler.chatManager.GetUsername(userSessionID); exists {
								sessionList[i]["chat_username"] = username
							}
						}
						break
					}
					session.mu.RUnlock()
				}
			}
			sessions.mu.RUnlock()
		}
	}

	// Add index numbers
	for i := range sessionList {
		sessionList[i]["index"] = i
	}

	response := map[string]interface{}{
		"active_sessions": len(sessionList),
		"channels":        sessionList,
	}

	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding stats: %v", err)
	}
}

// handleTestSpectrum creates a test spectrum session for debugging
func handleTestSpectrum(w http.ResponseWriter, r *http.Request, sessions *SessionManager) {
	w.Header().Set("Content-Type", "application/json")

	log.Println("TEST: Creating spectrum session...")
	session, err := sessions.CreateSpectrumSession()
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		log.Printf("TEST: Failed to create spectrum session: %v", err)
		return
	}

	log.Printf("TEST: Spectrum session created successfully: %s", session.ID)
	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": true,
		"session": session.GetInfo(),
	})
}

// handleBookmarks serves the bookmarks configuration, augmented with any
// currently-active EiBi shortwave broadcast entries when EiBi is enabled.
//
// Query parameters:
//
//	eibi=0         – exclude EiBi entries (default: include them when EiBi is loaded)
//	center=<Hz>    – centre frequency in Hz (0–30 000 000); when combined with width,
//	                 only bookmarks within [center-width, center+width] are returned
//	width=<Hz>     – half-span in Hz (0–30 000 000) around center (requires center)
//	limit=<N>      – maximum number of bookmarks to return; when set, bookmarks are
//	                 sampled uniformly across the frequency span so results are spread
//	                 evenly rather than bunched at the low end
func handleBookmarks(w http.ResponseWriter, r *http.Request, config *Config, eibi *EiBiSchedule) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)

	// Create a map of enabled extensions for quick lookup
	enabledExtensions := make(map[string]bool)
	for _, ext := range config.Extensions {
		enabledExtensions[ext] = true
	}

	// Filter bookmarks to only include enabled extensions, and to drop any this receiver
	// cannot tune.
	//
	// The range test is here, on the way out, rather than at config load: the shipped list
	// covers more than any one front end reaches — the 6m digital entries are there for a
	// receiver running at 129.6 Msps — and an operator must still see them in the admin
	// bookmarks tab, which reads bookmarks.yaml through /admin/bookmarks and flags them as
	// out of range rather than hiding them. Publishing one here would offer every visitor
	// a bookmark whose only possible outcome is a refused click.
	//
	// This is deliberately not the same answer as a *local* bookmark, which v2 keeps and
	// greys out: that one is the visitor's own record and losing it silently would be
	// worse than showing it unreachable.
	rx := config.Receiver
	filteredBookmarks := make([]Bookmark, 0, len(config.Bookmarks))
	for _, bookmark := range config.Bookmarks {
		if bookmark.Frequency < rx.MinFreq() || bookmark.Frequency > rx.MaxFreq() {
			continue
		}
		// If bookmark has an extension reference but it's not enabled, clear it
		if bookmark.Extension != "" && !enabledExtensions[bookmark.Extension] {
			bookmark.Extension = ""
		}
		filteredBookmarks = append(filteredBookmarks, bookmark)
	}

	// ?eibi=0 lets callers opt out of EiBi augmentation.
	includeEiBi := r.URL.Query().Get("eibi") != "0"

	// Augment with currently-active EiBi broadcasts (0–30 MHz) if available.
	if includeEiBi && eibi != nil && eibi.IsLoaded() {
		now := time.Now().UTC()
		activeEntries := eibi.GetActiveEntries(now, config.Receiver.MaxFreq())

		// Build a set of existing static bookmark frequencies to avoid duplicates.
		existingFreqs := make(map[uint64]bool, len(filteredBookmarks))
		for _, b := range filteredBookmarks {
			existingFreqs[b.Frequency] = true
		}

		for _, e := range activeEntries {
			freqHz := uint64(e.FreqKHz * 1000)
			if existingFreqs[freqHz] {
				continue // already covered by a static bookmark
			}
			filteredBookmarks = append(filteredBookmarks, Bookmark{
				Name:      e.Station,
				Frequency: freqHz,
				Mode:      "am",
				Group:     "EiBi",
				Comment:   EiBiBookmarkComment(e),
			})
			existingFreqs[freqHz] = true // deduplicate within EiBi results too
		}
	}

	// Optional frequency-span filter: ?center=<Hz>&width=<Hz>
	// Both parameters must be present and valid for the filter to apply.
	// The valid range is whatever this receiver covers (see receiver_span.go).
	maxFreqHz := float64(config.Receiver.MaxFreq())
	q := r.URL.Query()
	centerStr := q.Get("center")
	widthStr := q.Get("width")
	if centerStr != "" && widthStr != "" {
		centerHz, errC := strconv.ParseFloat(centerStr, 64)
		widthHz, errW := strconv.ParseFloat(widthStr, 64)
		if errC != nil {
			http.Error(w, fmt.Sprintf("invalid center parameter: %v", errC), http.StatusBadRequest)
			return
		}
		if errW != nil {
			http.Error(w, fmt.Sprintf("invalid width parameter: %v", errW), http.StatusBadRequest)
			return
		}
		if centerHz < 0 || centerHz > maxFreqHz {
			http.Error(w, fmt.Sprintf("center must be between 0 and %.0f Hz", maxFreqHz), http.StatusBadRequest)
			return
		}
		if widthHz < 0 || widthHz > maxFreqHz {
			http.Error(w, fmt.Sprintf("width must be between 0 and %.0f Hz", maxFreqHz), http.StatusBadRequest)
			return
		}
		loHz := centerHz - widthHz
		hiHz := centerHz + widthHz
		// Clamp span to the valid system range.
		if loHz < 0 {
			loHz = 0
		}
		if hiHz > maxFreqHz {
			hiHz = maxFreqHz
		}
		// Reject if the span doesn't overlap the system range at all.
		if loHz > maxFreqHz || hiHz < 0 {
			http.Error(w, fmt.Sprintf("center/width span is outside the receiver's 0-%.0f Hz range", maxFreqHz), http.StatusBadRequest)
			return
		}
		spanFiltered := filteredBookmarks[:0]
		for _, b := range filteredBookmarks {
			f := float64(b.Frequency)
			if f >= loHz && f <= hiHz {
				spanFiltered = append(spanFiltered, b)
			}
		}
		filteredBookmarks = spanFiltered
	}

	// Optional limit with uniform frequency-span sampling: ?limit=<N>
	// When limit < len(filteredBookmarks) we sort by frequency, divide the span
	// into N equal-width buckets, and pick the bookmark closest to each bucket
	// centre.  This ensures the returned set is spread evenly across the span
	// rather than being bunched at the low-frequency end.
	limitStr := q.Get("limit")
	if limitStr != "" {
		limitN, errL := strconv.Atoi(limitStr)
		if errL != nil || limitN <= 0 {
			http.Error(w, fmt.Sprintf("invalid limit parameter: %v", limitStr), http.StatusBadRequest)
			return
		}
		if limitN < len(filteredBookmarks) {
			// Sort by frequency for the sampling pass.
			sort.Slice(filteredBookmarks, func(i, j int) bool {
				return filteredBookmarks[i].Frequency < filteredBookmarks[j].Frequency
			})

			loF := float64(filteredBookmarks[0].Frequency)
			hiF := float64(filteredBookmarks[len(filteredBookmarks)-1].Frequency)
			span := hiF - loF

			sampled := make([]Bookmark, 0, limitN)
			used := make(map[int]bool, limitN)

			for bucket := 0; bucket < limitN; bucket++ {
				// Target frequency at the centre of this bucket.
				var target float64
				if span == 0 || limitN == 1 {
					target = loF
				} else {
					target = loF + span*(float64(bucket)+0.5)/float64(limitN)
				}

				// Find the bookmark closest to target that hasn't been picked yet.
				bestIdx := -1
				bestDist := math.MaxFloat64
				for i, b := range filteredBookmarks {
					if used[i] {
						continue
					}
					d := math.Abs(float64(b.Frequency) - target)
					if d < bestDist {
						bestDist = d
						bestIdx = i
					}
				}
				if bestIdx >= 0 {
					sampled = append(sampled, filteredBookmarks[bestIdx])
					used[bestIdx] = true
				}
			}
			filteredBookmarks = sampled
		}
	}

	// Sort bookmarks alphabetically by name, then by frequency
	sort.Slice(filteredBookmarks, func(i, j int) bool {
		nameI := strings.ToLower(filteredBookmarks[i].Name)
		nameJ := strings.ToLower(filteredBookmarks[j].Name)
		if nameI == nameJ {
			return filteredBookmarks[i].Frequency < filteredBookmarks[j].Frequency
		}
		return nameI < nameJ
	})

	if err := json.NewEncoder(w).Encode(filteredBookmarks); err != nil {
		log.Printf("Error encoding bookmarks: %v", err)
	}
}

// handleBands serves the amateur radio bands configuration
func handleBands(w http.ResponseWriter, r *http.Request, config *Config) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)

	if err := json.NewEncoder(w).Encode(config.Bands); err != nil {
		log.Printf("Error encoding bands: %v", err)
	}
}

// handleExtensions serves the enabled extensions list
func handleExtensions(w http.ResponseWriter, r *http.Request, config *Config) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)

	// Read manifest for each enabled extension
	extensions := []map[string]string{}
	for _, extName := range config.Extensions {
		manifestPath := fmt.Sprintf("static/extensions/%s/manifest.json", extName)
		manifestData, err := os.ReadFile(manifestPath)
		if err != nil {
			log.Printf("Warning: Failed to read manifest for extension '%s': %v", extName, err)
			// Include extension with slug only if manifest is missing
			extensions = append(extensions, map[string]string{
				"slug":        extName,
				"displayName": extName,
			})
			continue
		}

		var manifest struct {
			Name        string `json:"name"`
			DisplayName string `json:"displayName"`
		}
		if err := json.Unmarshal(manifestData, &manifest); err != nil {
			log.Printf("Warning: Failed to parse manifest for extension '%s': %v", extName, err)
			extensions = append(extensions, map[string]string{
				"slug":        extName,
				"displayName": extName,
			})
			continue
		}

		extensions = append(extensions, map[string]string{
			"slug":        manifest.Name,
			"displayName": manifest.DisplayName,
		})
	}

	// Prepare response with available extensions and default extension
	response := map[string]interface{}{
		"available": extensions,
		"default":   config.DefaultExtension,
	}

	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding extensions: %v", err)
	}
}

// handleExtensionsBundle serves all enabled extensions' assets in a single JSON response,
// reducing per-extension fetches (manifest + CSS + HTML + JS) to a single GET.
func handleExtensionsBundle(w http.ResponseWriter, r *http.Request, config *Config) {
	type ExtensionBundle struct {
		Slug        string   `json:"slug"`
		DisplayName string   `json:"displayName"`
		Icon        string   `json:"icon,omitempty"`
		Styles      []string `json:"styles,omitempty"`   // inlined CSS content
		Template    string   `json:"template,omitempty"` // inlined HTML content
		Scripts     []string `json:"scripts,omitempty"`  // inlined JS content for extra scripts[]
		Main        string   `json:"main"`               // inlined JS content for main file
	}

	bundles := []ExtensionBundle{}

	for _, extName := range config.Extensions {
		manifestPath := fmt.Sprintf("static/extensions/%s/manifest.json", extName)
		manifestData, err := os.ReadFile(manifestPath)
		if err != nil {
			log.Printf("Warning: Failed to read manifest for extension '%s': %v", extName, err)
			continue
		}

		var manifest struct {
			Name        string `json:"name"`
			DisplayName string `json:"displayName"`
			Icon        string `json:"icon"`
			Files       struct {
				Main     string   `json:"main"`
				Styles   []string `json:"styles"`
				Template string   `json:"template"`
				Scripts  []string `json:"scripts"`
			} `json:"files"`
		}
		if err := json.Unmarshal(manifestData, &manifest); err != nil {
			log.Printf("Warning: Failed to parse manifest for extension '%s': %v", extName, err)
			continue
		}

		slug := manifest.Name
		if slug == "" {
			slug = extName
		}

		bundle := ExtensionBundle{
			Slug:        slug,
			DisplayName: manifest.DisplayName,
			Icon:        manifest.Icon,
		}

		// Inline CSS files
		for _, cssFile := range manifest.Files.Styles {
			cssPath := fmt.Sprintf("static/extensions/%s/%s", extName, cssFile)
			cssData, err := os.ReadFile(cssPath)
			if err != nil {
				log.Printf("Warning: Failed to read CSS '%s' for extension '%s': %v", cssFile, extName, err)
				continue
			}
			bundle.Styles = append(bundle.Styles, string(cssData))
		}

		// Inline HTML template
		if manifest.Files.Template != "" {
			tmplPath := fmt.Sprintf("static/extensions/%s/%s", extName, manifest.Files.Template)
			tmplData, err := os.ReadFile(tmplPath)
			if err != nil {
				log.Printf("Warning: Failed to read template '%s' for extension '%s': %v", manifest.Files.Template, extName, err)
			} else {
				bundle.Template = string(tmplData)
			}
		}

		// Inline extra scripts[]
		for _, scriptFile := range manifest.Files.Scripts {
			scriptPath := fmt.Sprintf("static/extensions/%s/%s", extName, scriptFile)
			scriptData, err := os.ReadFile(scriptPath)
			if err != nil {
				log.Printf("Warning: Failed to read script '%s' for extension '%s': %v", scriptFile, extName, err)
				continue
			}
			bundle.Scripts = append(bundle.Scripts, string(scriptData))
		}

		// Inline main JS
		if manifest.Files.Main != "" {
			mainPath := fmt.Sprintf("static/extensions/%s/%s", extName, manifest.Files.Main)
			mainData, err := os.ReadFile(mainPath)
			if err != nil {
				log.Printf("Warning: Failed to read main JS '%s' for extension '%s': %v", manifest.Files.Main, extName, err)
			} else {
				bundle.Main = string(mainData)
			}
		}

		bundles = append(bundles, bundle)
	}

	response := map[string]interface{}{
		"bundles": bundles,
		"default": config.DefaultExtension,
	}

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding extensions bundle: %v", err)
	}
}

// handleDescription serves the description HTML from config plus all status information
func handleDescription(w http.ResponseWriter, r *http.Request, config *Config, cwskimmerConfig *CWSkimmerConfig, sessions *SessionManager, instanceReporter *InstanceReporter, dxClusterWsHandler *DXClusterWebSocketHandler, noiseFloorMonitor *NoiseFloorMonitor, rotctlHandler *RotctlAPIHandler, freqRefMonitor *FrequencyReferenceMonitor, adminHandler *AdminHandler, pskRankFetcher *PSKRankFetcher, wsprRankFetcher *WSPRRankFetcher, rbnStore *RBNDataStore, gpsdoMonitor *GPSDOMonitor, frontendHistory *FrontendHistoryTracker, antSwitchHandler *AntSwitchHandler, widgetManager *WidgetManager) {
	response := buildDescription(config, cwskimmerConfig, sessions, instanceReporter, dxClusterWsHandler, noiseFloorMonitor, rotctlHandler, freqRefMonitor, adminHandler, pskRankFetcher, wsprRankFetcher, rbnStore, gpsdoMonitor, frontendHistory, antSwitchHandler, widgetManager)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding description: %v", err)
	}
}

// buildDescription is the receiver's public description: identity, location,
// capabilities and live status. GET /api/description serves it, and the MCP
// get_receiver_info tool returns the same map, so the two cannot drift apart.
func buildDescription(config *Config, cwskimmerConfig *CWSkimmerConfig, sessions *SessionManager, instanceReporter *InstanceReporter, dxClusterWsHandler *DXClusterWebSocketHandler, noiseFloorMonitor *NoiseFloorMonitor, rotctlHandler *RotctlAPIHandler, freqRefMonitor *FrequencyReferenceMonitor, adminHandler *AdminHandler, pskRankFetcher *PSKRankFetcher, wsprRankFetcher *WSPRRankFetcher, rbnStore *RBNDataStore, gpsdoMonitor *GPSDOMonitor, frontendHistory *FrontendHistoryTracker, antSwitchHandler *AntSwitchHandler, widgetManager *WidgetManager) map[string]interface{} {
	// Calculate available client slots (max - current non-bypassed users)
	currentNonBypassedUsers := sessions.GetNonBypassedUserCount()
	availableClients := config.Server.MaxSessions - currentNonBypassedUsers
	if availableClients < 0 {
		availableClients = 0
	}

	// Construct public_url from instance connection info
	// Use effective host from instance reporter if available (for use_myip feature)
	var publicURL string
	if instanceReporter != nil {
		publicURL = config.InstanceReporting.ConstructPublicURL(instanceReporter.GetEffectiveHost())
	} else {
		publicURL = config.InstanceReporting.ConstructPublicURL()
	}

	// Build list of public IQ modes (modes that don't require authentication)
	publicIQModes := []string{}
	wideIQModes := []string{"iq48", "iq96", "iq192", "iq384"}
	for _, mode := range wideIQModes {
		if config.Server.PublicIQModes[mode] {
			publicIQModes = append(publicIQModes, mode)
		}
	}

	// Get public_uuid from instance reporter if available
	publicUUID := ""
	if instanceReporter != nil {
		status := instanceReporter.GetReportStatus()
		if uuid, ok := status["public_uuid"].(string); ok {
			publicUUID = uuid
		}
	}

	// Get chat user count (thread-safe, returns 0 if chat disabled)
	chatUserCount := 0
	if dxClusterWsHandler != nil {
		chatUserCount = dxClusterWsHandler.GetChatUserCount()
	}

	// Get wideband SNR measurements if noise floor monitor is available
	snr_0_30, snr_1_8_30 := float32(-1), float32(-1)
	if noiseFloorMonitor != nil {
		snr_0_30, snr_1_8_30 = noiseFloorMonitor.GetWidebandSNR()
	}

	// Get rotator information if available
	rotatorInfo := map[string]interface{}{
		"enabled":   false,
		"connected": false,
		"azimuth":   -1,
	}
	if rotctlHandler != nil && config.Rotctl.Enabled {
		rotatorInfo["enabled"] = true
		rotatorInfo["connected"] = rotctlHandler.controller.client.IsConnected()
		state := rotctlHandler.controller.GetState()
		rotatorInfo["azimuth"] = int(state.Position.Azimuth + 0.5) // Round to nearest integer
	}

	// Get frequency reference information if available
	// Always return frequency_reference object, even when disabled
	freqRefStatus := freqRefMonitor.GetStatus()

	// Build filtered frequency reference info with only essential fields
	freqRefInfo := map[string]interface{}{
		"enabled": freqRefStatus["enabled"],
	}

	// Only include additional fields if enabled AND we have averaged history data
	if enabled, ok := freqRefStatus["enabled"].(bool); ok && enabled {
		// Get the latest minute history value (most recent aggregated data)
		history := freqRefMonitor.GetHistory()
		if len(history) > 0 {
			// Only include tracking fields when we have averaged data
			latest := history[len(history)-1]
			freqRefInfo["expected_frequency"] = freqRefStatus["expected_frequency"]
			freqRefInfo["detected_frequency"] = latest.DetectedFreq
			freqRefInfo["frequency_offset"] = latest.FrequencyOffset
			freqRefInfo["signal_strength"] = latest.SignalStrength
			freqRefInfo["snr"] = latest.SNR
			freqRefInfo["noise_floor"] = latest.NoiseFloor
		}
		// If no history yet, only return enabled: true (no tracking fields)
	}

	// Calculate Maidenhead grid locator from GPS coordinates
	maidenhead := latLonToGridSquare(config.Admin.GPS.Lat, config.Admin.GPS.Lon)

	gpsInfo := map[string]interface{}{
		"lat":          config.Admin.GPS.Lat,
		"lon":          config.Admin.GPS.Lon,
		"maidenhead":   maidenhead,
		"gps_enabled":  config.Admin.GPS.GPSEnabled,
		"tdoa_enabled": config.Admin.GPS.TDOAEnabled,
	}
	// Country and continent from the Natural Earth dataset; omitted entirely when
	// the dataset isn't loaded or the position can't be resolved.
	if c := StationCountry(); c != nil {
		gpsInfo["country"] = c.Country
		gpsInfo["country_code"] = c.ISOA2
		gpsInfo["continent"] = c.Continent
		gpsInfo["continent_code"] = c.ContinentCode
	}

	// Resolve and sanitise default frequency (must be inside the receiver's range)
	effectiveDefaultFreq := config.Admin.DefaultFrequency
	if effectiveDefaultFreq < config.Receiver.MinFreq() || effectiveDefaultFreq > config.Receiver.MaxFreq() {
		effectiveDefaultFreq = 14175000 // built-in default: 14.175 MHz (20m USB calling)
	}

	// Resolve and sanitise default mode (must be one of the known demodulation modes)
	validModes := map[string]bool{
		"usb": true, "lsb": true, "cwu": true, "cwl": true,
		"am": true, "sam": true, "fm": true, "nfm": true,
	}
	effectiveDefaultMode := config.Admin.DefaultMode
	if !validModes[effectiveDefaultMode] {
		effectiveDefaultMode = "usb" // built-in default
	}

	// Collect names of enabled, publicly accessible addon proxies (exclude require_admin ones).
	// Read from the live AdminHandler in-memory state so dynamic add/update/delete operations
	// are reflected immediately without a server restart.
	enabledAddons := adminHandler.GetEnabledPublicAddonNames()

	// Whether DX spots can reach a client at all, for frontends that show a DX
	// spot view only when there is something to show. Two ways in, and
	// dxcluster.enabled covers only the first: it gates the upstream cluster
	// connection, while POST /api/dxcluster/inject feeds the identical pipeline
	// and is what the "dxcluster" addon uses. An instance running that addon
	// with no upstream cluster still has a live spot feed.
	dxClusterAvailable := config.DXCluster.Enabled
	if !dxClusterAvailable && config.DXCluster.IsInjectEnabled() {
		for _, name := range enabledAddons {
			if name == "dxcluster" {
				dxClusterAvailable = true
				break
			}
		}
	}

	// Collect unique enabled digital mode types (e.g. ["FT8","WSPR"]) when decoder is enabled.
	// Iterates enabled bands and deduplicates by DecoderMode integer value — no string parsing.
	digitalModes := []string{}
	if config.Decoder.Enabled {
		seenModes := map[DecoderMode]bool{}
		for _, band := range config.Decoder.GetEnabledBands() {
			if !seenModes[band.Mode] {
				seenModes[band.Mode] = true
				digitalModes = append(digitalModes, band.Mode.String())
			}
		}
	}
	// With no bands of its own, the modes the skimmer's feed has brought.
	if adminHandler != nil && adminHandler.multiDecoder.IsIngestOnly() {
		digitalModes = append(digitalModes, adminHandler.multiDecoder.IngestedModes()...)
	}

	// Build the response with description plus status information (without sdrs)
	response := map[string]interface{}{
		"description":       config.Admin.Description,
		"default_frequency": effectiveDefaultFreq,
		"default_mode":      effectiveDefaultMode,
		// How much spectrum this receiver covers. Derived from the front end sample
		// rate, not hardcoded — see receiver_span.go and RECEIVER_SPAN.md.
		//
		// Named tuning_range rather than "receiver" because that key is already the
		// station's identity (name, callsign, GPS) further down this same map.
		//
		// Consumers must treat a missing tuning_range object, or any field of it that
		// is absent or zero, as 10 kHz – 30 MHz. That is the compatibility contract
		// with clients built against a server that predates this field.
		"tuning_range": config.Receiver.TuningRange(),
		"receiver": map[string]interface{}{
			"name":            config.Admin.Name,
			"callsign":        config.Admin.Callsign,
			"public_url":      publicURL,
			"gps":             gpsInfo,
			"asl":             config.Admin.ASL,
			"location":        config.Admin.Location,
			"timezone_offset": config.Admin.TimezoneOffsetMinutes(), // DST-adjusted current offset in minutes
			"timezone":        config.Admin.Timezone,                // IANA name e.g. "Europe/London"
			"antenna":         config.Admin.Antenna,
			"snr_0_30_mhz":    int(snr_0_30),   // SNR for 0-30 MHz (dynamic range in dB, whole number)
			"snr_1_8_30_mhz":  int(snr_1_8_30), // SNR for 1.8-30 MHz HF bands (dynamic range in dB, whole number)
		},
		"max_clients":          config.Server.MaxSessions,
		"available_clients":    availableClients,
		"bypassed_users_only":  config.Server.BypassedUsersOnly,
		"human_check":          config.HumanCheckEnabled(),
		"approved_apps_only":   sessions.humanCheck.ApprovedAppsOnly(),
		"max_session_time":     config.Server.MaxSessionTime,
		"version":              Version,
		"space_weather":        config.SpaceWeather.Enabled,
		"noise_floor":          config.NoiseFloor.Enabled,
		"spectrogram":          config.Spectrogram.IsEnabled(),
		"digital_decodes":      config.DigitalSpotsEnabled(),
		"digital_modes":        digitalModes,
		"dx_cluster":           dxClusterAvailable,
		"cw_skimmer":           config.CWSpotsEnabled(cwskimmerConfig),
		"cw_skimmer_rbn_spots": cwskimmerConfig.Enabled && cwskimmerConfig.RBNSpots,
		"cw_skimmer_callsign":  cwskimmerConfig.Callsign,
		// True only when CW spots are actually being enriched with per-operator
		// QRZ positions. From a CW Skimmer server: callsign lookup on AND the
		// lookup service initialised (it is left nil when lookup_services is
		// disabled or the credentials are missing). From the skimmer's feed,
		// which takes over CW when on: the feed has brought a CW spot placed
		// by QRZ, so the skimmer does its own lookups.
		"cw_skimmer_callsign_lookup": cwSpotsHaveQRZPositions(config,
			cwskimmerConfig, adminHandler),
		"chat_enabled":         config.Chat.Enabled,
		"chat_users":           chatUserCount,
		"public_iq_modes":      publicIQModes,
		"spectrum_poll_period": config.Spectrum.PollPeriodMs,
		"public_uuid":          publicUUID,
		"cors_enabled":         config.Server.EnableCORS,
		"rotator":              rotatorInfo,
		"frequency_reference":  freqRefInfo,
		"speech_to_text":       config.Whisper.Enabled,
		"lookup_service":       config.LookupServices.Enabled,
		"dsp":                  buildDSPInfo(&config.DSP),
		"addons":               enabledAddons,
		"enabled_widgets":      widgetManager.GetEnabledWidgetsSummary(),
		"server_time":          time.Now().UTC().Format(time.RFC3339Nano),
		"server_time_sync":     GetNTPSynced(),
		"frontend":             buildStartupFrontendInfo(frontendHistory),
		// Audio packet lengths the audio socket accepts as packet_ms, in ms.
		// Absent on a server that predates it, which sends 20 ms always.
		"packet_ms": supportedPacketMs,
	}

	// Include antenna switch info only when enabled — key is omitted entirely when disabled.
	if antSwitchHandler != nil && config.AntSwitch.Enabled {
		response["ant_switch"] = antSwitchHandler.GetInfo()
	}

	// Include GPSDO status when the Leo Bodnar LBE-1420 is fully operational.
	// The key is omitted entirely when the device is absent or not healthy —
	// consumers simply check if (description.gpsdo) to detect presence.
	if gpsdoInfo := gpsdoMonitor.DescriptionInfo(); gpsdoInfo != nil {
		response["gpsdo"] = gpsdoInfo
	}

	// Include PSKReporter rank for the configured callsign if available
	if pskRankFetcher != nil && config.Decoder.Enabled && config.Decoder.PSKReporterEnabled {
		cached := pskRankFetcher.Cached()
		if cached != nil {
			callsign := strings.TrimSpace(config.Decoder.ReceiverCallsign)
			if callsign == "" {
				callsign = strings.TrimSpace(config.Admin.Callsign)
			}
			if callsign != "" && !strings.EqualFold(callsign, "N0CALL") {
				reports := computeCallsignRank(cached.ReportResult, callsign)
				countries := computeCallsignRank(cached.CountryResult, callsign)
				if len(reports) > 0 || len(countries) > 0 {
					response["pskreporter_rank"] = PSKCallsignRank{
						LastUpdated:      cached.FetchedAt,
						ReporterCallsign: callsign,
						Reports:          reports,
						Countries:        countries,
					}
				}
			}
		}
	}

	// Which leaderboards this receiver is configured to appear in, so a client can
	// hide a rankings view outright rather than showing an empty one. Configuration
	// rather than fetched data — see BuildRankSources — and separate from
	// pskreporter_rank above, which is gated on the decoder as well and so cannot
	// answer this even for PSK.
	cwRankCallsign := ""
	if cwskimmerConfig != nil {
		cwRankCallsign = cwskimmerConfig.Callsign
	}
	response["rank_sources"] = BuildRankSources(pskRankFetcher, wsprRankFetcher, rbnStore,
		config.Decoder.ReceiverCallsign, cwRankCallsign)

	return response
}

// InstanceStatusRequest represents the request body for instance status check
type InstanceStatusRequest struct {
	UUID string `json:"uuid"`
}

// InstanceStatusResponse represents the response for instance status check
type InstanceStatusResponse struct {
	Host string `json:"host,omitempty"`
	Port int    `json:"port,omitempty"`
	TLS  bool   `json:"tls,omitempty"`
}

// handleInstanceStatus checks if instance reporting is enabled and returns connection info
func handleInstanceStatus(w http.ResponseWriter, r *http.Request, config *Config) {
	w.Header().Set("Content-Type", "application/json")

	// Only accept POST requests
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Method not allowed, use POST",
		})
		return
	}

	// Parse request body
	var req InstanceStatusRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Invalid request body",
		})
		return
	}

	// Check if instance reporting is enabled and UUID matches
	if !config.InstanceReporting.Enabled ||
		config.InstanceReporting.InstanceUUID == "" ||
		config.InstanceReporting.InstanceUUID != req.UUID {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Instance not found",
		})
		return
	}

	// Return instance connection info
	response := InstanceStatusResponse{
		Host: config.InstanceReporting.Instance.Host,
		Port: config.InstanceReporting.Instance.Port,
		TLS:  config.InstanceReporting.Instance.TLS,
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(response)
}

// handleStatus serves the status.json endpoint with receiver and SDR information
func handleStatus(w http.ResponseWriter, r *http.Request, config *Config) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)

	// Build the status response
	response := map[string]interface{}{
		"receiver": map[string]interface{}{
			"name":  config.Admin.Name,
			"admin": config.Admin.Email,
			"gps": map[string]interface{}{
				"lat": config.Admin.GPS.Lat,
				"lon": config.Admin.GPS.Lon,
			},
			"asl":      config.Admin.ASL,
			"location": config.Admin.Location,
		},
		"max_clients": config.Server.MaxSessions,
		"version":     Version,
		"sdrs": []map[string]interface{}{
			{
				"name": "UberSDR",
				"type": "SDR",
				"profiles": []map[string]interface{}{
					{
						"name":        fmt.Sprintf("0-%.0f MHz", float64(config.Receiver.Span())/1e6),
						"center_freq": config.Receiver.Centre(),
						"sample_rate": config.Receiver.Samprate(),
					},
				},
			},
		},
	}

	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding status: %v", err)
	}
}

// getClientIP extracts the client IP from the request, handling proxies
func getClientIP(r *http.Request) string {
	// Get source IP address and strip port number
	sourceIP := r.RemoteAddr
	if host, _, err := net.SplitHostPort(sourceIP); err == nil {
		sourceIP = host
	}

	clientIP := sourceIP

	// Only trust X-Real-IP and X-Forwarded-For if the request comes from a
	// configured tunnel server or trusted proxy. Accepting these headers from
	// arbitrary clients would allow IP spoofing to bypass allowlists and
	// rate-limiters (e.g. the addon proxy and terminal proxy allowed_ips checks).
	isTunnelServer := globalConfig != nil && globalConfig.InstanceReporting.IsTunnelServer(sourceIP)
	isTrustedProxy := globalConfig != nil && globalConfig.Server.IsTrustedProxy(sourceIP)

	if isTunnelServer || isTrustedProxy {
		// Prefer X-Real-IP (single authoritative IP set by the proxy)
		if xri := r.Header.Get("X-Real-IP"); xri != "" {
			trimmedXRI := strings.TrimSpace(xri)

			// Check if X-Real-IP is a valid IP address (without port)
			if net.ParseIP(trimmedXRI) == nil {
				// Not a valid IP - might contain port or be malformed
				log.Printf("WARNING: X-Real-IP from %s is not a valid IP address: '%s' (may contain port or be malformed)", sourceIP, trimmedXRI)
			}

			clientIP = trimmedXRI
			// Strip port if present
			if host, _, err := net.SplitHostPort(clientIP); err == nil {
				// Successfully parsed as host:port
				log.Printf("WARNING: X-Real-IP from %s contained port: '%s' -> host='%s'", sourceIP, trimmedXRI, host)
				if host != "" {
					clientIP = host
				} else {
					log.Printf("ERROR: X-Real-IP from %s was port-only (no host): '%s'", sourceIP, trimmedXRI)
				}
			}

			// Log when final clientIP is empty after processing
			if clientIP == "" {
				log.Printf("ERROR: clientIP became empty after processing X-Real-IP from %s: X-Real-IP='%s', trimmed='%s'",
					sourceIP, xri, trimmedXRI)
			}

			return clientIP
		}

		// Fall back to X-Forwarded-For (first entry = original client)
		// X-Forwarded-For can contain multiple IPs: "client, proxy1, proxy2"
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			xffIP := strings.TrimSpace(xff)
			if commaIdx := strings.Index(xffIP, ","); commaIdx != -1 {
				xffIP = strings.TrimSpace(xffIP[:commaIdx])
			}
			// Strip port if present in X-Forwarded-For
			if host, _, err := net.SplitHostPort(xffIP); err == nil {
				xffIP = host
			}
			if xffIP != "" {
				return xffIP
			}
		}
	}

	// Direct connection (not from a trusted proxy/tunnel): use RemoteAddr as-is.
	// Forwarding headers from untrusted sources are ignored to prevent IP spoofing.
	return clientIP
}

// checkIPBan checks if the client IP is banned and returns appropriate error if so
// Also checks if the IP's country is banned
func checkIPBan(w http.ResponseWriter, r *http.Request, ipBanManager *IPBanManager) bool {
	clientIP := getClientIP(r)
	if ipBanManager.IsBanned(clientIP) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Access denied",
		})
		return true
	}
	return false
}

// isUserAgentBanExempt reports whether a request must never be blocked by a
// User-Agent ban. Three cases are exempt:
//
//   - /admin*: a pattern broad enough to match the operator's own browser must
//     never lock them out of the UI needed to delete that pattern.
//   - /connection: the bypass password arrives in the POST body, which this
//     middleware cannot read without consuming it. handleConnectionCheck does
//     the User-Agent check itself once it has decoded the password.
//   - Bypassed clients: an IP in timeout_bypass_ips, or a request carrying the
//     bypass password as a query parameter (how /ws and the SSE endpoints pass
//     it). Bypassed users are exempt from User-Agent bans entirely.
func isUserAgentBanExempt(r *http.Request, config *Config) bool {
	if strings.HasPrefix(r.URL.Path, "/admin") || r.URL.Path == "/connection" {
		return true
	}

	clientIP := getClientIP(r)
	return config.Server.IsIPTimeoutBypassed(clientIP,
		config.Server.VettedBypassPassword(clientIP, r.URL.Query().Get("password")))
}

// checkUserAgentBan checks if the client's User-Agent matches a banned regexp
// and returns appropriate error if so
func checkUserAgentBan(w http.ResponseWriter, r *http.Request, config *Config, ipBanManager *IPBanManager) bool {
	if isUserAgentBanExempt(r, config) {
		return false
	}

	ban := ipBanManager.MatchingUserAgentBan(r.Header.Get("User-Agent"))
	if ban == nil {
		return false
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusForbidden)
	json.NewEncoder(w).Encode(map[string]string{
		"error": "Access denied",
	})
	return true
}

// clientIdentityBan returns the User-Agent ban matching a compatibility-protocol
// client identity, or nil if the client is allowed.
//
// The KiwiSDR and WebSDR emulations carry no usable HTTP User-Agent: dedicated
// clients such as kiwirecorder.py send no header at all, and
// ValidateUserAgentPattern refuses any pattern that matches the empty string, so
// header-based enforcement can never reach them. What those protocols do have is
// an identity string — kiwiClientIdentity / websdrClientIdentity until the client
// names itself via "SET ident_user" or "/~~param?name=". That string is what
// SetUserAgent stores, and therefore what the admin session list, the regex
// tester (HandleTestUserAgentRegex) and KickUsersByUserAgent all operate on, so
// it is what an operator's ban pattern is actually written against. Matching it
// here is what makes those bans stick instead of merely kicking once.
//
// Bypassed clients are exempt, matching checkUserAgentBan. password is the
// protocol-level password if the client supplied one, otherwise "".
func clientIdentityBan(config *Config, ipBanManager *IPBanManager, clientIP, password, identity string) *BannedUserAgent {
	if ipBanManager == nil || identity == "" {
		return nil
	}
	if config != nil && config.Server.IsIPTimeoutBypassed(clientIP, password) {
		return nil
	}
	return ipBanManager.MatchingUserAgentBan(identity)
}

// checkCountryBan checks if the client IP's country is banned and returns appropriate error if so
func checkCountryBan(w http.ResponseWriter, r *http.Request, countryBanManager *CountryBanManager) bool {
	clientIP := getClientIP(r)
	if countryBanManager.IsBannedByIP(clientIP) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusForbidden)
		w.Write([]byte(`<!DOCTYPE html>
<html lang="en">
<head>
	 <meta charset="UTF-8">
	 <meta name="viewport" content="width=device-width, initial-scale=1.0">
	 <title>Access Denied</title>
	 <style>
	     * {
	         margin: 0;
	         padding: 0;
	         box-sizing: border-box;
	     }
	     body {
	         font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, sans-serif;
	         background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
	         min-height: 100vh;
	         display: flex;
	         align-items: center;
	         justify-content: center;
	         padding: 20px;
	     }
	     .container {
	         background: white;
	         border-radius: 12px;
	         box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
	         padding: 60px 40px;
	         text-align: center;
	         max-width: 500px;
	         width: 100%;
	     }
	     .icon {
	         font-size: 64px;
	         margin-bottom: 20px;
	     }
	     h1 {
	         color: #333;
	         font-size: 28px;
	         margin-bottom: 15px;
	     }
	     p {
	         color: #666;
	         font-size: 16px;
	         line-height: 1.6;
	     }
	 </style>
</head>
<body>
	 <div class="container">
	     <div class="icon">🚫</div>
	     <h1>Sorry - Access is currently denied</h1>
	     <p>This service is not available in your region at this time.</p>
	 </div>
</body>
</html>`))
		log.Printf("Blocked request from banned country (IP: %s) to %s", clientIP, r.URL.Path)
		return true
	}
	return false
}

// checkASNBan checks if the client IP's ASN is banned and returns appropriate error if so
func checkASNBan(w http.ResponseWriter, r *http.Request, asnBanManager *ASNBanManager) bool {
	clientIP := getClientIP(r)
	if asnBanManager.IsBannedByIP(clientIP) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusForbidden)
		w.Write([]byte(`<!DOCTYPE html>
<html lang="en">
<head>
	 <meta charset="UTF-8">
	 <meta name="viewport" content="width=device-width, initial-scale=1.0">
	 <title>Access Denied</title>
	 <style>
	     * { margin: 0; padding: 0; box-sizing: border-box; }
	     body {
	         font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, sans-serif;
	         background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
	         min-height: 100vh;
	         display: flex;
	         align-items: center;
	         justify-content: center;
	         padding: 20px;
	     }
	     .container {
	         background: white;
	         border-radius: 12px;
	         box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
	         padding: 60px 40px;
	         text-align: center;
	         max-width: 500px;
	         width: 100%;
	     }
	     .icon { font-size: 64px; margin-bottom: 20px; }
	     h1 { color: #333; font-size: 28px; margin-bottom: 15px; }
	     p { color: #666; font-size: 16px; line-height: 1.6; }
	 </style>
</head>
<body>
	 <div class="container">
	     <div class="icon">🚫</div>
	     <h1>Sorry - Access is currently denied</h1>
	     <p>This service is not available from your network at this time.</p>
	 </div>
</body>
</html>`))
		log.Printf("Blocked request from banned ASN (IP: %s) to %s", clientIP, r.URL.Path)
		return true
	}
	return false
}

// handleNoiseFloorLatest serves the latest noise floor measurements
func handleNoiseFloorLatest(w http.ResponseWriter, r *http.Request, nfm *NoiseFloorMonitor, ipBanManager *IPBanManager, rateLimiter *FFTRateLimiter) {
	// Check if IP is banned
	if checkIPBan(w, r, ipBanManager) {
		return
	}

	// Check rate limit (1 request per 2 seconds per IP, using "all" as band key)
	clientIP := getClientIP(r)
	if !rateLimiter.AllowRequest(clientIP, "latest") {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Please wait 2 seconds between requests.",
		})
		log.Printf("Latest endpoint rate limit exceeded for IP: %s", clientIP)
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

	measurements := nfm.GetLatestMeasurements()
	if len(measurements) == 0 {
		w.WriteHeader(http.StatusNoContent)
		json.NewEncoder(w).Encode(map[string]string{
			"message": "No measurements available yet",
		})
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(measurements); err != nil {
		log.Printf("Error encoding noise floor measurements: %v", err)
	}
}

// handleNoiseFloorHistory serves historical noise floor data
func handleNoiseFloorHistory(w http.ResponseWriter, r *http.Request, nfm *NoiseFloorMonitor, ipBanManager *IPBanManager, rateLimiter *FFTRateLimiter) {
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

	// Get query parameters
	date := r.URL.Query().Get("date")
	band := r.URL.Query().Get("band")

	if date == "" {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "date parameter is required (format: YYYY-MM-DD)",
		})
		return
	}

	// Check rate limit (1 request per 2 seconds per band per IP)
	clientIP := getClientIP(r)
	rateLimitKey := fmt.Sprintf("history-%s-%s", date, band)
	if !rateLimiter.AllowRequest(clientIP, rateLimitKey) {
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Please wait 2 seconds between requests.",
		})
		log.Printf("History endpoint rate limit exceeded for IP: %s, date: %s, band: %s", clientIP, date, band)
		return
	}

	measurements, err := nfm.GetHistoricalData(date, band)
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Failed to get historical data: %v", err),
		})
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(measurements); err != nil {
		log.Printf("Error encoding historical noise floor data: %v", err)
	}
}

// handleNoiseFloorRecent serves the last hour of noise floor data (all data points)
func handleNoiseFloorRecent(w http.ResponseWriter, r *http.Request, nfm *NoiseFloorMonitor, ipBanManager *IPBanManager, rateLimiter *FFTRateLimiter) {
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

	// Get optional band parameter
	band := r.URL.Query().Get("band")

	// Check rate limit (1 request per 2 seconds per band per IP)
	clientIP := getClientIP(r)
	rateLimitKey := fmt.Sprintf("recent-%s", band)
	if !rateLimiter.AllowRequest(clientIP, rateLimitKey) {
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Please wait 2 seconds between requests.",
		})
		log.Printf("Recent endpoint rate limit exceeded for IP: %s, band: %s", clientIP, band)
		return
	}

	measurements, err := nfm.GetRecentData(band)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Failed to get recent data: %v", err),
		})
		return
	}

	if len(measurements) == 0 {
		w.WriteHeader(http.StatusNoContent)
		json.NewEncoder(w).Encode(map[string]string{
			"message": "No recent data available",
		})
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(measurements); err != nil {
		log.Printf("Error encoding recent noise floor data: %v", err)
	}
}

// handleNoiseFloorTrend serves 24 hours of noise floor data averaged in 10-minute chunks
func handleNoiseFloorTrend(w http.ResponseWriter, r *http.Request, nfm *NoiseFloorMonitor, ipBanManager *IPBanManager, rateLimiter *FFTRateLimiter) {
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

	// Get query parameters
	date := r.URL.Query().Get("date")
	band := r.URL.Query().Get("band")

	if date == "" {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "date parameter is required (format: YYYY-MM-DD)",
		})
		return
	}

	// Check rate limit (1 request per 2 seconds per band per IP)
	clientIP := getClientIP(r)
	rateLimitKey := fmt.Sprintf("trend-%s-%s", date, band)
	if !rateLimiter.AllowRequest(clientIP, rateLimitKey) {
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Please wait 2 seconds between requests.",
		})
		log.Printf("Trend endpoint rate limit exceeded for IP: %s, date: %s, band: %s", clientIP, date, band)
		return
	}

	measurements, err := nfm.GetTrendData(date, band)
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Failed to get trend data: %v", err),
		})
		return
	}

	if len(measurements) == 0 {
		w.WriteHeader(http.StatusNoContent)
		json.NewEncoder(w).Encode(map[string]string{
			"message": "No trend data available",
		})
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(measurements); err != nil {
		log.Printf("Error encoding trend noise floor data: %v", err)
	}
}

// handleNoiseFloorTrends serves 24 hours of noise floor data for all bands averaged in 10-minute chunks
// This is more efficient than calling /api/noisefloor/trend for each band individually
func handleNoiseFloorTrends(w http.ResponseWriter, r *http.Request, nfm *NoiseFloorMonitor, ipBanManager *IPBanManager, rateLimiter *FFTRateLimiter) {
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

	// Check rate limit (1 request per 2 seconds per IP, using "trends" as key)
	clientIP := getClientIP(r)
	if !rateLimiter.AllowRequest(clientIP, "trends") {
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Please wait 2 seconds between requests.",
		})
		log.Printf("Trends endpoint rate limit exceeded for IP: %s", clientIP)
		return
	}

	measurements, err := nfm.GetTrendDataAllBands()
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Failed to get trend data: %v", err),
		})
		return
	}

	if len(measurements) == 0 {
		w.WriteHeader(http.StatusNoContent)
		json.NewEncoder(w).Encode(map[string]string{
			"message": "No trend data available",
		})
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(measurements); err != nil {
		log.Printf("Error encoding trends noise floor data: %v", err)
	}
}

// handleNoiseFloorDates serves the list of available dates
func handleNoiseFloorDates(w http.ResponseWriter, r *http.Request, nfm *NoiseFloorMonitor, ipBanManager *IPBanManager) {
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

	// Check for ?today=true parameter
	includeToday := r.URL.Query().Get("today") == "true"

	dates, err := nfm.GetAvailableDates(includeToday)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Failed to get available dates: %v", err),
		})
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"dates": dates,
	}); err != nil {
		log.Printf("Error encoding available dates: %v", err)
	}
}

// handleNoiseFloorFFT serves the latest FFT data for a specific band
func handleNoiseFloorFFT(w http.ResponseWriter, r *http.Request, nfm *NoiseFloorMonitor, ipBanManager *IPBanManager, rateLimiter *FFTRateLimiter) {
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

	// Get band parameter
	band := r.URL.Query().Get("band")
	if band == "" {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "band parameter is required (e.g., 20m, 40m)",
		})
		return
	}

	// Check rate limit (1 request per 2 seconds per band per IP)
	clientIP := getClientIP(r)
	if !rateLimiter.AllowRequest(clientIP, band) {
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Rate limit exceeded for band %s. Please wait 2 seconds between FFT requests for this band.", band),
		})
		log.Printf("FFT rate limit exceeded for IP: %s, band: %s", clientIP, band)
		return
	}

	fft := nfm.GetLatestFFT(band)
	if fft == nil {
		// Return 204 No Content instead of 404 - data not available yet but will be soon
		w.WriteHeader(http.StatusNoContent)
		json.NewEncoder(w).Encode(map[string]string{
			"message": fmt.Sprintf("No FFT data available yet for band %s. Data will be available after the first spectrum samples are collected.", band),
		})
		if DebugMode {
			log.Printf("DEBUG: FFT request for band %s returned no data (buffer may be empty or averaging window too short)", band)
		}
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(fft); err != nil {
		log.Printf("Error encoding FFT data: %v", err)
	}
}

// handleNoiseFloorWideBandFFT serves the latest wide-band FFT data (0-30 MHz)
func handleNoiseFloorWideBandFFT(w http.ResponseWriter, r *http.Request, nfm *NoiseFloorMonitor, ipBanManager *IPBanManager, rateLimiter *FFTRateLimiter) {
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

	// Check rate limit (1 request per 2 seconds per IP for wide-band)
	clientIP := getClientIP(r)
	if !rateLimiter.AllowRequest(clientIP, "wideband") {
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded for wide-band spectrum. Please wait 2 seconds between requests.",
		})
		log.Printf("Wide-band FFT rate limit exceeded for IP: %s", clientIP)
		return
	}

	fft := nfm.GetWideBandFFT()
	if fft == nil {
		// Return 204 No Content - data not available yet but will be soon
		w.WriteHeader(http.StatusNoContent)
		json.NewEncoder(w).Encode(map[string]string{
			"message": "No wide-band FFT data available yet. Data will be available after the first spectrum samples are collected.",
		})
		if DebugMode {
			log.Printf("DEBUG: Wide-band FFT request returned no data (buffer may be empty or averaging window too short)")
		}
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(fft); err != nil {
		log.Printf("Error encoding wide-band FFT data: %v", err)
	}
}

// handleNoiseFloorConfig serves the noise floor band configurations
func handleNoiseFloorConfig(w http.ResponseWriter, r *http.Request, config *Config, ipBanManager *IPBanManager) {
	// Check if IP is banned
	if checkIPBan(w, r, ipBanManager) {
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if !config.NoiseFloor.Enabled {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Noise floor monitoring is not enabled",
		})
		return
	}

	// Build response with band configurations
	bands := make([]map[string]interface{}, len(config.NoiseFloor.Bands))
	for i, band := range config.NoiseFloor.Bands {
		bands[i] = map[string]interface{}{
			"name":             band.Name,
			"start":            band.Start,
			"end":              band.End,
			"center_frequency": band.CenterFrequency,
			"bin_count":        band.BinCount,
			"bin_bandwidth":    band.BinBandwidth,
			"total_bandwidth":  float64(band.BinCount) * band.BinBandwidth,
			"ft8_frequency":    band.FT8Frequency,
		}
	}

	// wideband spans every band at once, so unlike a named band it can't carry
	// a single ft8_frequency — instead it lists every configured band's FT8
	// dial frequency, and the frontend draws one highlight per entry.
	ft8Markers := make([]map[string]interface{}, 0, len(config.NoiseFloor.Bands))
	for _, band := range config.NoiseFloor.Bands {
		if band.FT8Frequency > 0 {
			ft8Markers = append(ft8Markers, map[string]interface{}{
				"name":      band.Name,
				"frequency": band.FT8Frequency,
			})
		}
	}

	// Synthetic "wideband" pseudo-band (the full receiver span, the same channel
	// used by the spectrogram) — always available whenever noise floor monitoring
	// is enabled, independent of individual band configuration. Selectable on
	// the spectrum SSE stream via ?band=wideband.
	//
	// Kept out of the "bands" array on purpose: noisefloor.js indexes every
	// entry there into its per-band UI state (band-selector dropdown, FFT
	// canvases, historical/aggregate lookups), none of which support a
	// "wideband" band. It is exposed as a separate top-level field instead.
	wbBins, wbBinBW := widebandGeometry(config.Receiver.Span())
	wideband := map[string]interface{}{
		"name":             wideBandSSEName,
		"start":            uint64(0),
		"end":              config.Receiver.Span(),
		"center_frequency": config.Receiver.Centre(),
		"bin_count":        wbBins,
		"bin_bandwidth":    wbBinBW,
		"total_bandwidth":  float64(wbBins) * wbBinBW,
		"ft8_frequency":    uint64(0),
		"ft8_markers":      ft8Markers,
	}

	response := map[string]interface{}{
		"bands":    bands,
		"wideband": wideband,
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding noise floor config: %v", err)
	}
}

// handleFrequencyReference serves the current frequency reference tracking status
// Returns pre-calculated frequency, offset, signal strength, and spectrum data
func handleFrequencyReference(w http.ResponseWriter, r *http.Request, frm *FrequencyReferenceMonitor) {
	w.Header().Set("Content-Type", "application/json")

	// Get status from monitor (all calculations done in backend)
	status := frm.GetStatus()

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(status); err != nil {
		log.Printf("Error encoding frequency reference status: %v", err)
	}
}

// handleFrequencyReferenceHistoryMinute serves the per-minute historical frequency reference data
// Returns up to 60 minutes of 1-minute aggregated mean values
func handleFrequencyReferenceHistoryMinute(w http.ResponseWriter, r *http.Request, frm *FrequencyReferenceMonitor) {
	w.Header().Set("Content-Type", "application/json")

	if frm == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Frequency reference monitoring is not enabled",
		})
		return
	}

	// Get minute-level historical data from monitor
	history := frm.GetHistory()

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"history": history,
		"count":   len(history),
	}); err != nil {
		log.Printf("Error encoding frequency reference minute history: %v", err)
	}
}

// handleFrequencyReferenceHistoryHour serves the per-hour historical frequency reference data
// Returns up to 24 hours of 1-hour aggregated mean values
func handleFrequencyReferenceHistoryHour(w http.ResponseWriter, r *http.Request, frm *FrequencyReferenceMonitor) {
	w.Header().Set("Content-Type", "application/json")

	if frm == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Frequency reference monitoring is not enabled",
		})
		return
	}

	// Get hour-level historical data from monitor
	hourlyHistory := frm.GetHourlyHistory()

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"history": hourlyHistory,
		"count":   len(hourlyHistory),
	}); err != nil {
		log.Printf("Error encoding frequency reference hourly history: %v", err)
	}
}

// handleNoiseFloorHealth serves the health status of the noise floor monitor
// This is an admin-only endpoint, so IP ban checking is not needed (handled by auth middleware)
func handleNoiseFloorHealth(w http.ResponseWriter, r *http.Request, nfm *NoiseFloorMonitor) {
	w.Header().Set("Content-Type", "application/json")

	// Get detailed diagnostics if requested
	detailed := r.URL.Query().Get("detailed") == "true"

	if detailed {
		diagnostics := nfm.GetStartupDiagnostics()
		w.WriteHeader(http.StatusOK)
		if err := json.NewEncoder(w).Encode(diagnostics); err != nil {
			log.Printf("Error encoding noise floor diagnostics: %v", err)
		}
		return
	}

	// Return health status
	status := nfm.GetHealthStatus()

	// Set appropriate HTTP status code
	if status.Healthy {
		w.WriteHeader(http.StatusOK)
	} else {
		w.WriteHeader(http.StatusServiceUnavailable)
	}

	if err := json.NewEncoder(w).Encode(status); err != nil {
		log.Printf("Error encoding noise floor health status: %v", err)
	}
}

// handleSpaceWeatherHealth serves the health status of the space weather monitor
// This is an admin-only endpoint, so IP ban checking is not needed (handled by auth middleware)
func handleSpaceWeatherHealth(w http.ResponseWriter, r *http.Request, swm *SpaceWeatherMonitor) {
	w.Header().Set("Content-Type", "application/json")

	// Get detailed diagnostics if requested
	detailed := r.URL.Query().Get("detailed") == "true"

	if detailed {
		diagnostics := swm.GetStartupDiagnostics()
		w.WriteHeader(http.StatusOK)
		if err := json.NewEncoder(w).Encode(diagnostics); err != nil {
			log.Printf("Error encoding space weather diagnostics: %v", err)
		}
		return
	}

	// Return health status
	status := swm.GetHealthStatus()

	// Set appropriate HTTP status code
	if status.Healthy {
		w.WriteHeader(http.StatusOK)
	} else {
		w.WriteHeader(http.StatusServiceUnavailable)
	}

	if err := json.NewEncoder(w).Encode(status); err != nil {
		log.Printf("Error encoding space weather health status: %v", err)
	}
}

// handleFrequencyReferenceHealth serves the health status of the frequency reference monitor
// This is an admin-only endpoint, so IP ban checking is not needed (handled by auth middleware)
func handleFrequencyReferenceHealth(w http.ResponseWriter, r *http.Request, frm *FrequencyReferenceMonitor) {
	w.Header().Set("Content-Type", "application/json")

	// Return health status
	status := frm.GetHealthStatus()

	// Extract healthy field from map
	healthy, ok := status["healthy"].(bool)
	if !ok {
		healthy = true // Default to healthy if field missing
	}

	// Set appropriate HTTP status code
	if healthy {
		w.WriteHeader(http.StatusOK)
	} else {
		w.WriteHeader(http.StatusServiceUnavailable)
	}

	if err := json.NewEncoder(w).Encode(status); err != nil {
		log.Printf("Error encoding frequency reference health status: %v", err)
	}
}

// handleDecoderHealth serves the health status of the decoder system
// This is an admin-only endpoint, so IP ban checking is not needed (handled by auth middleware)
func handleDecoderHealth(w http.ResponseWriter, r *http.Request, md *MultiDecoder) {
	w.Header().Set("Content-Type", "application/json")

	// Get detailed diagnostics if requested
	detailed := r.URL.Query().Get("detailed") == "true"

	if detailed {
		diagnostics := md.GetStartupDiagnostics()
		w.WriteHeader(http.StatusOK)
		if err := json.NewEncoder(w).Encode(diagnostics); err != nil {
			log.Printf("Error encoding decoder diagnostics: %v", err)
		}
		return
	}

	// Return health status
	status := md.GetHealthStatus()

	// Set appropriate HTTP status code
	if status.Healthy {
		w.WriteHeader(http.StatusOK)
	} else {
		w.WriteHeader(http.StatusServiceUnavailable)
	}

	if err := json.NewEncoder(w).Encode(status); err != nil {
		log.Printf("Error encoding decoder health status: %v", err)
	}
}

// handleSpaceWeather serves the current space weather data
func handleSpaceWeather(w http.ResponseWriter, r *http.Request, swm *SpaceWeatherMonitor, ipBanManager *IPBanManager, rateLimiter *SpaceWeatherRateLimiter) {
	// Check if IP is banned
	if checkIPBan(w, r, ipBanManager) {
		return
	}

	// Check rate limit (1 request per second per IP)
	clientIP := getClientIP(r)
	if !rateLimiter.AllowRequest(clientIP, "current") {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Please wait 1 second between requests.",
		})
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if swm == nil || !swm.config.Enabled {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Space weather monitoring is not enabled",
		})
		return
	}

	data := swm.GetData()

	// Check if we have valid data
	if data.LastUpdate.IsZero() {
		w.WriteHeader(http.StatusNoContent)
		json.NewEncoder(w).Encode(map[string]string{
			"message": "Space weather data not yet available. Please try again in a moment.",
		})
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(data); err != nil {
		log.Printf("Error encoding space weather data: %v", err)
	}
}

// handleSpaceWeatherHistory serves historical space weather data from CSV
func handleSpaceWeatherHistory(w http.ResponseWriter, r *http.Request, swm *SpaceWeatherMonitor, ipBanManager *IPBanManager, rateLimiter *SpaceWeatherRateLimiter) {
	// Check if IP is banned
	if checkIPBan(w, r, ipBanManager) {
		return
	}

	// Check rate limit (1 request per 2.5 seconds per IP)
	clientIP := getClientIP(r)
	if !rateLimiter.AllowRequest(clientIP, "history") {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Please wait 2.5 seconds between requests.",
		})
		log.Printf("Space weather history endpoint rate limit exceeded for IP: %s", clientIP)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if swm == nil || !swm.config.Enabled {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Space weather monitoring is not enabled",
		})
		return
	}

	if swm.readDB == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Space weather historical data is not available (database not configured)",
		})
		return
	}

	// Get date parameters
	fromDate := r.URL.Query().Get("date")  // For backward compatibility
	toDate := r.URL.Query().Get("to_date") // Optional end date for range

	// Also support from_date parameter
	if fd := r.URL.Query().Get("from_date"); fd != "" {
		fromDate = fd
	}

	if fromDate == "" {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "date or from_date parameter is required (format: YYYY-MM-DD)",
		})
		return
	}

	// Get optional time parameters
	targetTime := r.URL.Query().Get("time") // Single closest record (only for single day)
	fromTime := r.URL.Query().Get("from")   // Time range start
	toTime := r.URL.Query().Get("to")       // Time range end

	// Validate that time and from/to are not used together
	if targetTime != "" && (fromTime != "" || toTime != "") {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Cannot use 'time' parameter with 'from'/'to' range parameters",
		})
		return
	}

	// Get historical data
	data, err := swm.GetHistoricalData(fromDate, toDate, targetTime, fromTime, toTime)
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Failed to get historical data: %v", err),
		})
		return
	}

	if len(data) == 0 {
		w.WriteHeader(http.StatusNoContent)
		json.NewEncoder(w).Encode(map[string]string{
			"message": "No data available for the specified date",
		})
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(data); err != nil {
		log.Printf("Error encoding historical space weather data: %v", err)
	}
}

// handleSpaceWeatherDates serves the list of available dates for historical data
func handleSpaceWeatherDates(w http.ResponseWriter, r *http.Request, swm *SpaceWeatherMonitor, ipBanManager *IPBanManager, rateLimiter *SpaceWeatherRateLimiter) {
	// Check if IP is banned
	if checkIPBan(w, r, ipBanManager) {
		return
	}

	// Check rate limit (1 request per 2.5 seconds per IP)
	clientIP := getClientIP(r)
	if !rateLimiter.AllowRequest(clientIP, "dates") {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Please wait 2.5 seconds between requests.",
		})
		log.Printf("Space weather dates endpoint rate limit exceeded for IP: %s", clientIP)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if swm == nil || !swm.config.Enabled {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Space weather monitoring is not enabled",
		})
		return
	}

	if swm.readDB == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Space weather historical data is not available (database not configured)",
		})
		return
	}

	// Get available dates
	dates, err := swm.GetAvailableDates()
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Failed to get available dates: %v", err),
		})
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"dates": dates,
	}); err != nil {
		log.Printf("Error encoding available dates: %v", err)
	}
}

// handleSpaceWeatherCSV serves raw CSV download for historical data
func handleSpaceWeatherCSV(w http.ResponseWriter, r *http.Request, swm *SpaceWeatherMonitor, ipBanManager *IPBanManager, rateLimiter *SpaceWeatherRateLimiter) {
	// Check if IP is banned
	if checkIPBan(w, r, ipBanManager) {
		return
	}

	// Check rate limit (1 request per 2.5 seconds per IP)
	clientIP := getClientIP(r)
	if !rateLimiter.AllowRequest(clientIP, "csv") {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Please wait 2.5 seconds between requests.",
		})
		log.Printf("Space weather CSV endpoint rate limit exceeded for IP: %s", clientIP)
		return
	}

	if swm == nil || !swm.config.Enabled {
		w.WriteHeader(http.StatusServiceUnavailable)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Space weather monitoring is not enabled",
		})
		return
	}

	if swm.readDB == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Space weather historical data is not available (database not configured)",
		})
		return
	}

	// Get date parameters
	fromDate := r.URL.Query().Get("date")  // For backward compatibility
	toDate := r.URL.Query().Get("to_date") // Optional end date for range

	// Also support from_date parameter
	if fd := r.URL.Query().Get("from_date"); fd != "" {
		fromDate = fd
	}

	if fromDate == "" {
		w.WriteHeader(http.StatusBadRequest)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{
			"error": "date or from_date parameter is required (format: YYYY-MM-DD)",
		})
		return
	}

	// Get optional time range parameters
	fromTime := r.URL.Query().Get("from")
	toTime := r.URL.Query().Get("to")

	// Get CSV data
	csvData, err := swm.GetHistoricalCSV(fromDate, toDate, fromTime, toTime)
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Failed to get CSV data: %v", err),
		})
		return
	}

	// Set headers for CSV download
	filename := fmt.Sprintf("spaceweather-%s.csv", fromDate)
	if toDate != "" && toDate != fromDate {
		filename = fmt.Sprintf("spaceweather-%s-to-%s.csv", fromDate, toDate)
	} else if fromTime != "" || toTime != "" {
		filename = fmt.Sprintf("spaceweather-%s-filtered.csv", fromDate)
	}

	w.Header().Set("Content-Type", "text/csv")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%s", filename))
	w.WriteHeader(http.StatusOK)

	// Write CSV data
	if _, err := w.Write([]byte(csvData)); err != nil {
		log.Printf("Error writing CSV data: %v", err)
	}
}

// maxSpotPeriodSeconds caps the window from_ts/to_ts may request. The relative
// periods the UI offers top out at 24 hours; anything beyond this is a
// hand-built URL asking the database for far more than the page can show.
const maxSpotPeriodSeconds int64 = 48 * 3600

// maxSpotResults caps how many spots either spots endpoint returns, whatever
// period was asked for. The page cannot usefully render more than this, and an
// uncapped response for a busy period is large enough to hurt both ends.
const maxSpotResults = 10000

// parseAbsoluteSpotBounds reads the optional from_ts/to_ts query parameters,
// Unix seconds bounding the requested period exactly. They exist because
// start_time/end_time are a time-of-day filter applied within every day of the
// date range, so a relative window such as "last 3 hours" cannot be expressed
// with them once it crosses midnight. 0 means the bound is not set.
//
// A window longer than maxSpotPeriodSeconds is clamped to its most recent
// maxSpotPeriodSeconds rather than rejected, so an over-long request still
// returns useful data.
func parseAbsoluteSpotBounds(r *http.Request) (fromTS, toTS int64) {
	parse := func(key string) int64 {
		if v := r.URL.Query().Get(key); v != "" {
			if ts, err := strconv.ParseInt(v, 10, 64); err == nil && ts > 0 {
				return ts
			}
		}
		return 0
	}
	fromTS, toTS = parse("from_ts"), parse("to_ts")

	if fromTS > 0 && toTS > 0 && toTS-fromTS > maxSpotPeriodSeconds {
		fromTS = toTS - maxSpotPeriodSeconds
	}
	return fromTS, toTS
}

// handleDecoderSpots serves historical decoder spots data
func handleDecoderSpots(w http.ResponseWriter, r *http.Request, md *MultiDecoder, ipBanManager *IPBanManager, rateLimiter *FFTRateLimiter) {
	// Check if IP is banned
	if checkIPBan(w, r, ipBanManager) {
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if md == nil || md.spotsLogger == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Decoder spots logging is not enabled",
		})
		return
	}

	// Get query parameters
	mode := r.URL.Query().Get("mode")                   // FT8, FT4, WSPR, or empty for all
	band := r.URL.Query().Get("band")                   // Calculated band (e.g., "20m", "40m") or empty for all
	name := r.URL.Query().Get("name")                   // Decoder config name or empty for all
	callsign := r.URL.Query().Get("callsign")           // Exact callsign match or empty for all
	locator := r.URL.Query().Get("locator")             // Exact locator match or empty for all
	continent := r.URL.Query().Get("continent")         // Continent code (AF, AS, EU, NA, OC, SA, AN) or empty for all
	country := r.URL.Query().Get("country")             // Exact CTY country name or empty for all
	direction := r.URL.Query().Get("direction")         // Cardinal direction (N, NE, E, SE, S, SW, W, NW) or empty for all
	fromDate := r.URL.Query().Get("date")               // For backward compatibility
	toDate := r.URL.Query().Get("to_date")              // Optional end date
	startTime := r.URL.Query().Get("start_time")        // Start time (HH:MM) - optional
	endTime := r.URL.Query().Get("end_time")            // End time (HH:MM) - optional
	minDistanceStr := r.URL.Query().Get("min_distance") // Minimum distance in km
	minSNRStr := r.URL.Query().Get("min_snr")           // Minimum SNR in dB

	// Absolute period bounds (Unix seconds), used by the relative "last N" periods
	fromTS, toTS := parseAbsoluteSpotBounds(r)

	// Also support from_date parameter
	if fd := r.URL.Query().Get("from_date"); fd != "" {
		fromDate = fd
	}

	if fromDate == "" {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "date or from_date parameter is required (format: YYYY-MM-DD)",
		})
		return
	}

	// Deduplication and locators-only default to the historical behaviour, but
	// can be disabled explicitly. The per-callsign spot history view needs every
	// individual spot, including ones without a locator.
	//
	// Both opt-outs require a callsign: without one they would return every raw
	// decode for the whole period, which is orders of magnitude larger than the
	// deduplicated response and is not something any caller needs.
	rawRequested := false
	deduplicate := true
	if v := r.URL.Query().Get("deduplicate"); v == "false" || v == "0" {
		deduplicate = false
		rawRequested = true
	}
	locatorsOnly := md.config.SpotsLogLocatorsOnly != nil && *md.config.SpotsLogLocatorsOnly
	if v := r.URL.Query().Get("locators_only"); v == "false" || v == "0" {
		locatorsOnly = false
		rawRequested = true
	}
	if rawRequested && callsign == "" {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "deduplicate=false and locators_only=false require a callsign parameter",
		})
		return
	}

	// Parse minimum distance (default 0 = no filter)
	var minDistanceKm float64
	if minDistanceStr != "" {
		if dist, err := strconv.ParseFloat(minDistanceStr, 64); err == nil && dist >= 0 {
			minDistanceKm = dist
		}
	}

	// Parse minimum SNR (default -999 = no filter)
	minSNR := -999
	if minSNRStr != "" {
		if snr, err := strconv.Atoi(minSNRStr); err == nil {
			minSNR = snr
		}
	}

	// Check rate limit (1 request per 2 seconds per IP)
	clientIP := getClientIP(r)
	rateLimitKey := fmt.Sprintf("spots-%s-%s-%s-%s-%s-%s-%s-%s-%s-%d-%t-%t", mode, band, name, callsign, locator, continent, country, direction, fromDate, minSNR, deduplicate, locatorsOnly)
	if !rateLimiter.AllowRequest(clientIP, rateLimitKey) {
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Please wait 2 seconds between requests.",
		})
		log.Printf("Decoder spots endpoint rate limit exceeded for IP: %s", clientIP)
		return
	}

	// Get historical spots
	// Fetch one past the cap so an over-long result can be reported as truncated
	spots, err := md.spotsLogger.GetHistoricalSpotsRange(mode, band, name, callsign, locator, continent, country, direction, fromDate, toDate, startTime, endTime, deduplicate, locatorsOnly, minDistanceKm, minSNR, fromTS, toTS, maxSpotResults+1)
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Failed to get spots: %v", err),
		})
		return
	}

	if len(spots) == 0 {
		w.WriteHeader(http.StatusNoContent)
		json.NewEncoder(w).Encode(map[string]string{
			"message": "No spots available for the specified parameters",
		})
		return
	}

	truncated := len(spots) > maxSpotResults
	if truncated {
		spots = spots[:maxSpotResults]
		log.Printf("Decoder spots response capped at %d spots for %s", maxSpotResults, clientIP)
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"spots":     spots,
		"count":     len(spots),
		"truncated": truncated,
		"limit":     maxSpotResults,
		"summary":   summariseSpots(spots),
	}); err != nil {
		log.Printf("Error encoding decoder spots: %v", err)
	}
}

// handleDecoderSpotsDates serves the list of available dates for decoder spots
func handleDecoderSpotsDates(w http.ResponseWriter, r *http.Request, md *MultiDecoder, ipBanManager *IPBanManager) {
	// Check if IP is banned
	if checkIPBan(w, r, ipBanManager) {
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if md == nil || md.spotsLogger == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Decoder spots logging is not enabled",
		})
		return
	}

	// Get available dates
	dates, err := md.spotsLogger.GetAvailableDates()
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Failed to get available dates: %v", err),
		})
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"dates": dates,
	}); err != nil {
		log.Printf("Error encoding available dates: %v", err)
	}
}

// handleDecoderSpotsNames serves the list of available decoder config names
func handleDecoderSpotsNames(w http.ResponseWriter, r *http.Request, md *MultiDecoder, ipBanManager *IPBanManager) {
	// Check if IP is banned
	if checkIPBan(w, r, ipBanManager) {
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if md == nil || md.spotsLogger == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Decoder spots logging is not enabled",
		})
		return
	}

	// Get available names
	names, err := md.spotsLogger.GetAvailableNames()
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Failed to get available names: %v", err),
		})
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"names": names,
	}); err != nil {
		log.Printf("Error encoding available names: %v", err)
	}
}

// handleDecoderSpotsCSV serves raw CSV download for decoder spots
func handleDecoderSpotsCSV(w http.ResponseWriter, r *http.Request, md *MultiDecoder, ipBanManager *IPBanManager, rateLimiter *FFTRateLimiter) {
	// Check if IP is banned
	if checkIPBan(w, r, ipBanManager) {
		return
	}

	if md == nil || md.spotsLogger == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Decoder spots logging is not enabled",
		})
		return
	}

	// Get query parameters (same as JSON endpoint)
	mode := r.URL.Query().Get("mode")
	band := r.URL.Query().Get("band")
	name := r.URL.Query().Get("name")
	callsign := r.URL.Query().Get("callsign")
	locator := r.URL.Query().Get("locator")
	continent := r.URL.Query().Get("continent")
	country := r.URL.Query().Get("country")
	direction := r.URL.Query().Get("direction")
	fromDate := r.URL.Query().Get("date")
	toDate := r.URL.Query().Get("to_date")
	startTime := r.URL.Query().Get("start_time")
	endTime := r.URL.Query().Get("end_time")
	minDistanceStr := r.URL.Query().Get("min_distance")
	minSNRStr := r.URL.Query().Get("min_snr")

	// Absolute period bounds (Unix seconds), so the CSV covers exactly the
	// period the page is showing
	fromTS, toTS := parseAbsoluteSpotBounds(r)

	// Also support from_date parameter
	if fd := r.URL.Query().Get("from_date"); fd != "" {
		fromDate = fd
	}

	if fromDate == "" {
		w.WriteHeader(http.StatusBadRequest)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{
			"error": "date or from_date parameter is required (format: YYYY-MM-DD)",
		})
		return
	}

	// Hardcode deduplication and locators only to true
	deduplicate := true
	locatorsOnly := md.config.SpotsLogLocatorsOnly != nil && *md.config.SpotsLogLocatorsOnly

	// Parse minimum distance (default 0 = no filter)
	var minDistanceKm float64
	if minDistanceStr != "" {
		if dist, err := strconv.ParseFloat(minDistanceStr, 64); err == nil && dist >= 0 {
			minDistanceKm = dist
		}
	}

	// Parse minimum SNR (default -999 = no filter)
	minSNR := -999
	if minSNRStr != "" {
		if snr, err := strconv.Atoi(minSNRStr); err == nil {
			minSNR = snr
		}
	}

	// Check rate limit (1 request per 2 seconds per IP)
	clientIP := getClientIP(r)
	rateLimitKey := fmt.Sprintf("spots-csv-%s-%s-%s-%s-%s-%s-%s-%s-%d", mode, band, name, callsign, locator, continent, direction, fromDate, minSNR)
	if !rateLimiter.AllowRequest(clientIP, rateLimitKey) {
		w.WriteHeader(http.StatusTooManyRequests)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Please wait 2 seconds between requests.",
		})
		log.Printf("Decoder spots CSV endpoint rate limit exceeded for IP: %s", clientIP)
		return
	}

	// Get CSV data
	csvData, err := md.spotsLogger.GetHistoricalCSVRange(mode, band, name, callsign, locator, continent, country, direction, fromDate, toDate, startTime, endTime, deduplicate, locatorsOnly, minDistanceKm, minSNR, fromTS, toTS, maxSpotResults)
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Failed to get CSV data: %v", err),
		})
		return
	}

	// Build filename
	filename := fmt.Sprintf("decoder-spots-%s.csv", fromDate)
	if toDate != "" && toDate != fromDate {
		filename = fmt.Sprintf("decoder-spots-%s-to-%s.csv", fromDate, toDate)
	}
	if mode != "" {
		filename = fmt.Sprintf("decoder-spots-%s-%s.csv", mode, fromDate)
	}
	if band != "" {
		filename = fmt.Sprintf("decoder-spots-%s-%s.csv", band, fromDate)
	}

	// Set headers for CSV download
	w.Header().Set("Content-Type", "text/csv")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%s", filename))
	w.WriteHeader(http.StatusOK)

	// Write CSV data
	if _, err := w.Write([]byte(csvData)); err != nil {
		log.Printf("Error writing CSV data: %v", err)
	}
}

// handleDecoderSpotsAnalytics serves aggregated analytics about decoder spots
func handleDecoderSpotsAnalytics(w http.ResponseWriter, r *http.Request, md *MultiDecoder, ipBanManager *IPBanManager, rateLimiter *FFTRateLimiter) {
	// Check if IP is banned
	if checkIPBan(w, r, ipBanManager) {
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if md == nil || md.spotsLogger == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Decoder spots logging is not enabled",
		})
		return
	}

	// Get query parameters
	country := r.URL.Query().Get("country")
	continent := r.URL.Query().Get("continent")
	mode := r.URL.Query().Get("mode")
	band := r.URL.Query().Get("band")
	minSNRStr := r.URL.Query().Get("min_snr")
	hoursStr := r.URL.Query().Get("hours")

	// Parse minimum SNR (default -999 = no filter)
	minSNR := -999
	if minSNRStr != "" {
		if snr, err := strconv.Atoi(minSNRStr); err == nil {
			minSNR = snr
		}
	}

	// Parse hours (default 24, max 48)
	hours := 24
	if hoursStr != "" {
		if h, err := strconv.Atoi(hoursStr); err == nil && h > 0 && h <= 48 { // Max 48 hours
			hours = h
		}
	}

	// Check rate limit (1 request per 2 seconds per IP)
	clientIP := getClientIP(r)
	rateLimitKey := fmt.Sprintf("analytics-%s-%s-%s-%s-%d-%d", country, continent, mode, band, minSNR, hours)
	if !rateLimiter.AllowRequest(clientIP, rateLimitKey) {
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Please wait 2 seconds between requests.",
		})
		log.Printf("Decoder spots analytics endpoint rate limit exceeded for IP: %s", clientIP)
		return
	}

	// Get analytics
	analytics, err := md.spotsLogger.GetSpotsAnalytics(country, continent, mode, band, minSNR, hours)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Failed to get analytics: %v", err),
		})
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(analytics); err != nil {
		log.Printf("Error encoding decoder spots analytics: %v", err)
	}
}

// handleDecoderSpotsAnalyticsHourly serves aggregated analytics about decoder spots broken down by hour
func handleDecoderSpotsAnalyticsHourly(w http.ResponseWriter, r *http.Request, md *MultiDecoder, ipBanManager *IPBanManager, rateLimiter *FFTRateLimiter) {
	// Check if IP is banned
	if checkIPBan(w, r, ipBanManager) {
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if md == nil || md.spotsLogger == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Decoder spots logging is not enabled",
		})
		return
	}

	// Get query parameters
	country := r.URL.Query().Get("country")
	continent := r.URL.Query().Get("continent")
	mode := r.URL.Query().Get("mode")
	band := r.URL.Query().Get("band")
	minSNRStr := r.URL.Query().Get("min_snr")
	hoursStr := r.URL.Query().Get("hours")

	// Parse minimum SNR (default -999 = no filter)
	minSNR := -999
	if minSNRStr != "" {
		if snr, err := strconv.Atoi(minSNRStr); err == nil {
			minSNR = snr
		}
	}

	// Parse hours (default 24, max 48)
	hours := 24
	if hoursStr != "" {
		if h, err := strconv.Atoi(hoursStr); err == nil && h > 0 && h <= 48 { // Max 48 hours
			hours = h
		}
	}

	// Check rate limit (1 request per 2 seconds per IP)
	clientIP := getClientIP(r)
	rateLimitKey := fmt.Sprintf("analytics-hourly-%s-%s-%s-%s-%d-%d", country, continent, mode, band, minSNR, hours)
	if !rateLimiter.AllowRequest(clientIP, rateLimitKey) {
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Please wait 2 seconds between requests.",
		})
		log.Printf("Decoder spots analytics hourly endpoint rate limit exceeded for IP: %s", clientIP)
		return
	}

	// Get hourly analytics
	analytics, err := md.spotsLogger.GetSpotsAnalyticsHourly(country, continent, mode, band, minSNR, hours)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Failed to get hourly analytics: %v", err),
		})
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(analytics); err != nil {
		log.Printf("Error encoding decoder spots hourly analytics: %v", err)
	}
}

// handleBandPredictions serves band opening predictions with space weather context
func handleBandPredictions(w http.ResponseWriter, r *http.Request, md *MultiDecoder, swm *SpaceWeatherMonitor, ipBanManager *IPBanManager, rateLimiter *FFTRateLimiter) {
	// Check if IP is banned
	if checkIPBan(w, r, ipBanManager) {
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if md == nil || md.spotsLogger == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Decoder spots logging is not enabled",
		})
		return
	}

	if swm == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Space weather monitoring is not enabled",
		})
		return
	}

	// Parse query parameters
	country := r.URL.Query().Get("country")
	continent := r.URL.Query().Get("continent")
	mode := r.URL.Query().Get("mode")
	hoursStr := r.URL.Query().Get("hours")

	// Parse hours (default 24, max 168 = 7 days)
	hours := 24
	if hoursStr != "" {
		if h, err := strconv.Atoi(hoursStr); err == nil && h > 0 && h <= 168 {
			hours = h
		}
	}

	// Check rate limit (1 request per 2 seconds per IP)
	clientIP := getClientIP(r)
	rateLimitKey := fmt.Sprintf("predictions-%s-%s-%s-%d", country, continent, mode, hours)
	if !rateLimiter.AllowRequest(clientIP, rateLimitKey) {
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Please wait 2 seconds between requests.",
		})
		log.Printf("Band predictions endpoint rate limit exceeded for IP: %s", clientIP)
		return
	}

	// Get predictions
	predictions, err := GetBandPredictions(
		md.spotsLogger,
		swm,
		country,
		continent,
		mode,
		hours,
	)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Failed to get predictions: %v", err),
		})
		log.Printf("Error getting band predictions: %v", err)
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(predictions); err != nil {
		log.Printf("Error encoding band predictions: %v", err)
	}
}

// handlePrometheusMetrics serves Prometheus metrics with IP-based access control
func handlePrometheusMetrics(w http.ResponseWriter, r *http.Request, config *Config) {
	// Get client IP using the same logic as other endpoints
	clientIP := getClientIP(r)

	// Check if IP is allowed
	if !config.Prometheus.IsIPAllowed(clientIP) {
		w.WriteHeader(http.StatusForbidden)
		if _, err := w.Write([]byte("403 Forbidden: Access denied\n")); err != nil {
			log.Printf("Error writing forbidden response: %v", err)
		}
		log.Printf("Prometheus metrics access denied for IP: %s", clientIP)
		return
	}

	// IP is allowed, serve metrics
	promhttp.Handler().ServeHTTP(w, r)
}

// handleCWSpotsAnalytics serves aggregated analytics about CW Skimmer spots
func handleCWSpotsAnalytics(w http.ResponseWriter, r *http.Request, cwSkimmer *CWSkimmerClient, ipBanManager *IPBanManager, rateLimiter *FFTRateLimiter, ctyDatabase *CTYDatabase) {
	// Check if IP is banned
	if checkIPBan(w, r, ipBanManager) {
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if cwSkimmer == nil || cwSkimmer.spotsLogger == nil || !cwSkimmer.spotsLogger.enabled {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "CW Skimmer spots logging is not enabled",
		})
		return
	}

	// Get query parameters
	country := r.URL.Query().Get("country")
	continent := r.URL.Query().Get("continent")
	band := r.URL.Query().Get("band")
	minSNRStr := r.URL.Query().Get("min_snr")
	hoursStr := r.URL.Query().Get("hours")

	// Parse minimum SNR (default -999 = no filter)
	minSNR := -999
	if minSNRStr != "" {
		if snr, err := strconv.Atoi(minSNRStr); err == nil {
			minSNR = snr
		}
	}

	// Parse hours (default 24, max 48)
	hours := 24
	if hoursStr != "" {
		if h, err := strconv.Atoi(hoursStr); err == nil && h > 0 && h <= 48 { // Max 48 hours
			hours = h
		}
	}

	// Check rate limit (1 request per 2 seconds per IP)
	clientIP := getClientIP(r)
	rateLimitKey := fmt.Sprintf("cw-analytics-%s-%s-%s-%d-%d", country, continent, band, minSNR, hours)
	if !rateLimiter.AllowRequest(clientIP, rateLimitKey) {
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Please wait 2 seconds between requests.",
		})
		log.Printf("CW spots analytics endpoint rate limit exceeded for IP: %s", clientIP)
		return
	}

	// Get analytics
	analytics, err := cwSkimmer.spotsLogger.GetCWSpotsAnalytics(country, continent, band, minSNR, hours, ctyDatabase)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Failed to get analytics: %v", err),
		})
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(analytics); err != nil {
		log.Printf("Error encoding CW spots analytics: %v", err)
	}
}

// handleCWSpotsAnalyticsHourly serves aggregated analytics about CW Skimmer spots broken down by hour
func handleCWSpotsAnalyticsHourly(w http.ResponseWriter, r *http.Request, cwSkimmer *CWSkimmerClient, ipBanManager *IPBanManager, rateLimiter *FFTRateLimiter, ctyDatabase *CTYDatabase) {
	// Check if IP is banned
	if checkIPBan(w, r, ipBanManager) {
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if cwSkimmer == nil || cwSkimmer.spotsLogger == nil || !cwSkimmer.spotsLogger.enabled {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "CW Skimmer spots logging is not enabled",
		})
		return
	}

	// Get query parameters
	country := r.URL.Query().Get("country")
	continent := r.URL.Query().Get("continent")
	band := r.URL.Query().Get("band")
	minSNRStr := r.URL.Query().Get("min_snr")
	hoursStr := r.URL.Query().Get("hours")

	// Parse minimum SNR (default -999 = no filter)
	minSNR := -999
	if minSNRStr != "" {
		if snr, err := strconv.Atoi(minSNRStr); err == nil {
			minSNR = snr
		}
	}

	// Parse hours (default 24, max 48)
	hours := 24
	if hoursStr != "" {
		if h, err := strconv.Atoi(hoursStr); err == nil && h > 0 && h <= 48 { // Max 48 hours
			hours = h
		}
	}

	// Check rate limit (1 request per 2 seconds per IP)
	clientIP := getClientIP(r)
	rateLimitKey := fmt.Sprintf("cw-analytics-hourly-%s-%s-%s-%d-%d", country, continent, band, minSNR, hours)
	if !rateLimiter.AllowRequest(clientIP, rateLimitKey) {
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]string{
			"error": "Rate limit exceeded. Please wait 2 seconds between requests.",
		})
		log.Printf("CW spots analytics hourly endpoint rate limit exceeded for IP: %s", clientIP)
		return
	}

	// Get hourly analytics
	analytics, err := cwSkimmer.spotsLogger.GetCWSpotsAnalyticsHourly(country, continent, band, minSNR, hours, ctyDatabase)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("Failed to get hourly analytics: %v", err),
		})
		return
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(analytics); err != nil {
		log.Printf("Error encoding CW spots hourly analytics: %v", err)
	}
}

// wefaxExtensionWrapper wraps a wefax.AudioExtension to implement main.AudioExtension
type wefaxExtensionWrapper struct {
	ext wefax.AudioExtension
}

func (w *wefaxExtensionWrapper) Start(audioChan <-chan AudioSample, resultChan chan<- []byte) error {
	// Convert main.AudioSample to wefax.AudioSample
	wefaxChan := make(chan wefax.AudioSample, cap(audioChan))
	go func() {
		defer close(wefaxChan)
		for sample := range audioChan {
			wefaxChan <- wefax.AudioSample{
				PCMData:      sample.PCMData,
				RTPTimestamp: sample.RTPTimestamp,
				GPSTimeNs:    sample.GPSTimeNs,
			}
		}
	}()
	return w.ext.Start(wefaxChan, resultChan)
}

func (w *wefaxExtensionWrapper) Stop() error {
	return w.ext.Stop()
}

func (w *wefaxExtensionWrapper) GetName() string {
	return w.ext.GetName()
}

// navtexExtensionWrapper wraps a navtex.AudioExtension to implement main.AudioExtension
type navtexExtensionWrapper struct {
	ext navtex.AudioExtension
}

func (w *navtexExtensionWrapper) Start(audioChan <-chan AudioSample, resultChan chan<- []byte) error {
	// Convert main.AudioSample to navtex.AudioSample
	navtexChan := make(chan navtex.AudioSample, cap(audioChan))
	go func() {
		defer close(navtexChan)
		for sample := range audioChan {
			navtexChan <- navtex.AudioSample{
				PCMData:      sample.PCMData,
				RTPTimestamp: sample.RTPTimestamp,
				GPSTimeNs:    sample.GPSTimeNs,
			}
		}
	}()
	return w.ext.Start(navtexChan, resultChan)
}

func (w *navtexExtensionWrapper) Stop() error {
	return w.ext.Stop()
}

func (w *navtexExtensionWrapper) GetName() string {
	return w.ext.GetName()
}

// oliviaExtensionWrapper wraps an olivia.AudioExtension to implement main.AudioExtension
type oliviaExtensionWrapper struct {
	ext olivia.AudioExtension
}

func (w *oliviaExtensionWrapper) Start(audioChan <-chan AudioSample, resultChan chan<- []byte) error {
	// Convert main.AudioSample to olivia.AudioSample
	oliviaChan := make(chan olivia.AudioSample, cap(audioChan))
	go func() {
		defer close(oliviaChan)
		for sample := range audioChan {
			oliviaChan <- olivia.AudioSample{
				PCMData:      sample.PCMData,
				RTPTimestamp: sample.RTPTimestamp,
				GPSTimeNs:    sample.GPSTimeNs,
			}
		}
	}()
	return w.ext.Start(oliviaChan, resultChan)
}

func (w *oliviaExtensionWrapper) Stop() error {
	return w.ext.Stop()
}

func (w *oliviaExtensionWrapper) GetName() string {
	return w.ext.GetName()
}

// SetSyncThreshold moves the squelch on a running decoder, and reports back the
// value that was actually applied after clamping. Olivia takes several seconds
// to acquire, so this deliberately does not go through a re-attach the way its
// other settings do.
func (w *oliviaExtensionWrapper) SetSyncThreshold(v float64) (float64, error) {
	ext, ok := w.ext.(*olivia.Extension)
	if !ok {
		return 0, fmt.Errorf("olivia extension has an unexpected type %T", w.ext)
	}
	return ext.SetSyncThreshold(v), nil
}

// fskExtensionWrapper wraps a fsk.AudioExtension to implement main.AudioExtension
type fskExtensionWrapper struct {
	ext fsk.AudioExtension
}

func (w *fskExtensionWrapper) Start(audioChan <-chan AudioSample, resultChan chan<- []byte) error {
	// Convert main.AudioSample to fsk.AudioSample
	fskChan := make(chan fsk.AudioSample, cap(audioChan))
	go func() {
		defer close(fskChan)
		for sample := range audioChan {
			fskChan <- fsk.AudioSample{
				PCMData:      sample.PCMData,
				RTPTimestamp: sample.RTPTimestamp,
				GPSTimeNs:    sample.GPSTimeNs,
			}
		}
	}()
	return w.ext.Start(fskChan, resultChan)
}

func (w *fskExtensionWrapper) Stop() error {
	return w.ext.Stop()
}

func (w *fskExtensionWrapper) GetName() string {
	return w.ext.GetName()
}

// sstvExtensionWrapper wraps a sstv.AudioExtension to implement main.AudioExtension
type sstvExtensionWrapper struct {
	ext sstv.AudioExtension
}

func (w *sstvExtensionWrapper) Start(audioChan <-chan AudioSample, resultChan chan<- []byte) error {
	// Convert main.AudioSample to sstv.AudioSample
	sstvChan := make(chan sstv.AudioSample, cap(audioChan))
	go func() {
		defer close(sstvChan)
		for sample := range audioChan {
			sstvChan <- sstv.AudioSample{
				PCMData:      sample.PCMData,
				RTPTimestamp: sample.RTPTimestamp,
				GPSTimeNs:    sample.GPSTimeNs,
			}
		}
	}()
	return w.ext.Start(sstvChan, resultChan)
}

func (w *sstvExtensionWrapper) Stop() error {
	return w.ext.Stop()
}

func (w *sstvExtensionWrapper) GetName() string {
	return w.ext.GetName()
}

// ft8ExtensionWrapper wraps a ft8.AudioExtension to implement main.AudioExtension
type ft8ExtensionWrapper struct {
	ext ft8.AudioExtension
}

func (w *ft8ExtensionWrapper) Start(audioChan <-chan AudioSample, resultChan chan<- []byte) error {
	// Convert main.AudioSample to ft8.AudioSample
	ft8Chan := make(chan ft8.AudioSample, cap(audioChan))
	go func() {
		defer close(ft8Chan)
		for sample := range audioChan {
			ft8Chan <- ft8.AudioSample{
				PCMData:      sample.PCMData,
				RTPTimestamp: sample.RTPTimestamp,
				GPSTimeNs:    sample.GPSTimeNs,
			}
		}
	}()
	return w.ext.Start(ft8Chan, resultChan)
}

func (w *ft8ExtensionWrapper) Stop() error {
	return w.ext.Stop()
}

func (w *ft8ExtensionWrapper) GetName() string {
	return w.ext.GetName()
}

// morseExtensionWrapper wraps a morse.AudioExtension to implement main.AudioExtension
type morseExtensionWrapper struct {
	ext morse.AudioExtension
}

func (w *morseExtensionWrapper) Start(audioChan <-chan AudioSample, resultChan chan<- []byte) error {
	// Convert main.AudioSample to morse.AudioSample
	morseChan := make(chan morse.AudioSample, cap(audioChan))
	go func() {
		defer close(morseChan)
		for sample := range audioChan {
			morseChan <- morse.AudioSample{
				PCMData:      sample.PCMData,
				RTPTimestamp: sample.RTPTimestamp,
				GPSTimeNs:    sample.GPSTimeNs,
			}
		}
	}()
	return w.ext.Start(morseChan, resultChan)
}

func (w *morseExtensionWrapper) Stop() error {
	return w.ext.Stop()
}

func (w *morseExtensionWrapper) GetName() string {
	return w.ext.GetName()
}

// whisperExtensionWrapper wraps a whisper.AudioExtension to implement main.AudioExtension
type whisperExtensionWrapper struct {
	ext whisper.AudioExtension
}

func (w *whisperExtensionWrapper) Start(audioChan <-chan AudioSample, resultChan chan<- []byte) error {
	// Convert main.AudioSample to whisper.AudioSample
	whisperChan := make(chan whisper.AudioSample, cap(audioChan))
	go func() {
		defer close(whisperChan)
		for sample := range audioChan {
			whisperChan <- whisper.AudioSample{
				PCMData:      sample.PCMData,
				RTPTimestamp: sample.RTPTimestamp,
				GPSTimeNs:    sample.GPSTimeNs,
			}
		}
	}()
	return w.ext.Start(whisperChan, resultChan)
}

func (w *whisperExtensionWrapper) Stop() error {
	return w.ext.Stop()
}

func (w *whisperExtensionWrapper) GetName() string {
	return w.ext.GetName()
}

func (w *whisperExtensionWrapper) HandleControlMessage(message []byte, resultChan chan<- []byte) {
	// Forward control message to the whisper extension
	if whisperExt, ok := w.ext.(*whisper.WhisperExtension); ok {
		whisperExt.HandleControlMessage(message, resultChan)
	}
}

// soundmodemExtensionWrapper wraps a soundmodem.AudioExtension to implement main.AudioExtension
type soundmodemExtensionWrapper struct {
	ext soundmodem.AudioExtension
}

func (w *soundmodemExtensionWrapper) Start(audioChan <-chan AudioSample, resultChan chan<- []byte) error {
	// Convert main.AudioSample to soundmodem.AudioSample
	smChan := make(chan soundmodem.AudioSample, cap(audioChan))
	go func() {
		defer close(smChan)
		for sample := range audioChan {
			smChan <- soundmodem.AudioSample{
				PCMData:      sample.PCMData,
				RTPTimestamp: sample.RTPTimestamp,
				GPSTimeNs:    sample.GPSTimeNs,
			}
		}
	}()
	return w.ext.Start(smChan, resultChan)
}

func (w *soundmodemExtensionWrapper) Stop() error {
	return w.ext.Stop()
}

func (w *soundmodemExtensionWrapper) GetName() string {
	return w.ext.GetName()
}

// SetOutputMode switches the output format on the fly without restarting QtSoundModem.
// Returns an error if mode is invalid or the inner extension does not support it.
func (w *soundmodemExtensionWrapper) SetOutputMode(mode soundmodem.OutputMode) error {
	if sm, ok := w.ext.(*soundmodem.SoundModemExtension); ok {
		return sm.SetOutputMode(mode)
	}
	return fmt.Errorf("inner extension does not support SetOutputMode")
}

// CrashChan implements CrashReporter — delegates to the inner SoundModemExtension.
func (w *soundmodemExtensionWrapper) CrashChan() <-chan error {
	if cr, ok := w.ext.(interface{ CrashChan() <-chan error }); ok {
		return cr.CrashChan()
	}
	return nil
}

// freedvExtensionWrapper wraps a freedv.AudioExtension to implement main.AudioExtension
type freedvExtensionWrapper struct {
	ext freedv.AudioExtension
}

func (w *freedvExtensionWrapper) Start(audioChan <-chan AudioSample, resultChan chan<- []byte) error {
	// Convert main.AudioSample to freedv.AudioSample
	freedvChan := make(chan freedv.AudioSample, cap(audioChan))
	go func() {
		defer close(freedvChan)
		for sample := range audioChan {
			freedvChan <- freedv.AudioSample{
				PCMData:      sample.PCMData,
				RTPTimestamp: sample.RTPTimestamp,
				GPSTimeNs:    sample.GPSTimeNs,
			}
		}
	}()
	return w.ext.Start(freedvChan, resultChan)
}

func (w *freedvExtensionWrapper) Stop() error {
	return w.ext.Stop()
}

func (w *freedvExtensionWrapper) GetName() string {
	return w.ext.GetName()
}

// CrashChan implements CrashReporter — delegates to the inner FreeDVExtension.
func (w *freedvExtensionWrapper) CrashChan() <-chan error {
	if cr, ok := w.ext.(interface{ CrashChan() <-chan error }); ok {
		return cr.CrashChan()
	}
	return nil
}

// drmExtensionWrapper wraps a drm.AudioExtension to implement main.AudioExtension
type drmExtensionWrapper struct {
	ext drm.AudioExtension
}

func (w *drmExtensionWrapper) Start(audioChan <-chan AudioSample, resultChan chan<- []byte) error {
	// Convert main.AudioSample to drm.AudioSample
	drmChan := make(chan drm.AudioSample, cap(audioChan))
	go func() {
		defer close(drmChan)
		for sample := range audioChan {
			drmChan <- drm.AudioSample{
				PCMData:      sample.PCMData,
				RTPTimestamp: sample.RTPTimestamp,
				GPSTimeNs:    sample.GPSTimeNs,
			}
		}
	}()
	return w.ext.Start(drmChan, resultChan)
}

func (w *drmExtensionWrapper) Stop() error {
	return w.ext.Stop()
}

func (w *drmExtensionWrapper) GetName() string {
	return w.ext.GetName()
}

// CrashChan implements CrashReporter — delegates to the inner DRMExtension.
func (w *drmExtensionWrapper) CrashChan() <-chan error {
	if cr, ok := w.ext.(interface{ CrashChan() <-chan error }); ok {
		return cr.CrashChan()
	}
	return nil
}

// hdradioExtensionWrapper wraps an hdradio.AudioExtension to implement
// main.AudioExtension. Beyond the conversion it forwards the optional
// interfaces the manager asks the wrapper for -- CrashReporter,
// AudioExtensionRetuner and SetProgram -- since the manager only ever sees
// this type, and a method not forwarded here is silently never called.
type hdradioExtensionWrapper struct {
	ext hdradio.AudioExtension
}

func (w *hdradioExtensionWrapper) Start(audioChan <-chan AudioSample, resultChan chan<- []byte) error {
	inner := make(chan hdradio.AudioSample, cap(audioChan))
	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[HD Radio] panic in sample conversion recovered: %v", r)
			}
		}()
		defer close(inner)
		for sample := range audioChan {
			inner <- hdradio.AudioSample{
				PCMData:      sample.PCMData,
				RTPTimestamp: sample.RTPTimestamp,
				GPSTimeNs:    sample.GPSTimeNs,
			}
		}
	}()
	return w.ext.Start(inner, resultChan)
}

func (w *hdradioExtensionWrapper) Stop() error {
	return w.ext.Stop()
}

func (w *hdradioExtensionWrapper) GetName() string {
	return w.ext.GetName()
}

// CrashChan implements CrashReporter.
func (w *hdradioExtensionWrapper) CrashChan() <-chan error {
	if cr, ok := w.ext.(interface{ CrashChan() <-chan error }); ok {
		return cr.CrashChan()
	}
	return nil
}

// Retune implements AudioExtensionRetuner.
func (w *hdradioExtensionWrapper) Retune(frequencyHz uint64) {
	if r, ok := w.ext.(interface{ Retune(uint64) }); ok {
		r.Retune(frequencyHz)
	}
}

// SetProgram switches program without restarting the decoder.
func (w *hdradioExtensionWrapper) SetProgram(program int) error {
	if p, ok := w.ext.(interface{ SetProgram(int) error }); ok {
		return p.SetProgram(program)
	}
	return fmt.Errorf("hdradio extension has an unexpected type %T", w.ext)
}

// clockExtensionWrapper wraps a clock.AudioExtension to implement main.AudioExtension
type clockExtensionWrapper struct {
	ext clock.AudioExtension
}

func (w *clockExtensionWrapper) Start(audioChan <-chan AudioSample, resultChan chan<- []byte) error {
	// Convert main.AudioSample to clock.AudioSample
	clockChan := make(chan clock.AudioSample, cap(audioChan))
	go func() {
		defer close(clockChan)
		for sample := range audioChan {
			clockChan <- clock.AudioSample{
				PCMData:      sample.PCMData,
				RTPTimestamp: sample.RTPTimestamp,
				GPSTimeNs:    sample.GPSTimeNs,
			}
		}
	}()
	return w.ext.Start(clockChan, resultChan)
}

func (w *clockExtensionWrapper) Stop() error {
	return w.ext.Stop()
}

func (w *clockExtensionWrapper) GetName() string {
	return w.ext.GetName()
}

// CrashChan implements CrashReporter — delegates to the inner ClockExtension.
// The manager type-asserts on this wrapper rather than on the extension inside
// it, so without this a dead ubersdr-clock subprocess would reach the frontend
// as a decoder that simply stopped saying anything.
func (w *clockExtensionWrapper) CrashChan() <-chan error {
	if cr, ok := w.ext.(interface{ CrashChan() <-chan error }); ok {
		return cr.CrashChan()
	}
	return nil
}

// handleTimezones returns a JSON array of all IANA timezone names with their
// current UTC offset (DST-adjusted) for use in the admin timezone picker.
// GET /admin/timezones
// Response: [{"name":"Europe/London","offset_minutes":60,"offset_string":"UTC+01:00"}, ...]
func handleTimezones(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	// Comprehensive list of inhabited IANA timezone names.
	// time/tzdata is imported (blank import) so these all resolve without OS tzdata.
	allZones := []string{
		"UTC",
		"Africa/Abidjan", "Africa/Accra", "Africa/Addis_Ababa", "Africa/Algiers",
		"Africa/Asmara", "Africa/Bamako", "Africa/Bangui", "Africa/Banjul",
		"Africa/Bissau", "Africa/Blantyre", "Africa/Brazzaville", "Africa/Bujumbura",
		"Africa/Cairo", "Africa/Casablanca", "Africa/Ceuta", "Africa/Conakry",
		"Africa/Dakar", "Africa/Dar_es_Salaam", "Africa/Djibouti", "Africa/Douala",
		"Africa/El_Aaiun", "Africa/Freetown", "Africa/Gaborone", "Africa/Harare",
		"Africa/Johannesburg", "Africa/Juba", "Africa/Kampala", "Africa/Khartoum",
		"Africa/Kigali", "Africa/Kinshasa", "Africa/Lagos", "Africa/Libreville",
		"Africa/Lome", "Africa/Luanda", "Africa/Lubumbashi", "Africa/Lusaka",
		"Africa/Malabo", "Africa/Maputo", "Africa/Maseru", "Africa/Mbabane",
		"Africa/Mogadishu", "Africa/Monrovia", "Africa/Nairobi", "Africa/Ndjamena",
		"Africa/Niamey", "Africa/Nouakchott", "Africa/Ouagadougou", "Africa/Porto-Novo",
		"Africa/Sao_Tome", "Africa/Tripoli", "Africa/Tunis", "Africa/Windhoek",
		"America/Adak", "America/Anchorage", "America/Anguilla", "America/Antigua",
		"America/Araguaina", "America/Argentina/Buenos_Aires", "America/Argentina/Catamarca",
		"America/Argentina/Cordoba", "America/Argentina/Jujuy", "America/Argentina/La_Rioja",
		"America/Argentina/Mendoza", "America/Argentina/Rio_Gallegos", "America/Argentina/Salta",
		"America/Argentina/San_Juan", "America/Argentina/San_Luis", "America/Argentina/Tucuman",
		"America/Argentina/Ushuaia", "America/Aruba", "America/Asuncion", "America/Atikokan",
		"America/Bahia", "America/Bahia_Banderas", "America/Barbados", "America/Belem",
		"America/Belize", "America/Blanc-Sablon", "America/Boa_Vista", "America/Bogota",
		"America/Boise", "America/Cambridge_Bay", "America/Campo_Grande", "America/Cancun",
		"America/Caracas", "America/Cayenne", "America/Cayman", "America/Chicago",
		"America/Ciudad_Juarez", "America/Coyhaique",
		"America/Chihuahua", "America/Costa_Rica", "America/Creston", "America/Cuiaba",
		"America/Curacao", "America/Danmarkshavn", "America/Dawson", "America/Dawson_Creek",
		"America/Denver", "America/Detroit", "America/Dominica", "America/Edmonton",
		"America/Eirunepe", "America/El_Salvador", "America/Fort_Nelson", "America/Fortaleza",
		"America/Glace_Bay",
		"America/Godthab", "America/Goose_Bay", "America/Grand_Turk", "America/Grenada",
		"America/Guadeloupe", "America/Guatemala", "America/Guayaquil", "America/Guyana",
		"America/Halifax", "America/Havana", "America/Hermosillo", "America/Indiana/Indianapolis",
		"America/Indiana/Knox", "America/Indiana/Marengo", "America/Indiana/Petersburg",
		"America/Indiana/Tell_City", "America/Indiana/Vevay", "America/Indiana/Vincennes",
		"America/Indiana/Winamac", "America/Inuvik", "America/Iqaluit", "America/Jamaica",
		"America/Juneau", "America/Kentucky/Louisville", "America/Kentucky/Monticello",
		"America/Kralendijk", "America/La_Paz", "America/Lima", "America/Los_Angeles",
		"America/Lower_Princes", "America/Maceio", "America/Managua", "America/Manaus",
		"America/Marigot", "America/Martinique", "America/Matamoros", "America/Mazatlan",
		"America/Menominee", "America/Merida", "America/Metlakatla", "America/Mexico_City",
		"America/Miquelon", "America/Moncton", "America/Monterrey", "America/Montevideo",
		"America/Montserrat", "America/Nassau", "America/New_York", "America/Nipigon",
		"America/Nome", "America/Noronha", "America/North_Dakota/Beulah",
		"America/North_Dakota/Center", "America/North_Dakota/New_Salem",
		"America/Nuuk", "America/Ojinaga", "America/Panama", "America/Pangnirtung",
		"America/Paramaribo", "America/Phoenix", "America/Port-au-Prince",
		"America/Port_of_Spain", "America/Porto_Velho", "America/Puerto_Rico",
		"America/Punta_Arenas", "America/Rainy_River", "America/Rankin_Inlet",
		"America/Recife", "America/Regina", "America/Resolute", "America/Rio_Branco",
		"America/Santarem", "America/Santiago", "America/Santo_Domingo",
		"America/Sao_Paulo", "America/Scoresbysund", "America/Sitka",
		"America/St_Barthelemy", "America/St_Johns", "America/St_Kitts",
		"America/St_Lucia", "America/St_Thomas", "America/St_Vincent",
		"America/Swift_Current", "America/Tegucigalpa", "America/Thule",
		"America/Thunder_Bay", "America/Tijuana", "America/Toronto",
		"America/Tortola", "America/Vancouver", "America/Whitehorse",
		"America/Winnipeg", "America/Yakutat", "America/Yellowknife",
		"Antarctica/Casey", "Antarctica/Davis", "Antarctica/DumontDUrville",
		"Antarctica/Macquarie", "Antarctica/Mawson", "Antarctica/McMurdo",
		"Antarctica/Palmer", "Antarctica/Rothera", "Antarctica/Syowa",
		"Antarctica/Troll", "Antarctica/Vostok",
		"Arctic/Longyearbyen",
		"Asia/Aden", "Asia/Almaty", "Asia/Amman", "Asia/Anadyr", "Asia/Aqtau",
		"Asia/Aqtobe", "Asia/Ashgabat", "Asia/Atyrau", "Asia/Baghdad",
		"Asia/Bahrain", "Asia/Baku", "Asia/Bangkok", "Asia/Barnaul",
		"Asia/Beirut", "Asia/Bishkek", "Asia/Brunei", "Asia/Chita",
		"Asia/Choibalsan", "Asia/Colombo", "Asia/Damascus", "Asia/Dhaka",
		"Asia/Dili", "Asia/Dubai", "Asia/Dushanbe", "Asia/Famagusta",
		"Asia/Gaza", "Asia/Hebron", "Asia/Ho_Chi_Minh", "Asia/Hong_Kong",
		"Asia/Hovd", "Asia/Irkutsk", "Asia/Jakarta", "Asia/Jayapura",
		"Asia/Jerusalem", "Asia/Kabul", "Asia/Kamchatka", "Asia/Karachi",
		"Asia/Kathmandu", "Asia/Khandyga", "Asia/Kolkata", "Asia/Krasnoyarsk",
		"Asia/Kuala_Lumpur", "Asia/Kuching", "Asia/Kuwait", "Asia/Macau",
		"Asia/Magadan", "Asia/Makassar", "Asia/Manila", "Asia/Muscat",
		"Asia/Nicosia", "Asia/Novokuznetsk", "Asia/Novosibirsk", "Asia/Omsk",
		"Asia/Oral", "Asia/Phnom_Penh", "Asia/Pontianak", "Asia/Pyongyang",
		"Asia/Qatar", "Asia/Qostanay", "Asia/Qyzylorda", "Asia/Riyadh",
		"Asia/Sakhalin", "Asia/Samarkand", "Asia/Seoul", "Asia/Shanghai",
		"Asia/Singapore", "Asia/Srednekolymsk", "Asia/Taipei", "Asia/Tashkent",
		"Asia/Tbilisi", "Asia/Tehran", "Asia/Thimphu", "Asia/Tokyo",
		"Asia/Tomsk", "Asia/Ulaanbaatar", "Asia/Urumqi", "Asia/Ust-Nera",
		"Asia/Vientiane", "Asia/Vladivostok", "Asia/Yakutsk", "Asia/Yangon",
		"Asia/Yekaterinburg", "Asia/Yerevan",
		"Atlantic/Azores", "Atlantic/Bermuda", "Atlantic/Canary",
		"Atlantic/Cape_Verde", "Atlantic/Faroe", "Atlantic/Madeira",
		"Atlantic/Reykjavik", "Atlantic/South_Georgia", "Atlantic/St_Helena",
		"Atlantic/Stanley",
		"Australia/Adelaide", "Australia/Brisbane", "Australia/Broken_Hill",
		"Australia/Darwin", "Australia/Eucla", "Australia/Hobart",
		"Australia/Lindeman", "Australia/Lord_Howe", "Australia/Melbourne",
		"Australia/Perth", "Australia/Sydney",
		"Europe/Amsterdam", "Europe/Andorra", "Europe/Astrakhan",
		"Europe/Athens", "Europe/Belgrade", "Europe/Berlin", "Europe/Bratislava",
		"Europe/Brussels", "Europe/Bucharest", "Europe/Budapest", "Europe/Busingen",
		"Europe/Chisinau", "Europe/Copenhagen", "Europe/Dublin", "Europe/Gibraltar",
		"Europe/Guernsey", "Europe/Helsinki", "Europe/Isle_of_Man", "Europe/Istanbul",
		"Europe/Jersey", "Europe/Kaliningrad", "Europe/Kiev", "Europe/Kyiv", "Europe/Kirov",
		"Europe/Lisbon", "Europe/Ljubljana", "Europe/London", "Europe/Luxembourg",
		"Europe/Madrid", "Europe/Malta", "Europe/Mariehamn", "Europe/Minsk",
		"Europe/Monaco", "Europe/Moscow", "Europe/Nicosia", "Europe/Oslo",
		"Europe/Paris", "Europe/Podgorica", "Europe/Prague", "Europe/Riga",
		"Europe/Rome", "Europe/Samara", "Europe/San_Marino", "Europe/Sarajevo",
		"Europe/Saratov", "Europe/Simferopol", "Europe/Skopje", "Europe/Sofia",
		"Europe/Stockholm", "Europe/Tallinn", "Europe/Tirane", "Europe/Ulyanovsk",
		"Europe/Uzhgorod", "Europe/Vaduz", "Europe/Vatican", "Europe/Vienna",
		"Europe/Vilnius", "Europe/Volgograd", "Europe/Warsaw", "Europe/Zagreb",
		"Europe/Zaporozhye", "Europe/Zurich",
		"Indian/Antananarivo", "Indian/Chagos", "Indian/Christmas",
		"Indian/Cocos", "Indian/Comoro", "Indian/Kerguelen", "Indian/Mahe",
		"Indian/Maldives", "Indian/Mauritius", "Indian/Mayotte", "Indian/Reunion",
		"Pacific/Apia", "Pacific/Auckland", "Pacific/Bougainville",
		"Pacific/Chatham", "Pacific/Chuuk", "Pacific/Easter", "Pacific/Efate",
		"Pacific/Enderbury", "Pacific/Fakaofo", "Pacific/Fiji", "Pacific/Funafuti",
		"Pacific/Galapagos", "Pacific/Gambier", "Pacific/Guadalcanal",
		"Pacific/Guam", "Pacific/Honolulu", "Pacific/Kanton", "Pacific/Kiritimati", "Pacific/Kosrae",
		"Pacific/Kwajalein", "Pacific/Majuro", "Pacific/Marquesas",
		"Pacific/Midway", "Pacific/Nauru", "Pacific/Niue", "Pacific/Norfolk",
		"Pacific/Noumea", "Pacific/Pago_Pago", "Pacific/Palau", "Pacific/Pitcairn",
		"Pacific/Pohnpei", "Pacific/Port_Moresby", "Pacific/Rarotonga",
		"Pacific/Saipan", "Pacific/Tahiti", "Pacific/Tarawa", "Pacific/Tongatapu",
		"Pacific/Wake", "Pacific/Wallis",
	}

	type tzEntry struct {
		Name          string `json:"name"`
		OffsetMinutes int    `json:"offset_minutes"`
		OffsetString  string `json:"offset_string"`
	}

	now := time.Now()
	entries := make([]tzEntry, 0, len(allZones))
	for _, name := range allZones {
		loc, err := time.LoadLocation(name)
		if err != nil {
			continue // skip any that fail (shouldn't happen with time/tzdata)
		}
		_, offsetSecs := now.In(loc).Zone()
		offsetMins := offsetSecs / 60
		sign := "+"
		absMins := offsetMins
		if absMins < 0 {
			sign = "-"
			absMins = -absMins
		}
		offsetStr := fmt.Sprintf("UTC%s%02d:%02d", sign, absMins/60, absMins%60)
		entries = append(entries, tzEntry{
			Name:          name,
			OffsetMinutes: offsetMins,
			OffsetString:  offsetStr,
		})
	}

	// Sort by offset then name for a logical dropdown order
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].OffsetMinutes != entries[j].OffsetMinutes {
			return entries[i].OffsetMinutes < entries[j].OffsetMinutes
		}
		return entries[i].Name < entries[j].Name
	})

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-cache")
	if err := json.NewEncoder(w).Encode(entries); err != nil {
		log.Printf("handleTimezones: failed to encode response: %v", err)
	}
}
