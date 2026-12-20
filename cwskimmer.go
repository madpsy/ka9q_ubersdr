package main

import (
	"fmt"
	"log"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// cwSpotClass sorts a skimmer spot by what the station was doing, from its
// comment or the feed's spot_type: "CQ" (calling CQ), "DE" (signing its call)
// or "" for anything else (heard in a QSO, a beacon).  The mode word the
// telnet client keeps after the type ("CQ RTTY") does not change the class.
//
// Repeats are held back per class, not per call: the CW spot UIs offer CQ, or
// CQ and DE, so a station's CQ must not be swallowed because it was heard
// working somebody a minute before.
func cwSpotClass(comment string) string {
	fields := strings.Fields(comment)
	if len(fields) == 0 {
		return ""
	}
	switch w := strings.ToUpper(fields[0]); w {
	case "CQ", "DE":
		return w
	}
	return ""
}

// CWSkimmerSpot represents a CW spot from the skimmer
type CWSkimmerSpot struct {
	Frequency float64   `json:"frequency"` // Frequency in Hz
	DXCall    string    `json:"dx_call"`   // Callsign being spotted
	Spotter   string    `json:"spotter"`   // Skimmer callsign
	SNR       int       `json:"snr"`       // Signal strength in dB
	WPM       int       `json:"wpm"`       // Speed in WPM (CW) or BPS (RTTY)
	Mode      string    `json:"mode"`      // "CW" or "RTTY"
	Comment   string    `json:"comment"`   // Additional info (CQ, DE, etc.)
	Time      time.Time `json:"time"`      // Spot timestamp
	Band      string    `json:"band"`      // Amateur radio band

	// CTY enrichment (same as decoder spots)
	Country     string   `json:"country"`
	CountryCode string   `json:"country_code"` // ISO 3166-1 alpha-2
	CQZone      int      `json:"cq_zone"`
	ITUZone     int      `json:"itu_zone"`
	Continent   string   `json:"continent"`
	Latitude    float64  `json:"latitude"`
	Longitude   float64  `json:"longitude"`
	DistanceKm  *float64 `json:"distance_km,omitempty"`
	BearingDeg  *float64 `json:"bearing_deg,omitempty"`

	// QRZ enrichment (only populated when callsign lookup is enabled and the
	// lookup succeeds; keys match the public /api/lookup endpoint)
	Name  string `json:"name_fmt,omitempty"` // Operator name (QRZ name_fmt)
	State string `json:"state,omitempty"`    // State/region (QRZ)
	Grid  string `json:"grid,omitempty"`     // Maidenhead grid square (QRZ)

	// GeoLoc is QRZ's own account of where Latitude/Longitude came from:
	// "user", "geocode", "grid", "zip", "state", "dxcc" or "none".  Passed
	// through so consumers can judge how much to trust the position — QRZ
	// returns coordinates for nearly every callsign, so their presence says
	// nothing about their accuracy.
	GeoLoc string `json:"geoloc,omitempty"`

	// Timezone is the IANA name at the QRZ position, set only when GeoLoc is
	// precise enough to trust it (see qrzGeoLocIsPrecise).  Absent for
	// CTY-centroid spots and for QRZ records positioned by state or DXCC
	// centre, so its presence means the local time really is the operator's.
	Timezone string `json:"tz_iana,omitempty"`

	// LocSource records where Latitude/Longitude came from: "qrz" for a real
	// per-operator position from the callsign lookup, or "cty" for the DXCC
	// entity/prefix centroid. Consumers (maps in particular) need this because
	// a centroid stacks every station in a country on one point and must be
	// jittered, whereas a QRZ position is accurate and must not be.
	LocSource string `json:"loc_source,omitempty"`
}

// CWSkimmerClient manages connection to a CW Skimmer server
type CWSkimmerClient struct {
	config *CWSkimmerConfig
	// maxFrequency is the top of the receiver's range; spots above it cannot be
	// tuned so they are discarded rather than shown (see receiver_span.go).
	maxFrequency      uint64
	conn              atomic.Value // stores net.Conn
	mu                sync.RWMutex // Only for handlers, lastActivityTime, lastSpotTime
	connected         atomic.Bool  // Atomic for lock-free access
	stopChan          chan struct{}
	restartChan       chan struct{} // Signal to restart worker goroutine
	lastActivityTime  time.Time     // For monitoring only
	lastSpotTime      time.Time     // Time when last actual CW spot was received
	spotHandlers      []func(CWSkimmerSpot)
	messageHandlers   []func(string)
	spotsLogger       *CWSkimmerSpotsLogger
	pskReporter       *PSKReporter
	ctyDatabase       *CTYDatabase
	receiverLat       float64
	receiverLon       float64
	prometheusMetrics *PrometheusMetrics
	metrics           *CWSkimmerMetrics
	// feedOnly is set while the skimmer's feed is on: CW spots then come from
	// the feed alone, and the telnet connection is held off even with
	// cwskimmer.yaml enabled (see SetFeedOnly).  It changes without a restart.
	feedOnly atomic.Bool
}

// NewCWSkimmerClient creates a new CW Skimmer client
func NewCWSkimmerClient(config *CWSkimmerConfig, ctyDatabase *CTYDatabase, receiverLat, receiverLon float64, maxFrequency uint64) *CWSkimmerClient {
	return &CWSkimmerClient{
		config:          config,
		maxFrequency:    maxFrequency,
		stopChan:        make(chan struct{}),
		restartChan:     make(chan struct{}, 1), // Buffered to prevent blocking
		spotHandlers:    make([]func(CWSkimmerSpot), 0),
		messageHandlers: make([]func(string), 0),
		ctyDatabase:     ctyDatabase,
		receiverLat:     receiverLat,
		receiverLon:     receiverLon,
	}
}

// SetFeedOnly makes the skimmer's feed this client's only source of spots, or
// stops doing so.  While on, no telnet connection is made, whatever
// cwskimmer.yaml says: two sources would spot every station twice, with
// copies that differ in time (the telnet client stamps its own) and frequency
// (telnet gives 100 Hz), so nothing downstream could tell them apart.  It
// may be changed while running: on closes a telnet connection that is open,
// off lets it connect again.
func (c *CWSkimmerClient) SetFeedOnly(on bool) {
	if c == nil {
		return
	}
	if c.feedOnly.Swap(on) == on {
		return
	}
	if on {
		if c.config != nil && c.config.Enabled {
			log.Println("CW Skimmer: telnet connection paused: CW spots come from the skimmer feed alone")
		}
		c.disconnect()
	} else if c.config != nil && c.config.Enabled {
		log.Println("CW Skimmer: skimmer feed off, telnet connection resuming")
	}
}

// FeedOnly reports whether the skimmer's feed is this client's only source
// (see SetFeedOnly).  Safe on nil.
func (c *CWSkimmerClient) FeedOnly() bool {
	return c != nil && c.feedOnly.Load()
}

// SetSpotsLogger sets the spots logger for CSV logging
func (c *CWSkimmerClient) SetSpotsLogger(logger *CWSkimmerSpotsLogger) {
	c.spotsLogger = logger
}

// SetPSKReporter sets the PSKReporter instance for spot uploads
func (c *CWSkimmerClient) SetPSKReporter(psk *PSKReporter) {
	c.pskReporter = psk
}

// SetPrometheusMetrics sets the Prometheus metrics instance
func (c *CWSkimmerClient) SetPrometheusMetrics(pm *PrometheusMetrics) {
	c.prometheusMetrics = pm
}

// SetMetrics sets the metrics tracker instance
func (c *CWSkimmerClient) SetMetrics(m *CWSkimmerMetrics) {
	c.metrics = m
}

// Start begins the CW Skimmer client with supervisor pattern
func (c *CWSkimmerClient) Start() error {
	if !c.config.Enabled {
		log.Println("CW Skimmer: telnet client disabled in configuration")
		return nil
	}

	if c.config.Host == "" {
		return fmt.Errorf("CW Skimmer host not configured")
	}

	if c.config.Callsign == "" {
		return fmt.Errorf("CW Skimmer callsign not configured")
	}

	log.Printf("CW Skimmer: Starting client for %s:%d", c.config.Host, c.config.Port)
	if c.feedOnly.Load() {
		log.Println("CW Skimmer: telnet connection paused: CW spots come from the skimmer feed alone")
	}

	// Start supervisor goroutine that manages worker lifecycle
	go c.supervisorLoop()

	return nil
}

// Stop gracefully stops the CW Skimmer client
func (c *CWSkimmerClient) Stop() {
	log.Println("CW Skimmer: Stopping client")
	close(c.stopChan)

	if conn := c.conn.Load(); conn != nil {
		conn.(net.Conn).Close()
	}
}

// IsConnected returns whether the client is currently connected
func (c *CWSkimmerClient) IsConnected() bool {
	return c.connected.Load()
}

// OnSpot registers a handler for CW spots
func (c *CWSkimmerClient) OnSpot(handler func(CWSkimmerSpot)) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.spotHandlers = append(c.spotHandlers, handler)
}

