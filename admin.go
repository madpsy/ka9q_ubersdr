package main

import (
	"bufio"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"gopkg.in/yaml.v3"
)

// marshalMainConfigYAML is the write gate for config.yaml itself: coerce the
// admin-supplied map to the types Config declares, then prove the result loads
// before it goes anywhere near the file.
func marshalMainConfigYAML(config map[string]interface{}) ([]byte, []ConfigRepair, error) {
	// The load falls back to UTC on a bad timezone, but saving one would leave
	// the server quietly running on the wrong clock, so refuse it here.
	if admin, ok := config["admin"].(map[string]interface{}); ok {
		if tz, ok := admin["timezone"].(string); ok {
			name, err := normalizeTimezoneName(tz)
			if err != nil {
				return nil, nil, err
			}
			admin["timezone"] = name
		}
	}
	return marshalCheckedYAML(config, configRootType)
}

// AdminSession represents an authenticated admin session
type AdminSession struct {
	Token     string
	IP        string
	UserAgent string
	CreatedAt time.Time
	ExpiresAt time.Time
	EndedAt   *time.Time
	EndReason string // "active", "logout", "expired"
}

// AdminLoginRecord is a flattened record used for the login history API response
type AdminLoginRecord struct {
	IP          string     `json:"ip"`
	UserAgent   string     `json:"user_agent"`
	Token       string     `json:"token,omitempty"`        // only present in active list (for force-revoke)
	AttemptedAt *time.Time `json:"attempted_at,omitempty"` // failed attempts only
	CreatedAt   *time.Time `json:"created_at,omitempty"`
	ExpiresAt   *time.Time `json:"expires_at,omitempty"`
	EndedAt     *time.Time `json:"ended_at,omitempty"`
	EndReason   string     `json:"end_reason"` // "active", "logout", "expired", "failed", "forced"
}

const adminLoginHistoryCap = 100

// AdminLoginHistory holds in-memory login history (not persisted to disk)
type AdminLoginHistory struct {
	mu       sync.RWMutex
	previous []AdminLoginRecord // ended sessions (logout / expired) — capped at adminLoginHistoryCap
	failed   []AdminLoginRecord // failed login attempts — capped at adminLoginHistoryCap
}

// NewAdminLoginHistory creates a new login history store
func NewAdminLoginHistory() *AdminLoginHistory {
	return &AdminLoginHistory{}
}

// RecordPrevious appends a completed session to the previous list (capped)
func (h *AdminLoginHistory) RecordPrevious(rec AdminLoginRecord) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.previous = append(h.previous, rec)
	if len(h.previous) > adminLoginHistoryCap {
		h.previous = h.previous[len(h.previous)-adminLoginHistoryCap:]
	}
}

// RecordFailed appends a failed login attempt to the failed list (capped)
func (h *AdminLoginHistory) RecordFailed(rec AdminLoginRecord) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.failed = append(h.failed, rec)
	if len(h.failed) > adminLoginHistoryCap {
		h.failed = h.failed[len(h.failed)-adminLoginHistoryCap:]
	}
}

// Snapshot returns copies of the previous and failed slices (newest-first)
func (h *AdminLoginHistory) Snapshot() (previous, failed []AdminLoginRecord) {
	h.mu.RLock()
	defer h.mu.RUnlock()

	prev := make([]AdminLoginRecord, len(h.previous))
	copy(prev, h.previous)
	// Reverse so newest is first
	for i, j := 0, len(prev)-1; i < j; i, j = i+1, j-1 {
		prev[i], prev[j] = prev[j], prev[i]
	}

	fail := make([]AdminLoginRecord, len(h.failed))
	copy(fail, h.failed)
	for i, j := 0, len(fail)-1; i < j; i, j = i+1, j-1 {
		fail[i], fail[j] = fail[j], fail[i]
	}

	return prev, fail
}

// AdminSessionStore manages admin sessions
type AdminSessionStore struct {
	sessions     map[string]*AdminSession
	mu           sync.RWMutex
	loginHistory *AdminLoginHistory // back-reference for expiry recording
}

// NewAdminSessionStore creates a new session store
func NewAdminSessionStore(history *AdminLoginHistory) *AdminSessionStore {
	store := &AdminSessionStore{
		sessions:     make(map[string]*AdminSession),
		loginHistory: history,
	}
	// Start cleanup goroutine
	go store.cleanupExpiredSessions()
	return store
}

// CreateSession creates a new admin session with IP and User-Agent recorded
func (s *AdminSessionStore) CreateSession(ip, userAgent string) string {
	s.mu.Lock()
	defer s.mu.Unlock()

	// Generate secure random token
	tokenBytes := make([]byte, 32)
	if _, err := rand.Read(tokenBytes); err != nil {
		log.Printf("Failed to generate session token: %v", err)
		return ""
	}
	token := base64.URLEncoding.EncodeToString(tokenBytes)

	// Create session with 24 hour expiry
	session := &AdminSession{
		Token:     token,
		IP:        ip,
		UserAgent: userAgent,
		CreatedAt: time.Now(),
		ExpiresAt: time.Now().Add(24 * time.Hour),
		EndReason: "active",
	}

	s.sessions[token] = session
	return token
}

// ValidateSession checks if a session token is valid
func (s *AdminSessionStore) ValidateSession(token string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()

	session, exists := s.sessions[token]
	if !exists {
		return false
	}

	// Check if expired
	if time.Now().After(session.ExpiresAt) {
		return false
	}

	return true
}

// DeleteSession removes a session
func (s *AdminSessionStore) DeleteSession(token string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.sessions, token)
}

// ForceDeleteSession removes a session and records it in history with end_reason "forced"
func (s *AdminSessionStore) ForceDeleteSession(token string) {
	s.mu.Lock()
	session, exists := s.sessions[token]
	if exists {
		delete(s.sessions, token)
	}
	s.mu.Unlock()

	if exists && s.loginHistory != nil {
		now := time.Now()
		s.loginHistory.RecordPrevious(AdminLoginRecord{
			IP:        session.IP,
			UserAgent: session.UserAgent,
			CreatedAt: &session.CreatedAt,
			ExpiresAt: &session.ExpiresAt,
			EndedAt:   &now,
			EndReason: "forced",
		})
	}
}

// cleanupExpiredSessions periodically removes expired sessions and records them in history
func (s *AdminSessionStore) cleanupExpiredSessions() {
	ticker := time.NewTicker(1 * time.Hour)
	defer ticker.Stop()

	for range ticker.C {
		s.mu.Lock()
		now := time.Now()
		var expired []*AdminSession
		for token, session := range s.sessions {
			if now.After(session.ExpiresAt) {
				expired = append(expired, session)
				delete(s.sessions, token)
			}
		}
		s.mu.Unlock()

		// Record expired sessions in history (outside the lock)
		if s.loginHistory != nil {
			for _, session := range expired {
				endedAt := now
				s.loginHistory.RecordPrevious(AdminLoginRecord{
					IP:        session.IP,
					UserAgent: session.UserAgent,
					CreatedAt: &session.CreatedAt,
					ExpiresAt: &session.ExpiresAt,
					EndedAt:   &endedAt,
					EndReason: "expired",
				})
			}
		}
	}
}

// LoginAttempt tracks failed login attempts per IP
type LoginAttempt struct {
	Count     int
	FirstTime time.Time
	LastTime  time.Time
}

// LoginAttemptTracker tracks failed login attempts by IP address
type LoginAttemptTracker struct {
	attempts map[string]*LoginAttempt
	mu       sync.RWMutex
}

// NewLoginAttemptTracker creates a new login attempt tracker
func NewLoginAttemptTracker() *LoginAttemptTracker {
	tracker := &LoginAttemptTracker{
		attempts: make(map[string]*LoginAttempt),
	}
	// Start cleanup goroutine to remove old attempts
	go tracker.cleanupOldAttempts()
	return tracker
}

// RecordFailedAttempt records a failed login attempt for an IP
func (t *LoginAttemptTracker) RecordFailedAttempt(ip string) int {
	t.mu.Lock()
	defer t.mu.Unlock()

	now := time.Now()
	if attempt, exists := t.attempts[ip]; exists {
		attempt.Count++
		attempt.LastTime = now
		return attempt.Count
	}

	t.attempts[ip] = &LoginAttempt{
		Count:     1,
		FirstTime: now,
		LastTime:  now,
	}
	return 1
}

// GetAttemptCount returns the number of failed attempts for an IP within the window
func (t *LoginAttemptTracker) GetAttemptCount(ip string, window time.Duration) int {
	t.mu.RLock()
	defer t.mu.RUnlock()

	attempt, exists := t.attempts[ip]
	if !exists {
		return 0
	}

	// Check if attempts are within the time window
	if time.Since(attempt.FirstTime) > window {
		return 0
	}

	return attempt.Count
}

// ResetAttempts clears failed attempts for an IP (called on successful login)
func (t *LoginAttemptTracker) ResetAttempts(ip string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.attempts, ip)
}

// cleanupOldAttempts periodically removes expired attempt records
func (t *LoginAttemptTracker) cleanupOldAttempts() {
	ticker := time.NewTicker(5 * time.Minute)
	defer ticker.Stop()

	for range ticker.C {
		t.mu.Lock()
		now := time.Now()
		for ip, attempt := range t.attempts {
			// Remove attempts older than 1 hour
			if now.Sub(attempt.LastTime) > 1*time.Hour {
				delete(t.attempts, ip)
			}
		}
		t.mu.Unlock()
	}
}

// AdminHandler handles admin configuration endpoints
type AdminHandler struct {
	config              *Config
	configFile          string
	configDir           string
	sessions            *SessionManager
	adminSessions       *AdminSessionStore
	ipBanManager        *IPBanManager
	countryBanManager   *CountryBanManager
	asnBanManager       *ASNBanManager
	audioReceiver       *AudioReceiver
	userSpectrumManager *UserSpectrumManager
	noiseFloorMonitor   *NoiseFloorMonitor
	multiDecoder        *MultiDecoder
	dxCluster           *DXClusterClient
	dxClusterWsHandler  *DXClusterWebSocketHandler
	spaceWeatherMonitor *SpaceWeatherMonitor
	cwSkimmerConfig     *CWSkimmerConfig
	cwSkimmerClient     *CWSkimmerClient
	instanceReporter    *InstanceReporter
	mqttPublisher       *MQTTPublisher
	rotctlHandler       *RotctlAPIHandler
	rotatorScheduler    *RotatorScheduler
	antSwitchHandler    *AntSwitchHandler
	antSwitchScheduler  *AntSwitchScheduler
	geoIPService        *GeoIPService
	loginAttempts       *LoginAttemptTracker
	loginHistory        *AdminLoginHistory
	frontendHistory     *FrontendHistoryTracker
	loadHistory         *LoadHistoryTracker
	addonsConfig        *AddonProxiesConfig        // addon proxy config (from addons.yaml)
	addonsConfigPath    string                     // path to addons.yaml for read/write
	addonsMu            sync.RWMutex               // protects addonsConfig during live edits
	addonRouter         *AddonProxyRouter          // live dynamic router for /addon/ routes
	addonHARegistry     *AddonHARegistry           // addon-declared Home Assistant entities (may be nil)
	rbnStore            *RBNDataStore              // RBN skew and statistics data store
	rbnFetcher          *RBNDataFetcher            // RBN fetcher (for manual refresh)
	wsprRank            *WSPRRankFetcher           // WSPR Live receiver ranking fetcher
	pskRank             *PSKRankFetcher            // PSKReporter top-monitor ranking fetcher
	gpsdoProxy          *GPSDOProxy                // GPSDO reverse proxy (live-reloadable)
	freqRefMonitor      *FrequencyReferenceMonitor // nil if frequency reference not enabled
	notifManager        *NotificationManager       // for shutdown notifications
	gpsdoMonitor        *GPSDOMonitor              // nil if GPSDO not enabled; used by /admin/monitor-health
	dbManager           *DBManager                 // SQLite database (closed before os.Exit in restartServer)
	skimmerFeed         *SkimmerFeedClient         // the skimmer feed's client, on or off; switched live by applySkimmerFeedLive
	skimmerFeedMu       sync.Mutex                 // one skimmer feed switch (config save, addon add/delete) at a time
	configWriteMu       sync.Mutex                 // one read-modify-write of config.yaml (patchConfigFile) at a time
}

// SetNotifManager wires the notification manager so restartServer() can publish
// a shutdown event before os.Exit. Called from main after NewAdminHandler.
func (ah *AdminHandler) SetNotifManager(nm *NotificationManager) {
	ah.notifManager = nm
}

// SetDBManager wires the SQLite database manager so restartServer() can close
// it cleanly before os.Exit (defer does not run on os.Exit).
func (ah *AdminHandler) SetDBManager(db *DBManager) {
	ah.dbManager = db
}

// SetSkimmerFeed wires the skimmer feed client so the Monitor tab,
// /admin/monitor-health and Telegram /monitor can report its health.
func (ah *AdminHandler) SetSkimmerFeed(f *SkimmerFeedClient) {
	ah.skimmerFeed = f
}

// SetGPSDOMonitor wires the GPSDO monitor so /admin/monitor-health can include
// GPSDO health using the cached snapshot (same source as the /monitor bot command).
func (ah *AdminHandler) SetGPSDOMonitor(m *GPSDOMonitor) {
	ah.gpsdoMonitor = m
}

// GetEnabledPublicAddonNames returns the names of currently enabled, non-admin-only
// addon proxies from the live in-memory config. Thread-safe — reads addonsConfig
// under the read lock so it always reflects the latest add/update/delete operations
// without requiring a server restart or disk read.
func (ah *AdminHandler) GetEnabledPublicAddonNames() []string {
	ah.addonsMu.RLock()
	defer ah.addonsMu.RUnlock()
	names := []string{}
	if ah.addonsConfig != nil {
		for _, p := range ah.addonsConfig.Proxies {
			if p.Enabled && !p.RequireAdmin {
				names = append(names, p.Name)
			}
		}
	}
	return names
}

// restartServer triggers a server restart after a short delay
// It properly shuts down all components before exiting
func (ah *AdminHandler) restartServer() {
	ah.restartServerReason("restart")
}

// restartForMigration restarts the server after the one-time file→SQLite
// backfill has deleted the migrated source directories. The process comes back
// up reading exclusively from the database.
//
// This is the only restart the server initiates on its own, so it is logged
// distinctly and reported to notifiers as reason "migration" rather than the
// operator-triggered "restart".
func (ah *AdminHandler) restartForMigration() {
	log.Println("Historical data migration complete — source directories removed, restarting server...")
	ah.restartServerReason("migration")
}

// restartServerReason is restartServer with an explicit reason for the
// shutdown notification published to Telegram/webhook notifiers.
func (ah *AdminHandler) restartServerReason(reason string) {
	log.Printf("Server restart requested (reason: %s)...", reason)
	go func() {
		time.Sleep(1 * time.Second) // Give time for HTTP response to be sent
		log.Println("Shutting down all components before restart...")

		// Publish shutdown notification synchronously before stopping components,
		// so notifiers (Telegram, webhook, etc.) have a chance to dispatch.
		if ah.notifManager != nil {
			ah.notifManager.Publish(ServerStartupEvent{
				Version:   Version,
				Callsign:  ah.config.Admin.Callsign,
				Name:      ah.config.Admin.Name,
				Component: "shutdown",
				Reason:    reason,
			})
		}

		// Stop all components in reverse order of initialization
		// This ensures proper cleanup of all radiod channels and connections

		// 1. Stop multi-decoder (decoder channels)
		if ah.multiDecoder != nil {
			log.Println("Stopping multi-decoder...")
			ah.multiDecoder.Stop()
		}

		// 2. Stop DX cluster client
		if ah.dxCluster != nil {
			log.Println("Stopping DX cluster client...")
			ah.dxCluster.Stop()
		}

		// 3. Stop space weather monitor
		if ah.spaceWeatherMonitor != nil {
			log.Println("Stopping space weather monitor...")
			ah.spaceWeatherMonitor.Stop()
		}

		// 4. Stop noise floor monitor (noise floor channels)
		if ah.noiseFloorMonitor != nil {
			log.Println("Stopping noise floor monitor...")
			ah.noiseFloorMonitor.Stop()
		}

		// 5. Stop user spectrum manager (per-user spectrum channels)
		if ah.userSpectrumManager != nil {
			log.Println("Stopping user spectrum manager...")
			ah.userSpectrumManager.Stop()
		}

		// 6. Stop audio receiver
		if ah.audioReceiver != nil {
			log.Println("Stopping audio receiver...")
			ah.audioReceiver.Stop()
		}

		// 7. Finally, shutdown all web user sessions (websockets and their radiod channels)
		if ah.sessions != nil {
			log.Println("Shutting down all sessions...")
			ah.sessions.Shutdown()
		}

		// Close the SQLite database before exiting so WAL is checkpointed cleanly.
		// (defer in main does not fire on os.Exit)
		if ah.dbManager != nil {
			if err := ah.dbManager.Close(); err != nil {
				log.Printf("Warning: error closing database: %v", err)
			}
		}

		log.Println("All components stopped. Restarting server now...")
		os.Exit(0) // Exit cleanly - process manager should restart
	}()
}

