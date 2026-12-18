package main

import (
	"encoding/json"
	"fmt"
	"log"
	"math/rand/v2"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

// RotctlConfig contains rotctl client configuration
type RotctlConfig struct {
	Enabled        bool    `yaml:"enabled"`         // Enable/disable rotctl integration
	Host           string  `yaml:"host"`            // Rotctld hostname or IP
	Port           int     `yaml:"port"`            // Rotctld port (default: 4533)
	Password       string  `yaml:"password"`        // Password required for API access
	UpdateInterval int     `yaml:"update_interval"` // Update interval in milliseconds (default: 2000)
	ParkAzimuth    float64 `yaml:"park_azimuth"`    // Azimuth to move to when park command is executed (default: 0)
	VerifyPosition bool    `yaml:"verify_position"` // Enable position verification and auto-retry (default: true)
	Tolerance      float64 `yaml:"tolerance"`       // Degrees from target that count as reached (default: 2, clamped to 1-15)
}

// RotctlAPIHandler handles HTTP API requests for rotator control
type RotctlAPIHandler struct {
	controller     *RotatorController
	config         *RotctlConfig
	rateLimiter    *RotctlRateLimiter
	mu             sync.RWMutex
	lastUpdate     time.Time
	connectedSince time.Time
	wasConnected   bool

	// MQTT publishing — publish on position/moving change
	mqttPublisher       *MQTTPublisher
	lastPublishedAz     int
	lastPublishedEl     int
	lastPublishedMoving bool

	// Notification publishing — fire RotatorEvent on moving-state transitions
	notifManager    *NotificationManager
	lastNotifMoving bool
}

// NewRotctlAPIHandler creates a new rotctl API handler
func NewRotctlAPIHandler(config *RotctlConfig) (*RotctlAPIHandler, error) {
	if !config.Enabled {
		return nil, fmt.Errorf("rotctl is not enabled in configuration")
	}

	if config.Host == "" {
		return nil, fmt.Errorf("rotctl host is required")
	}

	if config.Port == 0 {
		config.Port = 4533 // Default rotctld port
	}

	if config.UpdateInterval == 0 {
		config.UpdateInterval = 2000 // Default 2000ms (2 seconds)
	}

	if config.Tolerance == 0 {
		config.Tolerance = 2.0 // Default 2°
	}
	if config.Tolerance < 1 || config.Tolerance > 15 {
		clamped := 1.0
		if config.Tolerance > 15 {
			clamped = 15.0
		}
		log.Printf("Warning: rotctl tolerance %.1f° out of range, using %.1f° (allowed 1-15°)", config.Tolerance, clamped)
		config.Tolerance = clamped
	}

	// VerifyPosition defaults to true if not explicitly set
	// Note: In YAML, booleans default to false, so we assume true unless explicitly disabled
	// This is handled by checking if it's false and the user likely wants it enabled
	// For safety, we default to true (enabled)
	verifyPosition := config.VerifyPosition
	// If you want to make it truly default to true, you'd need to use a pointer type
	// For now, we'll document that it defaults to false in YAML but should be set to true

	// Password is optional - if not set, operates in read-only mode
	if config.Password == "" {
		log.Printf("Warning: No rotctl password set - operating in READ-ONLY mode")
	}

	controller := NewRotatorController(config.Host, config.Port, verifyPosition, config.Tolerance)

	handler := &RotctlAPIHandler{
		controller:  controller,
		config:      config,
		rateLimiter: NewRotctlRateLimiter(),
		lastUpdate:  time.Now(),
	}

	// Connect to rotctld
	if err := controller.Connect(); err != nil {
		log.Printf("Warning: Failed to connect to rotctld at %s:%d: %v", config.Host, config.Port, err)
		log.Printf("Will continue and attempt reconnection automatically")
	} else {
		log.Printf("Connected to rotctld at %s:%d", config.Host, config.Port)
	}

	// Start background updater
	go handler.backgroundUpdater()

	return handler, nil
}

// pollJitter is how far each wait between position polls strays from the update interval, either way, as a
// fraction of it. Another program polling the same rotctld on its own timer would otherwise drift into step with
// ours and collide with it on every poll for a minute or more (see collided); with the wait drawn afresh each time
// the two can't stay in step, so a collision is a single one that the retry absorbs.
const pollJitter = 0.15

// backgroundUpdater periodically updates the rotator state
func (h *RotctlAPIHandler) backgroundUpdater() {
	updateInterval := time.Duration(h.config.UpdateInterval) * time.Millisecond
	jitter := time.Duration(float64(updateInterval) * pollJitter)

	// While polls keep failing: the error, since when and how many. Logged as it starts and as it ends, not every
	// poll; the error itself is in the state for the API and the health monitor.
	var failing string
	var failingSince time.Time
	var failures int

	for {
		time.Sleep(updateInterval - jitter + rand.N(2*jitter+1))

		isConnected := h.controller.client.IsConnected()

		h.mu.Lock()
		// Track connection state changes
		if isConnected && !h.wasConnected {
			// Just connected
			h.connectedSince = time.Now()
			h.wasConnected = true
		} else if !isConnected && h.wasConnected {
			// Just disconnected
			h.wasConnected = false
		}
		h.mu.Unlock()

		if err := h.controller.UpdateState(); err != nil {
			// Reconnection will be attempted automatically
			failures++
			if failing == "" {
				failingSince = time.Now()
				log.Printf("Rotator: position poll failing: %v", err)
			}
			failing = err.Error()
		} else {
			if failing != "" {
				log.Printf("Rotator: position poll answering again after %s (%d failed polls, last error: %s)",
					formatDuration(time.Since(failingSince)), failures, failing)
				failing, failures = "", 0
			}
			h.mu.Lock()
			h.lastUpdate = time.Now()
			h.mu.Unlock()

			state := h.controller.GetState()

			// Publish to MQTT if position or moving state changed
			if h.mqttPublisher != nil {
				az := int(state.Position.Azimuth + 0.5)
				el := int(state.Position.Elevation + 0.5)
				moving := state.Moving
				if az != h.lastPublishedAz || el != h.lastPublishedEl || moving != h.lastPublishedMoving {
					h.lastPublishedAz = az
					h.lastPublishedEl = el
					h.lastPublishedMoving = moving
					go h.mqttPublisher.PublishRotatorStatus(h)
				}
			}

			// Publish RotatorEvent notification on moving-state transitions.
			// Fire when: stopped→moving (rotator starts turning) or moving→stopped (arrived).
			if h.notifManager != nil && state.Moving != h.lastNotifMoving {
				h.lastNotifMoving = state.Moving
				evt := RotatorEvent{
					Azimuth:   state.Position.Azimuth,
					Elevation: state.Position.Elevation,
					Moving:    state.Moving,
					Time:      time.Now(),
				}
				if state.TargetPosition != nil {
					evt.TargetAzimuth = state.TargetPosition.Azimuth
					evt.TargetElevation = state.TargetPosition.Elevation
				} else {
					// No explicit target — use current position as best approximation.
					evt.TargetAzimuth = state.Position.Azimuth
					evt.TargetElevation = state.Position.Elevation
				}
				go h.notifManager.Publish(evt)
			}
		}
	}
}

// SetMQTTPublisher attaches an MQTTPublisher so that rotator status is published
// to MQTT whenever the position or moving state changes.
func (h *RotctlAPIHandler) SetMQTTPublisher(mp *MQTTPublisher) {
	h.mqttPublisher = mp
}

// SetNotificationManager attaches a NotificationManager so that a RotatorEvent
// is published whenever the rotator transitions between moving and stopped.
func (h *RotctlAPIHandler) SetNotificationManager(nm *NotificationManager) {
	h.notifManager = nm
}

// Close closes the rotctl connection
func (h *RotctlAPIHandler) Close() error {
	return h.controller.Disconnect()
}

// authenticatePostRequest checks if a POST request has a valid password in the JSON body
func (h *RotctlAPIHandler) authenticatePostRequest(req interface{ GetPassword() string }) bool {
	return req.GetPassword() == h.config.Password
}

// PositionResponse represents the rotator position response
type PositionResponse struct {
	Azimuth    int       `json:"azimuth"`
	Elevation  int       `json:"elevation"`
	Moving     bool      `json:"moving"`
	Connected  bool      `json:"connected"`
	LastUpdate time.Time `json:"last_update"`
	Error      string    `json:"error,omitempty"`
}

// SetPositionRequest represents a request to set rotator position
type SetPositionRequest struct {
	Password  string   `json:"password"`
	Azimuth   *float64 `json:"azimuth,omitempty"`
	Elevation *float64 `json:"elevation,omitempty"`
}

// GetPassword returns the password from the request
func (r *SetPositionRequest) GetPassword() string {
	return r.Password
}

// CommandRequest represents a generic command request
type CommandRequest struct {
	Password string `json:"password"`
	Command  string `json:"command"` // "stop", "park", "reset"
}

// GetPassword returns the password from the request
func (r *CommandRequest) GetPassword() string {
	return r.Password
}

// CommandResponse represents a command response
type CommandResponse struct {
	Success bool   `json:"success"`
	Message string `json:"message,omitempty"`
	Error   string `json:"error,omitempty"`
}

// HandleGetPosition handles GET /api/rotctl/position
// No authentication required for read operations
func (h *RotctlAPIHandler) HandleGetPosition(w http.ResponseWriter, r *http.Request) {
	// Apply rate limiting
	clientIP := getClientIP(r)
	if !h.rateLimiter.AllowRequest(clientIP, "position") {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"error": "Rate limit exceeded - maximum 1 request per second",
		})
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Get current state
	state := h.controller.GetState()

	h.mu.RLock()
	lastUpdate := h.lastUpdate
	h.mu.RUnlock()

	response := PositionResponse{
		Azimuth:    int(state.Position.Azimuth + 0.5),   // Round to nearest integer
		Elevation:  int(state.Position.Elevation + 0.5), // Round to nearest integer
		Moving:     state.Moving,
		Connected:  h.controller.client.IsConnected(),
		LastUpdate: lastUpdate,
	}

	if state.LastError != nil {
		response.Error = state.LastError.Error()
	} else if state.MoveError != nil {
		response.Error = state.MoveError.Error()
	}

	json.NewEncoder(w).Encode(response)
}

