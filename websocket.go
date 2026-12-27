package main

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"google.golang.org/grpc"
)

// UUID validation regex (RFC 4122 compliant)
var uuidRegex = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

// isValidUUID checks if a string is a valid UUID v4
func isValidUUID(uuid string) bool {
	if uuid == "" {
		return false
	}
	return uuidRegex.MatchString(uuid)
}

// Global stats aggregator
var (
	globalStatsAudio    = &statsAggregator{label: "Audio"}
	globalStatsSpectrum = &statsAggregator{label: "Spectrum"}
	statsLoggerOnce     sync.Once
)

// statsAggregator aggregates stats from multiple connections
type statsAggregator struct {
	label           string
	bytesWritten    int64
	messagesWritten int64
	connectionCount int64
	mu              sync.Mutex
	lastLogTime     time.Time
}

func (sa *statsAggregator) addConnection() {
	atomic.AddInt64(&sa.connectionCount, 1)
}

func (sa *statsAggregator) removeConnection() {
	atomic.AddInt64(&sa.connectionCount, -1)
}

func (sa *statsAggregator) addBytes(bytes int64) {
	atomic.AddInt64(&sa.bytesWritten, bytes)
}

func (sa *statsAggregator) addMessage() {
	atomic.AddInt64(&sa.messagesWritten, 1)
}

func (sa *statsAggregator) getAndResetStats() (bytes, messages, connections int64, elapsed time.Duration) {
	sa.mu.Lock()
	defer sa.mu.Unlock()

	now := time.Now()
	if sa.lastLogTime.IsZero() {
		sa.lastLogTime = now
		return 0, 0, 0, 0
	}

	elapsed = now.Sub(sa.lastLogTime)
	bytes = atomic.SwapInt64(&sa.bytesWritten, 0)
	messages = atomic.SwapInt64(&sa.messagesWritten, 0)
	connections = atomic.LoadInt64(&sa.connectionCount)
	sa.lastLogTime = now

	return bytes, messages, connections, elapsed
}

// startStatsLogger starts a goroutine that logs aggregated stats every 5 seconds
func startStatsLogger() {
	statsLoggerOnce.Do(func() {
		go func() {
			ticker := time.NewTicker(5 * time.Second)
			defer ticker.Stop()

			for range ticker.C {
				// Get Audio stats
				audioBytes, _, audioConns, audioElapsed := globalStatsAudio.getAndResetStats()
				audioKbps := float64(0)
				if audioElapsed > 0 {
					audioKbps = float64(audioBytes) / 1024 / audioElapsed.Seconds()
				}

				// Get Spectrum stats
				spectrumBytes, _, spectrumConns, spectrumElapsed := globalStatsSpectrum.getAndResetStats()
				spectrumKbps := float64(0)
				if spectrumElapsed > 0 {
					spectrumKbps = float64(spectrumBytes) / 1024 / spectrumElapsed.Seconds()
				}

				// Log combined stats if there's any activity (only if StatsMode is enabled)
				if StatsMode {
					totalConns := audioConns + spectrumConns
					totalKbps := audioKbps + spectrumKbps
					if totalConns > 0 || totalKbps > 0 {
						log.Printf("WebSocket stats - Audio: %.1f KB/s (%d conns), Spectrum: %.1f KB/s (%d conns), Total: %.1f KB/s (%d conns)",
							audioKbps, audioConns, spectrumKbps, spectrumConns, totalKbps, totalConns)
					}
				}
			}
		}()
	})
}

var upgrader = websocket.Upgrader{
	ReadBufferSize:  8192,  // Increased from 1024 for large messages
	WriteBufferSize: 65536, // Increased from 1024 for large messages (64KB for load_dxcfg)
	// Disable Gorilla's compression - we'll do it manually
	EnableCompression: false,
	CheckOrigin: func(r *http.Request) bool {
		// Allow all origins for now (configure CORS properly in production)
		return true
	},
}

// sessionHolder holds a session reference that can be updated atomically
type sessionHolder struct {
	mu      sync.RWMutex
	session *Session
}

func (sh *sessionHolder) getSession() *Session {
	sh.mu.RLock()
	defer sh.mu.RUnlock()
	return sh.session
}

func (sh *sessionHolder) setSession(s *Session) {
	sh.mu.Lock()
	defer sh.mu.Unlock()
	sh.session = s
}

// wsConn wraps a WebSocket connection with a write mutex to prevent concurrent writes
type wsConn struct {
	conn              *websocket.Conn
	writeMu           sync.Mutex
	aggregator        *statsAggregator
	spectrumWriteChan chan []byte   // Buffered channel for non-blocking spectrum writes
	writerDone        chan struct{} // Signal when writer goroutine exits
	writerStarted     bool          // Track if writer goroutine is running
}

// startSpectrumWriter starts a dedicated writer goroutine for spectrum binary packets
// This enables non-blocking writes and prevents slow clients from blocking spectrum distribution
func (wc *wsConn) startSpectrumWriter() {
	if wc.writerStarted {
		return // Already started
	}
	wc.writerStarted = true
	wc.spectrumWriteChan = make(chan []byte, 30) // Buffer 30 frames (3 seconds at 10 Hz)
	wc.writerDone = make(chan struct{})

	go func() {
		defer close(wc.writerDone)

		for packet := range wc.spectrumWriteChan {
			// This goroutine owns the WebSocket write for spectrum packets
			wc.writeMu.Lock()
			wc.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			err := wc.conn.WriteMessage(websocket.BinaryMessage, packet)
			wc.writeMu.Unlock()

			if err != nil {
				// Connection error - exit writer goroutine
				// The connection will be closed by the main handler
				return
			}

			// Track bytes for statistics
			if wc.aggregator != nil {
				wc.aggregator.addBytes(int64(len(packet)))
				wc.aggregator.addMessage()
			}
		}
	}()
}

// writeSpectrumBinary sends a spectrum binary packet via the buffered channel
// Returns true if packet was queued, false if dropped (channel full)
func (wc *wsConn) writeSpectrumBinary(packet []byte) bool {
	if wc.spectrumWriteChan == nil {
		return false // Writer not started
	}

	// Non-blocking send
	select {
	case wc.spectrumWriteChan <- packet:
		return true // Packet queued successfully
	default:
		return false // Channel full - packet dropped
	}
}

// closeSpectrumWriter closes the spectrum write channel and waits for writer to exit
func (wc *wsConn) closeSpectrumWriter() {
	if wc.spectrumWriteChan != nil {
		close(wc.spectrumWriteChan)
		<-wc.writerDone // Wait for writer goroutine to exit
	}
}

func (wc *wsConn) writeJSON(v interface{}) error {
	wc.writeMu.Lock()
	defer wc.writeMu.Unlock()

	// Marshal to JSON
	jsonData, err := json.Marshal(v)
	if err != nil {
		return err
	}

	// Track bytes for aggregated statistics
	if wc.aggregator != nil {
		wc.aggregator.addBytes(int64(len(jsonData)))
		wc.aggregator.addMessage()
	}

	// Write as text message (uncompressed)
	wc.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return wc.conn.WriteMessage(websocket.TextMessage, jsonData)
}

func (wc *wsConn) writeJSONCompressed(v interface{}) error {
	wc.writeMu.Lock()
	defer wc.writeMu.Unlock()

	// Marshal to JSON first
	jsonData, err := json.Marshal(v)
	if err != nil {
		return err
	}

	// Compress with gzip
	var compressedBuf bytes.Buffer
	gzipWriter := gzip.NewWriter(&compressedBuf)
	if _, err := gzipWriter.Write(jsonData); err != nil {
		return err
	}
	if err := gzipWriter.Close(); err != nil {
		return err
	}
	compressedData := compressedBuf.Bytes()

	// Track compressed bytes for aggregated statistics
	if wc.aggregator != nil {
		wc.aggregator.addBytes(int64(len(compressedData)))
		wc.aggregator.addMessage()
	}

	// Write compressed message as binary
	wc.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return wc.conn.WriteMessage(websocket.BinaryMessage, compressedData)
}

func (wc *wsConn) setWriteDeadline(t time.Time) error {
	wc.writeMu.Lock()
	defer wc.writeMu.Unlock()
	return wc.conn.SetWriteDeadline(t)
}

func (wc *wsConn) readJSON(v interface{}) error {
	return wc.conn.ReadJSON(v)
}

func (wc *wsConn) close() error {
	return wc.conn.Close()
}

// WebSocketHandler handles WebSocket connections
type WebSocketHandler struct {
	sessions           *SessionManager
	audioReceiver      *AudioReceiver
	config             *Config
	ipBanManager       *IPBanManager
	rateLimiterManager *RateLimiterManager
	connRateLimiter    *IPConnectionRateLimiter
	prometheusMetrics  *PrometheusMetrics
	dspConn            *grpc.ClientConn // shared gRPC connection to ubersdr-dsp (nil if DSP disabled)
}

// NewWebSocketHandler creates a new WebSocket handler
func NewWebSocketHandler(sessions *SessionManager, audioReceiver *AudioReceiver, config *Config, ipBanManager *IPBanManager, rateLimiterManager *RateLimiterManager, connRateLimiter *IPConnectionRateLimiter, prometheusMetrics *PrometheusMetrics) *WebSocketHandler {
	return &WebSocketHandler{
		sessions:           sessions,
		audioReceiver:      audioReceiver,
		config:             config,
		ipBanManager:       ipBanManager,
		rateLimiterManager: rateLimiterManager,
		connRateLimiter:    connRateLimiter,
		prometheusMetrics:  prometheusMetrics,
	}
}

// ClientMessage represents a message from the client
type ClientMessage struct {
	Type          string   `json:"type"`
	Frequency     uint64   `json:"frequency,omitempty"`
	Mode          string   `json:"mode,omitempty"`
	BandwidthLow  *int     `json:"bandwidthLow,omitempty"`  // Pointer to distinguish between 0 and not-sent
	BandwidthHigh *int     `json:"bandwidthHigh,omitempty"` // Pointer to distinguish between 0 and not-sent
	SquelchOpen   *float32 `json:"squelchOpen,omitempty"`   // Squelch open threshold in dB SNR (nil = no change, -999 = always open)
	SquelchClose  *float32 `json:"squelchClose,omitempty"`  // Squelch close threshold in dB SNR (nil = no change)
	// AGC fields (type: "set_agc") — all optional; nil = keep current value
	AgcEnable       *bool    `json:"agcEnable,omitempty"`       // true = enable AGC, false = disable
	AgcHangTime     *float32 `json:"agcHangTime,omitempty"`     // AGC hang time in seconds (0.0–10.0)
	AgcRecoveryRate *float32 `json:"agcRecoveryRate,omitempty"` // AGC recovery rate in dB/s (1.0–200.0)
	AgcThreshold    *float32 `json:"agcThreshold,omitempty"`    // AGC threshold in dB relative to headroom (-60.0–0.0)
	// DSP insert fields (type: "set_dsp", "set_dsp_params", "get_dsp_filters")
	Enabled *bool                  `json:"enabled,omitempty"` // set_dsp: true=enable, false=disable
	Filter  string                 `json:"filter,omitempty"`  // set_dsp: filter name ("nr2","rn2","nr4","dfnr","bnr")
	Params  map[string]interface{} `json:"params,omitempty"`  // set_dsp / set_dsp_params: filter parameters
	// Audio gate fields (type: "set_audio_gate") — all optional; nil = keep current value.
	// Valid range: -999 (disabled/sentinel) to +999.
	MinSNR   *float32 `json:"min_snr,omitempty"`   // minimum SNR (basebandPower − noise, in the session's protocol version); -999 = disabled
	MinPower *float32 `json:"min_power,omitempty"` // minimum baseband power in dBFS (e.g. -80.0); -999 = disabled

	// MinMargin retargets the reduced-depth IQ mode while connected, in dB.
	// 0 returns the stream to lossless. See pcm_lossy.go.
	MinMargin *float64 `json:"min_margin,omitempty"`
	// PacketMs changes how much audio each binary message carries while
	// connected (type: "set_packet_ms"), in milliseconds. See audio_packet_ms.go.
	PacketMs *int `json:"packet_ms,omitempty"`
	// Mute field (type: "set_mute") — true = mute audio, false = unmute.
	Muted *bool `json:"muted,omitempty"`
}

// dspValidFilters is the set of known filter names.
var dspValidFilters = map[string]bool{
	"nr2": true, "rn2": true, "nr4": true, "dfnr": true, "bnr": true,
}

// dspInitOnlyParams are parameters that can only be set at session creation
// (not via ParamUpdate mid-stream).
var dspInitOnlyParams = map[string]bool{
	"model":       true, // dfnr: path to ONNX model
	"bnr-address": true, // bnr: NIM gRPC server address
}

// dspValidParams maps each filter to its valid runtime-safe parameter names.
// Parameters not listed here are rejected before being sent to the container.
var dspValidParams = map[string]map[string]bool{
	"nr2": {
		"gain-method": true,
		"npe-method":  true,
		"gain-max":    true,
		"gain-smooth": true,
		"qspp":        true,
		"ae":          true,
	},
	"rn2": {}, // no tunable parameters
	"nr4": {
		"reduction":    true,
		"smoothing":    true,
		"whitening":    true,
		"adaptive":     true,
		"noise-method": true,
	},
	"dfnr": {
		"atten-limit": true,
		"pf-beta":     true,
		// "model" is init-only — excluded from runtime updates
	},
	"bnr": {
		"intensity": true,
		// "bnr-address" is init-only — excluded from runtime updates
	},
}

// ServerMessage represents a message to the client
type ServerMessage struct {
	Type        string                 `json:"type"`
	Data        string                 `json:"data,omitempty"`
	SampleRate  int                    `json:"sampleRate,omitempty"`
	Channels    int                    `json:"channels,omitempty"`
	Frequency   uint64                 `json:"frequency,omitempty"`
	Mode        string                 `json:"mode,omitempty"`
	Timestamp   int64                  `json:"timestamp,omitempty"`   // RTP timestamp (uint32 sample count) for drift-free tracking
	WallclockMs int64                  `json:"wallclockMs,omitempty"` // NTP-synced wall-clock time in milliseconds for multi-server alignment
	SessionID   string                 `json:"sessionId,omitempty"`
	Error       string                 `json:"error,omitempty"`
	Status      int                    `json:"status,omitempty"` // HTTP-style status code (e.g., 429 for rate limit)
	Info        interface{}            `json:"info,omitempty"`
	AudioFormat string                 `json:"audioFormat,omitempty"` // "pcm" or "opus"
	AGC         map[string]interface{} `json:"agc,omitempty"`         // Current AGC parameter values
	ClockID     string                 `json:"clockId,omitempty"`     // host clock the audio timestamps are on; see hostClockID
	// ServerTimeNs is this host's clock (Unix ns) when a ping was answered --
	// the clock the audio capture times are on. A client that timed the ping
	// has one round trip's worth of offset from it, which is what turns a
	// packet's capture time into an age. Pong only.
	ServerTimeNs int64 `json:"serverTimeNs,omitempty"`
}