// HandleRestart handles POST /admin/restart — triggers a clean server shutdown
// (Docker/process manager is expected to restart the container).
// The request body must be JSON with a "callsign" field matching the configured
// admin callsign, acting as an explicit confirmation token.
func (ah *AdminHandler) HandleRestart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		Callsign string `json:"callsign"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body: expected JSON with \"callsign\" field", http.StatusBadRequest)
		return
	}

	if req.Callsign == "" {
		http.Error(w, "Missing required field: callsign", http.StatusBadRequest)
		return
	}

	if !strings.EqualFold(req.Callsign, ah.config.Admin.Callsign) {
		log.Printf("Restart request rejected: callsign %q does not match configured callsign %q", req.Callsign, ah.config.Admin.Callsign)
		http.Error(w, "Callsign does not match — restart aborted", http.StatusForbidden)
		return
	}

	log.Printf("Restart requested via /admin/restart (callsign confirmed: %s)", req.Callsign)

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"status":  "success",
		"message": "Server is restarting...",
		"restart": true,
	}); err != nil {
		log.Printf("Error encoding restart response: %v", err)
	}

	ah.restartServer()
}

// NewAdminHandler creates a new admin handler
func NewAdminHandler(config *Config, configFile string, configDir string, sessions *SessionManager, ipBanManager *IPBanManager, countryBanManager *CountryBanManager, asnBanManager *ASNBanManager, audioReceiver *AudioReceiver, userSpectrumManager *UserSpectrumManager, noiseFloorMonitor *NoiseFloorMonitor, multiDecoder *MultiDecoder, dxCluster *DXClusterClient, dxClusterWsHandler *DXClusterWebSocketHandler, spaceWeatherMonitor *SpaceWeatherMonitor, cwSkimmerConfig *CWSkimmerConfig, cwSkimmerClient *CWSkimmerClient, instanceReporter *InstanceReporter, mqttPublisher *MQTTPublisher, rotctlHandler *RotctlAPIHandler, rotatorScheduler *RotatorScheduler, geoIPService *GeoIPService, frontendHistory *FrontendHistoryTracker, loadHistory *LoadHistoryTracker, addonsConfig *AddonProxiesConfig, addonsConfigPath string, addonRouter *AddonProxyRouter, rbnStore *RBNDataStore, rbnFetcher *RBNDataFetcher, wsprRank *WSPRRankFetcher, pskRank *PSKRankFetcher, gpsdoProxy *GPSDOProxy, antSwitchHandler *AntSwitchHandler, antSwitchScheduler *AntSwitchScheduler, freqRefMonitor *FrequencyReferenceMonitor) *AdminHandler {
	history := NewAdminLoginHistory()
	return &AdminHandler{
		config:              config,
		configFile:          configFile,
		configDir:           configDir,
		sessions:            sessions,
		adminSessions:       NewAdminSessionStore(history),
		ipBanManager:        ipBanManager,
		countryBanManager:   countryBanManager,
		asnBanManager:       asnBanManager,
		audioReceiver:       audioReceiver,
		userSpectrumManager: userSpectrumManager,
		noiseFloorMonitor:   noiseFloorMonitor,
		multiDecoder:        multiDecoder,
		dxCluster:           dxCluster,
		dxClusterWsHandler:  dxClusterWsHandler,
		spaceWeatherMonitor: spaceWeatherMonitor,
		cwSkimmerConfig:     cwSkimmerConfig,
		cwSkimmerClient:     cwSkimmerClient,
		instanceReporter:    instanceReporter,
		mqttPublisher:       mqttPublisher,
		rotctlHandler:       rotctlHandler,
		rotatorScheduler:    rotatorScheduler,
		geoIPService:        geoIPService,
		loginAttempts:       NewLoginAttemptTracker(),
		loginHistory:        history,
		frontendHistory:     frontendHistory,
		loadHistory:         loadHistory,
		addonsConfig:        addonsConfig,
		addonsConfigPath:    addonsConfigPath,
		addonRouter:         addonRouter,
		rbnStore:            rbnStore,
		rbnFetcher:          rbnFetcher,
		wsprRank:            wsprRank,
		pskRank:             pskRank,
		gpsdoProxy:          gpsdoProxy,
		antSwitchHandler:    antSwitchHandler,
		antSwitchScheduler:  antSwitchScheduler,
		freqRefMonitor:      freqRefMonitor,
	}
}

// getConfigPath returns the full path to a config file
func (ah *AdminHandler) getConfigPath(filename string) string {
	if ah.configDir == "" || ah.configDir == "." {
		return filename
	}
	return ah.configDir + "/" + filename
}

// HandleLogin handles admin login and creates a session
func (ah *AdminHandler) HandleLogin(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	// Get client IP using the centralised function (same as AuthMiddleware and all other endpoints)
	clientIP := getClientIP(r)
	userAgent := r.Header.Get("User-Agent")

	// Check if IP is allowed to access admin endpoints.
	// Bypass for requests whose raw TCP source is the tunnel-support-client container.
	rawSourceIP := r.RemoteAddr
	if host, _, err := net.SplitHostPort(rawSourceIP); err == nil {
		rawSourceIP = host
	}
	isSupportTunnel := globalConfig != nil && globalConfig.Server.IsContainerIP(rawSourceIP, "tunnel-support-client")
	if !isSupportTunnel && !ah.config.Admin.IsIPAllowed(clientIP) {
		log.Printf("Admin login denied for IP %s (not in allowed list)", clientIP)
		http.Error(w, "Forbidden - IP address not allowed", http.StatusForbidden)
		return
	}

	// Check if IP is already temporarily banned
	if ah.ipBanManager.IsBanned(clientIP) {
		http.Error(w, "Too many failed login attempts. Please try again later.", http.StatusTooManyRequests)
		return
	}

	var loginReq struct {
		Password string `json:"password"`
	}

	if err := json.NewDecoder(r.Body).Decode(&loginReq); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	// Validate password
	if loginReq.Password != ah.config.Admin.Password {
		// Record failed attempt in history
		now := time.Now()
		if ah.loginHistory != nil {
			ah.loginHistory.RecordFailed(AdminLoginRecord{
				IP:          clientIP,
				UserAgent:   userAgent,
				AttemptedAt: &now,
				EndReason:   "failed",
			})
		}

		// Record failed attempt for rate limiting
		attemptCount := ah.loginAttempts.RecordFailedAttempt(clientIP)

		// Check if we should apply temporary ban
		if attemptCount >= ah.config.Admin.MaxLoginAttempts {
			// Apply temporary ban
			banDuration := time.Duration(ah.config.Admin.LoginBanDuration) * time.Second
			reason := fmt.Sprintf("Too many failed login attempts (%d)", attemptCount)
			if err := ah.ipBanManager.BanIPWithDuration(clientIP, reason, "rate_limiter", banDuration); err != nil {
				log.Printf("Failed to ban IP %s: %v", clientIP, err)
			} else {
				log.Printf("Temporarily banned IP %s for %v due to %d failed login attempts", clientIP, banDuration, attemptCount)
			}
			http.Error(w, "Too many failed login attempts. Your IP has been temporarily banned.", http.StatusTooManyRequests)
			return
		}

		// Log the failed attempt
		remainingAttempts := ah.config.Admin.MaxLoginAttempts - attemptCount
		log.Printf("Failed login attempt from %s (%d/%d attempts, %d remaining)",
			clientIP, attemptCount, ah.config.Admin.MaxLoginAttempts, remainingAttempts)

		http.Error(w, "Invalid password", http.StatusUnauthorized)
		return
	}

	// Successful login - reset attempts for this IP
	ah.loginAttempts.ResetAttempts(clientIP)

	// Create session (IP and User-Agent are stored on the session for history)
	token := ah.adminSessions.CreateSession(clientIP, userAgent)
	if token == "" {
		http.Error(w, "Failed to create session", http.StatusInternalServerError)
		return
	}

	// Detect whether the connection is HTTPS so the Secure flag is set correctly
	// for both direct TLS and TLS-terminating reverse proxies (e.g. Caddy).
	isHTTPS := r.TLS != nil
	if !isHTTPS {
		// Trust X-Forwarded-Proto only from a verified tunnel server or trusted proxy
		sourceIP := r.RemoteAddr
		if host, _, err := net.SplitHostPort(sourceIP); err == nil {
			sourceIP = host
		}
		isTunnelServer := globalConfig != nil && globalConfig.InstanceReporting.IsTunnelServer(sourceIP)
		isTrustedProxy := globalConfig != nil && globalConfig.Server.IsTrustedProxy(sourceIP)
		if (isTunnelServer || isTrustedProxy) && r.Header.Get("X-Forwarded-Proto") == "https" {
			isHTTPS = true
		}
	}

	// Set HTTP-only cookie; Secure flag is enabled automatically when served over HTTPS
	http.SetCookie(w, &http.Cookie{
		Name:     "admin_session",
		Value:    token,
		Path:     "/",
		HttpOnly: true,
		Secure:   isHTTPS,
		SameSite: http.SameSiteStrictMode,
		MaxAge:   86400, // 24 hours
	})

	log.Printf("Successful admin login from %s", clientIP)

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Login successful",
	}); err != nil {
		log.Printf("Error encoding login response: %v", err)
	}
}

// HandleLogout handles admin logout
func (ah *AdminHandler) HandleLogout(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	// Get session token from cookie
	cookie, err := r.Cookie("admin_session")
	if err == nil {
		// Retrieve session details before deleting (for history)
		if ah.loginHistory != nil {
			ah.adminSessions.mu.RLock()
			session, exists := ah.adminSessions.sessions[cookie.Value]
			ah.adminSessions.mu.RUnlock()
			if exists {
				now := time.Now()
				ah.loginHistory.RecordPrevious(AdminLoginRecord{
					IP:        session.IP,
					UserAgent: session.UserAgent,
					CreatedAt: &session.CreatedAt,
					ExpiresAt: &session.ExpiresAt,
					EndedAt:   &now,
					EndReason: "logout",
				})
			}
		}
		// Delete session
		ah.adminSessions.DeleteSession(cookie.Value)
	}

	// Clear cookie
	http.SetCookie(w, &http.Cookie{
		Name:     "admin_session",
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		MaxAge:   -1, // Delete cookie
	})

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Logout successful",
	}); err != nil {
		log.Printf("Error encoding logout response: %v", err)
	}
}

// isBrowserRequest detects if the request is from a web browser
// by checking the Accept header for text/html preference
func isBrowserRequest(r *http.Request) bool {
	acceptHeader := r.Header.Get("Accept")

	// Check if Accept header explicitly requests HTML
	// Browsers typically send: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
	// API clients typically send: "application/json", "*/*", or nothing
	return strings.Contains(acceptHeader, "text/html")
}

// adminValidHosts returns the hosts (lowercase, host[:port]) that a same-site
// request's Origin or Referer may name. It is shared by the admin CSRF check
// and the chat socket, which keeps an admin session only for its own pages.
func adminValidHosts(r *http.Request) map[string]bool {
	// Build the set of valid hosts for CSRF comparison.
	// A request is legitimate if its Origin/Referer host matches ANY of:
	//   1. r.Host — the host the request arrived with (direct/local/Caddy access)
	//   2. X-Forwarded-Host from a trusted proxy — the public hostname set by Caddy
	//   3. Instance.Host from config — the configured public hostname (tunnel access)
	// This handles all deployment scenarios: direct IP, mDNS, Caddy, tunnel.
	validHosts := map[string]bool{
		strings.ToLower(r.Host): true,
	}

	// Trust X-Forwarded-Host only from a verified trusted proxy or tunnel server
	if xfh := r.Header.Get("X-Forwarded-Host"); xfh != "" {
		sourceIP := r.RemoteAddr
		if host, _, err := net.SplitHostPort(sourceIP); err == nil {
			sourceIP = host
		}
		isTunnelServer := globalConfig != nil && globalConfig.InstanceReporting.IsTunnelServer(sourceIP)
		isTrustedProxy := globalConfig != nil && globalConfig.Server.IsTrustedProxy(sourceIP)
		if isTunnelServer || isTrustedProxy {
			validHosts[strings.ToLower(xfh)] = true
		}
	}

	// Always include the configured public instance hostname (covers tunnel access
	// where the tunnel client rewrites Host to the internal Docker service name)
	if globalConfig != nil && globalConfig.InstanceReporting.Instance.Host != "" {
		validHosts[strings.ToLower(globalConfig.InstanceReporting.Instance.Host)] = true
	}

	// Always include the support tunnel hostname: support-<short-ID>.<TunnelServerHost>
	// The short ID is the last segment of the instance UUID (e.g. for UUID
	// "dfcfaf11-d442-4dec-bd7e-1b7652857267" the short ID is "1b7652857267").
	// This allows the support tunnel (which uses a dynamically-assigned subdomain)
	// to access admin endpoints without being blocked by CSRF protection.
	if globalConfig != nil &&
		globalConfig.InstanceReporting.InstanceUUID != "" &&
		globalConfig.InstanceReporting.TunnelServerHost != "" {
		uuidParts := strings.Split(globalConfig.InstanceReporting.InstanceUUID, "-")
		shortID := uuidParts[len(uuidParts)-1]
		supportHost := "support-" + shortID + "." + globalConfig.InstanceReporting.TunnelServerHost
		validHosts[strings.ToLower(supportHost)] = true
	}

	return validHosts
}

// adminOriginMatches reports whether the request carries an Origin header
// naming one of this server's hosts. A missing or unparsable Origin is false.
func adminOriginMatches(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return false
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	return adminValidHosts(r)[strings.ToLower(u.Host)]
}

// ValidateAdminSession reports whether token is a signed-in admin session
// that has not expired, been logged out or revoked.
func (ah *AdminHandler) ValidateAdminSession(token string) bool {
	if token == "" {
		return false
	}
	return ah.adminSessions.ValidateSession(token)
}

// AdminIPAllowed reports whether ip may use the admin pages (admin.allowed_ips).
func (ah *AdminHandler) AdminIPAllowed(ip string) bool {
	return ah.config.Admin.IsIPAllowed(ip)
}

// AuthMiddleware checks for valid admin session or password header
func (ah *AdminHandler) AuthMiddleware(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		// Use centralized IP detection function (same as all other endpoints)
		clientIP := getClientIP(r)

		// Check if IP is allowed to access admin endpoints.
		// Requests whose raw TCP source address belongs to the tunnel-support-client
		// container bypass the allowed_ips check — the container is trusted
		// infrastructure and the admin password / session check still applies below.
		rawSourceIP := r.RemoteAddr
		if host, _, err := net.SplitHostPort(rawSourceIP); err == nil {
			rawSourceIP = host
		}
		isSupportTunnel := globalConfig != nil && globalConfig.Server.IsContainerIP(rawSourceIP, "tunnel-support-client")
		if !isSupportTunnel && !ah.config.Admin.IsIPAllowed(clientIP) {
			// Ensure we always show the IP in the log, even if empty
			if clientIP == "" {
				log.Printf("Admin access denied for IP <empty> (not in allowed list) - RemoteAddr was: %s", r.RemoteAddr)
			} else {
				log.Printf("Admin access denied for IP %s (not in allowed list)", clientIP)
			}
			http.Error(w, "Forbidden - IP address not allowed", http.StatusForbidden)
			return
		}

		// Check if this is an SSH proxy or GPSDO proxy request for debug logging.
		// These paths use X-Admin-Password header auth from non-browser clients, so
		// we suppress the browser redirect and use plain 401 responses instead.
		// Exclude /terminal/sessions which is the management interface that browsers access.
		isSSHProxy := strings.HasPrefix(r.URL.Path, "/terminal") && r.URL.Path != "/terminal/sessions"
		isGPSDO := strings.HasPrefix(r.URL.Path, "/gpsdo")

		// CSRF protection for all admin and terminal endpoints.
		//
		// When a browser makes a cross-site request (e.g. the victim clicks a link in an
		// email, or a malicious page auto-submits a form) it sends an Origin header whose
		// host differs from this server.  We reject those requests before the session
		// cookie is ever evaluated.
		//
		// Rules:
		//   • Origin present and matches this server's Host  → allow
		//   • Origin present and does NOT match              → block (CSRF)
		//   • Origin absent, Referer present and matches     → allow
		//   • Origin absent, Referer present and mismatches  → block (CSRF)
		//   • Both absent (curl, direct navigation, etc.)    → allow
		//
		// X-Admin-Password requests are exempt: they are used by non-browser API clients
		// that never send Origin/Referer and are not susceptible to CSRF.
		//
		// Reverse-proxy / tunnel handling: when the request arrives via a trusted proxy
		// (Caddy, tunnel server) the internal Host header is the Docker service name
		// (e.g. "ubersdr:8080") while the browser's Origin/Referer contains the public
		// hostname (e.g. "m9psy.tunnel.ubersdr.org").  Caddy automatically sets
		// X-Forwarded-Host to the original public Host, so we use that when present and
		// the request comes from a trusted source.
		if r.Header.Get("X-Admin-Password") == "" {
			// See adminValidHosts for the hosts a legitimate Origin/Referer may name.
			validHosts := adminValidHosts(r)

			if origin := r.Header.Get("Origin"); origin != "" {
				originURL, err := url.Parse(origin)
				if err != nil || !validHosts[strings.ToLower(originURL.Host)] {
					log.Printf("CSRF check failed for %s from %s: Origin %q does not match any valid host %v", r.URL.Path, clientIP, origin, validHosts)
					http.Error(w, "Forbidden - cross-site request blocked", http.StatusForbidden)
					return
				}
			} else if referer := r.Header.Get("Referer"); referer != "" {
				refererURL, err := url.Parse(referer)
				if err != nil || !validHosts[strings.ToLower(refererURL.Host)] {
					log.Printf("CSRF check failed for %s from %s: Referer %q does not match any valid host %v", r.URL.Path, clientIP, referer, validHosts)
					http.Error(w, "Forbidden - cross-site request blocked", http.StatusForbidden)
					return
				}
			}
		}

		// Check for password in X-Admin-Password header first
		if password := r.Header.Get("X-Admin-Password"); password != "" {
			// Check if IP is already temporarily banned (before validating password)
			if ah.ipBanManager.IsBanned(clientIP) {
				http.Error(w, "Too many failed authentication attempts. Please try again later.", http.StatusTooManyRequests)
				return
			}

			if password == ah.config.Admin.Password {
				// Valid password - reset failed attempts for this IP
				ah.loginAttempts.ResetAttempts(clientIP)

				// Valid password, proceed
				if isSSHProxy {
					log.Printf("[SSH Proxy Auth] Authenticated via X-Admin-Password header for %s", r.URL.Path)
				} else if isGPSDO {
					log.Printf("[GPSDO Proxy Auth] Authenticated via X-Admin-Password header for %s", r.URL.Path)
				}
				next(w, r)
				return
			}

			// Invalid password - record failed attempt
			attemptCount := ah.loginAttempts.RecordFailedAttempt(clientIP)

			// Check if we should apply temporary ban
			if attemptCount >= ah.config.Admin.MaxLoginAttempts {
				// Apply temporary ban
				banDuration := time.Duration(ah.config.Admin.LoginBanDuration) * time.Second
				reason := fmt.Sprintf("Too many failed X-Admin-Password attempts (%d)", attemptCount)
				if err := ah.ipBanManager.BanIPWithDuration(clientIP, reason, "rate_limiter", banDuration); err != nil {
					log.Printf("Failed to ban IP %s: %v", clientIP, err)
				} else {
					log.Printf("Temporarily banned IP %s for %v due to %d failed X-Admin-Password attempts", clientIP, banDuration, attemptCount)
				}
				http.Error(w, "Too many failed authentication attempts. Your IP has been temporarily banned.", http.StatusTooManyRequests)
				return
			}

			// Log the failed attempt
			remainingAttempts := ah.config.Admin.MaxLoginAttempts - attemptCount
			log.Printf("Failed X-Admin-Password attempt from %s (%d/%d attempts, %d remaining)",
				clientIP, attemptCount, ah.config.Admin.MaxLoginAttempts, remainingAttempts)

			// Invalid password
			if isSSHProxy {
				log.Printf("[SSH Proxy Auth] Invalid X-Admin-Password header for %s", r.URL.Path)
			} else if isGPSDO {
				log.Printf("[GPSDO Proxy Auth] Invalid X-Admin-Password header for %s", r.URL.Path)
			}
			http.Error(w, "Unauthorized - invalid password", http.StatusUnauthorized)
			return
		}

		// Fall back to cookie-based authentication
		cookie, err := r.Cookie("admin_session")
		if err != nil {
			// No admin_session cookie - this is expected for SSH proxy requests using X-Admin-Password header

			// Check if this is a browser request (not SSH proxy, GPSDO proxy, or API)
			if !isSSHProxy && !isGPSDO && isBrowserRequest(r) {
				// Redirect browsers to login page with return URL
				returnURL := r.URL.Path
				if r.URL.RawQuery != "" {
					returnURL += "?" + r.URL.RawQuery
				}
				redirectURL := "/admin.html?return=" + url.QueryEscape(returnURL)
				http.Redirect(w, r, redirectURL, http.StatusSeeOther)
				return
			}

			http.Error(w, "Unauthorized - no session or password", http.StatusUnauthorized)
			return
		}

		// SSH proxy authentication via cookie - no logging needed for normal operation

		// Validate session
		if !ah.adminSessions.ValidateSession(cookie.Value) {
			if isSSHProxy || isGPSDO {
				// Get more details about why validation failed
				ah.adminSessions.mu.RLock()
				session, exists := ah.adminSessions.sessions[cookie.Value]
				totalSessions := len(ah.adminSessions.sessions)
				ah.adminSessions.mu.RUnlock()

				if !exists {
					log.Printf("[SSH Proxy Auth] Session validation failed for %s: session token not found in store (total sessions: %d)", r.URL.Path, totalSessions)
				} else {
					expired := time.Now().After(session.ExpiresAt)
					log.Printf("[SSH Proxy Auth] Session validation failed for %s: session exists but expired=%v (created: %s, expires: %s, now: %s)",
						r.URL.Path, expired, session.CreatedAt.Format(time.RFC3339), session.ExpiresAt.Format(time.RFC3339), time.Now().Format(time.RFC3339))
				}
			}

			// Check if this is a browser request (not SSH proxy, GPSDO proxy, or API)
			if !isSSHProxy && !isGPSDO && isBrowserRequest(r) {
				// Redirect browsers to login page with return URL
				returnURL := r.URL.Path
				if r.URL.RawQuery != "" {
					returnURL += "?" + r.URL.RawQuery
				}
				redirectURL := "/admin.html?return=" + url.QueryEscape(returnURL)
				http.Redirect(w, r, redirectURL, http.StatusSeeOther)
				return
			}

			http.Error(w, "Unauthorized - invalid or expired session", http.StatusUnauthorized)
			return
		}

		// Session validation successful - no logging needed for normal operation

		next(w, r)
	}
}

// HandleConfig handles GET, PUT, PATCH requests for config
func (ah *AdminHandler) HandleConfig(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	switch r.Method {
	case http.MethodGet:
		ah.handleGetConfig(w, r)
	case http.MethodPut:
		ah.handlePutConfig(w, r)
	case http.MethodPatch:
		ah.handlePatchConfig(w, r)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// HandleConfigParseYAML accepts a YAML config body, parses it with the Go YAML library,
// and returns the result as JSON. This allows the admin UI to import exported config.yaml
// files directly, since the export format is YAML but the in-memory editor uses JSON.
func (ah *AdminHandler) HandleConfigParseYAML(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	body, err := io.ReadAll(io.LimitReader(r.Body, 10*1024*1024)) // 10 MB limit
	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to read request body: %v", err), http.StatusBadRequest)
		return
	}

	var configMap map[string]interface{}
	if err := yaml.Unmarshal(body, &configMap); err != nil {
		http.Error(w, fmt.Sprintf("Invalid YAML: %v", err), http.StatusBadRequest)
		return
	}

	// Remove admin password from response for security (same as handleGetConfig)
	if admin, ok := configMap["admin"].(map[string]interface{}); ok {
		admin["password"] = "********"
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(configMap); err != nil {
		log.Printf("Error encoding parsed YAML config: %v", err)
	}
}

// handleGetConfig returns the current configuration
func (ah *AdminHandler) handleGetConfig(w http.ResponseWriter, r *http.Request) {
	// Read the config file directly to get the raw YAML structure
	data, err := os.ReadFile(ah.configFile)
	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to read config file: %v", err), http.StatusInternalServerError)
		return
	}

	// Parse YAML into a generic map for dynamic structure
	var configMap map[string]interface{}
	if err := yaml.Unmarshal(data, &configMap); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse config: %v", err), http.StatusInternalServerError)
		return
	}

	// Remove admin password from response for security
	if admin, ok := configMap["admin"].(map[string]interface{}); ok {
		admin["password"] = "********"
	}

	// Ensure server section has known string fields present as empty strings (not nil/absent)
	// so the admin UI renders them with the correct textarea + hint + button treatment.
	// yaml.v3 parses bare empty values (custom_head_html: "") as nil, which JSON-encodes
	// as null, causing typeof value !== 'string' in the frontend and falling back to a
	// plain <input type="text"> instead of the customised textarea.
	if server, ok := configMap["server"].(map[string]interface{}); ok {
		if v, exists := server["custom_head_html"]; !exists || v == nil {
			server["custom_head_html"] = ""
		}
		if v, exists := server["custom_body_html"]; !exists || v == nil {
			server["custom_body_html"] = ""
		}
		if v, exists := server["custom_ads_txt"]; !exists || v == nil {
			server["custom_ads_txt"] = ""
		}
		// Ensure list fields are present as empty slices (not nil/absent) so the
		// admin UI renders them as editable lists rather than missing fields.
		if v, exists := server["trusted_proxy_ips"]; !exists || v == nil {
			server["trusted_proxy_ips"] = []interface{}{}
		}
		if v, exists := server["trusted_containers"]; !exists || v == nil {
			server["trusted_containers"] = []interface{}{}
		}
		if v, exists := server["enabled_widgets"]; !exists || v == nil {
			server["enabled_widgets"] = []interface{}{}
		}
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(configMap); err != nil {
		log.Printf("Error encoding config: %v", err)
	}
}

// handlePutConfig replaces the entire configuration
func (ah *AdminHandler) handlePutConfig(w http.ResponseWriter, r *http.Request) {
	// Check for restart flag
	restart := r.URL.Query().Get("restart") == "true"

	var newConfig map[string]interface{}
	if err := json.NewDecoder(r.Body).Decode(&newConfig); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	// Validate and handle admin password change
	passwordChanged := false
	if admin, ok := newConfig["admin"].(map[string]interface{}); ok {
		if pwd, ok := admin["password"].(string); ok && pwd != "" && pwd != "********" {
			// A new password is being set — validate it
			if len(pwd) < 16 {
				http.Error(w, "Admin password must be at least 16 characters", http.StatusBadRequest)
				return
			}
			for _, ch := range pwd {
				if !((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')) {
					http.Error(w, "Admin password must contain only alphanumeric characters (letters and numbers, no special characters)", http.StatusBadRequest)
					return
				}
			}
			passwordChanged = true
		} else {
			// No new password provided or masked — preserve existing
			admin["password"] = ah.config.Admin.Password
		}
	}

	if err := validateMainConfigCallsigns(newConfig); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	if err := prepareMCPAuthForSave(newConfig, currentMCPToken()); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	// Coerce every value to its declared Go type and prove the result loads
	// before writing. A bad value is a 400 here rather than a dead server later.
	yamlData, repairs, err := marshalMainConfigYAML(newConfig)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}
	for _, r := range repairs {
		log.Printf("Config save: corrected type of %s", r)
	}

	if err := writeConfigAtomic(ah.configFile, yamlData); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write config file: %v", err), http.StatusInternalServerError)
		return
	}
	applyMCPAuthFromYAML(yamlData)
	if !restart {
		ah.applyLiveFromYAML(yamlData)
	}

	// Trigger multicast-relay restart by creating restart trigger file
	// This ensures the multicast-relay picks up any changes to radiod multicast groups
	restartTriggerPath := "/var/run/restart-trigger/restart-multicast-relay"
	restartTriggerDir := filepath.Dir(restartTriggerPath)

	// Check if restart trigger directory exists (Docker environment)
	if _, err := os.Stat(restartTriggerDir); err == nil {
		// Create the restart trigger file
		if err := os.WriteFile(restartTriggerPath, []byte{}, 0644); err != nil {
			log.Printf("Warning: Failed to create multicast-relay restart trigger at %s: %v", restartTriggerPath, err)
		} else {
			log.Printf("Created multicast-relay restart trigger at %s", restartTriggerPath)
		}
	}

	// Hot-update the two server fields that are safe to apply without a restart.
	// Both handleIndexPage and handleAdsTxt read directly from the live config pointer
	// on every request, so mutating here takes effect immediately for the next request.
	if server, ok := newConfig["server"].(map[string]interface{}); ok {
		if v, ok := server["custom_head_html"].(string); ok {
			ah.config.Server.CustomHeadHTML = v
		}
		if v, ok := server["custom_body_html"].(string); ok {
			ah.config.Server.CustomBodyHTML = v
		}
		if v, ok := server["custom_ads_txt"].(string); ok {
			ah.config.Server.CustomAdsTxt = v
		}
	}

	// Hot-update antenna labels, default antenna, and force_sync — these are
	// values that the handler reads from the config pointer on every request,
	// so they take effect immediately without a restart.
	if antSwitch, ok := newConfig["ant_switch"].(map[string]interface{}); ok {
		if labelsRaw, ok := antSwitch["antenna_labels"].([]interface{}); ok {
			labels := make([]string, len(labelsRaw))
			for i, v := range labelsRaw {
				if s, ok := v.(string); ok {
					labels[i] = s
				}
			}

			// For backends that support on-device naming (e.g. uberant), push
			// any changed labels to the device so its OLED/web UI stays in sync.
			// This is non-fatal — the config save proceeds even if the push fails.
			if ah.antSwitchHandler != nil {
				if r, ok := ah.antSwitchHandler.backend.(antSwitchRenamer); ok {
					old := ah.config.AntSwitch.AntennaLabels
					for i, newLabel := range labels {
						oldLabel := ""
						if i < len(old) {
							oldLabel = old[i]
						}
						if newLabel == oldLabel {
							continue
						}
						port := i + 1
						if newLabel == "" {
							if err := r.ClearName(port); err != nil {
								log.Printf("AntSwitch: failed to clear name for port %d on device: %v", port, err)
							}
						} else {
							if err := r.SetName(port, newLabel); err != nil {
								log.Printf("AntSwitch: failed to push name for port %d to device: %v", port, err)
							}
						}
					}
				}
			}

			ah.config.AntSwitch.AntennaLabels = labels
		}
		if v, ok := antSwitch["default_antenna"].(float64); ok {
			ah.config.AntSwitch.DefaultAntenna = int(v)
		}
		if v, ok := antSwitch["apply_favourite_on_startup"].(bool); ok {
			ah.config.AntSwitch.ApplyFavouriteOnStartup = v
		}
		if v, ok := antSwitch["force_sync"].(bool); ok {
			ah.config.AntSwitch.ForceSync = v
		}
	}

	// Hot-update the GPSDO proxy so that host/port changes take effect
	// immediately without a server restart.
	if ah.gpsdoProxy != nil {
		newGPSDO := GPSDOConfig{
			Host: "ubersdr-leobodnar", // defaults
			Port: 5123,
		}
		if gpsdo, ok := newConfig["gpsdo"].(map[string]interface{}); ok {
			if v, ok := gpsdo["host"].(string); ok && v != "" {
				newGPSDO.Host = v
			}
			if v, ok := gpsdo["port"].(float64); ok && v > 0 {
				newGPSDO.Port = int(v)
			}
		}
		ah.gpsdoProxy.Reconfigure(&newGPSDO)
	}

	w.WriteHeader(http.StatusOK)

	if restart {
		// Trigger restart after response is sent
		ah.restartServer()
		if err := json.NewEncoder(w).Encode(map[string]interface{}{
			"status":           "success",
			"message":          "Configuration updated. Server is restarting...",
			"restart":          true,
			"password_changed": passwordChanged,
		}); err != nil {
			log.Printf("Error encoding config update response: %v", err)
		}
	} else {
		if err := json.NewEncoder(w).Encode(map[string]interface{}{
			"status":           "success",
			"message":          "Configuration updated. Restart server to apply changes.",
			"password_changed": passwordChanged,
		}); err != nil {
			log.Printf("Error encoding config update response: %v", err)
		}
	}
}

// handlePatchConfig updates specific configuration values
func (ah *AdminHandler) handlePatchConfig(w http.ResponseWriter, r *http.Request) {
	// Check for restart flag
	restart := r.URL.Query().Get("restart") == "true"

	var updates map[string]interface{}
	if err := json.NewDecoder(r.Body).Decode(&updates); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	yamlData, code, err := ah.patchConfigFile(updates)
	if err != nil {
		http.Error(w, err.Error(), code)
		return
	}

	w.WriteHeader(http.StatusOK)

	if restart {
		// Trigger restart after response is sent
		ah.restartServer()
		if err := json.NewEncoder(w).Encode(map[string]interface{}{
			"status":  "success",
			"message": "Configuration updated. Server is restarting...",
			"restart": true,
		}); err != nil {
			log.Printf("Error encoding config patch response: %v", err)
		}
		return
	}

	ah.applyLiveFromYAML(yamlData)
	msg := "Configuration updated. Restart server to apply changes."
	if allLiveConfigKeys(updates) {
		msg = "Configuration updated and applied (no restart needed)."
	}
	if err := json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": msg,
	}); err != nil {
		log.Printf("Error encoding config patch response: %v", err)
	}
}

// patchConfigFile applies dotted-key updates (e.g. "server.listen") to
// config.yaml: read, set, the same coerce-and-validate gate as a full save,
// then an atomic write. It returns what was written, or an error with the
// HTTP status it calls for. Nothing is applied to the running server here.
func (ah *AdminHandler) patchConfigFile(updates map[string]interface{}) ([]byte, int, error) {
	ah.configWriteMu.Lock()
	defer ah.configWriteMu.Unlock()

	data, err := os.ReadFile(ah.configFile)
	if err != nil {
		return nil, http.StatusInternalServerError, fmt.Errorf("Failed to read config file: %v", err)
	}

	var configMap map[string]interface{}
	if err := yaml.Unmarshal(data, &configMap); err != nil {
		return nil, http.StatusInternalServerError, fmt.Errorf("Failed to parse config: %v", err)
	}
	if configMap == nil {
		configMap = map[string]interface{}{}
	}

	// Apply updates using dot notation (e.g., "server.listen" -> configMap["server"]["listen"])
	for key, value := range updates {
		if err := ah.setNestedValue(configMap, key, value); err != nil {
			return nil, http.StatusBadRequest, fmt.Errorf("Failed to update %s: %v", key, err)
		}
	}

	// Check only the callsigns this patch touches, so an unrelated patch is
	// not refused because of a value already on disk.
	if v, ok := updates["admin.callsign"].(string); ok {
		if err := validateConfigCallsign("Callsign", v, false); err != nil {
			return nil, http.StatusBadRequest, err
		}
	}
	if v, ok := updates["dxcluster.callsign"].(string); ok && strings.TrimSpace(v) != "" {
		if err := validateConfigCallsign("DX cluster callsign", v, true); err != nil {
			return nil, http.StatusBadRequest, err
		}
	}

	if err := prepareMCPAuthForSave(configMap, currentMCPToken()); err != nil {
		return nil, http.StatusBadRequest, err
	}

	// Same coerce-and-validate gate as the full PUT.
	yamlData, repairs, err := marshalMainConfigYAML(configMap)
	if err != nil {
		return nil, http.StatusBadRequest, fmt.Errorf("Invalid configuration value: %v", err)
	}
	for _, r := range repairs {
		log.Printf("Config patch: corrected type of %s", r)
	}

	if err := writeConfigAtomic(ah.configFile, yamlData); err != nil {
		return nil, http.StatusInternalServerError, fmt.Errorf("Failed to write config file: %v", err)
	}
	applyMCPAuthFromYAML(yamlData)
	return yamlData, http.StatusOK, nil
}

// liveConfigSections are the config.yaml sections a save applies to the
// running server at once, with no restart (applyLiveFromYAML).
var liveConfigSections = []string{"skimmer_feed", "server.human_check"}

// allLiveConfigKeys reports whether every dotted key of a patch is in a
// section applied live, so the patch needs no restart.
func allLiveConfigKeys(updates map[string]interface{}) bool {
	if len(updates) == 0 {
		return false
	}
	for key := range updates {
		live := false
		for _, sec := range liveConfigSections {
			if key == sec || strings.HasPrefix(key, sec+".") {
				live = true
				break
			}
		}
		if !live {
			return false
		}
	}
	return true
}

// applyLiveFromYAML applies to the running server the settings that need no
// restart, from config.yaml as just written: the skimmer feed and the human
// check. Read back from what was written, so the values are the coerced ones.
func (ah *AdminHandler) applyLiveFromYAML(yamlData []byte) {
	var configMap map[string]interface{}
	if err := yaml.Unmarshal(yamlData, &configMap); err != nil {
		log.Printf("Config: could not apply live settings: %v", err)
		return
	}
	ah.applySkimmerFeedLive(skimmerFeedSettingsFrom(configMap))

	var c struct {
		Server struct {
			HumanCheck HumanCheckConfig `yaml:"human_check"`
		} `yaml:"server"`
	}
	if err := yaml.Unmarshal(yamlData, &c); err != nil {
		log.Printf("Config: could not apply the human check: %v", err)
	} else if ah.sessions != nil && ah.sessions.humanCheck != nil {
		ah.sessions.humanCheck.Configure(c.Server.HumanCheck)
		if ah.config != nil && ah.config.humanCheckOn != nil {
			ah.config.humanCheckOn.Store(c.Server.HumanCheck.Enabled)
		}
	}
}

// applySkimmerFeedLive switches the skimmer feed as config.yaml now says (see
// applySkimmerFeed), one switch at a time.
func (ah *AdminHandler) applySkimmerFeedLive(s skimmerFeedSettings) (bool, []string) {
	if ah.config == nil {
		return false, nil
	}
	ah.skimmerFeedMu.Lock()
	defer ah.skimmerFeedMu.Unlock()
	return applySkimmerFeed(ah.config, ah.cwSkimmerConfig, ah.skimmerFeed, ah.multiDecoder, ah.cwSkimmerClient, s)
}

// setNestedValue sets a value in a nested map using dot notation
func (ah *AdminHandler) setNestedValue(m map[string]interface{}, path string, value interface{}) error {
	keys := strings.Split(path, ".")
	current := m

	// Navigate to the parent of the target key
	for i := 0; i < len(keys)-1; i++ {
		key := keys[i]
		if next, ok := current[key].(map[string]interface{}); ok {
			current = next
		} else {
			// Create intermediate maps if they don't exist
			newMap := make(map[string]interface{})
			current[key] = newMap
			current = newMap
		}
	}

	// Set the final value as supplied. Typing is not this function's job any
	// more: marshalMainConfigYAML coerces the whole map against the schema
	// afterwards, which knows the field's declared Go type rather than having
	// to guess it from whatever value the file happened to hold.
	finalKey := keys[len(keys)-1]
	current[finalKey] = value
	return nil
}

// HandleConfigSchema returns the configuration schema for the frontend
func (ah *AdminHandler) HandleConfigSchema(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Read the config file to get structure with comments
	data, err := os.ReadFile(ah.configFile)
	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to read config file: %v", err), http.StatusInternalServerError)
		return
	}

	schema := map[string]interface{}{
		"raw_yaml": string(data),
		"sections": []string{"admin", "radiod", "server", "audio", "spectrum", "logging"},
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(schema)
}

// HandleBookmarks handles GET, POST, PUT, DELETE requests for bookmarks
func (ah *AdminHandler) HandleBookmarks(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	switch r.Method {
	case http.MethodGet:
		ah.handleGetBookmarks(w, r)
	case http.MethodPost:
		ah.handleAddBookmark(w, r)
	case http.MethodPut:
		ah.handleUpdateBookmarks(w, r)
	case http.MethodDelete:
		ah.handleDeleteBookmark(w, r)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// handleGetBookmarks returns all bookmarks
func (ah *AdminHandler) handleGetBookmarks(w http.ResponseWriter, r *http.Request) {
	data, err := os.ReadFile(ah.getConfigPath("bookmarks.yaml"))
	if err != nil {
		// If file doesn't exist, return empty bookmarks
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]interface{}{"bookmarks": []interface{}{}})
		return
	}

	var bookmarksConfig map[string]interface{}
	if err := yaml.Unmarshal(data, &bookmarksConfig); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse bookmarks: %v", err), http.StatusInternalServerError)
		return
	}

	// Sort bookmarks alphabetically by name, then by frequency
	if bookmarks, ok := bookmarksConfig["bookmarks"].([]interface{}); ok {
		sort.Slice(bookmarks, func(i, j int) bool {
			bookmarkI, okI := bookmarks[i].(map[string]interface{})
			bookmarkJ, okJ := bookmarks[j].(map[string]interface{})
			if !okI || !okJ {
				return false
			}
			nameI, okI := bookmarkI["name"].(string)
			nameJ, okJ := bookmarkJ["name"].(string)
			if !okI || !okJ {
				return false
			}

			// Compare names (case-insensitive)
			lowerNameI := strings.ToLower(nameI)
			lowerNameJ := strings.ToLower(nameJ)
			if lowerNameI != lowerNameJ {
				return lowerNameI < lowerNameJ
			}

			// If names are equal, compare frequencies
			freqI, okI := bookmarkI["frequency"].(uint64)
			freqJ, okJ := bookmarkJ["frequency"].(uint64)
			if okI && okJ {
				return freqI < freqJ
			}
			// Handle int type as well (YAML might parse as int)
			if !okI {
				if freqIntI, ok := bookmarkI["frequency"].(int); ok {
					freqI = uint64(freqIntI)
					okI = true
				}
			}
			if !okJ {
				if freqIntJ, ok := bookmarkJ["frequency"].(int); ok {
					freqJ = uint64(freqIntJ)
					okJ = true
				}
			}
			if okI && okJ {
				return freqI < freqJ
			}
			return false
		})
		bookmarksConfig["bookmarks"] = bookmarks
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(bookmarksConfig)
}

// handleAddBookmark adds a new bookmark
func (ah *AdminHandler) handleAddBookmark(w http.ResponseWriter, r *http.Request) {
	var newBookmark Bookmark
	if err := json.NewDecoder(r.Body).Decode(&newBookmark); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	// Validate bookmark
	if newBookmark.Name == "" || newBookmark.Frequency == 0 || newBookmark.Mode == "" {
		http.Error(w, "Name, frequency, and mode are required", http.StatusBadRequest)
		return
	}

	// Reject bookmarks outside what this receiver covers (see receiver_span.go)
	rx := ah.config.Receiver
	if newBookmark.Frequency < rx.MinFreq() || newBookmark.Frequency > rx.MaxFreq() {
		http.Error(w, fmt.Sprintf("Frequency %d Hz is outside the valid range (%.0f kHz – %.3f MHz)",
			newBookmark.Frequency, float64(rx.MinFreq())/1e3, float64(rx.MaxFreq())/1e6), http.StatusBadRequest)
		return
	}

	// Read existing bookmarks
	var bookmarksConfig map[string]interface{}
	data, err := os.ReadFile(ah.getConfigPath("bookmarks.yaml"))
	if err == nil {
		yaml.Unmarshal(data, &bookmarksConfig)
	} else {
		bookmarksConfig = make(map[string]interface{})
	}

	// Get bookmarks array
	var bookmarks []interface{}
	if existing, ok := bookmarksConfig["bookmarks"].([]interface{}); ok {
		bookmarks = existing
	}

	// Add new bookmark
	bookmarkMap := map[string]interface{}{
		"name":      newBookmark.Name,
		"frequency": newBookmark.Frequency,
		"mode":      newBookmark.Mode,
	}
	// Only add optional fields if they are not empty/nil
	if newBookmark.Group != "" {
		bookmarkMap["group"] = newBookmark.Group
	}
	if newBookmark.Extension != "" {
		bookmarkMap["extension"] = newBookmark.Extension
	}
	if newBookmark.Comment != "" {
		bookmarkMap["comment"] = newBookmark.Comment
	}
	if newBookmark.BandwidthLow != nil {
		bookmarkMap["bandwidth_low"] = *newBookmark.BandwidthLow
	}
	if newBookmark.BandwidthHigh != nil {
		bookmarkMap["bandwidth_high"] = *newBookmark.BandwidthHigh
	}
	bookmarks = append(bookmarks, bookmarkMap)
	bookmarksConfig["bookmarks"] = bookmarks

	// Write back to file
	yamlData, _, err := marshalCheckedYAML(bookmarksConfig, configRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(ah.getConfigPath("bookmarks.yaml"), yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write bookmarks file: %v", err), http.StatusInternalServerError)
		return
	}

	// Reload bookmarks into memory
	if err := ah.reloadBookmarks(); err != nil {
		log.Printf("Warning: Failed to reload bookmarks after add: %v", err)
	}

	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Bookmark added successfully",
	})
}

// yamlFreqToUint64 extracts a frequency value from a YAML-decoded map entry.
//
// yaml.v3 decodes YAML integers into Go's int type on 64-bit platforms.
// However, when bookmarks are saved via the bulk-replace PUT path the JSON
// body is decoded into map[string]interface{}, which causes encoding/json to
// produce float64 for all numbers.  yaml.Marshal then writes those as
// floating-point literals (e.g. 2.105e+07), which yaml.Unmarshal reads back
// as float64.  We therefore must handle all three numeric types.
func yamlFreqToUint64(v interface{}) (uint64, bool) {
	switch f := v.(type) {
	case uint64:
		return f, true
	case int:
		if f >= 0 {
			return uint64(f), true
		}
	case float64:
		if f >= 0 {
			return uint64(f), true
		}
	}
	return 0, false
}

// handleUpdateBookmarks updates a single bookmark by name+frequency or replaces all bookmarks
func (ah *AdminHandler) handleUpdateBookmarks(w http.ResponseWriter, r *http.Request) {
	nameParam := r.URL.Query().Get("name")
	freqParam := r.URL.Query().Get("frequency")

	// If no name/frequency provided, replace all bookmarks (for import functionality)
	if nameParam == "" || freqParam == "" {
		// Decode into a typed wrapper so that encoding/json uses the correct
		// Go types (uint64 for frequency) rather than float64 for all numbers.
		// This prevents frequencies from being written as floating-point
		// literals in the YAML file, which would break subsequent lookups.
		var incoming struct {
			Bookmarks []Bookmark `json:"bookmarks"`
		}
		if err := json.NewDecoder(r.Body).Decode(&incoming); err != nil {
			http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
			return
		}

		// Filter out bookmarks outside what this receiver covers.
		rx := ah.config.Receiver
		accepted := incoming.Bookmarks[:0]
		skippedCount := 0
		for _, b := range incoming.Bookmarks {
			if b.Frequency >= rx.MinFreq() && b.Frequency <= rx.MaxFreq() {
				accepted = append(accepted, b)
			} else {
				skippedCount++
				log.Printf("Skipping bookmark '%s' at %d Hz: outside the receiver range (%d–%d Hz)", b.Name, b.Frequency, rx.MinFreq(), rx.MaxFreq())
			}
		}
		incoming.Bookmarks = accepted

		// Re-wrap as the map shape the YAML file expects.
		bookmarksConfig := map[string]interface{}{
			"bookmarks": incoming.Bookmarks,
		}

		// Backup existing file with timestamp before replacing
		bookmarksPath := ah.getConfigPath("bookmarks.yaml")
		if _, err := os.Stat(bookmarksPath); err == nil {
			// File exists, create backup with timestamp
			timestamp := time.Now().Format("20060102-150405")
			backupPath := fmt.Sprintf("%s.%s", bookmarksPath, timestamp)
			if err := os.Rename(bookmarksPath, backupPath); err != nil {
				log.Printf("Warning: Failed to backup bookmarks.yaml: %v", err)
			} else {
				log.Printf("Backed up bookmarks.yaml to %s", backupPath)
			}
		}

		// Convert to YAML and write to file
		yamlData, _, err := marshalCheckedYAML(bookmarksConfig, configRootType)
		if err != nil {
			http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
			return
		}

		if err := os.WriteFile(bookmarksPath, yamlData, 0644); err != nil {
			http.Error(w, fmt.Sprintf("Failed to write bookmarks file: %v", err), http.StatusInternalServerError)
			return
		}

		// Reload bookmarks into memory
		if err := ah.reloadBookmarks(); err != nil {
			log.Printf("Warning: Failed to reload bookmarks after update: %v", err)
		}

		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"status":   "success",
			"message":  "Bookmarks updated successfully",
			"accepted": len(incoming.Bookmarks),
			"skipped":  skippedCount,
		})
		return
	}

	// Update single bookmark by name+frequency
	originalFreq, err := strconv.ParseUint(freqParam, 10, 64)
	if err != nil {
		http.Error(w, "Invalid frequency parameter", http.StatusBadRequest)
		return
	}

	var updatedBookmark Bookmark
	if err := json.NewDecoder(r.Body).Decode(&updatedBookmark); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	// Validate bookmark
	if updatedBookmark.Name == "" || updatedBookmark.Frequency == 0 || updatedBookmark.Mode == "" {
		http.Error(w, "Name, frequency, and mode are required", http.StatusBadRequest)
		return
	}

	// Reject updated frequency outside what this receiver covers
	rx := ah.config.Receiver
	if updatedBookmark.Frequency < rx.MinFreq() || updatedBookmark.Frequency > rx.MaxFreq() {
		http.Error(w, fmt.Sprintf("Frequency %d Hz is outside the valid range (%.0f kHz – %.3f MHz)",
			updatedBookmark.Frequency, float64(rx.MinFreq())/1e3, float64(rx.MaxFreq())/1e6), http.StatusBadRequest)
		return
	}

	// Read existing bookmarks
	data, err := os.ReadFile(ah.getConfigPath("bookmarks.yaml"))
	if err != nil {
		http.Error(w, "Failed to read bookmarks file", http.StatusInternalServerError)
		return
	}

	var bookmarksConfig map[string]interface{}
	if err := yaml.Unmarshal(data, &bookmarksConfig); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse bookmarks: %v", err), http.StatusInternalServerError)
		return
	}

	// Get bookmarks array
	bookmarks, ok := bookmarksConfig["bookmarks"].([]interface{})
	if !ok {
		http.Error(w, "Invalid bookmarks configuration", http.StatusInternalServerError)
		return
	}

	// Find bookmark by name+frequency
	bookmarkIndex := -1
	for i, bookmarkInterface := range bookmarks {
		if bookmarkMap, ok := bookmarkInterface.(map[string]interface{}); ok {
			name, nameOk := bookmarkMap["name"].(string)
			freq, _ := yamlFreqToUint64(bookmarkMap["frequency"])

			if nameOk && name == nameParam && freq == originalFreq {
				bookmarkIndex = i
				break
			}
		}
	}

	if bookmarkIndex == -1 {
		http.Error(w, fmt.Sprintf("Bookmark '%s' at %d Hz not found", nameParam, originalFreq), http.StatusNotFound)
		return
	}

	// Update bookmark at index
	bookmarkMap := map[string]interface{}{
		"name":      updatedBookmark.Name,
		"frequency": updatedBookmark.Frequency,
		"mode":      updatedBookmark.Mode,
	}
	// Only add optional fields if they are not empty/nil
	if updatedBookmark.Group != "" {
		bookmarkMap["group"] = updatedBookmark.Group
	}
	if updatedBookmark.Extension != "" {
		bookmarkMap["extension"] = updatedBookmark.Extension
	}
	if updatedBookmark.Comment != "" {
		bookmarkMap["comment"] = updatedBookmark.Comment
	}
	if updatedBookmark.BandwidthLow != nil {
		bookmarkMap["bandwidth_low"] = *updatedBookmark.BandwidthLow
	}
	if updatedBookmark.BandwidthHigh != nil {
		bookmarkMap["bandwidth_high"] = *updatedBookmark.BandwidthHigh
	}
	bookmarks[bookmarkIndex] = bookmarkMap
	bookmarksConfig["bookmarks"] = bookmarks

	// Write back to file
	yamlData, _, err := marshalCheckedYAML(bookmarksConfig, configRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(ah.getConfigPath("bookmarks.yaml"), yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write bookmarks file: %v", err), http.StatusInternalServerError)
		return
	}

	// Reload bookmarks into memory
	if err := ah.reloadBookmarks(); err != nil {
		log.Printf("Warning: Failed to reload bookmarks after update: %v", err)
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Bookmark updated successfully",
	})
}

// handleDeleteBookmark deletes a bookmark by name+frequency
func (ah *AdminHandler) handleDeleteBookmark(w http.ResponseWriter, r *http.Request) {
	nameParam := r.URL.Query().Get("name")
	freqParam := r.URL.Query().Get("frequency")

	if nameParam == "" || freqParam == "" {
		http.Error(w, "Name and frequency parameters required", http.StatusBadRequest)
		return
	}

	freq, err := strconv.ParseUint(freqParam, 10, 64)
	if err != nil {
		http.Error(w, "Invalid frequency parameter", http.StatusBadRequest)
		return
	}

	// Read existing bookmarks
	data, err := os.ReadFile(ah.getConfigPath("bookmarks.yaml"))
	if err != nil {
		http.Error(w, "Failed to read bookmarks file", http.StatusInternalServerError)
		return
	}

	var bookmarksConfig map[string]interface{}
	if err := yaml.Unmarshal(data, &bookmarksConfig); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse bookmarks: %v", err), http.StatusInternalServerError)
		return
	}

	// Get bookmarks array
	bookmarks, ok := bookmarksConfig["bookmarks"].([]interface{})
	if !ok {
		http.Error(w, "Invalid bookmarks configuration", http.StatusInternalServerError)
		return
	}

	// Find bookmark by name+frequency
	bookmarkIndex := -1
	for i, bookmarkInterface := range bookmarks {
		if bookmarkMap, ok := bookmarkInterface.(map[string]interface{}); ok {
			name, nameOk := bookmarkMap["name"].(string)
			bookmarkFreq, _ := yamlFreqToUint64(bookmarkMap["frequency"])

			if nameOk && name == nameParam && bookmarkFreq == freq {
				bookmarkIndex = i
				break
			}
		}
	}

	if bookmarkIndex == -1 {
		http.Error(w, fmt.Sprintf("Bookmark '%s' at %d Hz not found", nameParam, freq), http.StatusNotFound)
		return
	}

	// Remove bookmark at index
	bookmarks = append(bookmarks[:bookmarkIndex], bookmarks[bookmarkIndex+1:]...)
	bookmarksConfig["bookmarks"] = bookmarks

	// Write back to file
	yamlData, _, err := marshalCheckedYAML(bookmarksConfig, configRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(ah.getConfigPath("bookmarks.yaml"), yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write bookmarks file: %v", err), http.StatusInternalServerError)
		return
	}

	// Reload bookmarks into memory
	if err := ah.reloadBookmarks(); err != nil {
		log.Printf("Warning: Failed to reload bookmarks after delete: %v", err)
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Bookmark deleted successfully",
	})
}

// reloadBookmarks reloads bookmarks from bookmarks.yaml into memory
func (ah *AdminHandler) reloadBookmarks() error {
	bookmarksConfig, err := LoadConfig(ah.getConfigPath("bookmarks.yaml"))
	if err != nil {
		return fmt.Errorf("failed to reload bookmarks: %w", err)
	}
	ah.config.Bookmarks = bookmarksConfig.Bookmarks
	log.Printf("Reloaded %d bookmarks from bookmarks.yaml", len(ah.config.Bookmarks))
	return nil
}

// HandleBands handles GET, POST, PUT, DELETE requests for bands
func (ah *AdminHandler) HandleBands(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	switch r.Method {
	case http.MethodGet:
		ah.handleGetBands(w, r)
	case http.MethodPost:
		ah.handleAddBand(w, r)
	case http.MethodPut:
		ah.handleUpdateBands(w, r)
	case http.MethodDelete:
		ah.handleDeleteBand(w, r)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// handleGetBands returns all bands sorted by group name, then by start frequency
func (ah *AdminHandler) handleGetBands(w http.ResponseWriter, r *http.Request) {
	data, err := os.ReadFile(ah.getConfigPath("bands.yaml"))
	if err != nil {
		// If file doesn't exist, return empty bands
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]interface{}{"bands": []interface{}{}})
		return
	}

	var bandsConfig map[string]interface{}
	if err := yaml.Unmarshal(data, &bandsConfig); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse bands: %v", err), http.StatusInternalServerError)
		return
	}

	// Sort bands by group name (case-insensitive), then by start frequency
	if bands, ok := bandsConfig["bands"].([]interface{}); ok {
		sort.Slice(bands, func(i, j int) bool {
			bandI, okI := bands[i].(map[string]interface{})
			bandJ, okJ := bands[j].(map[string]interface{})
			if !okI || !okJ {
				return false
			}

			// Get group names (empty string if not present)
			groupI, _ := bandI["group"].(string)
			groupJ, _ := bandJ["group"].(string)

			// Compare groups (case-insensitive)
			lowerGroupI := strings.ToLower(groupI)
			lowerGroupJ := strings.ToLower(groupJ)
			if lowerGroupI != lowerGroupJ {
				return lowerGroupI < lowerGroupJ
			}

			// If groups are equal, compare start frequencies
			startI, okI := bandI["start"].(uint64)
			startJ, okJ := bandJ["start"].(uint64)
			if okI && okJ {
				return startI < startJ
			}
			// Handle int type as well (YAML might parse as int)
			if !okI {
				if startIntI, ok := bandI["start"].(int); ok {
					startI = uint64(startIntI)
					okI = true
				}
			}
			if !okJ {
				if startIntJ, ok := bandJ["start"].(int); ok {
					startJ = uint64(startIntJ)
					okJ = true
				}
			}
			if okI && okJ {
				return startI < startJ
			}
			return false
		})
		bandsConfig["bands"] = bands
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(bandsConfig)
}

// validateAndClampBandFrequencies validates and clamps band frequencies to what this
// receiver covers.
// Returns error if band is completely outside the valid range, otherwise clamps and returns nil
func validateAndClampBandFrequencies(band *Band, rx ReceiverConfig) error {
	minFreq := rx.MinFreq()
	maxFreq := rx.MaxFreq()

	// Reject bands that fall entirely outside the receiver
	if band.End < minFreq {
		return fmt.Errorf("band ends below minimum frequency (%.0f kHz)", float64(minFreq)/1e3)
	}
	if band.Start > maxFreq {
		return fmt.Errorf("band starts above maximum frequency (%.3f MHz)", float64(maxFreq)/1e6)
	}

	// Clamp to the receiver's bottom
	if band.Start < minFreq {
		log.Printf("Clamping band '%s' start frequency from %d Hz to %d Hz", band.Label, band.Start, minFreq)
		band.Start = minFreq
	}

	// Clamp to the receiver's top
	if band.End > maxFreq {
		log.Printf("Clamping band '%s' end frequency from %d Hz to %d Hz", band.Label, band.End, maxFreq)
		band.End = maxFreq
	}

	return nil
}

// handleAddBand adds a new band
func (ah *AdminHandler) handleAddBand(w http.ResponseWriter, r *http.Request) {
	var newBand Band
	if err := json.NewDecoder(r.Body).Decode(&newBand); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	// Validate band
	if newBand.Label == "" || newBand.Start == 0 || newBand.End == 0 {
		http.Error(w, "Label, start, and end are required", http.StatusBadRequest)
		return
	}

	if newBand.Start >= newBand.End {
		http.Error(w, "Start frequency must be less than end frequency", http.StatusBadRequest)
		return
	}

	// Validate button_name length
	if len(newBand.ButtonName) > 10 {
		http.Error(w, "Button name must be 10 characters or fewer", http.StatusBadRequest)
		return
	}

	// Validate and clamp frequencies to valid range (10 kHz - 30 MHz)
	if err := validateAndClampBandFrequencies(&newBand, ah.config.Receiver); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	// Read existing bands
	var bandsConfig map[string]interface{}
	data, err := os.ReadFile(ah.getConfigPath("bands.yaml"))
	if err == nil {
		yaml.Unmarshal(data, &bandsConfig)
	} else {
		bandsConfig = make(map[string]interface{})
	}

	// Get bands array
	var bands []interface{}
	if existing, ok := bandsConfig["bands"].([]interface{}); ok {
		bands = existing
	}

	// Check for duplicate label
	for _, bandInterface := range bands {
		if bandMap, ok := bandInterface.(map[string]interface{}); ok {
			if label, ok := bandMap["label"].(string); ok && label == newBand.Label {
				http.Error(w, fmt.Sprintf("A band with label '%s' already exists", newBand.Label), http.StatusConflict)
				return
			}
		}
	}

	// Add new band
	bandMap := map[string]interface{}{
		"label": newBand.Label,
		"start": newBand.Start,
		"end":   newBand.End,
	}
	if newBand.Group != "" {
		bandMap["group"] = newBand.Group
	}
	if newBand.Mode != "" {
		bandMap["mode"] = newBand.Mode
	}
	if newBand.ButtonName != "" {
		bandMap["button_name"] = newBand.ButtonName
	}
	bands = append(bands, bandMap)
	bandsConfig["bands"] = bands

	// Write back to file
	yamlData, _, err := marshalCheckedYAML(bandsConfig, configRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(ah.getConfigPath("bands.yaml"), yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write bands file: %v", err), http.StatusInternalServerError)
		return
	}

	// Reload bands into memory
	if err := ah.reloadBands(); err != nil {
		log.Printf("Warning: Failed to reload bands after add: %v", err)
	}

	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Band added successfully",
	})
}

// handleUpdateBands updates a single band by label or replaces all bands
func (ah *AdminHandler) handleUpdateBands(w http.ResponseWriter, r *http.Request) {
	labelParam := r.URL.Query().Get("label")

	// If no label provided, replace all bands (for import functionality)
	if labelParam == "" {
		var bandsConfig map[string]interface{}
		if err := json.NewDecoder(r.Body).Decode(&bandsConfig); err != nil {
			http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
			return
		}

		// Validate and clamp all imported bands
		if bandsArray, ok := bandsConfig["bands"].([]interface{}); ok {
			validBands := []interface{}{}
			skippedCount := 0

			for _, bandInterface := range bandsArray {
				bandMap, ok := bandInterface.(map[string]interface{})
				if !ok {
					continue
				}

				// Convert to Band struct for validation
				band := Band{
					Label: fmt.Sprintf("%v", bandMap["label"]),
				}

				// Parse start frequency
				switch v := bandMap["start"].(type) {
				case float64:
					band.Start = uint64(v)
				case int:
					band.Start = uint64(v)
				case int64:
					band.Start = uint64(v)
				case uint64:
					band.Start = v
				}

				// Parse end frequency
				switch v := bandMap["end"].(type) {
				case float64:
					band.End = uint64(v)
				case int:
					band.End = uint64(v)
				case int64:
					band.End = uint64(v)
				case uint64:
					band.End = v
				}

				// Parse optional fields
				if group, ok := bandMap["group"].(string); ok {
					band.Group = group
				}
				if mode, ok := bandMap["mode"].(string); ok {
					band.Mode = mode
				}

				// Validate basic requirements
				if band.Label == "" || band.Start == 0 || band.End == 0 {
					skippedCount++
					continue
				}

				if band.Start >= band.End {
					skippedCount++
					continue
				}

				// Validate and clamp frequencies
				if err := validateAndClampBandFrequencies(&band, ah.config.Receiver); err != nil {
					log.Printf("Skipping band '%s': %v", band.Label, err)
					skippedCount++
					continue
				}

				// Update the map with clamped values
				bandMap["start"] = band.Start
				bandMap["end"] = band.End
				validBands = append(validBands, bandMap)
			}

			bandsConfig["bands"] = validBands

			if skippedCount > 0 {
				log.Printf("Skipped %d invalid band(s) during import", skippedCount)
			}
		}

		// Backup existing file with timestamp before replacing
		bandsPath := ah.getConfigPath("bands.yaml")
		if _, err := os.Stat(bandsPath); err == nil {
			// File exists, create backup with timestamp
			timestamp := time.Now().Format("20060102-150405")
			backupPath := fmt.Sprintf("%s.%s", bandsPath, timestamp)
			if err := os.Rename(bandsPath, backupPath); err != nil {
				log.Printf("Warning: Failed to backup bands.yaml: %v", err)
			} else {
				log.Printf("Backed up bands.yaml to %s", backupPath)
			}
		}

		// Convert to YAML and write to file
		yamlData, _, err := marshalCheckedYAML(bandsConfig, configRootType)
		if err != nil {
			http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
			return
		}

		if err := os.WriteFile(bandsPath, yamlData, 0644); err != nil {
			http.Error(w, fmt.Sprintf("Failed to write bands file: %v", err), http.StatusInternalServerError)
			return
		}

		// Reload bands into memory
		if err := ah.reloadBands(); err != nil {
			log.Printf("Warning: Failed to reload bands after update: %v", err)
		}

		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]string{
			"status":  "success",
			"message": "Bands updated successfully",
		})
		return
	}

	// Update single band by label
	var updatedBand Band
	if err := json.NewDecoder(r.Body).Decode(&updatedBand); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	// Validate band
	if updatedBand.Label == "" || updatedBand.Start == 0 || updatedBand.End == 0 {
		http.Error(w, "Label, start, and end are required", http.StatusBadRequest)
		return
	}

	if updatedBand.Start >= updatedBand.End {
		http.Error(w, "Start frequency must be less than end frequency", http.StatusBadRequest)
		return
	}

	// Validate button_name length
	if len(updatedBand.ButtonName) > 10 {
		http.Error(w, "Button name must be 10 characters or fewer", http.StatusBadRequest)
		return
	}

	// Validate and clamp frequencies to valid range (10 kHz - 30 MHz)
	if err := validateAndClampBandFrequencies(&updatedBand, ah.config.Receiver); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	// Read existing bands
	data, err := os.ReadFile(ah.getConfigPath("bands.yaml"))
	if err != nil {
		http.Error(w, "Failed to read bands file", http.StatusInternalServerError)
		return
	}

	var bandsConfig map[string]interface{}
	if err := yaml.Unmarshal(data, &bandsConfig); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse bands: %v", err), http.StatusInternalServerError)
		return
	}

	// Get bands array
	bands, ok := bandsConfig["bands"].([]interface{})
	if !ok {
		http.Error(w, "Invalid bands configuration", http.StatusInternalServerError)
		return
	}

	// Find band by label
	bandIndex := -1
	for i, bandInterface := range bands {
		if bandMap, ok := bandInterface.(map[string]interface{}); ok {
			if label, ok := bandMap["label"].(string); ok && label == labelParam {
				bandIndex = i
				break
			}
		}
	}

	if bandIndex == -1 {
		http.Error(w, fmt.Sprintf("Band with label '%s' not found", labelParam), http.StatusNotFound)
		return
	}

	// Check for duplicate labels (if label is being changed)
	if updatedBand.Label != labelParam {
		for i, bandInterface := range bands {
			if i == bandIndex {
				continue // Skip the band we're editing
			}
			if bandMap, ok := bandInterface.(map[string]interface{}); ok {
				if label, ok := bandMap["label"].(string); ok && label == updatedBand.Label {
					http.Error(w, fmt.Sprintf("A band with label '%s' already exists", updatedBand.Label), http.StatusConflict)
					return
				}
			}
		}
	}

	// Update band at index
	bandMap := map[string]interface{}{
		"label": updatedBand.Label,
		"start": updatedBand.Start,
		"end":   updatedBand.End,
	}
	if updatedBand.Group != "" {
		bandMap["group"] = updatedBand.Group
	}
	if updatedBand.Mode != "" {
		bandMap["mode"] = updatedBand.Mode
	}
	if updatedBand.ButtonName != "" {
		bandMap["button_name"] = updatedBand.ButtonName
	}
	bands[bandIndex] = bandMap
	bandsConfig["bands"] = bands

	// Write back to file
	yamlData, _, err := marshalCheckedYAML(bandsConfig, configRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(ah.getConfigPath("bands.yaml"), yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write bands file: %v", err), http.StatusInternalServerError)
		return
	}

	// Reload bands into memory
	if err := ah.reloadBands(); err != nil {
		log.Printf("Warning: Failed to reload bands after update: %v", err)
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Band updated successfully",
	})
}

// handleDeleteBand deletes a band by label
func (ah *AdminHandler) handleDeleteBand(w http.ResponseWriter, r *http.Request) {
	labelParam := r.URL.Query().Get("label")
	if labelParam == "" {
		http.Error(w, "Label parameter required", http.StatusBadRequest)
		return
	}

	// Read existing bands
	data, err := os.ReadFile(ah.getConfigPath("bands.yaml"))
	if err != nil {
		http.Error(w, "Failed to read bands file", http.StatusInternalServerError)
		return
	}

	var bandsConfig map[string]interface{}
	if err := yaml.Unmarshal(data, &bandsConfig); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse bands: %v", err), http.StatusInternalServerError)
		return
	}

	// Get bands array
	bands, ok := bandsConfig["bands"].([]interface{})
	if !ok {
		http.Error(w, "Invalid bands configuration", http.StatusInternalServerError)
		return
	}

	// Find band by label
	bandIndex := -1
	for i, bandInterface := range bands {
		if bandMap, ok := bandInterface.(map[string]interface{}); ok {
			if label, ok := bandMap["label"].(string); ok && label == labelParam {
				bandIndex = i
				break
			}
		}
	}

	if bandIndex == -1 {
		http.Error(w, fmt.Sprintf("Band with label '%s' not found", labelParam), http.StatusNotFound)
		return
	}

	// Remove band at index
	bands = append(bands[:bandIndex], bands[bandIndex+1:]...)
	bandsConfig["bands"] = bands

	// Write back to file
	yamlData, _, err := marshalCheckedYAML(bandsConfig, configRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(ah.getConfigPath("bands.yaml"), yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write bands file: %v", err), http.StatusInternalServerError)
		return
	}

	// Reload bands into memory
	if err := ah.reloadBands(); err != nil {
		log.Printf("Warning: Failed to reload bands after delete: %v", err)
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Band deleted successfully",
	})
}

// reloadBands reloads bands from bands.yaml into memory
func (ah *AdminHandler) reloadBands() error {
	bandsConfig, err := LoadConfig(ah.getConfigPath("bands.yaml"))
	if err != nil {
		return fmt.Errorf("failed to reload bands: %w", err)
	}
	ah.config.Bands = bandsConfig.Bands
	log.Printf("Reloaded %d bands from bands.yaml", len(ah.config.Bands))

	// A band in the "blocked" group is what closes a range to ordinary
	// listeners, so the blocked set follows the band plan on every edit — that
	// is what makes blocking take effect without a restart. See
	// audio_blocked.go.
	rebuildBlockedRanges(ah.config.Bands)
	return nil
}

// buildSessionsPayload builds the sessions response map used by HandleSessions and MQTT.
func buildSessionsPayload(sm *SessionManager, dxWsHandler *DXClusterWebSocketHandler, geoIPService *GeoIPService) map[string]interface{} {
	sessions := sm.GetAllSessionsInfo()

	// Enrich each session with per-channel CPU usage from the radiod thread-stats CSV.
	{
		threadStats, statsAvailable := readThreadStats()
		numCPUs := runtime.NumCPU()
		for i := range sessions {
			if isShared, _ := sessions[i]["is_shared_subscriber"].(bool); isShared {
				sessions[i]["thread_cpu_pct"] = 0.0
				sessions[i]["thread_cpu_norm_pct"] = 0.0
				continue
			}
			if !statsAvailable {
				sessions[i]["thread_cpu_pct"] = nil
				sessions[i]["thread_cpu_norm_pct"] = nil
				continue
			}
			ssrcStr, _ := sessions[i]["ssrc"].(string)
			var ssrcVal uint32
			if _, err := fmt.Sscanf(ssrcStr, "0x%08x", &ssrcVal); err != nil {
				sessions[i]["thread_cpu_pct"] = nil
				sessions[i]["thread_cpu_norm_pct"] = nil
				continue
			}
			if stat, found := matchThreadToSSRC(threadStats, ssrcVal); found {
				pct := math.Round(stat.cpuPct*10) / 10
				norm := math.Round(stat.cpuPct/float64(numCPUs)*10) / 10
				sessions[i]["thread_cpu_pct"] = pct
				sessions[i]["thread_cpu_norm_pct"] = norm
			} else {
				sessions[i]["thread_cpu_pct"] = nil
				sessions[i]["thread_cpu_norm_pct"] = nil
			}
		}
	}

	// Enhance with chat usernames and LastSeen
	if dxWsHandler != nil && dxWsHandler.chatManager != nil {
		for i := range sessions {
			if userSessionID, ok := sessions[i]["user_session_id"].(string); ok && userSessionID != "" {
				if username, exists := dxWsHandler.chatManager.GetUsername(userSessionID); exists {
					sessions[i]["chat_username"] = username
					if lastSeen, exists := dxWsHandler.chatManager.GetUserLastSeen(userSessionID); exists {
						sessions[i]["chat_last_seen_seconds"] = int(time.Since(lastSeen).Seconds())
					}
				}
			}
		}
	}

	// Enhance with GeoIP coordinates
	if geoIPService != nil && geoIPService.IsEnabled() {
		for i := range sessions {
			if clientIP, ok := sessions[i]["client_ip"].(string); ok && clientIP != "" {
				if result, err := geoIPService.Lookup(clientIP, false); err == nil {
					if result.Latitude != nil {
						sessions[i]["latitude"] = *result.Latitude
					}
					if result.Longitude != nil {
						sessions[i]["longitude"] = *result.Longitude
					}
					if result.AccuracyRadius != nil {
						sessions[i]["accuracy_radius_km"] = *result.AccuracyRadius
					}
					if result.City != "" {
						sessions[i]["city"] = result.City
					}
					if len(result.Subdivisions) > 0 && result.Subdivisions[0].Name != "" {
						sessions[i]["region"] = result.Subdivisions[0].Name
					}
				}
			}
		}
	}

	// Enrich with rolling 24-hour per-IP time usage
	for i := range sessions {
		if clientIP, ok := sessions[i]["client_ip"].(string); ok && clientIP != "" {
			sessions[i]["daily_time_used_secs"] = sm.dailyTracker.GetUsedSeconds(clientIP)
		} else {
			sessions[i]["daily_time_used_secs"] = int64(0)
		}
	}

	// Aggregate counts so consumers (MQTT/Home Assistant, embedded displays)
	// don't have to re-derive them from the session array and get it wrong.
	// "count" stays as-is for backwards compatibility: it is EVERY session,
	// including internal system channels. Only non_bypassed_users counts
	// towards max_sessions - that is the number the server enforces.
	internal := 0
	for _, s := range sessions {
		if isInternal, _ := s["is_internal"].(bool); isInternal {
			internal++
		}
	}

	return map[string]interface{}{
		"sessions":           sessions,
		"count":              len(sessions),
		"internal_sessions":  internal,
		"user_sessions":      len(sessions) - internal,
		"non_bypassed_users": sm.GetNonBypassedUserCount(),
		"bypassed_users":     sm.GetBypassedUserCount(),
		"max_sessions":       sm.config.Server.MaxSessions,
	}
}

// buildCompactSessionsPayload returns only aggregate user counts and bandwidth
// totals — a tiny payload for constrained clients (e.g. embedded status
// displays) that don't need per-session detail.
//
// The response also includes a non_bypassed_users object: one entry per unique
// non-bypassed user (keyed by user_session_id, or client_ip as fallback),
// containing their IP, country name+code, earliest connected_since time, and
// (when the user has an active audio session) their current frequency and mode.
func buildCompactSessionsPayload(sm *SessionManager) map[string]interface{} {
	sessions := sm.GetAllSessionsInfo()
	internal, external := 0, 0
	var audioKbps, waterfallKbps, totalKbps int
	for _, s := range sessions {
		if isInternal, _ := s["is_internal"].(bool); isInternal {
			internal++
			continue
		}
		external++
		if v, ok := s["audio_kbps"].(int); ok {
			audioKbps += v
		}
		if v, ok := s["waterfall_kbps"].(int); ok {
			waterfallKbps += v
		}
		if v, ok := s["total_kbps"].(int); ok {
			totalKbps += v
		}
	}

	// Build per-user detail for non-bypassed users.
	// One entry per unique user (keyed by user_session_id, falling back to
	// client_ip). Users with multiple sessions (e.g. audio + spectrum) are
	// merged into a single entry using the earliest created_at as
	// connected_since. Country data comes from the already-populated session
	// fields — no additional GeoIP lookups are performed here.
	// Frequency and mode are taken from the user's audio session (is_spectrum==false);
	// spectrum-only users will have frequency==0 and mode=="".
	type compactUser struct {
		IP             string
		Country        string
		CountryCode    string
		ConnectedSince time.Time
		Frequency      uint64
		Mode           string
	}
	userMap := make(map[string]*compactUser)

	for _, s := range sessions {
		if isInternal, _ := s["is_internal"].(bool); isInternal {
			continue
		}
		if isBypassed, _ := s["is_bypassed"].(bool); isBypassed {
			continue
		}

		key, _ := s["user_session_id"].(string)
		ip, _ := s["client_ip"].(string)
		if key == "" {
			key = ip // fallback for sessions without a UUID
		}
		if key == "" {
			continue
		}

		createdAtStr, _ := s["created_at"].(string)
		createdAt, _ := time.Parse(time.RFC3339, createdAtStr)
		isSpectrum, _ := s["is_spectrum"].(bool)
		frequency, _ := s["frequency"].(uint64)
		mode, _ := s["mode"].(string)

		if existing, ok := userMap[key]; ok {
			// Keep the earliest connected_since across all sessions for this user.
			if !createdAt.IsZero() && createdAt.Before(existing.ConnectedSince) {
				existing.ConnectedSince = createdAt
			}
			// Promote to audio frequency/mode if this session is an audio session
			// with a tuned frequency and the user doesn't already have one recorded.
			if !isSpectrum && frequency != 0 && existing.Frequency == 0 {
				existing.Frequency = frequency
				existing.Mode = mode
			}
		} else {
			country, _ := s["country"].(string)
			countryCode, _ := s["country_code"].(string)
			u := &compactUser{
				IP:             ip,
				Country:        country,
				CountryCode:    countryCode,
				ConnectedSince: createdAt,
			}
			// Capture frequency/mode only for audio sessions with a tuned frequency.
			if !isSpectrum && frequency != 0 {
				u.Frequency = frequency
				u.Mode = mode
			}
			userMap[key] = u
		}
	}

	nonBypassedUsers := make(map[string]interface{}, len(userMap))
	for key, u := range userMap {
		entry := map[string]interface{}{
			"ip":              u.IP,
			"country":         u.Country,
			"country_code":    u.CountryCode,
			"connected_since": u.ConnectedSince.Format(time.RFC3339),
			"frequency":       u.Frequency,
			"mode":            u.Mode,
		}
		nonBypassedUsers[key] = entry
	}

	return map[string]interface{}{
		"users":              sm.GetNonBypassedUserCount(),
		"bypassed_users":     sm.GetBypassedUserCount(),
		"max_sessions":       sm.config.Server.MaxSessions,
		"session_count":      len(sessions),
		"internal_sessions":  internal,
		"external_sessions":  external,
		"audio_kbps":         audioKbps,
		"waterfall_kbps":     waterfallKbps,
		"total_kbps":         totalKbps,
		"non_bypassed_users": nonBypassedUsers,
	}
}

// HandleSessions returns information about all active sessions.
// With ?compact=1 (or ?compact=true) it returns only the aggregate counts and
// bandwidth totals from buildCompactSessionsPayload.
func (ah *AdminHandler) HandleSessions(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var payload map[string]interface{}
	if c := r.URL.Query().Get("compact"); c == "1" || c == "true" {
		payload = buildCompactSessionsPayload(ah.sessions)
	} else {
		payload = buildSessionsPayload(ah.sessions, ah.dxClusterWsHandler, ah.geoIPService)
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(payload); err != nil {
		log.Printf("Error encoding sessions: %v", err)
	}
}

// IF power health thresholds, in dBFS.  These match the colour bands the admin
// UI applies to the IF Power tile: at or above "hot" is red, below "weak" is
// yellow, and the range between them is green.
const (
	ifPowerHotDBFS  = -6.0  // at or above this the A/D is close to clipping
	ifPowerWeakDBFS = -45.0 // below this the input is unusually quiet
)

// evaluateIFPowerHealth judges a wideband IF power reading against the
// thresholds above.  It returns the healthy flag, a severity ("ok" | "warning"
// | "critical") and any human-readable issues.
//
// This is the single source of truth for IF power health: it backs the
// frontend-status payload, the "if_power" notification probe, and the
// monitor-health / Telegram reporters.
//
// An unpopulated or invalid reading (-Inf/NaN, or anything at or below the
// -200 dBFS sentinel) is reported healthy — radiod has simply not sent a usable
// figure yet, which must not be mistaken for a weak signal.
func evaluateIFPowerHealth(ifPower float32) (healthy bool, status string, issues []string) {
	ifp := float64(ifPower)
	if ifp <= -200 || math.IsNaN(ifp) || math.IsInf(ifp, 0) {
		return true, "ok", []string{}
	}

	switch {
	case ifp >= ifPowerHotDBFS:
		return false, "critical", []string{fmt.Sprintf("IF power %.1f dBFS is too hot (>= %.0f dBFS) - risk of A/D clipping, reduce RF gain or add attenuation", ifp, ifPowerHotDBFS)}
	case ifp < ifPowerWeakDBFS:
		return false, "warning", []string{fmt.Sprintf("IF power %.1f dBFS is weak (< %.0f dBFS) - check antenna connection and RF gain", ifp, ifPowerWeakDBFS)}
	}

	return true, "ok", []string{}
}

// buildFrontendStatusPayload converts a FrontendStatus into the JSON-serialisable
// map that is returned by HandleFrontendStatus and published to MQTT.
func buildFrontendStatusPayload(frontendStatus *FrontendStatus, rx ReceiverConfig) map[string]interface{} {
	// Helper function to sanitize float values for JSON (replace Inf/NaN with nil)
	sanitizeFloat := func(f float32) interface{} {
		if math.IsInf(float64(f), 0) || math.IsNaN(float64(f)) {
			return nil
		}
		return f
	}

	// Calculate time since last overrange if we have sample rate
	var timeSinceOverrange string
	if frontendStatus.InputSamprate > 0 && frontendStatus.SamplesSinceOver > 0 {
		seconds := float64(frontendStatus.SamplesSinceOver) / float64(frontendStatus.InputSamprate)
		duration := time.Duration(seconds * float64(time.Second))

		// Format as "Xd Yh Zm" or "Xh Ym Zs" or "Xm Ys" or "Xs"
		totalSeconds := int64(duration.Seconds())
		days := totalSeconds / 86400
		hours := (totalSeconds % 86400) / 3600
		minutes := (totalSeconds % 3600) / 60
		secs := totalSeconds % 60

		if days > 0 {
			timeSinceOverrange = fmt.Sprintf("%dd %dh %dm", days, hours, minutes)
		} else if hours > 0 {
			timeSinceOverrange = fmt.Sprintf("%dh %dm %ds", hours, minutes, secs)
		} else if minutes > 0 {
			timeSinceOverrange = fmt.Sprintf("%dm %ds", minutes, secs)
		} else {
			timeSinceOverrange = fmt.Sprintf("%ds", secs)
		}
	} else {
		timeSinceOverrange = "N/A"
	}

	// Calculate overrange ratio as "seconds worth of overranges"
	var overrangeSeconds float64
	if frontendStatus.InputSamprate > 0 {
		overrangeSeconds = float64(frontendStatus.ADOverranges) / float64(frontendStatus.InputSamprate)
	}

	// A/D overranges are informational only - they don't affect health status.
	// IF power does: too hot risks A/D clipping, too weak suggests a
	// disconnected antenna or a misconfigured gain chain.  Severity is carried
	// by "status" ("critical" vs "warning"); "healthy" is false for both, which
	// is the convention the monitor-health and Telegram reporters expect.
	healthy, status, issues := evaluateIFPowerHealth(frontendStatus.IFPower)

	// Fold the receiver-span cross-check in here rather than reporting it separately.
	// It is a statement about the front end, and a reader looking at "is the SDR
	// frontend right?" should not have to know to look somewhere else for "...and does
	// the server agree with it about how much spectrum there is?".
	if spanIssues := verifyReceiverAgainstFrontend(rx, frontendStatus); len(spanIssues) > 0 {
		issues = append(issues, spanIssues...)
		healthy = false
		if status == "ok" {
			status = "warning"
		}
	}

	// Calculate FFT parameters if we have the necessary data
	var fftSize int
	var fftType string
	var blockTimeMs, blockRateHz, overlapPercent, binWidthHz float64

	if frontendStatus.FilterBlocksize > 0 && frontendStatus.FilterFirLength > 0 {
		fftSize = frontendStatus.FilterBlocksize + frontendStatus.FilterFirLength - 1
		if frontendStatus.FeIsReal {
			fftType = "real-to-complex"
		} else {
			fftType = "complex-to-complex"
		}

		if frontendStatus.InputSamprate > 0 {
			blockTimeMs = 1000.0 * float64(frontendStatus.FilterBlocksize) / float64(frontendStatus.InputSamprate)
			blockRateHz = 1000.0 / blockTimeMs
			overlapPercent = 100.0 / (1.0 + float64(frontendStatus.FilterBlocksize)/float64(frontendStatus.FilterFirLength-1))
			binWidthHz = float64(frontendStatus.InputSamprate) / float64(fftSize)
		}
	}

	// Calculate input power in dBm (same logic as control.c line 1413-1414)
	var inputPowerDBm interface{}
	if frontendStatus.IFPower > -200 && !math.IsNaN(float64(frontendStatus.IFPower)) && !math.IsInf(float64(frontendStatus.IFPower), 0) {
		netRFGain := float64(frontendStatus.RFGain - frontendStatus.RFAtten + frontendStatus.RFLevelCal)
		dbmValue := float64(frontendStatus.IFPower) - netRFGain
		if !math.IsNaN(dbmValue) && !math.IsInf(dbmValue, 0) {
			inputPowerDBm = dbmValue
		}
	}

	return map[string]interface{}{
		"lna_gain":             frontendStatus.LNAGain,
		"mixer_gain":           frontendStatus.MixerGain,
		"if_gain":              frontendStatus.IFGain,
		"rf_gain":              sanitizeFloat(frontendStatus.RFGain),
		"rf_atten":             sanitizeFloat(frontendStatus.RFAtten),
		"rf_agc":               frontendStatus.RFAGC,
		"if_power":             sanitizeFloat(frontendStatus.IFPower),
		"rf_level_cal":         sanitizeFloat(frontendStatus.RFLevelCal),
		"input_power_dbm":      inputPowerDBm,
		"ad_overranges":        frontendStatus.ADOverranges,
		"overrange_seconds":    overrangeSeconds,
		"samples_since_over":   frontendStatus.SamplesSinceOver,
		"time_since_overrange": timeSinceOverrange,
		"input_samprate":       frontendStatus.InputSamprate,
		// What the server derived from that sample rate. Shown beside it because the
		// two disagreeing is the failure this whole path exists to make visible: the
		// span is resolved once at startup and frozen, so a radiod restarted alone
		// leaves these describing different receivers. See receiver_span.go.
		"tuning_min_hz":      rx.MinFreq(),
		"tuning_max_hz":      rx.MaxFreq(),
		"spectrum_span_hz":   rx.Span(),
		"spectrum_center_hz": rx.Centre(),
		"resolved_samprate":  rx.Samprate(),
		"samprate_source":    rx.Source(),
		"filter_blocksize":   frontendStatus.FilterBlocksize,
		"filter_fir_length":  frontendStatus.FilterFirLength,
		"fe_is_real":         frontendStatus.FeIsReal,
		"fft_size":           fftSize,
		"fft_type":           fftType,
		"block_time_ms":      blockTimeMs,
		"block_rate_hz":      blockRateHz,
		"overlap_percent":    overlapPercent,
		"bin_width_hz":       binWidthHz,
		"last_update":        frontendStatus.LastUpdate.Format(time.RFC3339),
		"healthy":            healthy,
		"status":             status,
		"issues":             issues,
	}
}

// HandleFrontendStatus returns the SDR frontend status from the wideband spectrum channel
func (ah *AdminHandler) HandleFrontendStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Find the wideband spectrum session (pattern: "noisefloor-wideband-XXXXXXXX")
	ah.sessions.mu.RLock()
	var widebandSSRC uint32
	found := false
	for id, session := range ah.sessions.sessions {
		if len(id) >= 19 && id[:19] == "noisefloor-wideband" {
			widebandSSRC = session.SSRC
			found = true
			break
		}
	}
	ah.sessions.mu.RUnlock()

	if !found {
		http.Error(w, "Wideband spectrum channel not found", http.StatusNotFound)
		return
	}

	// Get frontend status for the wideband channel
	frontendStatus := ah.sessions.radiod.GetFrontendStatus(widebandSSRC)
	if frontendStatus == nil {
		http.Error(w, "Frontend status not available", http.StatusServiceUnavailable)
		return
	}

	response := buildFrontendStatusPayload(frontendStatus, ah.config.Receiver)

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding frontend status: %v", err)
	}
}

// HandleFrontendHistory returns the 60-minute frontend history data
func (ah *AdminHandler) HandleFrontendHistory(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Check if frontend history tracker exists
	if ah.frontendHistory == nil {
		http.Error(w, "Frontend history tracker not initialized", http.StatusServiceUnavailable)
		return
	}

	// Get history data
	history := ah.frontendHistory.GetHistory()

	response := map[string]interface{}{
		"history": history,
		"count":   len(history),
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding frontend history: %v", err)
	}
}

// HandleFrontendHourlyHistory returns the 24-hour frontend history data
func (ah *AdminHandler) HandleFrontendHourlyHistory(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Check if frontend history tracker exists
	if ah.frontendHistory == nil {
		http.Error(w, "Frontend history tracker not initialized", http.StatusServiceUnavailable)
		return
	}

	// Get hourly history data
	hourlyHistory := ah.frontendHistory.GetHourlyHistory()

	response := map[string]interface{}{
		"history": hourlyHistory,
		"count":   len(hourlyHistory),
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding frontend hourly history: %v", err)
	}
}

// HandleChannelStatus returns the audio channel status for a given SSRC
// This endpoint is used to get per-channel status information for active audio sessions
func (ah *AdminHandler) HandleChannelStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Get SSRC parameter from query string
	ssrcParam := r.URL.Query().Get("ssrc")
	if ssrcParam == "" {
		http.Error(w, "SSRC parameter required", http.StatusBadRequest)
		return
	}

	// Parse SSRC (hex format: 0x12345678)
	var ssrc uint32
	if strings.HasPrefix(ssrcParam, "0x") || strings.HasPrefix(ssrcParam, "0X") {
		// Hex format
		val, err := strconv.ParseUint(ssrcParam[2:], 16, 32)
		if err != nil {
			http.Error(w, fmt.Sprintf("Invalid SSRC format: %v", err), http.StatusBadRequest)
			return
		}
		ssrc = uint32(val)
	} else {
		// Decimal format
		val, err := strconv.ParseUint(ssrcParam, 10, 32)
		if err != nil {
			http.Error(w, fmt.Sprintf("Invalid SSRC format: %v", err), http.StatusBadRequest)
			return
		}
		ssrc = uint32(val)
	}

	// Get channel status for this SSRC
	channelStatus := ah.sessions.radiod.GetChannelStatus(ssrc)
	if channelStatus == nil {
		http.Error(w, "Channel status not available for this SSRC", http.StatusNotFound)
		return
	}

	// Helper function to sanitize float values for JSON (replace Inf/NaN with nil)
	sanitizeFloat32 := func(f float32) interface{} {
		if math.IsInf(float64(f), 0) || math.IsNaN(float64(f)) {
			return nil
		}
		return f
	}

	sanitizeFloat64 := func(f float64) interface{} {
		if math.IsInf(f, 0) || math.IsNaN(f) {
			return nil
		}
		return f
	}

	// Determine demod type string
	demodTypeStr := "Unknown"
	switch channelStatus.DemodType {
	case 0:
		demodTypeStr = "Linear"
	case 1:
		demodTypeStr = "FM"
	case 2:
		demodTypeStr = "WFM/Stereo"
	case 3:
		demodTypeStr = "Spectrum"
	}

	// Build response with audio channel status information
	response := map[string]interface{}{
		"ssrc":        fmt.Sprintf("0x%08x", ssrc),
		"last_update": channelStatus.LastUpdate.Format(time.RFC3339),

		// Identity & Basic Info
		"preset":     channelStatus.Preset,
		"demod_type": demodTypeStr,

		// Tuning Information
		"radio_frequency":   sanitizeFloat64(channelStatus.RadioFrequency),
		"freq_offset":       sanitizeFloat32(channelStatus.FreqOffset),
		"doppler_frequency": sanitizeFloat64(channelStatus.DopplerFrequency),

		// Signal Quality Metrics.
		//
		// noise_density is radiod's N0, a density in dBFS/Hz; noise_power is the
		// same figure scaled to the filter width, and the only one of the two that
		// can be subtracted from baseband_power to get an SNR in dB.
		"baseband_power": sanitizeFloat32(channelStatus.BasebandPower),
		"noise_density":  sanitizeFloat32(channelStatus.NoiseDensity),
		"noise_power":    sanitizeFloat32(channelNoisePower(channelStatus.NoiseDensity, channelStatus.FilterBandwidthHz())),
		"pll_snr":        sanitizeFloat32(channelStatus.PllSnr),
		"fm_snr":         sanitizeFloat32(channelStatus.FmSnr),
		"squelch_open":   sanitizeFloat32(channelStatus.SquelchOpen),

		// Output Status
		"output_samprate":     channelStatus.OutputSamprate,
		"output_level":        sanitizeFloat32(channelStatus.OutputLevel),
		"output_samples":      channelStatus.OutputSamples,
		"output_data_packets": channelStatus.OutputDataPackets,

		// Filter Settings
		"filter_low":   sanitizeFloat32(channelStatus.LowEdge),
		"filter_high":  sanitizeFloat32(channelStatus.HighEdge),
		"filter_drops": channelStatus.FilterDrops,

		// AGC/Gain Control
		"agc_enable": channelStatus.AgcEnable,
		"gain":       sanitizeFloat32(channelStatus.Gain),
		"headroom":   sanitizeFloat32(channelStatus.Headroom),

		// Demodulator Status
		"pll_lock":    channelStatus.PllLock,
		"envelope":    channelStatus.Envelope,
		"snr_squelch": channelStatus.SnrSquelch,

		// FM-Specific (when demod_type = FM)
		"peak_deviation": sanitizeFloat32(channelStatus.PeakDeviation),
		"pl_tone":        sanitizeFloat32(channelStatus.PlTone),
		"thresh_extend":  channelStatus.ThreshExtend,

		"capture": ah.captureStatus(ssrc),
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding channel status: %v", err)
	}
}

// captureStatus describes the capture-time reference radiod last sent for a
// channel (see capture_time.go), for the admin channel status.  Nanosecond
// times go out as strings: at ~1.8e18 they are past what a JavaScript number
// holds exactly.
func (ah *AdminHandler) captureStatus(ssrc uint32) map[string]interface{} {
	out := map[string]interface{}{"available": false}
	src, ok := ah.sessions.radiod.(interface {
		CaptureRefInfo(uint32) (captureRef, time.Time, bool, int, bool)
	})
	if !ok {
		return out
	}
	ref, at, usable, currentRate, found := src.CaptureRefInfo(ssrc)
	out["current_rate"] = currentRate
	if found {
		out["available"] = true
		out["usable"] = usable
		out["ts_ref"] = ref.TsRef
		out["time_ns"] = strconv.FormatInt(ref.TimeNs, 10)
		out["time_utc"] = time.Unix(0, ref.TimeNs).UTC().Format("2006-01-02T15:04:05.000000000Z")
		out["generation"] = ref.Generation
		out["rate"] = ref.Rate
		if !at.IsZero() {
			out["received"] = at.UTC().Format(time.RFC3339Nano)
			out["age_seconds"] = time.Since(at).Seconds()
		}
	}
	if session, ok := ah.sessions.GetSessionBySSRC(ssrc); ok {
		if ns, have := session.captureStamp.LastLatencyNs(); have {
			out["last_latency_us"] = float64(ns) / 1e3
		}
	}
	return out
}

// HandleSystemLoad returns system load averages from /proc/loadavg, CPU core count,
// and current CPU temperature with the configured threshold. When whisper GPU
// stats polling is on and a fresh sample is cached, the last reading is included
// under "gpu" — admin-only, so it is added here rather than in getSystemLoad(),
// which also feeds the MQTT system_load topic.
func (ah *AdminHandler) HandleSystemLoad(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Load averages + CPU temp; getSystemLoad already applies the configured
	// server.cpu_temp_threshold_c to both the reported limit and the status.
	response := getSystemLoad()

	// GPU stats from the whisper host. Absent entirely when polling is off or
	// the last sample is stale, which is what hides the section in the admin UI.
	if stats, fetchedAt := globalGPUStats.GetGPUStats(); stats != nil {
		response["gpu"] = stats
		response["gpu_fetched_at"] = fetchedAt.UTC().Format(time.RFC3339)
		response["gpu_age_seconds"] = int(time.Since(fetchedAt).Seconds())
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding system load: %v", err)
	}
}

// HandleKickUser kicks a user by invalidating their user_session_id
func (ah *AdminHandler) HandleKickUser(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		UserSessionID string `json:"user_session_id"`
	}

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	if req.UserSessionID == "" {
		http.Error(w, "user_session_id is required", http.StatusBadRequest)
		return
	}

	// Remove user's chat messages from buffer (if chat is enabled)
	messagesRemoved := 0
	if ah.dxClusterWsHandler != nil && ah.dxClusterWsHandler.chatManager != nil {
		messagesRemoved = len(ah.dxClusterWsHandler.chatManager.DeleteMessagesForSession(req.UserSessionID, "admin"))
	}

	// Kick all sessions with this user_session_id
	count, err := ah.sessions.KickUserBySessionID(req.UserSessionID)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	response := map[string]interface{}{
		"status":           "success",
		"message":          fmt.Sprintf("Kicked user (destroyed %d session(s))", count),
		"sessions_removed": count,
	}
	if messagesRemoved > 0 {
		response["messages_removed"] = messagesRemoved
		response["message"] = fmt.Sprintf("Kicked user (destroyed %d session(s), removed %d message(s))", count, messagesRemoved)
	}
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding kick response: %v", err)
	}
}

// HandleBanUser bans a user by IP address and kicks all their sessions
func (ah *AdminHandler) HandleBanUser(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		IP     string `json:"ip"`
		Reason string `json:"reason"`
	}

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	req.IP = strings.TrimSpace(req.IP)
	if req.IP == "" {
		http.Error(w, "IP address is required", http.StatusBadRequest)
		return
	}

	// A single address or a CIDR range: the ban list, the session kick and the
	// chat cleanup all take either.
	ip, err := normalizeBanTarget(req.IP)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	req.IP = ip

	if req.Reason == "" {
		req.Reason = "Banned by admin"
	}

	// Ban the IP first: if that fails, nothing else changes
	if err := ah.ipBanManager.BanIP(req.IP, req.Reason, "admin"); err != nil {
		http.Error(w, fmt.Sprintf("Failed to ban IP: %v", err), http.StatusInternalServerError)
		return
	}

	// Remove chat messages from this IP (if chat is enabled), and record the
	// Ban from SDR in the chat moderation history
	chatName := ah.chatNameForIP(req.IP)
	messagesRemoved := 0
	if ah.dxClusterWsHandler != nil && ah.dxClusterWsHandler.chatManager != nil {
		messagesRemoved = len(ah.dxClusterWsHandler.chatManager.DeleteMessagesByIP(req.IP, "admin"))
	}
	ah.recordSDRBan(req.IP, chatName, "admin", req.Reason, messagesRemoved)

	// Kick all sessions from this IP
	count, err := ah.sessions.KickUserByIP(req.IP)
	if err != nil {
		log.Printf("Error kicking sessions for banned IP %s: %v", req.IP, err)
	}

	// Also close any active DX cluster WebSocket connections from this IP
	// (chat runs over the DX WS, which is separate from the audio/spectrum session)
	dxKicked := 0
	if ah.dxClusterWsHandler != nil {
		dxKicked = ah.dxClusterWsHandler.KickConnectionsByIP(req.IP)
	}

	w.Header().Set("Content-Type", "application/json")
	response := map[string]interface{}{
		"status":           "success",
		"message":          fmt.Sprintf("Banned IP %s and kicked %d session(s), %d DX connection(s)", req.IP, count, dxKicked),
		"sessions_removed": count,
		"dx_kicked":        dxKicked,
	}
	if messagesRemoved > 0 {
		response["messages_removed"] = messagesRemoved
		response["message"] = fmt.Sprintf("Banned IP %s and kicked %d session(s), %d DX connection(s), removed %d message(s)", req.IP, count, dxKicked, messagesRemoved)
	}
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding ban response: %v", err)
	}
}

// BanIPWithKick bans an IP and immediately kicks all active sessions from that IP.
// It mirrors the full sequence performed by HandleBanUser:
//  1. Add the IP to the ban list (on failure nothing else happens)
//  2. Remove chat messages from the IP and record the Ban from SDR in the
//     chat moderation history (unless chat moderation started it and records it)
//  3. Kick audio/spectrum sessions
//  4. Kick DX cluster / chat WebSocket connections
//
// Returns the number of sessions kicked, DX connections kicked, and chat messages removed.
func (ah *AdminHandler) BanIPWithKick(ip, reason, bannedBy string) (sessionsKicked, dxKicked, messagesRemoved int, err error) {
	// 1. Ban the IP
	if err = ah.ipBanManager.BanIP(ip, reason, bannedBy); err != nil {
		return
	}

	// 2. Remove chat messages from this IP, and record the ban
	chatName := ah.chatNameForIP(ip)
	if ah.dxClusterWsHandler != nil && ah.dxClusterWsHandler.chatManager != nil {
		messagesRemoved = len(ah.dxClusterWsHandler.chatManager.DeleteMessagesByIP(ip, bannedBy))
	}
	ah.recordSDRBan(ip, chatName, bannedBy, reason, messagesRemoved)

	// 3. Kick audio/spectrum sessions
	sessionsKicked, err = ah.sessions.KickUserByIP(ip)
	if err != nil {
		log.Printf("BanIPWithKick: error kicking sessions for %s: %v", ip, err)
		err = nil // non-fatal
	}

	// 4. Kick DX cluster / chat WebSocket connections
	if ah.dxClusterWsHandler != nil {
		dxKicked = ah.dxClusterWsHandler.KickConnectionsByIP(ip)
	}
	return
}

// HandleUnbanIP unbans an IP address
func (ah *AdminHandler) HandleUnbanIP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		IP string `json:"ip"`
	}

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	if req.IP == "" {
		http.Error(w, "IP address is required", http.StatusBadRequest)
		return
	}

	// Unban the IP
	if err := ah.ipBanManager.UnbanIP(req.IP); err != nil {
		http.Error(w, fmt.Sprintf("Failed to unban IP: %v", err), http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"status":  "success",
		"message": fmt.Sprintf("Unbanned IP %s", req.IP),
	}); err != nil {
		log.Printf("Error encoding unban response: %v", err)
	}
}

// HandleBannedIPs returns the list of banned IPs
func (ah *AdminHandler) HandleBannedIPs(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	bannedIPs := ah.ipBanManager.GetBannedIPs()

	// Enrich banned IPs with country information
	type BannedIPWithCountry struct {
		BannedIP
		Country     string `json:"country,omitempty"`
		CountryCode string `json:"country_code,omitempty"`
	}

	enrichedIPs := make([]BannedIPWithCountry, 0, len(bannedIPs))
	for _, ban := range bannedIPs {
		enriched := BannedIPWithCountry{
			BannedIP: ban,
		}

		// Look up country information if GeoIP service is available
		if ah.geoIPService != nil {
			country, countryCode := ah.geoIPService.LookupSafe(ban.IP)
			enriched.Country = country
			enriched.CountryCode = countryCode
		}

		enrichedIPs = append(enrichedIPs, enriched)
	}

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"banned_ips": enrichedIPs,
		"count":      len(enrichedIPs),
	}); err != nil {
		log.Printf("Error encoding banned IPs: %v", err)
	}
}

// HandleBanUserAgent bans a User-Agent regexp pattern and kicks matching sessions.
//
// The pattern is validated server-side with Go's regexp (RE2) — the same engine
// used for enforcement — so what the admin UI reports and what actually blocks
// traffic can never disagree. A pattern matching the admin's own User-Agent is
// refused unless "force" is set, since that is almost always a mistake.
func (ah *AdminHandler) HandleBanUserAgent(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		Pattern       string `json:"pattern"`
		Reason        string `json:"reason"`
		CaseSensitive bool   `json:"case_sensitive"`
		Temporary     bool   `json:"temporary"`
		Duration      int    `json:"duration"` // seconds
		Force         bool   `json:"force"`    // override the self-match guard
	}

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	req.Pattern = strings.TrimSpace(req.Pattern)
	if req.Pattern == "" {
		http.Error(w, "Pattern is required", http.StatusBadRequest)
		return
	}

	re, err := ValidateUserAgentPattern(req.Pattern, req.CaseSensitive)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid pattern: %v", err), http.StatusBadRequest)
		return
	}

	// Lockout guard: refuse a pattern that would block the admin's own browser.
	if !req.Force {
		if ua := r.Header.Get("User-Agent"); ua != "" && re.MatchString(ua) {
			http.Error(w, "Pattern matches your own browser's User-Agent — it would block you from using the receiver. Re-submit with force to ban it anyway.", http.StatusBadRequest)
			return
		}
	}

	if req.Reason == "" {
		req.Reason = "Banned by admin"
	}

	if req.Temporary && req.Duration > 0 {
		duration := time.Duration(req.Duration) * time.Second
		err = ah.ipBanManager.BanUserAgentWithDuration(req.Pattern, req.Reason, "admin", req.CaseSensitive, duration)
	} else {
		err = ah.ipBanManager.BanUserAgent(req.Pattern, req.Reason, "admin", req.CaseSensitive)
	}

	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to ban User-Agent: %v", err), http.StatusInternalServerError)
		return
	}

	// Kick matching sessions (bypassed users are skipped)
	count, err := ah.sessions.KickUsersByUserAgent(re)
	if err != nil {
		log.Printf("Error kicking sessions for banned User-Agent %q: %v", req.Pattern, err)
	}

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"status":           "success",
		"message":          fmt.Sprintf("Banned User-Agent pattern %s and kicked %d session(s)", req.Pattern, count),
		"sessions_removed": count,
	}); err != nil {
		log.Printf("Error encoding ban User-Agent response: %v", err)
	}
}

// HandleUnbanUserAgent removes a banned User-Agent pattern
func (ah *AdminHandler) HandleUnbanUserAgent(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		Pattern string `json:"pattern"`
	}

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	if req.Pattern == "" {
		http.Error(w, "Pattern is required", http.StatusBadRequest)
		return
	}

	if err := ah.ipBanManager.UnbanUserAgent(req.Pattern); err != nil {
		http.Error(w, fmt.Sprintf("Failed to unban User-Agent: %v", err), http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"status":  "success",
		"message": fmt.Sprintf("Unbanned User-Agent pattern %s", req.Pattern),
	}); err != nil {
		log.Printf("Error encoding unban User-Agent response: %v", err)
	}
}

// HandleBannedUserAgents returns the list of banned User-Agent patterns
func (ah *AdminHandler) HandleBannedUserAgents(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	bannedUserAgents := ah.ipBanManager.GetBannedUserAgents()
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"banned_user_agents": bannedUserAgents,
		"count":              len(bannedUserAgents),
	}); err != nil {
		log.Printf("Error encoding banned User-Agents: %v", err)
	}
}

// HandleUserAgents lists the distinct User-Agents seen in the session history
// over the last ?days= days (default 7, 0 = all history) plus those currently
// connected, each flagged with the ban that already covers it, so the admin can
// pick agents to ban in bulk.
func (ah *AdminHandler) HandleUserAgents(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	days := 7
	if s := r.URL.Query().Get("days"); s != "" {
		d, err := strconv.Atoi(s)
		if err != nil || d < 0 {
			http.Error(w, "Invalid days parameter", http.StatusBadRequest)
			return
		}
		days = d
	}

	type agentEntry struct {
		UserAgentUsage
		Active    bool   `json:"active"`
		Self      bool   `json:"self"`
		BannedBy  string `json:"banned_by,omitempty"` // the pattern that already blocks it
		HasRecord bool   `json:"has_record"`          // false = only seen live, not yet in history
	}

	var since time.Time
	if days > 0 {
		since = time.Now().Add(-time.Duration(days) * 24 * time.Hour)
	}

	var usage []UserAgentUsage
	historyAvailable := ah.dbManager != nil && ah.dbManager.ReadDB() != nil
	if historyAvailable {
		var err error
		usage, err = LoadUserAgentUsage(ah.dbManager.ReadDB(), since)
		if err != nil {
			http.Error(w, fmt.Sprintf("Failed to load User-Agents: %v", err), http.StatusInternalServerError)
			return
		}
	}

	agents := make([]agentEntry, 0, len(usage))
	index := make(map[string]int, len(usage))
	for _, u := range usage {
		index[u.UserAgent] = len(agents)
		agents = append(agents, agentEntry{UserAgentUsage: u, HasRecord: true})
	}
	for _, ua := range ah.sessions.GetActiveUserAgents() {
		if i, ok := index[ua]; ok {
			agents[i].Active = true
			continue
		}
		index[ua] = len(agents)
		agents = append(agents, agentEntry{UserAgentUsage: UserAgentUsage{UserAgent: ua}, Active: true})
	}

	self := r.Header.Get("User-Agent")
	for i := range agents {
		agents[i].Self = agents[i].UserAgent == self
		if ban := ah.ipBanManager.MatchingUserAgentBan(agents[i].UserAgent); ban != nil {
			agents[i].BannedBy = ban.Pattern
		}
	}

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"user_agents":       agents,
		"count":             len(agents),
		"days":              days,
		"history_available": historyAvailable,
	}); err != nil {
		log.Printf("Error encoding User-Agents: %v", err)
	}
}

// HandleBanUserAgentsBulk bans a list of exact User-Agent strings in one go.
// Each becomes its own anchored, case-sensitive pattern so it blocks that agent
// and nothing else, and can be unbanned individually later. The admin's own
// User-Agent is refused unless "force" is set, like HandleBanUserAgent.
func (ah *AdminHandler) HandleBanUserAgentsBulk(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		UserAgents []string `json:"user_agents"`
		Reason     string   `json:"reason"`
		Force      bool     `json:"force"`
	}

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	self := r.Header.Get("User-Agent")
	seen := make(map[string]bool, len(req.UserAgents))
	patterns := make([]string, 0, len(req.UserAgents))
	for _, ua := range req.UserAgents {
		if ua == "" || seen[ua] {
			continue
		}
		seen[ua] = true
		if ua == self && !req.Force {
			http.Error(w, "The selection includes your own browser's User-Agent — banning it would block you from using the receiver. Re-submit with force to ban it anyway.", http.StatusBadRequest)
			return
		}
		patterns = append(patterns, ExactUserAgentPattern(ua))
	}

	if len(patterns) == 0 {
		http.Error(w, "No User-Agents given", http.StatusBadRequest)
		return
	}

	if req.Reason == "" {
		req.Reason = "Banned by admin"
	}

	if err := ah.ipBanManager.BanUserAgentPatterns(patterns, req.Reason, "admin", true); err != nil {
		http.Error(w, fmt.Sprintf("Failed to ban User-Agents: %v", err), http.StatusInternalServerError)
		return
	}

	// Kick matching sessions (bypassed users are skipped)
	kicked := 0
	for _, pattern := range patterns {
		re, err := CompileUserAgentPattern(pattern, true)
		if err != nil {
			continue
		}
		n, err := ah.sessions.KickUsersByUserAgent(re)
		if err != nil {
			log.Printf("Error kicking sessions for banned User-Agent %q: %v", pattern, err)
		}
		kicked += n
	}

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"status":           "success",
		"message":          fmt.Sprintf("Banned %d User-Agent(s) and kicked %d session(s)", len(patterns), kicked),
		"banned":           len(patterns),
		"sessions_removed": kicked,
	}); err != nil {
		log.Printf("Error encoding bulk ban User-Agent response: %v", err)
	}
}

// HandleTestUserAgentRegex validates a User-Agent pattern and tests it against
// sample strings, the User-Agents of currently connected sessions, and the
// caller's own browser.
//
// This exists because JavaScript regexps and Go's RE2 are not the same language:
// validating in the browser would happily accept patterns the server rejects
// (and vice versa for backreferences and lookaround). Testing here guarantees
// the preview matches enforcement exactly.
func (ah *AdminHandler) HandleTestUserAgentRegex(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		Pattern       string   `json:"pattern"`
		CaseSensitive bool     `json:"case_sensitive"`
		Samples       []string `json:"samples"`
	}

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	type sampleResult struct {
		UserAgent string `json:"user_agent"`
		Matches   bool   `json:"matches"`
		Matched   string `json:"matched,omitempty"` // the substring that matched
		Source    string `json:"source"`            // "sample" | "session" | "self"
	}

	response := map[string]interface{}{
		"pattern": req.Pattern,
		"valid":   false,
	}
	w.Header().Set("Content-Type", "application/json")

	re, err := ValidateUserAgentPattern(strings.TrimSpace(req.Pattern), req.CaseSensitive)
	if err != nil {
		response["error"] = err.Error()
		if err := json.NewEncoder(w).Encode(response); err != nil {
			log.Printf("Error encoding User-Agent regex test response: %v", err)
		}
		return
	}
	response["valid"] = true

	test := func(ua, source string) sampleResult {
		res := sampleResult{UserAgent: ua, Source: source}
		if loc := re.FindStringIndex(ua); loc != nil {
			res.Matches = true
			res.Matched = ua[loc[0]:loc[1]]
		}
		return res
	}

	results := make([]sampleResult, 0, len(req.Samples)+8)
	for _, s := range req.Samples {
		if strings.TrimSpace(s) == "" {
			continue
		}
		results = append(results, test(s, "sample"))
	}

	// Live traffic: the most useful thing to test against.
	matchedSessions := 0
	for _, ua := range ah.sessions.GetActiveUserAgents() {
		res := test(ua, "session")
		if res.Matches {
			matchedSessions++
		}
		results = append(results, res)
	}

	// The caller's own browser, so the UI can warn about self-lockout.
	selfMatches := false
	if ua := r.Header.Get("User-Agent"); ua != "" {
		res := test(ua, "self")
		selfMatches = res.Matches
		results = append(results, res)
	}

	response["results"] = results
	response["matched_sessions"] = matchedSessions
	response["matches_self"] = selfMatches

	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding User-Agent regex test response: %v", err)
	}
}

// HandleExtensions returns the list of available decoder extensions (public endpoint)
func (ah *AdminHandler) HandleExtensions(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	// Read manifest for each enabled extension from config
	extensions := []map[string]string{}
	for _, extName := range ah.config.Extensions {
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
		"default":   ah.config.DefaultExtension,
	}

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding extensions: %v", err)
	}
}

// HandleExtensionsAdmin handles GET and PUT requests for extensions management
func (ah *AdminHandler) HandleExtensionsAdmin(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	switch r.Method {
	case http.MethodGet:
		ah.handleGetExtensionsAdmin(w, r)
	case http.MethodPut:
		ah.handleUpdateExtensions(w, r)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// handleGetExtensionsAdmin returns all extensions configuration
func (ah *AdminHandler) handleGetExtensionsAdmin(w http.ResponseWriter, r *http.Request) {
	data, err := os.ReadFile(ah.getConfigPath("extensions.yaml"))
	if err != nil {
		// If file doesn't exist, return empty extensions
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"extensions":        []string{},
			"default_extension": "",
		})
		return
	}

	var extensionsConfig map[string]interface{}
	if err := yaml.Unmarshal(data, &extensionsConfig); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse extensions: %v", err), http.StatusInternalServerError)
		return
	}

	// Ensure default_extension key exists in response
	if _, ok := extensionsConfig["default_extension"]; !ok {
		extensionsConfig["default_extension"] = ""
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(extensionsConfig)
}

// handleUpdateExtensions updates the entire extensions list
func (ah *AdminHandler) handleUpdateExtensions(w http.ResponseWriter, r *http.Request) {
	var extensionsConfig map[string]interface{}
	if err := json.NewDecoder(r.Body).Decode(&extensionsConfig); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	// Convert to YAML and write to file
	yamlData, _, err := marshalCheckedYAML(extensionsConfig, configRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(ah.getConfigPath("extensions.yaml"), yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write extensions file: %v", err), http.StatusInternalServerError)
		return
	}

	// Reload extensions into memory
	if err := ah.reloadExtensions(); err != nil {
		log.Printf("Warning: Failed to reload extensions after update: %v", err)
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Extensions updated successfully",
	})
}

// reloadExtensions reloads extensions from extensions.yaml into memory
func (ah *AdminHandler) reloadExtensions() error {
	extensionsConfig, err := LoadConfig(ah.getConfigPath("extensions.yaml"))
	if err != nil {
		return fmt.Errorf("failed to reload extensions: %w", err)
	}
	ah.config.Extensions = extensionsConfig.Extensions
	ah.config.DefaultExtension = extensionsConfig.DefaultExtension
	log.Printf("Reloaded %d extensions from extensions.yaml (default: %s)", len(ah.config.Extensions), ah.config.DefaultExtension)
	return nil
}

// HandleAvailableExtensions returns all available extensions in static/extensions/
func (ah *AdminHandler) HandleAvailableExtensions(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Read the static/extensions directory
	entries, err := os.ReadDir("static/extensions")
	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to read extensions directory: %v", err), http.StatusInternalServerError)
		return
	}

	availableExtensions := []map[string]interface{}{}
	enabledMap := make(map[string]bool)

	// Create a map of enabled extensions for quick lookup
	for _, ext := range ah.config.Extensions {
		enabledMap[ext] = true
	}

	// Scan each directory for extensions
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}

		extName := entry.Name()

		// Skip hidden directories and special files
		if strings.HasPrefix(extName, ".") || extName == "extensions.json" {
			continue
		}

		// Try to read the manifest
		manifestPath := fmt.Sprintf("static/extensions/%s/manifest.json", extName)
		manifestData, err := os.ReadFile(manifestPath)

		extInfo := map[string]interface{}{
			"slug":    extName,
			"enabled": enabledMap[extName],
		}

		if err != nil {
			// Extension exists but has no manifest
			extInfo["displayName"] = extName
			extInfo["description"] = "No manifest found"
			extInfo["hasManifest"] = false
		} else {
			// Parse manifest
			var manifest struct {
				Name        string `json:"name"`
				DisplayName string `json:"displayName"`
				Description string `json:"description"`
				Version     string `json:"version"`
				Author      string `json:"author"`
			}

			if err := json.Unmarshal(manifestData, &manifest); err != nil {
				extInfo["displayName"] = extName
				extInfo["description"] = "Invalid manifest"
				extInfo["hasManifest"] = false
			} else {
				extInfo["displayName"] = manifest.DisplayName
				extInfo["description"] = manifest.Description
				extInfo["version"] = manifest.Version
				extInfo["author"] = manifest.Author
				extInfo["hasManifest"] = true
			}
		}

		availableExtensions = append(availableExtensions, extInfo)
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"extensions": availableExtensions,
		"count":      len(availableExtensions),
	}); err != nil {
		log.Printf("Error encoding available extensions: %v", err)
	}
}

// SDRSharpRangeEntry represents a single band entry in SDR# XML format
type SDRSharpRangeEntry struct {
	MinFrequency int    `xml:"minFrequency,attr"`
	MaxFrequency int    `xml:"maxFrequency,attr"`
	Mode         string `xml:"mode,attr"`
	Label        string `xml:",chardata"`
}

// SDRSharpBands represents the root element of SDR# bands XML
type SDRSharpBands struct {
	XMLName xml.Name             `xml:"ArrayOfRangeEntry"`
	Entries []SDRSharpRangeEntry `xml:"RangeEntry"`
}

// HandleSDRSharpImport handles POST requests to import SDR# XML bands
func (ah *AdminHandler) HandleSDRSharpImport(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Read the XML data from request body
	xmlData, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to read request body: %v", err), http.StatusBadRequest)
		return
	}

	// Parse XML
	var sdrBands SDRSharpBands
	if err := xml.Unmarshal(xmlData, &sdrBands); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse XML: %v", err), http.StatusBadRequest)
		return
	}

	if len(sdrBands.Entries) == 0 {
		http.Error(w, "No bands found in XML file", http.StatusBadRequest)
		return
	}

	// Convert SDR# bands to our format
	var bands []interface{}
	skippedCount := 0
	// SDR# entries carry plain ints, so the receiver bounds are narrowed to match.
	minFreq := int(ah.config.Receiver.MinFreq())
	maxFreq := int(ah.config.Receiver.MaxFreq())
	const cwCutoff = 10000000 // 10 MHz cutoff for CW mode conversion

	for _, entry := range sdrBands.Entries {
		// Skip bands that fall entirely outside the receiver
		if entry.MaxFrequency < minFreq || entry.MinFrequency > maxFreq {
			skippedCount++
			continue
		}

		// Skip if missing required fields
		if entry.Label == "" || entry.MinFrequency == 0 || entry.MaxFrequency == 0 {
			continue
		}

		// Clamp to the receiver's bottom if the entry starts below it
		startFreq := entry.MinFrequency
		if startFreq < minFreq {
			startFreq = minFreq
		}

		// Clamp to the receiver's top if the entry runs past it
		endFreq := entry.MaxFrequency
		if endFreq > maxFreq {
			endFreq = maxFreq
		}

		// Create band map
		bandMap := map[string]interface{}{
			"label": strings.TrimSpace(entry.Label),
			"start": startFreq,
			"end":   endFreq,
		}

		// Convert mode if present
		if entry.Mode != "" {
			modeLower := strings.ToLower(entry.Mode)
			if modeLower == "cw" {
				// Use 10 MHz cutoff for CW mode conversion
				if entry.MinFrequency < cwCutoff {
					bandMap["mode"] = "cwl"
				} else {
					bandMap["mode"] = "cwu"
				}
			} else {
				// Pass through other modes (usb, lsb, am, fm, etc.)
				bandMap["mode"] = modeLower
			}
		}

		bands = append(bands, bandMap)
	}

	if len(bands) == 0 {
		http.Error(w, fmt.Sprintf("No valid bands found in XML file (all bands may be outside the receiver's %.3f-%.3f MHz range)",
			float64(minFreq)/1e6, float64(maxFreq)/1e6), http.StatusBadRequest)
		return
	}

	// Backup existing file with timestamp before replacing
	bandsPath := ah.getConfigPath("bands.yaml")
	if _, err := os.Stat(bandsPath); err == nil {
		// File exists, create backup with timestamp
		timestamp := time.Now().Format("20060102-150405")
		backupPath := fmt.Sprintf("%s.%s", bandsPath, timestamp)
		if err := os.Rename(bandsPath, backupPath); err != nil {
			log.Printf("Warning: Failed to backup bands.yaml: %v", err)
		} else {
			log.Printf("Backed up bands.yaml to %s", backupPath)
		}
	}

	// Create bands config
	bandsConfig := map[string]interface{}{
		"bands": bands,
	}

	// Convert to YAML and write to file
	yamlData, _, err := marshalCheckedYAML(bandsConfig, configRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(bandsPath, yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write bands file: %v", err), http.StatusInternalServerError)
		return
	}

	// Reload bands into memory
	if err := ah.reloadBands(); err != nil {
		log.Printf("Warning: Failed to reload bands after SDR# import: %v", err)
	}

	// Build response message
	// The range is named from the receiver, not written into the sentence. The
	// filter above has always used rx.MinFreq()/MaxFreq(); only this message was
	// fixed at 10 kHz - 30 MHz, so a 60 MHz front end reported bands it had
	// actually accepted as being outside a limit it does not have.
	message := fmt.Sprintf("Successfully imported %d band(s) from SDR# XML", len(bands))
	if skippedCount > 0 {
		message += fmt.Sprintf(" (skipped %d band(s) outside %.0f kHz - %.3f MHz range)",
			skippedCount, float64(minFreq)/1e3, float64(maxFreq)/1e6)
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"status":        "success",
		"message":       message,
		"imported":      len(bands),
		"skipped":       skippedCount,
		"total_entries": len(sdrBands.Entries),
	})
}

// HandleUIConfig handles GET and PUT requests for UI configuration.
// GET returns the full UIConfig (with available options) for the admin UI to render.
// PUT saves the updated config to ui.yaml and updates in-memory config immediately.
func (ah *AdminHandler) HandleUIConfig(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	switch r.Method {
	case http.MethodGet:
		handleAdminGetUIConfig(w, r, ah.configDir, ah.config)
	case http.MethodPut:
		handleAdminPutUIConfig(w, r, ah.configDir, ah.config)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// HandleV2Interface handles PUT requests for the v2 interface toggle.
// Separate from HandleUIConfig because the toggle auto-saves on click and must
// not drag the rest of the (possibly half-edited) UI form to disk with it.
func (ah *AdminHandler) HandleV2Interface(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPut {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	handleAdminPutV2Interface(w, r, ah.configDir, ah.config)
}

// assetsDir returns the path to the persistent assets directory within the config dir.
func (ah *AdminHandler) assetsDir() string {
	if ah.configDir == "" || ah.configDir == "." {
		return "assets"
	}
	return ah.configDir + "/assets"
}

// spectrumBgPath returns the full path to the spectrum background image file.
func (ah *AdminHandler) spectrumBgPath() string {
	return ah.assetsDir() + "/spectrum-bg.png"
}

// HandleSpectrumBgImagePublic serves the spectrum background image to any visitor (no auth).
// GET /api/spectrum-bg-image
func (ah *AdminHandler) HandleSpectrumBgImagePublic(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	imgPath := ah.spectrumBgPath()
	data, err := os.ReadFile(imgPath)
	if err != nil {
		if os.IsNotExist(err) {
			http.Error(w, "No background image set", http.StatusNotFound)
		} else {
			http.Error(w, "Failed to read image", http.StatusInternalServerError)
		}
		return
	}

	// Compute ETag as hex-encoded SHA-256 of the file content.
	// Clients can use If-None-Match to avoid re-downloading an unchanged image.
	sum := sha256.Sum256(data)
	etag := `"` + hex.EncodeToString(sum[:]) + `"`

	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
	w.Header().Set("ETag", etag)

	// Honour If-None-Match for conditional GET/HEAD
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}

	// For HEAD requests write headers only (no body)
	if r.Method == http.MethodHead {
		return
	}
	w.Write(data)
}

// HandleSpectrumBgImage handles upload (POST) and removal (DELETE) of the spectrum background image.
// POST /admin/spectrum-bg-image  — multipart/form-data, field "image", PNG only, max 500 KB
// DELETE /admin/spectrum-bg-image — removes the image and clears the config field
func (ah *AdminHandler) HandleSpectrumBgImage(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	switch r.Method {
	case http.MethodPost:
		ah.handleUploadSpectrumBg(w, r)
	case http.MethodDelete:
		ah.handleDeleteSpectrumBg(w, r)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

const spectrumBgMaxBytes = 500 * 1024 // 500 KB

func (ah *AdminHandler) handleUploadSpectrumBg(w http.ResponseWriter, r *http.Request) {
	// Limit total request body to slightly above max to give a clear error
	r.Body = http.MaxBytesReader(w, r.Body, spectrumBgMaxBytes+1024)

	if err := r.ParseMultipartForm(spectrumBgMaxBytes); err != nil {
		http.Error(w, `{"error":"File too large or invalid form (max 500 KB)"}`, http.StatusRequestEntityTooLarge)
		return
	}

	file, header, err := r.FormFile("image")
	if err != nil {
		http.Error(w, `{"error":"Missing 'image' field in form"}`, http.StatusBadRequest)
		return
	}
	defer file.Close()

	// Enforce 500 KB size limit
	if header.Size > spectrumBgMaxBytes {
		http.Error(w, `{"error":"Image exceeds 500 KB limit"}`, http.StatusRequestEntityTooLarge)
		return
	}

	// Read file bytes
	imgBytes := make([]byte, header.Size)
	if _, err := file.Read(imgBytes); err != nil {
		http.Error(w, `{"error":"Failed to read uploaded file"}`, http.StatusInternalServerError)
		return
	}

	// Validate PNG magic bytes: \x89PNG\r\n\x1a\n
	if len(imgBytes) < 8 ||
		imgBytes[0] != 0x89 || imgBytes[1] != 0x50 || imgBytes[2] != 0x4E || imgBytes[3] != 0x47 ||
		imgBytes[4] != 0x0D || imgBytes[5] != 0x0A || imgBytes[6] != 0x1A || imgBytes[7] != 0x0A {
		http.Error(w, `{"error":"File must be a valid PNG image"}`, http.StatusBadRequest)
		return
	}

	// Ensure assets directory exists
	if err := os.MkdirAll(ah.assetsDir(), 0755); err != nil {
		http.Error(w, `{"error":"Failed to create assets directory"}`, http.StatusInternalServerError)
		return
	}

	// Write to disk (always overwrites)
	if err := os.WriteFile(ah.spectrumBgPath(), imgBytes, 0644); err != nil {
		http.Error(w, `{"error":"Failed to save image"}`, http.StatusInternalServerError)
		return
	}

	log.Printf("Spectrum background image uploaded: %d bytes", len(imgBytes))

	w.WriteHeader(http.StatusOK)
	w.Write([]byte(`{"status":"success","message":"Background image uploaded successfully"}`))
}

func (ah *AdminHandler) handleDeleteSpectrumBg(w http.ResponseWriter, r *http.Request) {
	imgPath := ah.spectrumBgPath()

	if err := os.Remove(imgPath); err != nil {
		if os.IsNotExist(err) {
			// Already gone — treat as success
			w.WriteHeader(http.StatusOK)
			w.Write([]byte(`{"status":"success","message":"No background image was set"}`))
			return
		}
		http.Error(w, `{"error":"Failed to remove image"}`, http.StatusInternalServerError)
		return
	}

	log.Printf("Spectrum background image removed")

	w.WriteHeader(http.StatusOK)
	w.Write([]byte(`{"status":"success","message":"Background image removed"}`))
}

// HandleDecoderConfig handles GET, POST, PUT, DELETE requests for decoder configuration
func (ah *AdminHandler) HandleDecoderConfig(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	switch r.Method {
	case http.MethodGet:
		ah.handleGetDecoderConfig(w, r)
	case http.MethodPut:
		ah.handleUpdateDecoderConfig(w, r)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// handleGetDecoderConfig returns the decoder configuration
func (ah *AdminHandler) handleGetDecoderConfig(w http.ResponseWriter, r *http.Request) {
	data, err := os.ReadFile(ah.getConfigPath("decoder.yaml"))
	if err != nil {
		// If file doesn't exist, return default empty config
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"decoder": map[string]interface{}{
				"enabled":             false,
				"data_dir":            "decoder_data",
				"jt9_path":            "/usr/local/bin/jt9",
				"wsprd_path":          "/usr/local/bin/wsprd",
				"keep_wav":            false,
				"keep_logs":           false,
				"include_dead_time":   false,
				"receiver_callsign":   "N0CALL",
				"receiver_locator":    "IO86ha",
				"receiver_antenna":    "",
				"pskreporter_enabled": false,
				"wsprnet_enabled":     false,
				"bands":               []interface{}{},
			},
		})
		return
	}

	var decoderConfig map[string]interface{}
	if err := yaml.Unmarshal(data, &decoderConfig); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse decoder config: %v", err), http.StatusInternalServerError)
		return
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(decoderConfig)
}

// handleUpdateDecoderConfig updates the decoder configuration
func (ah *AdminHandler) handleUpdateDecoderConfig(w http.ResponseWriter, r *http.Request) {
	// Check for restart flag
	restart := r.URL.Query().Get("restart") == "true"

	var decoderConfig map[string]interface{}
	if err := json.NewDecoder(r.Body).Decode(&decoderConfig); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	if dec, ok := decoderConfig["decoder"].(map[string]interface{}); ok {
		if cs, ok := dec["receiver_callsign"].(string); ok && strings.TrimSpace(cs) != "" {
			if err := validateConfigCallsign("Receiver callsign", cs, true); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
		}
	}

	// Backup existing file with timestamp before replacing
	decoderPath := ah.getConfigPath("decoder.yaml")
	if _, err := os.Stat(decoderPath); err == nil {
		timestamp := time.Now().Format("20060102-150405")
		backupPath := fmt.Sprintf("%s.%s", decoderPath, timestamp)
		if err := os.Rename(decoderPath, backupPath); err != nil {
			log.Printf("Warning: Failed to backup decoder.yaml: %v", err)
		} else {
			log.Printf("Backed up decoder.yaml to %s", backupPath)
		}
	}

	// Convert to YAML and write to file
	yamlData, _, err := marshalCheckedYAML(decoderConfig, configRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(decoderPath, yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write decoder config file: %v", err), http.StatusInternalServerError)
		return
	}

	w.WriteHeader(http.StatusOK)

	if restart {
		// Trigger restart after response is sent
		ah.restartServer()
		json.NewEncoder(w).Encode(map[string]interface{}{
			"status":  "success",
			"message": "Decoder configuration updated. Server is restarting...",
			"restart": true,
		})
	} else {
		json.NewEncoder(w).Encode(map[string]string{
			"status":  "success",
			"message": "Decoder configuration updated. Restart server to apply changes.",
		})
	}
}

// HandleDecoderBands handles GET, POST, PUT, DELETE requests for decoder bands
func (ah *AdminHandler) HandleDecoderBands(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	switch r.Method {
	case http.MethodGet:
		ah.handleGetDecoderBands(w, r)
	case http.MethodPost:
		ah.handleAddDecoderBand(w, r)
	case http.MethodPut:
		ah.handleUpdateDecoderBand(w, r)
	case http.MethodDelete:
		ah.handleDeleteDecoderBand(w, r)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// validateDecoderBandRange refuses a decoder band that is switched on at a frequency this
// receiver cannot tune.
//
// Saving one disabled is fine and deliberate: the shipped decoder.yaml carries every band
// this software knows about, 6m included, so an operator who later raises the sample rate
// can simply switch them on. Enabling one now would spawn a decoder that can never hear
// anything — a process burning CPU on silence, with no error anywhere to explain it.
func validateDecoderBandRange(band map[string]interface{}, rx ReceiverConfig) error {
	enabled, _ := band["enabled"].(bool)
	if !enabled {
		return nil
	}
	hz, ok := decoderBandFrequency(band)
	if !ok {
		return nil // the caller's own frequency validation reports this
	}
	if hz < rx.MinFreq() || hz > rx.MaxFreq() {
		what := "Save it disabled, or raise the RX888 sample rate"
		if rx.Driver() != "rx888" {
			what = "Save it disabled" // one sample rate: there is nothing to raise
		}
		return fmt.Errorf("cannot enable this band: %.3f MHz is outside the receiver's range (%.3f-%.3f MHz). %s",
			float64(hz)/1e6, float64(rx.MinFreq())/1e6, float64(rx.MaxFreq())/1e6, what)
	}
	return nil
}

// decoderBandFrequency pulls the frequency out of the decoded JSON, which may have it as
// a float64 (the usual case) or a json.Number depending on how it was parsed.
func decoderBandFrequency(band map[string]interface{}) (uint64, bool) {
	switch v := band["frequency"].(type) {
	case float64:
		if v <= 0 {
			return 0, false
		}
		return uint64(v), true
	case int:
		if v <= 0 {
			return 0, false
		}
		return uint64(v), true
	case int64:
		if v <= 0 {
			return 0, false
		}
		return uint64(v), true
	}
	return 0, false
}

// handleGetDecoderBands returns all decoder bands
func (ah *AdminHandler) handleGetDecoderBands(w http.ResponseWriter, r *http.Request) {
	data, err := os.ReadFile(ah.getConfigPath("decoder.yaml"))
	if err != nil {
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]interface{}{"bands": []interface{}{}})
		return
	}

	var decoderConfig map[string]interface{}
	if err := yaml.Unmarshal(data, &decoderConfig); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse decoder config: %v", err), http.StatusInternalServerError)
		return
	}

	decoder, ok := decoderConfig["decoder"].(map[string]interface{})
	if !ok {
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]interface{}{"bands": []interface{}{}})
		return
	}

	bands, ok := decoder["bands"].([]interface{})
	if !ok {
		bands = []interface{}{}
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]interface{}{"bands": bands})
}

// validateDecoderBandName validates that a decoder band name contains only alphanumeric, dash, and underscore
func validateDecoderBandName(name string) error {
	if name == "" {
		return fmt.Errorf("name is required")
	}

	// Check if name contains only alphanumeric, dash, and underscore
	for _, char := range name {
		if !((char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') ||
			(char >= '0' && char <= '9') || char == '-' || char == '_') {
			return fmt.Errorf("name must contain only alphanumeric characters, dashes (-), and underscores (_)")
		}
	}

	return nil
}

// checkDecoderBandDuplicates checks for duplicate names and frequency+mode combinations in decoder bands.
// Two bands may share the same frequency as long as they use different modes (e.g. FT8 and JS8 on 3578000 Hz).
func checkDecoderBandDuplicates(bands []interface{}, newName string, newFreq interface{}, newMode string, skipIndex int) error {
	// Convert newFreq to uint64 for comparison
	var newFreqUint64 uint64
	switch v := newFreq.(type) {
	case float64:
		newFreqUint64 = uint64(v)
	case int:
		newFreqUint64 = uint64(v)
	case int64:
		newFreqUint64 = uint64(v)
	case uint64:
		newFreqUint64 = v
	default:
		return fmt.Errorf("invalid frequency type")
	}

	for i, bandInterface := range bands {
		// Skip the current band if we're editing
		if i == skipIndex {
			continue
		}

		band, ok := bandInterface.(map[string]interface{})
		if !ok {
			continue
		}

		// Check for duplicate name
		if bandName, ok := band["name"].(string); ok && bandName == newName {
			return fmt.Errorf("a decoder band with the name \"%s\" already exists", newName)
		}

		// Check for duplicate frequency+mode combination.
		// The same frequency is allowed if the modes differ (e.g. FT8 and JS8 on the same freq).
		if bandFreq, ok := band["frequency"]; ok {
			var bandFreqUint64 uint64
			switch v := bandFreq.(type) {
			case float64:
				bandFreqUint64 = uint64(v)
			case int:
				bandFreqUint64 = uint64(v)
			case int64:
				bandFreqUint64 = uint64(v)
			case uint64:
				bandFreqUint64 = v
			}

			if bandFreqUint64 == newFreqUint64 {
				bandMode, _ := band["mode"].(string)
				if strings.EqualFold(bandMode, newMode) {
					existingName := "unknown"
					if name, ok := band["name"].(string); ok {
						existingName = name
					}
					return fmt.Errorf("a decoder band with mode %s on frequency %d Hz already exists (\"%s\")", newMode, newFreqUint64, existingName)
				}
			}
		}
	}

	return nil
}

// handleAddDecoderBand adds a new decoder band
func (ah *AdminHandler) handleAddDecoderBand(w http.ResponseWriter, r *http.Request) {
	var newBand map[string]interface{}
	if err := json.NewDecoder(r.Body).Decode(&newBand); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	// Validate required fields
	if newBand["name"] == "" || newBand["mode"] == "" || newBand["frequency"] == nil {
		http.Error(w, "Name, mode, and frequency are required", http.StatusBadRequest)
		return
	}

	// Validate name format
	name, ok := newBand["name"].(string)
	if !ok {
		http.Error(w, "Name must be a string", http.StatusBadRequest)
		return
	}

	if err := validateDecoderBandName(name); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	if err := validateDecoderBandRange(newBand, ah.config.Receiver); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	// Read existing config
	data, err := os.ReadFile(ah.getConfigPath("decoder.yaml"))
	var decoderConfig map[string]interface{}
	if err == nil {
		yaml.Unmarshal(data, &decoderConfig)
	} else {
		decoderConfig = make(map[string]interface{})
	}

	decoder, ok := decoderConfig["decoder"].(map[string]interface{})
	if !ok {
		decoder = make(map[string]interface{})
		decoderConfig["decoder"] = decoder
	}

	bands, ok := decoder["bands"].([]interface{})
	if !ok {
		bands = []interface{}{}
	}

	// Check for duplicates (skipIndex = -1 means we're adding, not editing)
	newMode, _ := newBand["mode"].(string)
	if err := checkDecoderBandDuplicates(bands, name, newBand["frequency"], newMode, -1); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	// Add new band
	bands = append(bands, newBand)
	decoder["bands"] = bands

	// Write back to file with proper number formatting
	yamlData, _, err := marshalCheckedYAML(decoderConfig, configRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(ah.getConfigPath("decoder.yaml"), yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write decoder config file: %v", err), http.StatusInternalServerError)
		return
	}

	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Decoder band added successfully. Restart server to apply changes.",
	})
}

// handleUpdateDecoderBand updates a decoder band by index
func (ah *AdminHandler) handleUpdateDecoderBand(w http.ResponseWriter, r *http.Request) {
	indexStr := r.URL.Query().Get("index")
	if indexStr == "" {
		http.Error(w, "Index parameter required", http.StatusBadRequest)
		return
	}

	index, err := strconv.Atoi(indexStr)
	if err != nil {
		http.Error(w, "Invalid index", http.StatusBadRequest)
		return
	}

	var updatedBand map[string]interface{}
	if err := json.NewDecoder(r.Body).Decode(&updatedBand); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	// Validate required fields
	if updatedBand["name"] == "" || updatedBand["mode"] == "" || updatedBand["frequency"] == nil {
		http.Error(w, "Name, mode, and frequency are required", http.StatusBadRequest)
		return
	}

	// Validate name format
	name, ok := updatedBand["name"].(string)
	if !ok {
		http.Error(w, "Name must be a string", http.StatusBadRequest)
		return
	}

	if err := validateDecoderBandName(name); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	if err := validateDecoderBandRange(updatedBand, ah.config.Receiver); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	// Read existing config
	data, err := os.ReadFile(ah.getConfigPath("decoder.yaml"))
	if err != nil {
		http.Error(w, "Failed to read decoder config file", http.StatusInternalServerError)
		return
	}

	var decoderConfig map[string]interface{}
	if err := yaml.Unmarshal(data, &decoderConfig); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse decoder config: %v", err), http.StatusInternalServerError)
		return
	}

	decoder, ok := decoderConfig["decoder"].(map[string]interface{})
	if !ok {
		http.Error(w, "Invalid decoder config structure", http.StatusInternalServerError)
		return
	}

	bands, ok := decoder["bands"].([]interface{})
	if !ok || index < 0 || index >= len(bands) {
		http.Error(w, "Invalid band index", http.StatusBadRequest)
		return
	}

	// Get the name from updatedBand for duplicate checking
	bandName, ok := updatedBand["name"].(string)
	if !ok {
		http.Error(w, "Name must be a string", http.StatusBadRequest)
		return
	}

	// Check for duplicates (pass the index we're editing to skip it in the check)
	updatedMode, _ := updatedBand["mode"].(string)
	if err := checkDecoderBandDuplicates(bands, bandName, updatedBand["frequency"], updatedMode, index); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	// Update band at index
	bands[index] = updatedBand
	decoder["bands"] = bands

	// Write back to file with proper number formatting
	yamlData, _, err := marshalCheckedYAML(decoderConfig, configRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(ah.getConfigPath("decoder.yaml"), yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write decoder config file: %v", err), http.StatusInternalServerError)
		return
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Decoder band updated successfully. Restart server to apply changes.",
	})
}

// handleDeleteDecoderBand deletes a decoder band by index
func (ah *AdminHandler) handleDeleteDecoderBand(w http.ResponseWriter, r *http.Request) {
	indexStr := r.URL.Query().Get("index")
	if indexStr == "" {
		http.Error(w, "Index parameter required", http.StatusBadRequest)
		return
	}

	index, err := strconv.Atoi(indexStr)
	if err != nil {
		http.Error(w, "Invalid index", http.StatusBadRequest)
		return
	}

	// Read existing config
	data, err := os.ReadFile(ah.getConfigPath("decoder.yaml"))
	if err != nil {
		http.Error(w, "Failed to read decoder config file", http.StatusInternalServerError)
		return
	}

	var decoderConfig map[string]interface{}
	if err := yaml.Unmarshal(data, &decoderConfig); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse decoder config: %v", err), http.StatusInternalServerError)
		return
	}

	decoder, ok := decoderConfig["decoder"].(map[string]interface{})
	if !ok {
		http.Error(w, "Invalid decoder config structure", http.StatusInternalServerError)
		return
	}

	bands, ok := decoder["bands"].([]interface{})
	if !ok || index < 0 || index >= len(bands) {
		http.Error(w, "Invalid band index", http.StatusBadRequest)
		return
	}

	// Remove band at index
	bands = append(bands[:index], bands[index+1:]...)
	decoder["bands"] = bands

	// Write back to file with proper number formatting
	yamlData, _, err := marshalCheckedYAML(decoderConfig, configRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(ah.getConfigPath("decoder.yaml"), yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write decoder config file: %v", err), http.StatusInternalServerError)
		return
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Decoder band deleted successfully. Restart server to apply changes.",
	})
}

// HandleCWSkimmerConfig handles GET and PUT requests for CW Skimmer configuration
func (ah *AdminHandler) HandleCWSkimmerConfig(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	switch r.Method {
	case http.MethodGet:
		ah.handleGetCWSkimmerConfig(w, r)
	case http.MethodPut:
		ah.handleUpdateCWSkimmerConfig(w, r)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// handleGetCWSkimmerConfig returns the CW Skimmer configuration
func (ah *AdminHandler) handleGetCWSkimmerConfig(w http.ResponseWriter, r *http.Request) {
	data, err := os.ReadFile(ah.getConfigPath("cwskimmer.yaml"))
	if err != nil {
		// If file doesn't exist, return default empty config
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"enabled":                   false,
			"host":                      "localhost",
			"port":                      7300,
			"callsign":                  "N0CALL",
			"reconnect_delay":           30,
			"keepalive_delay":           300,
			"spots_log_enabled":         true,
			"spots_log_data_dir":        "data/spots",
			"metrics_log_enabled":       false,
			"metrics_log_data_dir":      "data/cw_metrics",
			"metrics_log_interval_secs": 300,
			"metrics_summary_data_dir":  "data/cw_metrics_summary",
			"rbn_spots":                 true,
			"callsign_lookup_enabled":   false,
			"pskreporter_enabled":       false,
			"pskreporter_callsign":      "N0CALL",
			"pskreporter_locator":       "",
			"pskreporter_antenna":       "",
		})
		return
	}

	// Unmarshal into the proper struct to handle the YAML structure correctly
	var cwskimmerConfig CWSkimmerConfig
	if err := yaml.Unmarshal(data, &cwskimmerConfig); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse CW Skimmer config: %v", err), http.StatusInternalServerError)
		return
	}

	// Convert struct to map for JSON response to maintain field names
	configMap := map[string]interface{}{
		"enabled":                   cwskimmerConfig.Enabled,
		"host":                      cwskimmerConfig.Host,
		"port":                      cwskimmerConfig.Port,
		"callsign":                  cwskimmerConfig.Callsign,
		"reconnect_delay":           cwskimmerConfig.ReconnectDelay,
		"keepalive_delay":           cwskimmerConfig.KeepAliveDelay,
		"spots_log_enabled":         cwskimmerConfig.SpotsLogEnabled,
		"spots_log_data_dir":        cwskimmerConfig.SpotsLogDataDir,
		"metrics_log_enabled":       cwskimmerConfig.MetricsLogEnabled,
		"metrics_log_data_dir":      cwskimmerConfig.MetricsLogDataDir,
		"metrics_log_interval_secs": cwskimmerConfig.MetricsLogIntervalSecs,
		"metrics_summary_data_dir":  cwskimmerConfig.MetricsSummaryDataDir,
		"rbn_spots":                 cwskimmerConfig.RBNSpots,
		"callsign_lookup_enabled":   cwskimmerConfig.CallsignLookupEnabled,
		"pskreporter_enabled":       cwskimmerConfig.PSKReporterEnabled,
		"pskreporter_callsign":      cwskimmerConfig.PSKReporterCallsign,
		"pskreporter_locator":       cwskimmerConfig.PSKReporterLocator,
		"pskreporter_antenna":       cwskimmerConfig.PSKReporterAntenna,
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(configMap)
}

// handleUpdateCWSkimmerConfig updates the CW Skimmer configuration
func (ah *AdminHandler) handleUpdateCWSkimmerConfig(w http.ResponseWriter, r *http.Request) {
	// Check for restart flag
	restart := r.URL.Query().Get("restart") == "true"

	var cwskimmerConfig map[string]interface{}
	if err := json.NewDecoder(r.Body).Decode(&cwskimmerConfig); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	// Backup existing file with timestamp before replacing
	cwskimmerPath := ah.getConfigPath("cwskimmer.yaml")
	if _, err := os.Stat(cwskimmerPath); err == nil {
		timestamp := time.Now().Format("20060102-150405")
		backupPath := fmt.Sprintf("%s.%s", cwskimmerPath, timestamp)
		if err := os.Rename(cwskimmerPath, backupPath); err != nil {
			log.Printf("Warning: Failed to backup cwskimmer.yaml: %v", err)
		} else {
			log.Printf("Backed up cwskimmer.yaml to %s", backupPath)
		}
	}

	// Convert to YAML and write to file
	yamlData, _, err := marshalCheckedYAML(cwskimmerConfig, cwSkimmerRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(cwskimmerPath, yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write CW Skimmer config file: %v", err), http.StatusInternalServerError)
		return
	}

	// Update in-memory config so /api/description reflects the new values immediately
	// (without this, the CW Skimmer installer reads the old callsign from the API)
	if ah.cwSkimmerConfig != nil {
		var updated CWSkimmerConfig
		if err := yaml.Unmarshal(yamlData, &updated); err == nil {
			ah.cwSkimmerConfig.Callsign = updated.Callsign
			ah.cwSkimmerConfig.Enabled = updated.Enabled
			ah.cwSkimmerConfig.RBNSpots = updated.RBNSpots
			ah.cwSkimmerConfig.CallsignLookupEnabled = updated.CallsignLookupEnabled
			ah.cwSkimmerConfig.PSKReporterEnabled = updated.PSKReporterEnabled
			ah.cwSkimmerConfig.PSKReporterCallsign = updated.PSKReporterCallsign
			ah.cwSkimmerConfig.PSKReporterLocator = updated.PSKReporterLocator
			ah.cwSkimmerConfig.PSKReporterAntenna = updated.PSKReporterAntenna
		}
	}

	w.WriteHeader(http.StatusOK)

	if restart {
		// Trigger restart after response is sent
		ah.restartServer()
		json.NewEncoder(w).Encode(map[string]interface{}{
			"status":  "success",
			"message": "CW Skimmer configuration updated. Server is restarting...",
			"restart": true,
		})
	} else {
		json.NewEncoder(w).Encode(map[string]string{
			"status":  "success",
			"message": "CW Skimmer configuration updated. Restart server to apply changes.",
		})
	}
}

// HandleRadiodConfig handles GET and PUT requests for radiod configuration
func (ah *AdminHandler) HandleRadiodConfig(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	switch r.Method {
	case http.MethodGet:
		ah.handleGetRadiodConfig(w, r)
	case http.MethodPut:
		ah.handleUpdateRadiodConfig(w, r)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// handleGetRadiodConfig returns the radiod configuration file content
func (ah *AdminHandler) handleGetRadiodConfig(w http.ResponseWriter, r *http.Request) {
	// Read the radiod config file from /etc/ka9q-radio/radiod@ubersdr.conf
	radiodConfigPath := RadiodConfPath
	data, err := os.ReadFile(radiodConfigPath)
	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to read radiod config file: %v", err), http.StatusInternalServerError)
		return
	}

	// Return the raw config file content
	response := map[string]interface{}{
		"config": string(data),
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding radiod config: %v", err)
	}
}

// parseRadiodConf parses an INI-style ka9q-radio .conf file into a map of
// section → (key → value).  Rules:
//   - Lines beginning with '#' (after trimming) are skipped entirely.
//   - Section headers are [name] lines; the name becomes the map key.
//   - Key-value lines are "key = value"; inline comments (# …) are stripped
//     from the value and the result is trimmed.
//   - Lines that appear before the first section header are ignored.
func parseRadiodConf(data []byte) map[string]map[string]string {
	result := make(map[string]map[string]string)
	var currentSection string

	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)

		// Skip blank lines and full-line comments
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}

		// Section header: [name]
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			currentSection = line[1 : len(line)-1]
			if _, exists := result[currentSection]; !exists {
				result[currentSection] = make(map[string]string)
			}
			continue
		}

		// Key = value (only inside a section)
		if currentSection == "" {
			continue
		}
		if idx := strings.Index(line, "="); idx > 0 {
			key := strings.TrimSpace(line[:idx])
			val := strings.TrimSpace(line[idx+1:])
			// Strip inline comment
			if ci := strings.Index(val, "#"); ci >= 0 {
				val = strings.TrimSpace(val[:ci])
			}
			result[currentSection][key] = val
		}
	}
	return result
}

// HandleRadiodValues parses the radiod .conf file and returns each [section]
// as a JSON object whose fields are the active (non-commented) key=value pairs.
// Inline comments are stripped; fully-commented lines are excluded.
func (ah *AdminHandler) HandleRadiodValues(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")

	radiodConfigPath := RadiodConfPath
	data, err := os.ReadFile(radiodConfigPath)
	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to read radiod config file: %v", err), http.StatusInternalServerError)
		return
	}

	parsed := parseRadiodConf(data)
	if err := json.NewEncoder(w).Encode(parsed); err != nil {
		log.Printf("Error encoding radiod values: %v", err)
	}
}

// handleUpdateRadiodConfig updates the radiod configuration file
func (ah *AdminHandler) handleUpdateRadiodConfig(w http.ResponseWriter, r *http.Request) {
	// Check for restart flag
	restart := r.URL.Query().Get("restart") == "true"

	// The operator's explicit agreement to the thermal warning, sent only when they have
	// actually been shown it and typed the confirmation. A query parameter rather than
	// anything implicit, so it cannot be set by accident.
	thermalAck := r.URL.Query().Get("thermal_ack") == "true"

	// Read the raw config content from request body
	configContent, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to read request body: %v", err), http.StatusBadRequest)
		return
	}

	// The sample rate decides this server's whole frequency range and, at the full rate,
	// whether the hardware survives. Checked before anything is written — a bad value
	// reaching the file would be applied by radiod on its next restart, whether or not
	// this server ever agreed to it.
	if err := validateRadiodSamprate(configContent, ah.config.Receiver.Samprate(), thermalAck); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	// Backup existing file with timestamp before replacing
	radiodConfigPath := RadiodConfPath
	if _, err := os.Stat(radiodConfigPath); err == nil {
		timestamp := time.Now().Format("20060102-150405")
		backupPath := fmt.Sprintf("%s.%s", radiodConfigPath, timestamp)
		if err := os.Rename(radiodConfigPath, backupPath); err != nil {
			log.Printf("Warning: Failed to backup radiod config: %v", err)
		} else {
			log.Printf("Backed up radiod config to %s", backupPath)
		}
	}

	// Write the new config to file
	if err := os.WriteFile(radiodConfigPath, configContent, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write radiod config file: %v", err), http.StatusInternalServerError)
		return
	}

	log.Printf("Radiod configuration updated by admin")

	// samprate is the one key that changes more than radiod's own behaviour: it decides
	// this server's whole frequency range, which was resolved at startup and is frozen
	// (see receiver_span.go). Restarting radiod alone would leave the spectrum geometry,
	// the tuning limits and every connected client describing the old receiver, so say so
	// rather than leaving it to the "Receiver span" health warning to be noticed later.
	samprateChanged := false
	if newRate, err := samprateFromRadiodConfBytes(configContent); err == nil {
		samprateChanged = newRate != ah.config.Receiver.Samprate()
		if samprateChanged {
			log.Printf("Radiod sample rate changed %d -> %d Hz; the receiver span stays at 0-%.0f MHz until this server restarts",
				ah.config.Receiver.Samprate(), newRate, float64(ah.config.Receiver.Span())/1e6)
		}
	}

	w.WriteHeader(http.StatusOK)

	if restart {
		// Trigger ubersdr restart (which will also trigger radiod restart via entrypoint.sh)
		// This ensures both radiod and ubersdr restart with the new config
		ah.restartServer()
		if err := json.NewEncoder(w).Encode(map[string]interface{}{
			"status":  "success",
			"message": "Radiod configuration updated. Server is restarting...",
			"restart": true,
		}); err != nil {
			log.Printf("Error encoding response: %v", err)
		}
	} else {
		message := "Radiod configuration updated. Restart server to apply changes."
		if samprateChanged {
			message = "Radiod configuration updated, including the sample rate. " +
				"Restart the server — not just radiod — or the frequency range will stay as it is."
		}
		if err := json.NewEncoder(w).Encode(map[string]string{
			"status":  "success",
			"message": message,
		}); err != nil {
			log.Printf("Error encoding response: %v", err)
		}
	}
}

// getCPUTemperature reads the CPU temperature using a two-stage strategy:
//
// Stage 1 — Linux hwmon subsystem (/sys/class/hwmon):
//   - k10temp    : AMD Ryzen / EPYC
//   - coretemp   : Intel
//   - cpu_thermal: Raspberry Pi 5 (BCM2712 SoC)
//
// Stage 2 — Linux thermal subsystem (/sys/class/thermal/thermal_zone*):
//
//	Used when hwmon is absent or does not expose a CPU sensor.
//	Scans zone types and picks the best CPU-representative zone:
//	- Raspberry Pi 5  : "cpu-thermal"
//	- RK3588 (Rock 5B, Orange Pi 5, Radxa, etc.): prefers "bigcore0-thermal"
//	  (the high-performance A76 cluster); falls back to "soc-thermal" or
//	  "littlecore-thermal" if that is absent.
//	- Generic ARM     : any zone whose type contains "cpu"
//
// Returns (tempCelsius, sourceName, error).
func getCPUTemperature() (float64, string, error) {
	// ── Stage 1: hwmon subsystem ──────────────────────────────────────────────
	if entries, err := os.ReadDir("/sys/class/hwmon"); err == nil {
		for _, e := range entries {
			base := "/sys/class/hwmon/" + e.Name()
			nameBytes, err := os.ReadFile(base + "/name")
			if err != nil {
				continue
			}
			driver := strings.TrimSpace(string(nameBytes))
			switch driver {
			case "k10temp", "coretemp", // AMD, Intel
				"cpu_thermal": // Raspberry Pi 5 (BCM2712)
				data, err := os.ReadFile(base + "/temp1_input")
				if err != nil {
					continue
				}
				milliC, err := strconv.Atoi(strings.TrimSpace(string(data)))
				if err != nil {
					continue
				}
				return float64(milliC) / 1000.0, driver, nil
			}
		}
	}

	// ── Stage 2: thermal subsystem (/sys/class/thermal/thermal_zone*) ────────
	// Build a map of zone type → temperature for all readable zones.
	type thermalZone struct {
		zoneType string
		milliC   int
	}
	var zones []thermalZone
	if entries, err := os.ReadDir("/sys/class/thermal"); err == nil {
		for _, e := range entries {
			if !strings.HasPrefix(e.Name(), "thermal_zone") {
				continue
			}
			base := "/sys/class/thermal/" + e.Name()
			typeBytes, err := os.ReadFile(base + "/type")
			if err != nil {
				continue
			}
			zoneType := strings.TrimSpace(string(typeBytes))
			data, err := os.ReadFile(base + "/temp")
			if err != nil {
				continue
			}
			milliC, err := strconv.Atoi(strings.TrimSpace(string(data)))
			if err != nil {
				continue
			}
			zones = append(zones, thermalZone{zoneType, milliC})
		}
	}

	// Priority-ordered list of zone type substrings to try.
	// RK3588 big cores (A76) are the most representative CPU temp;
	// "cpu-thermal" covers Pi 5 and generic ARM; "soc-thermal" is the
	// RK3588 fallback when bigcore zones are absent.
	priorities := []string{
		"bigcore0-thermal",   // RK3588 A76 cluster 0 (preferred)
		"bigcore1-thermal",   // RK3588 A76 cluster 1
		"cpu-thermal",        // Raspberry Pi 5, generic ARM
		"littlecore-thermal", // RK3588 A55 cluster (fallback)
		"soc-thermal",        // RK3588 SoC-wide sensor (last resort)
	}
	for _, want := range priorities {
		for _, z := range zones {
			if strings.EqualFold(z.zoneType, want) {
				return float64(z.milliC) / 1000.0, "thermal:" + z.zoneType, nil
			}
		}
	}
	// Generic fallback: any zone whose type contains "cpu"
	for _, z := range zones {
		if strings.Contains(strings.ToLower(z.zoneType), "cpu") {
			return float64(z.milliC) / 1000.0, "thermal:" + z.zoneType, nil
		}
	}

	return 0, "", fmt.Errorf("no CPU thermal sensor found (k10temp/coretemp/cpu_thermal/thermal_zone)")
}

// HandleSystemStats returns system statistics by executing system commands
func (ah *AdminHandler) HandleSystemStats(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Execute system commands and capture output
	stats := make(map[string]interface{})

	// Get UberSDR process information using Go runtime
	uptime := time.Since(StartTime)
	days := int(uptime.Hours() / 24)
	hours := int(uptime.Hours()) % 24
	minutes := int(uptime.Minutes()) % 60
	seconds := int(uptime.Seconds()) % 60

	// Format uptime in a human-readable format
	var uptimeStr string
	if days > 0 {
		uptimeStr = fmt.Sprintf("%dd %02dh %02dm %02ds", days, hours, minutes, seconds)
	} else if hours > 0 {
		uptimeStr = fmt.Sprintf("%02dh %02dm %02ds", hours, minutes, seconds)
	} else {
		uptimeStr = fmt.Sprintf("%02dm %02ds", minutes, seconds)
	}
	stats["ubersdr_uptime"] = uptimeStr

	// Get memory statistics using Go runtime
	var m runtime.MemStats
	runtime.ReadMemStats(&m)

	// Format memory info
	allocMB := float64(m.Alloc) / 1024 / 1024
	sysMB := float64(m.Sys) / 1024 / 1024
	stats["ubersdr_memory"] = fmt.Sprintf("Alloc: %.1f MB, Sys: %.1f MB", allocMB, sysMB)

	// Additional Go runtime stats
	stats["ubersdr_goroutines"] = runtime.NumGoroutine()

	// Get CPU model and physical core count
	cpuModel, cpuPhysicalCores := getCPUInfo()
	stats["cpu_model"] = cpuModel
	stats["cpu_physical_cores"] = cpuPhysicalCores

	// Execute uptime
	uptimeCmd := exec.Command("uptime")
	if uptimeOutput, err := uptimeCmd.CombinedOutput(); err == nil {
		stats["uptime"] = string(uptimeOutput)
	} else {
		stats["uptime"] = fmt.Sprintf("Error: %v", err)
	}

	// SQLite database size accounting (page_count/page_size/freelist_count).
	if ah.dbManager != nil {
		if dbStats, err := ah.dbManager.SizeStats(); err == nil {
			stats["database"] = map[string]interface{}{
				"path":           dbStats.Path,
				"page_count":     dbStats.PageCount,
				"page_size":      dbStats.PageSize,
				"freelist_count": dbStats.FreelistCount,
				"total_bytes":    dbStats.TotalBytes,
				"used_bytes":     dbStats.UsedBytes,
				"free_bytes":     dbStats.FreeBytes,
			}
		}
	}

	// Get CPU temperature from hwmon subsystem (AMD k10temp / Intel coretemp)
	if tempC, driver, err := getCPUTemperature(); err == nil {
		stats["cpu_temperature"] = map[string]interface{}{
			"celsius": tempC,
			"driver":  driver,
		}
	}

	// Execute df -h
	dfCmd := exec.Command("df", "-h")
	if dfOutput, err := dfCmd.CombinedOutput(); err == nil {
		stats["disk"] = string(dfOutput)
	} else {
		stats["disk"] = fmt.Sprintf("Error: %v", err)
	}

	// Execute free -m
	freeCmd := exec.Command("free", "-m")
	if freeOutput, err := freeCmd.CombinedOutput(); err == nil {
		stats["memory"] = string(freeOutput)
	} else {
		stats["memory"] = fmt.Sprintf("Error: %v", err)
	}

	// Get data directory sizes using du -sh.
	//
	// Note: the spots, noise floor, space weather, cw_spots, session activity,
	// and metrics summary directories are intentionally NOT reported here —
	// those subsystems have been migrated to SQLite and their legacy file trees
	// are removed by the one-time DB importer after backfill. Only directories
	// that are still written at runtime remain below.
	dataDirs := make(map[string]string)

	// Web log file (in the same directory as session_activity)
	if ah.config.Server.LogFile != "" && ah.config.Server.SessionActivityLogDir != "" {
		// Get the parent directory of session_activity
		logDir := ah.config.Server.SessionActivityLogDir
		// Remove trailing slash if present
		logDir = strings.TrimSuffix(logDir, "/")
		// Get parent directory
		lastSlash := strings.LastIndex(logDir, "/")
		if lastSlash > 0 {
			logDir = logDir[:lastSlash]
		} else {
			// If no slash found, use current directory
			logDir = "."
		}
		// Construct full path to web.log
		webLogPath := logDir + "/" + ah.config.Server.LogFile
		// Check if file exists before running du
		if _, err := os.Stat(webLogPath); err == nil {
			duCmd := exec.Command("du", "-sh", webLogPath)
			if duOutput, err := duCmd.CombinedOutput(); err == nil {
				dataDirs["web_log"] = string(duOutput)
			}
		}
	}

	// Spectrogram directory
	if ah.config.Spectrogram.IsEnabled() && ah.config.Spectrogram.DataDir != "" {
		if _, err := os.Stat(ah.config.Spectrogram.DataDir); err == nil {
			duCmd := exec.Command("du", "-sh", ah.config.Spectrogram.DataDir)
			if duOutput, err := duCmd.CombinedOutput(); err == nil {
				dataDirs["spectrogram"] = string(duOutput)
			}
		}
	}

	// Add data directories to stats if any were found
	if len(dataDirs) > 0 {
		stats["data_directories"] = dataDirs
	}

	// Get IP address information and CPU governor via GoTTY if SSH proxy is enabled
	gottyClient := NewGoTTYClient(&ah.config.SSHProxy)
	if gottyClient != nil {
		if resp, err := gottyClient.ExecCommand("ip address show", 2); err == nil && resp.ExitCode == 0 {
			stats["ip_addresses"] = resp.Stdout
		}
		if resp, err := gottyClient.ExecCommand("cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor", 2); err == nil && resp.ExitCode == 0 {
			stats["cpu_governor"] = strings.TrimSpace(resp.Stdout)
		}
		if resp, err := gottyClient.ExecCommand("~/ubersdr/check_time.sh", 10); err == nil && resp.ExitCode == 0 {
			stats["system_time"] = resp.Stdout
		}
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(stats); err != nil {
		log.Printf("Error encoding system stats: %v", err)
	}
}

// buildCWSkimmerHealthPayload builds the CW Skimmer health status map.
// This is the same data returned by GET /admin/cwskimmer-health and published to MQTT.
func buildCWSkimmerHealthPayload(cwSkimmerConfig *CWSkimmerConfig, cwSkimmerClient *CWSkimmerClient) map[string]interface{} {
	status := map[string]interface{}{
		"enabled": cwSkimmerConfig.Enabled,
		"healthy": false,
		"issues":  []string{},
	}

	if !cwSkimmerConfig.Enabled {
		status["issues"] = []string{"CW Skimmer is not enabled"}
		return status
	}

	if cwSkimmerClient == nil {
		status["issues"] = []string{"CW Skimmer client not initialized"}
		return status
	}

	// Held off while the skimmer feed is on: CW spots come from the feed,
	// whose own health covers them. Not a fault.
	if cwSkimmerClient.FeedOnly() {
		status["healthy"] = true
		status["paused"] = true
		status["connected"] = false
		status["note"] = "Telnet connection paused: CW spots come from the skimmer feed"
		return status
	}

	connected := cwSkimmerClient.IsConnected()
	status["connected"] = connected

	cwSkimmerClient.mu.RLock()
	lastSpot := cwSkimmerClient.lastSpotTime
	lastActivity := cwSkimmerClient.lastActivityTime
	cwSkimmerClient.mu.RUnlock()

	if !lastSpot.IsZero() {
		status["last_spot"] = lastSpot.Format(time.RFC3339)
		timeSinceSpot := time.Since(lastSpot)
		status["seconds_since_spot"] = int(timeSinceSpot.Seconds())
		status["time_since_spot"] = formatDuration(timeSinceSpot)
		recentSpots := timeSinceSpot <= 5*time.Minute
		status["recent_spots"] = recentSpots
		if !recentSpots {
			status["issues"] = append(status["issues"].([]string),
				fmt.Sprintf("No CW spots for %d seconds", int(timeSinceSpot.Seconds())))
		}
	} else {
		status["last_spot"] = nil
		status["seconds_since_spot"] = nil
		status["time_since_spot"] = "N/A"
		status["recent_spots"] = false
		if connected {
			status["issues"] = append(status["issues"].([]string), "Connected but no spots received yet")
		}
	}

	if !lastActivity.IsZero() {
		status["last_activity"] = lastActivity.Format(time.RFC3339)
		status["seconds_since_activity"] = int(time.Since(lastActivity).Seconds())
	} else {
		status["last_activity"] = nil
		status["seconds_since_activity"] = nil
	}

	if !connected {
		status["issues"] = append(status["issues"].([]string), "Not connected to CW Skimmer server")
	}

	issues := status["issues"].([]string)
	status["healthy"] = len(issues) == 0

	return status
}

// HandleCWSkimmerHealth serves the health status of the CW Skimmer client
// This is an admin-only endpoint, so IP ban checking is not needed (handled by auth middleware)
func (ah *AdminHandler) HandleCWSkimmerHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	status := buildCWSkimmerHealthPayload(ah.cwSkimmerConfig, ah.cwSkimmerClient)

	if healthy, ok := status["healthy"].(bool); ok && !healthy {
		// Only use 503 when the client is missing (not just unhealthy metrics)
		if _, clientMissing := status["connected"]; !clientMissing && ah.cwSkimmerConfig.Enabled {
			w.WriteHeader(http.StatusServiceUnavailable)
		} else {
			w.WriteHeader(http.StatusOK)
		}
	} else {
		w.WriteHeader(http.StatusOK)
	}

	if err := json.NewEncoder(w).Encode(status); err != nil {
		log.Printf("Error encoding CW Skimmer health status: %v", err)
	}
}

// buildInstanceReporterHealthPayload builds the instance reporter health status map.
// This is the same data returned by GET /admin/instance-reporter-health and published to MQTT.
func buildInstanceReporterHealthPayload(cfg *Config, instanceReporter *InstanceReporter) map[string]interface{} {
	status := map[string]interface{}{
		"enabled": cfg.InstanceReporting.Enabled,
	}

	if !cfg.InstanceReporting.Enabled {
		status["message"] = "Instance reporting is not enabled"
		status["healthy"] = true
		return status
	}

	if instanceReporter == nil {
		status["message"] = "Instance reporter not initialized"
		status["healthy"] = false
		status["issues"] = []string{"Instance reporter not initialized"}
		return status
	}

	reportStatus := instanceReporter.GetReportStatus()
	for k, v := range reportStatus {
		status[k] = v
	}

	healthy := true
	issues := []string{}

	if lastCode, ok := status["last_response_code"].(int); ok {
		if lastCode != 200 {
			healthy = false
			issues = append(issues, fmt.Sprintf("Last HTTP response code was %d (expected 200)", lastCode))
		}
	} else {
		if lastError, ok := status["last_report_error"].(string); ok && lastError != "" {
			healthy = false
			issues = append(issues, fmt.Sprintf("Last report error: %s", lastError))
		}
	}

	if lastStatus, ok := status["last_response_status"].(string); ok {
		if lastStatus != "ok" {
			healthy = false
			issues = append(issues, fmt.Sprintf("Last response status was '%s' (expected 'ok')", lastStatus))
		}
	}

	if emailVerified, ok := status["email_verified"].(bool); ok {
		if !emailVerified {
			healthy = false
			issues = append(issues, "Email address is not verified")
		}
	}

	if lastError, ok := status["last_report_error"].(string); ok && lastError != "" {
		healthy = false
		if len(issues) == 0 {
			issues = append(issues, fmt.Sprintf("Last report error: %s", lastError))
		}
	}

	status["healthy"] = healthy
	if len(issues) > 0 {
		status["issues"] = issues
	}

	return status
}

// HandleInstanceReporterHealth serves the health status of the instance reporter
// This is an admin-only endpoint, so IP ban checking is not needed (handled by auth middleware)
func (ah *AdminHandler) HandleInstanceReporterHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(buildInstanceReporterHealthPayload(ah.config, ah.instanceReporter)); err != nil {
		log.Printf("Error encoding instance reporter status: %v", err)
	}
}

// fetchTunnelServerHealth fetches the tunnel server health status and returns it as a map.
// This is the same data returned by GET /admin/tunnel-server-health and published to MQTT.
// Returns a map suitable for JSON encoding; never returns nil.
func fetchTunnelServerHealth(cfg *Config) map[string]interface{} {
	if !cfg.InstanceReporting.TunnelServerEnabled {
		return map[string]interface{}{
			"enabled": false,
			"message": "Tunnel server integration is not enabled",
		}
	}

	if cfg.InstanceReporting.TunnelServerHost == "" {
		return map[string]interface{}{
			"error":   true,
			"message": "Tunnel server host not configured",
		}
	}

	if cfg.InstanceReporting.InstanceUUID == "" {
		return map[string]interface{}{
			"error":   true,
			"message": "Instance UUID not configured",
		}
	}

	tunnelURL := fmt.Sprintf("https://%s/api/tunnel/status", cfg.InstanceReporting.TunnelServerHost)
	requestBody := map[string]string{
		"secret_uuid": cfg.InstanceReporting.InstanceUUID,
	}

	requestData, err := json.Marshal(requestBody)
	if err != nil {
		return map[string]interface{}{
			"error":   true,
			"message": fmt.Sprintf("Failed to marshal request: %v", err),
		}
	}

	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Post(tunnelURL, "application/json", strings.NewReader(string(requestData)))
	if err != nil {
		return map[string]interface{}{
			"error":   true,
			"message": fmt.Sprintf("Failed to connect to tunnel server: %v", err),
		}
	}
	defer resp.Body.Close()

	var tunnelStatus map[string]interface{}
	if err := json.NewDecoder(resp.Body).Decode(&tunnelStatus); err != nil {
		return map[string]interface{}{
			"error":   true,
			"message": fmt.Sprintf("Failed to parse tunnel server response: %v", err),
		}
	}

	return tunnelStatus
}

// HandleTunnelServerHealth fetches and returns tunnel server health status
// This is a proxy endpoint that calls the tunnel server's /api/tunnel/status endpoint
func (ah *AdminHandler) HandleTunnelServerHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(fetchTunnelServerHealth(ah.config)); err != nil {
		log.Printf("Error encoding tunnel health response: %v", err)
	}
}

// HandleInstanceReporterTrigger triggers an immediate instance report
// This is an admin-only endpoint that manually triggers the instance reporter to send a POST
// Returns the response from the collector server
// Accepts optional JSON body with test parameters to override config values temporarily
func (ah *AdminHandler) HandleInstanceReporterTrigger(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Check if request body contains test parameters
	var testParams map[string]interface{}
	if r.Body != nil && r.ContentLength > 0 {
		if err := json.NewDecoder(r.Body).Decode(&testParams); err != nil {
			// If body exists but can't be decoded, it's an error
			http.Error(w, fmt.Sprintf("Invalid JSON in request body: %v", err), http.StatusBadRequest)
			return
		}
	}

	// Determine which instance reporter to use
	var reporter *InstanceReporter
	var tempReporter *InstanceReporter

	if testParams != nil {
		// Test mode: create a temporary instance reporter with test parameters
		// This allows testing before instance reporting is enabled
		tempReporter = NewInstanceReporter(ah.config, ah.cwSkimmerConfig, ah.sessions, ah.configFile)
		reporter = tempReporter
	} else {
		// Normal mode: use the existing instance reporter
		if ah.instanceReporter == nil {
			http.Error(w, "Instance reporter not initialized", http.StatusServiceUnavailable)
			if err := json.NewEncoder(w).Encode(map[string]string{
				"status":  "error",
				"message": "Instance reporter not initialized",
			}); err != nil {
				log.Printf("Error encoding response: %v", err)
			}
			return
		}

		// Check if enabled when not in test mode
		if !ah.config.InstanceReporting.Enabled {
			http.Error(w, "Instance reporting is not enabled", http.StatusBadRequest)
			if err := json.NewEncoder(w).Encode(map[string]string{
				"status":  "error",
				"message": "Instance reporting is not enabled",
			}); err != nil {
				log.Printf("Error encoding response: %v", err)
			}
			return
		}

		reporter = ah.instanceReporter
	}

	// Trigger an immediate report (with optional test parameters)
	if err := reporter.TriggerReportWithParams(testParams); err != nil {
		// Get the report status to include collector response details
		reportStatus := reporter.GetReportStatus()

		response := map[string]interface{}{
			"status":  "error",
			"message": fmt.Sprintf("Failed to trigger report: %v", err),
		}

		// Include collector response details if available
		if lastCode, ok := reportStatus["last_response_code"].(int); ok && lastCode > 0 {
			response["collector_response_code"] = lastCode
		}
		if lastStatus, ok := reportStatus["last_response_status"].(string); ok && lastStatus != "" {
			response["collector_response_status"] = lastStatus
		}
		if lastMessage, ok := reportStatus["last_response_message"].(string); ok && lastMessage != "" {
			response["collector_response_message"] = lastMessage
		}

		w.WriteHeader(http.StatusInternalServerError)
		if err := json.NewEncoder(w).Encode(response); err != nil {
			log.Printf("Error encoding response: %v", err)
		}
		return
	}

	// Get the report status to include collector response details
	reportStatus := reporter.GetReportStatus()

	response := map[string]interface{}{
		"status":  "success",
		"message": "Instance report triggered successfully",
	}

	// Include collector response details
	if lastCode, ok := reportStatus["last_response_code"].(int); ok {
		response["collector_response_code"] = lastCode
	}
	if lastStatus, ok := reportStatus["last_response_status"].(string); ok {
		response["collector_response_status"] = lastStatus
	}
	if lastMessage, ok := reportStatus["last_response_message"].(string); ok {
		response["collector_response_message"] = lastMessage
	}
	if publicUUID, ok := reportStatus["public_uuid"].(string); ok && publicUUID != "" {
		response["public_uuid"] = publicUUID
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding response: %v", err)
	}
}

// HandleWizardStatus checks if the setup wizard should be shown
func (ah *AdminHandler) HandleWizardStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Read current config to check wizard flag
	data, err := os.ReadFile(ah.configFile)
	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to read config file: %v", err), http.StatusInternalServerError)
		return
	}

	var configMap map[string]interface{}
	if err := yaml.Unmarshal(data, &configMap); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse config: %v", err), http.StatusInternalServerError)
		return
	}

	// Check if wizard flag exists and is true
	needsWizard := true // Default to true if not set
	if admin, ok := configMap["admin"].(map[string]interface{}); ok {
		if wizard, ok := admin["wizard"].(bool); ok {
			needsWizard = wizard
		}
	}

	response := map[string]interface{}{
		"needs_wizard": needsWizard,
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding wizard status: %v", err)
	}
}

// HandleWizardComplete marks the setup wizard as complete and triggers server restart
func (ah *AdminHandler) HandleWizardComplete(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Read current config
	data, err := os.ReadFile(ah.configFile)
	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to read config file: %v", err), http.StatusInternalServerError)
		return
	}

	var configMap map[string]interface{}
	if err := yaml.Unmarshal(data, &configMap); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse config: %v", err), http.StatusInternalServerError)
		return
	}

	// Set wizard flag to false
	if admin, ok := configMap["admin"].(map[string]interface{}); ok {
		admin["wizard"] = false
	} else {
		// Create admin section if it doesn't exist
		configMap["admin"] = map[string]interface{}{
			"wizard": false,
		}
	}

	// Write back to file
	yamlData, _, err := marshalCheckedYAML(configMap, configRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(ah.configFile, yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write config file: %v", err), http.StatusInternalServerError)
		return
	}

	w.WriteHeader(http.StatusOK)

	// Trigger server restart after response is sent
	ah.restartServer()

	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"status":  "success",
		"message": "Setup wizard completed successfully. Server is restarting...",
		"restart": true,
	}); err != nil {
		log.Printf("Error encoding wizard complete response: %v", err)
	}
}

// HandleSessionActivityLogs returns session activity logs for a given time range
// Query parameters:
//   - start: Start time in RFC3339 format (default: 24 hours ago)
//   - end: End time in RFC3339 format (default: now)
//   - auth_methods: Comma-separated list of auth methods to include (regular,password,bypassed) (default: all)
func (ah *AdminHandler) HandleSessionActivityLogs(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Check if session activity DB is available
	if ah.dbManager == nil || ah.dbManager.ReadDB() == nil {
		http.Error(w, "Session activity data is not available (database not configured)", http.StatusServiceUnavailable)
		return
	}

	// Parse time range parameters
	endTime := time.Now().UTC()
	startTime := endTime.Add(-24 * time.Hour) // Default: last 24 hours

	if startStr := r.URL.Query().Get("start"); startStr != "" {
		if t, err := time.Parse(time.RFC3339, startStr); err == nil {
			startTime = t.UTC()
		} else {
			http.Error(w, fmt.Sprintf("Invalid start time format: %v", err), http.StatusBadRequest)
			return
		}
	}

	if endStr := r.URL.Query().Get("end"); endStr != "" {
		if t, err := time.Parse(time.RFC3339, endStr); err == nil {
			endTime = t.UTC()
		} else {
			http.Error(w, fmt.Sprintf("Invalid end time format: %v", err), http.StatusBadRequest)
			return
		}
	}

	// Validate time range
	if startTime.After(endTime) {
		http.Error(w, "Start time must be before end time", http.StatusBadRequest)
		return
	}

	// Parse auth methods filter
	var authMethods []string
	if authMethodsStr := r.URL.Query().Get("auth_methods"); authMethodsStr != "" {
		authMethods = strings.Split(authMethodsStr, ",")
		// Validate auth methods
		validMethods := map[string]bool{"regular": true, "password": true, "bypassed": true}
		for _, method := range authMethods {
			method = strings.TrimSpace(method)
			if !validMethods[method] {
				http.Error(w, fmt.Sprintf("Invalid auth method: %s (valid: regular,password,bypassed)", method), http.StatusBadRequest)
				return
			}
		}
	}

	logs, err := ah.loadAdminActivityLogs(startTime, endTime, authMethods)
	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to read activity logs: %v", err), http.StatusInternalServerError)
		return
	}

	// Return logs
	response := map[string]interface{}{
		"start_time": startTime.Format(time.RFC3339),
		"end_time":   endTime.Format(time.RFC3339),
		"count":      len(logs),
		"logs":       logs,
	}

	if len(authMethods) > 0 {
		response["auth_methods_filter"] = authMethods
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding session activity logs: %v", err)
	}
}

// HandleSessionActivityMetrics returns aggregated metrics from session activity logs
// Query parameters:
//   - start: Start time in RFC3339 format (default: 24 hours ago)
//   - end: End time in RFC3339 format (default: now)
//   - auth_methods: Comma-separated list of auth methods to include (regular,password,bypassed) (default: all)
func (ah *AdminHandler) HandleSessionActivityMetrics(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Check if session activity DB is available
	if ah.dbManager == nil || ah.dbManager.ReadDB() == nil {
		http.Error(w, "Session activity data is not available (database not configured)", http.StatusServiceUnavailable)
		return
	}

	// Parse time range parameters (same as HandleSessionActivityLogs)
	endTime := time.Now().UTC()
	startTime := endTime.Add(-24 * time.Hour)

	if startStr := r.URL.Query().Get("start"); startStr != "" {
		if t, err := time.Parse(time.RFC3339, startStr); err == nil {
			startTime = t.UTC()
		} else {
			http.Error(w, fmt.Sprintf("Invalid start time format: %v", err), http.StatusBadRequest)
			return
		}
	}

	if endStr := r.URL.Query().Get("end"); endStr != "" {
		if t, err := time.Parse(time.RFC3339, endStr); err == nil {
			endTime = t.UTC()
		} else {
			http.Error(w, fmt.Sprintf("Invalid end time format: %v", err), http.StatusBadRequest)
			return
		}
	}

	if startTime.After(endTime) {
		http.Error(w, "Start time must be before end time", http.StatusBadRequest)
		return
	}

	// Parse auth methods filter
	var authMethods []string
	if authMethodsStr := r.URL.Query().Get("auth_methods"); authMethodsStr != "" {
		authMethods = strings.Split(authMethodsStr, ",")
	}

	logs, err := ah.loadAdminActivityLogs(startTime, endTime, authMethods)
	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to read activity logs: %v", err), http.StatusInternalServerError)
		return
	}

	// Calculate metrics
	metrics := calculateSessionMetrics(logs)

	// Add metadata
	response := map[string]interface{}{
		"start_time": startTime.Format(time.RFC3339),
		"end_time":   endTime.Format(time.RFC3339),
		"metrics":    metrics,
	}

	if len(authMethods) > 0 {
		response["auth_methods_filter"] = authMethods
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding session activity metrics: %v", err)
	}
}

// HandleSessionActivityChartData returns optimized aggregated data specifically for the admin chart
// This endpoint reduces data size by aggregating snapshots into time buckets
// Query parameters:
//   - start: Start time in RFC3339 format (default: 24 hours ago)
//   - end: End time in RFC3339 format (default: now)
//   - bucket_minutes: Time bucket size in minutes (default: 15 for day view, 60 for week, 360 for month)
func (ah *AdminHandler) HandleSessionActivityChartData(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Check if session activity DB is available
	if ah.dbManager == nil || ah.dbManager.ReadDB() == nil {
		http.Error(w, "Session activity data is not available (database not configured)", http.StatusServiceUnavailable)
		return
	}

	// Parse time range parameters
	endTime := time.Now().UTC()
	startTime := endTime.Add(-24 * time.Hour)

	if startStr := r.URL.Query().Get("start"); startStr != "" {
		if t, err := time.Parse(time.RFC3339, startStr); err == nil {
			startTime = t.UTC()
		} else {
			http.Error(w, fmt.Sprintf("Invalid start time format: %v", err), http.StatusBadRequest)
			return
		}
	}

	if endStr := r.URL.Query().Get("end"); endStr != "" {
		if t, err := time.Parse(time.RFC3339, endStr); err == nil {
			endTime = t.UTC()
		} else {
			http.Error(w, fmt.Sprintf("Invalid end time format: %v", err), http.StatusBadRequest)
			return
		}
	}

	if startTime.After(endTime) {
		http.Error(w, "Start time must be before end time", http.StatusBadRequest)
		return
	}

	// Determine bucket size based on time range
	duration := endTime.Sub(startTime)
	bucketMinutes := 5 // Default: 5 minutes for day view (24 hours = 288 data points)
	if duration > 7*24*time.Hour {
		bucketMinutes = 360 // 6 hours for month view
	} else if duration > 24*time.Hour {
		bucketMinutes = 60 // 1 hour for week view
	}

	// Allow override via query parameter
	if bucketStr := r.URL.Query().Get("bucket_minutes"); bucketStr != "" {
		if b, err := strconv.Atoi(bucketStr); err == nil && b > 0 && b <= 1440 {
			bucketMinutes = b
		}
	}

	// Every bucket in the range is returned now (including idle ones), so keep the
	// point count sane for pathological range/bucket-size combinations.
	const maxChartPoints = 10000
	for bucketMinutes < 1440 && int(duration/(time.Duration(bucketMinutes)*time.Minute)) > maxChartPoints {
		bucketMinutes *= 2
	}

	// Counted straight from session intervals: exact at each bucket boundary, and
	// linear in buckets plus sessions rather than rebuilding a snapshot per bucket.
	records, err := LoadSessionRecords(ah.dbManager.ReadDB(), startTime, endTime, nil)
	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to read session activity: %v", err), http.StatusInternalServerError)
		return
	}
	timeline := SessionBucketsFromRecords(records, startTime, endTime, bucketMinutes)

	// Build response
	response := map[string]interface{}{
		"start_time":     startTime.Format(time.RFC3339),
		"end_time":       endTime.Format(time.RFC3339),
		"bucket_minutes": bucketMinutes,
		"metrics": map[string]interface{}{
			"timeline": timeline,
		},
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding session activity chart data: %v", err)
	}
}

// aggregateLogsIntoBuckets aggregates session activity logs into time buckets
// Returns only the data needed for the chart: timestamp and auth method counts.
//
// Every bucket between startTime and endTime is emitted, including the ones with
// no rows behind them. Idle periods produce no database rows at all (a snapshot
// with nobody connected writes nothing), so omitting those buckets left the chart
// joining the surviving points into a flat plateau that never returned to zero.
func aggregateLogsIntoBuckets(logs []SessionActivityLog, startTime, endTime time.Time, bucketMinutes int) []map[string]interface{} {
	if bucketMinutes <= 0 {
		bucketMinutes = 5
	}
	bucketDuration := time.Duration(bucketMinutes) * time.Minute

	// Align the grid to the same boundaries Truncate() puts the logs on, so every
	// log in [startTime, endTime] lands on a bucket that exists.
	firstBucket := startTime.Truncate(bucketDuration)
	lastBucket := endTime.Truncate(bucketDuration)
	if lastBucket.Before(firstBucket) {
		return []map[string]interface{}{}
	}
	numBuckets := int(lastBucket.Sub(firstBucket)/bucketDuration) + 1

	// Initialize every bucket at zero
	bucketData := make(map[int64]map[string]int, numBuckets) // timestamp -> auth counts
	timestamps := make([]int64, 0, numBuckets)
	for i := 0; i < numBuckets; i++ {
		ts := firstBucket.Add(time.Duration(i) * bucketDuration).Unix()
		bucketData[ts] = map[string]int{
			"regular":  0,
			"password": 0,
			"bypassed": 0,
		}
		timestamps = append(timestamps, ts)
	}

	// Aggregate logs into buckets
	for _, log := range logs {
		// session_destroyed rows are not a snapshot of who was connected: they carry
		// a single minimal entry for the departing session with no auth method, so
		// counting them would report one "regular" user after everyone had left.
		// The session is already covered by the session_created/snapshot rows written
		// while it was alive.
		if log.EventType == "session_destroyed" {
			continue
		}

		// Calculate which bucket this log belongs to
		bucketTime := log.Timestamp.Truncate(bucketDuration)
		bucketKey := bucketTime.Unix()

		counts, exists := bucketData[bucketKey]
		if !exists {
			continue // outside the requested range
		}

		// Count unique users per auth method in this snapshot
		// Use a map to track unique users per auth method
		uniqueInSnapshot := make(map[string]map[string]bool)
		uniqueInSnapshot["regular"] = make(map[string]bool)
		uniqueInSnapshot["password"] = make(map[string]bool)
		uniqueInSnapshot["bypassed"] = make(map[string]bool)

		for _, session := range log.ActiveSessions {
			authMethod := "regular"
			if session.AuthMethod == "password" {
				authMethod = "password"
			} else if session.AuthMethod == "ip_bypass" {
				authMethod = "bypassed"
			}
			uniqueInSnapshot[authMethod][session.UserSessionID] = true
		}

		// Take the maximum count seen in this bucket (peak concurrent users)
		for authMethod, users := range uniqueInSnapshot {
			count := len(users)
			if count > counts[authMethod] {
				counts[authMethod] = count
			}
		}
	}

	// Convert to timeline (timestamps are already in ascending order)
	buckets := make([]map[string]interface{}, 0, numBuckets)
	for _, ts := range timestamps {
		counts := bucketData[ts]
		buckets = append(buckets, map[string]interface{}{
			"timestamp": time.Unix(ts, 0).Format(time.RFC3339),
			"auth_breakdown": map[string]int{
				"regular":  counts["regular"],
				"password": counts["password"],
				"bypassed": counts["bypassed"],
			},
		})
	}

	return buckets
}

// SessionEvent represents a single session start or end event
type SessionEvent struct {
	Timestamp     time.Time `json:"timestamp"`
	EventType     string    `json:"event_type"` // "session_start" or "session_end"
	UserSessionID string    `json:"user_session_id"`
	ClientIP      string    `json:"client_ip"`
	SourceIP      string    `json:"source_ip"`
	AuthMethod    string    `json:"auth_method"`
	SessionTypes  []string  `json:"session_types"`
	Bands         []string  `json:"bands,omitempty"` // Cumulative list of bands visited during session
	Modes         []string  `json:"modes,omitempty"` // Cumulative list of modes used during session
	UserAgent     string    `json:"user_agent,omitempty"`
	Country       string    `json:"country,omitempty"`          // Country name from GeoIP lookup
	CountryCode   string    `json:"country_code,omitempty"`     // ISO country code from GeoIP lookup
	Protocol      string    `json:"protocol,omitempty"`         // "native" | "kiwi" | "websdr"
	Duration      *float64  `json:"duration_seconds,omitempty"` // Only for session_end events
}

// HandleSessionActivityEvents returns individual session start/end events derived from activity logs
// Query parameters:
//   - start: Start time in RFC3339 format (default: 24 hours ago)
//   - end: End time in RFC3339 format (default: now)
//   - auth_methods: Comma-separated list of auth methods to include (regular,password,bypassed) (default: all)
//   - event_types: Comma-separated list of event types to include (session_start,session_end) (default: all)
func (ah *AdminHandler) HandleSessionActivityEvents(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Check if session activity DB is available
	if ah.dbManager == nil || ah.dbManager.ReadDB() == nil {
		http.Error(w, "Session activity data is not available (database not configured)", http.StatusServiceUnavailable)
		return
	}

	// Parse time range parameters
	endTime := time.Now().UTC()
	startTime := endTime.Add(-24 * time.Hour) // Default: last 24 hours

	if startStr := r.URL.Query().Get("start"); startStr != "" {
		if t, err := time.Parse(time.RFC3339, startStr); err == nil {
			startTime = t.UTC()
		} else {
			http.Error(w, fmt.Sprintf("Invalid start time format: %v", err), http.StatusBadRequest)
			return
		}
	}

	if endStr := r.URL.Query().Get("end"); endStr != "" {
		if t, err := time.Parse(time.RFC3339, endStr); err == nil {
			endTime = t.UTC()
		} else {
			http.Error(w, fmt.Sprintf("Invalid end time format: %v", err), http.StatusBadRequest)
			return
		}
	}

	// Validate time range
	if startTime.After(endTime) {
		http.Error(w, "Start time must be before end time", http.StatusBadRequest)
		return
	}

	// Parse auth methods filter
	var authMethods []string
	if authMethodsStr := r.URL.Query().Get("auth_methods"); authMethodsStr != "" {
		authMethods = strings.Split(authMethodsStr, ",")
		// Validate auth methods
		validMethods := map[string]bool{"regular": true, "password": true, "bypassed": true}
		for _, method := range authMethods {
			method = strings.TrimSpace(method)
			if !validMethods[method] {
				http.Error(w, fmt.Sprintf("Invalid auth method: %s (valid: regular,password,bypassed)", method), http.StatusBadRequest)
				return
			}
		}
	}

	// Parse event types filter
	var eventTypes []string
	if eventTypesStr := r.URL.Query().Get("event_types"); eventTypesStr != "" {
		eventTypes = strings.Split(eventTypesStr, ",")
		// Validate event types
		validTypes := map[string]bool{"session_start": true, "session_end": true}
		for _, eventType := range eventTypes {
			eventType = strings.TrimSpace(eventType)
			if !validTypes[eventType] {
				http.Error(w, fmt.Sprintf("Invalid event type: %s (valid: session_start,session_end)", eventType), http.StatusBadRequest)
				return
			}
		}
	}

	// Starts and ends are recorded, so the events are exact rather than inferred
	// from a session's absence from the following snapshot.
	records, err := LoadSessionRecords(ah.dbManager.ReadDB(), startTime, endTime, authMethods)
	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to read session activity: %v", err), http.StatusInternalServerError)
		return
	}
	events := SessionEventsFromRecords(records)

	// Filter by event types if specified
	if len(eventTypes) > 0 {
		events = filterEventsByType(events, eventTypes)
	}

	// Return events
	response := map[string]interface{}{
		"start_time": startTime.Format(time.RFC3339),
		"end_time":   endTime.Format(time.RFC3339),
		"count":      len(events),
		"events":     events,
	}

	if len(authMethods) > 0 {
		response["auth_methods_filter"] = authMethods
	}
	if len(eventTypes) > 0 {
		response["event_types_filter"] = eventTypes
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding session activity events: %v", err)
	}
}

// loadAdminActivityLogs reads sessions for a range and presents them in the
// snapshot shape these endpoints report. The rows themselves are now one per
// session rather than one per session per event; the snapshots are reconstructed
// from each session's interval, so the response contract is unchanged.
func (ah *AdminHandler) loadAdminActivityLogs(startTime, endTime time.Time, authMethods []string) ([]SessionActivityLog, error) {
	records, err := LoadSessionRecords(ah.dbManager.ReadDB(), startTime, endTime, authMethods)
	if err != nil {
		return nil, err
	}
	interval := 5 * time.Minute
	if ah.config != nil && ah.config.Server.SessionActivityLogIntervalSec > 0 {
		interval = time.Duration(ah.config.Server.SessionActivityLogIntervalSec) * time.Second
	}
	return SynthesiseActivityLogs(records, startTime, endTime, interval), nil
}

// convertLogsToEvents converts activity log snapshots into individual session start/end events
func convertLogsToEvents(logs []SessionActivityLog) []SessionEvent {
	if len(logs) == 0 {
		return []SessionEvent{}
	}

	// Track sessions across snapshots
	// Map: user_session_id -> last seen info
	type sessionInfo struct {
		entry           SessionActivityEntry
		lastSeen        time.Time
		firstSeen       time.Time
		allTypes        map[string]bool // Track all session types seen
		allBands        map[string]bool // Track all bands visited
		allModes        map[string]bool // Track all modes used
		startEventIndex int             // Index of start event in events slice (for updating types)
	}
	activeSessions := make(map[string]*sessionInfo)
	events := []SessionEvent{}

	for _, log := range logs {
		// Handle session_destroyed events specially - they contain the final state
		if log.EventType == "session_destroyed" {
			// Process each session in the destroyed event as an end event
			for _, session := range log.ActiveSessions {
				if existing, exists := activeSessions[session.UserSessionID]; exists {
					// Session was active, create end event with accumulated data
					endTime := log.Timestamp
					duration := endTime.Sub(existing.firstSeen).Seconds()

					// Merge final bands from destroyed event
					for _, band := range session.Bands {
						if band != "" {
							existing.allBands[band] = true
						}
					}

					// Merge final modes from destroyed event
					for _, mode := range session.Modes {
						if mode != "" {
							existing.allModes[mode] = true
						}
					}

					// Convert maps to slices
					allBandsSlice := make([]string, 0, len(existing.allBands))
					for band := range existing.allBands {
						allBandsSlice = append(allBandsSlice, band)
					}
					sort.Strings(allBandsSlice)

					allModesSlice := make([]string, 0, len(existing.allModes))
					for mode := range existing.allModes {
						allModesSlice = append(allModesSlice, mode)
					}
					sort.Strings(allModesSlice)

					allTypesSlice := make([]string, 0, len(existing.allTypes))
					for t := range existing.allTypes {
						allTypesSlice = append(allTypesSlice, t)
					}
					sort.Strings(allTypesSlice)

					events = append(events, SessionEvent{
						Timestamp:     endTime,
						EventType:     "session_end",
						UserSessionID: session.UserSessionID,
						ClientIP:      existing.entry.ClientIP,
						SourceIP:      existing.entry.SourceIP,
						AuthMethod:    existing.entry.AuthMethod,
						SessionTypes:  allTypesSlice,
						Bands:         allBandsSlice,
						Modes:         allModesSlice,
						UserAgent:     existing.entry.UserAgent,
						Country:       existing.entry.Country,
						CountryCode:   existing.entry.CountryCode,
						Protocol:      existing.entry.Protocol,
						Duration:      &duration,
					})

					// Remove from active sessions
					delete(activeSessions, session.UserSessionID)
				}
			}
			continue
		}

		currentSessionIDs := make(map[string]bool)

		// Process all sessions in this snapshot
		for _, session := range log.ActiveSessions {
			currentSessionIDs[session.UserSessionID] = true

			if existing, exists := activeSessions[session.UserSessionID]; exists {
				// Session already active, update last seen and merge session types, bands, and modes
				existing.lastSeen = log.Timestamp

				// Merge session types from this snapshot
				typesChanged := false
				for _, t := range session.SessionTypes {
					if !existing.allTypes[t] {
						existing.allTypes[t] = true
						typesChanged = true
					}
				}

				// Merge bands from this snapshot
				for _, band := range session.Bands {
					if band != "" && !existing.allBands[band] {
						existing.allBands[band] = true
					}
				}

				// Merge modes from this snapshot
				for _, mode := range session.Modes {
					if mode != "" && !existing.allModes[mode] {
						existing.allModes[mode] = true
					}
				}

				// If types changed, update the start event with cumulative types
				if typesChanged && existing.startEventIndex >= 0 && existing.startEventIndex < len(events) {
					allTypesSlice := make([]string, 0, len(existing.allTypes))
					for t := range existing.allTypes {
						allTypesSlice = append(allTypesSlice, t)
					}
					sort.Strings(allTypesSlice)
					events[existing.startEventIndex].SessionTypes = allTypesSlice
				}

				// Always keep the most recent session entry (has most up-to-date bands/modes)
				existing.entry = session
			} else {
				// New session detected - create start event
				allTypes := make(map[string]bool)
				for _, t := range session.SessionTypes {
					allTypes[t] = true
				}

				// Initialize bands and modes tracking
				allBands := make(map[string]bool)
				for _, band := range session.Bands {
					if band != "" {
						allBands[band] = true
					}
				}

				allModes := make(map[string]bool)
				for _, mode := range session.Modes {
					if mode != "" {
						allModes[mode] = true
					}
				}

				// Determine actual session start time using all available timestamps
				// Priority: 1) FirstSeen (from userSessionFirst map - when user first connected)
				//           2) CreatedAt (when this specific channel was created)
				//           3) log.Timestamp (current snapshot time - fallback)
				startTime := log.Timestamp
				if !session.CreatedAt.IsZero() {
					startTime = session.CreatedAt
				}
				if !session.FirstSeen.IsZero() && session.FirstSeen.Before(startTime) {
					startTime = session.FirstSeen
				}

				// Convert allTypes to slice for start event
				startTypesSlice := make([]string, 0, len(allTypes))
				for t := range allTypes {
					startTypesSlice = append(startTypesSlice, t)
				}
				sort.Strings(startTypesSlice)

				// Create start event and track its index
				startEventIndex := len(events)
				events = append(events, SessionEvent{
					Timestamp:     startTime, // Use actual session start time
					EventType:     "session_start",
					UserSessionID: session.UserSessionID,
					ClientIP:      session.ClientIP,
					SourceIP:      session.SourceIP,
					AuthMethod:    session.AuthMethod,
					SessionTypes:  startTypesSlice, // Use all types from snapshot
					Bands:         session.Bands,   // Cumulative bands visited
					Modes:         session.Modes,   // Cumulative modes used
					UserAgent:     session.UserAgent,
					Country:       session.Country,
					CountryCode:   session.CountryCode,
					Protocol:      session.Protocol,
				})

				activeSessions[session.UserSessionID] = &sessionInfo{
					entry:           session,
					firstSeen:       startTime,
					lastSeen:        log.Timestamp,
					allTypes:        allTypes,
					allBands:        allBands,
					allModes:        allModes,
					startEventIndex: startEventIndex,
				}
			}
		}

		// Check for sessions that disappeared (ended)
		for sessionID, info := range activeSessions {
			if !currentSessionIDs[sessionID] {
				// Session ended - calculate duration from creation to destruction
				// Use log.Timestamp (session_destroyed event time) as the actual end time
				// This is when the session was actually destroyed, not when we last saw it
				endTime := log.Timestamp
				duration := endTime.Sub(info.firstSeen).Seconds()

				// Convert allTypes map to slice
				allTypesSlice := make([]string, 0, len(info.allTypes))
				for t := range info.allTypes {
					allTypesSlice = append(allTypesSlice, t)
				}
				sort.Strings(allTypesSlice) // Sort for consistent ordering

				// Convert allBands map to slice
				allBandsSlice := make([]string, 0, len(info.allBands))
				for band := range info.allBands {
					allBandsSlice = append(allBandsSlice, band)
				}
				sort.Strings(allBandsSlice) // Sort for consistent ordering

				// Convert allModes map to slice
				allModesSlice := make([]string, 0, len(info.allModes))
				for mode := range info.allModes {
					allModesSlice = append(allModesSlice, mode)
				}
				sort.Strings(allModesSlice) // Sort for consistent ordering

				events = append(events, SessionEvent{
					Timestamp:     endTime, // Use destruction event timestamp
					EventType:     "session_end",
					UserSessionID: info.entry.UserSessionID,
					ClientIP:      info.entry.ClientIP,
					SourceIP:      info.entry.SourceIP,
					AuthMethod:    info.entry.AuthMethod,
					SessionTypes:  allTypesSlice, // Use accumulated types
					Bands:         allBandsSlice, // Use accumulated bands
					Modes:         allModesSlice, // Use accumulated modes
					UserAgent:     info.entry.UserAgent,
					Country:       info.entry.Country,
					CountryCode:   info.entry.CountryCode,
					Protocol:      info.entry.Protocol,
					Duration:      &duration,
				})

				// Remove from active sessions
				delete(activeSessions, sessionID)
			}
		}
	}

	// Sort events by timestamp (most recent first)
	sort.Slice(events, func(i, j int) bool {
		return events[i].Timestamp.After(events[j].Timestamp)
	})

	return events
}

// filterEventsByAuthMethod filters events by authentication method
func filterEventsByAuthMethod(events []SessionEvent, authMethods []string) []SessionEvent {
	if len(authMethods) == 0 {
		return events
	}

	// Create a map for quick lookup
	methodMap := make(map[string]bool)
	for _, method := range authMethods {
		methodMap[strings.TrimSpace(method)] = true
	}

	filtered := make([]SessionEvent, 0, len(events))
	for _, event := range events {
		// Map auth_method to filter names
		filterName := "regular"
		if event.AuthMethod == "password" {
			filterName = "password"
		} else if event.AuthMethod == "ip_bypass" {
			filterName = "bypassed"
		}

		if methodMap[filterName] {
			filtered = append(filtered, event)
		}
	}

	return filtered
}

// filterEventsByType filters events by event type
func filterEventsByType(events []SessionEvent, eventTypes []string) []SessionEvent {
	if len(eventTypes) == 0 {
		return events
	}

	// Create a map for quick lookup
	typeMap := make(map[string]bool)
	for _, eventType := range eventTypes {
		typeMap[strings.TrimSpace(eventType)] = true
	}

	filtered := make([]SessionEvent, 0, len(events))
	for _, event := range events {
		if typeMap[event.EventType] {
			filtered = append(filtered, event)
		}
	}

	return filtered
}

// calculateSessionMetrics calculates aggregated metrics from session activity logs
func calculateSessionMetrics(logs []SessionActivityLog) map[string]interface{} {
	if len(logs) == 0 {
		return map[string]interface{}{
			"total_snapshots":     0,
			"unique_users":        0,
			"peak_concurrent":     0,
			"total_sessions":      0,
			"auth_method_counts":  map[string]int{},
			"session_type_counts": map[string]int{},
			"timeline":            []map[string]interface{}{},
		}
	}

	// Track unique users across all logs
	uniqueUsers := make(map[string]bool)
	peakConcurrent := 0
	totalSessions := 0
	authMethodCounts := make(map[string]int)
	sessionTypeCounts := make(map[string]int)

	// Timeline data for charting
	timeline := make([]map[string]interface{}, 0, len(logs))

	for _, log := range logs {
		// Count active sessions in this snapshot
		activeCount := len(log.ActiveSessions)
		if activeCount > peakConcurrent {
			peakConcurrent = activeCount
		}

		// Track unique users and session types
		authBreakdown := make(map[string]int)
		typeBreakdown := make(map[string]int)

		for _, session := range log.ActiveSessions {
			uniqueUsers[session.UserSessionID] = true
			totalSessions++

			// Count auth methods
			authMethod := "regular"
			if session.AuthMethod == "password" {
				authMethod = "password"
			} else if session.AuthMethod == "ip_bypass" {
				authMethod = "bypassed"
			}
			authMethodCounts[authMethod]++
			authBreakdown[authMethod]++

			// Count session types
			for _, sessionType := range session.SessionTypes {
				sessionTypeCounts[sessionType]++
				typeBreakdown[sessionType]++
			}
		}

		// Add timeline entry
		timeline = append(timeline, map[string]interface{}{
			"timestamp":       log.Timestamp.Format(time.RFC3339),
			"event_type":      log.EventType,
			"active_sessions": activeCount,
			"auth_breakdown":  authBreakdown,
			"type_breakdown":  typeBreakdown,
		})
	}

	return map[string]interface{}{
		"total_snapshots":     len(logs),
		"unique_users":        len(uniqueUsers),
		"peak_concurrent":     peakConcurrent,
		"total_sessions":      totalSessions,
		"auth_method_counts":  authMethodCounts,
		"session_type_counts": sessionTypeCounts,
		"timeline":            timeline,
	}
}

// HandleForceUpdate forces an update by writing the version trigger file
// This endpoint accepts a POST request with an optional JSON body containing a version string
// If no version is provided, it uses the latest version from GitHub (if available) or current version
func (ah *AdminHandler) HandleForceUpdate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Parse optional request body
	var req struct {
		Version string `json:"version"`
	}

	if r.Body != nil && r.ContentLength > 0 {
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
			return
		}
	}

	// Determine which version to write
	versionToWrite := req.Version
	if versionToWrite == "" {
		// Try to use the latest version from GitHub if available
		latestVersion := GetLatestVersion()
		if latestVersion != "" {
			versionToWrite = latestVersion
		} else {
			// Fall back to current version
			versionToWrite = Version
		}
	}

	// Write the version file to trigger update
	if err := WriteVersionFile(versionToWrite); err != nil {
		log.Printf("Admin forced update failed: %v", err)
		w.WriteHeader(http.StatusInternalServerError)
		if err := json.NewEncoder(w).Encode(map[string]interface{}{
			"status":  "error",
			"message": fmt.Sprintf("Failed to write version file: %v", err),
		}); err != nil {
			log.Printf("Error encoding response: %v", err)
		}
		return
	}

	log.Printf("Admin forced update: version file written with version %s", versionToWrite)

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"status":  "success",
		"message": fmt.Sprintf("Update triggered successfully. Version file written with version %s. The cron job will detect this and trigger the update within 1 minute.", versionToWrite),
		"version": versionToWrite,
	}); err != nil {
		log.Printf("Error encoding response: %v", err)
	}
}

// HandleMQTTHealth serves the health status of the MQTT publisher
// This is an admin-only endpoint, so IP ban checking is not needed (handled by auth middleware)
func (ah *AdminHandler) HandleMQTTHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	// Build health status response
	status := map[string]interface{}{
		"enabled": ah.config.MQTT.Enabled,
		"healthy": false,
		"issues":  []string{},
	}

	// If not enabled, return early
	if !ah.config.MQTT.Enabled {
		status["issues"] = []string{"MQTT is not enabled"}
		w.WriteHeader(http.StatusOK)
		if err := json.NewEncoder(w).Encode(status); err != nil {
			log.Printf("Error encoding MQTT health status: %v", err)
		}
		return
	}

	// Check if MQTT publisher exists
	if ah.mqttPublisher == nil {
		status["issues"] = []string{"MQTT publisher not initialized"}
		w.WriteHeader(http.StatusServiceUnavailable)
		if err := json.NewEncoder(w).Encode(status); err != nil {
			log.Printf("Error encoding MQTT health status: %v", err)
		}
		return
	}

	// Get health status from MQTT publisher
	healthData := ah.mqttPublisher.GetHealthStatus()

	// Merge health data into status
	for k, v := range healthData {
		status[k] = v
	}

	// Determine overall health
	connected := status["connected"].(bool)
	if connected {
		status["healthy"] = true
		w.WriteHeader(http.StatusOK)
	} else {
		status["healthy"] = false
		status["issues"] = []string{"Not connected to MQTT broker"}
		w.WriteHeader(http.StatusServiceUnavailable)
	}

	if err := json.NewEncoder(w).Encode(status); err != nil {
		log.Printf("Error encoding MQTT health status: %v", err)
	}
}

// buildRotctlHealthPayload returns the rotctl health map used by both
// HandleRotctlHealth and the /monitor Telegram bot command.
func buildRotctlHealthPayload(cfg *Config, h *RotctlAPIHandler, sched *RotatorScheduler) map[string]interface{} {
	status := map[string]interface{}{
		"enabled": cfg.Rotctl.Enabled,
		"healthy": false,
		"issues":  []string{},
	}
	if !cfg.Rotctl.Enabled {
		status["issues"] = []string{"Rotator control is not enabled"}
		return status
	}
	if h == nil {
		status["issues"] = []string{"Rotator control handler not initialized"}
		return status
	}
	connected := h.controller.client.IsConnected()
	status["connected"] = connected
	state := h.controller.GetState()
	status["azimuth"] = int(state.Position.Azimuth + 0.5)
	status["elevation"] = int(state.Position.Elevation + 0.5)
	status["host"] = cfg.Rotctl.Host
	status["port"] = cfg.Rotctl.Port
	status["update_interval"] = cfg.Rotctl.UpdateInterval
	h.mu.RLock()
	connectedSince := h.connectedSince
	h.mu.RUnlock()
	if connected && !connectedSince.IsZero() {
		duration := time.Since(connectedSince)
		status["connected_duration_seconds"] = int(duration.Seconds())
		status["connected_since"] = connectedSince.Format(time.RFC3339)
		status["connected_duration"] = formatDuration(duration)
	}
	if state.LastError != nil {
		status["last_error"] = state.LastError.Error()
	}
	if state.MoveError != nil {
		status["move_error"] = state.MoveError.Error()
		status["issues"] = append(status["issues"].([]string), state.MoveError.Error())
	}
	if sched != nil {
		status["scheduler"] = sched.GetStatus()
	}
	if !connected {
		status["issues"] = append(status["issues"].([]string), "Not connected to rotctld")
	}
	issues := status["issues"].([]string)
	status["healthy"] = len(issues) == 0
	return status
}

// HandleRotctlHealth serves the health status of the rotator control client
// This is an admin-only endpoint, so IP ban checking is not needed (handled by auth middleware)
func (ah *AdminHandler) HandleRotctlHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	// Build health status response
	status := map[string]interface{}{
		"enabled": ah.config.Rotctl.Enabled,
		"healthy": false,
		"issues":  []string{},
	}

	// If not enabled, return early
	if !ah.config.Rotctl.Enabled {
		status["issues"] = []string{"Rotator control is not enabled"}
		w.WriteHeader(http.StatusOK)
		if err := json.NewEncoder(w).Encode(status); err != nil {
			log.Printf("Error encoding rotctl health status: %v", err)
		}
		return
	}

	// Check if rotctl handler exists
	if ah.rotctlHandler == nil {
		status["issues"] = []string{"Rotator control handler not initialized"}
		w.WriteHeader(http.StatusServiceUnavailable)
		if err := json.NewEncoder(w).Encode(status); err != nil {
			log.Printf("Error encoding rotctl health status: %v", err)
		}
		return
	}

	// Get connection status
	connected := ah.rotctlHandler.controller.client.IsConnected()
	status["connected"] = connected

	// Get current state
	state := ah.rotctlHandler.controller.GetState()
	status["azimuth"] = int(state.Position.Azimuth + 0.5)     // Round to nearest integer
	status["elevation"] = int(state.Position.Elevation + 0.5) // Round to nearest integer

	// Get connection info
	status["host"] = ah.config.Rotctl.Host
	status["port"] = ah.config.Rotctl.Port
	status["update_interval"] = ah.config.Rotctl.UpdateInterval

	// Get connection duration if connected
	ah.rotctlHandler.mu.RLock()
	connectedSince := ah.rotctlHandler.connectedSince
	ah.rotctlHandler.mu.RUnlock()

	if connected && !connectedSince.IsZero() {
		duration := time.Since(connectedSince)
		status["connected_duration_seconds"] = int(duration.Seconds())
		status["connected_since"] = connectedSince.Format(time.RFC3339)

		// Format duration in human-readable format
		status["connected_duration"] = formatDuration(duration)
	}

	// Check for errors
	if state.LastError != nil {
		status["last_error"] = state.LastError.Error()
	}

	// Add scheduler information if available
	if ah.rotatorScheduler != nil {
		schedulerStatus := ah.rotatorScheduler.GetStatus()
		status["scheduler"] = schedulerStatus
	}

	// Check connection status
	if !connected {
		status["issues"] = append(status["issues"].([]string), "Not connected to rotctld")
	}

	// Determine overall health
	issues := status["issues"].([]string)
	if len(issues) == 0 {
		status["healthy"] = true
		w.WriteHeader(http.StatusOK)
	} else {
		status["healthy"] = false
		w.WriteHeader(http.StatusServiceUnavailable)
	}

	if err := json.NewEncoder(w).Encode(status); err != nil {
		log.Printf("Error encoding rotctl health status: %v", err)
	}
}

// HandleRotatorSchedulerConfig handles GET and PUT requests for rotator scheduler configuration
func (ah *AdminHandler) HandleRotatorSchedulerConfig(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	switch r.Method {
	case http.MethodGet:
		ah.handleGetRotatorSchedulerConfig(w, r)
	case http.MethodPut:
		ah.handleUpdateRotatorSchedulerConfig(w, r)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// handleGetRotatorSchedulerConfig returns the rotator scheduler configuration
func (ah *AdminHandler) handleGetRotatorSchedulerConfig(w http.ResponseWriter, r *http.Request) {
	// Check if rotator scheduler exists
	if ah.rotatorScheduler == nil {
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"enabled":   false,
			"positions": []interface{}{},
		})
		return
	}

	// Get status which includes config
	status := ah.rotatorScheduler.GetStatus()

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(status)
}

// handleUpdateRotatorSchedulerConfig updates the rotator scheduler configuration
func (ah *AdminHandler) handleUpdateRotatorSchedulerConfig(w http.ResponseWriter, r *http.Request) {
	// Check if rotator scheduler exists
	if ah.rotatorScheduler == nil {
		http.Error(w, "Rotator scheduler not initialized", http.StatusServiceUnavailable)
		return
	}

	var config map[string]interface{}
	if err := json.NewDecoder(r.Body).Decode(&config); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	// Filter out status fields - only keep configuration fields
	filteredConfig := map[string]interface{}{}
	if enabled, ok := config["enabled"]; ok {
		filteredConfig["enabled"] = enabled
	}
	if positions, ok := config["positions"]; ok {
		filteredConfig["positions"] = positions
	}
	// Sun tracking configuration
	if followSun, ok := config["follow_sun"]; ok {
		filteredConfig["follow_sun"] = followSun
	}
	if followSunStep, ok := config["follow_sun_step"]; ok {
		filteredConfig["follow_sun_step"] = followSunStep
	}
	if followSunPath, ok := config["follow_sun_path"]; ok {
		filteredConfig["follow_sun_path"] = followSunPath
	}
	if daytimeOnly, ok := config["daytime_only"]; ok {
		filteredConfig["daytime_only"] = daytimeOnly
	}
	if daytimeOverlap, ok := config["daytime_overlap"]; ok {
		filteredConfig["daytime_overlap"] = daytimeOverlap
	}
	if followGreyline, ok := config["follow_greyline"]; ok {
		filteredConfig["follow_greyline"] = followGreyline
	}
	if sunriseStart, ok := config["sunrise_start"]; ok {
		filteredConfig["sunrise_start"] = sunriseStart
	}
	if sunriseEnd, ok := config["sunrise_end"]; ok {
		filteredConfig["sunrise_end"] = sunriseEnd
	}
	if sunsetStart, ok := config["sunset_start"]; ok {
		filteredConfig["sunset_start"] = sunsetStart
	}
	if sunsetEnd, ok := config["sunset_end"]; ok {
		filteredConfig["sunset_end"] = sunsetEnd
	}

	// Backup existing file with timestamp before replacing
	schedulerPath := ah.rotatorScheduler.configPath
	if _, err := os.Stat(schedulerPath); err == nil {
		timestamp := time.Now().Format("20060102-150405")
		backupPath := fmt.Sprintf("%s.%s", schedulerPath, timestamp)
		if err := os.Rename(schedulerPath, backupPath); err != nil {
			log.Printf("Warning: Failed to backup rotator_schedule.yaml: %v", err)
		} else {
			log.Printf("Backed up rotator_schedule.yaml to %s", backupPath)
		}
	}

	// Convert to YAML and write to file (using filtered config)
	yamlData, _, err := marshalCheckedYAML(filteredConfig, rotatorScheduleRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(schedulerPath, yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write scheduler config file: %v", err), http.StatusInternalServerError)
		return
	}

	// Reload scheduler to apply changes immediately
	if err := ah.rotatorScheduler.Reload(); err != nil {
		log.Printf("Warning: Failed to reload scheduler after config update: %v", err)
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Rotator scheduler configuration updated successfully",
	})
}

// HandleRotatorSchedulerPosition handles POST, PUT, DELETE requests for individual positions
func (ah *AdminHandler) HandleRotatorSchedulerPosition(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	// Check if rotator scheduler exists
	if ah.rotatorScheduler == nil {
		http.Error(w, "Rotator scheduler not initialized", http.StatusServiceUnavailable)
		return
	}

	switch r.Method {
	case http.MethodPost:
		ah.handleAddRotatorPosition(w, r)
	case http.MethodPut:
		ah.handleUpdateRotatorPosition(w, r)
	case http.MethodDelete:
		ah.handleDeleteRotatorPosition(w, r)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// handleAddRotatorPosition adds a new scheduled position
func (ah *AdminHandler) handleAddRotatorPosition(w http.ResponseWriter, r *http.Request) {
	var newPos map[string]interface{}
	if err := json.NewDecoder(r.Body).Decode(&newPos); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	// Validate required fields
	if newPos["time"] == "" || newPos["bearing"] == nil {
		http.Error(w, "Time and bearing are required", http.StatusBadRequest)
		return
	}

	// Read current config
	ah.rotatorScheduler.mu.RLock()
	schedulerPath := ah.rotatorScheduler.configPath
	ah.rotatorScheduler.mu.RUnlock()

	data, err := os.ReadFile(schedulerPath)
	var config map[string]interface{}
	if err == nil {
		yaml.Unmarshal(data, &config)
	} else {
		config = make(map[string]interface{})
	}

	// Get positions array
	var positions []interface{}
	if existing, ok := config["positions"].([]interface{}); ok {
		positions = existing
	}

	// Add new position
	positions = append(positions, newPos)
	config["positions"] = positions

	// Write back to file
	yamlData, _, err := marshalCheckedYAML(config, rotatorScheduleRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(schedulerPath, yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write config file: %v", err), http.StatusInternalServerError)
		return
	}

	// Reload scheduler
	if err := ah.rotatorScheduler.Reload(); err != nil {
		log.Printf("Warning: Failed to reload scheduler after add: %v", err)
	}

	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Position added successfully",
	})
}

// handleUpdateRotatorPosition updates a position by time and optional offset
func (ah *AdminHandler) handleUpdateRotatorPosition(w http.ResponseWriter, r *http.Request) {
	timeParam := r.URL.Query().Get("time")
	if timeParam == "" {
		http.Error(w, "Time parameter required", http.StatusBadRequest)
		return
	}

	// Get optional offset parameter for matching solar events with different offsets
	offsetParam := r.URL.Query().Get("offset")
	var targetOffset int
	hasOffset := false
	if offsetParam != "" {
		var err error
		targetOffset, err = strconv.Atoi(offsetParam)
		if err != nil {
			http.Error(w, "Invalid offset parameter", http.StatusBadRequest)
			return
		}
		hasOffset = true
	}

	var updatedPos map[string]interface{}
	if err := json.NewDecoder(r.Body).Decode(&updatedPos); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	// Validate required fields
	if updatedPos["time"] == "" || updatedPos["bearing"] == nil {
		http.Error(w, "Time and bearing are required", http.StatusBadRequest)
		return
	}

	// Read current config
	ah.rotatorScheduler.mu.RLock()
	schedulerPath := ah.rotatorScheduler.configPath
	ah.rotatorScheduler.mu.RUnlock()

	data, err := os.ReadFile(schedulerPath)
	if err != nil {
		http.Error(w, "Failed to read config file", http.StatusInternalServerError)
		return
	}

	var config map[string]interface{}
	if err := yaml.Unmarshal(data, &config); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse config: %v", err), http.StatusInternalServerError)
		return
	}

	// Get positions array
	positions, ok := config["positions"].([]interface{})
	if !ok {
		http.Error(w, "Invalid config structure", http.StatusInternalServerError)
		return
	}

	// Find position by time AND offset (if offset is provided)
	positionIndex := -1
	for i, posInterface := range positions {
		if posMap, ok := posInterface.(map[string]interface{}); ok {
			if time, ok := posMap["time"].(string); ok && time == timeParam {
				// If offset parameter was provided, also match on offset
				if hasOffset {
					posOffset := 0
					if offset, ok := posMap["offset"]; ok {
						switch v := offset.(type) {
						case int:
							posOffset = v
						case float64:
							posOffset = int(v)
						}
					}
					if posOffset == targetOffset {
						positionIndex = i
						break
					}
				} else {
					// No offset parameter - match first position with this time
					positionIndex = i
					break
				}
			}
		}
	}

	if positionIndex == -1 {
		http.Error(w, fmt.Sprintf("Position at time '%s' not found", timeParam), http.StatusNotFound)
		return
	}

	// Update position at index
	positions[positionIndex] = updatedPos
	config["positions"] = positions

	// Write back to file
	yamlData, _, err := marshalCheckedYAML(config, rotatorScheduleRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(schedulerPath, yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write config file: %v", err), http.StatusInternalServerError)
		return
	}

	// Reload scheduler
	if err := ah.rotatorScheduler.Reload(); err != nil {
		log.Printf("Warning: Failed to reload scheduler after update: %v", err)
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Position updated successfully",
	})
}

// handleDeleteRotatorPosition deletes a position by time and optional offset
func (ah *AdminHandler) handleDeleteRotatorPosition(w http.ResponseWriter, r *http.Request) {
	timeParam := r.URL.Query().Get("time")
	if timeParam == "" {
		http.Error(w, "Time parameter required", http.StatusBadRequest)
		return
	}

	// Get optional offset parameter for matching solar events with different offsets
	offsetParam := r.URL.Query().Get("offset")
	var targetOffset int
	hasOffset := false
	if offsetParam != "" {
		var err error
		targetOffset, err = strconv.Atoi(offsetParam)
		if err != nil {
			http.Error(w, "Invalid offset parameter", http.StatusBadRequest)
			return
		}
		hasOffset = true
	}

	// Read current config
	ah.rotatorScheduler.mu.RLock()
	schedulerPath := ah.rotatorScheduler.configPath
	ah.rotatorScheduler.mu.RUnlock()

	data, err := os.ReadFile(schedulerPath)
	if err != nil {
		http.Error(w, "Failed to read config file", http.StatusInternalServerError)
		return
	}

	var config map[string]interface{}
	if err := yaml.Unmarshal(data, &config); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse config: %v", err), http.StatusInternalServerError)
		return
	}

	// Get positions array
	positions, ok := config["positions"].([]interface{})
	if !ok {
		http.Error(w, "Invalid config structure", http.StatusInternalServerError)
		return
	}

	// Find position by time AND offset (if offset is provided)
	positionIndex := -1
	for i, posInterface := range positions {
		if posMap, ok := posInterface.(map[string]interface{}); ok {
			if time, ok := posMap["time"].(string); ok && time == timeParam {
				// If offset parameter was provided, also match on offset
				if hasOffset {
					posOffset := 0
					if offset, ok := posMap["offset"]; ok {
						switch v := offset.(type) {
						case int:
							posOffset = v
						case float64:
							posOffset = int(v)
						}
					}
					if posOffset == targetOffset {
						positionIndex = i
						break
					}
				} else {
					// No offset parameter - match first position with this time
					positionIndex = i
					break
				}
			}
		}
	}

	if positionIndex == -1 {
		http.Error(w, fmt.Sprintf("Position at time '%s' not found", timeParam), http.StatusNotFound)
		return
	}

	// Remove position at index
	positions = append(positions[:positionIndex], positions[positionIndex+1:]...)
	config["positions"] = positions

	// Write back to file
	yamlData, _, err := marshalCheckedYAML(config, rotatorScheduleRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(schedulerPath, yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write config file: %v", err), http.StatusInternalServerError)
		return
	}

	// Reload scheduler
	if err := ah.rotatorScheduler.Reload(); err != nil {
		log.Printf("Warning: Failed to reload scheduler after delete: %v", err)
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Position deleted successfully",
	})
}

// HandleRotatorSchedulerReload handles POST requests to reload the scheduler
func (ah *AdminHandler) HandleRotatorSchedulerReload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Check if rotator scheduler exists
	if ah.rotatorScheduler == nil {
		http.Error(w, "Rotator scheduler not initialized", http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]string{
			"status":  "error",
			"message": "Rotator scheduler not initialized",
		})
		return
	}

	// Reload the scheduler
	if err := ah.rotatorScheduler.Reload(); err != nil {
		http.Error(w, fmt.Sprintf("Failed to reload scheduler: %v", err), http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{
			"status":  "error",
			"message": fmt.Sprintf("Failed to reload scheduler: %v", err),
		})
		return
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Rotator scheduler reloaded successfully",
	})
}

// HandleRotatorSchedulerLogs handles GET requests to retrieve scheduler trigger logs
func (ah *AdminHandler) HandleRotatorSchedulerLogs(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Check if rotator scheduler exists
	if ah.rotatorScheduler == nil {
		http.Error(w, "Rotator scheduler not initialized", http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"error":   "not_initialized",
			"message": "Rotator scheduler not initialized",
			"logs":    []interface{}{},
			"count":   0,
		})
		return
	}

	// Get trigger logs
	logs := ah.rotatorScheduler.GetTriggerLogs()

	response := map[string]interface{}{
		"logs":  logs,
		"count": len(logs),
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding rotator scheduler logs: %v", err)
	}
}

// HandleAntSwitchSchedulerConfig handles GET and PUT requests for ant switch scheduler configuration
func (ah *AdminHandler) HandleAntSwitchSchedulerConfig(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	switch r.Method {
	case http.MethodGet:
		ah.handleGetAntSwitchSchedulerConfig(w, r)
	case http.MethodPut:
		ah.handleUpdateAntSwitchSchedulerConfig(w, r)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// handleGetAntSwitchSchedulerConfig returns the ant switch scheduler configuration
func (ah *AdminHandler) handleGetAntSwitchSchedulerConfig(w http.ResponseWriter, r *http.Request) {
	// Check if ant switch scheduler exists
	if ah.antSwitchScheduler == nil {
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"enabled": false,
			"entries": []interface{}{},
		})
		return
	}

	// Get status which includes config
	status := ah.antSwitchScheduler.GetStatus()

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(status)
}

// handleUpdateAntSwitchSchedulerConfig updates the ant switch scheduler configuration
func (ah *AdminHandler) handleUpdateAntSwitchSchedulerConfig(w http.ResponseWriter, r *http.Request) {
	// Check if ant switch scheduler exists
	if ah.antSwitchScheduler == nil {
		http.Error(w, "Ant switch scheduler not initialized", http.StatusServiceUnavailable)
		return
	}

	var config map[string]interface{}
	if err := json.NewDecoder(r.Body).Decode(&config); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	// Filter out status fields - only keep configuration fields
	filteredConfig := map[string]interface{}{}
	if enabled, ok := config["enabled"]; ok {
		filteredConfig["enabled"] = enabled
	}
	if entries, ok := config["entries"]; ok {
		filteredConfig["entries"] = entries
	}

	// Backup existing file with timestamp before replacing
	schedulerPath := ah.antSwitchScheduler.configPath
	if _, err := os.Stat(schedulerPath); err == nil {
		timestamp := time.Now().Format("20060102-150405")
		backupPath := fmt.Sprintf("%s.%s", schedulerPath, timestamp)
		if err := os.Rename(schedulerPath, backupPath); err != nil {
			log.Printf("Warning: Failed to backup ant_switch_schedule.yaml: %v", err)
		} else {
			log.Printf("Backed up ant_switch_schedule.yaml to %s", backupPath)
		}
	}

	// Convert to YAML and write to file (using filtered config)
	yamlData, _, err := marshalCheckedYAML(filteredConfig, antSwitchScheduleRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(schedulerPath, yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write scheduler config file: %v", err), http.StatusInternalServerError)
		return
	}

	// Reload scheduler to apply changes immediately
	if err := ah.antSwitchScheduler.Reload(); err != nil {
		log.Printf("Warning: Failed to reload ant switch scheduler after config update: %v", err)
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Ant switch scheduler configuration updated successfully",
	})
}

// HandleAntSwitchSchedulerEntry handles POST, PUT, DELETE requests for individual entries
func (ah *AdminHandler) HandleAntSwitchSchedulerEntry(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	// Check if ant switch scheduler exists
	if ah.antSwitchScheduler == nil {
		http.Error(w, "Ant switch scheduler not initialized", http.StatusServiceUnavailable)
		return
	}

	switch r.Method {
	case http.MethodPost:
		ah.handleAddAntSwitchEntry(w, r)
	case http.MethodPut:
		ah.handleUpdateAntSwitchEntry(w, r)
	case http.MethodDelete:
		ah.handleDeleteAntSwitchEntry(w, r)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// handleAddAntSwitchEntry adds a new scheduled entry
func (ah *AdminHandler) handleAddAntSwitchEntry(w http.ResponseWriter, r *http.Request) {
	var newEntry map[string]interface{}
	if err := json.NewDecoder(r.Body).Decode(&newEntry); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	// Validate required fields
	if newEntry["time"] == "" || newEntry["time"] == nil {
		http.Error(w, "Time is required", http.StatusBadRequest)
		return
	}

	// Read current config
	ah.antSwitchScheduler.mu.RLock()
	schedulerPath := ah.antSwitchScheduler.configPath
	ah.antSwitchScheduler.mu.RUnlock()

	data, err := os.ReadFile(schedulerPath)
	var config map[string]interface{}
	if err == nil {
		yaml.Unmarshal(data, &config)
	} else {
		config = make(map[string]interface{})
	}

	// Get entries array
	var entries []interface{}
	if existing, ok := config["entries"].([]interface{}); ok {
		entries = existing
	}

	// Add new entry
	entries = append(entries, newEntry)
	config["entries"] = entries

	// Write back to file
	yamlData, _, err := marshalCheckedYAML(config, antSwitchScheduleRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(schedulerPath, yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write config file: %v", err), http.StatusInternalServerError)
		return
	}

	// Reload scheduler
	if err := ah.antSwitchScheduler.Reload(); err != nil {
		log.Printf("Warning: Failed to reload ant switch scheduler after add: %v", err)
	}

	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Entry added successfully",
	})
}

// handleUpdateAntSwitchEntry updates an entry by time and optional offset
func (ah *AdminHandler) handleUpdateAntSwitchEntry(w http.ResponseWriter, r *http.Request) {
	timeParam := r.URL.Query().Get("time")
	if timeParam == "" {
		http.Error(w, "Time parameter required", http.StatusBadRequest)
		return
	}

	// Get optional offset parameter for matching solar events with different offsets
	offsetParam := r.URL.Query().Get("offset")
	var targetOffset int
	hasOffset := false
	if offsetParam != "" {
		var err error
		targetOffset, err = strconv.Atoi(offsetParam)
		if err != nil {
			http.Error(w, "Invalid offset parameter", http.StatusBadRequest)
			return
		}
		hasOffset = true
	}

	var updatedEntry map[string]interface{}
	if err := json.NewDecoder(r.Body).Decode(&updatedEntry); err != nil {
		http.Error(w, fmt.Sprintf("Invalid JSON: %v", err), http.StatusBadRequest)
		return
	}

	// Read current config
	ah.antSwitchScheduler.mu.RLock()
	schedulerPath := ah.antSwitchScheduler.configPath
	ah.antSwitchScheduler.mu.RUnlock()

	data, err := os.ReadFile(schedulerPath)
	if err != nil {
		http.Error(w, "Failed to read config file", http.StatusInternalServerError)
		return
	}

	var config map[string]interface{}
	if err := yaml.Unmarshal(data, &config); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse config: %v", err), http.StatusInternalServerError)
		return
	}

	// Get entries array
	entries, ok := config["entries"].([]interface{})
	if !ok {
		http.Error(w, "Invalid config structure", http.StatusInternalServerError)
		return
	}

	// Find entry by time AND offset (if offset is provided)
	entryIndex := -1
	for i, entryInterface := range entries {
		if entryMap, ok := entryInterface.(map[string]interface{}); ok {
			if t, ok := entryMap["time"].(string); ok && t == timeParam {
				if hasOffset {
					entryOffset := 0
					if offset, ok := entryMap["offset"]; ok {
						switch v := offset.(type) {
						case int:
							entryOffset = v
						case float64:
							entryOffset = int(v)
						}
					}
					if entryOffset == targetOffset {
						entryIndex = i
						break
					}
				} else {
					entryIndex = i
					break
				}
			}
		}
	}

	if entryIndex == -1 {
		http.Error(w, fmt.Sprintf("Entry at time '%s' not found", timeParam), http.StatusNotFound)
		return
	}

	// Update entry at index
	entries[entryIndex] = updatedEntry
	config["entries"] = entries

	// Write back to file
	yamlData, _, err := marshalCheckedYAML(config, antSwitchScheduleRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(schedulerPath, yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write config file: %v", err), http.StatusInternalServerError)
		return
	}

	// Reload scheduler
	if err := ah.antSwitchScheduler.Reload(); err != nil {
		log.Printf("Warning: Failed to reload ant switch scheduler after update: %v", err)
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Entry updated successfully",
	})
}

// handleDeleteAntSwitchEntry deletes an entry by time and optional offset
func (ah *AdminHandler) handleDeleteAntSwitchEntry(w http.ResponseWriter, r *http.Request) {
	timeParam := r.URL.Query().Get("time")
	if timeParam == "" {
		http.Error(w, "Time parameter required", http.StatusBadRequest)
		return
	}

	// Get optional offset parameter for matching solar events with different offsets
	offsetParam := r.URL.Query().Get("offset")
	var targetOffset int
	hasOffset := false
	if offsetParam != "" {
		var err error
		targetOffset, err = strconv.Atoi(offsetParam)
		if err != nil {
			http.Error(w, "Invalid offset parameter", http.StatusBadRequest)
			return
		}
		hasOffset = true
	}

	// Read current config
	ah.antSwitchScheduler.mu.RLock()
	schedulerPath := ah.antSwitchScheduler.configPath
	ah.antSwitchScheduler.mu.RUnlock()

	data, err := os.ReadFile(schedulerPath)
	if err != nil {
		http.Error(w, "Failed to read config file", http.StatusInternalServerError)
		return
	}

	var config map[string]interface{}
	if err := yaml.Unmarshal(data, &config); err != nil {
		http.Error(w, fmt.Sprintf("Failed to parse config: %v", err), http.StatusInternalServerError)
		return
	}

	// Get entries array
	entries, ok := config["entries"].([]interface{})
	if !ok {
		http.Error(w, "Invalid config structure", http.StatusInternalServerError)
		return
	}

	// Find entry by time AND offset (if offset is provided)
	entryIndex := -1
	for i, entryInterface := range entries {
		if entryMap, ok := entryInterface.(map[string]interface{}); ok {
			if t, ok := entryMap["time"].(string); ok && t == timeParam {
				if hasOffset {
					entryOffset := 0
					if offset, ok := entryMap["offset"]; ok {
						switch v := offset.(type) {
						case int:
							entryOffset = v
						case float64:
							entryOffset = int(v)
						}
					}
					if entryOffset == targetOffset {
						entryIndex = i
						break
					}
				} else {
					entryIndex = i
					break
				}
			}
		}
	}

	if entryIndex == -1 {
		http.Error(w, fmt.Sprintf("Entry at time '%s' not found", timeParam), http.StatusNotFound)
		return
	}

	// Remove entry at index
	entries = append(entries[:entryIndex], entries[entryIndex+1:]...)
	config["entries"] = entries

	// Write back to file
	yamlData, _, err := marshalCheckedYAML(config, antSwitchScheduleRootType)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid configuration value: %v", err), http.StatusBadRequest)
		return
	}

	if err := os.WriteFile(schedulerPath, yamlData, 0644); err != nil {
		http.Error(w, fmt.Sprintf("Failed to write config file: %v", err), http.StatusInternalServerError)
		return
	}

	// Reload scheduler
	if err := ah.antSwitchScheduler.Reload(); err != nil {
		log.Printf("Warning: Failed to reload ant switch scheduler after delete: %v", err)
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Entry deleted successfully",
	})
}

// HandleAntSwitchSchedulerReload handles POST requests to reload the ant switch scheduler
func (ah *AdminHandler) HandleAntSwitchSchedulerReload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Check if ant switch scheduler exists
	if ah.antSwitchScheduler == nil {
		http.Error(w, "Ant switch scheduler not initialized", http.StatusServiceUnavailable)
		return
	}

	// Reload the scheduler
	if err := ah.antSwitchScheduler.Reload(); err != nil {
		http.Error(w, fmt.Sprintf("Failed to reload scheduler: %v", err), http.StatusInternalServerError)
		return
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Ant switch scheduler reloaded successfully",
	})
}

// HandleAntSwitchSchedulerLogs handles GET requests to retrieve ant switch scheduler trigger logs
func (ah *AdminHandler) HandleAntSwitchSchedulerLogs(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Check if ant switch scheduler exists
	if ah.antSwitchScheduler == nil {
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"logs":  []interface{}{},
			"count": 0,
		})
		return
	}

	// Get trigger logs
	logs := ah.antSwitchScheduler.GetTriggerLogs()

	response := map[string]interface{}{
		"logs":  logs,
		"count": len(logs),
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding ant switch scheduler logs: %v", err)
	}
}

// HandleAntSwitchSchedulerSolarEvents handles GET requests to list available solar events with today's times
func (ah *AdminHandler) HandleAntSwitchSchedulerSolarEvents(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	var solarEvents []map[string]interface{}
	if ah.antSwitchScheduler != nil {
		solarEvents = ah.antSwitchScheduler.getAvailableSolarEventsWithTimes()
	} else {
		// Return events without times if scheduler not initialized
		events := GetAvailableSolarEvents()
		solarEvents = make([]map[string]interface{}, len(events))
		for i, e := range events {
			solarEvents[i] = map[string]interface{}{
				"name":         e.Name,
				"display_name": e.DisplayName,
				"description":  e.Description,
			}
		}
	}

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"solar_events": solarEvents,
	})
}

// HandleLoadHistory returns the 60-minute load history data
func (ah *AdminHandler) HandleLoadHistory(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Check if load history tracker exists
	if ah.loadHistory == nil {
		http.Error(w, "Load history tracker not initialized", http.StatusServiceUnavailable)
		return
	}

	// Get history data
	history := ah.loadHistory.GetHistory()

	response := map[string]interface{}{
		"history": history,
		"count":   len(history),
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding load history: %v", err)
	}
}

// HandleLoadHourlyHistory returns the 24-hour load history data
func (ah *AdminHandler) HandleLoadHourlyHistory(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Check if load history tracker exists
	if ah.loadHistory == nil {
		http.Error(w, "Load history tracker not initialized", http.StatusServiceUnavailable)
		return
	}

	// Get hourly history data
	hourlyHistory := ah.loadHistory.GetHourlyHistory()

	response := map[string]interface{}{
		"history": hourlyHistory,
		"count":   len(hourlyHistory),
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding load hourly history: %v", err)
	}
}

// HandleGPUHistory returns the 60-minute GPU history: one entry per minute,
// averaged over that minute's polls of the whisper GPU stats endpoint. Empty
// (not an error) when polling is off or has yet to succeed — the admin UI simply
// draws no chart.
func (ah *AdminHandler) HandleGPUHistory(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	history := globalGPUStats.GetHistory()

	response := map[string]interface{}{
		"history": history,
		"count":   len(history),
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding GPU history: %v", err)
	}
}

// HandleGPUHourlyHistory returns the 24-hour GPU history (hour means, plus a
// partial entry for the hour in progress).
func (ah *AdminHandler) HandleGPUHourlyHistory(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	history := globalGPUStats.GetHourlyHistory()

	response := map[string]interface{}{
		"history": history,
		"count":   len(history),
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding GPU hourly history: %v", err)
	}
}

// LookupIP performs a GeoIP lookup for the given IP address (with reverse DNS).
// Returns nil if the GeoIP service is not available or the lookup fails.
func (ah *AdminHandler) LookupIP(ip string) (*GeoIPResult, error) {
	if ah.geoIPService == nil || !ah.geoIPService.IsEnabled() {
		return nil, fmt.Errorf("GeoIP service not available")
	}
	return ah.geoIPService.Lookup(ip, true)
}

// HandleGeoIPLookup handles POST /admin/geoip/lookup - lookup IP address geolocation
func (ah *AdminHandler) HandleGeoIPLookup(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	// Check if GeoIP service is available
	if ah.geoIPService == nil || !ah.geoIPService.IsEnabled() {
		http.Error(w, "GeoIP service not available", http.StatusServiceUnavailable)
		return
	}

	var req struct {
		IP string `json:"ip"`
	}

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	if req.IP == "" {
		http.Error(w, "IP address is required", http.StatusBadRequest)
		return
	}

	// Perform lookup — always attempt reverse DNS with a 2-second timeout
	result, err := ah.geoIPService.Lookup(req.IP, true)
	if err != nil {
		http.Error(w, fmt.Sprintf("Lookup failed: %v", err), http.StatusBadRequest)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(result); err != nil {
		log.Printf("Error encoding GeoIP lookup response: %v", err)
	}
}

// HandleSessionsWithCountries handles GET /admin/sessions/countries - get active sessions with country information
func (ah *AdminHandler) HandleSessionsWithCountries(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	// Check if GeoIP service is available
	if ah.geoIPService == nil || !ah.geoIPService.IsEnabled() {
		http.Error(w, "GeoIP service not available", http.StatusServiceUnavailable)
		return
	}

	// Get all sessions info
	sessionsInfo := ah.sessions.GetAllSessionsInfo()

	type SessionWithCountry struct {
		UserSessionID string `json:"user_session_id"`
		ClientIP      string `json:"client_ip"`
		Country       string `json:"country"`
		CountryCode   string `json:"country_code"`
		Region        string `json:"region,omitempty"`
		City          string `json:"city,omitempty"`
		Mode          string `json:"mode"`
		Frequency     uint64 `json:"frequency"`
		IsSpectrum    bool   `json:"is_spectrum"`
	}

	var enrichedSessions []SessionWithCountry

	for _, sessionInfo := range sessionsInfo {
		// Extract client IP from session info
		clientIP, _ := sessionInfo["client_ip"].(string)

		// Skip internal sessions (no client IP), and secondary VFOs, which
		// are a listener already in this list.
		if clientIP == "" {
			continue
		}
		if isSecondary, _ := sessionInfo["is_secondary"].(bool); isSecondary {
			continue
		}

		// Perform full GeoIP lookup to get city and region information
		geoResult, err := ah.geoIPService.Lookup(clientIP, false)

		var country, countryCode, region, city string
		if err == nil && geoResult != nil {
			country = geoResult.Country
			countryCode = geoResult.CountryCode
			city = geoResult.City

			// Use the first subdivision as the region (typically state/province)
			if len(geoResult.Subdivisions) > 0 {
				region = geoResult.Subdivisions[0].Name
			}
		}

		// Extract other fields with type assertions
		userSessionID, _ := sessionInfo["user_session_id"].(string)
		mode, _ := sessionInfo["mode"].(string)
		frequency, _ := sessionInfo["frequency"].(uint64)
		isSpectrum, _ := sessionInfo["is_spectrum"].(bool)

		enrichedSessions = append(enrichedSessions, SessionWithCountry{
			UserSessionID: userSessionID,
			ClientIP:      clientIP,
			Country:       country,
			CountryCode:   countryCode,
			Region:        region,
			City:          city,
			Mode:          mode,
			Frequency:     frequency,
			IsSpectrum:    isSpectrum,
		})
	}

	response := map[string]interface{}{
		"sessions": enrichedSessions,
		"count":    len(enrichedSessions),
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding sessions with countries response: %v", err)
	}
}

// HandleGeoIPHealth handles GET /admin/geoip-health - check GeoIP service health
func (ah *AdminHandler) HandleGeoIPHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	health := map[string]interface{}{
		"enabled":     false,
		"status":      "disabled",
		"asn_enabled": false,
	}

	if ah.geoIPService != nil && ah.geoIPService.IsEnabled() {
		// Test with a known IP (Google DNS)
		result, err := ah.geoIPService.Lookup("8.8.8.8", false)
		if err != nil {
			health["enabled"] = true
			health["status"] = "error"
			health["error"] = err.Error()
		} else {
			health["enabled"] = true
			health["status"] = "healthy"
			health["asn_enabled"] = ah.geoIPService.IsASNEnabled()
			if result != nil && result.ISP != "" {
				health["asn_sample_isp"] = result.ISP
			}
			if result != nil && result.ASN != nil {
				health["asn_sample_asn"] = *result.ASN
			}
		}
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(health); err != nil {
		log.Printf("Error encoding GeoIP health response: %v", err)
	}
}

// HandleBanCountry bans a country by its alpha-2 code
func (ah *AdminHandler) HandleBanCountry(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		CountryCode string `json:"country_code"`
		CountryName string `json:"country_name"`
		Reason      string `json:"reason"`
		Temporary   bool   `json:"temporary"`
		Duration    int    `json:"duration"` // Duration in seconds for temporary bans
	}

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	if req.CountryCode == "" {
		http.Error(w, "Country code is required", http.StatusBadRequest)
		return
	}

	// Validate country code format (should be 2 uppercase letters)
	if len(req.CountryCode) != 2 {
		http.Error(w, "Country code must be 2 characters (ISO 3166-1 alpha-2)", http.StatusBadRequest)
		return
	}

	// Convert to uppercase
	req.CountryCode = strings.ToUpper(req.CountryCode)

	if req.Reason == "" {
		req.Reason = "Banned by admin"
	}

	// Ban the country
	var err error
	if req.Temporary && req.Duration > 0 {
		duration := time.Duration(req.Duration) * time.Second
		err = ah.countryBanManager.BanCountryWithDuration(req.CountryCode, req.CountryName, req.Reason, "admin", duration)
	} else {
		err = ah.countryBanManager.BanCountry(req.CountryCode, req.CountryName, req.Reason, "admin")
	}

	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to ban country: %v", err), http.StatusInternalServerError)
		return
	}

	// Kick all sessions from this country
	count, err := ah.sessions.KickUsersByCountry(req.CountryCode, ah.geoIPService)
	if err != nil {
		log.Printf("Error kicking sessions for banned country %s: %v", req.CountryCode, err)
	}

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"status":           "success",
		"message":          fmt.Sprintf("Banned country %s and kicked %d session(s)", req.CountryCode, count),
		"sessions_removed": count,
	}); err != nil {
		log.Printf("Error encoding ban country response: %v", err)
	}
}

// HandleUnbanCountry unbans a country by its alpha-2 code
func (ah *AdminHandler) HandleUnbanCountry(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		CountryCode string `json:"country_code"`
	}

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	if req.CountryCode == "" {
		http.Error(w, "Country code is required", http.StatusBadRequest)
		return
	}

	// Convert to uppercase
	req.CountryCode = strings.ToUpper(req.CountryCode)

	if err := ah.countryBanManager.UnbanCountry(req.CountryCode); err != nil {
		http.Error(w, fmt.Sprintf("Failed to unban country: %v", err), http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"status":  "success",
		"message": fmt.Sprintf("Unbanned country %s", req.CountryCode),
	}); err != nil {
		log.Printf("Error encoding unban country response: %v", err)
	}
}

// HandleBannedCountries returns the list of banned countries
func (ah *AdminHandler) HandleBannedCountries(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	bannedCountries := ah.countryBanManager.GetBannedCountries()

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"banned_countries": bannedCountries,
		"count":            len(bannedCountries),
	}); err != nil {
		log.Printf("Error encoding banned countries: %v", err)
	}
}

// HandleBanASN bans an ASN by its number
func (ah *AdminHandler) HandleBanASN(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		ASN       uint   `json:"asn"`
		OrgName   string `json:"org_name"`
		Reason    string `json:"reason"`
		Temporary bool   `json:"temporary"`
		Duration  int    `json:"duration"` // seconds
	}

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	if req.ASN == 0 {
		http.Error(w, "ASN is required and must be non-zero", http.StatusBadRequest)
		return
	}

	if req.Reason == "" {
		req.Reason = "Banned by admin"
	}

	var err error
	if req.Temporary && req.Duration > 0 {
		duration := time.Duration(req.Duration) * time.Second
		err = ah.asnBanManager.BanASNWithDuration(req.ASN, req.OrgName, req.Reason, "admin", duration)
	} else {
		err = ah.asnBanManager.BanASN(req.ASN, req.OrgName, req.Reason, "admin")
	}

	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to ban ASN: %v", err), http.StatusInternalServerError)
		return
	}

	// Kick all sessions from this ASN
	count, err := ah.sessions.KickUsersByASN(req.ASN, ah.geoIPService)
	if err != nil {
		log.Printf("Error kicking sessions for banned AS%d: %v", req.ASN, err)
	}

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"status":           "success",
		"message":          fmt.Sprintf("Banned AS%d and kicked %d session(s)", req.ASN, count),
		"sessions_removed": count,
	}); err != nil {
		log.Printf("Error encoding ban ASN response: %v", err)
	}
}

// HandleUnbanASN unbans an ASN by its number
func (ah *AdminHandler) HandleUnbanASN(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		ASN uint `json:"asn"`
	}

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	if req.ASN == 0 {
		http.Error(w, "ASN is required", http.StatusBadRequest)
		return
	}

	if err := ah.asnBanManager.UnbanASN(req.ASN); err != nil {
		http.Error(w, fmt.Sprintf("Failed to unban ASN: %v", err), http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"status":  "success",
		"message": fmt.Sprintf("Unbanned AS%d", req.ASN),
	}); err != nil {
		log.Printf("Error encoding unban ASN response: %v", err)
	}
}

// HandleBannedASNs returns the list of banned ASNs
func (ah *AdminHandler) HandleBannedASNs(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	bannedASNs := ah.asnBanManager.GetBannedASNs()

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"banned_asns": bannedASNs,
		"count":       len(bannedASNs),
	}); err != nil {
		log.Printf("Error encoding banned ASNs: %v", err)
	}
}

// HandleLoginHistory returns the in-memory admin login history.
// Response shape:
//
//	{
//	  "active":   [ { ip, user_agent, created_at, expires_at, end_reason:"active" }, ... ],
//	  "previous": [ { ip, user_agent, created_at, expires_at, ended_at, end_reason }, ... ],  // newest first, capped at 100
//	  "failed":   [ { ip, user_agent, attempted_at, end_reason:"failed" }, ... ]               // newest first, capped at 100
//	}
func (ah *AdminHandler) HandleLoginHistory(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	// Build active sessions list from the live session store.
	// Token is included so the frontend can issue a force-revoke without displaying it.
	ah.adminSessions.mu.RLock()
	active := make([]AdminLoginRecord, 0, len(ah.adminSessions.sessions))
	for token, s := range ah.adminSessions.sessions {
		// Skip already-expired sessions (cleanup goroutine may not have run yet)
		if time.Now().After(s.ExpiresAt) {
			continue
		}
		createdAt := s.CreatedAt
		expiresAt := s.ExpiresAt
		active = append(active, AdminLoginRecord{
			IP:        s.IP,
			UserAgent: s.UserAgent,
			Token:     token,
			CreatedAt: &createdAt,
			ExpiresAt: &expiresAt,
			EndReason: "active",
		})
	}
	ah.adminSessions.mu.RUnlock()

	// Sort active sessions newest-first
	sort.Slice(active, func(i, j int) bool {
		if active[i].CreatedAt == nil || active[j].CreatedAt == nil {
			return false
		}
		return active[i].CreatedAt.After(*active[j].CreatedAt)
	})

	previous, failed := ah.loginHistory.Snapshot()

	// Use empty slices (not nil) so JSON encodes as [] not null
	if previous == nil {
		previous = []AdminLoginRecord{}
	}
	if failed == nil {
		failed = []AdminLoginRecord{}
	}

	// Include the caller's own token so the frontend can identify and disable
	// the Force Logout button for the current session.
	currentToken := ""
	if cookie, err := r.Cookie("admin_session"); err == nil {
		currentToken = cookie.Value
	}

	response := map[string]interface{}{
		"active":        active,
		"previous":      previous,
		"failed":        failed,
		"current_token": currentToken,
	}

	if err := json.NewEncoder(w).Encode(response); err != nil {
		log.Printf("Error encoding login history: %v", err)
	}
}

// HandleRevokeLoginSession force-terminates a specific admin session by token.
// The caller must be authenticated (AuthMiddleware) and cannot revoke their own session
// via this endpoint (they should use /admin/logout for that).
func (ah *AdminHandler) HandleRevokeLoginSession(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Token == "" {
		http.Error(w, "token is required", http.StatusBadRequest)
		return
	}

	// Refuse to revoke the caller's own session (they should use /admin/logout)
	if cookie, err := r.Cookie("admin_session"); err == nil && cookie.Value == req.Token {
		http.Error(w, "Cannot revoke your own session via this endpoint; use /admin/logout", http.StatusBadRequest)
		return
	}

	// Check the session exists before revoking
	ah.adminSessions.mu.RLock()
	_, exists := ah.adminSessions.sessions[req.Token]
	ah.adminSessions.mu.RUnlock()

	if !exists {
		http.Error(w, "Session not found", http.StatusNotFound)
		return
	}

	ah.adminSessions.ForceDeleteSession(req.Token)
	log.Printf("Admin session force-revoked by %s", getClientIP(r))

	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(map[string]string{
		"status":  "success",
		"message": "Session revoked",
	}); err != nil {
		log.Printf("Error encoding revoke response: %v", err)
	}
}

// HandleLookupTest handles POST /admin/lookup/test
// Tests a callsign lookup provider by attempting authentication with the supplied credentials.
// For QRZ, this performs a login-only check (obtains a session key) without performing a full callsign lookup.
// This is an admin-only endpoint, so IP ban checking is not needed (handled by auth middleware).
//
// Request body (JSON):
//
//	{
//	  "provider":  "qrz",       // required — which provider to test
//	  "username":  "N0CALL",    // required — provider login username / callsign
//	  "password":  "secret"     // required — provider login password
//	}
//
// Response (JSON):
//
//	{"ok": true,  "provider": "qrz", "message": "authenticated successfully", "sub_exp": "..."}
//	{"ok": false, "provider": "qrz", "message": "auth error: Invalid password"}
func (ah *AdminHandler) HandleLookupTest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		Provider string `json:"provider"`
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	provider := strings.ToLower(strings.TrimSpace(req.Provider))
	if provider == "" {
		http.Error(w, `"provider" is required`, http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(req.Username) == "" {
		http.Error(w, `"username" is required`, http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(req.Password) == "" {
		http.Error(w, `"password" is required`, http.StatusBadRequest)
		return
	}

	type testResult struct {
		OK       bool   `json:"ok"`
		Provider string `json:"provider"`
		Message  string `json:"message"`
		SubExp   string `json:"sub_exp,omitempty"`
	}

	w.Header().Set("Content-Type", "application/json")

	switch provider {
	case "qrz":
		subExp, err := testQRZCredentials(req.Username, req.Password)
		if err != nil {
			w.WriteHeader(http.StatusOK) // always 200; ok=false signals failure
			_ = json.NewEncoder(w).Encode(testResult{
				OK:       false,
				Provider: provider,
				Message:  err.Error(),
			})
			return
		}
		_ = json.NewEncoder(w).Encode(testResult{
			OK:       true,
			Provider: provider,
			Message:  "authenticated successfully",
			SubExp:   subExp,
		})

	default:
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(testResult{
			OK:       false,
			Provider: provider,
			Message:  fmt.Sprintf("unknown provider %q; supported: qrz", provider),
		})
	}
}

// HandleDXClusterTest handles POST /admin/dxcluster/test
// Tests connectivity to a DX cluster by dialling, reading the login banner, sending the
// callsign, waiting for the prompt, then sending "bye" to disconnect cleanly.
// This is an admin-only endpoint (wrapped by AuthMiddleware).
//
// Request body (JSON):
//
//	{
//	  "host":     "dxspider.co.uk",  // required
//	  "port":     7300,              // required, 1-65535
//	  "callsign": "G0ABC"            // required
//	}
//
// Response (JSON):
//
//	{"ok": true,  "message": "...", "transcript": ["line1", "line2", ...]}
//	{"ok": false, "message": "...", "transcript": [...]}
func (ah *AdminHandler) HandleDXClusterTest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		Host     string `json:"host"`
		Port     int    `json:"port"`
		Callsign string `json:"callsign"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	req.Host = strings.TrimSpace(req.Host)
	req.Callsign = strings.TrimSpace(strings.ToUpper(req.Callsign))

	type testResult struct {
		OK         bool     `json:"ok"`
		Message    string   `json:"message"`
		Transcript []string `json:"transcript"`
	}

	respond := func(ok bool, msg string, transcript []string) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(testResult{OK: ok, Message: msg, Transcript: transcript})
	}

	if req.Host == "" {
		respond(false, `"host" is required`, nil)
		return
	}
	if req.Port < 1 || req.Port > 65535 {
		respond(false, `"port" must be between 1 and 65535`, nil)
		return
	}
	if req.Callsign == "" {
		respond(false, `"callsign" is required`, nil)
		return
	}

	var transcript []string

	addr := net.JoinHostPort(req.Host, fmt.Sprint(req.Port))
	conn, err := net.DialTimeout("tcp", addr, 10*time.Second)
	if err != nil {
		respond(false, fmt.Sprintf("Connection failed: %v", err), transcript)
		return
	}
	defer conn.Close()

	// Read banner — must arrive within 5 s and contain "login:"
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	buf := make([]byte, 4096)
	n, err := conn.Read(buf)
	if err != nil {
		respond(false, fmt.Sprintf("Failed to read banner: %v", err), transcript)
		return
	}
	banner := strings.TrimSpace(string(buf[:n]))
	transcript = append(transcript, banner)

	if !strings.Contains(strings.ToLower(banner), "login:") {
		respond(false, "Login prompt not found in banner", transcript)
		return
	}

	// Send callsign
	conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if _, err := fmt.Fprintf(conn, "%s\r\n", req.Callsign); err != nil {
		respond(false, fmt.Sprintf("Failed to send callsign: %v", err), transcript)
		return
	}

	// Read welcome lines until we see the prompt (callsign + " de " + ... + ">")
	// Give the server up to 15 s total.
	conn.SetReadDeadline(time.Now().Add(15 * time.Second))
	reader := bufio.NewReader(conn)
	callsignLower := strings.ToLower(req.Callsign)
	loginOK := false

	for {
		line, err := reader.ReadString('\n')
		line = strings.TrimSpace(line)
		if line != "" {
			transcript = append(transcript, line)
		}
		if err != nil {
			// Timeout or EOF — check if we already got the prompt
			if loginOK {
				break
			}
			respond(false, fmt.Sprintf("Connection lost waiting for login prompt: %v", err), transcript)
			return
		}

		lineLower := strings.ToLower(line)
		if strings.Contains(lineLower, callsignLower+" de ") && strings.HasSuffix(line, ">") {
			loginOK = true
			break
		}
	}

	// Send "bye" to log off cleanly before the deferred conn.Close() fires
	conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	_, _ = fmt.Fprintf(conn, "bye\r\n")

	respond(true, fmt.Sprintf("Connected and logged in to %s", addr), transcript)
}

