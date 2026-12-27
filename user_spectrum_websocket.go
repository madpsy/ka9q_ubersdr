package main

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// UserSpectrumWebSocketHandler handles per-user spectrum WebSocket connections
type UserSpectrumWebSocketHandler struct {
	sessions           *SessionManager
	ipBanManager       *IPBanManager
	rateLimiterManager *RateLimiterManager
	connRateLimiter    *IPConnectionRateLimiter
	prometheusMetrics  *PrometheusMetrics
}

// spectrumState tracks previous spectrum data for delta encoding
type spectrumState struct {
	previousData   []float32
	previousData8  []uint8 // For binary8 mode
	useBinary8Mode bool    // Whether to use 8-bit encoding
	// Reusable scratch buffers — allocated once per session, grown as needed.
	// Avoids per-frame heap allocations at high user counts.
	changesBuf  []changeEntry  // reused by sendBinarySpectrum
	changes8Buf []changeEntry8 // reused by sendBinary8Spectrum
	data8Buf    []uint8        // reused by sendBinary8Spectrum for float32→uint8 conversion

	// Protocol version 2 encoder state: the scale, what the client is believed
	// to hold, the sequence number and the keyframe counter. Only used when the
	// client asked for version 2; see user_spectrum_v2.go.
	useV2 bool
	v2    spectrumV2State

	mu sync.RWMutex
}

// changeEntry is a (index, float32 value) pair used for delta encoding.
type changeEntry struct {
	index uint16
	value float32
}

// changeEntry8 is a (index, uint8 value) pair used for 8-bit delta encoding.
type changeEntry8 struct {
	index uint16
	value uint8
}

// NewUserSpectrumWebSocketHandler creates a new per-user spectrum WebSocket handler
func NewUserSpectrumWebSocketHandler(sessions *SessionManager, ipBanManager *IPBanManager, rateLimiterManager *RateLimiterManager, connRateLimiter *IPConnectionRateLimiter, prometheusMetrics *PrometheusMetrics) *UserSpectrumWebSocketHandler {
	return &UserSpectrumWebSocketHandler{
		sessions:           sessions,
		ipBanManager:       ipBanManager,
		rateLimiterManager: rateLimiterManager,
		connRateLimiter:    connRateLimiter,
		prometheusMetrics:  prometheusMetrics,
	}
}

// UserSpectrumClientMessage represents a message from the client
type UserSpectrumClientMessage struct {
	Type         string  `json:"type"`
	Frequency    uint64  `json:"frequency,omitempty"`    // Center frequency for pan
	BinBandwidth float64 `json:"binBandwidth,omitempty"` // Bandwidth per bin for zoom
	Divisor      int     `json:"divisor,omitempty"`      // For "set_rate": 1=full rate, 2=half, etc.
}

// UnmarshalJSON implements custom JSON unmarshaling to handle both float and int for Frequency
func (m *UserSpectrumClientMessage) UnmarshalJSON(data []byte) error {
	// Use a temporary struct with float64 for Frequency to accept both types.
	// All fields of UserSpectrumClientMessage must be mirrored here; any field
	// absent from Alias will always be zero after unmarshaling.
	type Alias struct {
		Type         string   `json:"type"`
		Frequency    *float64 `json:"frequency,omitempty"`
		BinBandwidth *float64 `json:"binBandwidth,omitempty"`
		Divisor      int      `json:"divisor,omitempty"` // for "set_rate"
	}

	var aux Alias
	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}

	m.Type = aux.Type
	m.Divisor = aux.Divisor

	// Convert frequency from float64 to uint64, rounding if necessary
	if aux.Frequency != nil {
		if *aux.Frequency < 0 {
			m.Frequency = 0
		} else {
			m.Frequency = uint64(*aux.Frequency + 0.5) // Round to nearest integer
		}
	}

	// BinBandwidth can stay as float64
	if aux.BinBandwidth != nil {
		m.BinBandwidth = *aux.BinBandwidth
	}

	return nil
}

// UserSpectrumServerMessage represents a message to the client
type UserSpectrumServerMessage struct {
	Type         string      `json:"type"`
	Data         []float32   `json:"data,omitempty"`         // Spectrum bin data
	Frequency    uint64      `json:"frequency,omitempty"`    // Current center frequency
	BinCount     int         `json:"binCount,omitempty"`     // Number of bins (constant)
	BinBandwidth float64     `json:"binBandwidth,omitempty"` // Bandwidth per bin
	Timestamp    int64       `json:"timestamp,omitempty"`    // Server capture timestamp in milliseconds (Unix epoch)
	SessionID    string      `json:"sessionId,omitempty"`
	Error        string      `json:"error,omitempty"`
	Status       int         `json:"status,omitempty"` // HTTP-style status code (e.g., 429 for rate limit)
	Info         interface{} `json:"info,omitempty"`
}