// HandleWebSocket handles WebSocket connections
func (wsh *WebSocketHandler) HandleWebSocket(w http.ResponseWriter, r *http.Request) {
	// Use centralized IP detection function (same as /connection endpoint)
	clientIP := getClientIP(r)

	// Also get raw source IP for logging
	sourceIP := r.RemoteAddr
	if host, _, err := net.SplitHostPort(sourceIP); err == nil {
		sourceIP = host
	}

	log.Printf("Audio WebSocket: sourceIP=%s, clientIP=%s (via getClientIP)", sourceIP, clientIP)

	// Check if IP is banned
	if wsh.ipBanManager.IsBanned(clientIP) {
		log.Printf("Rejected WebSocket connection from banned IP: %s (client IP: %s)", sourceIP, clientIP)
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return
	}

	// Get password from query string (optional)
	query := r.URL.Query()
	password := wsh.config.Server.VettedBypassPassword(clientIP, query.Get("password"))

	// Get protocol version from query string (optional, default v1)
	//
	// 1: no signal-quality fields in the audio header.
	// 2: adds baseband power and the noise density N0 (dBFS/Hz).
	// 3: same layout as 2, but the noise field is the noise power in the
	//    demodulator passband (dBFS), so `baseband - noise` is a real SNR.
	//    See channelNoisePower in radiod_status.go.
	// 4: predictive lossless codec in place of the zstd wrapper, with a
	//    variable-length header. See pcm_predictive.go and pcm_v4_header.go.
	//    Applies to the pcm formats only; Opus frames are unchanged.
	version := 1
	if v := query.Get("version"); v != "" {
		var parsedVer int
		if _, err := fmt.Sscanf(v, "%d", &parsedVer); err == nil {
			// A version this build does not implement is refused rather than
			// quietly served as version 1. The old behaviour meant a client
			// asking for something newer got the 29-byte v1 header with no
			// signal quality and no way to tell that had happened; an explicit
			// refusal lets it retry with a version it knows.
			if parsedVer < 1 || parsedVer > pcmMaxProtocolVersion {
				log.Printf("Rejected WebSocket connection: unsupported version %d from %s (client IP: %s)", parsedVer, sourceIP, clientIP)
				http.Error(w, fmt.Sprintf("Unsupported protocol version %d. This server supports 1-%d.", parsedVer, pcmMaxProtocolVersion), http.StatusBadRequest)
				return
			}
			version = parsedVer
		}
	}

	// Reduced-depth IQ mode, requested as a margin in dB rather than a bit
	// depth: `min_margin` is how far under the band's own noise floor the
	// quantisation floor must stay. Absent -- which is every client that has not
	// been changed to ask -- means the lossless path, unchanged.
	//
	// A margin is the request rather than a depth because a depth means
	// something different on every band: measured, ten bits left 50 dB of
	// headroom on a dead 6 m band and 9 dB on medium wave. See pcm_lossy.go.
	var lossyMargin float64
	if v := query.Get("min_margin"); v != "" {
		var parsed float64
		if _, err := fmt.Sscanf(v, "%g", &parsed); err == nil {
			// Out-of-range is clamped rather than refused. Unlike the protocol
			// version, a margin the server will not honour exactly still leaves
			// a working stream, so there is nothing to be gained by dropping the
			// connection over it.
			lossyMargin, _ = LossyMarginFromQuery(parsed, true)
		}
	}
	// Held in a cell so `set_min_margin` can move it without a reconnect.
	lossyMarginCell := NewLossyMarginCell(lossyMargin)

	// How much audio each binary message carries: 20 ms unless the client asks
	// for longer, in a cell so `set_packet_ms` can change it without a
	// reconnect. Only protocol version 4 acts on it. See audio_packet_ms.go.
	packetMsCell := NewPacketMsCell(parsePacketMs(query.Get("packet_ms")))
	if pm := packetMsCell.Get(); pm != minPacketMs && version >= 4 {
		log.Printf("Session requested %d ms audio packets (client IP: %s)", pm, clientIP)
	}
	if lossyMargin > 0 {
		log.Printf("Session requested reduced-depth IQ at %.0f dB margin (client IP: %s)", lossyMargin, clientIP)
	}

	// Get format from query string (optional): "pcm-zstd" (default) or "opus"
	format := query.Get("format")
	if format == "" {
		format = "pcm-zstd" // Default to PCM with zstd compression
	}

	// Validate format
	validFormats := map[string]bool{
		"opus":     true, // Binary Opus codec (lossy, bandwidth-efficient)
		"pcm-zstd": true, // Binary PCM with zstd compression (lossless, compressed)
	}
	if !validFormats[format] {
		log.Printf("Rejected WebSocket connection: invalid format '%s' from %s (client IP: %s)", format, sourceIP, clientIP)
		http.Error(w, fmt.Sprintf("Invalid format '%s'. Valid formats: opus, pcm-zstd", format), http.StatusBadRequest)
		return
	}

	// Which of the listener's simultaneous audio channels this socket is: 0
	// (absent) is the ordinary one, 1..N-1 a secondary.  See
	// session_secondary_audio.go.  The index and mode limits are checked once
	// the socket is up, so the client gets a readable error rather than a
	// failed upgrade.
	vfo, vfoErr := parseAudioVFOParam(query.Get("vfo"))
	if vfoErr != nil {
		http.Error(w, vfoErr.Error(), http.StatusBadRequest)
		return
	}

	// Check connection rate limit (unless IP is bypassed via IP list or password)
	if !wsh.config.Server.IsIPTimeoutBypassed(clientIP, password) && !wsh.connRateLimiter.AllowConnection(clientIP) {
		log.Printf("Connection rate limit exceeded for IP: %s (client IP: %s)", sourceIP, clientIP)
		http.Error(w, "Too Many Requests - Connection rate limit exceeded", http.StatusTooManyRequests)
		return
	}

	// Upgrade HTTP connection to WebSocket
	rawConn, err := upgrader.Upgrade(w, r, upgradeResponseHeader(w))
	if err != nil {
		log.Printf("Failed to upgrade connection: %v", err)
		return
	}

	// Wrap connection with write mutex and aggregator
	conn := &wsConn{conn: rawConn, aggregator: globalStatsAudio}
	globalStatsAudio.addConnection()

	// Record WebSocket connection in Prometheus
	if wsh.prometheusMetrics != nil {
		wsh.prometheusMetrics.RecordWSConnection("audio")
	}

	defer func() {
		globalStatsAudio.removeConnection()

		// Record WebSocket disconnection in Prometheus
		if wsh.prometheusMetrics != nil {
			wsh.prometheusMetrics.RecordWSDisconnect("audio")
		}

		conn.close()
	}()

	// Start stats logger if not already running
	startStatsLogger()

	// Get initial parameters from query string (query already extracted above for password)
	frequency := uint64(14074000) // Default to 20m FT8
	if freq := query.Get("frequency"); freq != "" {
		var f uint64
		if _, err := fmt.Sscanf(freq, "%d", &f); err == nil {
			// Validate against what this receiver actually covers (see receiver_span.go)
			minFreq := wsh.config.Receiver.MinFreq()
			maxFreq := wsh.config.Receiver.MaxFreq()
			if f < minFreq || f > maxFreq {
				log.Printf("Rejected WebSocket connection: frequency %d Hz out of range (%d Hz - %d Hz)", f, minFreq, maxFreq)
				wsh.sendError(conn, fmt.Sprintf("Frequency %d Hz is out of valid range (%.0f kHz - %.3f MHz)",
					f, float64(minFreq)/1e3, float64(maxFreq)/1e6))
				return
			}
			frequency = f
		}
	}

	mode := "usb" // Default mode
	if m := query.Get("mode"); m != "" {
		// Validate mode against whitelist
		validModes := map[string]bool{
			"usb": true, "lsb": true, "am": true, "sam": true,
			"fm": true, "nfm": true, "cwu": true, "cwl": true, "iq": true,
		}
		// Wide IQ modes only allowed for bypassed IPs
		wideIQModes := map[string]bool{
			"iq48": true, "iq96": true, "iq192": true, "iq384": true,
		}

		if !validModes[m] && !wideIQModes[m] {
			log.Printf("Rejected WebSocket connection: invalid mode '%s' from %s (client IP: %s)", m, sourceIP, clientIP)
			wsh.sendError(conn, fmt.Sprintf("Invalid mode '%s'. Valid modes: usb, lsb, am, sam, fm, nfm, cwu, cwl, iq", m))
			return
		}

		// Check if wide IQ mode requires bypass (via IP list or password)
		// Unless the mode is configured as public
		isPublic := wsh.config.Server.PublicIQModes[m]
		isBypassed := wsh.config.Server.IsIPTimeoutBypassed(clientIP, password)
		isInstanceReporter := wsh.config.InstanceReporting.IsInstanceReporter(clientIP)

		// Allow instance reporter IPs to access IQ48 mode specifically
		if m == "iq48" && isInstanceReporter {
			// Instance reporter can always access IQ48
			log.Printf("Allowed IQ48 mode for instance reporter IP: %s", clientIP)
		} else if wideIQModes[m] && !isPublic && !isBypassed {
			log.Printf("Rejected WebSocket connection: wide IQ mode '%s' requires bypass from %s (client IP: %s)", m, sourceIP, clientIP)
			wsh.sendError(conn, fmt.Sprintf("Mode '%s' is only available for authorized IPs or with valid password", m))
			return
		}

		mode = m
	}

	// Get user session ID from query string (required)
	userSessionID := query.Get("user_session_id")

	// Validate user session ID - must be a valid UUID
	if !isValidUUID(userSessionID) {
		log.Printf("Rejected WebSocket connection: invalid or missing user_session_id from %s (client IP: %s)", sourceIP, clientIP)
		if err := wsh.sendError(conn, "Invalid or missing user_session_id. Please refresh the page."); err != nil {
			log.Printf("Failed to send error message: %v", err)
		}
		return
	}

	// Check if this UUID has been kicked
	if wsh.sessions.IsUUIDKicked(userSessionID) {
		if wsh.sessions.ShouldLogKickedUUID(userSessionID) {
			log.Printf("Rejected WebSocket connection: kicked user_session_id %s from %s (client IP: %s)", userSessionID, sourceIP, clientIP)
		}
		if err := wsh.sendError(conn, "Your session has been terminated. Please refresh the page."); err != nil {
			log.Printf("Failed to send error message: %v", err)
		}
		return
	}

	// Check if User-Agent mapping exists (ensures /connection was called first)
	if wsh.sessions.GetUserAgent(userSessionID) == "" {
		if err := wsh.sendError(conn, "Invalid session. Please refresh the page and try again."); err != nil {
			log.Printf("Failed to send error message: %v", err)
		}
		return
	}

	// Check if IP matches the bound IP (ensures UUID is used from same IP as /connection)
	// Only enforce if configured to do so
	if wsh.config.Server.EnforceSessionIPMatch {
		boundIP := wsh.sessions.GetUUIDIP(userSessionID)
		if boundIP != "" && boundIP != clientIP {
			log.Printf("Rejected Audio WebSocket: IP mismatch for user_session_id %s (bound: %s, actual: %s, source: %s)", userSessionID, boundIP, clientIP, sourceIP)
			if err := wsh.sendError(conn, "Session IP mismatch. Please refresh the page and try again."); err != nil {
				log.Printf("Failed to send error message: %v", err)
			}
			return
		}
		log.Printf("Audio WebSocket: UUID %s IP binding validated (bound: %s, actual: %s) ✓", userSessionID, boundIP, clientIP)
	} else {
		log.Printf("Audio WebSocket: UUID %s IP binding check skipped (enforce_session_ip_match=false)", userSessionID)
	}

	// Get bandwidth parameters from query string (optional)
	// Wide IQ modes should not have bandwidth parameters - they use preset values
	wideIQModes := map[string]bool{
		"iq48": true, "iq96": true, "iq192": true, "iq384": true,
	}

	var bandwidthLow, bandwidthHigh *int
	// Maximum bandwidth limit in Hz (Nyquist of 24 kHz sample rate used by AM/SAM/FM/NFM).
	// The websdr_websocket.go applyParamCommand() applies a tighter per-mode Nyquist clamp
	// on top of this, so raising this to 12000 is safe for all modes.
	const maxBandwidth = 12000 // bypassed IPs/passwords exempt
	isBypassed := wsh.config.Server.IsIPTimeoutBypassed(clientIP, password)

	// Only process bandwidth parameters for non-wide IQ modes
	if !wideIQModes[mode] {
		if bwl := query.Get("bandwidthLow"); bwl != "" {
			var val int
			if _, err := fmt.Sscanf(bwl, "%d", &val); err == nil {
				// Validate bandwidth range: -12000 to +12000 Hz (unless IP is bypassed)
				if !isBypassed && (val < -maxBandwidth || val > maxBandwidth) {
					log.Printf("Rejected WebSocket connection: bandwidthLow %d Hz out of range (±%d Hz) from %s (client IP: %s)", val, maxBandwidth, sourceIP, clientIP)
					wsh.sendError(conn, fmt.Sprintf("Bandwidth low %d Hz is out of valid range (±%d Hz)", val, maxBandwidth))
					return
				}
				bandwidthLow = &val
			}
		}
		if bwh := query.Get("bandwidthHigh"); bwh != "" {
			var val int
			if _, err := fmt.Sscanf(bwh, "%d", &val); err == nil {
				// Validate bandwidth range: -12000 to +12000 Hz (unless IP is bypassed)
				if !isBypassed && (val < -maxBandwidth || val > maxBandwidth) {
					log.Printf("Rejected WebSocket connection: bandwidthHigh %d Hz out of range (±%d Hz) from %s (client IP: %s)", val, maxBandwidth, sourceIP, clientIP)
					wsh.sendError(conn, fmt.Sprintf("Bandwidth high %d Hz is out of valid range (±%d Hz)", val, maxBandwidth))
					return
				}
				bandwidthHigh = &val
			}
		}
	} else {
		// Wide IQ mode - ignore any bandwidth parameters from client
		log.Printf("WIDEIQ_IGNORE_URL_BW: mode=%s", mode)
	}

	// Parse optional audio gate thresholds from query string.
	// Valid range: -999 (disabled) to +999.  Both default to -999 (disabled).
	initialGateMinSNR := float32(-999)
	initialGateMinPower := float32(-999)
	if v := query.Get("min_snr"); v != "" {
		var f float32
		if _, err := fmt.Sscanf(v, "%g", &f); err == nil {
			if f >= -999 && f <= 999 {
				initialGateMinSNR = f
			} else {
				wsh.sendError(conn, fmt.Sprintf("min_snr %.1f is out of valid range (-999 to +999)", f))
				return
			}
		}
	}
	if v := query.Get("min_power"); v != "" {
		var f float32
		if _, err := fmt.Sscanf(v, "%g", &f); err == nil {
			if f >= -999 && f <= 999 {
				initialGateMinPower = f
			} else {
				wsh.sendError(conn, fmt.Sprintf("min_power %.1f is out of valid range (-999 to +999)", f))
				return
			}
		}
	}

	// Parse optional initial mute state from query string ("muted=1" / "true" / etc.).
	// Same effect as sending set_mute immediately after connecting, but without the
	// window where audio streams before the first client message is processed.
	initialMuted := false
	if v := query.Get("muted"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			wsh.sendError(conn, fmt.Sprintf("Invalid muted value '%s' (expected true/false)", v))
			return
		}
		initialMuted = b
	}

	// Validate mode - "spectrum" is reserved for the spectrum manager
	if mode == "spectrum" {
		log.Printf("Rejected WebSocket connection: mode 'spectrum' is reserved")
		wsh.sendError(conn, "Mode 'spectrum' is reserved for the spectrum analyzer. Please use a valid audio mode (usb, lsb, am, fm, etc.)")
		return
	}

	// A secondary VFO is demodulated audio only, in either format.
	if err := secondaryAudioConnectError(vfo, mode); err != nil {
		log.Printf("Rejected VFO %d WebSocket connection: %v (client IP: %s)", vfo, err, clientIP)
		wsh.sendError(conn, err.Error())
		return
	}

	// Create initial session with IP tracking, user session ID, and bypass password
	var session *Session
	if vfo > 0 {
		session, err = wsh.sessions.CreateSecondaryAudioSession(frequency, mode, 3000, sourceIP, clientIP, userSessionID, password, vfo)
	} else {
		session, err = wsh.sessions.CreateSessionWithBandwidthAndPassword(frequency, mode, 3000, sourceIP, clientIP, userSessionID, password)
	}
	if err != nil {
		log.Printf("Failed to create session: %v", err)

		// Record session creation error in Prometheus
		if wsh.prometheusMetrics != nil {
			wsh.prometheusMetrics.RecordSessionCreationError()
		}

		if sendErr := wsh.sendError(conn, err.Error()); sendErr != nil {
			log.Printf("Failed to send error message: %v", sendErr)
		}
		// Give client time to receive the error message before closing
		time.Sleep(100 * time.Millisecond)
		return
	}

	// Password is already stored in session during creation

	// Apply initial audio gate thresholds from query params (both default to -999 = disabled).
	session.AudioGateMinSNR = initialGateMinSNR
	session.AudioGateMinPower = initialGateMinPower
	if initialGateMinSNR > -998 || initialGateMinPower > -998 {
		log.Printf("Audio gate initialised for session %s: min_snr=%.1f min_power=%.1f",
			session.ID, initialGateMinSNR, initialGateMinPower)
	}

	// Apply initial mute state from query param, before streamAudio() starts, so a
	// client that asked to connect muted never receives a single audible packet.
	if initialMuted {
		session.mu.Lock()
		session.Muted = true
		session.mu.Unlock()
		log.Printf("Session %s muted at connect (muted=1)", session.ID)
	}

	// Store WebSocket connection reference in session for kick functionality
	session.WSConn = conn

	// Apply the bandwidth, and with it the AGC overrides for USB/LSB.
	//
	// One command, for the same reason a mode change is one command: the create
	// that just went out loaded a preset, which set both the filter edges and
	// the AGC, and radiod's per-channel command queue holds a single entry and
	// silently drops anything arriving while it is occupied.  This used to be
	// two commands with a 500 ms sleep between them, on a goroutine, to keep
	// them apart.
	//
	// Wide IQ modes (iq48, iq96, iq192, iq384) keep their preset bandwidth, and
	// are never USB or LSB, so they need no command at all here.
	if !wideIQModes[mode] {
		bwl, bwh := defaultBandwidthForMode(mode)
		if bandwidthLow != nil && bandwidthHigh != nil {
			// Both bandwidth parameters provided in URL - use them
			bwl = *bandwidthLow
			bwh = *bandwidthHigh
		} else {
			log.Printf("Applying mode-specific bandwidth defaults for %s: %d to %d Hz", mode, bwl, bwh)
		}

		if err := wsh.sessions.UpdateSessionChannel(session.ID, 0, "", bwl, bwh, true,
			wsh.ssbAGCFor(session, mode)); err != nil {
			log.Printf("Failed to apply bandwidth: %v", err)
			wsh.sendError(conn, "Failed to apply bandwidth: "+err.Error())
			wsh.sessions.DestroySession(session.ID)
			return
		}
	} else {
		// Wide IQ mode - use preset bandwidth values, don't override
		log.Printf("WIDEIQ_SKIP_BANDWIDTH: mode=%s session=%s", mode, session.ID)
	}

	// Subscribe to audio
	wsh.audioReceiver.GetChannelAudio(session)

	// Note: Binary formats don't need initial status message

	// Create a session holder that can be updated atomically
	sessionHolder := &sessionHolder{session: session}

	// Start audio streaming goroutine
	done := make(chan struct{})
	go wsh.streamAudio(conn, sessionHolder, done, format, version, lossyMarginCell, packetMsCell)

	// Handle incoming messages (this will manage session lifecycle)
	wsh.handleMessages(conn, sessionHolder, done, version, lossyMarginCell, packetMsCell)

	// Cleanup
	currentSession := sessionHolder.getSession()
	log.Printf("Audio WebSocket closed: session %s (SSRC 0x%08x), tearing down",
		currentSession.ID, currentSession.SSRC)
	wsh.audioReceiver.ReleaseChannelAudio(currentSession)
	wsh.sessions.DestroySession(currentSession.ID)
}