// OnMessage registers a handler for skimmer messages
func (c *CWSkimmerClient) OnMessage(handler func(string)) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.messageHandlers = append(c.messageHandlers, handler)
}

// supervisorLoop manages worker goroutine lifecycle with automatic restart
func (c *CWSkimmerClient) supervisorLoop() {
	log.Println("CW Skimmer: Supervisor started")

	// Start initial worker
	go c.connectionWorker()

	for {
		select {
		case <-c.stopChan:
			log.Println("CW Skimmer: Supervisor stopped")
			return
		case <-c.restartChan:
			// Worker exited, restart immediately
			log.Println("CW Skimmer: Worker exited, restarting immediately")
			go c.connectionWorker()
		}
	}
}

// connectionWorker handles a single connection session
func (c *CWSkimmerClient) connectionWorker() {
	// Signal supervisor when this worker exits
	defer func() {
		log.Println("CW Skimmer: Worker goroutine exiting")

		// Ensure we're fully disconnected
		if c.connected.Load() {
			log.Println("CW Skimmer: Worker exit with connection still marked as connected, forcing cleanup")
			c.connected.Store(false)
		}

		// Signal restart with timeout protection
		select {
		case c.restartChan <- struct{}{}:
			log.Println("CW Skimmer: Successfully signaled supervisor for restart")
		case <-time.After(1 * time.Second):
			log.Println("CW Skimmer: WARNING: Failed to signal restart (timeout)")
		}
	}()

	// Held off while the skimmer feed is on (see SetFeedOnly).
	if !c.waitWhileFeedOnly() {
		return
	}

	log.Println("CW Skimmer: Worker attempting connection...")
	if err := c.connect(); err != nil {
		log.Printf("CW Skimmer: Connection failed: %v", err)
		time.Sleep(5 * time.Second) // Back off before restart
		return                      // Exit worker, supervisor will restart
	}
	// The feed came on while connecting: SetFeedOnly found nothing to close.
	if c.feedOnly.Load() {
		c.disconnect()
		return
	}

	// Connection succeeded, handle it until disconnect
	log.Println("CW Skimmer: Connection successful, entering message handler")
	c.handleConnection()
	log.Println("CW Skimmer: Message handler exited")
	// Worker exits here, supervisor will restart
}