// HandleSpectrumWebSocket handles spectrum WebSocket connections
func (swsh *UserSpectrumWebSocketHandler) HandleSpectrumWebSocket(w http.ResponseWriter, r *http.Request) {
	// Use centralized IP detection function (same as /connection endpoint)
	clientIP := getClientIP(r)

	// Also get raw source IP for logging
	sourceIP := r.RemoteAddr
	if host, _, err := net.SplitHostPort(sourceIP); err == nil {
		sourceIP = host
	}

	log.Printf("Spectrum WebSocket: sourceIP=%s, clientIP=%s (via getClientIP)", sourceIP, clientIP)

	// Check if IP is banned
	if swsh.ipBanManager.IsBanned(clientIP) {
		log.Printf("Rejected Spectrum WebSocket connection from banned IP: %s (client IP: %s)", sourceIP, clientIP)
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return
	}

	// Get password from query string (optional)
	query := r.URL.Query()
	password := swsh.sessions.config.Server.VettedBypassPassword(clientIP, query.Get("password"))

	// Check for binary8 mode (8-bit encoding)
	mode := query.Get("mode")
	useBinary8 := mode == "binary8"

	// Protocol version. Version 1 is the historical format and stays the
	// default, so every existing client is unaffected. Version 2 replaces the
	// index-per-change delta with a change mask, carries its quantisation scale
	// rather than hardcoding one, and adds a sequence number and keyframes --
	// see user_spectrum_v2.go for why each of those was needed.
	//
	// An unsupported version is refused rather than quietly served as version 1:
	// a client asking for something newer would otherwise decode a format it
	// did not expect, and spectrum frames have no field that would let it tell.
	spectrumVersion := 1
	if v := query.Get("version"); v != "" {
		var parsed int
		if _, err := fmt.Sscanf(v, "%d", &parsed); err == nil {
			if parsed < 1 || parsed > SpectrumV2Version {
				log.Printf("Rejected spectrum WebSocket: unsupported version %d from %s", parsed, r.RemoteAddr)
				http.Error(w, fmt.Sprintf("Unsupported spectrum protocol version %d. This server supports 1-%d.",
					parsed, SpectrumV2Version), http.StatusBadRequest)
				return
			}
			spectrumVersion = parsed
		}
	}
	// Version 2 is defined only for the 8-bit path; the float32 frames it would
	// replace are not what any client asks for.
	useV2 := spectrumVersion >= 2 && useBinary8

	// Which of the listener's VFOs this spectrum is for: absent is 0, the
	// primary, exactly as before.  1..N-1 is a secondary spectrum -- a VFO's
	// own tile -- see session_secondary_spectrum.go.  Anything that is not a
	// non-negative integer is refused rather than read as 0: a client asking
	// for a secondary and silently getting a replacement primary would tear
	// down its own main spectrum.
	vfo, err := parseAudioVFOParam(query.Get("vfo"))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	// Optional initial view parameters — client passes these on reconnect so the
	// session starts at the correct frequency/zoom immediately, with no post-connect
	// zoom/pan round-trip needed.
	var initialFreq uint64
	var initialBinBW float64
	if freqStr := query.Get("frequency"); freqStr != "" {
		if f, err := strconv.ParseFloat(freqStr, 64); err == nil && f > 0 {
			initialFreq = uint64(f + 0.5)
		}
	}
	if bwStr := query.Get("bin_bandwidth"); bwStr != "" {
		if bw, err := strconv.ParseFloat(bwStr, 64); err == nil && bw > 0 {
			initialBinBW = bw
		}
	}

	if !useBinary8 {
		log.Printf("Using binary spectrum mode (32-bit float) with delta encoding")
	}

	// Check connection rate limit (unless IP is bypassed via IP list or password)
	if !swsh.sessions.config.Server.IsIPTimeoutBypassed(clientIP, password) && !swsh.connRateLimiter.AllowConnection(clientIP) {
		log.Printf("Connection rate limit exceeded for IP: %s (client IP: %s)", sourceIP, clientIP)
		http.Error(w, "Too Many Requests - Connection rate limit exceeded", http.StatusTooManyRequests)
		return
	}

	// Get user session ID from query string (required)
	userSessionID := query.Get("user_session_id")

	// Validate user session ID - must be a valid UUID
	if !isValidUUID(userSessionID) {
		log.Printf("Rejected Spectrum WebSocket connection: invalid or missing user_session_id from %s (client IP: %s)", sourceIP, clientIP)
		// Send error response before upgrading
		http.Error(w, "Invalid or missing user_session_id. Please refresh the page.", http.StatusBadRequest)
		return
	}

	// Check if this UUID has been kicked
	if swsh.sessions.IsUUIDKicked(userSessionID) {
		if swsh.sessions.ShouldLogKickedUUID(userSessionID) {
			log.Printf("Rejected Spectrum WebSocket connection: kicked user_session_id %s from %s (client IP: %s)", userSessionID, sourceIP, clientIP)
		}
		http.Error(w, "Your session has been terminated. Please refresh the page.", http.StatusForbidden)
		return
	}

	// Check if User-Agent mapping exists (ensures /connection was called first)
	if swsh.sessions.GetUserAgent(userSessionID) == "" {
		http.Error(w, "Invalid session. Please refresh the page and try again.", http.StatusBadRequest)
		return
	}

	// Check if IP matches the bound IP (ensures UUID is used from same IP as /connection)
	// Only enforce if configured to do so
	if swsh.sessions.config.Server.EnforceSessionIPMatch {
		boundIP := swsh.sessions.GetUUIDIP(userSessionID)
		if boundIP != "" && boundIP != clientIP {
			log.Printf("Rejected Spectrum WebSocket: IP mismatch for user_session_id %s (bound: %s, actual: %s, source: %s)", userSessionID, boundIP, clientIP, sourceIP)
			http.Error(w, "Session IP mismatch. Please refresh the page and try again.", http.StatusForbidden)
			return
		}
		log.Printf("Spectrum WebSocket: UUID %s IP binding validated (bound: %s, actual: %s) ✓", userSessionID, boundIP, clientIP)
	} else {
		log.Printf("Spectrum WebSocket: UUID %s IP binding check skipped (enforce_session_ip_match=false)", userSessionID)
	}

	// Upgrade HTTP connection to WebSocket
	rawConn, err := upgrader.Upgrade(w, r, upgradeResponseHeader(w))
	if err != nil {
		log.Printf("Failed to upgrade spectrum connection: %v", err)
		return
	}

	log.Printf("Spectrum WebSocket connected - Using manual gzip compression, user_session_id: %s, source IP: %s, client IP: %s", userSessionID, sourceIP, clientIP)

	conn := &wsConn{conn: rawConn, aggregator: globalStatsSpectrum}
	globalStatsSpectrum.addConnection()

	// Start dedicated writer goroutine for non-blocking spectrum writes
	conn.startSpectrumWriter()

	// Record WebSocket connection in Prometheus
	if swsh.prometheusMetrics != nil {
		swsh.prometheusMetrics.RecordWSConnection("spectrum")
	}

	defer func() {
		globalStatsSpectrum.removeConnection()

		// Record WebSocket disconnection in Prometheus
		if swsh.prometheusMetrics != nil {
			swsh.prometheusMetrics.RecordWSDisconnect("spectrum")
		}

		// Close spectrum writer and wait for it to finish
		conn.closeSpectrumWriter()
		conn.close()
	}()

	// Start stats logger if not already running
	startStatsLogger()

	// Create spectrum session with IP tracking, user session ID, and bypass password
	var session *Session
	if vfo > 0 {
		session, err = swsh.sessions.CreateSecondarySpectrumSession(sourceIP, clientIP, userSessionID, password, vfo)
	} else {
		session, err = swsh.sessions.CreateSpectrumSessionWithUserIDAndPassword(sourceIP, clientIP, userSessionID, password)
	}
	if err != nil {
		log.Printf("Failed to create spectrum session: %v", err)

		// Record session creation error in Prometheus
		if swsh.prometheusMetrics != nil {
			swsh.prometheusMetrics.RecordSessionCreationError()
		}

		swsh.sendError(conn, "Failed to create spectrum session: "+err.Error())
		return
	}

	// Store WebSocket connection reference in session for kick functionality
	session.WSConn = conn
	// Password is already stored in session during creation

	if userSessionID != "" {
		log.Printf("Spectrum WebSocket session created: %s, user_session_id: %s, source IP: %s, client IP: %s", session.ID, userSessionID, sourceIP, clientIP)
	} else {
		log.Printf("Spectrum WebSocket session created: %s, source IP: %s, client IP: %s", session.ID, sourceIP, clientIP)
	}

	// Apply optional initial view parameters supplied by the client on reconnect.
	// This lets the session start at the correct frequency/zoom immediately so the
	// first config message already carries the right values — no post-connect
	// zoom/pan round-trip is needed and there is no race with the initial config.
	if initialFreq > 0 || initialBinBW > 0 {
		freq := session.Frequency
		bw := session.BinBandwidth
		if initialFreq > 0 {
			freq = initialFreq
		}
		if initialBinBW > 0 {
			bw = initialBinBW
		}
		if err := swsh.sessions.UpdateSpectrumSession(session.ID, freq, bw, session.BinCount); err != nil {
			log.Printf("Spectrum WebSocket: failed to apply initial view params (freq=%d, binBW=%f): %v", initialFreq, initialBinBW, err)
			// Non-fatal — continue with server defaults
		} else {
			log.Printf("Spectrum WebSocket: applied initial view params freq=%d Hz, binBW=%f Hz/bin", freq, bw)
		}
	}

	// Send initial status (reflects initial view params if supplied)
	swsh.sendStatus(conn, session)

	// Initialize spectrum state for delta encoding (always used in binary mode)
	state := &spectrumState{
		previousData:   make([]float32, session.BinCount),
		previousData8:  make([]uint8, session.BinCount),
		useBinary8Mode: useBinary8,
		useV2:          useV2,
	}

	// Start spectrum streaming goroutine
	done := make(chan struct{})
	streamDone := make(chan struct{})
	go func() {
		defer close(streamDone)
		swsh.streamSpectrum(conn, session, done, state)
	}()

	// Handle incoming messages
	swsh.handleMessages(conn, session, done, state)

	// CRITICAL: Wait for streaming goroutine to exit before closing channel
	// This prevents "panic: send on closed channel" race condition where
	// streamSpectrum tries to send after closeSpectrumWriter() closes the channel
	log.Printf("Spectrum WebSocket closed: session %s (SSRC 0x%08x), waiting for the stream goroutine",
		session.ID, session.SSRC)
	<-streamDone
	log.Printf("Spectrum stream goroutine exited: session %s, tearing down", session.ID)

	// Cleanup
	swsh.sessions.DestroySession(session.ID)
}