// defaultBandwidthForMode is the filter a mode gets when nothing more specific
// was asked for.  These match the defaults the frontends apply, so a mode change
// made from the UI and one made straight over the WebSocket land on the same
// passband.
//
// radiod's own preset would otherwise decide, and its presets are wider than
// what a listener wants -- which is audible as a burst of extra noise for as
// long as the preset filter is the one in circuit.
func defaultBandwidthForMode(mode string) (low, high int) {
	switch mode {
	case "usb":
		return 50, 2700
	case "lsb":
		return -2700, -50
	case "am", "sam":
		return -5000, 5000
	case "cwu", "cwl":
		return -200, 200
	case "fm":
		return -8000, 8000
	case "nfm":
		return -5000, 5000
	case "iq":
		// The whole 12 kHz quadrature baseband, which is also exactly what
		// radiod's [iq] preset opens with (samprate = 12k, low = -6k,
		// high = +6k).  This said +/-5000 while the stream was 10 kHz and
		// stayed behind when presets.conf moved: asking for +/-5000 put a
		// filter inside the preset's own passband, so the top and bottom
		// kilohertz of every capture came back empty with nothing in the WAV
		// to say why.  Matching the preset means the mode change moves no
		// filter at all.
		return -6000, 6000
	default:
		return 50, 3000
	}
}

// ssbAGCFor is the AGC to send with a change to `mode`, or nil to leave radiod's
// preset alone.
//
// USB and LSB only.  Their presets carry AGC settings that suit a data channel
// rather than a listener, so the operator's defaults -- or the user's overrides
// on top of them -- are applied every time the preset reloads.  Every other mode
// keeps what its preset says.
func (wsh *WebSocketHandler) ssbAGCFor(session *Session, mode string) *AGCParams {
	if mode != "usb" && mode != "lsb" {
		return nil
	}
	// presets.conf values, used only if LoadConfig somehow left these nil.
	cfgHang := float32(1.1)
	cfgRecov := float32(20.0)
	cfgThresh := float32(-15.0)
	if wsh.config != nil {
		if wsh.config.Server.SSBAgcDefaults.HangTimeS != nil {
			cfgHang = *wsh.config.Server.SSBAgcDefaults.HangTimeS
		}
		if wsh.config.Server.SSBAgcDefaults.RecoveryRateDbS != nil {
			cfgRecov = *wsh.config.Server.SSBAgcDefaults.RecoveryRateDbS
		}
		if wsh.config.Server.SSBAgcDefaults.ThresholdDb != nil {
			cfgThresh = *wsh.config.Server.SSBAgcDefaults.ThresholdDb
		}
	}
	session.mu.RLock()
	defer session.mu.RUnlock()
	return &AGCParams{
		HangTime:     coalesceF32(session.UserAGCHangTime, cfgHang),
		RecoveryRate: coalesceF32(session.UserAGCRecoveryRate, cfgRecov),
		Threshold:    coalesceF32(session.UserAGCThreshold, cfgThresh),
	}
}