// feedOnlyPoll is how often a worker held off by the skimmer feed looks again.
const feedOnlyPoll = time.Second

// waitWhileFeedOnly returns once the skimmer feed is off, true, or once the
// client is stopped, false.
func (c *CWSkimmerClient) waitWhileFeedOnly() bool {
	for c.feedOnly.Load() {
		select {
		case <-c.stopChan:
			return false
		case <-time.After(feedOnlyPoll):
		}
	}
	return true
}

// connect establishes a connection to the CW Skimmer server
func (c *CWSkimmerClient) connect() error {
	addr := net.JoinHostPort(c.config.Host, fmt.Sprint(c.config.Port))
	log.Printf("CW Skimmer: Connecting to %s (timeout: 10s)", addr)

	// Use 10 second timeout for connection
	conn, err := net.DialTimeout("tcp", addr, 10*time.Second)
	if err != nil {
		return fmt.Errorf("failed to connect: %w", err)
	}

	c.conn.Store(conn)
	c.connected.Store(true)

	c.mu.Lock()
	c.lastActivityTime = time.Now()
	c.mu.Unlock()

	log.Printf("CW Skimmer: TCP connection established to %s", addr)

	// Perform login with timeout
	loginDone := make(chan error, 1)
	go func() {
		loginDone <- c.login()
	}()

	select {
	case err := <-loginDone:
		if err != nil {
			c.disconnect()
			return fmt.Errorf("login failed: %w", err)
		}
		log.Println("CW Skimmer: Login successful")
		return nil
	case <-time.After(10 * time.Second):
		c.disconnect()
		return fmt.Errorf("login timeout after 10 seconds")
	}
}