// buildAntSwitchHealthPayload returns the ant-switch health map used by both
// HandleAntSwitchHealth and the /monitor Telegram bot command.
func buildAntSwitchHealthPayload(cfg *Config, h *AntSwitchHandler) map[string]interface{} {
	status := map[string]interface{}{
		"enabled": cfg.AntSwitch.Enabled,
		"healthy": false,
		"issues":  []string{},
	}
	if !cfg.AntSwitch.Enabled {
		status["issues"] = []string{"Antenna switch is not enabled"}
		return status
	}
	if h == nil {
		status["issues"] = []string{"Antenna switch handler not initialized"}
		return status
	}
	state := h.getState()
	status["device_url"] = cfg.AntSwitch.DeviceURL
	status["backend_type"] = cfg.AntSwitch.BackendType
	status["timeout_ms"] = cfg.AntSwitch.TimeoutMs
	status["num_antennas"] = cfg.AntSwitch.NumAntennas
	status["allow_mixing"] = cfg.AntSwitch.AllowMixing
	status["thunderstorm"] = cfg.AntSwitch.Thunderstorm
	status["default_antenna"] = cfg.AntSwitch.DefaultAntenna
	status["selected"] = state.Selected
	status["grounded"] = state.Grounded
	status["last_update"] = state.LastUpdate
	status["antenna_labels"] = h.buildLabels()
	status["history"] = h.changeLog.Snapshot()
	if state.Selected == nil {
		status["selected"] = []int{}
	}
	if state.LastError != "" {
		status["last_error"] = state.LastError
		status["issues"] = append(status["issues"].([]string), state.LastError)
	}
	issues := status["issues"].([]string)
	status["healthy"] = len(issues) == 0
	return status
}