// sharedPollDivisor is the poll-rate divisor for the shared default spectrum channel: the
// shared SSRC is polled on every sharedPollDivisor-th tick, i.e. at
// PollPeriodMs × sharedPollDivisor.
//
// 1 means full rate — the same cadence a private channel gets, which is what the default
// view is worth: it is what every client sees before they touch the zoom, and one radiod
// spectrum_poll() serves all of them at once. Halving it to save that single call made
// the view most people look at visibly less smooth than the one they get after zooming in.
//
// Raise it if the shared poll ever turns out to cost more than it is worth — 2 is half
// rate, 3 a third, and so on. Nothing else needs changing: the poll loop reads this
// constant directly and no client is told the rate, so a change takes effect on restart
// with no protocol or frontend work.
//
// Also used in user_spectrum.go (same package) for the poll-loop throttle.
const sharedPollDivisor = 1

// handleMessages processes incoming WebSocket messages
func (swsh *UserSpectrumWebSocketHandler) handleMessages(conn *wsConn, session *Session, done chan struct{}, state *spectrumState) {
	defer close(done)

	for {
		var msg UserSpectrumClientMessage
		err := conn.readJSON(&msg)
		if err != nil {
			// Check if it's a normal close
			if websocket.IsUnexpectedCloseError(err, websocket.CloseGoingAway, websocket.CloseAbnormalClosure) {
				log.Printf("Spectrum WebSocket error: %v", err)
			}
			// For any error (including JSON parsing), close the connection
			// This is appropriate because we can't recover from a malformed message stream
			break
		}

		// Record message received in Prometheus
		if swsh.prometheusMetrics != nil {
			swsh.prometheusMetrics.RecordWSMessageReceived("spectrum")
		}

		// Update last active time
		swsh.sessions.TouchSession(session.ID)

		// Check rate limit for this UUID (skip ping messages)
		if msg.Type != "ping" && !swsh.rateLimiterManager.AllowSpectrumVFO(session.UserSessionID, session.VFO) {
			// Record rate limit error in Prometheus
			if swsh.prometheusMetrics != nil {
				swsh.prometheusMetrics.RecordRateLimitError("spectrum")
			}

			swsh.sendErrorWithStatus(conn, "Rate limit exceeded. Please slow down.", 429)
			continue // Don't close connection, just reject this command
		}

		// Handle message based on type
		switch msg.Type {
		case "reset":
			// Reset to full bandwidth view.
			// If the session currently has a private radiod channel, migrate it back
			// to the shared default channel via ReturnToSharedChannel().
			// If it is already on the shared channel (or already at defaults), just
			// acknowledge with a status message.
			defaultFreq := swsh.sessions.config.Spectrum.Default.CenterFrequency
			defaultBinBW := swsh.sessions.config.Spectrum.Default.BinBandwidth
			defaultBinCount := swsh.sessions.config.Spectrum.Default.BinCount

			if session.IsSharedSubscriber {
				// Already on the shared channel — nothing to migrate.
				// Update session params to defaults in case they drifted, then ack.
				if session.Frequency != defaultFreq || session.BinBandwidth != defaultBinBW || session.BinCount != defaultBinCount {
					if err := swsh.sessions.UpdateSpectrumSession(session.ID, defaultFreq, defaultBinBW, defaultBinCount); err != nil {
						swsh.sendError(conn, "Failed to reset spectrum: "+err.Error())
						continue
					}
				}
				swsh.sendStatus(conn, session)
			} else if session.Frequency == defaultFreq && session.BinBandwidth == defaultBinBW && session.BinCount == defaultBinCount {
				// Private channel but already at default params — migrate back to shared.
				if err := swsh.sessions.ReturnToSharedChannel(session.ID); err != nil {
					swsh.sendError(conn, "Failed to return to shared channel: "+err.Error())
					continue
				}
				swsh.sendStatus(conn, session)
			} else {
				// Private channel with non-default params — update params first, then migrate.
				if err := swsh.sessions.ReturnToSharedChannel(session.ID); err != nil {
					swsh.sendError(conn, "Failed to reset spectrum: "+err.Error())
					continue
				}
				swsh.sendStatus(conn, session)
			}

		case "zoom", "pan":
			// Update spectrum parameters (zoom changes bin_bw, pan changes frequency)
			//
			// One locked read of all three, so the geometry this request is
			// built on top of is a geometry the session actually had: these are
			// written under the session lock by UpdateSpectrumSession, which the
			// KiwiSDR bridge can call from another goroutine.
			curFreq, curBinBW, curBinCount, _ := session.spectrumIntent()
			newFreq := curFreq
			newBinBW := curBinBW
			newBinCount := curBinCount

			if msg.Frequency > 0 {
				// Enforce centre frequency within what this receiver covers
				rx := swsh.sessions.config.Receiver
				if msg.Frequency < rx.MinFreq() {
					log.Printf("Rejecting spectrum update: center frequency %d Hz < minimum %d Hz",
						msg.Frequency, rx.MinFreq())
					swsh.sendError(conn, fmt.Sprintf("Center frequency must be at least %.0f kHz",
						float64(rx.MinFreq())/1e3))
					continue
				}
				if msg.Frequency > rx.MaxFreq() {
					log.Printf("Rejecting spectrum update: center frequency %d Hz > maximum %d Hz",
						msg.Frequency, rx.MaxFreq())
					swsh.sendError(conn, fmt.Sprintf("Center frequency must be at most %.3f MHz",
						float64(rx.MaxFreq())/1e6))
					continue
				}
				newFreq = msg.Frequency
			}
			if msg.BinBandwidth > 0 {
				newBinBW = msg.BinBandwidth
			}

			// Smart zoom logic: dynamically adjust bin_count for deep zoom levels
			// Keep current behavior up to 256x zoom (bin_bw down to safe minimum)
			// Beyond that, reduce bin_count to allow deeper zooming
			session.mu.RLock()
			defaultBinCount := swsh.sessions.config.Spectrum.Default.BinCount
			currentBinCount := session.BinCount
			session.mu.RUnlock()

			// Radiod has constraints on valid sample rates (must be compatible with block rate).
			// From ka9q-radio src/spectrum.c (demod_spectrum), FFT mode:
			//   samprate_base = lcm(blockrate, L*blockrate/N)
			//   fft_size      = bin_count + 400/bin_bw, then searched upward until
			//                   goodchoice(fft_size) && (fft_size*bin_bw) % samprate_base == 0
			// For the RX888 config here (blocktime 20 ms, overlap 5): blockrate = 50 Hz and
			// the input bin spacing is 40 Hz, so samprate_base = lcm(50,40) = 200.
			//
			// Both hold at either sample rate, which is why this ladder does not move when
			// the receiver widens. L = samprate x blocktime and N = L x overlap/(overlap-1),
			// so the bin spacing samprate/N = 40 Hz at 64.8 Msps (L=1296000, N=1620000) and
			// at 129.6 Msps (L=2592000, N=3240000) alike. See RECEIVER_SPAN.md.
			//
			// Note radiod SEARCHES for a valid fft_size (up to 65536) rather than rejecting,
			// so most bin_bw values work. This ladder is deliberately more conservative than
			// radiod requires: it keeps zoom steps predictable and the UI in sync with what
			// the server will actually echo back.
			//
			// Worked examples at the UI zoom floor (10240 Hz span), all valid:
			//   512 bins @ 20 Hz/bin:  fft_size=540  (2²×3³×5), samprate=10800 ✓
			//  1024 bins @ 10 Hz/bin:  fft_size=1080 (2³×3³×5), samprate=10800 ✓
			//  2048 bins @  5 Hz/bin:  fft_size=2160 (2⁴×3³×5), samprate=10800 ✓
			//
			// If a combination is invalid, radiod's create_filter_output() fails and the
			// spectrum channel is closed (it logs "Try increasing bin_bw").
			const minSafeBinBW = 0.5         // Minimum safe bin_bw (radiod supports down to 0.5 Hz/bin)
			const maxBinBWForRestore = 200.0 // Above this, restore bin_count if reduced

			// Round bin_bw to nearest safe value
			safeBinBW := newBinBW
			if newBinBW < 0.75 {
				safeBinBW = 0.5
			} else if newBinBW < 1.5 {
				safeBinBW = 1
			} else if newBinBW < 3 {
				safeBinBW = 2
			} else if newBinBW < 7 {
				safeBinBW = 5
			} else if newBinBW < 15 {
				safeBinBW = 10
			} else if newBinBW < 35 {
				safeBinBW = 20
			} else if newBinBW < 75 {
				safeBinBW = 50
			} else if newBinBW < 150 {
				safeBinBW = 100
			} else if newBinBW < 250 {
				safeBinBW = 200
			} else if newBinBW < 400 {
				safeBinBW = 300
			} else if newBinBW < 750 {
				safeBinBW = 500
			} else if newBinBW < 1500 {
				safeBinBW = 1000
			} else if newBinBW < 3500 {
				safeBinBW = 2000
			} else if newBinBW < 7500 {
				safeBinBW = 5000
			} else {
				// For very large bin bandwidths (the full-span default — 29296.875 for
				// a 30 MHz receiver, and the same figure for a 60 MHz one at twice the
				// bin count) don't round: pass through as-is for the full-bandwidth view
				safeBinBW = newBinBW
			}

			// If user is trying to zoom deeper than min safe bin_bw, reduce bin_count instead.
			// Loop (not if) so a single request can drive bin_count all the way to 256 —
			// this makes "Max zoom" instant rather than requiring 3+ round-trips.
			if newBinBW < minSafeBinBW && currentBinCount > 256 {
				newBinCount = currentBinCount
				for newBinCount > 256 {
					newBinCount /= 2
				}
				if newBinCount < 256 {
					newBinCount = 256 // Minimum bin count
				}
				newBinBW = minSafeBinBW

			} else if newBinBW > maxBinBWForRestore && currentBinCount < defaultBinCount {
				// Zooming out: restore bin_count if it was reduced
				newBinCount = currentBinCount * 2
				if newBinCount > defaultBinCount {
					newBinCount = defaultBinCount
				}
				newBinBW = safeBinBW

			} else {
				// Normal zoom: use safe bin_bw value
				newBinBW = safeBinBW
			}

			// Only update if something changed — or if radiod is known not to
			// have taken the view the session already believes it has.
			//
			// That second half matters because commands to radiod can be lost
			// (see checkSpectrumParameterMismatch), and when one is, the session
			// holds a centre the channel never took.  A client re-asserting its
			// view then asks for exactly what the session already has, and
			// without this the request is answered with a status message and
			// nothing on the wire — so the one party in a position to notice the
			// view is wrong is told everything is fine.  v1's periodic settings
			// sync is exactly such a re-assert, and this is what makes it work.
			changed := newFreq != curFreq || newBinBW != curBinBW || newBinCount != curBinCount
			if changed || session.radiodContradicts(newFreq, newBinBW, newBinCount) {
				if err := swsh.sessions.UpdateSpectrumSession(session.ID, newFreq, newBinBW, newBinCount); err != nil {
					swsh.sendError(conn, "Failed to update spectrum: "+err.Error())
					continue
				}

				// Send updated status
				swsh.sendStatus(conn, session)
			} else {
				// State is already correct, accept request but don't send to radiod

				// Still send status to acknowledge the request
				swsh.sendStatus(conn, session)
			}

		case "set_rate":
			// Opt-in poll-rate reduction for private spectrum channels.
			// divisor=1 (or 0) restores full rate; divisor=N causes radiod to be polled
			// at 1/N the normal rate, so frames arrive on SpectrumChan at 1/N rate.
			// Maximum divisor is 8 (1 in every 8 ticks polled).
			//
			// Shared-channel subscribers: the shared SSRC is polled at the rate
			// sharedPollDivisor sets, server-side, and set_rate has no effect on it —
			// one channel serves every default-view client, so no one of them can be
			// allowed to set the pace. It applies as soon as a zoom or pan moves the
			// session onto a private channel.
			//
			// Frame-skip in streamSpectrum() has been removed — rate control is handled
			// entirely at the poll level, so every frame that arrives is forwarded.
			d := msg.Divisor
			if d < 1 {
				d = 1
			}
			if d > 8 {
				d = 8
			}
			// Store poll divisor (effective for private sessions; ignored for shared).
			// atomic.Int32 — safe to write from this goroutine, read by pollLoop.
			session.PollDivisor.Store(int32(d))
			swsh.sendStatus(conn, session)

		case "ping":
			// Keepalive
			swsh.sendMessage(conn, UserSpectrumServerMessage{Type: "pong"})

		case "get_status":
			swsh.sendStatus(conn, session)

		default:
			log.Printf("Unknown spectrum message type: %s", msg.Type)
		}
	}
}