// disconnect closes the connection - simple and atomic
func (c *CWSkimmerClient) disconnect() {
	log.Println("CW Skimmer: disconnect() called")

	if !c.connected.Load() {
		log.Println("CW Skimmer: Already disconnected")
		return
	}

	log.Println("CW Skimmer: Disconnecting...")
	c.connected.Store(false)

	// Close the socket
	if conn := c.conn.Load(); conn != nil {
		log.Println("CW Skimmer: Closing socket")
		conn.(net.Conn).Close()
		// Don't store nil - atomic.Value doesn't allow it
	}

	log.Println("CW Skimmer: Disconnected")
}

// login performs the login sequence using raw reads
func (c *CWSkimmerClient) login() error {
	conn := c.conn.Load()
	if conn == nil {
		return fmt.Errorf("not connected")
	}

	netConn := conn.(net.Conn)

	// Read banner
	netConn.SetReadDeadline(time.Now().Add(5 * time.Second))
	buf := make([]byte, 4096)
	n, err := netConn.Read(buf)
	if err != nil {
		return fmt.Errorf("failed to read banner: %w", err)
	}
	banner := string(buf[:n])
	log.Printf("CW Skimmer: << %s", strings.TrimSpace(banner))

	// Send callsign
	if err := c.writeLine(c.config.Callsign); err != nil {
		return err
	}
	log.Printf("CW Skimmer: >> %s", c.config.Callsign)

	// Read welcome messages
	netConn.SetReadDeadline(time.Now().Add(5 * time.Second))
	n, err = netConn.Read(buf)
	if err != nil {
		return fmt.Errorf("failed to read welcome: %w", err)
	}
	welcome := string(buf[:n])
	lines := strings.Split(welcome, "\n")
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line != "" {
			log.Printf("CW Skimmer: << %s", line)
		}
	}

	log.Println("CW Skimmer: Login completed")

	// Update last activity time
	c.mu.Lock()
	c.lastActivityTime = time.Now()
	c.mu.Unlock()

	// Clear the read deadline from login - handleConnection will set its own
	netConn.SetReadDeadline(time.Time{})
	log.Println("CW Skimmer: Cleared read deadline after login")

	return nil
}