// HandleAntSwitchHealth handles GET /admin/ant-switch-health
// Admin-only (wrapped by AuthMiddleware). Returns full diagnostic status.
func (ah *AdminHandler) HandleAntSwitchHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	status := map[string]interface{}{
		"enabled": ah.config.AntSwitch.Enabled,
		"healthy": false,
		"issues":  []string{},
	}

	if !ah.config.AntSwitch.Enabled {
		status["issues"] = []string{"Antenna switch is not enabled"}
		w.WriteHeader(http.StatusOK)
		if err := json.NewEncoder(w).Encode(status); err != nil {
			log.Printf("Error encoding ant-switch health status: %v", err)
		}
		return
	}

	if ah.antSwitchHandler == nil {
		status["issues"] = []string{"Antenna switch handler not initialized"}
		w.WriteHeader(http.StatusServiceUnavailable)
		if err := json.NewEncoder(w).Encode(status); err != nil {
			log.Printf("Error encoding ant-switch health status: %v", err)
		}
		return
	}

	h := ah.antSwitchHandler
	state := h.getState()

	status["device_url"] = ah.config.AntSwitch.DeviceURL
	status["backend_type"] = ah.config.AntSwitch.BackendType
	status["timeout_ms"] = ah.config.AntSwitch.TimeoutMs
	status["num_antennas"] = ah.config.AntSwitch.NumAntennas
	status["allow_mixing"] = ah.config.AntSwitch.AllowMixing
	status["thunderstorm"] = ah.config.AntSwitch.Thunderstorm
	status["default_antenna"] = ah.config.AntSwitch.DefaultAntenna
	status["selected"] = state.Selected
	status["grounded"] = state.Grounded
	status["last_update"] = state.LastUpdate
	status["antenna_labels"] = h.buildLabels()
	status["history"] = h.changeLog.Snapshot()

	if state.Selected == nil {
		status["selected"] = []int{}
	}
	if state.LastError != "" {
		status["last_error"] = state.LastError
		status["issues"] = append(status["issues"].([]string), state.LastError)
	}

	issues := status["issues"].([]string)
	status["healthy"] = len(issues) == 0

	if err := json.NewEncoder(w).Encode(status); err != nil {
		log.Printf("Error encoding ant-switch health status: %v", err)
	}
}