// streamSpectrum streams spectrum data to the client
func (swsh *UserSpectrumWebSocketHandler) streamSpectrum(conn *wsConn, session *Session, done <-chan struct{}, state *spectrumState) {
	for {
		select {
		case <-done:
			return

		case <-session.Done:
			return

		case spectrumData, ok := <-session.SpectrumChan:
			if !ok {
				return
			}

			if DebugMode {
				// Calculate min/max/avg for debugging
				min, max, sum := float32(999), float32(-999), float32(0)
				for _, v := range spectrumData {
					if v < min {
						min = v
					}
					if v > max {
						max = v
					}
					sum += v
				}
				// Removed debug logging
			}

			// Binary mode with delta encoding - choose format based on state
			var err error
			if state.useV2 {
				err = swsh.sendSpectrumV2(conn, session, spectrumData, state)
			} else if state.useBinary8Mode {
				err = swsh.sendBinary8Spectrum(conn, session, spectrumData, state)
			} else {
				err = swsh.sendBinarySpectrum(conn, session, spectrumData, state)
			}

			if err != nil {
				log.Printf("Failed to send binary spectrum data: %v", err)
				return
			}

			// Record spectrum packet sent in Prometheus
			if swsh.prometheusMetrics != nil {
				swsh.prometheusMetrics.RecordSpectrumPacket()
				swsh.prometheusMetrics.RecordWSMessageSent("spectrum")
			}
		}
	}
}