// handleConnection reads and processes messages from the skimmer using raw reads
func (c *CWSkimmerClient) handleConnection() {
	defer log.Println("CW Skimmer: handleConnection() exiting")

	log.Println("CW Skimmer: handleConnection() started")

	// Get connection ONCE at start to avoid race conditions
	conn := c.conn.Load()
	if conn == nil {
		log.Println("CW Skimmer: No connection available")
		return
	}
	netConn := conn.(net.Conn)

	// Set read timeout to 15 minutes - if no data for 15 minutes, connection is dead
	readTimeout := 15 * time.Minute
	log.Printf("CW Skimmer: Read timeout set to %v", readTimeout)

	// Buffer for reading data
	buf := make([]byte, 4096)
	var lineBuffer string

	lastDebugLog := time.Now()
	lastReadLog := time.Now()
	spotCount := 0
	readCount := 0

	for {
		// Check if we're still connected (lock-free atomic check)
		if !c.connected.Load() {
			log.Println("CW Skimmer: Connection closed, exiting handler")
			return
		}

		// Set deadline before each read (use cached netConn)
		deadline := time.Now().Add(readTimeout)
		if err := netConn.SetReadDeadline(deadline); err != nil {
			log.Printf("CW Skimmer: Cannot set read deadline: %v", err)
			c.disconnect()
			return
		}

		// Log if we haven't read anything in 30 seconds (diagnostic)
		if time.Since(lastReadLog) > 30*time.Second {
			log.Printf("CW Skimmer: DEBUG - Waiting for data, last read %v ago, %d reads, %d spots",
				time.Since(lastReadLog), readCount, spotCount)
			lastReadLog = time.Now()
		}

		// Read from connection (use cached netConn)
		n, err := netConn.Read(buf)
		readCount++
		lastReadLog = time.Now()

		if err != nil {
			// Check if it's a timeout error
			if netErr, ok := err.(net.Error); ok && netErr.Timeout() {
				c.mu.RLock()
				lastActivity := c.lastActivityTime
				c.mu.RUnlock()
				log.Printf("CW Skimmer: Read timeout after %v idle (triggering reconnect)", time.Since(lastActivity))
			} else {
				c.mu.RLock()
				lastActivity := c.lastActivityTime
				c.mu.RUnlock()
				log.Printf("CW Skimmer: Read error after %v idle: %v (type: %T)", time.Since(lastActivity), err, err)
			}
			c.disconnect()
			return
		}

		if n == 0 {
			c.mu.RLock()
			lastActivity := c.lastActivityTime
			c.mu.RUnlock()
			log.Printf("CW Skimmer: Read 0 bytes (EOF) after %v idle", time.Since(lastActivity))
			c.disconnect()
			return
		}

		// Add to line buffer and process complete lines
		lineBuffer += string(buf[:n])

		// Process all complete lines (ending with \n)
		for {
			idx := strings.IndexByte(lineBuffer, '\n')
			if idx == -1 {
				break // No complete line yet
			}

			// Extract line (remove \r\n or \n)
			line := lineBuffer[:idx]
			lineBuffer = lineBuffer[idx+1:]
			line = strings.TrimRight(line, "\r")
			line = strings.TrimSpace(line)

			if line != "" {
				// Log non-spot messages only (spots are too noisy)
				if !strings.HasPrefix(line, "DX de ") {
					log.Printf("CW Skimmer: << %s", line)
				}

				// Update last activity time and last spot time if this is a spot
				now := time.Now()
				isSpot := strings.HasPrefix(line, "DX de ")

				c.mu.Lock()
				c.lastActivityTime = now
				if isSpot {
					c.lastSpotTime = now
				}
				c.mu.Unlock()

				// Copy handlers BEFORE calling processLine to avoid lock contention
				c.mu.RLock()
				spotHandlers := make([]func(CWSkimmerSpot), len(c.spotHandlers))
				copy(spotHandlers, c.spotHandlers)
				messageHandlers := make([]func(string), len(c.messageHandlers))
				copy(messageHandlers, c.messageHandlers)
				c.mu.RUnlock()

				// Process line with handlers (no locks will be acquired in processLine)
				c.processLine(line, spotHandlers, messageHandlers)

				// Log periodic health check (every 100 spots or 5 minutes)
				if strings.HasPrefix(line, "DX de ") {
					spotCount++
					if spotCount%100 == 0 || time.Since(lastDebugLog) > 5*time.Minute {
						log.Printf("CW Skimmer: Health check - %d spots received, last activity %v ago",
							spotCount, time.Since(now))
						lastDebugLog = now
					}
				}
			}
		}
	}
}