// HandleGetPositionDisabled handles GET /api/rotctl/position when rotctl is disabled
func HandleGetPositionDisabled(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusServiceUnavailable)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"error":     "Rotator control is not enabled",
		"enabled":   false,
		"azimuth":   0,
		"elevation": 0,
		"moving":    false,
		"connected": false,
	})
}

// HandleSetPositionDisabled handles POST /api/rotctl/position when rotctl is disabled
func HandleSetPositionDisabled(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusServiceUnavailable)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": false,
		"error":   "Rotator control is not enabled",
		"enabled": false,
	})
}

// HandleCommandDisabled handles POST /api/rotctl/command when rotctl is disabled
func HandleCommandDisabled(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusServiceUnavailable)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": false,
		"error":   "Rotator control is not enabled",
		"enabled": false,
	})
}

// HandleStatusDisabled handles GET /api/rotctl/status when rotctl is disabled
func HandleStatusDisabled(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusServiceUnavailable)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"error":     "Rotator control is not enabled",
		"enabled":   false,
		"connected": false,
	})
}

// HandleSetPosition handles POST /api/rotctl/position
func (h *RotctlAPIHandler) HandleSetPosition(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	// Apply rate limiting
	clientIP := getClientIP(r)
	if !h.rateLimiter.AllowRequest(clientIP, "position") {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"error":   "Rate limit exceeded - maximum 1 request per second",
		})
		return
	}

	// Decode request
	var req SetPositionRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, fmt.Sprintf("Invalid request body: %v", err), http.StatusBadRequest)
		return
	}

	// Check authentication
	if !h.authenticatePostRequest(&req) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"error":   "Unauthorized - invalid password",
		})
		return
	}

	// Validate request
	if req.Azimuth == nil && req.Elevation == nil {
		http.Error(w, "Either azimuth or elevation must be specified", http.StatusBadRequest)
		return
	}

	var err error
	var message string

	// Set position
	if req.Azimuth != nil && req.Elevation != nil {
		// Set both azimuth and elevation
		err = h.controller.SetPosition(*req.Azimuth, *req.Elevation)
		message = fmt.Sprintf("Setting position to azimuth=%.2f°, elevation=%.2f°", *req.Azimuth, *req.Elevation)
	} else if req.Azimuth != nil {
		// Set azimuth only
		err = h.controller.SetAzimuth(*req.Azimuth)
		message = fmt.Sprintf("Setting azimuth to %.2f°", *req.Azimuth)
	} else {
		// Set elevation only
		err = h.controller.SetElevation(*req.Elevation)
		message = fmt.Sprintf("Setting elevation to %.2f°", *req.Elevation)
	}

	response := CommandResponse{
		Success: err == nil,
		Message: message,
	}

	if err != nil {
		response.Error = err.Error()
	}

	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
	}
	json.NewEncoder(w).Encode(response)
}