// sendBinarySpectrum sends spectrum data in binary format (float32) with delta encoding
// Binary format:
// - Header (22 bytes):
//   - Magic: 0x53 0x50 0x45 0x43 (4 bytes) "SPEC"
//   - Version: 0x01 (1 byte)
//   - Flags: 0x01=full (float32), 0x02=delta (float32), 0x03=full (uint8), 0x04=delta (uint8) (1 byte)
//   - Timestamp: uint64 milliseconds (8 bytes)
//   - Frequency: uint64 Hz (8 bytes)
//
// - For full frame: all bins as float32 (binCount * 4 bytes)
// - For delta frame:
//   - ChangeCount: uint16 (2 bytes)
//   - Changes: array of [index: uint16, value: float32] (6 bytes each)
func (swsh *UserSpectrumWebSocketHandler) sendBinarySpectrum(conn *wsConn, session *Session, spectrumData []float32, state *spectrumState) error {
	// Get delta threshold from config (validated to be between 1.0 and 10.0 dB)
	deltaThreshold := swsh.sessions.config.Spectrum.DeltaThresholdDB

	// Read previous data with minimal lock time (RLock allows concurrent reads)
	state.mu.RLock()
	prevData := state.previousData
	needsResize := len(prevData) != len(spectrumData)
	state.mu.RUnlock()

	// Determine if we should send full or delta frame
	sendFullFrame := false
	if needsResize || len(prevData) == 0 {
		sendFullFrame = true
	}

	// Reuse the per-session changes scratch buffer (Fix 2: avoids per-frame heap allocation).
	// The buffer is grown as needed but never shrinks, so it stabilises at worst-case size.
	state.mu.Lock()
	if cap(state.changesBuf) < len(spectrumData) {
		state.changesBuf = make([]changeEntry, 0, len(spectrumData))
	}
	state.changesBuf = state.changesBuf[:0]
	state.mu.Unlock()

	if !sendFullFrame {
		for i := 0; i < len(spectrumData); i++ {
			diff := math.Abs(float64(spectrumData[i] - prevData[i]))
			if diff > deltaThreshold {
				state.changesBuf = append(state.changesBuf, changeEntry{
					index: uint16(i),
					value: spectrumData[i],
				})
			}
		}

		// If too many changes (>80% of bins), send full frame instead
		// More aggressive threshold for HF radio where small variations are normal
		if len(state.changesBuf) > (len(spectrumData)*4)/5 {
			sendFullFrame = true
		}
	}

	// GPS-synchronized timestamp in nanoseconds (consistent with audio timestamps)
	timestamp := time.Now().UnixNano()

	// Allocate packet directly — do NOT use sync.Pool here.
	// Pool buffers must not be sent to a buffered channel: the defer-based Put fires
	// when this function returns, before the writer goroutine has consumed the packet,
	// causing the pool to hand the same backing array to another goroutine (data
	// corruption) and preventing reuse (pool grows without bound).
	const headerSize = 22
	var packet []byte
	if sendFullFrame {
		packetSize := headerSize + len(spectrumData)*4
		packet = make([]byte, packetSize)

		// Magic
		packet[0] = 0x53 // 'S'
		packet[1] = 0x50 // 'P'
		packet[2] = 0x45 // 'E'
		packet[3] = 0x43 // 'C'

		// Version
		packet[4] = 0x01

		// Flags: 0x01 = full frame
		packet[5] = 0x01

		// Timestamp (8 bytes, little-endian)
		binary.LittleEndian.PutUint64(packet[6:14], uint64(timestamp))

		// Frequency (8 bytes, little-endian)
		binary.LittleEndian.PutUint64(packet[14:22], session.Frequency)

		// Spectrum data (float32 array)
		for i, val := range spectrumData {
			bits := math.Float32bits(val)
			binary.LittleEndian.PutUint32(packet[headerSize+i*4:headerSize+i*4+4], bits)
		}

		// Update previous data (lock only for write)
		state.mu.Lock()
		if needsResize {
			state.previousData = make([]float32, len(spectrumData))
		}
		copy(state.previousData, spectrumData)
		state.mu.Unlock()
	} else {
		changes := state.changesBuf
		changesSize := 2 + len(changes)*6 // changeCount (2 bytes) + changes
		packetSize := headerSize + changesSize
		packet = make([]byte, packetSize)

		// Magic
		packet[0] = 0x53 // 'S'
		packet[1] = 0x50 // 'P'
		packet[2] = 0x45 // 'E'
		packet[3] = 0x43 // 'C'

		// Version
		packet[4] = 0x01

		// Flags: 0x02 = delta frame
		packet[5] = 0x02

		// Timestamp (8 bytes, little-endian)
		binary.LittleEndian.PutUint64(packet[6:14], uint64(timestamp))

		// Frequency (8 bytes, little-endian)
		binary.LittleEndian.PutUint64(packet[14:22], session.Frequency)

		// Change count (2 bytes, little-endian)
		binary.LittleEndian.PutUint16(packet[headerSize:headerSize+2], uint16(len(changes)))

		// Changes array
		offset := headerSize + 2
		for _, ch := range changes {
			// Index (2 bytes, little-endian)
			binary.LittleEndian.PutUint16(packet[offset:offset+2], ch.index)
			// Value (4 bytes, float32, little-endian)
			bits := math.Float32bits(ch.value)
			binary.LittleEndian.PutUint32(packet[offset+2:offset+6], bits)
			offset += 6
		}

		// Update previous data with changes (lock only for write)
		state.mu.Lock()
		for _, ch := range changes {
			state.previousData[ch.index] = ch.value
		}
		state.mu.Unlock()
	}

	// Send via non-blocking buffered channel
	if !conn.writeSpectrumBinary(packet) {
		// Channel full - frame dropped (client too slow)
		// This is expected behavior to prevent blocking other users
	} else {
		// Track waterfall bytes sent in session (only if queued successfully)
		session.AddWaterfallBytes(uint64(len(packet)))
	}

	return nil
}