// writeLine writes a line to the connection
func (c *CWSkimmerClient) writeLine(line string) error {
	conn := c.conn.Load()
	if conn == nil {
		return fmt.Errorf("not connected")
	}

	netConn := conn.(net.Conn)
	netConn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	_, err := fmt.Fprintf(netConn, "%s\r\n", line)
	return err
}

// processLine processes a line from the skimmer
// Handlers are passed as parameters to avoid any lock acquisition in this function
// ALL operations are async to prevent blocking the main read loop
func (c *CWSkimmerClient) processLine(line string, spotHandlers []func(CWSkimmerSpot), messageHandlers []func(string)) {
	// Skip empty lines
	if line == "" {
		return
	}

	// Try to parse as CW spot
	if spot, ok := c.parseCWSpot(line); ok {
		// Filter spots to what this receiver can actually tune
		if spot.Frequency <= 0 || (c.maxFrequency > 0 && spot.Frequency > float64(c.maxFrequency)) {
			// Silently discard spots the receiver cannot reach
			return
		}

		// Note: lastSpotTime is now updated by the caller before calling processLine
		// This avoids any lock acquisition in this function

		// Enrich and dispatch in a goroutine so the main read loop is never
		// blocked. enrichSpot may perform a network callsign lookup (QRZ) when
		// callsign_lookup_enabled is set, so it must not run inline.
		go func(spot CWSkimmerSpot) {
			// Enrich with CTY data, optionally overriding the location with a
			// precise callsign-lookup result (no locks held).
			c.enrichSpot(&spot)

			// Metrics, the spots store and the handlers
			c.deliverSpot(spot, spotHandlers)

			// Submit to PSKReporter
			if c.config.PSKReporterEnabled && c.pskReporter != nil {
				if err := c.submitToPSKReporter(&spot); err != nil {
					log.Printf("CW Skimmer: Failed to submit to PSKReporter: %v", err)
				}
			}
		}(spot)
	} else {
		// Call message handlers for non-spot lines (handlers already copied by caller)
		for _, handler := range messageHandlers {
			go handler(line)
		}
	}
}

// deliverSpot hands one spot to everything that stores or shows it: the
// metrics, the spots store, and the spot handlers (WebSocket, SSE, MQTT,
// notifications).  Reporting is not part of it: only spots from the telnet
// connection go to PSK Reporter, after this.
func (c *CWSkimmerClient) deliverSpot(spot CWSkimmerSpot, spotHandlers []func(CWSkimmerSpot)) {
	if c.metrics != nil {
		go c.metrics.RecordSpot(spot.Band, spot.DXCall, spot.WPM)
	}

	// Log to the store (already queues to a channel internally)
	if c.config.SpotsLogEnabled && c.spotsLogger != nil {
		if err := c.spotsLogger.LogSpot(&spot); err != nil {
			log.Printf("CW Skimmer: Failed to log spot: %v", err)
		}
	}

	for _, handler := range spotHandlers {
		go handler(spot)
	}
}

// IngestSpot delivers a spot made elsewhere (the skimmer's feed) as one from
// the telnet connection is delivered.  It arrives enriched (country, position,
// distance, QRZ) so it is not looked up again, and it is never reported to
// PSK Reporter: whoever spotted it reports it.
func (c *CWSkimmerClient) IngestSpot(spot CWSkimmerSpot) {
	if c == nil {
		return
	}
	if spot.Frequency <= 0 || (c.maxFrequency > 0 && spot.Frequency > float64(c.maxFrequency)) {
		return // the receiver cannot tune it
	}
	now := time.Now()
	c.mu.Lock()
	c.lastActivityTime = now
	c.lastSpotTime = now
	spotHandlers := make([]func(CWSkimmerSpot), len(c.spotHandlers))
	copy(spotHandlers, c.spotHandlers)
	c.mu.Unlock()
	c.deliverSpot(spot, spotHandlers)
}