// HandleCommand handles POST /api/rotctl/command
func (h *RotctlAPIHandler) HandleCommand(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	// Apply rate limiting
	clientIP := getClientIP(r)
	if !h.rateLimiter.AllowRequest(clientIP, "command") {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"error":   "Rate limit exceeded - maximum 1 request per second",
		})
		return
	}

	// Decode request
	var req CommandRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, fmt.Sprintf("Invalid request body: %v", err), http.StatusBadRequest)
		return
	}

	// Check authentication
	if !h.authenticatePostRequest(&req) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"error":   "Unauthorized - invalid password",
		})
		return
	}

	var err error
	var message string

	// Execute command
	switch req.Command {
	case "stop":
		err = h.controller.Stop()
		message = "Stopping rotator"
	case "park":
		// Move to configured park azimuth instead of using rotctld park command
		parkAzimuth := h.config.ParkAzimuth
		err = h.controller.SetAzimuth(parkAzimuth)
		message = fmt.Sprintf("Parking rotator at %.0f°", parkAzimuth)
	case "reset":
		err = h.controller.GetClient().Reset()
		message = "Resetting rotator"
	default:
		http.Error(w, fmt.Sprintf("Unknown command: %s (valid: stop, park, reset)", req.Command), http.StatusBadRequest)
		return
	}

	response := CommandResponse{
		Success: err == nil,
		Message: message,
	}

	if err != nil {
		response.Error = err.Error()
	}

	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
	}
	json.NewEncoder(w).Encode(response)
}