// handleMessages processes incoming WebSocket messages
func (wsh *WebSocketHandler) handleMessages(conn *wsConn, sessionHolder *sessionHolder, done chan struct{}, version int, lossyMargin *LossyMarginCell, packetMs *PacketMsCell) {
	defer close(done)

	for {
		var msg ClientMessage
		err := conn.readJSON(&msg)
		if err != nil {
			if websocket.IsUnexpectedCloseError(err, websocket.CloseGoingAway, websocket.CloseAbnormalClosure) {
				log.Printf("WebSocket error: %v", err)
			}
			break
		}

		// Record message received in Prometheus
		if wsh.prometheusMetrics != nil {
			wsh.prometheusMetrics.RecordWSMessageReceived("audio")
		}

		currentSession := sessionHolder.getSession()

		// Update last active time
		wsh.sessions.TouchSession(currentSession.ID)

		// Check rate limit for this UUID (skip ping messages).  Each secondary
		// VFO has its own bucket; the primary keeps the UUID's.
		if msg.Type != "ping" && !wsh.rateLimiterManager.AllowAudioVFO(currentSession.UserSessionID, currentSession.VFO) {
			// Record rate limit error in Prometheus
			if wsh.prometheusMetrics != nil {
				wsh.prometheusMetrics.RecordRateLimitError("audio")
			}

			wsh.sendErrorWithStatus(conn, "Rate limit exceeded. Please slow down.", 429)
			continue // Don't close connection, just reject this command
		}

		// Handle message based on type
		switch msg.Type {
		case "tune":
			// Update the existing channel instead of recreating it
			// This reuses the same SSRC and radiod channel
			// IMPORTANT: Only send parameters that actually changed to avoid triggering preset reload
			newFreq := currentSession.Frequency
			newMode := currentSession.Mode
			newBandwidthLow := currentSession.BandwidthLow
			newBandwidthHigh := currentSession.BandwidthHigh

			if msg.Frequency > 0 {
				// Validate against what this receiver actually covers (see receiver_span.go)
				minFreq := wsh.config.Receiver.MinFreq()
				maxFreq := wsh.config.Receiver.MaxFreq()
				if msg.Frequency < minFreq || msg.Frequency > maxFreq {
					wsh.sendError(conn, fmt.Sprintf("Frequency %d Hz is out of valid range (%.0f kHz - %.3f MHz)",
						msg.Frequency, float64(minFreq)/1e3, float64(maxFreq)/1e6))
					continue // Non-fatal, keep connection open
				}
				newFreq = msg.Frequency
			}
			if msg.Mode != "" {
				// Validate mode - "spectrum" is reserved for the spectrum manager
				if msg.Mode == "spectrum" {
					wsh.sendError(conn, "Mode 'spectrum' is reserved for the spectrum analyzer. Please use a valid audio mode (usb, lsb, am, fm, etc.)")
					continue // Don't close connection, just reject this tune request
				}
				// Validate mode against whitelist
				validModes := map[string]bool{
					"usb": true, "lsb": true, "am": true, "sam": true,
					"fm": true, "nfm": true, "cwu": true, "cwl": true, "iq": true,
				}
				// Wide IQ modes only allowed for bypassed IPs
				wideIQModes := map[string]bool{
					"iq48": true, "iq96": true, "iq192": true, "iq384": true,
				}

				if !validModes[msg.Mode] && !wideIQModes[msg.Mode] {
					wsh.sendError(conn, fmt.Sprintf("Invalid mode '%s'. Valid modes: usb, lsb, am, sam, fm, nfm, cwu, cwl, iq", msg.Mode))
					continue // Don't close connection, just reject this tune request
				}

				// A secondary VFO is never wide IQ, on connect or after.
				if currentSession.IsSecondary && !secondaryModeAllowed(msg.Mode) {
					wsh.sendError(conn, fmt.Sprintf("Mode '%s' is not available on an additional VFO", msg.Mode))
					continue
				}

				// Check if wide IQ mode requires bypass (via IP list or password)
				// Unless the mode is configured as public
				// Note: password is stored in session during creation
				isPublicMode := wsh.config.Server.PublicIQModes[msg.Mode]
				isBypassed := wsh.config.Server.IsIPTimeoutBypassed(currentSession.ClientIP, currentSession.BypassPassword)
				isInstanceReporter := wsh.config.InstanceReporting.IsInstanceReporter(currentSession.ClientIP)

				// Allow instance reporter IPs to access IQ48 mode specifically
				if msg.Mode == "iq48" && isInstanceReporter {
					// Instance reporter can always access IQ48
					log.Printf("Allowed IQ48 mode change for instance reporter IP: %s", currentSession.ClientIP)
				} else if wideIQModes[msg.Mode] && !isPublicMode && !isBypassed {
					wsh.sendError(conn, fmt.Sprintf("Mode '%s' is only available for authorized IPs or with valid password", msg.Mode))
					continue // Don't close connection, just reject this tune request
				}

				newMode = msg.Mode
			}
			// Accept bandwidth values (can be negative or zero for low edge)
			// Use pointers to distinguish between 0 (valid value) and not-sent (nil)
			// Wide IQ modes should not accept bandwidth changes
			wideIQModesForTune := map[string]bool{
				"iq48": true, "iq96": true, "iq192": true, "iq384": true,
			}

			if msg.BandwidthLow != nil || msg.BandwidthHigh != nil {
				// Reject bandwidth changes for wide IQ modes
				if wideIQModesForTune[newMode] {
					wsh.sendError(conn, fmt.Sprintf("Bandwidth changes are not allowed for mode '%s' - preset bandwidth will be used", newMode))
					continue // Don't close connection, just reject this tune request
				}

				// At least one bandwidth value was sent
				// 12000 Hz = Nyquist of 24 kHz sample rate (AM/SAM/FM/NFM).
				// applyParamCommand() in websdr_websocket.go applies a tighter per-mode clamp.
				const maxBandwidth = 12000 // bypassed IPs/passwords exempt
				isBypassed := wsh.config.Server.IsIPTimeoutBypassed(currentSession.ClientIP, currentSession.BypassPassword)
				if msg.BandwidthLow != nil {
					// Validate bandwidth range: -12000 to +12000 Hz (unless IP is bypassed)
					if !isBypassed && (*msg.BandwidthLow < -maxBandwidth || *msg.BandwidthLow > maxBandwidth) {
						wsh.sendError(conn, fmt.Sprintf("Bandwidth low %d Hz is out of valid range (±%d Hz)", *msg.BandwidthLow, maxBandwidth))
						continue // Don't close connection, just reject this tune request
					}
					newBandwidthLow = *msg.BandwidthLow
				}
				if msg.BandwidthHigh != nil {
					// Validate bandwidth range: -12000 to +12000 Hz (unless IP is bypassed)
					if !isBypassed && (*msg.BandwidthHigh < -maxBandwidth || *msg.BandwidthHigh > maxBandwidth) {
						wsh.sendError(conn, fmt.Sprintf("Bandwidth high %d Hz is out of valid range (±%d Hz)", *msg.BandwidthHigh, maxBandwidth))
						continue // Don't close connection, just reject this tune request
					}
					newBandwidthHigh = *msg.BandwidthHigh
				}
			}

			// Check what actually changed
			freqChanged := newFreq != currentSession.Frequency
			modeChanged := newMode != currentSession.Mode
			bandwidthChanged := newBandwidthLow != currentSession.BandwidthLow || newBandwidthHigh != currentSession.BandwidthHigh

			if freqChanged || modeChanged || bandwidthChanged {
				// Validate bandwidth if it changed
				if bandwidthChanged {
					if newBandwidthLow == newBandwidthHigh {
						wsh.sendError(conn, fmt.Sprintf("Invalid bandwidth: low and high edges cannot be the same (%d Hz)", newBandwidthLow))
						continue // Non-fatal, keep connection open
					}
				}

				// Special handling when mode changes:
				// A mode change reloads radiod's preset, which resets both the
				// filter edges and the AGC.  Mode, edges and AGC therefore go in
				// one command: radiod's command queue is one deep and drops what
				// it cannot hold, so a follow-up command is not just late, it may
				// be lost -- which is what the 500 ms sleep that used to sit here
				// was really working around, at the cost of half a second of
				// preset-width audio through a reset AGC on every mode change.
				if modeChanged {
					updateFreq := uint64(0)
					if freqChanged {
						updateFreq = newFreq
					}

					// Wide IQ modes (iq48, iq96, iq192, iq384) keep their preset
					// bandwidth; everything else gets the mode's own defaults
					// unless this tune asked for something specific.
					wideIQModesForModeChange := map[string]bool{
						"iq48": true, "iq96": true, "iq192": true, "iq384": true,
					}
					sendBandwidth := !wideIQModesForModeChange[newMode]
					sendBandwidthLow, sendBandwidthHigh := defaultBandwidthForMode(newMode)
					if bandwidthChanged {
						sendBandwidthLow = newBandwidthLow
						sendBandwidthHigh = newBandwidthHigh
					}
					if !sendBandwidth {
						log.Printf("Using preset bandwidth for wide IQ mode after mode change: %s", newMode)
					}

					if err := wsh.sessions.UpdateSessionChannel(currentSession.ID, updateFreq, newMode,
						sendBandwidthLow, sendBandwidthHigh, sendBandwidth,
						wsh.ssbAGCFor(currentSession, newMode)); err != nil {
						wsh.sendError(conn, "Failed to update mode: "+err.Error())
						continue
					}
				} else {
					// No mode change - send frequency and/or bandwidth changes together
					updateFreq := uint64(0)
					updateBandwidthLow := 0
					updateBandwidthHigh := 0
					sendBandwidth := false

					if freqChanged {
						updateFreq = newFreq
					}
					if bandwidthChanged {
						updateBandwidthLow = newBandwidthLow
						updateBandwidthHigh = newBandwidthHigh
						sendBandwidth = true
					}

					if err := wsh.sessions.UpdateSessionWithEdges(currentSession.ID, updateFreq, "", updateBandwidthLow, updateBandwidthHigh, sendBandwidth); err != nil {
						wsh.sendError(conn, "Failed to update channel: "+err.Error())
						continue
					}
				}

				// Send updated status
				wsh.sendStatus(conn, currentSession)
			}

		case "ping":
			// Keepalive - just touch the session. The time rides along so a
			// client can measure its clock against ours without a message of
			// its own: another message would touch the session too, and a
			// client timing it on a schedule could then never go idle.
			wsh.sendMessage(conn, ServerMessage{Type: "pong", ServerTimeNs: time.Now().UnixNano()})

		case "get_status":
			wsh.sendStatus(conn, currentSession)

		case "get_agc":
			// Return current AGC parameter values for this session.
			// Falls back to operator config defaults (or presets.conf values) for any value the user has not overridden.
			wsh.sendMessage(conn, ServerMessage{
				Type: "agc_state",
				AGC:  agcStateInfo(currentSession, wsh.config),
			})

		case "set_squelch":
			// Update squelch thresholds
			// Special value: squelchOpen=-999 sets "always open" mode
			if msg.SquelchOpen == nil {
				wsh.sendError(conn, "squelchOpen parameter is required")
				continue
			}

			// Determine squelchClose value
			// If -999 (always open), squelchClose is ignored (will be set to -999 by radiod.go)
			// Otherwise, use provided value or default to squelchOpen - 2.0 for hysteresis
			squelchClose := *msg.SquelchOpen - 2.0
			if msg.SquelchClose != nil {
				squelchClose = *msg.SquelchClose
			}

			// Validate squelch values (unless -999 for always open)
			if *msg.SquelchOpen != -999 {
				// Normal squelch validation
				if *msg.SquelchOpen < -50 || *msg.SquelchOpen > 50 {
					wsh.sendError(conn, fmt.Sprintf("squelchOpen %.1f dB is out of valid range (-50 to +50 dB)", *msg.SquelchOpen))
					continue
				}
				if squelchClose < -50 || squelchClose > 50 {
					wsh.sendError(conn, fmt.Sprintf("squelchClose %.1f dB is out of valid range (-50 to +50 dB)", squelchClose))
					continue
				}
				if squelchClose >= *msg.SquelchOpen {
					wsh.sendError(conn, fmt.Sprintf("squelchClose (%.1f dB) must be less than squelchOpen (%.1f dB) for hysteresis", squelchClose, *msg.SquelchOpen))
					continue
				}
			}

			// Update squelch via session manager
			if err := wsh.sessions.UpdateSquelch(currentSession.ID, *msg.SquelchOpen, squelchClose); err != nil {
				wsh.sendError(conn, "Failed to update squelch: "+err.Error())
				continue
			}

			// Send success response
			if *msg.SquelchOpen == -999 {
				wsh.sendMessage(conn, ServerMessage{Type: "squelch_updated", Info: map[string]interface{}{
					"mode": "always_open",
				}})
			} else {
				wsh.sendMessage(conn, ServerMessage{Type: "squelch_updated", Info: map[string]interface{}{
					"squelchOpen":  *msg.SquelchOpen,
					"squelchClose": squelchClose,
				}})
			}

		case "set_agc":
			// Update AGC parameters for this channel.
			// All fields are optional — only non-nil fields are sent to radiod.
			// At least one field must be provided.
			if msg.AgcEnable == nil && msg.AgcHangTime == nil && msg.AgcRecoveryRate == nil && msg.AgcThreshold == nil {
				wsh.sendError(conn, "set_agc requires at least one of: agcEnable, agcHangTime, agcRecoveryRate, agcThreshold")
				continue
			}

			// Validate ranges for provided fields
			if msg.AgcHangTime != nil {
				if *msg.AgcHangTime < 0.0 || *msg.AgcHangTime > 10.0 {
					wsh.sendError(conn, fmt.Sprintf("agcHangTime %.2f s is out of valid range (0.0–10.0 s)", *msg.AgcHangTime))
					continue
				}
			}
			if msg.AgcRecoveryRate != nil {
				if *msg.AgcRecoveryRate < 1.0 || *msg.AgcRecoveryRate > 100.0 {
					wsh.sendError(conn, fmt.Sprintf("agcRecoveryRate %.1f dB/s is out of valid range (1.0–100.0 dB/s)", *msg.AgcRecoveryRate))
					continue
				}
			}
			if msg.AgcThreshold != nil {
				if *msg.AgcThreshold < -30.0 || *msg.AgcThreshold > 0.0 {
					wsh.sendError(conn, fmt.Sprintf("agcThreshold %.1f dB is out of valid range (-30.0–0.0 dB)", *msg.AgcThreshold))
					continue
				}
			}

			// Apply via session manager
			agcParams := AGCParams{
				Enable:       msg.AgcEnable,
				HangTime:     msg.AgcHangTime,
				RecoveryRate: msg.AgcRecoveryRate,
				Threshold:    msg.AgcThreshold,
			}
			if err := wsh.sessions.UpdateAGC(currentSession.ID, agcParams); err != nil {
				wsh.sendError(conn, "Failed to update AGC: "+err.Error())
				continue
			}

			// Persist user overrides so they survive mode changes (preset reloads reset radiod AGC).
			currentSession.mu.Lock()
			if msg.AgcHangTime != nil {
				currentSession.UserAGCHangTime = msg.AgcHangTime
			}
			if msg.AgcRecoveryRate != nil {
				currentSession.UserAGCRecoveryRate = msg.AgcRecoveryRate
			}
			if msg.AgcThreshold != nil {
				currentSession.UserAGCThreshold = msg.AgcThreshold
			}
			currentSession.mu.Unlock()

			// Echo back what was applied
			applied := map[string]interface{}{}
			if msg.AgcEnable != nil {
				applied["agcEnable"] = *msg.AgcEnable
			}
			if msg.AgcHangTime != nil {
				applied["agcHangTime"] = *msg.AgcHangTime
			}
			if msg.AgcRecoveryRate != nil {
				applied["agcRecoveryRate"] = *msg.AgcRecoveryRate
			}
			if msg.AgcThreshold != nil {
				applied["agcThreshold"] = *msg.AgcThreshold
			}
			wsh.sendMessage(conn, ServerMessage{Type: "agc_updated", Info: applied})

		case "set_dsp":
			// Enable or disable the DSP noise-reduction insert for this session.
			// Version 2 only.  IQ modes are hard-blocked.
			// Message: { "type": "set_dsp", "enabled": true, "filter": "nr4",
			//            "params": { "reduction": "15" } }
			//       or: { "type": "set_dsp", "enabled": false }
			if version < 2 {
				wsh.sendError(conn, "set_dsp requires protocol version 2")
				continue
			}
			// The DSP insert is a shared, limited resource and secondaries
			// are the cheap class of session; they never get one.
			if currentSession.IsSecondary {
				wsh.sendError(conn, "Noise reduction is not available on an additional VFO")
				continue
			}
			if !wsh.config.DSP.Enabled || wsh.dspConn == nil {
				wsh.sendError(conn, "DSP noise reduction is not configured on this server")
				continue
			}
			if msg.Enabled == nil {
				wsh.sendError(conn, "set_dsp: 'enabled' field is required")
				continue
			}

			if !*msg.Enabled {
				// Disable: close existing insert if any.
				currentSession.dspInsertMu.Lock()
				if currentSession.dspInsert != nil {
					currentSession.dspInsert.Close()
					currentSession.dspInsert = nil
				}
				currentSession.dspFilter = ""
				currentSession.dspActiveParams = nil
				currentSession.dspInsertMu.Unlock()
				wsh.sendMessage(conn, ServerMessage{Type: "dsp_status", Info: map[string]interface{}{
					"enabled": false,
				}})
				log.Printf("DSP insert disabled for session %s", currentSession.ID)
				continue
			}

			// Enable: validate mode and sample rate first.
			isIQMode := currentSession.Mode == "iq" || currentSession.Mode == "iq48" ||
				currentSession.Mode == "iq96" || currentSession.Mode == "iq192" ||
				currentSession.Mode == "iq384"
			if isIQMode {
				wsh.sendError(conn, "DSP insert cannot be used with IQ modes")
				continue
			}
			if currentSession.SampleRate != 12000 && currentSession.SampleRate != 24000 {
				wsh.sendError(conn, fmt.Sprintf("DSP insert requires sample rate 12000 or 24000 Hz (current: %d Hz)", currentSession.SampleRate))
				continue
			}

			// Validate filter name — must be a known filter AND enabled in config.
			filterName := msg.Filter
			if filterName == "" {
				filterName = "nr4" // sensible default
			}
			if !dspValidFilters[filterName] {
				wsh.sendError(conn, fmt.Sprintf("DSP: unknown filter %q (valid: nr2, rn2, nr4, dfnr, bnr)", filterName))
				continue
			}
			if !wsh.config.DSP.IsFilterAllowed(filterName) {
				wsh.sendError(conn, fmt.Sprintf("DSP: filter %q is not enabled on this server", filterName))
				continue
			}

			// Validate and convert params map[string]interface{} → map[string]string.
			// All values must be strings (or convertible); unknown keys are rejected.
			validForFilter := dspValidParams[filterName]
			initParams := make(map[string]string)
			paramErr := ""
			for k, v := range msg.Params {
				// Allow init-only params at session creation time.
				if !validForFilter[k] && !dspInitOnlyParams[k] {
					paramErr = fmt.Sprintf("DSP: unknown parameter %q for filter %q", k, filterName)
					break
				}
				switch sv := v.(type) {
				case string:
					initParams[k] = sv
				case float64:
					initParams[k] = fmt.Sprintf("%g", sv)
				case bool:
					if sv {
						initParams[k] = "true"
					} else {
						initParams[k] = "false"
					}
				default:
					paramErr = fmt.Sprintf("DSP: parameter %q has unsupported type %T", k, v)
				}
				if paramErr != "" {
					break
				}
			}
			if paramErr != "" {
				wsh.sendError(conn, paramErr)
				continue
			}

			// Enforce max_users cap: reject if the server-wide DSP slot limit is reached.
			// 0 means unlimited.  The check is done before closing the existing insert so
			// that a filter *change* (insert already active) is never blocked by the cap —
			// it doesn't increase the active count.
			if maxDSP := wsh.config.DSP.MaxUsers; maxDSP > 0 {
				currentSession.dspInsertMu.RLock()
				alreadyActive := currentSession.dspInsert != nil
				currentSession.dspInsertMu.RUnlock()
				if !alreadyActive {
					current := wsh.sessions.GetDSPUserCount()
					if current >= maxDSP {
						IncrementDSPRejectionCount()
						wsh.sendMessage(conn, ServerMessage{Type: "dsp_error", Info: map[string]interface{}{
							"code":    "CAPACITY",
							"message": fmt.Sprintf("DSP noise reduction is at capacity (%d/%d active); try again later", current, maxDSP),
						}})
						log.Printf("DSP: capacity limit reached (%d/%d) — rejecting set_dsp for session %s", current, maxDSP, currentSession.ID)
						continue
					}
				}
			}

			// Rate-limit: at most one DSP filter start per second per session.
			// This prevents rapid filter cycling which would thrash the gRPC stream.
			const dspStartCooldown = 1 * time.Second
			if since := time.Since(currentSession.dspLastStarted); !currentSession.dspLastStarted.IsZero() && since < dspStartCooldown {
				remaining := (dspStartCooldown - since).Milliseconds()
				wsh.sendMessage(conn, ServerMessage{Type: "dsp_error", Info: map[string]interface{}{
					"code":     "RATE_LIMITED",
					"message":  fmt.Sprintf("DSP filter change too fast; wait %d ms before retrying", remaining),
					"retry_ms": remaining,
				}})
				log.Printf("DSP: rate-limited set_dsp for session %s (%.0fms since last start)", currentSession.ID, since.Seconds()*1000)
				continue
			}

			// Close any existing insert before opening a new one.
			currentSession.dspInsertMu.Lock()
			if currentSession.dspInsert != nil {
				currentSession.dspInsert.Close()
				currentSession.dspInsert = nil
			}
			currentSession.dspInsertMu.Unlock()

			// Open the gRPC stream.
			ins, err := NewDSPInsert(wsh.dspConn, filterName, currentSession.SampleRate, currentSession.Channels, initParams)
			if err != nil {
				wsh.sendError(conn, fmt.Sprintf("DSP: failed to enable insert: %v", err))
				continue
			}

			currentSession.dspInsertMu.Lock()
			currentSession.dspInsert = ins
			currentSession.dspFilter = filterName
			// Store a copy of initParams as the initial active params.
			activeParams := make(map[string]string, len(initParams))
			for k, v := range initParams {
				activeParams[k] = v
			}
			currentSession.dspActiveParams = activeParams
			currentSession.dspInsertMu.Unlock()

			// Update DSP peak counters (total and per-filter).
			UpdateDSPPeaks(wsh.sessions, filterName)

			// Record the successful start time for rate-limiting subsequent requests.
			currentSession.dspLastStarted = time.Now()

			wsh.sendMessage(conn, ServerMessage{Type: "dsp_status", Info: map[string]interface{}{
				"enabled": true,
				"filter":  filterName,
				"params":  activeParams,
			}})
			log.Printf("DSP insert enabled for session %s (filter=%s, rate=%d)", currentSession.ID, filterName, currentSession.SampleRate)

		case "set_dsp_params":
			// Update DSP filter parameters mid-stream without restarting.
			// Message: { "type": "set_dsp_params", "params": { "reduction": "20" } }
			if version < 2 {
				wsh.sendError(conn, "set_dsp_params requires protocol version 2")
				continue
			}

			// Use a write lock so we can safely merge into dspActiveParams after
			// validating.  set_dsp_params is user-driven (not per-audio-packet) so
			// the brief write-lock contention is negligible.
			currentSession.dspInsertMu.Lock()
			ins := currentSession.dspInsert

			if ins == nil {
				currentSession.dspInsertMu.Unlock()
				wsh.sendError(conn, "DSP insert is not active — enable it first with set_dsp")
				continue
			}
			if len(msg.Params) == 0 {
				currentSession.dspInsertMu.Unlock()
				wsh.sendError(conn, "set_dsp_params: 'params' field is required and must not be empty")
				continue
			}

			// Build the string map, validating types.
			// We accept any runtime-safe param from any filter; the DSP container
			// rejects unknown ones via ParamAck.rejected.  Now that we store the
			// filter name on the session we could validate here too, but keeping
			// the permissive approach avoids tight coupling to the filter schema.
			updateParams := make(map[string]string)
			paramErr := ""
			for k, v := range msg.Params {
				// Reject init-only params — they cannot be changed mid-stream.
				if dspInitOnlyParams[k] {
					paramErr = fmt.Sprintf("DSP: parameter %q cannot be changed mid-stream (init-only)", k)
					break
				}
				switch sv := v.(type) {
				case string:
					updateParams[k] = sv
				case float64:
					updateParams[k] = fmt.Sprintf("%g", sv)
				case bool:
					if sv {
						updateParams[k] = "true"
					} else {
						updateParams[k] = "false"
					}
				default:
					paramErr = fmt.Sprintf("DSP: parameter %q has unsupported type %T", k, v)
				}
				if paramErr != "" {
					break
				}
			}
			if paramErr != "" {
				currentSession.dspInsertMu.Unlock()
				wsh.sendError(conn, paramErr)
				continue
			}

			// Merge updateParams into the session's active param map so that
			// dsp_status replays always reflect the latest values.
			if currentSession.dspActiveParams == nil {
				currentSession.dspActiveParams = make(map[string]string, len(updateParams))
			}
			for k, v := range updateParams {
				currentSession.dspActiveParams[k] = v
			}
			// Snapshot the full merged params and filter name while still holding
			// the lock, so we can include them in dsp_status after unlocking.
			mergedParams := make(map[string]string, len(currentSession.dspActiveParams))
			for k, v := range currentSession.dspActiveParams {
				mergedParams[k] = v
			}
			snapshotFilter := currentSession.dspFilter
			currentSession.dspInsertMu.Unlock()

			ins.UpdateParams(updateParams)
			// Acknowledge the delta to the client.
			wsh.sendMessage(conn, ServerMessage{Type: "dsp_params_sent", Info: map[string]interface{}{
				"params": updateParams,
			}})
			// Also send a dsp_status with the full merged params so that
			// _lastDspStatus in the opener is always up-to-date.  This ensures
			// that re-opening server-nr.html after a param change shows the
			// current values rather than the enable-time defaults.
			// "source":"params_update" lets the opener skip forwarding this to
			// the already-open popout (which already has the correct values),
			// while still caching it for replay on next open.
			wsh.sendMessage(conn, ServerMessage{Type: "dsp_status", Info: map[string]interface{}{
				"enabled": true,
				"filter":  snapshotFilter,
				"params":  mergedParams,
				"source":  "params_update",
			}})

		case "get_dsp_filters":
			// Return the list of available filters from the DSP container.
			// Message: { "type": "get_dsp_filters" }
			if version < 2 {
				wsh.sendError(conn, "get_dsp_filters requires protocol version 2")
				continue
			}
			if !wsh.config.DSP.Enabled || wsh.dspConn == nil {
				wsh.sendMessage(conn, ServerMessage{Type: "dsp_filters", Info: map[string]interface{}{
					"available": false,
					"reason":    "DSP noise reduction is not configured on this server",
				}})
				continue
			}

			filters := DSPGetFilters(wsh.dspConn)
			if filters == nil {
				wsh.sendMessage(conn, ServerMessage{Type: "dsp_filters", Info: map[string]interface{}{
					"available": false,
					"reason":    "DSP container is unreachable",
				}})
				continue
			}

			// Convert to a JSON-friendly structure.
			type paramInfo struct {
				Name        string `json:"name"`
				Type        string `json:"type"`
				Default     string `json:"default"`
				Min         string `json:"min,omitempty"`
				Max         string `json:"max,omitempty"`
				Description string `json:"description,omitempty"`
				RuntimeSafe bool   `json:"runtime_safe"`
			}
			type filterInfo struct {
				Name        string      `json:"name"`
				Description string      `json:"description"`
				Params      []paramInfo `json:"params"`
			}
			var filterList []filterInfo
			for _, f := range filters.Filters {
				// Only include filters that are enabled in the server config.
				if !wsh.config.DSP.IsFilterAllowed(f.Name) {
					continue
				}
				fi := filterInfo{Name: f.Name, Description: f.Description}
				for _, p := range f.Params {
					fi.Params = append(fi.Params, paramInfo{
						Name:        p.Name,
						Type:        p.Type,
						Default:     p.DefaultVal,
						Min:         p.MinVal,
						Max:         p.MaxVal,
						Description: p.Description,
						RuntimeSafe: p.RuntimeSafe,
					})
				}
				filterList = append(filterList, fi)
			}
			wsh.sendMessage(conn, ServerMessage{Type: "dsp_filters", Info: map[string]interface{}{
				"available": true,
				"filters":   filterList,
			}})

		case "set_min_margin":
			// Retarget the reduced-depth IQ mode without reconnecting.
			//
			// This costs nothing on the wire and needs no client change: the
			// depth is chosen per packet and the shift already travels in each
			// one, so a new margin simply applies to the next packet. Only
			// moving between lossy and lossless changes the profile, and the
			// encoder rebuilds for that exactly as it does for a mode change.
			//
			// Out-of-range is clamped rather than refused, as on the connect
			// URL: a margin the server will not honour exactly still leaves a
			// working stream. 0 asks for lossless.
			if msg.MinMargin == nil {
				wsh.sendError(conn, "set_min_margin requires min_margin")
				continue
			}
			applied, _ := LossyMarginFromQuery(*msg.MinMargin, true)
			lossyMargin.Set(applied)
			log.Printf("Reduced-depth margin set to %.0f dB", applied)

		case "set_packet_ms":
			// Change how much audio each binary message carries, without
			// reconnecting: 20, 40 or 60 ms, anything else rounded to one of
			// them as on the connect URL. The streaming goroutine reads it per
			// block, so it applies from the next packet; a batch already longer
			// than a shortened length is sent at once. See audio_packet_ms.go.
			if msg.PacketMs == nil {
				wsh.sendError(conn, "set_packet_ms requires packet_ms")
				continue
			}
			applied := packetMs.Set(*msg.PacketMs)
			log.Printf("Audio packet length set to %d ms", applied)

		case "set_audio_gate":
			// Gate audio delivery based on SNR and/or baseband power.
			// Packets below the threshold are dropped before encoding/sending to the client.
			// Signal-quality data (silence ticker packets) continues flowing over the
			// WebSocket regardless of gate state, so the client can watch SNR in real time.
			//
			// This is entirely internal to ubersdr — radiod is not involved.
			// Default for new sessions: both thresholds are -999 (disabled).
			//
			// min_snr:   SNR threshold, as basebandPower − noise using whichever
			//            noise figure this session's protocol version carries.  On
			//            version 3 that is an SNR in dB, and a weak-but-readable
			//            signal sits around 3-10 dB; on version 2 it is S/N0 in
			//            dB·Hz and the same signal reads ~34 dB higher on a 2.65 kHz
			//            filter.  -999 = disabled.
			// min_power: Baseband power threshold in dBFS (a negative value, e.g. -80.0).
			//            -999 = disabled.
			//
			// Valid range for both fields: -999 to +999.
			// Omitting a field leaves that threshold unchanged.
			// Set a field to -999 to disable it.
			if msg.MinSNR == nil && msg.MinPower == nil {
				wsh.sendError(conn, "set_audio_gate requires at least one of: min_snr, min_power")
				continue
			}

			const gateMin float32 = -999
			const gateMax float32 = 999

			if msg.MinSNR != nil {
				if *msg.MinSNR < gateMin || *msg.MinSNR > gateMax {
					wsh.sendError(conn, fmt.Sprintf(
						"min_snr %.1f is out of valid range (-999 to +999)", *msg.MinSNR))
					continue
				}
			}
			if msg.MinPower != nil {
				if *msg.MinPower < gateMin || *msg.MinPower > gateMax {
					wsh.sendError(conn, fmt.Sprintf(
						"min_power %.1f is out of valid range (-999 to +999)", *msg.MinPower))
					continue
				}
			}

			currentSession.mu.Lock()
			if msg.MinSNR != nil {
				currentSession.AudioGateMinSNR = *msg.MinSNR
			}
			if msg.MinPower != nil {
				currentSession.AudioGateMinPower = *msg.MinPower
			}
			snrSnapshot := currentSession.AudioGateMinSNR
			powerSnapshot := currentSession.AudioGateMinPower
			currentSession.mu.Unlock()

			wsh.sendMessage(conn, ServerMessage{Type: "audio_gate_updated", Info: map[string]interface{}{
				"min_snr":   snrSnapshot,
				"min_power": powerSnapshot,
			}})

		case "set_mute":
			// Client-requested mute/unmute.
			// When muted, streamAudio() suppresses all audio packets (both WebSocket
			// and HTTP paths) but continues sending signal-quality silence packets so
			// the client can still display S-meter and SNR data.
			if msg.Muted == nil {
				wsh.sendError(conn, "set_mute requires 'muted' parameter (true/false)")
				continue
			}

			currentSession.mu.Lock()
			wasMuted := currentSession.Muted
			currentSession.Muted = *msg.Muted
			currentSession.mu.Unlock()

			// Only log real transitions.  Clients re-assert the state on connect
			// (older servers ignore the muted= query param, so that message is
			// how they get muted at all) and a client that switches between
			// several receivers can send this often — logging the no-ops would
			// bury the changes that matter.
			if wasMuted != *msg.Muted {
				if *msg.Muted {
					log.Printf("Session %s muted by client", currentSession.ID)
				} else {
					log.Printf("Session %s unmuted by client", currentSession.ID)
				}
			}

			wsh.sendMessage(conn, ServerMessage{Type: "mute_updated", Info: map[string]interface{}{
				"muted": *msg.Muted,
			}})

		default:
			log.Printf("Unknown message type: %s", msg.Type)
		}
	}
}