// sendBinary8Spectrum sends spectrum data in binary8 format (8-bit) with delta encoding
// Binary8 format:
// - Header (22 bytes): Same as binary format
//   - Magic: 0x53 0x50 0x45 0x43 (4 bytes) "SPEC"
//   - Version: 0x01 (1 byte)
//   - Flags: 0x03=full (uint8), 0x04=delta (uint8) (1 byte)
//   - Timestamp: uint64 milliseconds (8 bytes)
//   - Frequency: uint64 Hz (8 bytes)
//
// - For full frame: all bins as uint8 (binCount * 1 byte)
//   - uint8 value represents dBFS: 0 = -256 dB, 255 = -1 dB (or 0 dB clamped)
//
// - For delta frame:
//   - ChangeCount: uint16 (2 bytes)
//   - Changes: array of [index: uint16, value: uint8] (3 bytes each)
func (swsh *UserSpectrumWebSocketHandler) sendBinary8Spectrum(conn *wsConn, session *Session, spectrumData []float32, state *spectrumState) error {
	// Get delta threshold from config (validated to be between 1.0 and 10.0 dB)
	deltaThreshold := swsh.sessions.config.Spectrum.DeltaThresholdDB

	// Reuse per-session data8Buf for float32→uint8 conversion (Fix 3: avoids per-frame allocation).
	state.mu.Lock()
	if len(state.data8Buf) != len(spectrumData) {
		state.data8Buf = make([]uint8, len(spectrumData))
	}
	spectrumData8 := state.data8Buf
	state.mu.Unlock()

	// Convert float32 dBFS to uint8 (0 = -256 dB, 255 = -1 dB)
	for i, val := range spectrumData {
		// Clamp to range [-256, 0] and convert to [0, 255]
		dbValue := val
		if dbValue < -256 {
			dbValue = -256
		} else if dbValue > 0 {
			dbValue = 0
		}
		// Convert: -256 dB -> 0, 0 dB -> 255
		spectrumData8[i] = uint8(dbValue + 256)
	}

	// Read previous data with minimal lock time (RLock allows concurrent reads)
	state.mu.RLock()
	prevData8 := state.previousData8
	needsResize := len(prevData8) != len(spectrumData8)
	state.mu.RUnlock()

	// Determine if we should send full or delta frame
	sendFullFrame := false
	if needsResize || len(prevData8) == 0 {
		sendFullFrame = true
	}

	// Reuse the per-session changes8 scratch buffer (Fix 2: avoids per-frame heap allocation).
	state.mu.Lock()
	if cap(state.changes8Buf) < len(spectrumData8) {
		state.changes8Buf = make([]changeEntry8, 0, len(spectrumData8))
	}
	state.changes8Buf = state.changes8Buf[:0]
	state.mu.Unlock()

	if !sendFullFrame {
		for i := 0; i < len(spectrumData8); i++ {
			// Calculate difference in dB (convert back to compare)
			oldDB := float64(prevData8[i]) - 256
			newDB := float64(spectrumData8[i]) - 256
			diff := math.Abs(newDB - oldDB)

			if diff > deltaThreshold {
				state.changes8Buf = append(state.changes8Buf, changeEntry8{
					index: uint16(i),
					value: spectrumData8[i],
				})
			}
		}

		// If too many changes (>80% of bins), send full frame instead
		if len(state.changes8Buf) > (len(spectrumData8)*4)/5 {
			sendFullFrame = true
		}
	}

	// GPS-synchronized timestamp in nanoseconds (consistent with audio timestamps)
	timestamp := time.Now().UnixNano()

	// Allocate packet directly — do NOT use sync.Pool here (see sendBinarySpectrum comment).
	const headerSize = 22
	var packet []byte
	if sendFullFrame {
		// Full frame format (uint8)
		packetSize := headerSize + len(spectrumData8)
		packet = make([]byte, packetSize)

		// Magic
		packet[0] = 0x53 // 'S'
		packet[1] = 0x50 // 'P'
		packet[2] = 0x45 // 'E'
		packet[3] = 0x43 // 'C'

		// Version
		packet[4] = 0x01

		// Flags: 0x03 = full frame (uint8)
		packet[5] = 0x03

		// Timestamp (8 bytes, little-endian)
		binary.LittleEndian.PutUint64(packet[6:14], uint64(timestamp))

		// Frequency (8 bytes, little-endian)
		binary.LittleEndian.PutUint64(packet[14:22], session.Frequency)

		// Spectrum data (uint8 array)
		copy(packet[headerSize:], spectrumData8)

		// Update previous data (lock only for write)
		state.mu.Lock()
		if needsResize {
			state.previousData8 = make([]uint8, len(spectrumData8))
		}
		copy(state.previousData8, spectrumData8)
		state.mu.Unlock()
	} else {
		// Delta frame format (uint8)
		changes := state.changes8Buf
		changesSize := 2 + len(changes)*3 // changeCount (2 bytes) + changes (3 bytes each)
		packetSize := headerSize + changesSize
		packet = make([]byte, packetSize)

		// Magic
		packet[0] = 0x53 // 'S'
		packet[1] = 0x50 // 'P'
		packet[2] = 0x45 // 'E'
		packet[3] = 0x43 // 'C'

		// Version
		packet[4] = 0x01

		// Flags: 0x04 = delta frame (uint8)
		packet[5] = 0x04

		// Timestamp (8 bytes, little-endian)
		binary.LittleEndian.PutUint64(packet[6:14], uint64(timestamp))

		// Frequency (8 bytes, little-endian)
		binary.LittleEndian.PutUint64(packet[14:22], session.Frequency)

		// Change count (2 bytes, little-endian)
		binary.LittleEndian.PutUint16(packet[headerSize:headerSize+2], uint16(len(changes)))

		// Changes array
		offset := headerSize + 2
		for _, ch := range changes {
			// Index (2 bytes, little-endian)
			binary.LittleEndian.PutUint16(packet[offset:offset+2], ch.index)
			// Value (1 byte, uint8)
			packet[offset+2] = ch.value
			offset += 3
		}

		// Update previous data with changes (lock only for write)
		state.mu.Lock()
		for _, ch := range changes {
			state.previousData8[ch.index] = ch.value
		}
		state.mu.Unlock()
	}

	// Send via non-blocking buffered channel
	if !conn.writeSpectrumBinary(packet) {
		// Channel full - frame dropped (client too slow)
		// This is expected behavior to prevent blocking other users
	} else {
		// Track waterfall bytes sent in session (only if queued successfully)
		session.AddWaterfallBytes(uint64(len(packet)))
	}

	return nil
}