// TelnetEnabled reports whether this client connects to a CW Skimmer server
// of its own (cwskimmer.yaml enabled, and the skimmer feed off).  When it
// does not, it only delivers ingested spots, and has no connection to be
// healthy or not.
func (c *CWSkimmerClient) TelnetEnabled() bool {
	return c != nil && c.config != nil && c.config.Enabled && !c.feedOnly.Load()
}

// parseCWSpot attempts to parse a CW spot from a line
// Format: DX de <SPOTTER>: <FREQ> <CALL> <SNR> dB <WPM> WPM <COMMENT> <TIME>Z
// Example: DX de MM3NDH-#:   3537.3  SM4SEF         12 dB  19 WPM  CQ            0724Z
func (c *CWSkimmerClient) parseCWSpot(line string) (CWSkimmerSpot, bool) {
	// Check if line starts with "DX de"
	if !strings.HasPrefix(line, "DX de ") {
		return CWSkimmerSpot{}, false
	}

	spot := CWSkimmerSpot{
		Time: time.Now().UTC(),
	}

	// Remove "DX de " prefix
	line = strings.TrimPrefix(line, "DX de ")

	// Split by colon to get spotter
	parts := strings.SplitN(line, ":", 2)
	if len(parts) != 2 {
		return CWSkimmerSpot{}, false
	}

	// Extract spotter callsign and remove prompt suffix (e.g., "-#")
	spotter := strings.TrimSpace(parts[0])
	// Remove prompt suffix if present (e.g., "MM3NDH-#" -> "MM3NDH")
	if idx := strings.LastIndex(spotter, "-"); idx > 0 {
		// Check if what follows the dash is a single character (prompt indicator)
		suffix := spotter[idx+1:]
		if len(suffix) == 1 {
			spotter = spotter[:idx]
		}
	}
	spot.Spotter = spotter
	line = strings.TrimSpace(parts[1])

	// Parse frequency and rest
	fields := strings.Fields(line)
	if len(fields) < 6 { // Need at least: freq, call, snr, "dB", wpm, "WPM"
		return CWSkimmerSpot{}, false
	}

	// Parse frequency (in kHz, convert to Hz)
	var freqKHz float64
	if _, err := fmt.Sscanf(fields[0], "%f", &freqKHz); err != nil {
		return CWSkimmerSpot{}, false
	}
	spot.Frequency = freqKHz * 1000 // Convert kHz to Hz

	// Calculate band from frequency
	spot.Band = frequencyToBand(spot.Frequency)

	// DX callsign
	spot.DXCall = fields[1]

	// Parse SNR (should be followed by "dB")
	if len(fields) < 4 || fields[3] != "dB" {
		return CWSkimmerSpot{}, false
	}
	if _, err := fmt.Sscanf(fields[2], "%d", &spot.SNR); err != nil {
		return CWSkimmerSpot{}, false
	}

	// Parse speed (WPM for CW, BPS for RTTY) and determine mode from unit token
	if len(fields) < 6 {
		return CWSkimmerSpot{}, false
	}
	switch fields[5] {
	case "WPM":
		spot.Mode = "CW"
	case "BPS":
		spot.Mode = "RTTY"
	default:
		return CWSkimmerSpot{}, false
	}
	if _, err := fmt.Sscanf(fields[4], "%d", &spot.WPM); err != nil {
		return CWSkimmerSpot{}, false
	}

	// Rest is comment (if any) - strip only the trailing time token (ends with Z)
	// The mode word (e.g. "RTTY") is kept in the comment so log readers can distinguish modes
	// without a schema change: CW spots get "CQ"/"DE", RTTY spots get "CQ RTTY"/"DE RTTY"
	if len(fields) > 6 {
		remainingFields := fields[6:]
		// Remove trailing time token if present (ends with Z, e.g. "1649Z")
		if len(remainingFields) > 0 && strings.HasSuffix(remainingFields[len(remainingFields)-1], "Z") {
			remainingFields = remainingFields[:len(remainingFields)-1]
		}
		spot.Comment = strings.TrimSpace(strings.Join(remainingFields, " "))
	}

	return spot, true
}