// antSwitchAdminCommandRequest is the JSON body for POST /admin/ant-switch-command.
// No password required — admin session cookie is the authentication.
type antSwitchAdminCommandRequest struct {
	// Command: "select", "ground", "add", "remove", "set_thunderstorm"
	Command string `json:"command"`
	// Antenna number (1-NumAntennas) — required for select/add/remove
	Antenna int `json:"antenna,omitempty"`
	// Value for set_thunderstorm command (true/false)
	Value bool `json:"value,omitempty"`
}

// HandleAdminAntSwitchCommand handles POST /admin/ant-switch-command
// Admin-only (wrapped by AuthMiddleware). No extra password required.
// Supports all commands including add/remove and set_thunderstorm.
func (ah *AdminHandler) HandleAdminAntSwitchCommand(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if !ah.config.AntSwitch.Enabled || ah.antSwitchHandler == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"error":   "Antenna switch is not enabled or not initialized",
		})
		return
	}

	var req antSwitchAdminCommandRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, fmt.Sprintf("Invalid request body: %v", err), http.StatusBadRequest)
		return
	}

	h := ah.antSwitchHandler

	switch req.Command {
	case "select":
		if req.Antenna < 1 || req.Antenna > ah.config.AntSwitch.NumAntennas {
			http.Error(w, fmt.Sprintf("antenna must be 1-%d", ah.config.AntSwitch.NumAntennas), http.StatusBadRequest)
			return
		}
		state, verified, err := h.selectAntenna(req.Antenna)
		tcpErr := err != nil && !verified && state.LastUpdate.IsZero()
		if verified {
			h.logChange(AntSwitchLogEntry{
				Time:     time.Now(),
				Action:   "select",
				Antenna:  req.Antenna,
				Label:    h.antennaLabel(req.Antenna),
				Selected: state.Selected,
				Grounded: state.Grounded,
				Source:   "admin",
			})
		}
		result := h.buildCommandResult(state, verified, antSwitchMaxRetries, err,
			fmt.Sprintf("Selected antenna %d (%s)", req.Antenna, h.antennaLabel(req.Antenna)))
		writeAntSwitchResult(w, result, tcpErr)

	case "ground":
		state, verified, err := h.groundAll()
		tcpErr := err != nil && !verified && state.LastUpdate.IsZero()
		if verified {
			h.logChange(AntSwitchLogEntry{
				Time:     time.Now(),
				Action:   "ground",
				Antenna:  0,
				Label:    "Ground all",
				Selected: state.Selected,
				Grounded: state.Grounded,
				Source:   "admin",
			})
		}
		result := h.buildCommandResult(state, verified, antSwitchMaxRetries, err, "Grounded all antennas")
		writeAntSwitchResult(w, result, tcpErr)

	case "add":
		if req.Antenna < 1 || req.Antenna > ah.config.AntSwitch.NumAntennas {
			http.Error(w, fmt.Sprintf("antenna must be 1-%d", ah.config.AntSwitch.NumAntennas), http.StatusBadRequest)
			return
		}
		state, verified, err := h.addAntenna(req.Antenna)
		tcpErr := err != nil && !verified && state.LastUpdate.IsZero()
		if verified {
			h.logChange(AntSwitchLogEntry{
				Time:     time.Now(),
				Action:   "add",
				Antenna:  req.Antenna,
				Label:    h.antennaLabel(req.Antenna),
				Selected: state.Selected,
				Grounded: state.Grounded,
				Source:   "admin",
			})
		}
		result := h.buildCommandResult(state, verified, antSwitchMaxRetries, err,
			fmt.Sprintf("Added antenna %d (%s)", req.Antenna, h.antennaLabel(req.Antenna)))
		writeAntSwitchResult(w, result, tcpErr)

	case "remove":
		if req.Antenna < 1 || req.Antenna > ah.config.AntSwitch.NumAntennas {
			http.Error(w, fmt.Sprintf("antenna must be 1-%d", ah.config.AntSwitch.NumAntennas), http.StatusBadRequest)
			return
		}
		state, verified, err := h.removeAntenna(req.Antenna)
		tcpErr := err != nil && !verified && state.LastUpdate.IsZero()
		if verified {
			h.logChange(AntSwitchLogEntry{
				Time:     time.Now(),
				Action:   "remove",
				Antenna:  req.Antenna,
				Label:    h.antennaLabel(req.Antenna),
				Selected: state.Selected,
				Grounded: state.Grounded,
				Source:   "admin",
			})
		}
		result := h.buildCommandResult(state, verified, antSwitchMaxRetries, err,
			fmt.Sprintf("Removed antenna %d (%s)", req.Antenna, h.antennaLabel(req.Antenna)))
		writeAntSwitchResult(w, result, tcpErr)

	case "set_thunderstorm":
		// Toggle thunderstorm mode — admin only
		// When enabling, also ground all antennas immediately and lock the device.
		// When disabling, unlock the device.
		ah.config.AntSwitch.Thunderstorm = req.Value
		log.Printf("AntSwitch: Admin set thunderstorm mode to %v", req.Value)

		var state AntSwitchState
		var verified bool
		var err error
		if req.Value {
			// Ground all antennas when entering thunderstorm mode
			state, verified, err = h.groundAll()

			// For backends that support hardware locking (e.g. uberant), also
			// lock the device so physical button presses are blocked.
			if verified {
				if locker, ok := h.backend.(antSwitchLocker); ok {
					if lockErr := locker.SetLock(true); lockErr != nil {
						log.Printf("AntSwitch: failed to lock device during thunderstorm: %v", lockErr)
						// Non-fatal — thunderstorm mode is still active in software;
						// the background poller will re-ground if the hardware is moved.
					} else {
						log.Printf("AntSwitch: device locked (thunderstorm mode)")
					}
				}
			}
		} else {
			// Unlock the device when leaving thunderstorm mode.
			if locker, ok := h.backend.(antSwitchLocker); ok {
				if lockErr := locker.SetLock(false); lockErr != nil {
					log.Printf("AntSwitch: failed to unlock device after thunderstorm: %v", lockErr)
				} else {
					log.Printf("AntSwitch: device unlocked (thunderstorm mode off)")
				}
			}

			// Just query current state when leaving thunderstorm mode
			state, err = h.backend.GetState()
			verified = err == nil
			if err == nil {
				h.mu.Lock()
				h.state = state
				h.mu.Unlock()
			}
		}
		if verified {
			action := "thunderstorm_on"
			label := "Thunderstorm ON"
			if !req.Value {
				action = "thunderstorm_off"
				label = "Thunderstorm OFF"
			}
			h.logChange(AntSwitchLogEntry{
				Time:     time.Now(),
				Action:   action,
				Antenna:  0,
				Label:    label,
				Selected: state.Selected,
				Grounded: state.Grounded,
				Source:   "admin",
			})
		}
		tcpErr := err != nil && !verified && state.LastUpdate.IsZero()
		msg := fmt.Sprintf("Thunderstorm mode set to %v", req.Value)
		result := h.buildCommandResult(state, verified, antSwitchMaxRetries, err, msg)
		writeAntSwitchResult(w, result, tcpErr)

	default:
		http.Error(w, fmt.Sprintf("Unknown command %q (valid: select, ground, add, remove, set_thunderstorm)", req.Command), http.StatusBadRequest)
	}
}