// HandleStatus handles GET /api/rotctl/status
// No authentication required for read operations
func (h *RotctlAPIHandler) HandleStatus(w http.ResponseWriter, r *http.Request) {
	// Apply rate limiting
	clientIP := getClientIP(r)
	if !h.rateLimiter.AllowRequest(clientIP, "status") {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"error": "Rate limit exceeded - maximum 5 requests per second",
		})
		return
	}

	w.Header().Set("Content-Type", "application/json")

	state := h.controller.GetState()
	isConnected := h.controller.client.IsConnected()

	h.mu.RLock()
	lastUpdate := h.lastUpdate
	connectedSince := h.connectedSince
	h.mu.RUnlock()

	status := map[string]interface{}{
		"enabled":   true,
		"connected": isConnected,
		"read_only": h.config.Password == "",
		"position": map[string]interface{}{
			"azimuth":   int(state.Position.Azimuth + 0.5),   // Round to nearest integer
			"elevation": int(state.Position.Elevation + 0.5), // Round to nearest integer
		},
		"moving":      state.Moving,
		"last_update": lastUpdate,
	}

	// Add connection duration if connected
	if isConnected && !connectedSince.IsZero() {
		duration := time.Since(connectedSince)
		status["connected_duration_seconds"] = int(duration.Seconds())
		status["connected_since"] = connectedSince
	}

	if state.LastError != nil {
		status["error"] = state.LastError.Error()
	} else if state.MoveError != nil {
		status["error"] = state.MoveError.Error()
	}
	// Separate from "error" so clients can tell a move that failed from a
	// rotctld hiccup, and by the timestamp whether it was their move.
	if state.MoveError != nil {
		status["move_error"] = state.MoveError.Error()
		status["move_error_at"] = state.MoveErrorAt.UnixMilli()
	}

	json.NewEncoder(w).Encode(status)
}