// signalQualityFor returns the two figures the audio header carries for a
// client that negotiated protocol `version`: baseband power and a noise figure,
// both in dBFS and both already gain-adjusted.  SignalUnavailable for both when
// radiod has no status for the channel.
//
// The noise figure depends on the version, and deliberately so.  radiod reports
// noise as the density N0 in dBFS/Hz, which is what version 2 carries; version 3
// carries the noise power in the demodulator passband instead, so that the
// `baseband - noise` every client already computes is an SNR in dB rather than
// S/N0 in dB·Hz.  Clients that have not been rebuilt keep asking for version 2
// and keep the figure their meter scales and squelch thresholds were calibrated
// against.  See channelNoisePower in radiod_status.go.
//
// The gain adjustment is the operator's spectrum calibration, applied so the
// meter agrees with the waterfall.  It is added to both figures, so it cancels
// out of the SNR and only moves the absolute readings.  Callers must NOT hold
// session.mu.
//
// This is also where a retune settles.  The cached channel status keeps
// describing the previous channel until radiod answers the mode change, and
// reporting those figures as current would be a measurement of a channel nobody
// is listening to any more -- read by the S-meter, and read by the audio gate,
// which is how a squelch ends up opening on a mode it never measured.  So the
// figures are withheld until the new channel has answered, and settleRetune is
// driven from here because this runs on every packet and already holds the
// status the decision needs.
func (wsh *WebSocketHandler) signalQualityFor(session *Session, version int) (basebandPower, noise float32) {
	var radiod radiodController
	if wsh.sessions != nil {
		radiod = wsh.sessions.radiod
	}
	return channelSignalQuality(radiod, wsh.config, session, version)
}

// channelSignalQuality is the body of the above, without the WebSocketHandler.
// The KiwiSDR emulation needs the same two figures on the same scale to drive
// the same audio gate, and it has its own handler type; see kiwiConn.squelch.
func channelSignalQuality(radiod radiodController, cfg *Config, session *Session, version int) (basebandPower, noise float32) {
	basebandPower, noise = SignalUnavailable, SignalUnavailable
	if version < 2 || radiod == nil {
		// No way to observe radiod answering, so a settling window here would
		// only ever expire on its timeout.  Abandon it instead.
		session.settleRetune(nil, false, time.Now())
		return
	}
	cs := radiod.GetChannelStatus(session.SSRC)
	if !session.settleRetune(cs, true, time.Now()) {
		return
	}
	if cs == nil {
		return
	}

	basebandPower = cs.BasebandPower
	if version >= 3 {
		noise = channelNoisePower(cs.NoiseDensity, cs.FilterBandwidthHz())
	} else {
		noise = cs.NoiseDensity
	}

	gainAdjustment := float32(cfg.Spectrum.GainDB)
	if len(cfg.Spectrum.GainDBFrequencyRanges) > 0 {
		session.mu.RLock()
		tunedFreq := session.Frequency
		session.mu.RUnlock()
		for _, freqRange := range cfg.Spectrum.GainDBFrequencyRanges {
			if tunedFreq >= freqRange.StartFreq && tunedFreq <= freqRange.EndFreq {
				gainAdjustment += float32(freqRange.GainDB)
				break
			}
		}
	}

	// Never lift the sentinel into the range of real readings: a missing
	// bandwidth leaves the noise figure absent, and -999 + gain is not.
	if signalKnown(basebandPower) {
		basebandPower += gainAdjustment
	}
	if signalKnown(noise) {
		noise += gainAdjustment
	}
	return
}