// HandleAntSwitchTest handles GET /admin/ant-switch-test
// Admin-only. Makes a live synchronous query to the switch daemon and returns
// the result, round-trip duration, and any error. Does not modify switch state.
func (ah *AdminHandler) HandleAntSwitchTest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if !ah.config.AntSwitch.Enabled || ah.antSwitchHandler == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"error":   "Antenna switch is not enabled or not initialized",
		})
		return
	}

	h := ah.antSwitchHandler
	start := time.Now()
	state, err := h.queryState()
	durationMs := time.Since(start).Milliseconds()

	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success":      false,
			"error":        err.Error(),
			"duration_ms":  durationMs,
			"device_url":   ah.config.AntSwitch.DeviceURL,
			"backend_type": ah.config.AntSwitch.BackendType,
		})
		return
	}

	// Build selected list with labels
	labels := ah.config.AntSwitch.AntennaLabels
	selectedWithLabels := []map[string]interface{}{}
	for _, n := range state.Selected {
		entry := map[string]interface{}{"antenna": n}
		if n >= 1 && n <= len(labels) {
			entry["label"] = labels[n-1]
		}
		selectedWithLabels = append(selectedWithLabels, entry)
	}

	// If the backend supports it, send a test message to the device display.
	// Errors here are non-fatal — the connectivity test already succeeded.
	var displayErr string
	if tester, ok := h.backend.(antSwitchTester); ok {
		if err := tester.ShowTestMessage(); err != nil {
			log.Printf("AntSwitch test: ShowTestMessage failed: %v", err)
			displayErr = err.Error()
		}
	}

	resp := map[string]interface{}{
		"success":              true,
		"duration_ms":          durationMs,
		"device_url":           ah.config.AntSwitch.DeviceURL,
		"backend_type":         ah.config.AntSwitch.BackendType,
		"grounded":             state.Grounded,
		"selected":             state.Selected,
		"selected_with_labels": selectedWithLabels,
		"last_update":          state.LastUpdate,
	}
	if displayErr != "" {
		resp["display_warning"] = displayErr
	}
	json.NewEncoder(w).Encode(resp)
}