// enrichSpot enriches a spot with country/zone data, coordinates, and
// distance/bearing.
//
// Country, zones and continent always come from the CTY database. Coordinates
// default to the CTY entity/prefix centroid, but when callsign_lookup_enabled
// is set and a callsign lookup provider (e.g. QRZ.com) returns a record with
// real coordinates, those are used instead — they reflect the operator's
// actual location rather than the country centre. Lookup failures fall back
// silently to the CTY coordinates.
//
// May perform a network call (the callsign lookup); callers must run it off
// the main read loop.
func (c *CWSkimmerClient) enrichSpot(spot *CWSkimmerSpot) {
	if c.ctyDatabase == nil {
		return
	}

	// Lookup callsign in CTY database
	info := c.ctyDatabase.LookupCallsignFull(spot.DXCall)
	if info != nil {
		spot.Country = info.Country
		spot.CountryCode = info.CountryCode
		spot.CQZone = info.CQZone
		spot.ITUZone = info.ITUZone
		spot.Continent = info.Continent

		// Set latitude and longitude from CTY database
		// CTY parser already converts to standard format (+ for East, - for West)
		spot.Latitude = info.Latitude
		spot.Longitude = info.Longitude
		if spot.Latitude != 0 || spot.Longitude != 0 {
			spot.LocSource = "cty"
		}
	}

	// Optionally override the location with a precise callsign-lookup result.
	// globalQRZService is non-nil only when lookup_services is enabled and the
	// QRZ provider is configured. The lookup is cache-first (repeat callsigns
	// are free); the service caps outbound concurrency and caches not-found
	// results internally.
	if c.config.CallsignLookupEnabled && globalQRZService != nil {
		if qrz, err := globalQRZService.LookupFrom(qrzSourceCWSkimmer, spot.DXCall); err == nil && qrz != nil {
			if qrz.Lat != 0 || qrz.Lon != 0 {
				spot.Latitude = qrz.Lat
				spot.Longitude = qrz.Lon
				// Only now is the position a real per-operator one. A QRZ hit
				// without coordinates leaves the CTY centroid in place, so
				// LocSource must stay "cty".
				spot.LocSource = "qrz"
			}
			spot.Name = qrz.NameFmt
			spot.State = qrz.State
			spot.Grid = qrz.Grid
			spot.GeoLoc = qrz.GeoLoc
			// Already resolved and cached with the QRZ record; empty whenever
			// the position is a state or DXCC centroid rather than a real one.
			spot.Timezone = qrz.TZIana
		}
	}

	// Calculate distance and bearing from the receiver using whichever
	// coordinates were resolved above.
	if c.receiverLat != 0 || c.receiverLon != 0 {
		if spot.Latitude != 0 || spot.Longitude != 0 {
			distance, bearing := CalculateDistanceAndBearing(c.receiverLat, c.receiverLon, spot.Latitude, spot.Longitude)
			spot.DistanceKm = &distance
			spot.BearingDeg = &bearing
		}
	}
}

// submitToPSKReporter submits a CW spot to PSKReporter
func (c *CWSkimmerClient) submitToPSKReporter(spot *CWSkimmerSpot) error {
	if c.pskReporter == nil {
		return fmt.Errorf("PSKReporter not initialized")
	}

	// Convert CWSkimmerSpot to DecodeInfo for PSKReporter.
	// Use the QRZ grid square if enrichSpot() populated one; empty string is
	// safe — the PSKReporter pipeline already handles the no-locator case and
	// will never suppress a spot just because the grid is absent.
	decode := &DecodeInfo{
		Callsign:  spot.DXCall,
		Locator:   spot.Grid, // QRZ grid if available, "" otherwise — both are safe
		SNR:       spot.SNR,
		Frequency: uint64(spot.Frequency),
		Timestamp: spot.Time,
		Mode:      spot.Mode,
	}

	return c.pskReporter.Submit(decode)
}