// fullPCMHeaderAlways reports whether every pcm-zstd packet should carry the
// full header rather than the 13-byte minimal one.
//
// The minimal header says "metadata as before" and omits the signal-quality
// fields, so a stream carrying them only on the first packet gives a client one
// reading and then nothing.  Outside IQ every packet is full for exactly that
// reason.  IQ used to be the exception on the grounds that the fields were
// "less useful" there and the streams are wide, and neither half holds up:
//
//   - radiod measures IQ channels identically.  The `iq` preset is `demod =
//     linear` with stereo output, and downconvert() in radio.c computes
//     sig.bb_power and smooths sig.n0 before any mode-specific branch, so
//     radio_status.c encodes BASEBAND_POWER and NOISE_DENSITY for an IQ channel
//     the same as for USB.  The figures are real, live, and specific to the
//     ±6 kHz passband being streamed.
//
//   - the saving is backwards.  The extra 24 bytes ride ~50 packets a second,
//     about 1.2 kB/s: some 2.5% of plain `iq` (12 kHz stereo, ~960 B of samples
//     per packet) and under 0.1% of iq384.  It costs most on the narrowest IQ
//     mode and nothing worth counting on the wide ones the argument was about.
//
// Version 1 is still excluded, because its full header has no signal-quality
// fields at all — see buildFullHeaderPacket — so forcing it would add 16 bytes
// a packet and deliver nothing.  That also keeps the change away from the
// clients most likely to be fragile: everything in clients/ that reads
// pcm-zstd without negotiating a version (go, rtl_sdr, iq-recorder,
// soapy_driver, CW_Skimmer, multi_instance) hardcodes the 29-byte v1 full
// header, and none of them ask for 2.
func fullPCMHeaderAlways(isIQ bool, version int) bool {
	return !isIQ || version >= 2
}

// Audio gate constants.
const (
	// audioGateDisabled is the sentinel that turns a gate threshold off. The
	// checks treat anything at or below -998 as disabled, so a real reading can
	// never be mistaken for it.
	audioGateDisabled = float32(-999)

	// audioGateHysteresis is the dB gap between the open and close thresholds.
	// Gate opens at min_snr; gate closes (after hang) at min_snr − audioGateHysteresis.
	audioGateHysteresis = float32(3.0)

	// audioGateHangTime is how long the gate stays open after the signal last
	// exceeded the open threshold, preventing clipping of transmission tails.
	audioGateHangTime = 500 * time.Millisecond
)

// audioGateAllows returns true if the audio gate permits this packet to be sent.
//
// Gate logic (applied independently to SNR and power thresholds):
//
//  1. Gate OPENS  when signal ≥ open threshold (min_snr / min_power).
//     The hang timer is reset each time this condition is true.
//
//  2. Gate stays OPEN while the hang timer is active (≤ 500 ms since last open).
//
//  3. Gate CLOSES when the hang timer expires AND signal < close threshold
//     (open threshold − 3 dB).  If signal is in the hysteresis band
//     (close threshold ≤ signal < open threshold) after hang expiry, the gate
//     stays closed until signal rises back to the open threshold.
//
// The session's AudioGateLastOpenAt timestamp is updated (under mu) whenever
// the gate passes a packet.  Callers must NOT hold session.mu.
//
// `noise` must be the same figure this session's protocol version puts on the
// wire — see signalQualityFor — because min_snr is set by the client against
// what its own meter shows.  A version 2 client's threshold is therefore in
// dB·Hz and a version 3 client's in dB, and each gates on its own scale.
func audioGateAllows(session *Session, basebandPower, noise float32) bool {
	// A retune in progress closes the gate outright, ahead of every threshold
	// including "disabled".
	//
	// What is coming out during that window is the previous channel's audio
	// followed by the new channel's filter and AGC transient -- neither of them
	// a measurement of anything, and both loud.  Holding it back is not a
	// squelch decision, so it does not wait to be asked: with the squelch off
	// the burst is simply the wrong audio, and a fifth of a second of silence
	// is a better account of a mode change than a whoosh is.
	//
	// signalQualityFor advances this window; see settleRetune.
	if session.retuning() {
		return false
	}

	// The blocked-range announcement is not a signal and must not be squelched
	// like one.  The power and noise figures still describe the band underneath
	// it, so a listener whose squelch is set would otherwise have the
	// announcement muted on any quiet frequency -- and hear nothing at all,
	// which reads as a broken receiver rather than a blocked one.
	if session.blockActive.Load() {
		return true
	}

	session.mu.RLock()
	minSNR := session.AudioGateMinSNR
	minPower := session.AudioGateMinPower
	lastOpen := session.AudioGateLastOpenAt
	session.mu.RUnlock()

	// Gate disabled — always allow.
	if minSNR <= -998 && minPower <= -998 {
		return true
	}

	// An absent reading is not a loud one.  Without this, a missing noise figure
	// makes `basebandPower - noise` come out around +900 and holds the gate wide
	// open, which is the one failure mode a squelch must not have.
	snrKnown := signalKnown(basebandPower) && signalKnown(noise)
	snr := basebandPower - noise

	// Check open thresholds — if any active criterion is met, open the gate
	// and reset the hang timer.
	snrAboveOpen := snrKnown && minSNR > -998 && snr >= minSNR
	powerAboveOpen := signalKnown(basebandPower) && minPower > -998 && basebandPower >= minPower
	if snrAboveOpen || powerAboveOpen {
		session.mu.Lock()
		session.AudioGateLastOpenAt = time.Now()
		session.mu.Unlock()
		return true
	}

	// Open threshold not met.  Check hang timer — keep gate open while active.
	hangActive := !lastOpen.IsZero() && time.Since(lastOpen) < audioGateHangTime
	if hangActive {
		return true
	}

	// Hang timer expired.  Gate is closed.
	// The 3 dB hysteresis band (close threshold = open − audioGateHysteresis) means
	// the gate will not reopen until the signal rises back to the full open threshold,
	// preventing rapid toggling when the signal hovers just below min_snr / min_power.
	// Both the hysteresis band and fully-below-threshold cases return false here.
	return false
}