// rotctlAdminPositionRequest is the JSON body for POST /admin/rotctl-position.
// No password required — admin session cookie is the authentication.
type rotctlAdminPositionRequest struct {
	Azimuth   *float64 `json:"azimuth,omitempty"`
	Elevation *float64 `json:"elevation,omitempty"`
}

// rotctlAdminCommandRequest is the JSON body for POST /admin/rotctl-command.
// No password required — admin session cookie is the authentication.
type rotctlAdminCommandRequest struct {
	Command string `json:"command"`
}

// HandleAdminRotctlPosition handles POST /admin/rotctl-position
// Admin-only (wrapped by AuthMiddleware). No extra rotctl password required.
func (ah *AdminHandler) HandleAdminRotctlPosition(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if !ah.config.Rotctl.Enabled || ah.rotctlHandler == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"error":   "Rotator control is not enabled or not initialized",
		})
		return
	}

	var req rotctlAdminPositionRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, fmt.Sprintf("Invalid request body: %v", err), http.StatusBadRequest)
		return
	}

	if req.Azimuth == nil && req.Elevation == nil {
		http.Error(w, "Either azimuth or elevation must be specified", http.StatusBadRequest)
		return
	}

	var err error
	var message string

	if req.Azimuth != nil && req.Elevation != nil {
		err = ah.rotctlHandler.controller.SetPosition(*req.Azimuth, *req.Elevation)
		message = fmt.Sprintf("Setting position to azimuth=%.2f, elevation=%.2f", *req.Azimuth, *req.Elevation)
	} else if req.Azimuth != nil {
		err = ah.rotctlHandler.controller.SetAzimuth(*req.Azimuth)
		message = fmt.Sprintf("Setting azimuth to %.2f", *req.Azimuth)
	} else {
		err = ah.rotctlHandler.controller.SetElevation(*req.Elevation)
		message = fmt.Sprintf("Setting elevation to %.2f", *req.Elevation)
	}

	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"error":   err.Error(),
			"message": message,
		})
		return
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": true,
		"message": message,
	})
}