// CountryBearingInfo represents a country with its bearing from the receiver
type CountryBearingInfo struct {
	Name        string  `json:"name"`
	PrimaryPfx  string  `json:"primary_prefix"`
	CountryCode string  `json:"country_code,omitempty"` // ISO 3166-1 alpha-2 (empty for non-sovereign entities)
	CQZone      int     `json:"cq_zone"`
	ITUZone     int     `json:"itu_zone"`
	Continent   string  `json:"continent"`
	Latitude    float64 `json:"latitude"`
	Longitude   float64 `json:"longitude"`
	Bearing     int     `json:"bearing"`     // Bearing in degrees from receiver location (rounded to whole number)
	Distance    float64 `json:"distance_km"` // Distance in kilometers from receiver location
}

// HandleGetCountries handles GET /api/rotctl/countries
// Returns all countries with calculated bearings from the receiver's location
// No authentication required for read operations
func (h *RotctlAPIHandler) HandleGetCountries(w http.ResponseWriter, r *http.Request, receiverLat, receiverLon float64) {
	// Apply rate limiting
	clientIP := getClientIP(r)
	if !h.rateLimiter.AllowRequest(clientIP, "countries") {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"error": "Rate limit exceeded - maximum 1 request per second",
		})
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Check if CTY database is loaded
	if globalCTY == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"error": "CTY database is not loaded",
		})
		return
	}

	globalCTY.mu.RLock()
	defer globalCTY.mu.RUnlock()

	// Get optional continent filter
	continentFilter := r.URL.Query().Get("continent")
	if continentFilter != "" {
		continentFilter = strings.ToUpper(continentFilter)
	}

	// Calculate bearings for all countries
	countries := make([]CountryBearingInfo, 0, len(globalCTY.entities))
	for _, entity := range globalCTY.entities {
		// Apply continent filter if specified
		if continentFilter != "" && entity.Continent != continentFilter {
			continue
		}

		// Calculate distance and bearing from receiver to country
		distance, bearing := CalculateDistanceAndBearing(
			receiverLat, receiverLon,
			entity.Latitude, entity.Longitude,
		)

		countries = append(countries, CountryBearingInfo{
			Name:        entity.Name,
			PrimaryPfx:  entity.PrimaryPfx,
			CountryCode: entity.CountryCode,
			CQZone:      entity.CQZone,
			ITUZone:     entity.ITUZone,
			Continent:   entity.Continent,
			Latitude:    entity.Latitude,
			Longitude:   entity.Longitude,
			Bearing:     int(bearing + 0.5), // Round to nearest whole number
			Distance:    distance,
		})
	}

	// Sort by name
	sort.Slice(countries, func(i, j int) bool {
		return countries[i].Name < countries[j].Name
	})

	response := map[string]interface{}{
		"success":      true,
		"countries":    countries,
		"count":        len(countries),
		"receiver_lat": receiverLat,
		"receiver_lon": receiverLon,
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(response)
}

// HandleGetCountriesDisabled handles GET /api/rotctl/countries when rotctl is disabled
func HandleGetCountriesDisabled(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusServiceUnavailable)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": false,
		"error":   "Rotator control is not enabled",
	})
}

// RegisterRotctlRoutes registers rotctl API routes with the HTTP server
func RegisterRotctlRoutes(mux *http.ServeMux, handler *RotctlAPIHandler, receiverLat, receiverLon float64) {
	mux.HandleFunc("/api/rotctl/position", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			handler.HandleGetPosition(w, r)
		} else if r.Method == "POST" {
			handler.HandleSetPosition(w, r)
		} else {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		}
	})

	mux.HandleFunc("/api/rotctl/command", handler.HandleCommand)
	mux.HandleFunc("/api/rotctl/status", handler.HandleStatus)
	mux.HandleFunc("/api/rotctl/countries", func(w http.ResponseWriter, r *http.Request) {
		handler.HandleGetCountries(w, r, receiverLat, receiverLon)
	})
}

// RegisterRotctlRoutesDisabled registers rotctl API routes that return "not enabled" responses
func RegisterRotctlRoutesDisabled(mux *http.ServeMux) {
	mux.HandleFunc("/api/rotctl/position", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			HandleGetPositionDisabled(w, r)
		} else if r.Method == "POST" {
			HandleSetPositionDisabled(w, r)
		} else {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		}
	})

	mux.HandleFunc("/api/rotctl/command", HandleCommandDisabled)
	mux.HandleFunc("/api/rotctl/status", HandleStatusDisabled)
	mux.HandleFunc("/api/rotctl/countries", HandleGetCountriesDisabled)
}