// streamAudio streams audio data to the client.
//
// lossyMargin is the reduced-depth IQ request in dB, already clamped, or zero
// for the lossless path that every unmodified client gets.
func (wsh *WebSocketHandler) streamAudio(conn *wsConn, sessionHolder *sessionHolder, done <-chan struct{}, format string, version int, lossyMargin *LossyMarginCell, packetMs *PacketMsCell) {
	session := sessionHolder.getSession()

	// Track original format requested (for re-enabling after IQ mode)
	originalFormat := format

	// Initialize encoders based on format
	var opusEncoder *OpusEncoderWrapper
	var pcmBinaryEncoder *PCMBinaryEncoder

	// Version 4 replaces the zstd wrapper with a predictive codec. Its state is
	// the stream -- the predictor adapts from every sample coded so far -- so
	// unlike the shared zstd encoders this belongs to one connection and one
	// goroutine, which is exactly what it gets here.
	var pcmV4Encoder *PCMv4StreamEncoder

	// Version 4 also slims the Opus header, from a fixed 21 bytes to about 4.
	// Opus frames are small, so that header was a sixth of the stream. Its own
	// encoder, because the change-tracking state belongs to the Opus frame
	// sequence and not to the lossless one -- a session that switches between
	// them must not have one format's "unchanged since last packet" answered
	// from the other's history.
	var opusV4Header *PCMv4HeaderEncoder

	// opusPacketBuf is the assembled version 4 Opus packet, reused across
	// frames: WriteMessage completes before the next frame is built, so the
	// buffer is free again by then. opusSilenceBuf holds the all-zero PCM the
	// signal-quality ticker encodes while the squelch is closed; nothing ever
	// writes into it, so it stays zero however often it is reused.
	var opusPacketBuf []byte
	var opusSilenceBuf []byte

	// Opus encoder settings, and the sample rate the current encoder was built
	// for.  Both are needed outside this block so the encoder can be rebuilt
	// when the mode changes (see ensureOpusEncoder below).
	var opusBitrate, opusComplexity, opusEncoderRate int

	if format == "opus" {
		// Create Opus encoder with config settings
		opusBitrate = wsh.config.Audio.Opus.Bitrate
		if opusBitrate == 0 {
			opusBitrate = 24000 // Default 24 kbps for good quality
		}
		opusComplexity = wsh.config.Audio.Opus.Complexity
		if opusComplexity == 0 {
			opusComplexity = defaultOpusComplexity
		}

		var err error
		opusEncoder, err = NewOpusEncoderForClient(session.SampleRate, opusBitrate, opusComplexity)
		if err != nil {
			log.Printf("Failed to create Opus encoder: %v", err)
			log.Printf("Falling back to pcm-zstd")
			format = "pcm-zstd" // Fall back to pcm-zstd
		} else {
			opusEncoderRate = session.SampleRate
		}
	}

	// ensureOpusEncoder rebuilds the Opus encoder when the channel's sample rate
	// changes, which happens whenever the mode moves between the narrow modes
	// (usb/lsb/cwu/cwl, 12 kHz) and the wide ones (am/sam/fm/nfm, 24 kHz).
	//
	// An encoder built for one rate mis-frames audio captured at another: feed
	// 20 ms of 24 kHz samples to a 12 kHz encoder and it reads them as 40 ms,
	// emitting a 40 ms frame.  That decodes to twice as many samples and plays
	// at half speed, an octave low, because an Opus frame's duration is carried
	// in the bitstream and no decoder setting can undo it.  Clients that retune
	// in place — the web UI included — have no way to recover from it.
	ensureOpusEncoder := func(rate int) {
		if opusEncoder == nil || rate <= 0 || rate == opusEncoderRate {
			return
		}
		enc, err := NewOpusEncoderForClient(rate, opusBitrate, opusComplexity)
		if err != nil {
			// Keep the existing encoder: mis-framed audio still beats none, and
			// the next packet retries.
			log.Printf("Failed to rebuild Opus encoder for %d Hz: %v", rate, err)
			return
		}
		opusEncoder = enc
		opusEncoderRate = rate
		log.Printf("Opus encoder rebuilt for %d Hz after sample rate change", rate)
	}

	// Built on demand rather than only for a client that asked for pcm-zstd at
	// connect.  IQ modes force the format regardless of what was negotiated (see
	// the currentFormat switches below), so a client that connected asking for
	// Opus and then tuned to IQ reached the pcm-zstd branch with no encoder —
	// where the nil guard `return`s and takes the whole streaming goroutine with
	// it, silencing the session until it reconnects.  Every existing IQ-capable
	// client asks for pcm-zstd up front, which is why that has gone unnoticed.
	//
	// The compression level is deliberately not decided here: it follows the
	// mode, which can change at any time, so it is set per packet instead (see
	// SetFastMode).
	ensurePCMEncoder := func() {
		if pcmBinaryEncoder != nil {
			return
		}
		// The PCM header version tracks the negotiated protocol version so the
		// client can tell which noise figure the packet carries — 3 stamps the
		// same 37-byte layout as 2 with passband noise power in place of N0.
		pcmVersion := PCMBinaryVersion1
		if version >= 2 {
			pcmVersion = PCMBinaryVersion2
			if version >= 3 {
				pcmVersion = PCMBinaryVersion3
			}
		}
		pcmBinaryEncoder = NewPCMBinaryEncoderWithVersionAndLevel(false, pcmVersion)
		log.Printf("PCM binary encoder initialized with zstd compression (version %d)", pcmVersion)
	}

	// ensurePCMv4Encoder mirrors ensurePCMEncoder for the version 4 path. Both
	// exist because a session that negotiated Opus still reaches the pcm branch
	// when it tunes to IQ, so neither encoder can be built unconditionally at
	// connect time.
	ensurePCMv4Encoder := func() {
		if pcmV4Encoder != nil {
			return
		}
		pcmV4Encoder = NewPCMv4StreamEncoderWithMarginCell(lossyMargin)
		pcmv4LogSession(session.ID, version)
	}

	ensureOpusV4Header := func() *PCMv4HeaderEncoder {
		if opusV4Header == nil {
			opusV4Header = NewPCMv4HeaderEncoder()
		}
		return opusV4Header
	}

	if format == "pcm-zstd" {
		if version >= 4 {
			ensurePCMv4Encoder()
		} else {
			ensurePCMEncoder()
		}
	}
	// Nil-checked: the encoder is created on demand and a session that never
	// leaves Opus never has one.
	defer func() {
		if pcmBinaryEncoder != nil {
			pcmBinaryEncoder.Close()
		}
	}()

	// Signal quality update ticker for sending silence packets when squelch is closed
	// This ensures clients continue to receive signal quality data even when no audio is present
	signalUpdateTicker := time.NewTicker(100 * time.Millisecond) // 10 Hz updates
	defer signalUpdateTicker.Stop()
	lastAudioTime := time.Now()

	// emitOpus encodes one packet's worth of audio -- a single 20 ms block, or
	// a batch of them when the client asked for longer packets -- and sends it.
	// An encoding error skips the packet, as it always has; only a failed write
	// is returned, and the caller ends the stream on it.
	//
	// rate is the rate the audio was captured at (stamped when it arrived from
	// radiod) rather than sess.SampleRate, which may already reflect a new mode
	// by the time a buffered packet is sent; the caller has matched the encoder
	// to it.
	emitOpus := func(sess *Session, pcm []byte, ts int64, rate, channels int, basebandPower, noiseFigure float32) error {
		// Code no wider than the filter passes: see opus_bandwidth.go.
		opusEncoder.SetMaxBandwidth(sessionOpusMaxBandwidth(sess))
		opusData, err := opusEncoder.EncodeBinary(pcm)
		if err != nil {
			return nil
		}

		// Binary Opus format: send raw Opus frames as binary WebSocket messages
		// Version 1: [timestamp:8][sampleRate:4][channels:1][opusData...]
		// Version 2: [timestamp:8][sampleRate:4][channels:1][basebandPower:4][noiseDensity:4][opusData...]
		// Version 3: same layout, the noise field being the passband noise power
		var packet []byte
		if version >= 4 {
			// Version 4: the same header the lossless path uses, minus
			// the fields only a predictor needs. Timestamp, metadata and
			// signal quality are tracked and encoded identically, so a
			// client has one parser for both formats rather than two.
			packet = ensureOpusV4Header().AppendOpusHeader(opusPacketBuf[:0], PCMv4Header{
				TimestampNanos: uint64(ts),
				SampleRate:     rate,
				Channels:       channels,
				BasebandPower:  basebandPower,
				Noise:          noiseFigure,
			})
			packet = append(packet, opusData...)
			opusPacketBuf = packet
		} else if version >= 2 {
			// Version 2: include signal quality metrics
			packet = make([]byte, 21+len(opusData))
			// GPS timestamp in nanoseconds (8 bytes, little-endian uint64)
			binary.LittleEndian.PutUint64(packet[0:8], uint64(ts))
			// Sample rate (4 bytes, little-endian uint32)
			binary.LittleEndian.PutUint32(packet[8:12], uint32(rate))
			// Channels (1 byte)
			packet[12] = byte(channels)
			// Baseband power (4 bytes, float32)
			binary.LittleEndian.PutUint32(packet[13:17], math.Float32bits(basebandPower))
			// Noise (4 bytes, float32): density N0 on version 2, passband
			// noise power on version 3
			binary.LittleEndian.PutUint32(packet[17:21], math.Float32bits(noiseFigure))
			// Opus data
			copy(packet[21:], opusData)
		} else {
			// Version 1: original format
			packet = make([]byte, 13+len(opusData))
			// GPS timestamp in nanoseconds (8 bytes, little-endian uint64)
			binary.LittleEndian.PutUint64(packet[0:8], uint64(ts))
			// Sample rate (4 bytes, little-endian uint32)
			binary.LittleEndian.PutUint32(packet[8:12], uint32(rate))
			// Channels (1 byte)
			packet[12] = byte(channels)
			// Opus data
			copy(packet[13:], opusData)
		}

		// Update lastAudioTime on every sent frame — including silence frames injected
		// when the gate is closed or the session is muted.  This suppresses the 10 Hz
		// signal-quality ticker, which would otherwise fire (timeSinceAudio > 200ms)
		// and send an extra silence frame every 100ms on top of the 50 Hz main-path
		// silence, overflowing the client's audio buffer and triggering false
		// "dropping frames" warnings.  Signal-quality data is already carried in the
		// header of every silence frame, so the ticker is redundant when silence flows
		// at full rate.
		lastAudioTime = time.Now()

		// Capture-to-send latency, taken before the write so a slow
		// client's backpressure is not counted as server time. For a batch
		// ts is its first block's, so the wait for the packet to fill counts.
		globalAudioLatency.Record(audioLatencyOpus, ts, lastAudioTime)

		// Send as binary WebSocket message
		conn.writeMu.Lock()
		conn.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
		err = conn.conn.WriteMessage(websocket.BinaryMessage, packet)
		conn.writeMu.Unlock()

		if err != nil {
			log.Printf("Failed to send binary Opus: %v", err)
			return err
		}

		// Track audio bytes sent in session
		sess.AddAudioBytes(uint64(len(packet)))

		// Track bytes for statistics
		if conn.aggregator != nil {
			conn.aggregator.addBytes(int64(len(packet)))
			conn.aggregator.addMessage()
		}

		// Record audio bytes sent in Prometheus
		if wsh.prometheusMetrics != nil {
			wsh.prometheusMetrics.RecordAudioBytes(len(packet))
			wsh.prometheusMetrics.RecordWSMessageSent("audio")
		}
		return nil
	}

	// emitPCM is emitOpus for the lossless formats: zstd up to version 3, the
	// predictive codec from version 4. An encoding error skips the packet; only
	// a failed write is returned.
	emitPCM := func(sess *Session, pcm []byte, ts int64, rate, channels int, basebandPower, noiseFigure float32, isIQMode bool) error {
		// Encode PCM packet with hybrid header strategy.  Every packet gets a
		// full header so signal quality (basebandPower / noiseFigure) is
		// delivered continuously, matching the Opus v2 format; the minimal
		// header survives only for version 1, which has no room for those
		// fields — see fullPCMHeaderAlways.
		var packet []byte
		var err error
		if version >= 4 {
			// Version 4 needs no full/minimal header decision: the
			// header carries only what changed, and signal quality
			// rides every packet whose reading has moved.
			ensurePCMv4Encoder()
			packet, err = pcmV4Encoder.EncodePacket(pcm, ts, rate, channels, basebandPower, noiseFigure)
		} else {
			packet, err = pcmBinaryEncoder.EncodePCMPacketWithSignalQuality(
				pcm,
				ts,
				rate,
				channels,
				basebandPower,
				noiseFigure,
				fullPCMHeaderAlways(isIQMode, version),
			)
		}
		if err != nil {
			log.Printf("PCM binary encoding error: %v", err)
			return nil
		}

		// Update lastAudioTime on every sent frame; see emitOpus.
		lastAudioTime = time.Now()

		// Capture-to-send latency; only PCM v4 is tracked.
		if version >= 4 {
			globalAudioLatency.Record(audioLatencyPCMv4, ts, lastAudioTime)
		}

		// Send as binary WebSocket message
		conn.writeMu.Lock()
		conn.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
		err = conn.conn.WriteMessage(websocket.BinaryMessage, packet)
		conn.writeMu.Unlock()

		if err != nil {
			log.Printf("Failed to send binary PCM: %v", err)
			return err
		}

		// Track audio bytes sent in session
		sess.AddAudioBytes(uint64(len(packet)))

		// Track bytes for statistics
		if conn.aggregator != nil {
			conn.aggregator.addBytes(int64(len(packet)))
			conn.aggregator.addMessage()
		}

		// Record audio bytes sent in Prometheus
		if wsh.prometheusMetrics != nil {
			wsh.prometheusMetrics.RecordAudioBytes(len(packet))
			wsh.prometheusMetrics.RecordWSMessageSent("audio")
		}
		return nil
	}

	// Blocks waiting to be sent as one longer packet, when the client asked
	// for packet_ms above 20 on protocol version 4. See audio_packet_ms.go.
	var batch audioBatch

	// flushBatch sends whatever the batch holds as one packet, short or not,
	// and empties it. Only a failed write is returned.
	flushBatch := func() error {
		if batch.empty() {
			return nil
		}
		var err error
		switch batch.format {
		case "opus":
			// The encoder is at this rate already unless something rebuilt it
			// since the batch began; making sure costs a comparison.
			ensureOpusEncoder(batch.rate)
			err = emitOpus(batch.owner, batch.pcm, batch.ts, batch.rate, batch.channels, batch.power, batch.noise)
		case "pcm":
			err = emitPCM(batch.owner, batch.pcm, batch.ts, batch.rate, batch.channels, batch.power, batch.noise, false)
		}
		batch.reset()
		return err
	}

	for {
		session := sessionHolder.getSession()

		select {
		case <-done:
			return

		case <-session.Done:
			// Session was destroyed, wait a bit for new session
			time.Sleep(10 * time.Millisecond)
			continue

		case <-signalUpdateTicker.C:
			// A batch that has stopped growing -- no block for 100 ms, as when
			// the channel goes away or audio moves to the HTTP stream -- is sent
			// rather than held until more audio comes.
			if !batch.empty() && time.Since(batch.last) > 100*time.Millisecond {
				if err := flushBatch(); err != nil {
					return
				}
			}

			// If no audio received recently (squelch closed), send silence with signal quality
			// Only do this for version 2 clients who expect signal quality data
			timeSinceAudio := time.Since(lastAudioTime)

			if version >= 2 && timeSinceAudio > 200*time.Millisecond {
				// Get current signal quality from radiod
				basebandPower, noiseFigure := wsh.signalQualityFor(session, version)

				// Determine format to use (handle IQ mode fallback)
				isIQMode := session.Mode == "iq" || session.Mode == "iq48" || session.Mode == "iq96" || session.Mode == "iq192" || session.Mode == "iq384"
				currentFormat := format
				if isIQMode && originalFormat == "opus" {
					currentFormat = "pcm-zstd"
				}
				if currentFormat == "opus" && opusEncoder == nil {
					currentFormat = "pcm-zstd"
				}
				if currentFormat == "pcm-zstd" {
					if version >= 4 {
						ensurePCMv4Encoder()
					} else {
						ensurePCMEncoder()
						pcmBinaryEncoder.SetFastMode(isIQMode)
					}
				}

				// Send silence packet with signal quality data
				switch currentFormat {
				case "opus":
					if opusEncoder != nil {
						// The silence buffer is sized from session.SampleRate and
						// the header below reports the same, so the encoder has to
						// agree with it or a 20 ms buffer is framed as 40 ms.
						ensureOpusEncoder(session.SampleRate)

						// Create silence samples (20ms worth - standard Opus frame size)
						// Opus works best with 20ms frames (2.5, 5, 10, 20, 40, 60ms are valid)
						silenceDuration := session.SampleRate / 50 // 20ms frame
						if cap(opusSilenceBuf) < silenceDuration*2 {
							opusSilenceBuf = make([]byte, silenceDuration*2) // 16-bit samples = 2 bytes each (all zeros)
						}
						silenceSamples := opusSilenceBuf[:silenceDuration*2]

						opusData, err := opusEncoder.EncodeBinary(silenceSamples)
						if err != nil {
							continue // Skip this update on error
						}

						// Build version 2 packet with signal quality
						var packet []byte
						if version >= 4 {
							packet = ensureOpusV4Header().AppendOpusHeader(opusPacketBuf[:0], PCMv4Header{
								TimestampNanos: uint64(time.Now().UnixNano()),
								SampleRate:     session.SampleRate,
								Channels:       session.Channels,
								BasebandPower:  basebandPower,
								Noise:          noiseFigure,
							})
							packet = append(packet, opusData...)
							opusPacketBuf = packet
						} else {
							packet = make([]byte, 21+len(opusData))
							binary.LittleEndian.PutUint64(packet[0:8], uint64(time.Now().UnixNano()))
							binary.LittleEndian.PutUint32(packet[8:12], uint32(session.SampleRate))
							packet[12] = byte(session.Channels)
							binary.LittleEndian.PutUint32(packet[13:17], math.Float32bits(basebandPower))
							binary.LittleEndian.PutUint32(packet[17:21], math.Float32bits(noiseFigure))
							copy(packet[21:], opusData)
						}

						conn.writeMu.Lock()
						conn.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
						err = conn.conn.WriteMessage(websocket.BinaryMessage, packet)
						conn.writeMu.Unlock()

						if err != nil {
							log.Printf("Failed to send silence Opus packet: %v", err)
							return
						}

						// Track bytes sent
						session.AddAudioBytes(uint64(len(packet)))
						if conn.aggregator != nil {
							conn.aggregator.addBytes(int64(len(packet)))
							conn.aggregator.addMessage()
						}
						if wsh.prometheusMetrics != nil {
							wsh.prometheusMetrics.RecordAudioBytes(len(packet))
							wsh.prometheusMetrics.RecordWSMessageSent("audio")
						}
					}

				case "pcm-zstd":
					if pcmBinaryEncoder != nil || pcmV4Encoder != nil {
						// Create silence samples (20ms worth to match Opus frame size)
						silenceDuration := session.SampleRate / 50        // 20ms frame
						silenceSamples := make([]byte, silenceDuration*2) // 16-bit samples = 2 bytes each (zeros)

						// Silence packets carry a full header so signal quality data is
						// included even when the squelch is closed — see
						// fullPCMHeaderAlways for the one case that does not.
						isIQModeSilence := session.Mode == "iq" || session.Mode == "iq48" || session.Mode == "iq96" || session.Mode == "iq192" || session.Mode == "iq384"
						var packet []byte
						var err error
						if version >= 4 {
							// All-zero samples are the one input the predictor
							// handles trivially, so this costs almost nothing on
							// the wire -- but it still has to run, because the
							// decoder advances its own filters over the same
							// packet and the two must stay in step.
							ensurePCMv4Encoder()
							packet, err = pcmV4Encoder.EncodePacket(
								silenceSamples,
								time.Now().UnixNano(),
								session.SampleRate,
								session.Channels,
								basebandPower,
								noiseFigure,
							)
						} else {
							packet, err = pcmBinaryEncoder.EncodePCMPacketWithSignalQuality(
								silenceSamples,
								time.Now().UnixNano(),
								session.SampleRate,
								session.Channels,
								basebandPower,
								noiseFigure,
								fullPCMHeaderAlways(isIQModeSilence, version),
							)
						}
						if err != nil {
							continue // Skip this update on error
						}

						conn.writeMu.Lock()
						conn.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
						err = conn.conn.WriteMessage(websocket.BinaryMessage, packet)
						conn.writeMu.Unlock()

						if err != nil {
							log.Printf("Failed to send silence PCM packet: %v", err)
							return
						}

						// Track bytes sent
						session.AddAudioBytes(uint64(len(packet)))
						if conn.aggregator != nil {
							conn.aggregator.addBytes(int64(len(packet)))
							conn.aggregator.addMessage()
						}
						if wsh.prometheusMetrics != nil {
							wsh.prometheusMetrics.RecordAudioBytes(len(packet))
							wsh.prometheusMetrics.RecordWSMessageSent("audio")
						}
					}
				}
			}

		case audioPacket, ok := <-session.AudioChan:
			if !ok {
				// Channel closed, wait for new session
				time.Sleep(10 * time.Millisecond)
				continue
			}

			// Check if current mode is IQ - IQ modes should never use lossy compression (need lossless data)
			isIQMode := session.Mode == "iq" || session.Mode == "iq48" || session.Mode == "iq96" || session.Mode == "iq192" || session.Mode == "iq384"

			// Apply DSP noise-reduction insert if active.
			// Hard guards: IQ modes are never routed through the DSP (they carry raw RF
			// samples, not demodulated audio), and only 12000/24000 Hz are supported.
			//
			// Pipelined (non-blocking) design:
			//   Send packet N to the DSP (non-blocking — drops if sendChan full).
			//   Immediately read back whatever the DSP has already finished (also
			//   non-blocking via default).  On the first few packets the pipeline is
			//   empty so we fall through with the original PCM (inaudible); once
			//   primed, processed audio flows continuously with zero added latency to
			//   this loop.
			//
			// The old design used time.After(100ms) which blocked the entire
			// streamAudio loop on every packet, causing AudioChan to back up and
			// the client to hear a multi-second stutter whenever a filter was enabled.
			//
			// NOTE: DSP runs BEFORE the HTTP/WebSocket routing decision so that both
			// the Android HTTP audio stream and the normal WebSocket path receive the
			// same noise-reduced PCM.
			pcmData := audioPacket.PCMData
			session.dspInsertMu.RLock()
			ins := session.dspInsert
			session.dspInsertMu.RUnlock()
			// !blockActive: the blocked-range announcement is a recording, not
			// received signal, so there is no noise in it for the DSP to
			// remove -- only artefacts for it to add.
			if ins != nil && !isIQMode && !session.blockActive.Load() &&
				(session.SampleRate == 12000 || session.SampleRate == 24000) {
				ins.Send(pcmData) // non-blocking; drops silently if sendChan full (fail-open)
				// Read back whatever the DSP has already processed — non-blocking.
				select {
				case processed, ok := <-ins.Recv():
					if ok && len(processed) > 0 {
						pcmData = processed
					}
					// else: recvChan closed (DSP crashed) — use original pcmData
				default:
					// Pipeline not yet primed, or DSP running slightly behind —
					// use original pcmData this packet (fail-open).
				}
			}
			// Replace audioPacket.PCMData with the (possibly processed) pcmData so
			// that both the HTTP stream tap and the WebSocket encoder paths below
			// always operate on the same (noise-reduced) audio.
			audioPacket.PCMData = pcmData

			// Client mute: substitute silence when muted so the media session stays
			// alive (Web Audio API / MediaSession require a continuous stream).
			// Placed after DSP so the DSP pipeline stays warm and both WebSocket and
			// HTTP paths are covered.
			session.mu.RLock()
			isMuted := session.Muted
			session.mu.RUnlock()
			if isMuted {
				audioPacket.PCMData = make([]byte, len(audioPacket.PCMData))
			}

			// HTTP audio stream tap: if an HTTP /audio/stream consumer is active for
			// this session, forward the packet there instead of encoding it for the
			// WebSocket binary connection.
			// Non-blocking send: if the HTTP consumer is slow or gone, fall through
			// to the normal WebSocket path so audio is never silently dropped.
			//
			// IMPORTANT: do NOT update lastAudioTime when forwarding to HTTP.
			// The signalUpdateTicker fires when timeSinceAudio > 200ms and sends
			// signal-quality data over WebSocket.  If we update lastAudioTime here,
			// the ticker never fires and the frontend loses S-meter / SNR data.
			// By leaving lastAudioTime unchanged, the ticker continues to send
			// signal-quality packets over WebSocket at 10 Hz even while audio
			// flows over the HTTP stream.
			session.httpAudioMu.Lock()
			hc := session.httpAudioChan
			session.httpAudioMu.Unlock()
			if hc != nil {
				// Apply audio gate before forwarding to the HTTP stream (Android path).
				// IQ modes carry raw RF samples — gating by SNR/power makes no sense there.
				//
				// Gated on the same figures the WebSocket sends, so the threshold the
				// client set against its own meter means the same thing here.  This used
				// to apply only the master gain and skip the per-frequency-range gain,
				// which moved the power threshold on any receiver configured with one.
				if !isIQMode {
					bbPower, noiseFigure := wsh.signalQualityFor(session, version)
					if !audioGateAllows(session, bbPower, noiseFigure) {
						// Gate closed — substitute silence so the media session stays alive.
						// Zeroing the PCM data keeps packet timing intact (no gaps) which
						// prevents Web Audio API stalls and MediaSession dismissal.
						// Do NOT update lastAudioTime so the signal-quality ticker keeps firing.
						audioPacket.PCMData = make([]byte, len(audioPacket.PCMData))
					}
				}
				select {
				case hc <- audioPacket:
					// Forwarded to HTTP stream (audioPacket.PCMData already holds the
					// DSP-processed bytes) — skip WebSocket audio encoding and skip
					// updating lastAudioTime so the ticker keeps sending signal-quality
					// packets over WebSocket.
					continue
				default:
					// HTTP consumer is slow or the channel is full — fall through
					// to the normal WebSocket path so the client still hears audio.
				}
			}

			// Determine which format to use for this packet
			// If in IQ mode, fall back to lossless pcm-zstd
			currentFormat := format
			if isIQMode && originalFormat == "opus" {
				// IQ mode requires lossless - fall back to pcm-zstd
				currentFormat = "pcm-zstd"
			}

			// Route to appropriate encoder based on format
			// Handle Opus encoder fallback to pcm-zstd if not available
			if currentFormat == "opus" && opusEncoder == nil {
				log.Printf("Opus encoder not available, falling back to pcm-zstd")
				currentFormat = "pcm-zstd"
			}
			// IQ samples are white noise and incompressible, so they take the
			// fastest level; demodulated audio compresses ~2.5-3.5x and is worth
			// the default.  Set per packet because the mode can change under a
			// live session — see SetFastMode.
			if currentFormat == "pcm-zstd" {
				if version >= 4 {
					// The v4 codec picks its predictor from the channel count
					// per packet, so there is no equivalent of SetFastMode.
					ensurePCMv4Encoder()
				} else {
					ensurePCMEncoder()
					pcmBinaryEncoder.SetFastMode(isIQMode)
				}
			}

			switch currentFormat {
			case "opus":
				// Binary Opus format: send raw Opus frames as binary WebSocket messages
				// Version 1: [timestamp:8][sampleRate:4][channels:1][opusData...]
				// Version 2: [timestamp:8][sampleRate:4][channels:1][basebandPower:4][noiseDensity:4][opusData...]
				// Version 3: same layout, the noise field being the passband noise power

				// Get channel status for signal quality metrics (version 2+ only)
				basebandPower, noiseFigure := wsh.signalQualityFor(session, version)

				// Audio gate: 3 dB hysteresis + 500 ms hang timer.
				// IQ modes carry raw RF samples — gating makes no sense there.
				// basebandPower and noiseFigure are already fetched and gain-adjusted above.
				// When the gate is closed we substitute silence (all-zero PCM) rather than
				// dropping the packet entirely.  This keeps the media session alive — the
				// Web Audio API and MediaSession API both require a continuous audio stream.
				// lastAudioTime is updated unconditionally so the signal-quality ticker does
				// not fire extra silence frames on top of the main-path silence (which would
				// overflow the client buffer and trigger false "dropped frames" warnings).
				if !isIQMode && !audioGateAllows(session, basebandPower, noiseFigure) {
					audioPacket.PCMData = make([]byte, len(audioPacket.PCMData))
				}

				// Discard a buffer whose length disagrees with the rate stamped on
				// it.  The stamp is taken when the packet arrives from radiod, so
				// a mode change can label a buffer captured at the old rate with
				// the new one.  Encoding that produces a frame of the wrong
				// duration — 40 ms of frame for 20 ms of sound, or 10 ms — which
				// is audible as a hiccup at every switch between the 12 kHz and
				// 24 kHz modes.  Packets are always 20 ms -- routeAudio splits
				// CW's longer FILTER2 blocks, see blocksInPacket -- so a mismatch
				// pinpoints the stray packet; dropping it costs 20 ms that the
				// client's buffer absorbs silently.
				if expected := audioPacket.SampleRate / 50; expected > 0 &&
					len(audioPacket.PCMData)/2 != expected {
					continue
				}

				// Longer packets: collect consecutive blocks and send them as one
				// Opus packet of two or three 20 ms frames. A block that does not
				// join the batch -- another rate, above all, which needs another
				// encoder, or one after a gap -- sends it first, before the
				// encoder changes.
				if pm := packetMs.Get(); version >= 4 && pm > minPacketMs {
					if !batch.empty() && !batch.joins("opus", session, audioPacket.SampleRate, session.Channels, audioPacket.RTPTimestamp) {
						if err := flushBatch(); err != nil {
							return
						}
					}
					ensureOpusEncoder(audioPacket.SampleRate)
					now := time.Now()
					batch.add("opus", session, audioPacket.PCMData, audioPacket.GPSTimeNs, audioPacket.RTPTimestamp, audioPacket.SampleRate, session.Channels, basebandPower, noiseFigure, now)
					// Audio is flowing, so the signal-quality ticker must not
					// fill in silence while the packet fills; see emitOpus.
					lastAudioTime = now
					if batch.full(pm) {
						if err := flushBatch(); err != nil {
							return
						}
					}
					continue
				}

				// 20 ms: each block is its own message, as it always has been.
				// A batch left over from a longer packet length goes first.
				if err := flushBatch(); err != nil {
					return
				}

				// Match the encoder to the rate this packet was captured at.
				// audioPacket.SampleRate is stamped on receipt from radiod, so it
				// stays correct even when session.SampleRate has already moved on
				// to a new mode while this packet was queued.
				ensureOpusEncoder(audioPacket.SampleRate)

				if err := emitOpus(session, audioPacket.PCMData, audioPacket.GPSTimeNs, audioPacket.SampleRate, session.Channels, basebandPower, noiseFigure); err != nil {
					return
				}

			case "pcm-zstd":
				// Binary PCM: hybrid full/minimal headers with zstd up to version
				// 3, the predictive codec from version 4.  Exactly one of the two
				// encoders exists on a given connection; checking the wrong one
				// here would return and take the whole streaming goroutine with
				// it, silencing the session until it reconnects.
				if version >= 4 {
					ensurePCMv4Encoder()
				} else if pcmBinaryEncoder == nil {
					log.Printf("PCM binary encoder not available, cannot continue")
					return
				}

				// Get channel status for signal quality metrics (version 2+ only)
				basebandPower, noiseFigure := wsh.signalQualityFor(session, version)

				// Audio gate: 3 dB hysteresis + 500 ms hang timer.
				// IQ modes carry raw RF samples — gating makes no sense there.
				// basebandPower and noiseFigure are already fetched and gain-adjusted above.
				// When the gate is closed we substitute silence (all-zero PCM) rather than
				// dropping the packet entirely.  This keeps the media session alive — the
				// Web Audio API and MediaSession API both require a continuous audio stream.
				// lastAudioTime is updated unconditionally so the signal-quality ticker does
				// not fire extra silence frames on top of the main-path silence (which would
				// overflow the client buffer and trigger false "dropped frames" warnings).
				if !isIQMode && !audioGateAllows(session, basebandPower, noiseFigure) {
					audioPacket.PCMData = make([]byte, len(audioPacket.PCMData))
				}

				// Longer packets (version 4 only): collect consecutive blocks and
				// send them as one PCM v4 packet, whose header carries the sample
				// count; a gap sends the batch first, as for Opus. Use
				// audioPacket.SampleRate (stamped at receive time), not
				// session.SampleRate, which may already reflect a new mode.
				if pm := packetMs.Get(); version >= 4 && pm > minPacketMs {
					if !batch.empty() && !batch.joins("pcm", session, audioPacket.SampleRate, session.Channels, audioPacket.RTPTimestamp) {
						if err := flushBatch(); err != nil {
							return
						}
					}
					now := time.Now()
					batch.add("pcm", session, audioPacket.PCMData, audioPacket.GPSTimeNs, audioPacket.RTPTimestamp, audioPacket.SampleRate, session.Channels, basebandPower, noiseFigure, now)
					lastAudioTime = now
					if batch.full(pm) {
						if err := flushBatch(); err != nil {
							return
						}
					}
					continue
				}

				// 20 ms: each block is its own message, as it always has been.
				// A batch left over from a longer packet length goes first.
				if err := flushBatch(); err != nil {
					return
				}
				if err := emitPCM(session, audioPacket.PCMData, audioPacket.GPSTimeNs, audioPacket.SampleRate, session.Channels, basebandPower, noiseFigure, isIQMode); err != nil {
					return
				}

			default:
				log.Printf("Unknown audio format: %s", currentFormat)
				return
			}
		}
	}
}