// sendStatus sends current session status to client
// Sends as "config" message to match what spectrum-display.js expects
func (swsh *UserSpectrumWebSocketHandler) sendStatus(conn *wsConn, session *Session) error {
	session.mu.RLock()
	totalBandwidth := float64(session.BinCount) * session.BinBandwidth

	// Server-wide defaults (spectrum.bin_count). The client needs these to size
	// band-button zooms consistently: session.BinCount can be reduced by the
	// deep-zoom path, so it is not a reliable stand-in for the configured value.
	def := swsh.sessions.config.Spectrum.Default

	// Create message matching the format spectrum-display.js expects
	// It looks for: centerFreq, binCount, binBandwidth, totalBandwidth
	msg := map[string]interface{}{
		"type":                "config",
		"centerFreq":          session.Frequency, // JavaScript expects centerFreq (camelCase)
		"binCount":            session.BinCount,
		"binBandwidth":        session.BinBandwidth,
		"totalBandwidth":      totalBandwidth,
		"sessionId":           session.ID,
		"defaultBinCount":     def.BinCount,
		"defaultBinBandwidth": def.BinBandwidth,
	}
	session.mu.RUnlock()

	conn.setWriteDeadline(time.Now().Add(10 * time.Second))
	return conn.writeJSONCompressed(msg)
}