// HandleAdminRotctlCommand handles POST /admin/rotctl-command
// Admin-only (wrapped by AuthMiddleware). No extra rotctl password required.
// Supports commands: stop, park
func (ah *AdminHandler) HandleAdminRotctlCommand(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	w.Header().Set("Content-Type", "application/json")

	if !ah.config.Rotctl.Enabled || ah.rotctlHandler == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"error":   "Rotator control is not enabled or not initialized",
		})
		return
	}

	var req rotctlAdminCommandRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, fmt.Sprintf("Invalid request body: %v", err), http.StatusBadRequest)
		return
	}

	var err error
	var message string

	switch req.Command {
	case "stop":
		err = ah.rotctlHandler.controller.Stop()
		message = "Rotator stopped"
	case "park":
		parkAzimuth := ah.config.Rotctl.ParkAzimuth
		err = ah.rotctlHandler.controller.SetAzimuth(parkAzimuth)
		message = fmt.Sprintf("Parking rotator at %.1f", parkAzimuth)
	default:
		http.Error(w, fmt.Sprintf("Unknown command %q (valid: stop, park)", req.Command), http.StatusBadRequest)
		return
	}

	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"error":   err.Error(),
			"message": message,
		})
		return
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": true,
		"message": message,
	})
}

// HandleDSPHealth handles GET /admin/dsp-health.
// Returns DSP usage metrics: current active clients per filter, peak counts,
// rejection count (capacity limit hits), and overall health status.
// When DSP is disabled the response contains only {"enabled": false}.
func (ah *AdminHandler) HandleDSPHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")

	cfg := ah.config.DSP
	if !cfg.Enabled {
		if err := json.NewEncoder(w).Encode(map[string]interface{}{
			"enabled": false,
		}); err != nil {
			log.Printf("Error encoding DSP health response: %v", err)
		}
		return
	}

	stats := ah.sessions.GetDSPStats()
	maxUsers := cfg.MaxUsers // 0 = unlimited

	// Build the list of filters that are enabled in config (in canonical order).
	var enabledFilters []string
	for _, name := range []string{"nr2", "rn2", "nr4", "dfnr", "bnr"} {
		if cfg.IsFilterAllowed(name) {
			enabledFilters = append(enabledFilters, name)
		}
	}

	// Health is warning if the capacity limit was ever hit since server start.
	healthy := stats.RejectedCount == 0
	status := "ok"
	var issues []string
	var suggestion string
	if stats.RejectedCount > 0 {
		status = "warning"
		issues = append(issues, fmt.Sprintf(
			"DSP capacity limit reached %d time(s) since server start", stats.RejectedCount))
		if maxUsers > 0 {
			suggestion = fmt.Sprintf(
				"Consider increasing dsp.max_users above the current limit of %d", maxUsers)
		}
	}

	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"enabled":            true,
		"healthy":            healthy,
		"status":             status,
		"active_clients":     stats.ActiveCount,
		"max_users":          maxUsers,
		"enabled_filters":    enabledFilters,
		"filter_counts":      stats.FilterCounts,
		"peak_total":         stats.PeakTotal,
		"peak_filter_counts": stats.PeakFilterCounts,
		"rejected_count":     stats.RejectedCount,
		"issues":             issues,
		"suggestion":         suggestion,
	}); err != nil {
		log.Printf("Error encoding DSP health response: %v", err)
	}
}

// HandleDBQuery executes a SQL query against the SQLite database and returns
// the results as JSON. By default only SELECT/PRAGMA/EXPLAIN are permitted;
// anything else is rejected with HTTP 400 and the query runs on the read-only
// connection.
//
// Setting "allow_writes" lifts that restriction and runs the statement on the
// write connection instead. It is deliberately not exposed by any normal
// control in the admin UI — the operator has to arm it explicitly and accept
// that arbitrary DDL/DML against the live database is on them. Every armed
// request is logged with the calling IP and the statement.
//
// Route: POST /admin/db-query  (protected by AuthMiddleware)
// Request body: {"query": "SELECT ...", "allow_writes": false}
// Response:     {"columns": [...], "rows": [{col: val, ...}, ...]}
//
// A write statement that returns no rows responds with a single synthetic row
// carrying rows_affected / last_insert_id, so the UI has something to render.
func (ah *AdminHandler) HandleDBQuery(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if ah.dbManager == nil || ah.dbManager.readDB == nil {
		http.Error(w, `{"error":"database not available"}`, http.StatusServiceUnavailable)
		return
	}

	var req struct {
		Query       string `json:"query"`
		AllowWrites bool   `json:"allow_writes"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, `{"error":"invalid request body"}`, http.StatusBadRequest)
		return
	}

	// Strip leading whitespace/comments and check the first keyword.
	// We only allow SELECT to prevent any accidental or malicious writes.
	trimmed := strings.TrimSpace(req.Query)
	// Remove leading SQL line comments (-- ...) and block comments (/* ... */)
	for {
		if strings.HasPrefix(trimmed, "--") {
			if idx := strings.Index(trimmed, "\n"); idx >= 0 {
				trimmed = strings.TrimSpace(trimmed[idx+1:])
			} else {
				trimmed = ""
			}
		} else if strings.HasPrefix(trimmed, "/*") {
			if idx := strings.Index(trimmed, "*/"); idx >= 0 {
				trimmed = strings.TrimSpace(trimmed[idx+2:])
			} else {
				trimmed = ""
			}
		} else {
			break
		}
	}
	upper := strings.ToUpper(trimmed)
	readOnlyStmt := strings.HasPrefix(upper, "SELECT") ||
		strings.HasPrefix(upper, "PRAGMA") ||
		strings.HasPrefix(upper, "EXPLAIN") ||
		strings.HasPrefix(upper, "WITH")

	if !readOnlyStmt && !req.AllowWrites {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "only SELECT, PRAGMA, and EXPLAIN queries are allowed"})
		return
	}

	if req.AllowWrites {
		if ah.dbManager.db == nil {
			http.Error(w, `{"error":"write connection not available"}`, http.StatusServiceUnavailable)
			return
		}
		log.Printf("[ADMIN] UNRESTRICTED DB QUERY from %s: %s", getClientIP(r), req.Query)
	}

	// Route on the statement, not on the arming flag. The write handle is a
	// single shared connection (SetMaxOpenConns(1)) used by every live writer —
	// spot logging, metrics, summary flushes — so parking a long analytical
	// SELECT on it would stall all of them for the duration. Reads therefore go
	// to the 4-connection read pool even while write mode is armed; WAL gives
	// them a consistent snapshot that already includes any committed write.
	if req.AllowWrites && !readOnlyStmt {
		res, err := ah.dbManager.db.ExecContext(r.Context(), req.Query)
		w.Header().Set("Content-Type", "application/json")
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
			return
		}
		affected, _ := res.RowsAffected()
		lastID, _ := res.LastInsertId()
		_ = json.NewEncoder(w).Encode(map[string]any{
			"columns": []string{"rows_affected", "last_insert_id"},
			"rows": []map[string]any{{
				"rows_affected":  affected,
				"last_insert_id": lastID,
			}},
		})
		return
	}

	rows, err := ah.dbManager.readDB.QueryContext(r.Context(), req.Query)
	// A leading WITH is classified read-only above, but SQLite also accepts
	// `WITH … INSERT/UPDATE/DELETE`, which the read pool rejects because it is
	// opened mode=ro. When write mode is armed, retry those on the writer
	// rather than reporting a confusing "readonly database" error.
	if err != nil && req.AllowWrites && strings.Contains(strings.ToLower(err.Error()), "readonly") {
		rows, err = ah.dbManager.db.QueryContext(r.Context(), req.Query)
	}
	if err != nil {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}
	defer rows.Close()

	cols, err := rows.Columns()
	if err != nil {
		http.Error(w, `{"error":"failed to get columns"}`, http.StatusInternalServerError)
		return
	}

	// Scan all rows into []map[string]any
	var result []map[string]any
	for rows.Next() {
		vals := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			continue
		}
		row := make(map[string]any, len(cols))
		for i, col := range cols {
			v := vals[i]
			// Convert []byte to string for JSON readability
			if b, ok := v.([]byte); ok {
				v = string(b)
			}
			row[col] = v
		}
		result = append(result, row)
	}
	if err := rows.Err(); err != nil {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}

	if result == nil {
		result = []map[string]any{}
	}

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"columns": cols,
		"rows":    result,
	})
}

// HandleDBTables returns metadata for all user tables in the SQLite database:
// table name, approximate row count, column names, and the CREATE TABLE SQL.
//
// Route: GET /admin/db-tables  (protected by AuthMiddleware)
// Response: {"tables": [{"name":"spots","row_count":12345,"columns":["ts","callsign",...],"schema":"CREATE TABLE ..."},...]}
func (ah *AdminHandler) HandleDBTables(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if ah.dbManager == nil || ah.dbManager.readDB == nil {
		http.Error(w, `{"error":"database not available"}`, http.StatusServiceUnavailable)
		return
	}

	// Fetch all user table names and their CREATE SQL from sqlite_master.
	masterRows, err := ah.dbManager.readDB.QueryContext(r.Context(),
		`SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
	if err != nil {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}
	defer masterRows.Close()

	type tableInfo struct {
		Name     string   `json:"name"`
		RowCount int64    `json:"row_count"`
		Columns  []string `json:"columns"`
		Schema   string   `json:"schema"`
	}

	var tables []tableInfo
	for masterRows.Next() {
		var name, schema string
		if err := masterRows.Scan(&name, &schema); err != nil {
			continue
		}
		tables = append(tables, tableInfo{Name: name, Schema: schema})
	}
	_ = masterRows.Close()

	// For each table, get row count and column names.
	for i := range tables {
		// Row count — use COUNT(*); safe because name comes from sqlite_master.
		countRow := ah.dbManager.readDB.QueryRowContext(r.Context(),
			`SELECT COUNT(*) FROM "`+tables[i].Name+`"`)
		_ = countRow.Scan(&tables[i].RowCount)

		// Column names via PRAGMA table_info.
		pragmaRows, err := ah.dbManager.readDB.QueryContext(r.Context(),
			`PRAGMA table_info("`+tables[i].Name+`")`)
		if err == nil {
			for pragmaRows.Next() {
				var cid int
				var colName, colType string
				var notNull, pk int
				var dflt any
				if err := pragmaRows.Scan(&cid, &colName, &colType, &notNull, &dflt, &pk); err == nil {
					tables[i].Columns = append(tables[i].Columns, colName)
				}
			}
			_ = pragmaRows.Close()
		}
	}

	if tables == nil {
		tables = []tableInfo{}
	}

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"tables": tables})
}