// coalesceF32 returns userVal if non-nil, otherwise wraps configDefault in a new pointer.
// Used to build AGCParams that prefer user overrides but fall back to operator config defaults.
func coalesceF32(userVal *float32, configDefault float32) *float32 {
	if userVal != nil {
		v := *userVal // copy to avoid aliasing
		return &v
	}
	v := configDefault
	return &v
}

// ssbAGCDefaults resolves the operator's configured AGC parameters, falling
// back to the presets.conf values when the config is absent or a field is unset
// (LoadConfig always fills them in; the nil checks are for tests).
//
// Shared with the KiwiSDR emulation, which has no threshold control of its own
// but needs the hang time to turn the client's on/off hang toggle into a
// duration.
func ssbAGCDefaults(cfg *Config) (hangTimeS, recoveryRateDbS, thresholdDb float32) {
	hangTimeS, recoveryRateDbS, thresholdDb = 1.1, 20.0, -15.0
	if cfg == nil {
		return
	}
	if cfg.Server.SSBAgcDefaults.HangTimeS != nil {
		hangTimeS = *cfg.Server.SSBAgcDefaults.HangTimeS
	}
	if cfg.Server.SSBAgcDefaults.RecoveryRateDbS != nil {
		recoveryRateDbS = *cfg.Server.SSBAgcDefaults.RecoveryRateDbS
	}
	if cfg.Server.SSBAgcDefaults.ThresholdDb != nil {
		thresholdDb = *cfg.Server.SSBAgcDefaults.ThresholdDb
	}
	return
}

// agcStateInfo returns the current AGC parameter values for a session.
// Priority: user override > operator config default.
// The config pointer may be nil (e.g. in tests); hardcoded presets.conf values are used as fallback.
// SSBAgcConfig fields are pointers so nil means "not set in config" — LoadConfig always fills them in,
// but we guard with nil checks here for safety.
func agcStateInfo(session *Session, cfg *Config) map[string]interface{} {
	session.mu.RLock()
	ht := session.UserAGCHangTime
	rr := session.UserAGCRecoveryRate
	th := session.UserAGCThreshold
	session.mu.RUnlock()

	// Operator config defaults (or hardcoded presets.conf values if config/field unavailable).
	hangDefault, recovDefault, threshDefault := ssbAGCDefaults(cfg)

	hangTime := hangDefault
	recoveryRate := recovDefault
	threshold := threshDefault
	if ht != nil {
		hangTime = *ht
	}
	if rr != nil {
		recoveryRate = *rr
	}
	if th != nil {
		threshold = *th
	}
	return map[string]interface{}{
		"agcHangTime":     hangTime,
		"agcRecoveryRate": recoveryRate,
		"agcThreshold":    threshold,
	}
}

// sendStatus sends current session status to client
func (wsh *WebSocketHandler) sendStatus(conn *wsConn, session *Session) error {
	msg := ServerMessage{
		Type:       "status",
		SessionID:  session.ID,
		Frequency:  session.Frequency,
		Mode:       session.Mode,
		SampleRate: session.SampleRate,
		Channels:   session.Channels,
		Info:       session.GetInfo(),
		AGC:        agcStateInfo(session, wsh.config),
		ClockID:    hostClockID(),
	}
	return wsh.sendMessage(conn, msg)
}

// sendError sends an error message to the client
func (wsh *WebSocketHandler) sendError(conn *wsConn, errMsg string) error {
	return wsh.sendErrorWithStatus(conn, errMsg, 0)
}

// sendErrorWithStatus sends an error message with a status code to the client
func (wsh *WebSocketHandler) sendErrorWithStatus(conn *wsConn, errMsg string, status int) error {
	msg := ServerMessage{
		Type:   "error",
		Error:  errMsg,
		Status: status,
	}
	return wsh.sendMessage(conn, msg)
}

// sendMessage sends a message to the client
func (wsh *WebSocketHandler) sendMessage(conn *wsConn, msg ServerMessage) error {
	conn.setWriteDeadline(time.Now().Add(10 * time.Second))
	err := conn.writeJSON(msg)

	// Record message sent in Prometheus (for non-audio messages)
	if err == nil && wsh.prometheusMetrics != nil && msg.Type != "audio" {
		wsh.prometheusMetrics.RecordWSMessageSent(msg.Type)
	}

	return err
}