// sendError sends an error message to the client
func (swsh *UserSpectrumWebSocketHandler) sendError(conn *wsConn, errMsg string) error {
	return swsh.sendErrorWithStatus(conn, errMsg, 0)
}

// sendErrorWithStatus sends an error message with a status code to the client
func (swsh *UserSpectrumWebSocketHandler) sendErrorWithStatus(conn *wsConn, errMsg string, status int) error {
	msg := UserSpectrumServerMessage{
		Type:   "error",
		Error:  errMsg,
		Status: status,
	}
	return swsh.sendMessage(conn, msg)
}

// sendMessage sends a message to the client
func (swsh *UserSpectrumWebSocketHandler) sendMessage(conn *wsConn, msg UserSpectrumServerMessage) error {
	conn.setWriteDeadline(time.Now().Add(10 * time.Second))
	err := conn.writeJSONCompressed(msg)

	// Record message sent in Prometheus (for non-spectrum messages)
	if err == nil && swsh.prometheusMetrics != nil && msg.Type != "spectrum" {
		swsh.prometheusMetrics.RecordWSMessageSent(msg.Type)
	}

	return err
}

// Helper function to convert spectrum data to JSON-friendly format
func spectrumToJSON(data []float32) string {
	bytes, _ := json.Marshal(data)
	return string(bytes)
}
